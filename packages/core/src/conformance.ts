// The Store conformance suite: what every Store, built-in or third-party, must do. It's written
// against the Store contract only and uses no test framework, so a Store can run it under Vitest,
// node:test or the Workers test pool alike. See docs/writing-a-store.md.

import { sha256, toHex } from "./hash.ts";
import type {
  AssetDeliveryMode,
  ReleaseLine,
  ReleaseState,
  Store,
  StoredAsset,
  StoredManifest,
  UpdateRecord,
} from "./store.ts";

export interface StoreConformanceOptions {
  /**
   * Makes a fresh, empty Store. It's called once per case, so cases don't see each other's
   * writes; a Store backed by a shared bucket can give each one its own prefix.
   */
  createStore: () => Store | Promise<Store>;
  /** The base URL for the public delivery case. Defaults to `https://assets.example.com/yota`. */
  publicBaseUrl?: string;
  /** How the signed delivery case fetches a signed URL. Defaults to the global `fetch`. */
  fetch?: (request: Request) => Promise<Response>;
}

export interface StoreConformanceTest {
  name: string;
  /** Resolves when the Store passes, and rejects with a StoreConformanceError when it doesn't. */
  run(): Promise<void>;
}

/** A Store did something the contract doesn't allow. */
export class StoreConformanceError extends Error {
  override name = "StoreConformanceError";
}

/**
 * The conformance cases for a Store. Register each one with your test runner, for example
 * `for (const { name, run } of await storeConformanceTests({ createStore })) test(name, run)`.
 * It makes one Store first to read its declared Asset delivery modes, and includes the URL
 * cases only for the modes it declares.
 */
export async function storeConformanceTests(
  options: StoreConformanceOptions,
): Promise<StoreConformanceTest[]> {
  const modes = new Set((await options.createStore()).assetDeliveryModes);
  const withStore = (name: string, body: (store: Store) => Promise<void>) => ({
    name,
    run: async () => {
      try {
        await body(await options.createStore());
      } catch (error) {
        if (error instanceof StoreConformanceError) throw error;
        // A Store that throws fails the case too; say which case and keep the original error.
        const message = error instanceof Error ? error.message : String(error);
        throw new StoreConformanceError(`${name}: the Store threw: ${message}`, { cause: error });
      }
    },
  });
  const tests: StoreConformanceTest[] = [
    withStore("declares proxied Asset delivery", declaresProxied),
    withStore("can resolve a URL for every Asset delivery mode it declares", resolvesDeclaredModes),
    withStore("reports missing objects as not found, never as errors", reportsNotFound),
    withStore("round-trips every kind of Release state", roundTripsReleaseStates),
    withStore("round-trips Update records exactly", roundTripsUpdates),
    withStore("round-trips Manifests exactly", roundTripsManifests),
    withStore(
      "keeps a stored document apart from the objects it was written from and read into",
      copiesDocuments,
    ),
    withStore("round-trips Asset bytes with their content type", roundTripsAssets),
    withStore("leaves an existing Asset as it was when it's put again", idempotentAssets),
    withStore("checks whether an Asset exists", checksAssets),
    withStore("keeps Assets per App", keepsAssetsPerApp),
    withStore("lists exactly the Release line's Updates", listsUpdates),
    withStore("keeps Release lines with unusual names apart", keepsLinesApart),
    withStore("keeps Manifests per App, Update and Platform", keepsManifestsApart),
    withStore("writes a Release line's first state only over no state", swapsFirstState),
    withStore("swaps a Release state over its current version", swapsCurrentVersion),
    withStore("refuses a compare-and-swap over a stale version", refusesStaleVersion),
    withStore("never reuses a version, even when a state is written again", neverReusesVersions),
    withStore("lets exactly one of several concurrent compare-and-swaps win", oneSwapWins),
  ];
  if (modes.has("public")) {
    const baseUrl = (options.publicBaseUrl ?? "https://assets.example.com/yota").replace(
      /\/+$/,
      "",
    );
    tests.push(
      withStore("resolves public Asset URLs to the base URL plus the address", (store) =>
        resolvesPublicUrls(store, baseUrl),
      ),
    );
  }
  if (modes.has("signed")) {
    const send = options.fetch ?? ((request: Request) => fetch(request));
    tests.push(
      withStore("resolves signed Asset URLs that fetch the Asset's bytes", (store) =>
        resolvesSignedUrls(store, send),
      ),
    );
  }
  return tests;
}

// Fixtures

const APP = "conformance-app";
const OTHER_APP = "conformance-other-app";
const LINE: ReleaseLine = { app: APP, channel: "production", runtimeVersion: "1.0.0" };

function update(id: string, extra: Partial<UpdateRecord> = {}): UpdateRecord {
  return { id, createdAt: "2026-01-01T00:00:00.000Z", platforms: ["ios", "android"], ...extra };
}

function manifest(id: string, extra: Record<string, unknown> = {}): StoredManifest {
  return {
    id,
    createdAt: "2026-01-01T00:00:00.000Z",
    runtimeVersion: "1.0.0",
    launchAsset: {
      address: "a".repeat(64),
      key: "b".repeat(32),
      contentType: "application/javascript",
    },
    assets: [
      {
        address: "c".repeat(64),
        key: "d".repeat(32),
        contentType: "image/png",
        fileExtension: ".png",
      },
    ],
    metadata: {},
    extra,
  };
}

/** Bytes covering every byte value, so a Store that treats Assets as text fails. */
function binaryBytes(size: number, seed = 0): Uint8Array<ArrayBuffer> {
  return new Uint8Array(size).map((_, i) => (i * 7 + seed) % 256);
}

async function addressOf(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return toHex(await sha256(bytes));
}

async function readBody(asset: StoredAsset): Promise<Uint8Array> {
  if (asset.body instanceof Uint8Array) return asset.body;
  return new Uint8Array(await new Response(asset.body).arrayBuffer());
}

// Assertions

function check(condition: boolean, message: string): asserts condition {
  if (!condition) throw new StoreConformanceError(message);
}

function checkEqual(actual: unknown, expected: unknown, what: string): void {
  const a = canonical(actual);
  const e = canonical(expected);
  check(a === e, `${what}: expected ${e}, got ${a}`);
}

/** JSON with sorted keys, so equal documents compare equal whatever their key order. */
function canonical(value: unknown): string {
  return (
    JSON.stringify(value, (_, v) =>
      v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
        : v,
    ) ?? "undefined"
  );
}

function checkBytes(actual: Uint8Array, expected: Uint8Array, what: string): void {
  check(
    actual.length === expected.length,
    `${what}: ${actual.length} bytes, expected ${expected.length}`,
  );
  for (let i = 0; i < expected.length; i++) {
    check(actual[i] === expected[i], `${what}: byte ${i} differs`);
  }
}

async function swapOrFail(store: Store, line: ReleaseLine, state: ReleaseState, version?: string) {
  const result = await store.compareAndSwapReleaseState(line, state, version);
  check(result.swapped, `compare-and-swap of ${canonical(state)} didn't swap`);
  return result.version;
}

// Cases

async function declaresProxied(store: Store): Promise<void> {
  check(
    store.assetDeliveryModes.includes("proxied"),
    `assetDeliveryModes is ${canonical(store.assetDeliveryModes)}; every Store must support proxied`,
  );
}

async function resolvesDeclaredModes(store: Store): Promise<void> {
  const needsUrls = store.assetDeliveryModes.filter(
    (mode): mode is Exclude<AssetDeliveryMode, "proxied"> => mode !== "proxied",
  );
  if (needsUrls.length > 0) {
    check(
      typeof store.assetUrl === "function",
      `declares ${needsUrls.join(" and ")} delivery but has no assetUrl`,
    );
  }
}

async function reportsNotFound(store: Store): Promise<void> {
  const id = "00000000-0000-4000-8000-000000000000";
  checkEqual(await store.getReleaseState(LINE), undefined, "getReleaseState of an empty line");
  checkEqual(await store.getUpdate(LINE, id), undefined, "getUpdate of a missing Update");
  checkEqual(await store.listUpdates(LINE), [], "listUpdates of an empty line");
  checkEqual(await store.getManifest(APP, id, "ios"), undefined, "getManifest of a missing one");
  checkEqual(await store.hasAsset(APP, "0".repeat(64)), false, "hasAsset of a missing Asset");
  checkEqual(await store.getAsset(APP, "0".repeat(64)), undefined, "getAsset of a missing Asset");
}

async function roundTripsReleaseStates(store: Store): Promise<void> {
  const states: ReleaseState[] = [
    { status: "live", head: "11111111-1111-4111-8111-111111111111" },
    {
      status: "paused",
      head: "11111111-1111-4111-8111-111111111111",
      pausedAt: "2026-01-02T03:04:05.678Z",
      reason: 'crash on "launch", see #12 ✋',
    },
    {
      status: "paused",
      head: "22222222-2222-4222-8222-222222222222",
      pausedAt: "2026-01-03T00:00:00.000Z",
    },
    { status: "rolledBackToEmbedded", commitTime: "2026-01-04T00:00:00.000Z", replacedHead: "x" },
    { status: "rolledBackToEmbedded", commitTime: "2026-01-05T00:00:00.000Z" },
  ];
  let version: string | undefined;
  for (const state of states) {
    version = await swapOrFail(store, LINE, state, version);
    const stored = await store.getReleaseState(LINE);
    checkEqual(stored?.state, state, "the stored Release state");
    checkEqual(stored?.version, version, "the stored version");
  }
}

async function roundTripsUpdates(store: Store): Promise<void> {
  const plain = update("11111111-1111-4111-8111-111111111111", { platforms: ["android"] });
  const full = update("22222222-2222-4222-8222-222222222222", {
    message: "Fix the crash on launch — für alle 🚀",
    gitCommit: "0123456789abcdef0123456789abcdef01234567",
    republishedFrom: plain.id,
  });
  await store.putUpdate(LINE, plain);
  await store.putUpdate(LINE, full);
  checkEqual(await store.getUpdate(LINE, plain.id), plain, "an Update record");
  checkEqual(await store.getUpdate(LINE, full.id), full, "an Update record with every field");
}

async function roundTripsManifests(store: Store): Promise<void> {
  const id = "11111111-1111-4111-8111-111111111111";
  const stored = manifest(id, {
    expoClient: {
      name: "Conformance ✓",
      nested: { list: [1, 2.5, -3, true, false, null, "", 'multi\nline "quoted"'] },
      empty: {},
    },
  });
  await store.putManifest(APP, id, "ios", stored);
  checkEqual(await store.getManifest(APP, id, "ios"), stored, "a stored Manifest");
}

async function copiesDocuments(store: Store): Promise<void> {
  // Change each document after writing it, and again after reading it: neither may reach the
  // stored copy.
  const record = update("11111111-1111-4111-8111-111111111111");
  const state: ReleaseState = { status: "paused", head: record.id, pausedAt: record.createdAt };
  const stored = manifest(record.id, { expoClient: { name: "Before", plugins: ["a"] } });
  const originals = [record, state, stored].map((document) => JSON.parse(canonical(document)));

  await store.putUpdate(LINE, record);
  await swapOrFail(store, LINE, state);
  await store.putManifest(APP, record.id, "ios", stored);
  record.platforms.push("ios");
  record.message = "changed after the write";
  state.head = "changed after the write";
  stored.assets[0] = { ...stored.launchAsset };
  (stored.extra.expoClient as { plugins: string[] }).plugins.push("changed after the write");

  const read = async () =>
    [
      await store.getUpdate(LINE, record.id),
      (await store.getReleaseState(LINE))?.state,
      await store.getManifest(APP, record.id, "ios"),
    ] as const;
  const [readUpdate, readState, readManifest] = await read();
  checkEqual([readUpdate, readState, readManifest], originals, "documents changed after writing");
  readUpdate?.platforms.pop();
  if (readState?.status === "paused") readState.pausedAt = "changed after the read";
  readManifest?.assets.pop();
  checkEqual(await read(), originals, "documents changed after reading");
}

async function roundTripsAssets(store: Store): Promise<void> {
  for (const [bytes, contentType] of [
    [binaryBytes(70_000), "image/png"],
    [binaryBytes(1, 9), "font/ttf"],
    [new TextEncoder().encode("export default 1;\n"), "application/javascript"],
  ] as const) {
    const address = await addressOf(bytes);
    await store.putAsset(APP, address, { contentType, bytes });
    const stored = await store.getAsset(APP, address);
    check(stored !== undefined, `getAsset found nothing for an Asset just put (${contentType})`);
    checkEqual(stored.contentType, contentType, "the stored content type");
    checkBytes(await readBody(stored), bytes, `the stored ${contentType} bytes`);
  }
}

async function idempotentAssets(store: Store): Promise<void> {
  const bytes = binaryBytes(1024, 3);
  const address = await addressOf(bytes);
  await store.putAsset(APP, address, { contentType: "image/png", bytes });
  await store.putAsset(APP, address, { contentType: "image/png", bytes });
  await store.putAsset(APP, address, {
    contentType: "application/octet-stream",
    bytes: binaryBytes(16, 5),
  });
  const stored = await store.getAsset(APP, address);
  check(stored !== undefined, "getAsset found nothing after repeated puts");
  checkEqual(stored.contentType, "image/png", "the content type after repeated puts");
  checkBytes(await readBody(stored), bytes, "the bytes after repeated puts");
}

async function checksAssets(store: Store): Promise<void> {
  const bytes = binaryBytes(64, 1);
  const address = await addressOf(bytes);
  checkEqual(await store.hasAsset(APP, address), false, "hasAsset before the put");
  await store.putAsset(APP, address, { contentType: "image/png", bytes });
  checkEqual(await store.hasAsset(APP, address), true, "hasAsset after the put");
  checkEqual(await store.hasAsset(APP, "f".repeat(64)), false, "hasAsset of another address");
}

async function keepsAssetsPerApp(store: Store): Promise<void> {
  const bytes = binaryBytes(64, 2);
  const address = await addressOf(bytes);
  await store.putAsset(APP, address, { contentType: "image/png", bytes });
  checkEqual(await store.hasAsset(OTHER_APP, address), false, "hasAsset under another App");
  checkEqual(await store.getAsset(OTHER_APP, address), undefined, "getAsset under another App");
  await store.putAsset(OTHER_APP, address, { contentType: "image/webp", bytes });
  checkEqual(
    (await store.getAsset(APP, address))?.contentType,
    "image/png",
    "the first App's Asset",
  );
  checkEqual(
    (await store.getAsset(OTHER_APP, address))?.contentType,
    "image/webp",
    "the other App's Asset",
  );
}

async function listsUpdates(store: Store): Promise<void> {
  const ids = Array.from(
    { length: 25 },
    (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
  );
  for (const id of ids) await store.putUpdate(LINE, update(id));
  await store.putUpdate({ ...LINE, channel: "staging" }, update("other-channel"));
  await store.putUpdate({ ...LINE, runtimeVersion: "2.0.0" }, update("other-runtime"));
  await store.putUpdate({ ...LINE, app: OTHER_APP }, update("other-app"));
  const listed = (await store.listUpdates(LINE)).map((record) => record.id).sort();
  checkEqual(listed, [...ids].sort(), "the Updates listed for the line");
  checkEqual(
    await store.getUpdate(LINE, "other-channel"),
    undefined,
    "getUpdate of another line's Update",
  );
}

async function keepsLinesApart(store: Store): Promise<void> {
  // Names a key layout could confuse: separators, dot segments, encodings and non-ASCII text.
  const lines: ReleaseLine[] = [
    { app: APP, channel: "a/b", runtimeVersion: "c" },
    { app: APP, channel: "a", runtimeVersion: "b/c" },
    { app: APP, channel: "a%2Fb", runtimeVersion: "c" },
    { app: APP, channel: "..", runtimeVersion: "../1.0.0" },
    { app: APP, channel: "canal ñ 日本", runtimeVersion: "1.0.0 (beta)+build.7" },
    { app: APP, channel: "production", runtimeVersion: "exposdk:52.0.0" },
  ];
  for (const [index, line] of lines.entries()) {
    await swapOrFail(store, line, { status: "live", head: `head-${index}` });
    await store.putUpdate(line, update(`update-${index}`));
  }
  for (const [index, line] of lines.entries()) {
    const where = `the line ${canonical(line)}`;
    checkEqual(
      (await store.getReleaseState(line))?.state,
      { status: "live", head: `head-${index}` },
      where,
    );
    checkEqual(
      (await store.listUpdates(line)).map((record) => record.id),
      [`update-${index}`],
      where,
    );
  }
}

async function keepsManifestsApart(store: Store): Promise<void> {
  const id = "11111111-1111-4111-8111-111111111111";
  const otherId = "22222222-2222-4222-8222-222222222222";
  await store.putManifest(APP, id, "ios", manifest(id, { platform: "ios" }));
  await store.putManifest(APP, id, "android", manifest(id, { platform: "android" }));
  await store.putManifest(APP, otherId, "ios", manifest(otherId, { update: "other" }));
  await store.putManifest(OTHER_APP, id, "ios", manifest(id, { app: "other" }));
  const extra = async (app: string, updateId: string, platform: "ios" | "android") =>
    (await store.getManifest(app, updateId, platform))?.extra;
  checkEqual(await extra(APP, id, "ios"), { platform: "ios" }, "the iOS Manifest");
  checkEqual(await extra(APP, id, "android"), { platform: "android" }, "the Android Manifest");
  checkEqual(await extra(APP, otherId, "ios"), { update: "other" }, "another Update's Manifest");
  checkEqual(await extra(OTHER_APP, id, "ios"), { app: "other" }, "another App's Manifest");
  checkEqual(await extra(OTHER_APP, id, "android"), undefined, "another App's Android Manifest");
}

async function swapsFirstState(store: Store): Promise<void> {
  const first: ReleaseState = { status: "live", head: "first" };
  await swapOrFail(store, LINE, first);
  const again = await store.compareAndSwapReleaseState(
    LINE,
    { status: "live", head: "x" },
    undefined,
  );
  checkEqual(again, { swapped: false }, "a second first write");
  checkEqual((await store.getReleaseState(LINE))?.state, first, "the state after a refused write");
}

async function swapsCurrentVersion(store: Store): Promise<void> {
  const firstVersion = await swapOrFail(store, LINE, { status: "live", head: "first" });
  const second: ReleaseState = { status: "live", head: "second" };
  const secondVersion = await swapOrFail(store, LINE, second, firstVersion);
  check(secondVersion !== firstVersion, "the version didn't change on a write");
  checkEqual(
    await store.getReleaseState(LINE),
    { state: second, version: secondVersion },
    "the state",
  );
}

async function refusesStaleVersion(store: Store): Promise<void> {
  const firstVersion = await swapOrFail(store, LINE, { status: "live", head: "first" });
  const current: ReleaseState = { status: "live", head: "second" };
  const currentVersion = await swapOrFail(store, LINE, current, firstVersion);
  for (const stale of [firstVersion, "not-a-version"]) {
    const result = await store.compareAndSwapReleaseState(
      LINE,
      { status: "live", head: "x" },
      stale,
    );
    checkEqual(result, { swapped: false }, `a swap over the stale version ${stale}`);
  }
  checkEqual(
    await store.getReleaseState(LINE),
    { state: current, version: currentVersion },
    "the state after refused swaps",
  );
}

async function neverReusesVersions(store: Store): Promise<void> {
  // Write A, A again, B, then A once more. A version derived from the content would repeat, and
  // a stale token would become valid again when an earlier state comes back.
  const a: ReleaseState = { status: "live", head: "a" };
  const b: ReleaseState = { status: "live", head: "b" };
  const versions: string[] = [];
  let version: string | undefined;
  for (const state of [a, a, b, a]) {
    version = await swapOrFail(store, LINE, state, version);
    versions.push(version);
  }
  check(
    new Set(versions).size === versions.length,
    `writing A, A, B, A gave the versions ${canonical(versions)}; every write needs a new one`,
  );
  for (const stale of versions.slice(0, -1)) {
    const result = await store.compareAndSwapReleaseState(LINE, b, stale);
    checkEqual(result, { swapped: false }, `a swap over the earlier version ${stale}`);
  }
  checkEqual(
    await store.getReleaseState(LINE),
    { state: a, version },
    "the state after refused swaps",
  );
}

async function oneSwapWins(store: Store): Promise<void> {
  // Race on a line's first write, then on a line that already has a version.
  const seeded = { ...LINE, channel: "seeded" };
  const seededVersion = await swapOrFail(store, seeded, { status: "live", head: "seed" });
  for (const [line, version] of [
    [LINE, undefined],
    [seeded, seededVersion],
  ] as const) {
    const racers = Array.from(
      { length: 8 },
      (_, i): ReleaseState => ({
        status: "live",
        head: `racer-${i}`,
      }),
    );
    const results = await Promise.all(
      racers.map((state) => store.compareAndSwapReleaseState(line, state, version)),
    );
    const winners = racers.flatMap((state, i) => {
      const result = results[i];
      return result?.swapped ? [{ state, version: result.version }] : [];
    });
    check(
      winners.length === 1,
      `${winners.length} of 8 concurrent swaps over ${version ?? "no state"} won; exactly one must`,
    );
    checkEqual(await store.getReleaseState(line), winners[0], "the state after the race");
  }
}

async function resolvesPublicUrls(store: Store, baseUrl: string): Promise<void> {
  const bytes = binaryBytes(256, 4);
  const address = await addressOf(bytes);
  await store.putAsset(APP, address, { contentType: "image/png", bytes });
  check(typeof store.assetUrl === "function", "declares public delivery but has no assetUrl");
  for (const base of [baseUrl, `${baseUrl}/`]) {
    const url = await store.assetUrl(APP, address, { mode: "public", baseUrl: base });
    check(
      url.startsWith(`${baseUrl}/`) && url.endsWith(address),
      `the public URL ${url} isn't the base URL ${baseUrl} plus the Asset's address`,
    );
  }
  const other = await store.assetUrl(OTHER_APP, address, { mode: "public", baseUrl });
  const mine = await store.assetUrl(APP, address, { mode: "public", baseUrl });
  check(other !== mine, "two Apps' copies of an Asset resolve to the same public URL");
}

async function resolvesSignedUrls(
  store: Store,
  send: (request: Request) => Promise<Response>,
): Promise<void> {
  const bytes = binaryBytes(2048, 6);
  const address = await addressOf(bytes);
  await store.putAsset(APP, address, { contentType: "font/ttf", bytes });
  check(typeof store.assetUrl === "function", "declares signed delivery but has no assetUrl");
  const url = await store.assetUrl(APP, address, { mode: "signed", expiresInSeconds: 300 });
  const response = await send(new Request(url));
  check(response.status === 200, `fetching the signed URL answered ${response.status}`);
  checkEqual(response.headers.get("content-type"), "font/ttf", "the signed URL's content type");
  checkBytes(new Uint8Array(await response.arrayBuffer()), bytes, "the signed URL's bytes");
}
