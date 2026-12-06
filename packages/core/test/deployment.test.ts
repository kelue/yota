import { describe, expect, test } from "vitest";
import { createMemoryStore, createServer, publish, verifyUpdateCheck } from "../src/index.ts";
import { fixtureExport, manifestUrl, ORIGIN, updateCheck } from "./helpers.ts";

const line = (app: string) => ({ app, channel: "production", runtimeVersion: "1.0.0" });

describe("one deployment", () => {
  test("serves several Apps, each under its own slug", async () => {
    const store = createMemoryStore();
    const handler = createServer({ store, apps: { "app-a": {}, "app-b": {}, "app-c": {} } });
    const a = await publish({ store, releaseLine: line("app-a"), expoExport: fixtureExport() });
    const b = await publish({ store, releaseLine: line("app-b"), expoExport: fixtureExport() });

    const check = (app: string) =>
      verifyUpdateCheck({
        fetch: handler,
        url: manifestUrl(app),
        platform: "android",
        runtimeVersion: "1.0.0",
      });
    const [resultA, resultB, resultC] = [
      await check("app-a"),
      await check("app-b"),
      await check("app-c"),
    ];

    expect(resultA.type === "manifest" && resultA.manifest.id).toBe(a.update.id);
    expect(resultB.type === "manifest" && resultB.manifest.id).toBe(b.update.id);
    expect(resultC.type === "directive" && resultC.directive).toEqual({
      type: "noUpdateAvailable",
    });
    if (resultB.type !== "manifest") throw new Error("expected a Manifest");
    for (const asset of [resultB.manifest.launchAsset, ...resultB.manifest.assets]) {
      expect(asset.url.startsWith(`${ORIGIN}/app-b/assets/`), asset.url).toBe(true);
    }
  });

  test("an App published to the Store but not configured gets 404", async () => {
    const store = createMemoryStore();
    const handler = createServer({ store, apps: { "app-a": {} } });
    await publish({ store, releaseLine: line("app-b"), expoExport: fixtureExport() });

    const response = await handler(
      new Request(manifestUrl("app-b"), {
        headers: updateCheck({ "expo-platform": "ios", "expo-runtime-version": "1.0.0" }).headers,
      }),
    );

    expect(response.status).toBe(404);
  });
});

describe("a base path", () => {
  test.each(["/updates", "/updates/", "updates", "/ota/v1"])(
    "%s mounts the routes under it, Asset URLs included",
    async (basePath) => {
      const store = createMemoryStore();
      const handler = createServer({ store, apps: { "my-app": {} }, basePath });
      const published = await publish({
        store,
        releaseLine: line("my-app"),
        expoExport: fixtureExport(),
      });
      const mount = `/${basePath.replace(/^\/|\/$/g, "")}`;

      const result = await verifyUpdateCheck({
        fetch: handler,
        url: manifestUrl("my-app", mount),
        platform: "ios",
        runtimeVersion: "1.0.0",
      });

      if (result.type !== "manifest") throw new Error("expected a Manifest");
      expect(result.manifest.id).toBe(published.update.id);
      for (const asset of [result.manifest.launchAsset, ...result.manifest.assets]) {
        expect(asset.url.startsWith(`${ORIGIN}${mount}/my-app/assets/`), asset.url).toBe(true);
      }
    },
  );

  test("requests outside the base path get 404", async () => {
    const store = createMemoryStore();
    const handler = createServer({ store, apps: { "my-app": {} }, basePath: "/updates" });
    await publish({ store, releaseLine: line("my-app"), expoExport: fixtureExport() });
    const headers = updateCheck({
      "expo-platform": "ios",
      "expo-runtime-version": "1.0.0",
    }).headers;

    for (const url of [
      manifestUrl("my-app"),
      manifestUrl("my-app", "/updatesx"),
      manifestUrl("my-app", "/other"),
    ]) {
      const response = await handler(new Request(url, { headers }));
      expect(response.status, url).toBe(404);
    }
  });
});
