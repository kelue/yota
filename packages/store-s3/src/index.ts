// The S3-compatible Store: AWS S3, R2's S3 API, MinIO and others, over SigV4-signed fetch with
// no SDK, so it runs on every Host (ADR 0002).
//
// Object keys, under an optional prefix, with every name escaped by `segment`:
//
//   apps/<app>/assets/<address>                         Asset bytes, with their Content-Type
//   apps/<app>/manifests/<update id>/<platform>.json    stored Manifests
//   apps/<app>/lines/<channel>/<runtime version>/updates/<update id>.json
//   apps/<app>/lines/<channel>/<runtime version>/state.json
//
// Release states are written with conditional PUTs (If-Match, or If-None-Match: * for a line's
// first state), and the version is the object's ETag. Each state document carries a unique write
// id, so writing the same state twice still gives a new ETag and a version is never reused.

import type {
  AssetDeliveryMode,
  Platform,
  ReleaseLine,
  ReleaseState,
  Store,
  StoredAsset,
  StoredManifest,
  UpdateRecord,
} from "@yotajs/core";
import { type Credentials, presignUrl, sha256Hex, signRequest, uriEncode } from "./sigv4.ts";

export type { Credentials } from "./sigv4.ts";
export { presignUrl, signRequest } from "./sigv4.ts";

export interface S3StoreOptions {
  bucket: string;
  /** Defaults to `us-east-1`. R2 uses `auto`. */
  region?: string;
  /**
   * The S3 API endpoint, such as `http://localhost:9000` for MinIO or an R2 account endpoint.
   * Defaults to AWS S3 in the region.
   */
  endpoint?: string;
  /**
   * Put the bucket in the path (`endpoint/bucket/key`) rather than the host name. Defaults to
   * true with a custom endpoint, which is what MinIO needs, and false for AWS.
   */
  pathStyle?: boolean;
  /** A key prefix, so several deployments can share a bucket. */
  prefix?: string;
  credentials: Credentials;
  /** How to send requests. Defaults to the global `fetch`. */
  fetch?: (request: Request) => Promise<Response>;
}

/** An S3 request failed. The message names the operation, status and S3 error code. */
export class S3Error extends Error {
  override name = "S3Error";
  readonly status: number;
  readonly code: string | undefined;
  constructor(message: string, status: number, code: string | undefined) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const ASSET_ADDRESS = /^[0-9a-f]{64}$/;
const MODES: readonly AssetDeliveryMode[] = ["proxied", "public", "signed"];
const LIST_READ_CONCURRENCY = 16;

export function createS3Store(options: S3StoreOptions): Store {
  const region = options.region ?? "us-east-1";
  const endpoint = new URL(options.endpoint ?? `https://s3.${region}.amazonaws.com`);
  const pathStyle = options.pathStyle ?? options.endpoint !== undefined;
  const trimmedPrefix = options.prefix?.replace(/^\/+|\/+$/g, "") ?? "";
  const prefix = trimmedPrefix ? `${trimmedPrefix}/` : "";
  const send = options.fetch ?? ((request: Request) => fetch(request));
  const { credentials, bucket } = options;

  /** The object URL, with each key segment encoded once, as SigV4 for S3 expects. */
  const objectUrl = (key: string, query = ""): URL => {
    const path = key.split("/").map(uriEncode).join("/");
    const base = pathStyle
      ? `${endpoint.origin}${endpoint.pathname.replace(/\/+$/, "")}/${bucket}`
      : `${endpoint.protocol}//${bucket}.${endpoint.host}`;
    return new URL(`${base}/${path}${query}`);
  };

  const request = async (
    method: string,
    url: URL,
    init: { headers?: Record<string, string>; body?: Uint8Array<ArrayBuffer> } = {},
  ): Promise<Response> => {
    const body = init.body;
    const headers = await signRequest({
      method,
      url,
      headers: new Headers(init.headers),
      payloadHash: await sha256Hex(body ?? new Uint8Array()),
      credentials,
      region,
    });
    return send(new Request(url, { method, headers, ...(body ? { body } : {}) }));
  };

  /**
   * Throws an S3Error naming what failed. A 403 gets the list-permission hint, whether it says
   * AccessDenied or, as for a HEAD, has no body to say anything.
   */
  const fail = async (operation: string, response: Response): Promise<never> => {
    const text = await response.text().catch(() => "");
    const code = /<Code>([^<]*)<\/Code>/.exec(text)?.[1];
    let message = `S3 ${operation} answered ${response.status}${code ? ` ${code}` : ""}`;
    if (response.status === 403 && (code === "AccessDenied" || code === undefined)) {
      message += `. If the object is missing, S3 answers 403 instead of 404 unless the credentials can list the bucket (s3:ListBucket)`;
    }
    throw new S3Error(message, response.status, code);
  };

  const getJson = async <T>(key: string): Promise<{ value: T; etag: string } | undefined> => {
    const response = await request("GET", objectUrl(key));
    if (response.status === 404) {
      await response.body?.cancel();
      return undefined;
    }
    if (!response.ok) return fail(`GET ${key}`, response);
    return { value: (await response.json()) as T, etag: response.headers.get("etag") ?? "" };
  };

  const putJson = async (key: string, value: unknown, headers: Record<string, string> = {}) =>
    request("PUT", objectUrl(key), {
      headers: { "content-type": "application/json", ...headers },
      body: new TextEncoder().encode(JSON.stringify(value)),
    });

  const putJsonOrFail = async (key: string, value: unknown) => {
    const response = await putJson(key, value);
    if (!response.ok) return fail(`PUT ${key}`, response);
    await response.body?.cancel();
  };

  const appKey = (app: string) => `${prefix}apps/${segment(app)}`;
  const lineKey = (line: ReleaseLine) =>
    `${appKey(line.app)}/lines/${segment(line.channel)}/${segment(line.runtimeVersion)}`;
  const stateKey = (line: ReleaseLine) => `${lineKey(line)}/state.json`;
  const updateKey = (line: ReleaseLine, id: string) =>
    `${lineKey(line)}/updates/${segment(id)}.json`;
  const manifestKey = (app: string, id: string, platform: Platform) =>
    `${appKey(app)}/manifests/${segment(id)}/${segment(platform)}.json`;
  const assetKey = (app: string, address: string) => `${appKey(app)}/assets/${address}`;

  return {
    assetDeliveryModes: MODES,

    async getReleaseState(line) {
      const stored = await getJson<{ state: ReleaseState }>(stateKey(line));
      return stored && { state: stored.value.state, version: stored.etag };
    },

    async compareAndSwapReleaseState(line, state, expectedVersion) {
      const condition: Record<string, string> =
        expectedVersion === undefined ? { "if-none-match": "*" } : { "if-match": expectedVersion };
      const response = await putJson(
        stateKey(line),
        { writeId: crypto.randomUUID(), state },
        condition,
      );
      // 412: another write got there first. 409: S3 saw concurrent conditional writes. 404:
      // If-Match on an object that's gone.
      if ([412, 409, 404].includes(response.status)) {
        await response.body?.cancel();
        return { swapped: false };
      }
      if (!response.ok) return fail(`PUT ${stateKey(line)}`, response);
      await response.body?.cancel();
      const version = response.headers.get("etag");
      if (!version) throw new S3Error("S3 PUT returned no ETag", response.status, undefined);
      return { swapped: true, version };
    },

    async getUpdate(line, id) {
      return (await getJson<UpdateRecord>(updateKey(line, id)))?.value;
    },
    putUpdate: (line, update) => putJsonOrFail(updateKey(line, update.id), update),
    async listUpdates(line) {
      const keys = await listKeys(`${lineKey(line)}/updates/`);
      // A few reads at a time: fast for long histories without opening a connection per Update.
      const updates: UpdateRecord[] = [];
      for (let i = 0; i < keys.length; i += LIST_READ_CONCURRENCY) {
        const batch = keys.slice(i, i + LIST_READ_CONCURRENCY);
        for (const stored of await Promise.all(batch.map((key) => getJson<UpdateRecord>(key)))) {
          if (stored) updates.push(stored.value);
        }
      }
      return updates;
    },

    async getManifest(app, id, platform) {
      return (await getJson<StoredManifest>(manifestKey(app, id, platform)))?.value;
    },
    putManifest: (app, id, platform, manifest) =>
      putJsonOrFail(manifestKey(app, id, platform), manifest),

    async hasAsset(app, address) {
      if (!ASSET_ADDRESS.test(address)) return false;
      const response = await request("HEAD", objectUrl(assetKey(app, address)));
      if (response.status === 404) return false;
      if (!response.ok) return fail(`HEAD ${assetKey(app, address)}`, response);
      return true;
    },

    async putAsset(app, address, asset) {
      if (!ASSET_ADDRESS.test(address)) throw new Error(`Not an Asset address: ${address}`);
      // If-None-Match: * makes the first writer win, so an existing Asset stays as it was.
      const response = await request("PUT", objectUrl(assetKey(app, address)), {
        headers: { "content-type": asset.contentType, "if-none-match": "*" },
        body: asset.bytes,
      });
      if ([412, 409].includes(response.status)) {
        await response.body?.cancel();
        return;
      }
      if (!response.ok) return fail(`PUT ${assetKey(app, address)}`, response);
      await response.body?.cancel();
    },

    async getAsset(app, address): Promise<StoredAsset | undefined> {
      if (!ASSET_ADDRESS.test(address)) return undefined;
      const response = await request("GET", objectUrl(assetKey(app, address)));
      if (response.status === 404) {
        await response.body?.cancel();
        return undefined;
      }
      if (!response.ok || !response.body) return fail(`GET ${assetKey(app, address)}`, response);
      return {
        contentType: response.headers.get("content-type") ?? "application/octet-stream",
        body: response.body as ReadableStream<Uint8Array<ArrayBuffer>>,
      };
    },

    async assetUrl(app, address, delivery) {
      const key = assetKey(app, address);
      if (delivery.mode === "public") {
        const path = key.split("/").map(uriEncode).join("/");
        return `${delivery.baseUrl.replace(/\/+$/, "")}/${path}`;
      }
      return presignUrl({
        method: "GET",
        url: objectUrl(key),
        credentials,
        region,
        expiresInSeconds: delivery.expiresInSeconds,
      });
    },
  };

  /** Every key under a prefix, following ListObjectsV2's continuation tokens. */
  async function listKeys(keyPrefix: string): Promise<string[]> {
    const keys: string[] = [];
    let token: string | undefined;
    do {
      const query = new URLSearchParams({ "list-type": "2", prefix: keyPrefix });
      if (token) query.set("continuation-token", token);
      const response = await request("GET", objectUrl("", `?${query}`));
      if (!response.ok) return fail(`LIST ${keyPrefix}`, response);
      const xml = await response.text();
      for (const match of xml.matchAll(/<Key>([^<]*)<\/Key>/g))
        keys.push(decodeXml(match[1] ?? ""));
      const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
      token = truncated
        ? decodeXml(/<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml)?.[1] ?? "")
        : undefined;
    } while (token);
    return keys;
  }
}

/**
 * A name as one key segment: `%`-escaped like a URI component, dots included, so names with
 * `/`, `.` or `..` can neither collide nor look like path segments to a URL parser.
 */
function segment(name: string): string {
  return uriEncode(name).replaceAll(".", "%2E");
}

function decodeXml(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#([0-9]+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

/**
 * Credentials and endpoint settings from the AWS standard environment variables:
 * `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_REGION` (then
 * `AWS_DEFAULT_REGION`) and `AWS_ENDPOINT_URL_S3` (then `AWS_ENDPOINT_URL`).
 */
export function s3SettingsFromEnv(env: Record<string, string | undefined>): {
  credentials: Credentials;
  region?: string;
  endpoint?: string;
} {
  const accessKeyId = env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = env.AWS_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey) {
    throw new Error("The S3 Store needs AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY");
  }
  const region = env.AWS_REGION || env.AWS_DEFAULT_REGION;
  const endpoint = env.AWS_ENDPOINT_URL_S3 || env.AWS_ENDPOINT_URL;
  return {
    credentials: {
      accessKeyId,
      secretAccessKey,
      ...(env.AWS_SESSION_TOKEN ? { sessionToken: env.AWS_SESSION_TOKEN } : {}),
    },
    ...(region ? { region } : {}),
    ...(endpoint ? { endpoint } : {}),
  };
}
