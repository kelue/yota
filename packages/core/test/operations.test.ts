import { describe, expect, test } from "vitest";
import {
  type AssetDeliveryMode,
  createMemoryStore,
  createServer,
  type LogEntry,
  publish,
  rollBackToEmbedded,
  type Store,
  verifyUpdateCheck,
} from "../src/index.ts";
import { APP, fixtureExport, manifestUrl, ORIGIN, testKey, updateCheck } from "./helpers.ts";

const releaseLine = { app: APP, channel: "production", runtimeVersion: "1.0.0" };

describe("the health endpoint", () => {
  test.each([
    ["", `${ORIGIN}/healthz`],
    ["/updates", `${ORIGIN}/updates/healthz`],
  ])("answers GET {base}/healthz with base path %j", async (basePath, url) => {
    const handler = createServer({ store: createMemoryStore(), apps: { [APP]: {} }, basePath });

    const response = await handler(new Request(url));

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  test("answers other methods with 405", async () => {
    const handler = createServer({ store: createMemoryStore(), apps: { [APP]: {} } });

    const response = await handler(new Request(`${ORIGIN}/healthz`, { method: "POST" }));

    expect(response.status).toBe(405);
  });
});

describe("the Update check log line", () => {
  async function logging(apps: Parameters<typeof createServer>[0]["apps"] = { [APP]: {} }) {
    const store = createMemoryStore();
    const logs: LogEntry[] = [];
    const handler = createServer({ store, apps, logger: (entry) => logs.push(entry) });
    const published = await publish({ store, releaseLine, expoExport: fixtureExport() });
    return { store, handler, logs, published };
  }

  test("records one line per Update check with what was asked and what was answered", async () => {
    const { handler, logs, published } = await logging();

    await verifyUpdateCheck({
      fetch: handler,
      url: manifestUrl(),
      platform: "android",
      runtimeVersion: "1.0.0",
      channel: "production",
    });

    expect(logs).toEqual([
      {
        level: "info",
        event: "updateCheck",
        app: APP,
        channel: "production",
        runtimeVersion: "1.0.0",
        platform: "android",
        outcome: "manifest",
        updateId: published.update.id,
        signed: false,
        status: 200,
      },
    ]);
  });

  test("records the Directive outcomes", async () => {
    const { store, handler, logs } = await logging();
    const check = (runtimeVersion: string) =>
      verifyUpdateCheck({ fetch: handler, url: manifestUrl(), platform: "ios", runtimeVersion });

    await check("9.9.9");
    await rollBackToEmbedded({ store, releaseLine });
    await check("1.0.0");

    expect(logs.map((entry) => entry.level === "info" && entry.outcome)).toEqual([
      "noUpdateAvailable",
      "rollBackToEmbedded",
    ]);
  });

  test("records whether the answer was signed, and never the key or the signature", async () => {
    const privateKey = await testKey("pkcs1", "private-key");
    const { handler, logs } = await logging({ [APP]: { privateKey } });

    const result = await verifyUpdateCheck({
      fetch: handler,
      url: manifestUrl(),
      platform: "ios",
      runtimeVersion: "1.0.0",
      codeSigning: { certificate: await testKey("pkcs1", "certificate"), keyId: APP },
    });

    expect(logs).toEqual([expect.objectContaining({ outcome: "manifest", signed: true })]);
    const text = JSON.stringify(logs);
    expect(text).not.toContain(privateKey.split("\n")[1]);
    expect(text).not.toContain(
      /sig="([^"]+)"/.exec(result.part.headers.get("expo-signature") ?? "")?.[1],
    );
    expect(text).not.toContain("http");
  });

  test.each([
    [
      "a bad Platform",
      { "expo-platform": "web", "expo-runtime-version": "1.0.0" },
      "badRequest",
      400,
    ],
    [
      "an unsupported protocol",
      { "expo-platform": "ios", "expo-runtime-version": "1.0.0", "expo-protocol-version": "0" },
      "notAcceptable",
      406,
    ],
    [
      "a signature without a key",
      { "expo-platform": "ios", "expo-runtime-version": "1.0.0", "expo-expect-signature": "sig" },
      "error",
      500,
    ],
  ])("records a rejected Update check: %s", async (_, headers, outcome, status) => {
    const { handler, logs } = await logging();

    await handler(updateCheck(headers));

    const checks = logs.filter((entry) => entry.level === "info");
    expect(checks).toEqual([
      expect.objectContaining({ event: "updateCheck", app: APP, outcome, status, signed: false }),
    ]);
  });

  test("isn't written for Asset requests or health checks", async () => {
    const { handler, logs } = await logging();
    const result = await verifyUpdateCheck({
      fetch: handler,
      url: manifestUrl(),
      platform: "ios",
      runtimeVersion: "1.0.0",
    });
    logs.length = 0;

    if (result.type !== "manifest") throw new Error("expected a Manifest");
    await handler(new Request(result.manifest.launchAsset.url));
    await handler(new Request(`${ORIGIN}/healthz`));

    expect(logs).toEqual([]);
  });
});

describe("createServer", () => {
  test.each(["bad/slug", "..", "", "with space"])("rejects the App slug %j", (slug) => {
    expect(() => createServer({ store: createMemoryStore(), apps: { [slug]: {} } })).toThrow(
      /App slug/,
    );
  });

  test("rejects an Asset delivery mode the Store doesn't support", () => {
    expect(() =>
      createServer({
        store: createMemoryStore(),
        apps: { [APP]: {} },
        assetDelivery: { mode: "public", baseUrl: "https://cdn.example.com" },
      }),
    ).toThrow(/doesn't support public Asset delivery/);
  });
});

/** A real in-memory Store that also resolves public and signed URLs, as a bucket Store would. */
function bucketStore(): Store {
  const inner = createMemoryStore();
  return {
    ...inner,
    assetDeliveryModes: ["proxied", "public", "signed"] satisfies AssetDeliveryMode[],
    async assetUrl(app, address, delivery) {
      return delivery.mode === "public"
        ? `${delivery.baseUrl}/${app}/${address}`
        : `https://bucket.example/${app}/${address}?expires=${delivery.expiresInSeconds}`;
    },
  };
}

describe("public and signed Asset delivery", () => {
  test.each([
    [
      { mode: "public" as const, baseUrl: "https://cdn.example.com/yota" },
      /^https:\/\/cdn\.example\.com\/yota\/my-app\/[0-9a-f]{64}$/,
    ],
    [
      { mode: "signed" as const, expiresInSeconds: 600 },
      /^https:\/\/bucket\.example\/my-app\/[0-9a-f]{64}\?expires=600$/,
    ],
  ])("puts the Store's URLs in the Manifest: %j", async (assetDelivery, url) => {
    const store = bucketStore();
    const handler = createServer({ store, apps: { [APP]: {} }, assetDelivery });
    await publish({ store, releaseLine, expoExport: fixtureExport() });

    const response = await handler(
      new Request(manifestUrl(), {
        headers: {
          accept: "application/json",
          "expo-platform": "ios",
          "expo-runtime-version": "1.0.0",
        },
      }),
    );
    const manifest = await response.json();

    for (const asset of [manifest.launchAsset, ...manifest.assets]) {
      expect(asset.url).toMatch(url);
    }
  });

  test("doesn't proxy Assets when another mode is configured", async () => {
    const store = bucketStore();
    const handler = createServer({
      store,
      apps: { [APP]: {} },
      assetDelivery: { mode: "public", baseUrl: "https://cdn.example.com" },
    });
    await publish({ store, releaseLine, expoExport: fixtureExport() });
    const [first] = await store.listUpdates(releaseLine);
    const stored = await store.getManifest(APP, first?.id ?? "", "ios");

    const response = await handler(
      new Request(`${ORIGIN}/${APP}/assets/${stored?.launchAsset.address}`),
    );

    expect(response.status).toBe(404);
  });
});
