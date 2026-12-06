import { describe, expect, test } from "vitest";
import { createMemoryStore, publish, verifyUpdateCheck } from "../src/index.ts";
import {
  APP,
  deployment,
  fixtureExport,
  fixtureFile,
  fixtureMetadata,
  inMemoryExport,
  manifestUrl,
  md5Hex,
  recordingStore,
  sha256Hex,
} from "./helpers.ts";

const releaseLine = { app: APP, channel: "production", runtimeVersion: "1.0.0" };

/** Every distinct file the fixture export references, keyed by SHA-256 hex. */
async function fixtureAssets(): Promise<Map<string, { path: string; bytes: Uint8Array }>> {
  const { fileMetadata } = await fixtureMetadata();
  const paths = new Set<string>();
  for (const files of Object.values(fileMetadata)) {
    paths.add(files.bundle);
    for (const asset of files.assets) paths.add(asset.path);
  }
  const assets = new Map<string, { path: string; bytes: Uint8Array }>();
  for (const path of paths) {
    const bytes = await fixtureFile(path);
    assets.set(sha256Hex(bytes), { path, bytes });
  }
  return assets;
}

describe("publish", () => {
  test("stores each Asset once per App under its SHA-256, with its content type", async () => {
    const store = createMemoryStore();

    await publish({ store, releaseLine, expoExport: fixtureExport() });

    const expected = await fixtureAssets();
    expect(expected.size).toBe(4); // two bundles, the PNG and the font
    for (const [address, { bytes }] of expected) {
      const stored = await store.getAsset(APP, address);
      expect(stored?.body).toEqual(bytes);
    }
    expect((await fixtureAssetTypes(store)).sort()).toEqual([
      "application/javascript",
      "application/javascript",
      "font/ttf",
      "image/png",
    ]);
    expect(await store.hasAsset("other-app", [...expected.keys()][0] ?? "")).toBe(false);
  });

  test("skips Assets the App already has", async () => {
    const recording = recordingStore(createMemoryStore());
    await publish({ store: recording.store, releaseLine, expoExport: fixtureExport() });
    const firstPuts = recording.calls.filter((call) => call.method === "putAsset");
    recording.calls.length = 0;

    await publish({
      store: recording.store,
      releaseLine: { ...releaseLine, channel: "staging" },
      expoExport: fixtureExport(),
    });

    expect(firstPuts.map((call) => call.args[1]).sort()).toEqual(
      [...(await fixtureAssets()).keys()].sort(),
    );
    expect(recording.calls.filter((call) => call.method === "putAsset")).toEqual([]);
    expect(recording.calls.filter((call) => call.method === "hasAsset")).toHaveLength(4);
  });

  test("uploads Assets for another App even when this App has them", async () => {
    const recording = recordingStore(createMemoryStore());
    await publish({ store: recording.store, releaseLine, expoExport: fixtureExport() });
    recording.calls.length = 0;

    await publish({
      store: recording.store,
      releaseLine: { ...releaseLine, app: "other-app" },
      expoExport: fixtureExport(),
    });

    const puts = recording.calls.filter((call) => call.method === "putAsset");
    expect(puts).toHaveLength(4);
    expect(puts.every((call) => call.args[0] === "other-app")).toBe(true);
  });

  test("writes Assets, then a Manifest per Platform, then the Update record, then the Release state", async () => {
    const recording = recordingStore(createMemoryStore());

    const result = await publish({
      store: recording.store,
      releaseLine,
      expoExport: fixtureExport(),
    });

    const writes = recording.calls
      .filter((call) => call.method.startsWith("put"))
      .map((call) => call.method);
    expect(writes).toEqual([
      "putAsset",
      "putAsset",
      "putAsset",
      "putAsset",
      "putManifest",
      "putManifest",
      "putUpdate",
      "putReleaseState",
    ]);
    const manifestWrites = recording.calls.filter((call) => call.method === "putManifest");
    expect(manifestWrites.map((call) => call.args.slice(0, 3))).toEqual([
      [APP, result.update.id, "ios"],
      [APP, result.update.id, "android"],
    ]);
  });

  test("makes the new Update the Live Head and records it on its Release line", async () => {
    const store = createMemoryStore();

    const first = await publish({ store, releaseLine, expoExport: fixtureExport() });
    const second = await publish({ store, releaseLine, expoExport: fixtureExport() });

    expect(first.previousReleaseState).toBeUndefined();
    expect(first.releaseState).toEqual({ status: "live", head: first.update.id });
    expect(second.previousReleaseState).toEqual({ status: "live", head: first.update.id });
    expect(second.releaseState).toEqual({ status: "live", head: second.update.id });
    expect(second.releaseLine).toEqual(releaseLine);
    expect(await store.getReleaseState(releaseLine)).toEqual(second.releaseState);

    const updates = await store.listUpdates(releaseLine);
    expect(updates).toHaveLength(2);
    expect(updates).toContainEqual(first.update);
    expect(updates).toContainEqual(second.update);
    expect(await store.listUpdates({ ...releaseLine, channel: "staging" })).toEqual([]);
  });

  test("gives each Update a fresh UUID and an ISO 8601 creation time", async () => {
    const store = createMemoryStore();
    const before = Date.now();

    const first = await publish({ store, releaseLine, expoExport: fixtureExport() });
    const second = await publish({ store, releaseLine, expoExport: fixtureExport() });

    for (const { update } of [first, second]) {
      expect(update.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(update.createdAt).toBe(new Date(update.createdAt).toISOString());
      expect(Date.parse(update.createdAt)).toBeGreaterThanOrEqual(before - 1);
      expect(update.platforms).toEqual(["ios", "android"]);
    }
    expect(second.update.id).not.toBe(first.update.id);
  });

  test("publishes only the selected Platforms", async () => {
    const store = createMemoryStore();

    const result = await publish({
      store,
      releaseLine,
      expoExport: fixtureExport(),
      platforms: ["android"],
    });

    expect(result.update.platforms).toEqual(["android"]);
    expect(await store.getManifest(APP, result.update.id, "android")).toBeDefined();
    expect(await store.getManifest(APP, result.update.id, "ios")).toBeUndefined();
    const { fileMetadata } = await fixtureMetadata();
    const iosBundle = await fixtureFile(fileMetadata.ios.bundle);
    expect(await store.hasAsset(APP, sha256Hex(iosBundle))).toBe(false);
  });

  test("gives every Asset an MD5 key, whatever its size", async () => {
    // Lengths around MD5's 64-byte block and its 56-byte padding boundary.
    const sizes = [0, 1, 55, 56, 57, 63, 64, 65, 119, 120, 128, 1000, 70_000];
    const files: Record<string, Uint8Array<ArrayBuffer>> = {};
    const assets = sizes.map((size) => {
      const bytes = new Uint8Array(size).map((_, i) => (i * 31 + size) % 256);
      const path = `assets/${md5Hex(bytes)}`;
      files[path] = bytes;
      return { path, ext: "bin" };
    });
    const bundle = new TextEncoder().encode("bundle");
    const expoExport = inMemoryExport({
      ...files,
      "bundle.js": bundle,
      "metadata.json": JSON.stringify({
        version: 0,
        bundler: "metro",
        fileMetadata: { ios: { bundle: "bundle.js", assets } },
      }),
    });
    const { store, handler } = deployment();
    await publish({ store, releaseLine, expoExport });

    const result = await verifyUpdateCheck({
      fetch: handler,
      url: manifestUrl(),
      platform: "ios",
      runtimeVersion: "1.0.0",
    });

    if (result.type !== "manifest") throw new Error("expected a Manifest");
    expect(result.manifest.launchAsset.key).toBe(md5Hex(bundle));
    expect(result.manifest.assets.map((asset) => `assets/${asset.key}`)).toEqual(
      assets.map((asset) => asset.path),
    );
    expect(result.manifest.assets.map((asset) => asset.contentType)).toEqual(
      sizes.map(() => "application/octet-stream"),
    );
  });

  test.each([
    ["a missing metadata.json", {}, /metadata\.json/],
    ["metadata.json that isn't JSON", { "metadata.json": "{" }, /metadata\.json/],
    ["metadata.json without fileMetadata", { "metadata.json": "{}" }, /fileMetadata/],
    [
      "an export without iOS or Android",
      { "metadata.json": JSON.stringify({ fileMetadata: { web: { bundle: "x", assets: [] } } }) },
      /no iOS or Android/,
    ],
    [
      "a Platform without a bundle",
      { "metadata.json": JSON.stringify({ fileMetadata: { ios: { assets: [] } } }) },
      /fileMetadata\.ios/,
    ],
  ])("rejects %s and writes nothing", async (_, files, message) => {
    const recording = recordingStore(createMemoryStore());

    const attempt = publish({
      store: recording.store,
      releaseLine,
      expoExport: inMemoryExport(files),
    });

    await expect(attempt).rejects.toThrow(message);
    expect(recording.calls.filter((call) => call.method.startsWith("put"))).toEqual([]);
  });

  test("rejects a Platform the export doesn't have and writes nothing", async () => {
    const recording = recordingStore(createMemoryStore());
    const metadata = JSON.stringify({
      fileMetadata: { android: { bundle: "bundle.js", assets: [] } },
    });

    const attempt = publish({
      store: recording.store,
      releaseLine,
      expoExport: inMemoryExport({ "metadata.json": metadata, "bundle.js": "bundle" }),
      platforms: ["ios"],
    });

    await expect(attempt).rejects.toThrow(/no bundle for ios/);
    expect(recording.calls.filter((call) => call.method.startsWith("put"))).toEqual([]);
  });
});

async function fixtureAssetTypes(store: ReturnType<typeof createMemoryStore>): Promise<string[]> {
  const types: string[] = [];
  for (const address of (await fixtureAssets()).keys()) {
    const stored = await store.getAsset(APP, address);
    if (stored) types.push(stored.contentType);
  }
  return types;
}
