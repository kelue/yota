import { fromHex, toBase64, toBase64Url } from "./hash.ts";
import { importPrivateKey, type PrivateKeyDer, parsePrivateKeyPem, sign } from "./keys.ts";
import { buildMultipart, randomBoundary } from "./multipart.ts";
import { negotiateFormat, type ResponseFormat } from "./negotiation.ts";
import { type Directive, type Manifest, type ManifestAsset, PROTOCOL_VERSION } from "./protocol.ts";
import { serializeDictionary } from "./sfv.ts";
import type { AssetReference, Store } from "./store.ts";

/** The whole contract between the core and a Host. */
export type Handler = (request: Request) => Promise<Response>;

export interface ServerConfig {
  store: Store;
  /** The Apps this deployment serves, by URL slug. */
  apps: Record<string, AppConfig>;
  /** The Channel for Update checks that don't name one. Defaults to `production`. */
  defaultChannel?: string;
  /** A path prefix to mount under, such as `/updates`. Defaults to none. */
  basePath?: string;
  /** How devices fetch Asset bytes. Defaults to proxied through the Host. */
  assetDelivery?: AssetDelivery;
  /** Receives the server's log lines. Defaults to one JSON line each on the console. */
  logger?: (entry: LogEntry) => void;
}

/** Settings for one App. */
export interface AppConfig {
  /**
   * The App's code signing private key, as PEM: the PKCS#1 file `expo-updates
   * codesigning:generate` writes, or PKCS#8. Without it the App can't answer Update checks that
   * expect a signature.
   */
  privateKey?: string;
  /** The Key ID devices use to pick the App's certificate. Defaults to the App slug. */
  keyId?: string;
}

/** A structured log line. It never carries keys or credentials. */
export interface LogEntry {
  level: "error";
  message: string;
  app: string;
}

export type AssetDelivery = { mode: "proxied" };

/** Headers on every Update check response, errors included. */
const UPDATE_CHECK_HEADERS = {
  "expo-protocol-version": PROTOCOL_VERSION,
  "expo-sfv-version": "0",
  "cache-control": "private, max-age=0",
};

/**
 * Builds the handler for a deployment. It answers `GET {base}/{app}/manifest` (the Update check)
 * and `GET {base}/{app}/assets/{asset}` (proxied Asset delivery).
 */
export function createServer(config: ServerConfig): Handler {
  const { store, apps } = config;
  const defaultChannel = config.defaultChannel ?? "production";
  const basePath = normalizeBasePath(config.basePath ?? "");
  const logger = config.logger ?? ((entry) => console.error(JSON.stringify(entry)));
  const signingKeys = new Map<string, SigningKey>();
  for (const [slug, app] of Object.entries(apps)) {
    const signingKey = loadSigningKey(slug, app);
    if (signingKey) signingKeys.set(slug, signingKey);
  }

  return async (request) => {
    const url = new URL(request.url);
    if (!url.pathname.startsWith(`${basePath}/`)) return notFound();
    const [app, route, address, ...rest] = url.pathname.slice(basePath.length + 1).split("/");
    if (app === undefined || !Object.hasOwn(apps, app) || rest.length > 0) return notFound();
    const appUrl = `${url.origin}${basePath}/${app}`;

    if (route === "manifest" && address === undefined) {
      if (request.method !== "GET") return methodNotAllowed(UPDATE_CHECK_HEADERS);
      return updateCheck(request, {
        store,
        app,
        appUrl,
        defaultChannel,
        signingKey: signingKeys.get(app),
        logger,
      });
    }
    if (route === "assets" && address !== undefined) {
      if (request.method !== "GET") return methodNotAllowed();
      return assetResponse(store, app, address);
    }
    return notFound();
  };
}

/** `updates/`, `/updates/` and `/updates` all mean `/updates`; an empty path means the root. */
function normalizeBasePath(basePath: string): string {
  const trimmed = basePath.replace(/^\/+|\/+$/g, "");
  return trimmed === "" ? "" : `/${trimmed}`;
}

interface SigningKey {
  keyId: string;
  /** The imported key, imported once per process or isolate on first use. */
  key(): Promise<CryptoKey>;
}

/** Checks an App's key at startup, so a bad PEM fails there rather than on a device. */
function loadSigningKey(slug: string, app: AppConfig): SigningKey | undefined {
  const keyId = app.keyId ?? slug;
  if (!/^[\x20-\x7e]+$/.test(keyId)) {
    throw new Error(`App "${slug}": the Key ID must be printable ASCII`);
  }
  if (app.privateKey === undefined) return undefined;
  let der: PrivateKeyDer;
  try {
    der = parsePrivateKeyPem(app.privateKey);
  } catch (error) {
    throw new Error(`App "${slug}": can't read the private key: ${(error as Error).message}`);
  }
  let imported: Promise<CryptoKey> | undefined;
  return { keyId, key: () => (imported ??= importPrivateKey(der)) };
}

interface UpdateCheckContext {
  store: Store;
  app: string;
  appUrl: string;
  defaultChannel: string;
  signingKey: SigningKey | undefined;
  logger: (entry: LogEntry) => void;
}

async function updateCheck(request: Request, context: UpdateCheckContext): Promise<Response> {
  const { store, app, appUrl } = context;
  const headers = request.headers;

  const protocolVersion = headers.get("expo-protocol-version") ?? PROTOCOL_VERSION;
  if (protocolVersion !== PROTOCOL_VERSION) {
    return updateCheckError(406, `Unsupported expo-protocol-version: ${protocolVersion}`);
  }
  const platform = headers.get("expo-platform");
  if (platform !== "ios" && platform !== "android") {
    return updateCheckError(400, "expo-platform must be ios or android");
  }
  const runtimeVersion = headers.get("expo-runtime-version");
  if (!runtimeVersion) return updateCheckError(400, "expo-runtime-version is required");
  const channel = headers.get("expo-channel-name") || context.defaultChannel;
  const currentUpdateId = headers.get("expo-current-update-id")?.toLowerCase();
  const format = negotiateFormat(headers.get("accept"));
  if (format === undefined) {
    return updateCheckError(
      406,
      "Accept multipart/mixed, application/expo+json or application/json",
    );
  }

  // Any expo-expect-signature means the device verifies, whatever the header's parameters say.
  const expectsSignature = headers.has("expo-expect-signature");
  const signingKey = expectsSignature ? context.signingKey : undefined;
  const respond = async (name: "manifest" | "directive", body: Manifest | Directive) => {
    if (name === "directive" && format !== "multipart/mixed") {
      // A JSON response is a bare Manifest; the protocol has no JSON form for a Directive.
      return updateCheckError(406, "A Directive can only be sent as multipart/mixed");
    }
    // Checked only once there's a body to sign, so a 406 above never turns into a 500.
    if (expectsSignature && signingKey === undefined) {
      context.logger({
        level: "error",
        app,
        message: `The Update check expects a signature, but App "${app}" has no private key`,
      });
      return updateCheckError(500, "The server can't sign responses for this App");
    }
    try {
      return await encodeResponse(format, name, body, signingKey);
    } catch {
      // Only importing or using the key can fail here. The error may describe the key, so it
      // stays out of the log.
      context.logger({ level: "error", app, message: `Signing failed for App "${app}"` });
      return updateCheckError(500, "The server can't sign responses for this App");
    }
  };
  const noUpdateAvailable = () => respond("directive", { type: "noUpdateAvailable" });

  const state = (await store.getReleaseState({ app, channel, runtimeVersion }))?.state;
  if (state === undefined || state.status === "paused") return noUpdateAvailable();
  if (state.status === "rolledBackToEmbedded") {
    return respond("directive", {
      type: "rollBackToEmbedded",
      parameters: { commitTime: state.commitTime },
    });
  }
  if (currentUpdateId === state.head.toLowerCase()) return noUpdateAvailable();
  const stored = await store.getManifest(app, state.head, platform);
  if (stored === undefined) return noUpdateAvailable();

  const toManifestAsset = (asset: AssetReference): ManifestAsset => ({
    hash: toBase64Url(fromHex(asset.address)),
    key: asset.key,
    contentType: asset.contentType,
    ...(asset.fileExtension === undefined ? {} : { fileExtension: asset.fileExtension }),
    url: `${appUrl}/assets/${asset.address}`,
  });
  return respond("manifest", {
    id: stored.id,
    createdAt: stored.createdAt,
    runtimeVersion: stored.runtimeVersion,
    launchAsset: toManifestAsset(stored.launchAsset),
    assets: stored.assets.map(toManifestAsset),
    metadata: stored.metadata,
    extra: stored.extra,
  });
}

/** An Asset address: the lowercase hex SHA-256 of the Asset's bytes. */
const ASSET_ADDRESS = /^[0-9a-f]{64}$/;

async function assetResponse(store: Store, app: string, address: string): Promise<Response> {
  // Checked before the Store sees it, so no request can reach a key outside the App's Assets.
  if (!ASSET_ADDRESS.test(address)) return notFound();
  const asset = await store.getAsset(app, address);
  if (asset === undefined) return notFound();
  return new Response(asset.body, {
    status: 200,
    headers: {
      "content-type": asset.contentType,
      "cache-control": "public, max-age=31536000, immutable",
    },
  });
}

function notFound(): Response {
  return new Response("Not found", { status: 404, headers: { "content-type": "text/plain" } });
}

function methodNotAllowed(headers: Record<string, string> = {}): Response {
  return new Response("Method not allowed", {
    status: 405,
    headers: { ...headers, allow: "GET", "content-type": "text/plain" },
  });
}

function updateCheckError(status: 400 | 406 | 500, message: string): Response {
  return new Response(message, {
    status,
    headers: { ...UPDATE_CHECK_HEADERS, "content-type": "text/plain" },
  });
}

/**
 * Encodes the answer in the negotiated format: one multipart part, or for JSON the bare Manifest
 * as the body. When signing, the signature goes on the part, or on the response for JSON.
 */
async function encodeResponse(
  format: ResponseFormat,
  name: "manifest" | "directive",
  body: Manifest | Directive,
  signingKey: SigningKey | undefined,
): Promise<Response> {
  const json = JSON.stringify(body);
  const signature: Record<string, string> = signingKey
    ? { "expo-signature": await signatureHeader(json, signingKey) }
    : {};
  if (format !== "multipart/mixed") {
    return new Response(json, {
      status: 200,
      headers: { ...UPDATE_CHECK_HEADERS, ...signature, "content-type": format },
    });
  }
  const partHeaders = {
    "content-type": "application/json",
    "content-disposition": `form-data; name="${name}"`,
    ...signature,
  };
  const boundary = randomBoundary();
  const multipart = buildMultipart(boundary, [{ headers: partHeaders, body: json }]);
  return new Response(multipart, {
    status: 200,
    headers: {
      ...UPDATE_CHECK_HEADERS,
      "content-type": `multipart/mixed; boundary=${boundary}`,
    },
  });
}

/** `expo-signature` for a body: RSASSA-PKCS1-v1_5 over SHA-256 of its exact UTF-8 bytes. */
async function signatureHeader(json: string, signingKey: SigningKey): Promise<string> {
  const signature = await sign(await signingKey.key(), new TextEncoder().encode(json));
  return serializeDictionary({
    sig: toBase64(signature),
    keyid: signingKey.keyId,
    alg: "rsa-v1_5-sha256",
  });
}
