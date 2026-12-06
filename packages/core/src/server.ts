import { isAppSlug } from "./config.ts";
import { fromHex, toBase64, toBase64Url } from "./hash.ts";
import { importPrivateKey, type PrivateKeyDer, parsePrivateKeyPem, sign } from "./keys.ts";
import { buildMultipart, randomBoundary } from "./multipart.ts";
import { negotiateFormat, type ResponseFormat } from "./negotiation.ts";
import { type Directive, type Manifest, type ManifestAsset, PROTOCOL_VERSION } from "./protocol.ts";
import { serializeDictionary } from "./sfv.ts";
import type { AssetDelivery, AssetReference, Store } from "./store.ts";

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

/** A structured log line. It never carries keys, credentials, signatures or URLs. */
export type LogEntry = UpdateCheckLogEntry | ErrorLogEntry;

/** The one line logged per Update check. */
export interface UpdateCheckLogEntry {
  level: "info";
  event: "updateCheck";
  app: string;
  /** The Channel asked for, or the default Channel when the device named none. */
  channel: string;
  /** As the device sent them, or `null` when it didn't. */
  runtimeVersion: string | null;
  platform: string | null;
  outcome: UpdateCheckOutcome;
  /** The Update whose Manifest was served, for the `manifest` outcome. */
  updateId?: string;
  /** Whether the answer carried an `expo-signature`. */
  signed: boolean;
  status: number;
}

export type UpdateCheckOutcome =
  | "manifest"
  | "noUpdateAvailable"
  | "rollBackToEmbedded"
  | "badRequest"
  | "notAcceptable"
  | "error";

export interface ErrorLogEntry {
  level: "error";
  event: "signingKeyMissing" | "signingFailed";
  app: string;
  message: string;
}

/** Headers on every Update check response, errors included. */
const UPDATE_CHECK_HEADERS = {
  "expo-protocol-version": PROTOCOL_VERSION,
  "expo-sfv-version": "0",
  "cache-control": "private, max-age=0",
};

/** Writes each entry as one JSON line: errors to stderr, everything else to stdout. */
function consoleLogger(entry: LogEntry): void {
  if (entry.level === "error") console.error(JSON.stringify(entry));
  else console.log(JSON.stringify(entry));
}

/**
 * Builds the handler for a deployment. It answers `GET {base}/{app}/manifest` (the Update
 * check), `GET {base}/{app}/assets/{asset}` (proxied Asset delivery) and `GET {base}/healthz`.
 * It checks the configuration up front and throws on anything it can't serve.
 */
export function createServer(config: ServerConfig): Handler {
  const { store, apps } = config;
  const defaultChannel = config.defaultChannel ?? "production";
  const basePath = normalizeBasePath(config.basePath ?? "");
  const assetDelivery = config.assetDelivery ?? { mode: "proxied" };
  const logger = config.logger ?? consoleLogger;
  if (assetDelivery.mode !== "proxied") {
    if (!store.assetDeliveryModes.includes(assetDelivery.mode) || !store.assetUrl) {
      throw new Error(`The Store doesn't support ${assetDelivery.mode} Asset delivery`);
    }
  }
  const signingKeys = new Map<string, SigningKey>();
  for (const [slug, app] of Object.entries(apps)) {
    if (!isAppSlug(slug)) {
      throw new Error(
        `${JSON.stringify(slug)} isn't a valid App slug: use letters, digits, ".", "_" and "-", starting with a letter or digit`,
      );
    }
    const signingKey = loadSigningKey(slug, app);
    if (signingKey) signingKeys.set(slug, signingKey);
  }

  return async (request) => {
    const url = new URL(request.url);
    if (url.pathname === `${basePath}/healthz`) {
      if (request.method !== "GET") return methodNotAllowed();
      return new Response("ok", {
        headers: { "content-type": "text/plain", "cache-control": "no-store" },
      });
    }
    if (!url.pathname.startsWith(`${basePath}/`)) return notFound();
    const [app, route, address, ...rest] = url.pathname.slice(basePath.length + 1).split("/");
    if (app === undefined || !Object.hasOwn(apps, app) || rest.length > 0) return notFound();
    const appUrl = `${url.origin}${basePath}/${app}`;

    if (route === "manifest" && address === undefined) {
      if (request.method !== "GET") return methodNotAllowed(UPDATE_CHECK_HEADERS);
      const headers = request.headers;
      const result = await updateCheck(request, {
        store,
        app,
        appUrl,
        defaultChannel,
        assetDelivery,
        signingKey: signingKeys.get(app),
        logger,
      });
      logger({
        level: "info",
        event: "updateCheck",
        app,
        channel: headers.get("expo-channel-name") || defaultChannel,
        runtimeVersion: headers.get("expo-runtime-version"),
        platform: headers.get("expo-platform"),
        outcome: result.outcome,
        ...(result.updateId === undefined ? {} : { updateId: result.updateId }),
        signed: result.signed,
        status: result.response.status,
      });
      return result.response;
    }
    if (route === "assets" && address !== undefined && assetDelivery.mode === "proxied") {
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
  assetDelivery: AssetDelivery;
  signingKey: SigningKey | undefined;
  logger: (entry: LogEntry) => void;
}

/** An Update check's response, with what the log line needs to know about it. */
interface CheckResult {
  response: Response;
  outcome: UpdateCheckOutcome;
  signed: boolean;
  updateId?: string;
}

async function updateCheck(request: Request, context: UpdateCheckContext): Promise<CheckResult> {
  const { store, app, appUrl, assetDelivery } = context;
  const headers = request.headers;
  const reject = (status: 400 | 406 | 500, message: string): CheckResult => ({
    response: updateCheckError(status, message),
    outcome: status === 400 ? "badRequest" : status === 406 ? "notAcceptable" : "error",
    signed: false,
  });

  const protocolVersion = headers.get("expo-protocol-version") ?? PROTOCOL_VERSION;
  if (protocolVersion !== PROTOCOL_VERSION) {
    return reject(406, `Unsupported expo-protocol-version: ${protocolVersion}`);
  }
  const platform = headers.get("expo-platform");
  if (platform !== "ios" && platform !== "android") {
    return reject(400, "expo-platform must be ios or android");
  }
  const runtimeVersion = headers.get("expo-runtime-version");
  if (!runtimeVersion) return reject(400, "expo-runtime-version is required");
  const channel = headers.get("expo-channel-name") || context.defaultChannel;
  const currentUpdateId = headers.get("expo-current-update-id")?.toLowerCase();
  const format = negotiateFormat(headers.get("accept"));
  if (format === undefined) {
    return reject(406, "Accept multipart/mixed, application/expo+json or application/json");
  }

  // Any expo-expect-signature means the device verifies, whatever the header's parameters say.
  const expectsSignature = headers.has("expo-expect-signature");
  const signingKey = expectsSignature ? context.signingKey : undefined;
  const respond = async (body: Manifest | Directive): Promise<CheckResult> => {
    const isManifest = !("type" in body);
    if (!isManifest && format !== "multipart/mixed") {
      // A JSON response is a bare Manifest; the protocol has no JSON form for a Directive.
      return reject(406, "A Directive can only be sent as multipart/mixed");
    }
    // Checked only once there's a body to sign, so a 406 above never turns into a 500.
    if (expectsSignature && signingKey === undefined) {
      context.logger({
        level: "error",
        event: "signingKeyMissing",
        app,
        message: `The Update check expects a signature, but App "${app}" has no private key`,
      });
      return reject(500, "The server can't sign responses for this App");
    }
    let response: Response;
    try {
      response = await encodeResponse(
        format,
        isManifest ? "manifest" : "directive",
        body,
        signingKey,
      );
    } catch {
      // Only importing or using the key can fail here. The error may describe the key, so it
      // stays out of the log.
      context.logger({
        level: "error",
        event: "signingFailed",
        app,
        message: `Signing failed for App "${app}"`,
      });
      return reject(500, "The server can't sign responses for this App");
    }
    return {
      response,
      outcome: isManifest ? "manifest" : body.type,
      signed: signingKey !== undefined,
      ...(isManifest ? { updateId: body.id } : {}),
    };
  };
  const noUpdateAvailable = () => respond({ type: "noUpdateAvailable" });

  const state = (await store.getReleaseState({ app, channel, runtimeVersion }))?.state;
  if (state === undefined || state.status === "paused") return noUpdateAvailable();
  if (state.status === "rolledBackToEmbedded") {
    return respond({ type: "rollBackToEmbedded", parameters: { commitTime: state.commitTime } });
  }
  if (currentUpdateId === state.head.toLowerCase()) return noUpdateAvailable();
  const stored = await store.getManifest(app, state.head, platform);
  if (stored === undefined) return noUpdateAvailable();

  const urlFor = (address: string): Promise<string> | string =>
    assetDelivery.mode === "proxied" || !store.assetUrl
      ? `${appUrl}/assets/${address}`
      : store.assetUrl(app, address, assetDelivery);
  const toManifestAsset = async (asset: AssetReference): Promise<ManifestAsset> => ({
    hash: toBase64Url(fromHex(asset.address)),
    key: asset.key,
    contentType: asset.contentType,
    ...(asset.fileExtension === undefined ? {} : { fileExtension: asset.fileExtension }),
    url: await urlFor(asset.address),
  });
  const [launchAsset, ...assets] = await Promise.all(
    [stored.launchAsset, ...stored.assets].map(toManifestAsset),
  );
  return respond({
    id: stored.id,
    createdAt: stored.createdAt,
    runtimeVersion: stored.runtimeVersion,
    launchAsset: launchAsset as ManifestAsset,
    assets,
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
