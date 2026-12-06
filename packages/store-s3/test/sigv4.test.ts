import { describe, expect, test } from "vitest";
import { presignUrl, signRequest } from "../src/sigv4.ts";

// The worked examples from AWS's S3 Signature Version 4 documentation, with its example
// credentials. Matching their signatures exactly checks the whole signing chain.
const credentials = {
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
};
const date = new Date("2013-05-24T00:00:00Z");
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function signatureOf(headers: Headers): string | undefined {
  return /Signature=([0-9a-f]{64})/.exec(headers.get("authorization") ?? "")?.[1];
}

describe("signRequest", () => {
  test("signs AWS's GET Object example", async () => {
    const headers = await signRequest({
      method: "GET",
      url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
      headers: new Headers({ range: "bytes=0-9" }),
      payloadHash: EMPTY_SHA256,
      credentials,
      region: "us-east-1",
      date,
    });

    expect(headers.get("x-amz-date")).toBe("20130524T000000Z");
    expect(headers.get("x-amz-content-sha256")).toBe(EMPTY_SHA256);
    expect(headers.get("authorization")).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request," +
        "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date," +
        "Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
  });

  test("signs AWS's PUT Object example", async () => {
    const headers = await signRequest({
      method: "PUT",
      url: new URL("https://examplebucket.s3.amazonaws.com/test%24file.text"),
      headers: new Headers({
        date: "Fri, 24 May 2013 00:00:00 GMT",
        "x-amz-storage-class": "REDUCED_REDUNDANCY",
      }),
      payloadHash: "44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072",
      credentials,
      region: "us-east-1",
      date,
    });

    expect(signatureOf(headers)).toBe(
      "98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd",
    );
    expect(headers.get("authorization")).toContain(
      "SignedHeaders=date;host;x-amz-content-sha256;x-amz-date;x-amz-storage-class,",
    );
  });

  test("signs AWS's GET Bucket Lifecycle example, with a query parameter without a value", async () => {
    const headers = await signRequest({
      method: "GET",
      url: new URL("https://examplebucket.s3.amazonaws.com/?lifecycle"),
      headers: new Headers(),
      payloadHash: EMPTY_SHA256,
      credentials,
      region: "us-east-1",
      date,
    });

    expect(signatureOf(headers)).toBe(
      "fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543",
    );
  });

  test("signs AWS's List Objects example, sorting the query", async () => {
    const headers = await signRequest({
      method: "GET",
      url: new URL("https://examplebucket.s3.amazonaws.com/?prefix=J&max-keys=2"),
      headers: new Headers(),
      payloadHash: EMPTY_SHA256,
      credentials,
      region: "us-east-1",
      date,
    });

    expect(signatureOf(headers)).toBe(
      "34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7",
    );
  });

  test("signs a session token from temporary credentials", async () => {
    const headers = await signRequest({
      method: "GET",
      url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
      headers: new Headers(),
      payloadHash: EMPTY_SHA256,
      credentials: { ...credentials, sessionToken: "session-token" },
      region: "us-east-1",
      date,
    });

    expect(headers.get("x-amz-security-token")).toBe("session-token");
    expect(headers.get("authorization")).toContain(
      "SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token,",
    );
  });
});

describe("presignUrl", () => {
  test("presigns AWS's query-string example", async () => {
    const url = await presignUrl({
      method: "GET",
      url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
      credentials,
      region: "us-east-1",
      expiresInSeconds: 86_400,
      date,
    });

    expect(url).toBe(
      "https://examplebucket.s3.amazonaws.com/test.txt" +
        "?X-Amz-Algorithm=AWS4-HMAC-SHA256" +
        "&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request" +
        "&X-Amz-Date=20130524T000000Z" +
        "&X-Amz-Expires=86400" +
        "&X-Amz-SignedHeaders=host" +
        "&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404",
    );
  });
});
