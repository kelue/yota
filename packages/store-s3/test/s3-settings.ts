import { type S3StoreOptions, signRequest } from "../src/index.ts";

/**
 * The S3 test service from YOTA_TEST_S3_* variables, or `undefined` to skip the tests that need
 * one. `ensureBucket` creates the bucket if it's missing.
 */
export function s3TestSettings():
  | (S3StoreOptions & { endpoint: string; ensureBucket(): Promise<void> })
  | undefined {
  const env = process.env;
  const endpoint = env.YOTA_TEST_S3_ENDPOINT;
  const bucket = env.YOTA_TEST_S3_BUCKET;
  const accessKeyId = env.YOTA_TEST_S3_ACCESS_KEY_ID;
  const secretAccessKey = env.YOTA_TEST_S3_SECRET_ACCESS_KEY;
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return undefined;
  const region = env.YOTA_TEST_S3_REGION || "us-east-1";
  const credentials = { accessKeyId, secretAccessKey };
  return {
    endpoint,
    bucket,
    region,
    credentials,
    async ensureBucket() {
      const url = new URL(`${endpoint.replace(/\/+$/, "")}/${bucket}`);
      const headers = await signRequest({
        method: "PUT",
        url,
        headers: new Headers(),
        payloadHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        credentials,
        region,
      });
      const response = await fetch(url, { method: "PUT", headers });
      const text = await response.text();
      if (!response.ok && !/BucketAlreadyOwnedByYou|BucketAlreadyExists/.test(text)) {
        throw new Error(`Can't create the test bucket ${bucket}: ${response.status} ${text}`);
      }
    },
  };
}
