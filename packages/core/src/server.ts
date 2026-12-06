import { fromHex, toBase64Url } from "./hash.ts";
import { buildMultipart, randomBoundary } from "./multipart.ts";
import { type Directive, type Manifest, type ManifestAsset, PROTOCOL_VERSION } from "./protocol.ts";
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
}

/** Settings for one App. Code signing adds the key and Key ID here. */
export type AppConfig = Record<string, never>;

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

  return async (request) => {
    const url = new URL(request.url);
    if (!url.pathname.startsWith(`${basePath}/`)) return notFound();
    const [app, route, address, ...rest] = url.pathname.slice(basePath.length + 1).split("/");
    if (app === undefined || !Object.hasOwn(apps, app) || rest.length > 0) return notFound();
    const appUrl = `${url.origin}${basePath}/${app}`;

    if (route === "manifest" && address === undefined) {
      if (request.method !== "GET") return methodNotAllowed(UPDATE_CHECK_HEADERS);
      return updateCheck(request, { store, app, appUrl, defaultChannel });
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

interface UpdateCheckContext {
  store: Store;
  app: string;
  appUrl: string;
  defaultChannel: string;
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

  const state = await store.getReleaseState({ app, channel, runtimeVersion });
  if (state === undefined) return directiveResponse({ type: "noUpdateAvailable" });
  if (currentUpdateId === state.head.toLowerCase()) {
    return directiveResponse({ type: "noUpdateAvailable" });
  }
  const stored = await store.getManifest(app, state.head, platform);
  if (stored === undefined) return directiveResponse({ type: "noUpdateAvailable" });

  const toManifestAsset = (asset: AssetReference): ManifestAsset => ({
    hash: toBase64Url(fromHex(asset.address)),
    key: asset.key,
    contentType: asset.contentType,
    ...(asset.fileExtension === undefined ? {} : { fileExtension: asset.fileExtension }),
    url: `${appUrl}/assets/${asset.address}`,
  });
  return multipartResponse("manifest", {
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

function updateCheckError(status: 400 | 406, message: string): Response {
  return new Response(message, {
    status,
    headers: { ...UPDATE_CHECK_HEADERS, "content-type": "text/plain" },
  });
}

function directiveResponse(directive: Directive): Response {
  return multipartResponse("directive", directive);
}

function multipartResponse(name: "manifest" | "directive", body: Manifest | Directive): Response {
  const boundary = randomBoundary();
  const multipart = buildMultipart(boundary, [
    {
      headers: {
        "content-type": "application/json",
        "content-disposition": `form-data; name="${name}"`,
      },
      body: JSON.stringify(body),
    },
  ]);
  return new Response(multipart, {
    status: 200,
    headers: {
      ...UPDATE_CHECK_HEADERS,
      "content-type": `multipart/mixed; boundary=${boundary}`,
    },
  });
}
