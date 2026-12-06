import { describe, expect, test } from "vitest";
import {
  createMemoryStore,
  createServer,
  type Handler,
  type Platform,
  pause,
  publish,
  ReleaseStateError,
  resume,
  type Store,
  verifyUpdateCheck,
} from "../src/index.ts";
import { APP, fixtureExport, manifestUrl, recordingStore } from "./helpers.ts";

const releaseLine = { app: APP, channel: "production", runtimeVersion: "1.0.0" };

function setup(store: Store = createMemoryStore()) {
  const handler = createServer({ store, apps: { [APP]: {} } });
  return { store, handler };
}

/** What a device on this Platform, running `currentUpdateId` (or its Embedded update), is told. */
async function deviceSees(
  handler: Handler,
  options: { platform?: Platform; currentUpdateId?: string; channel?: string } = {},
): Promise<string> {
  const result = await verifyUpdateCheck({
    fetch: handler,
    url: manifestUrl(),
    platform: options.platform ?? "ios",
    runtimeVersion: "1.0.0",
    channel: options.channel ?? "production",
    ...(options.currentUpdateId ? { currentUpdateId: options.currentUpdateId } : {}),
  });
  return result.type === "manifest" ? result.manifest.id : result.directive.type;
}

const isoNow = (before: number) => ({
  asymmetricMatch: (value: unknown) =>
    typeof value === "string" &&
    new Date(value).toISOString() === value &&
    Date.parse(value) >= before - 1 &&
    Date.parse(value) <= Date.now(),
});

describe("pause", () => {
  test("turns a Live Release line Paused with the same Head, recording when and why", async () => {
    const { store } = setup();
    const published = await publish({ store, releaseLine, expoExport: fixtureExport() });
    const before = Date.now();

    const result = await pause({ store, releaseLine, reason: "crash on launch" });

    expect(result).toEqual({
      releaseLine,
      changed: true,
      previousReleaseState: { status: "live", head: published.update.id },
      releaseState: {
        status: "paused",
        head: published.update.id,
        pausedAt: isoNow(before),
        reason: "crash on launch",
      },
    });
    expect(await store.getReleaseState(releaseLine)).toEqual(result.releaseState);
  });

  test("records no reason when none is given", async () => {
    const { store } = setup();
    await publish({ store, releaseLine, expoExport: fixtureExport() });

    const result = await pause({ store, releaseLine });

    expect(result.releaseState).not.toHaveProperty("reason");
  });

  test("while Paused, every device gets noUpdateAvailable", async () => {
    const { store, handler } = setup();
    const first = await publish({ store, releaseLine, expoExport: fixtureExport() });
    const head = await publish({ store, releaseLine, expoExport: fixtureExport() });

    await pause({ store, releaseLine });

    for (const platform of ["ios", "android"] as const) {
      expect(await deviceSees(handler, { platform })).toBe("noUpdateAvailable");
      expect(await deviceSees(handler, { platform, currentUpdateId: first.update.id })).toBe(
        "noUpdateAvailable",
      );
      expect(await deviceSees(handler, { platform, currentUpdateId: head.update.id })).toBe(
        "noUpdateAvailable",
      );
    }
  });

  test("is a no-op on a Paused line, keeping the original time and reason", async () => {
    const recording = recordingStore(createMemoryStore());
    const { store } = recording;
    await publish({ store, releaseLine, expoExport: fixtureExport() });
    const first = await pause({ store, releaseLine, reason: "first" });
    recording.calls.length = 0;

    const second = await pause({ store, releaseLine, reason: "second" });

    expect(second.changed).toBe(false);
    expect(second.releaseState).toEqual(first.releaseState);
    expect(second.previousReleaseState).toEqual(first.releaseState);
    expect(recording.calls.filter((call) => call.method.startsWith("put"))).toEqual([]);
  });

  test("is an error when nothing has been published, and writes nothing", async () => {
    const recording = recordingStore(createMemoryStore());

    const attempt = pause({ store: recording.store, releaseLine });

    await expect(attempt).rejects.toThrow(ReleaseStateError);
    await expect(attempt).rejects.toThrow(/nothing has been published/);
    expect(recording.calls.filter((call) => call.method.startsWith("put"))).toEqual([]);
  });

  test("affects only its own Release line", async () => {
    const { store, handler } = setup();
    await publish({ store, releaseLine, expoExport: fixtureExport() });
    const staging = await publish({
      store,
      releaseLine: { ...releaseLine, channel: "staging" },
      expoExport: fixtureExport(),
    });

    await pause({ store, releaseLine });

    expect(await deviceSees(handler, { channel: "staging" })).toBe(staging.update.id);
  });
});

describe("resume", () => {
  test("turns a Paused line Live with the same Head, so devices get it again", async () => {
    const { store, handler } = setup();
    const published = await publish({ store, releaseLine, expoExport: fixtureExport() });
    const paused = await pause({ store, releaseLine, reason: "checking" });

    const result = await resume({ store, releaseLine });

    expect(result).toEqual({
      releaseLine,
      changed: true,
      previousReleaseState: paused.releaseState,
      releaseState: { status: "live", head: published.update.id },
    });
    expect(await store.getReleaseState(releaseLine)).toEqual(result.releaseState);
    expect(await deviceSees(handler)).toBe(published.update.id);
  });

  test("is a no-op on a Live line", async () => {
    const recording = recordingStore(createMemoryStore());
    const { store } = recording;
    const published = await publish({ store, releaseLine, expoExport: fixtureExport() });
    recording.calls.length = 0;

    const result = await resume({ store, releaseLine });

    expect(result.changed).toBe(false);
    expect(result.releaseState).toEqual({ status: "live", head: published.update.id });
    expect(result.previousReleaseState).toEqual(result.releaseState);
    expect(recording.calls.filter((call) => call.method.startsWith("put"))).toEqual([]);
  });

  test("is an error when nothing has been published, and writes nothing", async () => {
    const recording = recordingStore(createMemoryStore());

    const attempt = resume({ store: recording.store, releaseLine });

    await expect(attempt).rejects.toThrow(ReleaseStateError);
    await expect(attempt).rejects.toThrow(/nothing has been published/);
    expect(recording.calls.filter((call) => call.method.startsWith("put"))).toEqual([]);
  });
});

describe("publish and a Paused line", () => {
  test("publishing with the paused option leaves the line Paused with the new Head", async () => {
    const { store, handler } = setup();
    const first = await publish({ store, releaseLine, expoExport: fixtureExport() });
    const before = Date.now();

    const second = await publish({
      store,
      releaseLine,
      expoExport: fixtureExport(),
      paused: true,
    });

    expect(second.releaseState).toEqual({
      status: "paused",
      head: second.update.id,
      pausedAt: isoNow(before),
    });
    expect(second.pauseLifted).toBe(false);
    expect(await deviceSees(handler, { currentUpdateId: first.update.id })).toBe(
      "noUpdateAvailable",
    );

    await resume({ store, releaseLine });
    expect(await deviceSees(handler, { currentUpdateId: first.update.id })).toBe(second.update.id);
  });

  test("publishing paused onto an empty Release line starts it Paused", async () => {
    const { store, handler } = setup();

    const result = await publish({ store, releaseLine, expoExport: fixtureExport(), paused: true });

    expect(result.previousReleaseState).toBeUndefined();
    expect(result.releaseState.status).toBe("paused");
    expect(await deviceSees(handler)).toBe("noUpdateAvailable");
  });

  test("publishing onto a Paused line without the option makes it Live and says so", async () => {
    const { store, handler } = setup();
    await publish({ store, releaseLine, expoExport: fixtureExport() });
    const paused = await pause({ store, releaseLine, reason: "bad build" });

    const fix = await publish({ store, releaseLine, expoExport: fixtureExport() });

    expect(fix.pauseLifted).toBe(true);
    expect(fix.previousReleaseState).toEqual(paused.releaseState);
    expect(fix.releaseState).toEqual({ status: "live", head: fix.update.id });
    expect(await deviceSees(handler)).toBe(fix.update.id);
  });

  test("publishing onto a Live line doesn't report a lifted pause", async () => {
    const { store } = setup();
    await publish({ store, releaseLine, expoExport: fixtureExport() });

    const result = await publish({ store, releaseLine, expoExport: fixtureExport() });

    expect(result.pauseLifted).toBe(false);
  });

  test("publishing paused onto a Paused line changes only the Head, keeping when and why", async () => {
    const { store } = setup();
    await publish({ store, releaseLine, expoExport: fixtureExport() });
    const paused = await pause({ store, releaseLine, reason: "bad build" });

    const result = await publish({
      store,
      releaseLine,
      expoExport: fixtureExport(),
      paused: true,
    });

    expect(result.pauseLifted).toBe(false);
    expect(result.releaseState).toEqual({ ...paused.releaseState, head: result.update.id });
    expect(await store.getReleaseState(releaseLine)).toEqual(result.releaseState);
  });
});

describe("pause and resume", () => {
  test("delete nothing: every Update and Manifest is still there", async () => {
    const { store } = setup();
    const first = await publish({ store, releaseLine, expoExport: fixtureExport() });
    const second = await publish({ store, releaseLine, expoExport: fixtureExport() });

    await pause({ store, releaseLine });
    await resume({ store, releaseLine });
    await pause({ store, releaseLine });

    const updates = await store.listUpdates(releaseLine);
    expect(updates.map((update) => update.id).sort()).toEqual(
      [first.update.id, second.update.id].sort(),
    );
    for (const { update } of [first, second]) {
      for (const platform of ["ios", "android"] as const) {
        expect(await store.getManifest(APP, update.id, platform)).toBeDefined();
      }
    }
  });
});
