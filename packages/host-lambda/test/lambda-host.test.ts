import { createHash, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { type ExportReader, publish, verifyUpdateCheck } from "@yotajs/core";
import { createS3Store } from "@yotajs/store-s3";
import { describe, expect, test } from "vitest";
import { createLambdaHandler, type LambdaHttpEvent, type LambdaHttpResult } from "../src/index.ts";
import { type FakeAws, fakeAws } from "./fake-aws.ts";

const releaseLine = { app: "my-app", channel: "production", runtimeVersion: "1.0.0" };
const awsEnv = {
  AWS_REGION: "us-east-1",
  AWS_ACCESS_KEY_ID: "ASIAEXAMPLE",
  AWS_SECRET_ACCESS_KEY: "lambda-role-secret",
  AWS_SESSION_TOKEN: "lambda-role-session",
};
const baseEnv = { ...awsEnv, YOTA_APPS: "my-app", YOTA_STORE: "s3", YOTA_STORE_BUCKET: "updates" };

const fixtures = {
  "an API Gateway HTTP API event": "http-api-event.json",
  "a Lambda Function URL event": "function-url-event.json",
} as const;
type Kind = keyof typeof fixtures;
const kinds = Object.keys(fixtures) as Kind[];

/** A fixture event, fresh each time, with a different path if given. */
function event(kind: Kind, rawPath?: string): LambdaHttpEvent {
  const url = new URL(`fixtures/${fixtures[kind]}`, import.meta.url);
  const parsed = JSON.parse(readFileSync(url, "utf8")) as LambdaHttpEvent;
  if (rawPath !== undefined) {
    parsed.rawPath = rawPath;
    parsed.requestContext.http.path = rawPath;
  }
  return parsed;
}

const md5 = (bytes: Uint8Array | string) => createHash("md5").update(bytes).digest("hex");
const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

// Text, but with a byte order mark and non-ASCII characters that must survive as they are.
const bundle = "\uFEFFconsole.log('hello from Lambda — ✓');";
// The start of a PNG: 0x89 and the bytes after it aren't valid UTF-8.
const image = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00, 0xfe]);

const smallExport: ExportReader = {
  async readFile(path) {
    const files: Record<string, Uint8Array<ArrayBuffer> | string> = {
      "bundle.js": bundle,
      [`assets/${md5(image)}`]: image,
      "metadata.json": JSON.stringify({
        fileMetadata: {
          ios: { bundle: "bundle.js", assets: [{ path: `assets/${md5(image)}`, ext: "png" }] },
        },
      }),
    };
    const file = files[path];
    if (file === undefined) throw new Error(`missing ${path}`);
    return typeof file === "string" ? new TextEncoder().encode(file) : file;
  },
};

/** Publishes the small export into the fake S3 bucket the Lambda Host reads. */
function publishTo(aws: FakeAws) {
  const store = createS3Store({
    bucket: "updates",
    region: "us-east-1",
    credentials: { accessKeyId: "publisher", secretAccessKey: "publisher-secret" },
    fetch: aws.fetch,
  });
  return publish({ store, releaseLine, expoExport: smallExport });
}

/** A throwaway key pair in the formats `expo-updates codesigning:generate` writes. */
function keyPair() {
  return generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
}

/**
 * A `fetch` that delivers each request to the Lambda handler the way API Gateway or a Function
 * URL would: as the fixture event with the request's method, path, query and headers.
 */
function viaLambda(
  handler: (event: LambdaHttpEvent) => Promise<LambdaHttpResult>,
  kind: Kind,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const url = new URL(request.url);
    const lambdaEvent = event(kind, url.pathname);
    lambdaEvent.rawQueryString = url.search.slice(1);
    lambdaEvent.requestContext.http.method = request.method;
    lambdaEvent.headers = { host: url.host, "x-forwarded-proto": "https" };
    request.headers.forEach((value, name) => {
      (lambdaEvent.headers as Record<string, string>)[name] = value;
    });
    const result = await handler(lambdaEvent);
    const body = result.isBase64Encoded ? Buffer.from(result.body, "base64") : result.body;
    return new Response(body, { status: result.statusCode, headers: result.headers ?? {} });
  };
}

describe("the Lambda Host", () => {
  test.each(kinds)("answers an Update check from %s", async (kind) => {
    const aws = fakeAws();
    const { update } = await publishTo(aws);
    const handler = createLambdaHandler({ env: baseEnv, fetch: aws.fetch, logger: () => {} });

    const result = await handler(event(kind));

    const domain = event(kind).requestContext.domainName;
    expect(result.statusCode).toBe(200);
    expect(result.headers?.["content-type"]).toMatch(/^multipart\/mixed; boundary=/);
    expect(result.isBase64Encoded).toBe(false);
    expect(result.body).toContain(update.id);
    expect(result.body).toContain(`https://${domain}/my-app/assets/`);
  });

  test.each(kinds)("base64-encodes a binary Asset for %s", async (kind) => {
    const aws = fakeAws();
    await publishTo(aws);
    const handler = createLambdaHandler({ env: baseEnv, fetch: aws.fetch, logger: () => {} });

    const result = await handler(event(kind, `/my-app/assets/${sha256Hex(image)}`));

    expect(result.statusCode).toBe(200);
    expect(result.headers?.["content-type"]).toBe("image/png");
    expect(result.isBase64Encoded).toBe(true);
    expect(new Uint8Array(Buffer.from(result.body, "base64"))).toEqual(image);
  });

  test.each(kinds)("sends a text Asset as text for %s", async (kind) => {
    const aws = fakeAws();
    await publishTo(aws);
    const handler = createLambdaHandler({ env: baseEnv, fetch: aws.fetch, logger: () => {} });
    const address = sha256Hex(new TextEncoder().encode(bundle));

    const result = await handler(event(kind, `/my-app/assets/${address}`));

    expect(result.statusCode).toBe(200);
    expect(result.isBase64Encoded).toBe(false);
    expect(result.body).toBe(bundle);
  });
});

describe("the Lambda Host's signing keys", () => {
  test.each(kinds)(
    "come from a Secrets Manager secret, read once per container, for %s",
    async (kind) => {
      const { privateKey, publicKey } = keyPair();
      const aws = fakeAws();
      aws.secrets.set(
        "yota/signing-keys",
        JSON.stringify({ "my-app": privateKey, "another-deployments-app": "not used here" }),
      );
      const { update } = await publishTo(aws);
      const handler = createLambdaHandler({
        env: { ...baseEnv, YOTA_KEYS_SECRET_ID: "yota/signing-keys" },
        fetch: aws.fetch,
        logger: () => {},
      });
      const check = () =>
        verifyUpdateCheck({
          url: `https://${event(kind).requestContext.domainName}/my-app/manifest`,
          platform: "ios",
          runtimeVersion: "1.0.0",
          codeSigning: { certificate: publicKey, keyId: "my-app" },
          fetch: viaLambda(handler, kind),
        });

      const first = await check();
      const second = await check();

      expect(first.type === "manifest" && first.manifest.id).toBe(update.id);
      expect(first.type === "manifest" && first.downloads).toHaveLength(2);
      expect(second.type).toBe("manifest");
      const secretRequests = aws.requests.filter((r) => r.url.includes("secretsmanager."));
      expect(secretRequests).toHaveLength(1);
      const [request] = secretRequests as [Request];
      expect(request.url).toBe("https://secretsmanager.us-east-1.amazonaws.com/");
      expect(request.headers.get("x-amz-target")).toBe("secretsmanager.GetSecretValue");
      expect(request.headers.get("x-amz-security-token")).toBe(awsEnv.AWS_SESSION_TOKEN);
      expect(request.headers.get("authorization")).toMatch(
        /Credential=ASIAEXAMPLE\/\d{8}\/us-east-1\/secretsmanager\/aws4_request,/,
      );
      expect(await request.json()).toEqual({ SecretId: "yota/signing-keys" });
    },
  );
});

describe("the Lambda Host's keys secret", () => {
  const arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:yota/keys-AbCdEf";
  test.each([
    ["in the ARN's region", arn, {}, "https://secretsmanager.eu-west-1.amazonaws.com/"],
    [
      "at AWS_ENDPOINT_URL_SECRETS_MANAGER",
      "yota/keys",
      { AWS_ENDPOINT_URL_SECRETS_MANAGER: "http://secretsmanager.localhost.test:4566" },
      "http://secretsmanager.localhost.test:4566/",
    ],
  ])("is read %s", async (_, secretId, extraEnv, url) => {
    const { privateKey } = keyPair();
    const aws = fakeAws();
    aws.secrets.set(secretId, JSON.stringify({ "my-app": privateKey }));
    await publishTo(aws);
    const handler = createLambdaHandler({
      env: { ...baseEnv, ...extraEnv, YOTA_KEYS_SECRET_ID: secretId },
      fetch: aws.fetch,
      logger: () => {},
    });

    const result = await handler(event("a Lambda Function URL event"));

    expect(result.statusCode).toBe(200);
    const request = aws.requests.find((r) => r.url.includes("secretsmanager."));
    expect(request?.url).toBe(url);
    expect(request?.headers.get("authorization")).toMatch(
      new RegExp(`/${url.includes("eu-west-1") ? "eu-west-1" : "us-east-1"}/secretsmanager/`),
    );
  });
});

/** A handler whose log lines are collected. */
function loggedHandler(env: Record<string, string>, aws: FakeAws) {
  const logs: Array<Record<string, unknown>> = [];
  const handler = createLambdaHandler({
    env,
    fetch: aws.fetch,
    logger: (entry) => logs.push({ ...entry }),
  });
  return { handler, logs };
}

describe("the Lambda Host when it can't start", () => {
  test("answers 500, logs why without secrets, and tries again on the next invocation", async () => {
    const { privateKey } = keyPair();
    const aws = fakeAws();
    await publishTo(aws);
    const { handler, logs } = loggedHandler(
      { ...baseEnv, YOTA_KEYS_SECRET_ID: "yota/signing-keys" },
      aws,
    );

    const failed = await handler(event("an API Gateway HTTP API event"));
    aws.secrets.set("yota/signing-keys", JSON.stringify({ "my-app": privateKey }));
    const recovered = await handler(event("an API Gateway HTTP API event"));

    expect(failed.statusCode).toBe(500);
    expect(failed.body).toBe("Internal server error");
    expect(logs).toContainEqual({
      level: "error",
      event: "startupError",
      message: expect.stringMatching(/yota\/signing-keys.*400 ResourceNotFoundException/),
    });
    expect(JSON.stringify(logs)).not.toContain(awsEnv.AWS_SECRET_ACCESS_KEY);
    expect(recovered.statusCode).toBe(200);
  });

  test.each([
    [
      "a secret that isn't a map of PEMs",
      { YOTA_KEYS_SECRET_ID: "keys" },
      (aws: FakeAws) => aws.secrets.set("keys", JSON.stringify({ "my-app": 42 })),
      /keys.*JSON object from App slug to PEM/,
    ],
    [
      "an App with a key both in its variable and in the secret",
      { YOTA_KEYS_SECRET_ID: "keys", YOTA_APP_MY_APP_PRIVATE_KEY: "pem" },
      (aws: FakeAws) => aws.secrets.set("keys", JSON.stringify({ "my-app": "pem" })),
      /my-app.*both.*YOTA_APP_MY_APP_PRIVATE_KEY.*secret/,
    ],
    [
      "a key file",
      { YOTA_APP_MY_APP_PRIVATE_KEY_FILE: "/var/task/key.pem" },
      () => {},
      /my-app.*key file.*YOTA_KEYS_SECRET_ID/,
    ],
    [
      "a local-disk Store",
      { YOTA_STORE: "fs", YOTA_STORE_ROOT: "/tmp/yota" },
      () => {},
      /YOTA_STORE=s3/,
    ],
    ["invalid configuration", { YOTA_APPS: "" }, () => {}, /YOTA_APPS/],
  ])("says so for %s", async (_, extraEnv, arrange, message) => {
    const aws = fakeAws();
    arrange(aws);
    const { handler, logs } = loggedHandler({ ...baseEnv, ...extraEnv }, aws);

    const result = await handler(event("a Lambda Function URL event"));

    expect(result.statusCode).toBe(500);
    expect(logs).toContainEqual(
      expect.objectContaining({ event: "startupError", message: expect.stringMatching(message) }),
    );
  });
});

describe("the Lambda Host's requests", () => {
  test("refuses an event in another payload format, naming the one it needs", async () => {
    const aws = fakeAws();
    const { handler, logs } = loggedHandler(baseEnv, aws);
    const restApiEvent = { ...event("an API Gateway HTTP API event"), version: "1.0" };

    const result = await handler(restApiEvent);

    expect(result.statusCode).toBe(500);
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "unhandledError",
        message: expect.stringMatching(/payload format version 2\.0.*1\.0/),
      }),
    );
  });

  test("serves under a named stage's path when YOTA_BASE_PATH names it", async () => {
    const aws = fakeAws();
    await publishTo(aws);
    const { handler } = loggedHandler({ ...baseEnv, YOTA_BASE_PATH: "/prod" }, aws);

    const result = await handler(event("an API Gateway HTTP API event", "/prod/my-app/manifest"));

    const domain = event("an API Gateway HTTP API event").requestContext.domainName;
    expect(result.statusCode).toBe(200);
    expect(result.body).toContain(`https://${domain}/prod/my-app/assets/`);
  });

  test("builds Asset URLs from YOTA_PUBLIC_URL, for a CDN in front", async () => {
    const aws = fakeAws();
    await publishTo(aws);
    const { handler } = loggedHandler(
      { ...baseEnv, YOTA_PUBLIC_URL: "https://ota.example.com" },
      aws,
    );

    const result = await handler(event("a Lambda Function URL event"));

    expect(result.statusCode).toBe(200);
    expect(result.body).toContain("https://ota.example.com/my-app/assets/");
  });
});
