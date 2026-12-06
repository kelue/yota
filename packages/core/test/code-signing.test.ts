import { afterEach, describe, expect, test, vi } from "vitest";
import {
  type AppConfig,
  createMemoryStore,
  createServer,
  type Handler,
  type LogEntry,
  publish,
  VerificationError,
  verifyUpdateCheck,
} from "../src/index.ts";
import { APP, fixtureExport, manifestUrl, testKey, updateCheck } from "./helpers.ts";

const releaseLine = { app: APP, channel: "production", runtimeVersion: "1.0.0" };

async function signingDeployment(apps: Record<string, AppConfig>, publishTo: string[] = [APP]) {
  const store = createMemoryStore();
  const logs: LogEntry[] = [];
  const handler = createServer({ store, apps, logger: (entry) => logs.push(entry) });
  for (const app of publishTo) {
    await publish({ store, releaseLine: { ...releaseLine, app }, expoExport: fixtureExport() });
  }
  return { store, handler, logs };
}

/** Checks an Update check as a device with code signing configured would. */
function signedCheck(
  handler: Handler,
  codeSigning: { certificate: string; keyId: string },
  overrides: { app?: string; runtimeVersion?: string } = {},
) {
  return verifyUpdateCheck({
    fetch: handler,
    url: manifestUrl(overrides.app ?? APP),
    platform: "ios",
    runtimeVersion: overrides.runtimeVersion ?? "1.0.0",
    codeSigning,
  });
}

/** Wraps a handler so the Update check response body has one byte changed. */
function tampering(handler: Handler, from: string, to: string): Handler {
  return async (request) => {
    const response = await handler(request);
    if (!new URL(request.url).pathname.endsWith("/manifest")) return response;
    const body = await response.text();
    if (!body.includes(from)) throw new Error(`nothing to tamper with: ${from}`);
    return new Response(body.replace(from, to), response);
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("code signing", () => {
  test("a signed Manifest verifies against the App's certificate", async () => {
    const { handler } = await signingDeployment({
      [APP]: { privateKey: await testKey("pkcs1", "private-key") },
    });

    const result = await signedCheck(handler, {
      certificate: await testKey("pkcs1", "certificate"),
      keyId: APP,
    });

    expect(result.type).toBe("manifest");
    expect(result.part.headers.get("expo-signature")).toMatch(
      /^sig="[A-Za-z0-9+/]+={0,2}", keyid="my-app", alg="rsa-v1_5-sha256"$/,
    );
  });

  test("Directives are signed too", async () => {
    const { handler } = await signingDeployment({
      [APP]: { privateKey: await testKey("pkcs1", "private-key") },
    });

    const result = await signedCheck(
      handler,
      { certificate: await testKey("pkcs1", "certificate"), keyId: APP },
      { runtimeVersion: "2.0.0" },
    );

    expect(result.type === "directive" && result.directive).toEqual({ type: "noUpdateAvailable" });
    expect(result.part.headers.get("expo-signature")).toMatch(/^sig="[^"]+", keyid="my-app"/);
  });

  test("a PKCS#8 private key works, and verifies against its public key", async () => {
    const { handler } = await signingDeployment({
      [APP]: { privateKey: await testKey("pkcs8", "private-key") },
    });

    const result = await signedCheck(handler, {
      certificate: await testKey("pkcs8", "public-key"),
      keyId: APP,
    });

    expect(result.type).toBe("manifest");
  });

  test("the Key ID defaults to the App slug, and can be set per App", async () => {
    const { handler } = await signingDeployment(
      {
        "app-a": { privateKey: await testKey("pkcs1", "private-key") },
        "app-b": { privateKey: await testKey("pkcs8", "private-key"), keyId: "main" },
      },
      ["app-a", "app-b"],
    );

    const a = await signedCheck(
      handler,
      { certificate: await testKey("pkcs1", "certificate"), keyId: "app-a" },
      { app: "app-a" },
    );
    const b = await signedCheck(
      handler,
      { certificate: await testKey("pkcs8", "certificate"), keyId: "main" },
      { app: "app-b" },
    );

    expect(a.part.headers.get("expo-signature")).toContain('keyid="app-a"');
    expect(b.part.headers.get("expo-signature")).toContain('keyid="main"');
  });

  test("a Key ID with quotes and backslashes is escaped in expo-signature", async () => {
    const keyId = 'team "a" \\ main';
    const { handler } = await signingDeployment({
      [APP]: { privateKey: await testKey("pkcs1", "private-key"), keyId },
    });

    const result = await signedCheck(handler, {
      certificate: await testKey("pkcs1", "certificate"),
      keyId,
    });

    expect(result.part.headers.get("expo-signature")).toContain('keyid="team \\"a\\" \\\\ main"');
  });

  test("a Key ID that isn't printable ASCII fails at startup", () => {
    expect(() =>
      createServer({ store: createMemoryStore(), apps: { [APP]: { keyId: "clé" } } }),
    ).toThrow(/App "my-app": the Key ID must be printable ASCII/);
  });

  test("each App signs with its own key, so another App's certificate fails", async () => {
    const { handler } = await signingDeployment(
      {
        "app-a": { privateKey: await testKey("pkcs1", "private-key"), keyId: "main" },
        "app-b": { privateKey: await testKey("pkcs8", "private-key"), keyId: "main" },
      },
      ["app-a", "app-b"],
    );

    const check = signedCheck(
      handler,
      { certificate: await testKey("pkcs8", "certificate"), keyId: "main" },
      { app: "app-a" },
    );

    await expect(check).rejects.toThrow(VerificationError);
    await expect(check).rejects.toThrow(/signature doesn't match/);
  });

  test("a device expecting another Key ID rejects the response", async () => {
    const { handler } = await signingDeployment({
      [APP]: { privateKey: await testKey("pkcs1", "private-key") },
    });

    const check = signedCheck(handler, {
      certificate: await testKey("pkcs1", "certificate"),
      keyId: "root",
    });

    await expect(check).rejects.toThrow(/Key ID my-app, expected root/);
  });

  test.each([
    ["Manifest", "1.0.0", '"metadata":{}', '"metadata":{"a":"b"}'],
    ["Directive", "2.0.0", "noUpdateAvailable", "rollBackToEmbedded"],
  ])("a tampered %s fails verification", async (_, runtimeVersion, from, to) => {
    const { handler } = await signingDeployment({
      [APP]: { privateKey: await testKey("pkcs1", "private-key") },
    });
    const codeSigning = { certificate: await testKey("pkcs1", "certificate"), keyId: APP };

    await expect(signedCheck(handler, codeSigning, { runtimeVersion })).resolves.toBeDefined();
    const check = signedCheck(tampering(handler, from, to), codeSigning, { runtimeVersion });

    await expect(check).rejects.toThrow(/signature doesn't match/);
  });

  test("requests without expo-expect-signature get unsigned responses", async () => {
    const { handler } = await signingDeployment({
      [APP]: { privateKey: await testKey("pkcs1", "private-key") },
    });

    for (const runtimeVersion of ["1.0.0", "2.0.0"]) {
      const result = await verifyUpdateCheck({
        fetch: handler,
        url: manifestUrl(),
        platform: "ios",
        runtimeVersion,
      });
      expect(result.part.headers.get("expo-signature"), runtimeVersion).toBeNull();
    }
  });

  test("the verifier rejects an unsigned response when it expects a signature", async () => {
    const { handler } = await signingDeployment({
      [APP]: { privateKey: await testKey("pkcs1", "private-key") },
    });
    const dropSignatureRequest: Handler = (request) => {
      const headers = new Headers(request.headers);
      headers.delete("expo-expect-signature");
      return handler(new Request(request.url, { headers }));
    };

    const check = signedCheck(dropSignatureRequest, {
      certificate: await testKey("pkcs1", "certificate"),
      keyId: APP,
    });

    await expect(check).rejects.toThrow(/no expo-signature/);
  });

  test("an App with no key answers a signature request with 500 and logs the App", async () => {
    const privateKey = await testKey("pkcs1", "private-key");
    const { handler, logs } = await signingDeployment({ [APP]: {}, "signed-app": { privateKey } }, [
      APP,
      "signed-app",
    ]);

    const response = await handler(
      updateCheck({
        "expo-platform": "ios",
        "expo-runtime-version": "1.0.0",
        "expo-expect-signature": 'sig, keyid="my-app", alg="rsa-v1_5-sha256"',
      }),
    );
    const body = await response.text();

    expect(response.status).toBe(500);
    expect(response.headers.get("expo-protocol-version")).toBe("1");
    expect(response.headers.get("cache-control")).toBe("private, max-age=0");
    expect(logs.filter((entry) => entry.level === "error")).toEqual([
      expect.objectContaining({ level: "error", app: APP, message: expect.stringContaining(APP) }),
    ]);
    for (const text of [body, JSON.stringify(logs)]) {
      expect(text).not.toContain("PRIVATE KEY");
      expect(text).not.toContain(privateKey.split("\n")[1]);
    }
  });

  test("an App with no key still answers Update checks that don't expect a signature", async () => {
    const { handler, logs } = await signingDeployment({ [APP]: {} });

    const result = await verifyUpdateCheck({
      fetch: handler,
      url: manifestUrl(),
      platform: "ios",
      runtimeVersion: "1.0.0",
    });

    expect(result.type).toBe("manifest");
    expect(logs.filter((entry) => entry.level === "error")).toEqual([]);
  });

  test("the private key is imported once, not on every Update check", async () => {
    const importKey = vi.spyOn(crypto.subtle, "importKey");
    const { handler } = await signingDeployment({
      [APP]: { privateKey: await testKey("pkcs1", "private-key") },
    });
    const codeSigning = { certificate: await testKey("pkcs1", "certificate"), keyId: APP };

    for (let i = 0; i < 3; i++) await signedCheck(handler, codeSigning);

    const privateImports = importKey.mock.calls.filter(([format]) => format === "pkcs8");
    expect(privateImports).toHaveLength(1);
  });

  test.each([
    ["not PEM", "not a key"],
    ["a public key", "-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----\n"],
    [
      "an encrypted key",
      "-----BEGIN ENCRYPTED PRIVATE KEY-----\nAAAA\n-----END ENCRYPTED PRIVATE KEY-----\n",
    ],
    ["a malformed body", "-----BEGIN PRIVATE KEY-----\n!!!!\n-----END PRIVATE KEY-----\n"],
  ])("a private key that is %s fails at startup, naming the App", (_, privateKey) => {
    expect(() =>
      createServer({ store: createMemoryStore(), apps: { [APP]: { privateKey } } }),
    ).toThrow(/App "my-app"/);
  });

  test("a PEM that holds no usable key gets 500 when signing, and never leaks the key", async () => {
    // Well-formed PEM whose DER isn't a key: it passes startup checks and fails on import.
    const privateKey = "-----BEGIN PRIVATE KEY-----\nMAMCAQA=\n-----END PRIVATE KEY-----\n";
    const { handler, logs } = await signingDeployment({ [APP]: { privateKey } });

    const response = await handler(
      updateCheck({
        "expo-platform": "ios",
        "expo-runtime-version": "1.0.0",
        "expo-expect-signature": "sig",
      }),
    );

    expect(response.status).toBe(500);
    expect(logs.filter((entry) => entry.level === "error")).toEqual([
      expect.objectContaining({ level: "error", app: APP }),
    ]);
    expect(JSON.stringify(logs) + (await response.text())).not.toContain("MAMCAQA");
  });
});
