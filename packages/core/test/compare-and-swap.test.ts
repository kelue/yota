import { describe, expect, test } from "vitest";
import {
  createMemoryStore,
  createServer,
  history,
  pause,
  publish,
  type ReleaseStateChange,
  ReleaseStateConflictError,
  resume,
  rollBackToEmbedded,
  rollBackToUpdate,
  type Store,
  verifyUpdateCheck,
} from "../src/index.ts";
import {
  APP,
  fixtureExport,
  fixtureFile,
  fixtureMetadata,
  manifestUrl,
  sha256Hex,
} from "./helpers.ts";

const releaseLine = { app: APP, channel: "production", runtimeVersion: "1.0.0" };

/**
 * A real Store whose Release state writes wait until `racers` operations have all reached
 * theirs. Every racer has read the Release state by then, so they all race on the same version.
 */
function racingStore(inner: Store, racers: number): Store {
  let arrived = 0;
  let release: () => void = () => {};
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  return withOverride(inner, "compareAndSwapReleaseState", async (...args) => {
    arrived++;
    if (arrived === racers) release();
    await barrier;
    return inner.compareAndSwapReleaseState(...args);
  });
}

/** A real Store whose `method` fails on its `nth` call, like a dropped connection mid-publish. */
function failingStore(inner: Store, method: keyof Store, nth: number): Store {
  let calls = 0;
  const original = inner[method] as (...args: unknown[]) => Promise<unknown>;
  const failing = (...args: unknown[]) => {
    calls++;
    if (calls === nth) return Promise.reject(new Error(`injected ${method} failure`));
    return original(...args);
  };
  return withOverride(inner, method, failing as Store[typeof method]);
}

function withOverride<K extends keyof Store>(inner: Store, method: K, override: Store[K]): Store {
  return new Proxy(inner, {
    get: (target, property, receiver) =>
      property === method ? override : Reflect.get(target, property, receiver),
  });
}

async function deviceSees(store: Store): Promise<string> {
  const result = await verifyUpdateCheck({
    fetch: createServer({ store, apps: { [APP]: {} } }),
    url: manifestUrl(),
    platform: "ios",
    runtimeVersion: "1.0.0",
  });
  return result.type === "manifest" ? result.manifest.id : result.directive.type;
}

describe("the Store's compare-and-swap on Release states", () => {
  test("writes only over the version the caller read", async () => {
    const store = createMemoryStore();
    const live = { status: "live" as const, head: "update-1" };
    const next = { status: "live" as const, head: "update-2" };

    const first = await store.compareAndSwapReleaseState(releaseLine, live, undefined);
    const stored = await store.getReleaseState(releaseLine);
    const again = await store.compareAndSwapReleaseState(releaseLine, next, undefined);
    const stale = await store.compareAndSwapReleaseState(releaseLine, next, "not-the-version");

    expect(first.swapped).toBe(true);
    expect(stored).toEqual({ state: live, version: first.swapped ? first.version : "" });
    expect(again).toEqual({ swapped: false });
    expect(stale).toEqual({ swapped: false });
    expect(await store.getReleaseState(releaseLine)).toEqual(stored);

    const second = await store.compareAndSwapReleaseState(releaseLine, next, stored?.version);
    expect(second.swapped).toBe(true);
    expect(second.swapped && second.version).not.toBe(stored?.version);
    expect((await store.getReleaseState(releaseLine))?.state).toEqual(next);
  });
});

describe("racing Publisher operations", () => {
  test("of two publishes to the same Release line, exactly one wins", async () => {
    const memory = createMemoryStore();
    await publish({ store: memory, releaseLine, expoExport: fixtureExport() });
    const store = racingStore(memory, 2);

    const results = await Promise.allSettled([
      publish({ store, releaseLine, expoExport: fixtureExport(), message: "a" }),
      publish({ store, releaseLine, expoExport: fixtureExport(), message: "b" }),
    ]);

    const won = results.filter((result) => result.status === "fulfilled");
    const lost = results.filter((result) => result.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]?.reason).toBeInstanceOf(ReleaseStateConflictError);
    expect(String(lost[0]?.reason)).toMatch(
      /changed while this operation ran.*didn't touch its Release state.*orphan.*history/is,
    );
    const winner = won[0]?.value;
    expect((await memory.getReleaseState(releaseLine))?.state).toEqual(winner?.releaseState);
    expect(await deviceSees(memory)).toBe(winner?.update.id);
    // The loser's Update record was written before the race was lost: an orphan in history.
    const { updates } = await history({ store: memory, releaseLine });
    expect(updates).toHaveLength(3);
    expect(updates.map((update) => update.message).sort()).toEqual([undefined, "a", "b"].sort());
  });

  test.each([
    // The last column is how many Update records the race writes, winner's and loser's alike.
    ["pause", async (_store: Store) => {}, (store: Store) => pause({ store, releaseLine }), 1],
    [
      "resume",
      (store: Store) => pause({ store, releaseLine }),
      (store: Store) => resume({ store, releaseLine }),
      1,
    ],
    [
      "rollback to an Update",
      async (_store: Store) => {},
      async (store: Store) => {
        const [first] = await store.listUpdates(releaseLine);
        return rollBackToUpdate({ store, releaseLine, updateId: first?.id ?? "" });
      },
      2,
    ],
    [
      "rollback to embedded",
      async (_store: Store) => {},
      (store: Store) => rollBackToEmbedded({ store, releaseLine }),
      1,
    ],
  ])(
    "%s racing a publish: exactly one wins, and the loser leaves the Release state alone",
    async (_, arrange, act, recordsWritten) => {
      const memory = createMemoryStore();
      await publish({ store: memory, releaseLine, expoExport: fixtureExport() });
      await arrange(memory);
      const store = racingStore(memory, 2);

      const results: PromiseSettledResult<ReleaseStateChange>[] = await Promise.allSettled([
        act(store),
        publish({ store, releaseLine, expoExport: fixtureExport() }),
      ]);

      const won = results.filter((result) => result.status === "fulfilled");
      const lost = results.filter((result) => result.status === "rejected");
      expect(won).toHaveLength(1);
      expect(lost[0]?.reason).toBeInstanceOf(ReleaseStateConflictError);
      expect((await memory.getReleaseState(releaseLine))?.state).toEqual(
        won[0]?.value.releaseState,
      );
      // Whichever side lost, an Update record it wrote stays in history as an orphan.
      const { updates } = await history({ store: memory, releaseLine });
      expect(updates).toHaveLength(1 + recordsWritten);
    },
  );
});

describe("a publish that fails partway", () => {
  test.each([
    ["uploading an Asset", "putAsset" as const],
    ["writing a Manifest", "putManifest" as const],
    ["writing the Update record", "putUpdate" as const],
    ["writing the Release state", "compareAndSwapReleaseState" as const],
  ])("while %s leaves the Release state as it was", async (_, method) => {
    const memory = createMemoryStore();
    const before = await publish({
      store: memory,
      releaseLine,
      expoExport: fixtureExport(),
      platforms: ["ios"],
    });
    const stored = await memory.getReleaseState(releaseLine);
    // Publishing Android next uploads its bundle, the one Asset iOS didn't have.
    const store = failingStore(memory, method, 1);

    const attempt = publish({
      store,
      releaseLine,
      expoExport: fixtureExport(),
      platforms: ["android"],
    });

    await expect(attempt).rejects.toThrow(`injected ${method} failure`);
    expect(await memory.getReleaseState(releaseLine)).toEqual(stored);
    expect(await deviceSees(memory)).toBe(before.update.id);
  });

  test("leaves what it uploaded as harmless orphans that nothing serves", async () => {
    const memory = createMemoryStore();
    const before = await publish({
      store: memory,
      releaseLine,
      expoExport: fixtureExport(),
      platforms: ["ios"],
    });
    const store = failingStore(memory, "putUpdate", 1);

    await expect(
      publish({ store, releaseLine, expoExport: fixtureExport(), platforms: ["android"] }),
    ).rejects.toThrow();

    // The Android bundle was uploaded, but the Head is still the iOS-only Update.
    const { fileMetadata } = await fixtureMetadata();
    const androidBundle = await fixtureFile(fileMetadata.android.bundle);
    expect(await memory.hasAsset(APP, sha256Hex(androidBundle))).toBe(true);
    expect((await memory.getReleaseState(releaseLine))?.state).toEqual({
      status: "live",
      head: before.update.id,
    });
    expect(await deviceSees(memory)).toBe(before.update.id);
  });

  test("a rollback that fails partway leaves the Release state as it was too", async () => {
    const memory = createMemoryStore();
    const first = await publish({ store: memory, releaseLine, expoExport: fixtureExport() });
    const head = await publish({ store: memory, releaseLine, expoExport: fixtureExport() });
    const stored = await memory.getReleaseState(releaseLine);
    const store = failingStore(memory, "putManifest", 2);

    await expect(
      rollBackToUpdate({ store, releaseLine, updateId: first.update.id }),
    ).rejects.toThrow("injected putManifest failure");

    expect(await memory.getReleaseState(releaseLine)).toEqual(stored);
    expect(await deviceSees(memory)).toBe(head.update.id);
  });
});
