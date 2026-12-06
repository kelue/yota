// Runs against a real S3-compatible service, MinIO in CI. Set YOTA_TEST_S3_ENDPOINT,
// YOTA_TEST_S3_BUCKET, YOTA_TEST_S3_ACCESS_KEY_ID and YOTA_TEST_S3_SECRET_ACCESS_KEY to run it;
// without them it's skipped. See CONTRIBUTING.md for the docker command.

import { storeConformanceTests } from "@yotajs/core/conformance";
import { beforeAll, describe, expect, test } from "vitest";
import { createS3Store, S3Error, type S3StoreOptions } from "../src/index.ts";
import { s3TestSettings } from "./s3-settings.ts";

const settings = s3TestSettings();

describe.skipIf(!settings)("the S3 Store against a real S3-compatible service", async () => {
  const options = settings as S3StoreOptions;
  // Each case gets its own prefix in the shared bucket. The odd characters make S3 escape the
  // keys it lists, so listing has to unescape them.
  const fresh = () =>
    createS3Store({ ...options, prefix: `test/${crypto.randomUUID()}/a&b <"c'd">` });

  beforeAll(async () => {
    await settings?.ensureBucket();
  });

  const cases = settings ? await storeConformanceTests({ createStore: fresh }) : [];
  describe("passes the conformance suite", () => {
    for (const { name, run } of cases) test(name, run);
  });

  test("names the failed request and status for bad credentials, and leaks no secret", async () => {
    const secretAccessKey = "not-the-real-secret-0123456789";
    const store = createS3Store({
      ...options,
      prefix: `test/${crypto.randomUUID()}`,
      credentials: { accessKeyId: "nobody", secretAccessKey },
    });

    const error = await store
      .getReleaseState({ app: "my-app", channel: "production", runtimeVersion: "1" })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(S3Error);
    expect((error as S3Error).status).toBe(403);
    expect((error as S3Error).message).toMatch(/GET .*state\.json answered 403/);
    expect((error as S3Error).code).toBe("InvalidAccessKeyId");
    expect(JSON.stringify(error) + String(error)).not.toContain(secretAccessKey);
  });
});
