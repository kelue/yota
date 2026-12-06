// Reads signing keys from an AWS Secrets Manager secret with one SigV4-signed `fetch`, no SDK.

import { type Credentials, signRequest } from "@yotajs/store-s3";

type Env = Record<string, string | undefined>;

export interface ReadKeysSecretOptions {
  /** The secret's name or ARN. */
  secretId: string;
  credentials: Credentials;
  env: Env;
  fetch: (request: Request) => Promise<Response>;
}

/**
 * The secret's JSON map from App slug to PEM. The region comes from the ARN, if it's one, then
 * `AWS_REGION`; the endpoint from `AWS_ENDPOINT_URL_SECRETS_MANAGER`, then `AWS_ENDPOINT_URL`.
 * Errors name the secret and what Secrets Manager answered, never the secret's contents.
 */
export async function readKeysSecret(
  options: ReadKeysSecretOptions,
): Promise<Record<string, string>> {
  const { secretId, env } = options;
  const arnRegion = /^arn:[^:]+:secretsmanager:([^:]+):/.exec(secretId)?.[1];
  const region = arnRegion || env.AWS_REGION || env.AWS_DEFAULT_REGION || "us-east-1";
  const endpoint =
    env.AWS_ENDPOINT_URL_SECRETS_MANAGER ||
    env.AWS_ENDPOINT_URL ||
    `https://secretsmanager.${region}.amazonaws.com`;
  const url = new URL("/", endpoint);
  const body = new TextEncoder().encode(JSON.stringify({ SecretId: secretId }));
  const headers = await signRequest({
    method: "POST",
    url,
    headers: new Headers({
      "content-type": "application/x-amz-json-1.1",
      "x-amz-target": "secretsmanager.GetSecretValue",
    }),
    payloadHash: await sha256Hex(body),
    credentials: options.credentials,
    region,
    service: "secretsmanager",
  });
  const response = await options.fetch(new Request(url, { method: "POST", headers, body }));

  const failure = `Can't read the keys secret ${secretId}`;
  if (!response.ok) {
    const error = (await response.json().catch(() => ({}))) as {
      __type?: string;
      message?: string;
    };
    const type = error.__type?.split("#").pop();
    throw new Error(
      `${failure}: Secrets Manager answered ${response.status}${type ? ` ${type}` : ""}${error.message ? `: ${error.message}` : ""}`,
    );
  }
  const { SecretString } = (await response.json()) as { SecretString?: unknown };
  if (typeof SecretString !== "string") {
    throw new Error(`${failure}: it has no secret string. Store the keys as JSON text`);
  }
  let keys: unknown;
  try {
    keys = JSON.parse(SecretString);
  } catch {
    keys = undefined;
  }
  if (
    typeof keys !== "object" ||
    keys === null ||
    Array.isArray(keys) ||
    Object.values(keys).some((pem) => typeof pem !== "string")
  ) {
    throw new Error(`${failure}: it must be a JSON object from App slug to PEM`);
  }
  return keys as Record<string, string>;
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}
