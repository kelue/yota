import { fromBase64, sha256, toBase64Url, utf8 } from "./hash.ts";
import { importPublicKey, verify } from "./keys.ts";
import {
  dispositionName,
  type MultipartPart,
  multipartBoundary,
  parseMultipart,
} from "./multipart.ts";
import type { Manifest } from "./protocol.ts";
import { parseDictionary, serializeDictionary } from "./sfv.ts";
import type { Platform } from "./store.ts";

export interface UpdateCheckOptions {
  /** The App's manifest URL, such as `https://updates.example.com/my-app/manifest`. */
  url: string | URL;
  platform: Platform;
  runtimeVersion: string;
  /** Sent as `expo-channel-name`. Omit it to act like a binary built without a Channel. */
  channel?: string;
  /** Sent as `expo-current-update-id`: the Update the device is running. */
  currentUpdateId?: string;
  /** How to send requests: a core handler, or `fetch` for a deployed server. Defaults to `fetch`. */
  fetch?: (request: Request) => Promise<Response>;
  /**
   * Act like a device with code signing configured: send `expo-expect-signature` and require a
   * valid signature from this certificate and Key ID.
   */
  codeSigning?: CodeSigningOptions;
  /**
   * The `accept` header to send. Defaults to what devices send:
   * `multipart/mixed,application/expo+json,application/json`.
   */
  accept?: string;
}

export interface CodeSigningOptions {
  /**
   * The App's certificate, as `expo-updates codesigning:generate` writes it, or its public key
   * (SPKI). PEM either way.
   */
  certificate: string;
  /** The Key ID the device expects, as in the app config's `codeSigningMetadata.keyid`. */
  keyId: string;
}

export type UpdateCheckResult = (
  | {
      type: "manifest";
      manifest: Manifest;
      /** Every Asset downloaded and checked, launch Asset first, in Manifest order. */
      downloads: AssetDownload[];
    }
  | { type: "directive"; directive: ReceivedDirective }
) & {
  /** How the server encoded the answer: one multipart part, or a bare JSON Manifest. */
  format: "multipart" | "json";
  /** The Update check response's headers. */
  headers: Headers;
  /**
   * The signed unit: the multipart part, or for a JSON response the response itself, whose
   * headers carry `expo-signature`.
   */
  part: MultipartPart;
};

export interface AssetDownload {
  key: string;
  /** Bytes downloaded. */
  size: number;
}

/** A Directive as received: any `type`, with whatever parameters the server sent. */
export interface ReceivedDirective {
  type: string;
  parameters?: Record<string, unknown>;
}

/** Thrown when a response isn't what a device would accept. */
export class VerificationError extends Error {
  override name = "VerificationError";
}

/**
 * Runs an Update check the way a device does and checks the answer: the protocol headers, then
 * either a well-formed multipart body with exactly one part or a bare JSON Manifest, the
 * signature when one is expected, and for a Manifest, every Asset downloaded and matched against
 * its hash. Throws a VerificationError on the first problem.
 */
export async function verifyUpdateCheck(options: UpdateCheckOptions): Promise<UpdateCheckResult> {
  const send = options.fetch ?? fetch;
  const headers = new Headers({
    accept: options.accept ?? "multipart/mixed,application/expo+json,application/json",
    "expo-protocol-version": "1",
    "expo-platform": options.platform,
    "expo-runtime-version": options.runtimeVersion,
  });
  if (options.channel !== undefined) headers.set("expo-channel-name", options.channel);
  if (options.currentUpdateId !== undefined) {
    headers.set("expo-current-update-id", options.currentUpdateId);
  }
  let publicKey: CryptoKey | undefined;
  if (options.codeSigning) {
    publicKey = await importPublicKey(options.codeSigning.certificate);
    headers.set(
      "expo-expect-signature",
      `sig, ${serializeDictionary({ keyid: options.codeSigning.keyId, alg: ALGORITHM })}`,
    );
  }

  const response = await send(new Request(options.url, { headers }));
  if (response.status !== 200) {
    throw new VerificationError(`Update check answered with status ${response.status}`);
  }
  expectHeader(response.headers, "expo-protocol-version", "1");
  expectHeader(response.headers, "expo-sfv-version", "0");

  const contentType = response.headers.get("content-type");
  const mediaType = contentType?.split(";")[0]?.trim().toLowerCase();
  let format: UpdateCheckResult["format"];
  let part: MultipartPart;
  let name: string | undefined;
  if (mediaType === "application/json" || mediaType === "application/expo+json") {
    // A JSON response is a bare Manifest, with any signature in the response headers.
    format = "json";
    part = { headers: response.headers, body: await response.text() };
    name = "manifest";
  } else {
    format = "multipart";
    part = await readSinglePart(response, contentType);
    name = dispositionName(part.headers.get("content-disposition"));
  }
  if (options.codeSigning && publicKey) {
    await checkSignature(part, publicKey, options.codeSigning.keyId);
  }
  const body = parseJson(part.body);

  if (name === "directive") {
    if (!isObject(body) || typeof body.type !== "string") {
      throw new VerificationError("Directive has no type");
    }
    if (body.parameters !== undefined && !isObject(body.parameters)) {
      throw new VerificationError("Directive parameters is not an object");
    }
    const directive = body as unknown as ReceivedDirective;
    return { type: "directive", directive, format, headers: response.headers, part };
  }
  if (name === "manifest") {
    const manifest = checkManifestShape(body, options.runtimeVersion);
    const downloads: AssetDownload[] = [];
    for (const asset of [manifest.launchAsset, ...manifest.assets]) {
      downloads.push(await checkAsset(send, asset));
    }
    return { type: "manifest", manifest, downloads, format, headers: response.headers, part };
  }
  throw new VerificationError(`Unexpected part name: ${name}`);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function checkManifestShape(body: unknown, runtimeVersion: string): Manifest {
  if (!isObject(body)) throw new VerificationError("Manifest is not an object");
  if (typeof body.id !== "string" || !UUID.test(body.id)) {
    throw new VerificationError(`Manifest id is not a UUID: ${String(body.id)}`);
  }
  if (typeof body.createdAt !== "string" || Number.isNaN(Date.parse(body.createdAt))) {
    throw new VerificationError(`Manifest createdAt is not a date: ${String(body.createdAt)}`);
  }
  if (body.runtimeVersion !== runtimeVersion) {
    throw new VerificationError(
      `Manifest runtimeVersion is ${String(body.runtimeVersion)}, expected ${runtimeVersion}`,
    );
  }
  checkAssetShape(body.launchAsset, "launchAsset");
  if (!Array.isArray(body.assets)) throw new VerificationError("Manifest assets is not a list");
  body.assets.forEach((asset, index) => {
    checkAssetShape(asset, `assets[${index}]`);
  });
  if (!isObject(body.metadata)) throw new VerificationError("Manifest metadata is not an object");
  if (body.extra !== undefined && !isObject(body.extra)) {
    throw new VerificationError("Manifest extra is not an object");
  }
  return body as unknown as Manifest;
}

function checkAssetShape(asset: unknown, where: string): void {
  if (!isObject(asset)) throw new VerificationError(`Manifest ${where} is not an object`);
  for (const field of ["hash", "key", "contentType", "url"]) {
    if (typeof asset[field] !== "string" || asset[field] === "") {
      throw new VerificationError(`Manifest ${where}.${field} is missing`);
    }
  }
  if (asset.fileExtension !== undefined && !String(asset.fileExtension).startsWith(".")) {
    throw new VerificationError(`Manifest ${where}.fileExtension has no leading dot`);
  }
}

/** Downloads an Asset as a device would, and checks its content type and SHA-256. */
async function checkAsset(
  send: (request: Request) => Promise<Response>,
  asset: Manifest["launchAsset"],
): Promise<AssetDownload> {
  let response: Response;
  try {
    response = await send(new Request(asset.url, { headers: { accept: asset.contentType } }));
  } catch (error) {
    throw downloadFailed(asset, error);
  }
  if (response.status !== 200) {
    throw new VerificationError(`Asset ${asset.key} answered with status ${response.status}`);
  }
  const contentType = response.headers.get("content-type");
  if (contentType !== asset.contentType) {
    throw new VerificationError(
      `Asset ${asset.key} has content-type ${contentType}, expected ${asset.contentType}`,
    );
  }
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    throw downloadFailed(asset, error);
  }
  const hash = toBase64Url(await sha256(bytes));
  if (hash !== asset.hash) {
    throw new VerificationError(`Asset ${asset.key} has hash ${hash}, expected ${asset.hash}`);
  }
  return { key: asset.key, size: bytes.length };
}

/**
 * A network failure (DNS, a refused connection, a timeout, a dropped connection) while
 * downloading an Asset, told apart from the Update check failing. It names the Asset and where
 * it was fetched from, but never the URL's query: a presigned URL carries its signature and
 * credentials there.
 */
function downloadFailed(asset: Manifest["launchAsset"], error: unknown): VerificationError {
  const query = /[?#].*$/.exec(asset.url)?.[0];
  let reason = describeError(error);
  if (query !== undefined) reason = reason.replaceAll(query, "");
  return new VerificationError(
    `Asset ${asset.key} couldn't be downloaded from ${withoutQuery(asset.url)}: ${reason}`,
    { cause: error },
  );
}

/** A URL's scheme, host and path, without credentials, query or fragment. */
function withoutQuery(url: string): string {
  try {
    const { protocol, host, pathname } = new URL(url);
    return `${protocol}//${host}${pathname}`;
  } catch {
    return url.split(/[?#]/, 1)[0] ?? "";
  }
}

/** An error's message, with fetch's reason from `cause`: "fetch failed: Connect Timeout Error". */
function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause instanceof Error ? error.cause.message : "";
  return cause === "" ? error.message : `${error.message}: ${cause}`;
}

const ALGORITHM = "rsa-v1_5-sha256";

/** Reads a multipart/mixed body that must hold exactly one JSON part. */
async function readSinglePart(
  response: Response,
  contentType: string | null,
): Promise<MultipartPart> {
  const boundary = multipartBoundary(contentType);
  if (boundary === undefined) {
    throw new VerificationError(
      `Expected multipart/mixed with a boundary, or JSON, got ${contentType}`,
    );
  }
  let parts: MultipartPart[];
  try {
    parts = parseMultipart(await response.text(), boundary);
  } catch (error) {
    throw new VerificationError(`Malformed multipart body: ${(error as Error).message}`);
  }
  const [part, ...rest] = parts;
  if (part === undefined || rest.length > 0) {
    throw new VerificationError(`Expected exactly one part, got ${parts.length}`);
  }
  const mediaType = part.headers.get("content-type")?.split(";")[0]?.trim();
  if (mediaType !== "application/json") {
    throw new VerificationError(`Part content-type is ${part.headers.get("content-type")}`);
  }
  return part;
}

/** Checks a part's `expo-signature` the way `expo-updates` does on device. */
async function checkSignature(
  part: MultipartPart,
  publicKey: CryptoKey,
  expectedKeyId: string,
): Promise<void> {
  const header = part.headers.get("expo-signature");
  if (header === null) throw new VerificationError("The part has no expo-signature");
  let fields: ReturnType<typeof parseDictionary>;
  try {
    fields = parseDictionary(header);
  } catch (error) {
    throw new VerificationError(`Malformed expo-signature: ${(error as Error).message}`);
  }
  const sig = fields.get("sig");
  // The client's defaults when the signature leaves them out.
  const keyId = fields.get("keyid") ?? "root";
  const alg = fields.get("alg") ?? ALGORITHM;
  if (typeof sig !== "string") throw new VerificationError("expo-signature has no sig");
  if (keyId !== expectedKeyId) {
    throw new VerificationError(`Signed with Key ID ${String(keyId)}, expected ${expectedKeyId}`);
  }
  if (alg !== ALGORITHM) throw new VerificationError(`Unsupported signature alg ${String(alg)}`);
  let signature: Uint8Array<ArrayBuffer>;
  try {
    signature = fromBase64(sig);
  } catch {
    throw new VerificationError("expo-signature sig is not base64");
  }
  const valid = await verify(publicKey, signature, utf8(part.body));
  if (!valid) throw new VerificationError("The signature doesn't match the part body");
}

function expectHeader(headers: Headers, name: string, expected: string): void {
  const actual = headers.get(name);
  if (actual !== expected) {
    throw new VerificationError(`Expected ${name}: ${expected}, got ${actual}`);
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new VerificationError("Part body is not valid JSON");
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
