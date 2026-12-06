// AWS Signature Version 4 for S3, written from AWS's public description of the algorithm, using
// only WebCrypto so it runs on every Host (ADR 0002). It signs headers for requests and query
// strings for presigned URLs.

export interface Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  /** For temporary credentials, such as a Lambda's. */
  sessionToken?: string;
}

export interface SignRequestOptions {
  method: string;
  /** The request URL, with its path already URI-encoded the way S3 expects. */
  url: URL;
  /** Headers to send and sign, such as content-type or if-match. */
  headers: Headers;
  /** Hex SHA-256 of the body. */
  payloadHash: string;
  credentials: Credentials;
  region: string;
  service?: string;
  date?: Date;
}

const ALGORITHM = "AWS4-HMAC-SHA256";

/**
 * Returns the headers to send: the given ones plus `x-amz-date`, `x-amz-content-sha256`,
 * `x-amz-security-token` for temporary credentials, and `authorization`.
 */
export async function signRequest(options: SignRequestOptions): Promise<Headers> {
  const { url, credentials, region } = options;
  const service = options.service ?? "s3";
  const { amzDate, day } = timestamps(options.date ?? new Date());

  const headers = new Headers(options.headers);
  headers.set("x-amz-date", amzDate);
  headers.set("x-amz-content-sha256", options.payloadHash);
  if (credentials.sessionToken) headers.set("x-amz-security-token", credentials.sessionToken);

  const signed = new Map<string, string>([["host", url.host]]);
  headers.forEach((value, name) => {
    signed.set(name.toLowerCase(), value.trim().replace(/\s+/g, " "));
  });
  const names = [...signed.keys()].sort();
  const signedHeaders = names.join(";");
  const canonicalRequest = [
    options.method,
    url.pathname || "/",
    canonicalQuery(url.searchParams),
    names.map((name) => `${name}:${signed.get(name)}\n`).join(""),
    signedHeaders,
    options.payloadHash,
  ].join("\n");

  const scope = `${day}/${region}/${service}/aws4_request`;
  const signature = await sign(credentials.secretAccessKey, day, region, service, [
    ALGORITHM,
    amzDate,
    scope,
    await sha256Hex(canonicalRequest),
  ]);
  headers.set(
    "authorization",
    `${ALGORITHM} Credential=${credentials.accessKeyId}/${scope},SignedHeaders=${signedHeaders},Signature=${signature}`,
  );
  return headers;
}

export interface PresignOptions {
  method: string;
  url: URL;
  credentials: Credentials;
  region: string;
  expiresInSeconds: number;
  service?: string;
  date?: Date;
}

/** A URL anyone can fetch until it expires, signed in its query string. */
export async function presignUrl(options: PresignOptions): Promise<string> {
  const { credentials, region } = options;
  const service = options.service ?? "s3";
  const { amzDate, day } = timestamps(options.date ?? new Date());
  const scope = `${day}/${region}/${service}/aws4_request`;

  const url = new URL(options.url);
  const query = url.searchParams;
  query.set("X-Amz-Algorithm", ALGORITHM);
  query.set("X-Amz-Credential", `${credentials.accessKeyId}/${scope}`);
  query.set("X-Amz-Date", amzDate);
  query.set("X-Amz-Expires", String(options.expiresInSeconds));
  if (credentials.sessionToken) query.set("X-Amz-Security-Token", credentials.sessionToken);
  query.set("X-Amz-SignedHeaders", "host");

  const canonical = canonicalQuery(query);
  const canonicalRequest = [
    options.method,
    url.pathname || "/",
    canonical,
    `host:${url.host}\n`,
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const signature = await sign(credentials.secretAccessKey, day, region, service, [
    ALGORITHM,
    amzDate,
    scope,
    await sha256Hex(canonicalRequest),
  ]);
  return `${url.origin}${url.pathname}?${canonical}&X-Amz-Signature=${signature}`;
}

/** RFC 3986 encoding: everything but letters, digits and `-._~`. */
export function uriEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** Parameters encoded and sorted by name, then value; a bare `?lifecycle` is `lifecycle=`. */
function canonicalQuery(params: URLSearchParams): string {
  return [...params]
    .map(([name, value]) => [uriEncode(name), uriEncode(value)] as const)
    .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`)
    .join("&");
}

function timestamps(date: Date): { amzDate: string; day: string } {
  const amzDate = date
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
  return { amzDate, day: amzDate.slice(0, 8) };
}

async function sign(
  secret: string,
  day: string,
  region: string,
  service: string,
  stringToSign: string[],
): Promise<string> {
  let key = await hmac(utf8(`AWS4${secret}`), day);
  key = await hmac(key, region);
  key = await hmac(key, service);
  key = await hmac(key, "aws4_request");
  return toHex(await hmac(key, stringToSign.join("\n")));
}

async function hmac(key: Uint8Array<ArrayBuffer>, data: string): Promise<Uint8Array<ArrayBuffer>> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, utf8(data)));
}

export async function sha256Hex(data: string | Uint8Array<ArrayBuffer>): Promise<string> {
  const bytes = typeof data === "string" ? utf8(data) : data;
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

/**
 * A string's UTF-8 bytes. TextEncoder always returns an ArrayBuffer-backed array; the Workers
 * runtime's types just don't say so, and WebCrypto wants it said.
 */
export function utf8(text: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(text) as Uint8Array<ArrayBuffer>;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
