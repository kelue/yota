import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  createMemoryStore,
  createServer,
  type Handler,
  history,
  type Platform,
  pause,
  publish,
  ReleaseStateError,
  resume,
  rollBackToEmbedded,
  rollBackToUpdate,
  type Store,
  UpdateNotFoundError,
  verifyUpdateCheck,
} from "../src/index.ts";
import {
  APP,
  fixtureExport,
  manifestUrl,
  recordingStore,
  type StoreCall,
  storeWrites,
} from "./helpers.ts";

const releaseLine = { app: APP, channel: "production", runtimeVersion: "1.0.0" };

function setup(store: Store = createMemoryStore()) {
  const handler = createServer({ store, apps: { [APP]: {} } });
  return { store, handler };
}

function check(handler: Handler, options: { platform?: Platform; currentUpdateId?: string } = {}) {
  return verifyUpdateCheck({
    fetch: handler,
    url: manifestUrl(),
    platform: options.platform ?? "ios",
    runtimeVersion: "1.0.0",
    ...(options.currentUpdateId ? { currentUpdateId: options.currentUpdateId } : {}),
  });
}

const writes = (calls: StoreCall[]) => storeWrites(calls).map((call) => call.method);

// The clock is pinned so createdAt and commit times are exact, and so a test can move it back.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-03-01T10:00:00.000Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("rolling back to an earlier Update", () => {
  test("Republishes it as a new Live Head with a fresh id, a newer createdAt and its source", async () => {
    const { store } = setup();
    const good = await publish({
      store,
      releaseLine,
      expoExport: fixtureExport(),
      message: "v1",
      gitCommit: "aaa111",
    });
    vi.setSystemTime(new Date("2026-03-01T11:00:00.000Z"));
    const bad = await publish({ store, releaseLine, expoExport: fixtureExport(), message: "v2" });
    vi.setSystemTime(new Date("2026-03-01T12:00:00.000Z"));

    const result = await rollBackToUpdate({
      store,
      releaseLine,
      updateId: good.update.id,
      message: "back to v1",
    });

    expect(result.update).toEqual({
      id: expect.any(String),
      createdAt: "2026-03-01T12:00:00.000Z",
      platforms: ["ios", "android"],
      message: "back to v1",
      gitCommit: "aaa111",
      republishedFrom: good.update.id,
    });
    expect(result.update.id).not.toBe(good.update.id);
    expect(result.releaseLine).toEqual(releaseLine);
    expect(result.previousReleaseState).toEqual({ status: "live", head: bad.update.id });
    expect(result.releaseState).toEqual({ status: "live", head: result.update.id });
    expect((await store.getReleaseState(releaseLine))?.state).toEqual(result.releaseState);
  });

  test("a device that already ran the bad Update gets a newer Manifest of the good one", async () => {
    const { store, handler } = setup();
    const expoClient = { name: "Fixture", version: "1.0.0" };
    const good = await publish({ store, releaseLine, expoExport: fixtureExport(), expoClient });
    const goodManifest = await check(handler);
    vi.setSystemTime(new Date("2026-03-01T11:00:00.000Z"));
    const bad = await publish({ store, releaseLine, expoExport: fixtureExport() });
    vi.setSystemTime(new Date("2026-03-01T12:00:00.000Z"));

    const rollback = await rollBackToUpdate({ store, releaseLine, updateId: good.update.id });
    const result = await check(handler, { currentUpdateId: bad.update.id });

    if (result.type !== "manifest" || goodManifest.type !== "manifest") {
      throw new Error("expected Manifests");
    }
    expect(result.manifest.id).toBe(rollback.update.id);
    expect(Date.parse(result.manifest.createdAt)).toBeGreaterThan(Date.parse(bad.update.createdAt));
    expect(result.manifest.launchAsset).toEqual(goodManifest.manifest.launchAsset);
    expect(result.manifest.assets).toEqual(goodManifest.manifest.assets);
    expect(result.manifest.extra).toEqual({ expoClient });
  });

  test("the Republish is newer than every Update on the line, even when the clock is behind", async () => {
    const { store, handler } = setup();
    const good = await publish({ store, releaseLine, expoExport: fixtureExport() });
    vi.setSystemTime(new Date("2026-03-01T11:00:00.000Z"));
    const bad = await publish({ store, releaseLine, expoExport: fixtureExport() });
    // A teammate's laptop whose clock is an hour behind the machine that published.
    vi.setSystemTime(new Date("2026-03-01T10:30:00.000Z"));

    const rollback = await rollBackToUpdate({ store, releaseLine, updateId: good.update.id });
    const result = await check(handler, { currentUpdateId: bad.update.id });

    expect(Date.parse(rollback.update.createdAt)).toBeGreaterThan(Date.parse(bad.update.createdAt));
    expect(result.type === "manifest" && result.manifest.id).toBe(rollback.update.id);
  });

  test("uploads nothing: it writes the Manifests, then the Update record, then the Release state", async () => {
    const recording = recordingStore(createMemoryStore());
    const { store } = recording;
    const good = await publish({ store, releaseLine, expoExport: fixtureExport() });
    await publish({ store, releaseLine, expoExport: fixtureExport() });
    recording.calls.length = 0;

    await rollBackToUpdate({ store, releaseLine, updateId: good.update.id });

    expect(recording.calls.filter((call) => call.method.includes("Asset"))).toEqual([]);
    expect(writes(recording.calls)).toEqual([
      "putManifest",
      "putManifest",
      "putUpdate",
      "compareAndSwapReleaseState",
    ]);
  });

  test("Republishes only the Platforms the earlier Update had", async () => {
    const { store, handler } = setup();
    const iosOnly = await publish({
      store,
      releaseLine,
      expoExport: fixtureExport(),
      platforms: ["ios"],
    });
    await publish({ store, releaseLine, expoExport: fixtureExport() });

    const rollback = await rollBackToUpdate({ store, releaseLine, updateId: iosOnly.update.id });

    expect(rollback.update.platforms).toEqual(["ios"]);
    const android = await check(handler, { platform: "android" });
    expect(android.type === "directive" && android.directive.type).toBe("noUpdateAvailable");
  });

  test.each([
    ["Live", async (_store: Store) => {}],
    ["Paused", (store: Store) => pause({ store, releaseLine })],
    ["Rolled back to embedded", (store: Store) => rollBackToEmbedded({ store, releaseLine })],
  ])("works from a %s line and leaves it Live", async (_, arrange) => {
    const { store, handler } = setup();
    const good = await publish({ store, releaseLine, expoExport: fixtureExport() });
    await publish({ store, releaseLine, expoExport: fixtureExport() });
    await arrange(store);

    const rollback = await rollBackToUpdate({ store, releaseLine, updateId: good.update.id });

    expect(rollback.releaseState).toEqual({ status: "live", head: rollback.update.id });
    const result = await check(handler);
    expect(result.type === "manifest" && result.manifest.id).toBe(rollback.update.id);
  });

  test.each([
    ["another Channel", { channel: "staging" }],
    ["another Runtime version", { runtimeVersion: "2.0.0" }],
    ["another App", { app: "other-app" }],
  ])("an Update from %s is an error, and nothing is written", async (_, other) => {
    const recording = recordingStore(createMemoryStore());
    const { store } = recording;
    await publish({ store, releaseLine, expoExport: fixtureExport() });
    const elsewhere = await publish({
      store,
      releaseLine: { ...releaseLine, ...other },
      expoExport: fixtureExport(),
    });
    recording.calls.length = 0;

    const attempt = rollBackToUpdate({ store, releaseLine, updateId: elsewhere.update.id });

    await expect(attempt).rejects.toThrow(UpdateNotFoundError);
    await expect(attempt).rejects.toThrow(elsewhere.update.id);
    expect(writes(recording.calls)).toEqual([]);
  });

  test("an unknown Update id is an error", async () => {
    const { store } = setup();

    const attempt = rollBackToUpdate({
      store,
      releaseLine,
      updateId: "00000000-0000-4000-8000-000000000000",
    });

    await expect(attempt).rejects.toThrow(UpdateNotFoundError);
  });
});

describe("rolling back to the Embedded update", () => {
  test("sets the line Rolled back to embedded, recording the commit time and the Head it replaced", async () => {
    const { store } = setup();
    const published = await publish({ store, releaseLine, expoExport: fixtureExport() });
    vi.setSystemTime(new Date("2026-03-01T12:00:00.000Z"));

    const result = await rollBackToEmbedded({ store, releaseLine });

    expect(result).toEqual({
      releaseLine,
      previousReleaseState: { status: "live", head: published.update.id },
      releaseState: {
        status: "rolledBackToEmbedded",
        commitTime: "2026-03-01T12:00:00.000Z",
        replacedHead: published.update.id,
      },
    });
    expect((await store.getReleaseState(releaseLine))?.state).toEqual(result.releaseState);
  });

  test("every device then gets a rollBackToEmbedded Directive with the commit time", async () => {
    const { store, handler } = setup();
    const first = await publish({ store, releaseLine, expoExport: fixtureExport() });
    const head = await publish({ store, releaseLine, expoExport: fixtureExport() });
    vi.setSystemTime(new Date("2026-03-01T12:00:00.000Z"));
    await rollBackToEmbedded({ store, releaseLine });

    for (const platform of ["ios", "android"] as const) {
      for (const currentUpdateId of [undefined, first.update.id, head.update.id]) {
        const result = await check(handler, {
          platform,
          ...(currentUpdateId ? { currentUpdateId } : {}),
        });
        expect(result.type === "directive" && result.directive).toEqual({
          type: "rollBackToEmbedded",
          parameters: { commitTime: "2026-03-01T12:00:00.000Z" },
        });
      }
    }
  });

  test("works on a line where nothing has been published", async () => {
    const { store, handler } = setup();

    const result = await rollBackToEmbedded({ store, releaseLine });

    expect(result.previousReleaseState).toBeUndefined();
    expect(result.releaseState).toEqual({
      status: "rolledBackToEmbedded",
      commitTime: "2026-03-01T10:00:00.000Z",
    });
    const device = await check(handler);
    expect(device.type === "directive" && device.directive.type).toBe("rollBackToEmbedded");
  });

  test("rolling back again moves the commit time and keeps the Head it replaced", async () => {
    const { store } = setup();
    const published = await publish({ store, releaseLine, expoExport: fixtureExport() });
    await rollBackToEmbedded({ store, releaseLine });
    vi.setSystemTime(new Date("2026-03-01T13:00:00.000Z"));

    const again = await rollBackToEmbedded({ store, releaseLine });

    expect(again.releaseState).toEqual({
      status: "rolledBackToEmbedded",
      commitTime: "2026-03-01T13:00:00.000Z",
      replacedHead: published.update.id,
    });
  });

  test("publishing afterwards makes the line Live again", async () => {
    const { store, handler } = setup();
    await publish({ store, releaseLine, expoExport: fixtureExport() });
    await rollBackToEmbedded({ store, releaseLine });

    const fix = await publish({ store, releaseLine, expoExport: fixtureExport() });

    expect(fix.releaseState).toEqual({ status: "live", head: fix.update.id });
    expect(fix.pauseLifted).toBe(false);
    const result = await check(handler);
    expect(result.type === "manifest" && result.manifest.id).toBe(fix.update.id);
  });

  test.each([
    ["pause", (store: Store) => pause({ store, releaseLine })],
    ["resume", (store: Store) => resume({ store, releaseLine })],
  ])("%s is an error on a line Rolled back to embedded, and writes nothing", async (_, act) => {
    const recording = recordingStore(createMemoryStore());
    const { store } = recording;
    await publish({ store, releaseLine, expoExport: fixtureExport() });
    await rollBackToEmbedded({ store, releaseLine });
    recording.calls.length = 0;

    const attempt = act(store);

    await expect(attempt).rejects.toThrow(ReleaseStateError);
    await expect(attempt).rejects.toThrow(/Rolled back to embedded/);
    expect(writes(recording.calls)).toEqual([]);
  });
});

describe("history", () => {
  test("lists the line's Updates newest first, with the current Release state", async () => {
    const { store } = setup();
    const v1 = await publish({
      store,
      releaseLine,
      expoExport: fixtureExport(),
      message: "v1",
      gitCommit: "aaa111",
    });
    vi.setSystemTime(new Date("2026-03-01T11:00:00.000Z"));
    const v2 = await publish({
      store,
      releaseLine,
      expoExport: fixtureExport(),
      platforms: ["android"],
    });
    vi.setSystemTime(new Date("2026-03-01T12:00:00.000Z"));
    const rollback = await rollBackToUpdate({
      store,
      releaseLine,
      updateId: v1.update.id,
      message: "back to v1",
    });
    await pause({ store, releaseLine, reason: "checking" });
    await publish({
      store,
      releaseLine: { ...releaseLine, channel: "staging" },
      expoExport: fixtureExport(),
    });

    const result = await history({ store, releaseLine });

    expect(result.releaseLine).toEqual(releaseLine);
    expect(result.releaseState).toEqual({
      status: "paused",
      head: rollback.update.id,
      pausedAt: "2026-03-01T12:00:00.000Z",
      reason: "checking",
    });
    expect(result.updates).toEqual([
      {
        id: rollback.update.id,
        createdAt: "2026-03-01T12:00:00.000Z",
        platforms: ["ios", "android"],
        message: "back to v1",
        gitCommit: "aaa111",
        republishedFrom: v1.update.id,
      },
      { id: v2.update.id, createdAt: "2026-03-01T11:00:00.000Z", platforms: ["android"] },
      {
        id: v1.update.id,
        createdAt: "2026-03-01T10:00:00.000Z",
        platforms: ["ios", "android"],
        message: "v1",
        gitCommit: "aaa111",
      },
    ]);
  });

  test("of a line with nothing published is empty", async () => {
    const { store } = setup();

    const result = await history({ store, releaseLine });

    expect(result).toEqual({ releaseLine, releaseState: undefined, updates: [] });
  });
});

describe("rollbacks", () => {
  test("delete nothing: every Update, Manifest and Asset is still there", async () => {
    const { store } = setup();
    const v1 = await publish({ store, releaseLine, expoExport: fixtureExport() });
    const v2 = await publish({ store, releaseLine, expoExport: fixtureExport() });
    const before = await check(setup(store).handler);

    const republish = await rollBackToUpdate({ store, releaseLine, updateId: v1.update.id });
    await rollBackToEmbedded({ store, releaseLine });

    const ids = (await store.listUpdates(releaseLine)).map((update) => update.id).sort();
    expect(ids).toEqual([v1.update.id, v2.update.id, republish.update.id].sort());
    for (const id of ids) {
      for (const platform of ["ios", "android"] as const) {
        expect(await store.getManifest(APP, id, platform)).toBeDefined();
      }
    }
    if (before.type !== "manifest") throw new Error("expected a Manifest");
    for (const asset of [before.manifest.launchAsset, ...before.manifest.assets]) {
      const address = new URL(asset.url).pathname.split("/").pop() ?? "";
      expect(await store.hasAsset(APP, address)).toBe(true);
    }
  });
});
