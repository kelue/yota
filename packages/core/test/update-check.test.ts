import { describe, expect, test } from "vitest";
import { createMemoryStore, createServer, publish, verifyUpdateCheck } from "../src/index.ts";
import { APP, deployment, fixtureExport, manifestUrl, ORIGIN, updateCheck } from "./helpers.ts";

const releaseLine = { app: APP, channel: "production", runtimeVersion: "1.0.0" };
const validHeaders = { "expo-platform": "ios", "expo-runtime-version": "1.0.0" };

async function publishedDeployment() {
  const { store, handler } = deployment();
  const published = await publish({ store, releaseLine, expoExport: fixtureExport() });
  return { store, handler, published };
}

describe("Update check headers", () => {
  test("an absent expo-protocol-version counts as 1", async () => {
    const { handler } = await publishedDeployment();

    const response = await handler(
      new Request(manifestUrl(), { headers: { accept: "multipart/mixed", ...validHeaders } }),
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toContain('name="manifest"');
  });

  test.each(["0", "2", "1.0", "abc"])("expo-protocol-version %s gets 406", async (version) => {
    const { handler } = await publishedDeployment();

    const response = await handler(
      updateCheck({ ...validHeaders, "expo-protocol-version": version }),
    );

    expect(response.status).toBe(406);
  });

  test.each([
    ["a missing expo-platform", { "expo-runtime-version": "1.0.0" }],
    ["expo-platform web", { "expo-platform": "web", "expo-runtime-version": "1.0.0" }],
    ["expo-platform iOS", { "expo-platform": "iOS", "expo-runtime-version": "1.0.0" }],
    ["a missing expo-runtime-version", { "expo-platform": "android" }],
    ["an empty expo-runtime-version", { "expo-platform": "android", "expo-runtime-version": "" }],
  ])("%s gets 400", async (_, headers) => {
    const { handler } = await publishedDeployment();

    const response = await handler(updateCheck(headers));

    expect(response.status).toBe(400);
  });

  test.each(["other-app", "constructor", "__proto__", "toString"])(
    "an unknown App (%s) gets 404",
    async (app) => {
      const { handler } = await publishedDeployment();

      const response = await handler(
        new Request(manifestUrl(app), { headers: updateCheck(validHeaders).headers }),
      );

      expect(response.status).toBe(404);
    },
  );

  test.each(["POST", "PUT", "DELETE", "HEAD"])("%s gets 405", async (method) => {
    const { handler } = await publishedDeployment();

    const response = await handler(updateCheck(validHeaders, { method }));

    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET");
  });

  test("a missing expo-channel-name uses the production Channel", async () => {
    const { handler, published } = await publishedDeployment();

    const result = await verifyUpdateCheck({
      fetch: handler,
      url: manifestUrl(),
      platform: "ios",
      runtimeVersion: "1.0.0",
    });

    expect(result.type === "manifest" && result.manifest.id).toBe(published.update.id);
  });

  test("a missing expo-channel-name uses the configured default Channel", async () => {
    const store = createMemoryStore();
    const handler = createServer({ store, apps: { [APP]: {} }, defaultChannel: "staging" });
    const staging = await publish({
      store,
      releaseLine: { ...releaseLine, channel: "staging" },
      expoExport: fixtureExport(),
    });
    await publish({ store, releaseLine, expoExport: fixtureExport() });

    const result = await verifyUpdateCheck({
      fetch: handler,
      url: manifestUrl(),
      platform: "ios",
      runtimeVersion: "1.0.0",
    });

    expect(result.type === "manifest" && result.manifest.id).toBe(staging.update.id);
  });
});

describe("Update check response headers", () => {
  const required = {
    "expo-protocol-version": "1",
    "expo-sfv-version": "0",
    "cache-control": "private, max-age=0",
  };

  test.each([
    ["a Manifest", validHeaders, 200],
    ["a Directive", { ...validHeaders, "expo-runtime-version": "9.9.9" }, 200],
    ["a 400", { "expo-platform": "web", "expo-runtime-version": "1.0.0" }, 400],
    ["a 406", { ...validHeaders, "expo-protocol-version": "0" }, 406],
  ])("%s carries the protocol and caching headers", async (_, headers, status) => {
    const { handler } = await publishedDeployment();

    const response = await handler(updateCheck(headers));

    expect(response.status).toBe(status);
    for (const [name, value] of Object.entries(required)) {
      expect(response.headers.get(name), name).toBe(value);
    }
  });
});

describe("resolving an Update check", () => {
  test("a Release line with nothing published gets noUpdateAvailable", async () => {
    const { handler } = deployment();

    const result = await verifyUpdateCheck({
      fetch: handler,
      url: manifestUrl(),
      platform: "ios",
      runtimeVersion: "1.0.0",
    });

    expect(result.type).toBe("directive");
    expect(result.type === "directive" && result.directive).toEqual({ type: "noUpdateAvailable" });
  });

  test("a device already running the Head gets noUpdateAvailable", async () => {
    const { handler, published } = await publishedDeployment();

    const result = await verifyUpdateCheck({
      fetch: handler,
      url: manifestUrl(),
      platform: "android",
      runtimeVersion: "1.0.0",
      currentUpdateId: published.update.id,
    });

    expect(result.type === "directive" && result.directive).toEqual({ type: "noUpdateAvailable" });
  });

  test("the current Update id matches the Head whatever its letter case", async () => {
    const { handler, published } = await publishedDeployment();

    const result = await verifyUpdateCheck({
      fetch: handler,
      url: manifestUrl(),
      platform: "ios",
      runtimeVersion: "1.0.0",
      currentUpdateId: published.update.id.toUpperCase(),
    });

    expect(result.type === "directive" && result.directive).toEqual({ type: "noUpdateAvailable" });
  });

  test("a device running another Update gets the Head's Manifest", async () => {
    const { store, handler } = deployment();
    const first = await publish({ store, releaseLine, expoExport: fixtureExport() });
    const second = await publish({ store, releaseLine, expoExport: fixtureExport() });

    const result = await verifyUpdateCheck({
      fetch: handler,
      url: manifestUrl(),
      platform: "ios",
      runtimeVersion: "1.0.0",
      currentUpdateId: first.update.id,
    });

    expect(result.type === "manifest" && result.manifest.id).toBe(second.update.id);
  });

  test("a Head with no Manifest for the device's Platform gets noUpdateAvailable", async () => {
    const { store, handler } = deployment();
    await publish({ store, releaseLine, expoExport: fixtureExport(), platforms: ["ios"] });

    const android = await verifyUpdateCheck({
      fetch: handler,
      url: manifestUrl(),
      platform: "android",
      runtimeVersion: "1.0.0",
    });
    const ios = await verifyUpdateCheck({
      fetch: handler,
      url: manifestUrl(),
      platform: "ios",
      runtimeVersion: "1.0.0",
    });

    expect(android.type === "directive" && android.directive).toEqual({
      type: "noUpdateAvailable",
    });
    expect(ios.type).toBe("manifest");
  });

  test("another Runtime version gets noUpdateAvailable", async () => {
    const { handler } = await publishedDeployment();

    const result = await verifyUpdateCheck({
      fetch: handler,
      url: manifestUrl(),
      platform: "ios",
      runtimeVersion: "1.0.1",
      channel: "production",
    });

    expect(result.type === "directive" && result.directive).toEqual({ type: "noUpdateAvailable" });
  });

  test("another Channel gets noUpdateAvailable", async () => {
    const { handler } = await publishedDeployment();

    const result = await verifyUpdateCheck({
      fetch: handler,
      url: manifestUrl(),
      platform: "ios",
      runtimeVersion: "1.0.0",
      channel: "staging",
    });

    expect(result.type === "directive" && result.directive).toEqual({ type: "noUpdateAvailable" });
  });
});

describe("the multipart response", () => {
  test("has exactly one JSON part named manifest for a Manifest", async () => {
    const { handler } = await publishedDeployment();

    const result = await verifyUpdateCheck({
      fetch: handler,
      url: manifestUrl(),
      platform: "ios",
      runtimeVersion: "1.0.0",
    });

    expect(result.type).toBe("manifest");
    expect(result.part.headers.get("content-type")).toBe("application/json");
    expect(result.part.headers.get("content-disposition")).toBe('form-data; name="manifest"');
  });

  test("has exactly one JSON part named directive for a Directive", async () => {
    const { handler } = deployment();

    const result = await verifyUpdateCheck({
      fetch: handler,
      url: manifestUrl(),
      platform: "ios",
      runtimeVersion: "1.0.0",
    });

    expect(result.type).toBe("directive");
    expect(result.part.headers.get("content-type")).toBe("application/json");
    expect(result.part.headers.get("content-disposition")).toBe('form-data; name="directive"');
  });

  test("uses a new random boundary for every response", async () => {
    const { handler } = await publishedDeployment();

    const boundaries = new Set<string | null>();
    for (let i = 0; i < 5; i++) {
      const result = await verifyUpdateCheck({
        fetch: handler,
        url: manifestUrl(),
        platform: "ios",
        runtimeVersion: "1.0.0",
      });
      boundaries.add(result.headers.get("content-type"));
    }

    expect(boundaries.size).toBe(5);
    for (const contentType of boundaries) {
      expect(contentType).toMatch(/^multipart\/mixed; boundary=\S+$/);
    }
  });
});

describe("routing", () => {
  test("paths outside an App's manifest and assets routes get 404", async () => {
    const { handler } = await publishedDeployment();

    for (const path of ["/", `/${APP}`, `/${APP}/`, `/${APP}/manifest/extra`, `/${APP}/other`]) {
      const response = await handler(new Request(`${ORIGIN}${path}`));
      expect(response.status, path).toBe(404);
    }
  });
});
