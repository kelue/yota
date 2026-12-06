import { describe, expect, test } from "vitest";
import {
  createMemoryStore,
  createServer,
  type Handler,
  publish,
  verifyUpdateCheck,
} from "../src/index.ts";
import { APP, fixtureExport, manifestUrl, testKey, updateCheck } from "./helpers.ts";

const releaseLine = { app: APP, channel: "production", runtimeVersion: "1.0.0" };

async function publishedDeployment(): Promise<{ handler: Handler; updateId: string }> {
  const store = createMemoryStore();
  const handler = createServer({
    store,
    apps: { [APP]: { privateKey: await testKey("pkcs1", "private-key") } },
  });
  const published = await publish({ store, releaseLine, expoExport: fixtureExport() });
  return { handler, updateId: published.update.id };
}

/** A device-like Update check with this accept header, verified end to end. */
function checkAccepting(handler: Handler, accept: string, runtimeVersion = "1.0.0") {
  return verifyUpdateCheck({
    fetch: handler,
    url: manifestUrl(),
    platform: "ios",
    runtimeVersion,
    accept,
  });
}

/** The raw response to an Update check with this accept header. */
function rawCheck(
  handler: Handler,
  accept: string | undefined,
  extra: Record<string, string> = {},
) {
  const request = updateCheck({
    "expo-platform": "ios",
    "expo-runtime-version": "1.0.0",
    ...extra,
  });
  const headers = new Headers(request.headers);
  if (accept === undefined) headers.delete("accept");
  else headers.set("accept", accept);
  return handler(new Request(request.url, { headers }));
}

describe("content negotiation", () => {
  test.each([
    [
      "the protocol's example header",
      "application/expo+json;q=0.9, application/json;q=0.8, multipart/mixed",
    ],
    ["multipart with a lower q than JSON", "application/json, multipart/mixed;q=0.1"],
    ["multipart/*", "multipart/*"],
    ["*/*", "*/*"],
    ["mixed case", "Multipart/Mixed"],
    ["a quoted q, which is invalid, so the range is ignored", 'multipart/mixed;q="0", */*'],
  ])("answers multipart when it's acceptable: %s", async (_, accept) => {
    const { handler } = await publishedDeployment();

    const result = await checkAccepting(handler, accept);

    expect(result.format).toBe("multipart");
    expect(result.headers.get("content-type")).toMatch(/^multipart\/mixed; boundary=/);
  });

  test.each([
    ["no accept header", undefined],
    ["an empty accept header", ""],
  ])("answers multipart when there is %s", async (_, accept) => {
    const { handler } = await publishedDeployment();

    const response = await rawCheck(handler, accept);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^multipart\/mixed; boundary=/);
  });

  test.each([
    ["application/expo+json", "application/expo+json"],
    ["application/json", "application/json"],
    ["application/json, application/expo+json;q=0.5", "application/json"],
    ["application/json;q=0.5, application/expo+json;q=0.9", "application/expo+json"],
    ["application/*", "application/expo+json"],
    ["multipart/mixed;q=0, application/json", "application/json"],
    ["Application/JSON", "application/json"],
    ["*/*, multipart/mixed;q=0", "application/expo+json"],
    ["*/*;q=0.5, multipart/*;q=0, application/json", "application/json"],
    // Media-range parameters must be satisfied (RFC 9110 section 12.5.1). JSON bodies are UTF-8.
    ["application/json; charset=utf-8", "application/json"],
    ['application/json;charset="UTF-8"', "application/json"],
    ["application/json;profile=foo, application/expo+json;q=0.5", "application/expo+json"],
    ["multipart/mixed;foo=bar, application/json", "application/json"],
    ['application/expo+json;q=0.5, application/json;profile="a,b;c"', "application/expo+json"],
    [
      'application/expo+json;q=0.1, application/json;profile="a, application/json, b"',
      "application/expo+json",
    ],
    [
      "application/expo+json, application/expo+json;charset=utf-8;q=0, application/json;q=0.5",
      "application/json",
    ],
    // A quoted q is invalid (RFC 9110 qvalue), so that range is ignored, not read as q=0.
    [
      'multipart/mixed;q=0, application/expo+json;q="0", application/*;q=0.5',
      "application/expo+json",
    ],
  ])("answers a Manifest as a JSON body when only JSON is acceptable: %s", async (accept, type) => {
    const { handler, updateId } = await publishedDeployment();

    const result = await checkAccepting(handler, accept);

    expect(result.format).toBe("json");
    expect(result.type === "manifest" && result.manifest.id).toBe(updateId);
    expect(result.headers.get("content-type")).toBe(type);
  });

  test("JSON responses carry the protocol and caching headers", async () => {
    const { handler } = await publishedDeployment();

    const response = await rawCheck(handler, "application/json");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.get("expo-protocol-version")).toBe("1");
    expect(response.headers.get("expo-sfv-version")).toBe("0");
    expect(response.headers.get("cache-control")).toBe("private, max-age=0");
  });

  test("a signed JSON Manifest carries expo-signature as a response header", async () => {
    const { handler } = await publishedDeployment();

    const result = await verifyUpdateCheck({
      fetch: handler,
      url: manifestUrl(),
      platform: "ios",
      runtimeVersion: "1.0.0",
      accept: "application/expo+json",
      codeSigning: { certificate: await testKey("pkcs1", "certificate"), keyId: APP },
    });

    expect(result.format).toBe("json");
    expect(result.headers.get("expo-signature")).toMatch(
      /^sig="[A-Za-z0-9+/]+={0,2}", keyid="my-app", alg="rsa-v1_5-sha256"$/,
    );
  });

  test("a tampered signed JSON Manifest fails verification", async () => {
    const { handler } = await publishedDeployment();
    const tampered: Handler = async (request) => {
      const response = await handler(request);
      if (!new URL(request.url).pathname.endsWith("/manifest")) return response;
      const body = (await response.text()).replace('"metadata":{}', '"metadata":{"a":"b"}');
      return new Response(body, response);
    };

    const check = verifyUpdateCheck({
      fetch: tampered,
      url: manifestUrl(),
      platform: "ios",
      runtimeVersion: "1.0.0",
      accept: "application/json",
      codeSigning: { certificate: await testKey("pkcs1", "certificate"), keyId: APP },
    });

    await expect(check).rejects.toThrow(/signature doesn't match/);
  });

  test.each([
    ["nothing is published", { "expo-runtime-version": "2.0.0" }],
    ["the device runs the Head", {}],
  ])("a Directive gets 406 when multipart isn't acceptable: %s", async (_, headers) => {
    const { handler, updateId } = await publishedDeployment();
    const current = Object.keys(headers).length === 0 ? { "expo-current-update-id": updateId } : {};

    const response = await rawCheck(handler, "application/expo+json, application/json", {
      ...headers,
      ...current,
    });

    expect(response.status).toBe(406);
    expect(response.headers.get("expo-protocol-version")).toBe("1");
    expect(response.headers.get("cache-control")).toBe("private, max-age=0");
  });

  test.each([
    "text/html",
    "multipart/form-data",
    "application/xml",
    "multipart/mixed;q=0, application/json;q=0",
    "*/*;q=0",
    "*/*, multipart/mixed;q=0, application/json;q=0, application/expo+json;q=0",
    "application/json;profile=foo",
    "application/json;charset=iso-8859-1",
    "multipart/mixed;boundary=abc",
    'application/json;profile="unterminated',
  ])("a request that accepts none of the supported types gets 406: %j", async (accept) => {
    const { handler } = await publishedDeployment();

    const response = await rawCheck(handler, accept);

    expect(response.status).toBe(406);
    expect(response.headers.get("expo-protocol-version")).toBe("1");
    expect(response.headers.get("expo-sfv-version")).toBe("0");
    expect(response.headers.get("cache-control")).toBe("private, max-age=0");
  });

  describe("for an App with no private key, when a signature is expected", () => {
    async function unsignedDeployment(): Promise<Handler> {
      const store = createMemoryStore();
      const handler = createServer({ store, apps: { [APP]: {} }, logger: () => {} });
      await publish({ store, releaseLine, expoExport: fixtureExport() });
      return handler;
    }

    test("a Directive that can't be JSON still gets 406, since nothing needs signing", async () => {
      const handler = await unsignedDeployment();

      const response = await rawCheck(handler, "application/json", {
        "expo-runtime-version": "2.0.0",
        "expo-expect-signature": "sig",
      });

      expect(response.status).toBe(406);
    });

    test.each([
      ["a JSON Manifest", "application/json", "1.0.0"],
      ["a multipart Manifest", "multipart/mixed", "1.0.0"],
      ["a multipart Directive", "multipart/mixed", "2.0.0"],
    ])("%s gets 500, because it would need signing", async (_, accept, runtimeVersion) => {
      const handler = await unsignedDeployment();

      const response = await rawCheck(handler, accept, {
        "expo-runtime-version": runtimeVersion,
        "expo-expect-signature": "sig",
      });

      expect(response.status).toBe(500);
    });
  });
});
