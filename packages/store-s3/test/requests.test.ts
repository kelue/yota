// What the S3 Store sends, against a small in-memory S3 behind its `fetch` option: the parts a
// local MinIO can't show, such as paged listings and AWS's own URL style.

import { describe, expect, test } from "vitest";
import { createS3Store, S3Error, s3SettingsFromEnv } from "../src/index.ts";

const credentials = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret-example-key" };
const line = { app: "my-app", channel: "production", runtimeVersion: "1.0.0" };

const xmlEscape = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** An S3 that keeps objects in memory and lists one key per page. */
function fakeS3(bucketPath: (url: URL) => string[]) {
  const objects = new Map<string, string>();
  const requests: Request[] = [];
  const fetch = async (request: Request): Promise<Response> => {
    requests.push(request);
    const url = new URL(request.url);
    const key = bucketPath(url).map(decodeURIComponent).join("/");
    if (request.method === "PUT") {
      objects.set(key, await request.text());
      return new Response(null, { status: 200, headers: { etag: `"${objects.size}"` } });
    }
    if (url.searchParams.get("list-type") === "2") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
      const token = url.searchParams.get("continuation-token");
      const index = token ? Number(token.replace("page&", "")) : 0;
      const next = index + 1 < keys.length ? `page&${index + 1}` : undefined;
      return new Response(
        `<?xml version="1.0"?><ListBucketResult><IsTruncated>${next !== undefined}</IsTruncated>` +
          `<Contents><Key>${xmlEscape(keys[index] ?? "")}</Key></Contents>` +
          (next ? `<NextContinuationToken>${xmlEscape(next)}</NextContinuationToken>` : "") +
          "</ListBucketResult>",
      );
    }
    const body = objects.get(key);
    return body === undefined ? new Response(null, { status: 404 }) : new Response(body);
  };
  return { fetch, requests };
}

const update = (id: string) => ({ id, createdAt: "2026-01-01T00:00:00.000Z", platforms: [] });

describe("the S3 Store", () => {
  test("follows continuation tokens to list every Update", async () => {
    const s3 = fakeS3((url) => url.pathname.split("/").slice(2));
    const store = createS3Store({
      bucket: "updates",
      endpoint: "http://s3.test",
      credentials,
      fetch: s3.fetch,
    });
    const ids = ["a", "b", "c"].map((c) => `${c.repeat(8)}-0000-4000-8000-000000000000`);
    for (const id of ids) await store.putUpdate(line, update(id));

    const listed = await store.listUpdates(line);

    expect(listed.map((u) => u.id).sort()).toEqual(ids);
  });

  test("addresses AWS buckets by host name, signed for the region", async () => {
    const s3 = fakeS3((url) => url.pathname.split("/").slice(1));
    const store = createS3Store({
      bucket: "updates",
      region: "eu-west-1",
      credentials,
      fetch: s3.fetch,
    });

    await store.getReleaseState(line);
    const signedUrl = await store.assetUrl?.("my-app", "a".repeat(64), {
      mode: "signed",
      expiresInSeconds: 60,
    });

    const request = s3.requests[0] as Request;
    expect(request.url).toMatch(
      /^https:\/\/updates\.s3\.eu-west-1\.amazonaws\.com\/apps\/my-app\//,
    );
    expect(request.headers.get("authorization")).toMatch(/\/eu-west-1\/s3\/aws4_request,/);
    expect(signedUrl).toMatch(
      /^https:\/\/updates\.s3\.eu-west-1\.amazonaws\.com\/apps\/my-app\/assets\/a{64}\?.*X-Amz-Signature=/,
    );
  });

  test("explains a 403 AccessDenied, which S3 also sends for a missing key without ListBucket", async () => {
    const store = createS3Store({
      bucket: "updates",
      endpoint: "http://s3.test",
      credentials,
      fetch: async () =>
        new Response("<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>", {
          status: 403,
        }),
    });

    const error = await store.getUpdate(line, "missing").catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(S3Error);
    expect((error as S3Error).code).toBe("AccessDenied");
    expect((error as S3Error).message).toMatch(/answered 403 AccessDenied.*s3:ListBucket/);
    expect((error as S3Error).message).not.toContain(credentials.secretAccessKey);
  });

  test("explains a 403 to a HEAD too, which comes with no error body", async () => {
    const store = createS3Store({
      bucket: "updates",
      endpoint: "http://s3.test",
      credentials,
      fetch: async () => new Response(null, { status: 403 }),
    });

    const error = await store.hasAsset("my-app", "a".repeat(64)).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(S3Error);
    expect((error as S3Error).message).toMatch(/HEAD .* answered 403.*s3:ListBucket/);
  });
});

describe("s3SettingsFromEnv", () => {
  test("reads the AWS variables, preferring the S3-specific endpoint and AWS_REGION", () => {
    expect(
      s3SettingsFromEnv({
        AWS_ACCESS_KEY_ID: "id",
        AWS_SECRET_ACCESS_KEY: "secret",
        AWS_SESSION_TOKEN: "token",
        AWS_REGION: "eu-west-1",
        AWS_DEFAULT_REGION: "us-west-2",
        AWS_ENDPOINT_URL_S3: "http://minio:9000",
        AWS_ENDPOINT_URL: "http://elsewhere",
      }),
    ).toEqual({
      credentials: { accessKeyId: "id", secretAccessKey: "secret", sessionToken: "token" },
      region: "eu-west-1",
      endpoint: "http://minio:9000",
    });
    expect(
      s3SettingsFromEnv({
        AWS_ACCESS_KEY_ID: "id",
        AWS_SECRET_ACCESS_KEY: "secret",
        AWS_DEFAULT_REGION: "us-west-2",
        AWS_ENDPOINT_URL: "http://elsewhere",
      }),
    ).toEqual({
      credentials: { accessKeyId: "id", secretAccessKey: "secret" },
      region: "us-west-2",
      endpoint: "http://elsewhere",
    });
  });

  test("names the missing variables without echoing any value", () => {
    expect(() => s3SettingsFromEnv({ AWS_ACCESS_KEY_ID: "id" })).toThrow(
      /AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY/,
    );
  });
});
