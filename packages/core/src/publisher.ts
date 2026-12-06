import { contentTypeForExtension } from "./content-type.ts";
import { md5Hex, sha256, toHex } from "./hash.ts";
import {
  type AssetReference,
  PLATFORMS,
  type Platform,
  type ReleaseLine,
  type ReleaseState,
  type Store,
  type StoredManifest,
  type UpdateRecord,
} from "./store.ts";

/**
 * Reads files from an `expo export` output by their path relative to the output directory, such
 * as `metadata.json` or `assets/<md5>`. The CLI reads from disk; tests read from memory.
 */
export interface ExportReader {
  readFile(path: string): Promise<Uint8Array<ArrayBuffer>>;
}

export interface PublishOptions {
  store: Store;
  releaseLine: ReleaseLine;
  expoExport: ExportReader;
  /** The Platforms to publish. Defaults to every Platform in the export. */
  platforms?: Platform[];
  /** The resolved public app config, served to the app as `extra.expoClient`. */
  expoClient?: Record<string, unknown>;
  /**
   * Leave the Release line Paused with the new Head, to check it before devices get it. If the
   * line is already Paused, its pause time and reason stay.
   */
  paused?: boolean;
  /** Says what the Update is, for the Release line's history. */
  message?: string;
  /** The git commit the export was built from. */
  gitCommit?: string;
}

/** What a Publisher operation did to a Release line. */
export interface ReleaseStateChange {
  releaseLine: ReleaseLine;
  /** The Release state now, with its Head. */
  releaseState: ReleaseState;
  /** The Release state before, or `undefined` if nothing had been published. */
  previousReleaseState: ReleaseState | undefined;
}

export interface PublishResult extends ReleaseStateChange {
  /** The new Update, now the Head. */
  update: UpdateRecord;
  /** True when the line was Paused and this publish made it Live. */
  pauseLifted: boolean;
}

/** Thrown when an operation isn't allowed from the Release line's current state. */
export class ReleaseStateError extends Error {
  override name = "ReleaseStateError";
}

/**
 * Thrown when another Publisher operation changed the Release line between this operation
 * reading its Release state and writing it. The Release state is the other operation's. Anything
 * this operation wrote before then (Assets, Manifests, an Update record) stays as an orphan that
 * devices are never offered, though an orphaned Update record does show in `history`.
 */
export class ReleaseStateConflictError extends Error {
  override name = "ReleaseStateConflictError";
}

/** Thrown when a Release line has no Update with the given id. */
export class UpdateNotFoundError extends Error {
  override name = "UpdateNotFoundError";
}

/**
 * Publishes an `expo export` output as a new Update and makes it the Head of its Release line.
 * The line becomes Live, lifting any pause (the result's `pauseLifted` says so), unless
 * `paused` is set: then the line is Paused with the new Head, and an existing pause keeps its
 * time and reason. The writes go in an order that keeps devices safe: Assets, then a stored
 * Manifest per Platform, then the Update record, and the Release state last.
 */
export async function publish(options: PublishOptions): Promise<PublishResult> {
  const { store, releaseLine, expoExport } = options;
  const { app } = releaseLine;
  const exported = await readExportMetadata(expoExport);
  const platforms = selectPlatforms(exported, options.platforms);
  const current = await store.getReleaseState(releaseLine);
  const previousReleaseState = current?.state;

  const references = new Map<string, AssetReference>();
  const uploadAsset = async (path: string, contentType: string): Promise<AssetReference> => {
    const known = references.get(path);
    if (known) return known;
    const bytes = await expoExport.readFile(path);
    const address = toHex(await sha256(bytes));
    if (!(await store.hasAsset(app, address))) {
      await store.putAsset(app, address, { contentType, bytes });
    }
    const reference = { address, key: md5Hex(bytes), contentType };
    references.set(path, reference);
    return reference;
  };

  const platformAssets = new Map<
    Platform,
    { launchAsset: AssetReference; assets: AssetReference[] }
  >();
  for (const platform of platforms) {
    const files = exported[platform] as PlatformFiles;
    const launchAsset = await uploadAsset(files.bundle, "application/javascript");
    const assets: AssetReference[] = [];
    for (const asset of files.assets) {
      const reference = await uploadAsset(asset.path, contentTypeForExtension(asset.ext));
      assets.push(asset.ext ? { ...reference, fileExtension: `.${asset.ext}` } : reference);
    }
    platformAssets.set(platform, { launchAsset, assets });
  }

  const update: UpdateRecord = {
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    platforms,
    ...(options.message === undefined ? {} : { message: options.message }),
    ...(options.gitCommit === undefined ? {} : { gitCommit: options.gitCommit }),
  };
  for (const [platform, { launchAsset, assets }] of platformAssets) {
    const manifest: StoredManifest = {
      id: update.id,
      createdAt: update.createdAt,
      runtimeVersion: releaseLine.runtimeVersion,
      launchAsset,
      assets,
      metadata: {},
      extra: options.expoClient ? { expoClient: options.expoClient } : {},
    };
    await store.putManifest(app, update.id, platform, manifest);
  }
  await store.putUpdate(releaseLine, update);

  let releaseState: ReleaseState;
  if (!options.paused) {
    releaseState = { status: "live", head: update.id };
  } else if (previousReleaseState?.status === "paused") {
    // Still the same pause: only the Head changes, not when or why it started.
    releaseState = { ...previousReleaseState, head: update.id };
  } else {
    releaseState = { status: "paused", head: update.id, pausedAt: new Date().toISOString() };
  }
  await swapReleaseState(store, releaseLine, releaseState, current?.version);
  return {
    releaseLine,
    update,
    releaseState,
    previousReleaseState,
    pauseLifted: previousReleaseState?.status === "paused" && releaseState.status === "live",
  };
}

export interface PauseOptions {
  store: Store;
  releaseLine: ReleaseLine;
  /** Why the line is stopped, for teammates reading its history. */
  reason?: string;
}

export interface ReleaseLineOptions {
  store: Store;
  releaseLine: ReleaseLine;
}

/** The result of pause or resume. `changed` is false when the line was already there. */
export interface PauseResult extends ReleaseStateChange {
  changed: boolean;
}

/**
 * Pauses a Live Release line: devices are offered nothing new and keep whatever they run. The
 * Head stays, so `resume` can offer it again. A no-op on a Paused line.
 */
export async function pause(options: PauseOptions): Promise<PauseResult> {
  const { store, releaseLine } = options;
  const current = await store.getReleaseState(releaseLine);
  const previousReleaseState = current?.state;
  if (previousReleaseState === undefined) {
    throw new ReleaseStateError(`Can't pause ${lineName(releaseLine)}: nothing has been published`);
  }
  if (previousReleaseState.status === "rolledBackToEmbedded") {
    throw new ReleaseStateError(
      `Can't pause ${lineName(releaseLine)}: it's Rolled back to embedded, so there's no Head to hold`,
    );
  }
  if (previousReleaseState.status === "paused") {
    return {
      releaseLine,
      releaseState: previousReleaseState,
      previousReleaseState,
      changed: false,
    };
  }
  const releaseState: ReleaseState = {
    status: "paused",
    head: previousReleaseState.head,
    pausedAt: new Date().toISOString(),
    ...(options.reason === undefined ? {} : { reason: options.reason }),
  };
  await swapReleaseState(store, releaseLine, releaseState, current?.version);
  return { releaseLine, releaseState, previousReleaseState, changed: true };
}

/** Resumes a Paused Release line, offering its Head again. A no-op on a Live line. */
export async function resume(options: ReleaseLineOptions): Promise<PauseResult> {
  const { store, releaseLine } = options;
  const current = await store.getReleaseState(releaseLine);
  const previousReleaseState = current?.state;
  if (previousReleaseState === undefined) {
    throw new ReleaseStateError(
      `Can't resume ${lineName(releaseLine)}: nothing has been published`,
    );
  }
  if (previousReleaseState.status === "rolledBackToEmbedded") {
    throw new ReleaseStateError(
      `Can't resume ${lineName(releaseLine)}: it's Rolled back to embedded. Publish or roll back to an Update instead`,
    );
  }
  if (previousReleaseState.status === "live") {
    return {
      releaseLine,
      releaseState: previousReleaseState,
      previousReleaseState,
      changed: false,
    };
  }
  const releaseState: ReleaseState = { status: "live", head: previousReleaseState.head };
  await swapReleaseState(store, releaseLine, releaseState, current?.version);
  return { releaseLine, releaseState, previousReleaseState, changed: true };
}

export interface RollBackToUpdateOptions {
  store: Store;
  releaseLine: ReleaseLine;
  /** The earlier Update to Republish. It must be on this Release line. */
  updateId: string;
  /** Says why, for the Release line's history. */
  message?: string;
}

export interface RollBackToUpdateResult extends ReleaseStateChange {
  /** The Republish: a new Update, now the Live Head, recording its source. */
  update: UpdateRecord;
}

/**
 * Rolls a Release line back to an earlier Update by Republishing it (ADR 0004): a new Update
 * with a fresh id and a newer `createdAt`, the same Manifests, Assets and app config, and a
 * record of its source. Devices only launch a downloaded Update newer than the one they run, so
 * moving the Head back would do nothing on devices that already took the bad one.
 *
 * The new `createdAt` is later than every Update on the line when the rollback reads it, even if
 * this machine's clock is behind the one that published them. The Release state is read before
 * that and written last by compare-and-swap, so if the rollback succeeds, every Update that has
 * ever been the Head was on the line by then: the Republish is newer than anything a device can
 * be running. Only an orphan from a publish that lost a race with it can be newer, and devices
 * are never offered orphans. Nothing is uploaded. Works from any Release state and leaves the
 * line Live.
 */
export async function rollBackToUpdate(
  options: RollBackToUpdateOptions,
): Promise<RollBackToUpdateResult> {
  const { store, releaseLine, updateId } = options;
  const { app } = releaseLine;
  const current = await store.getReleaseState(releaseLine);
  const previousReleaseState = current?.state;
  const source = await store.getUpdate(releaseLine, updateId);
  if (source === undefined) {
    throw new UpdateNotFoundError(`${lineName(releaseLine)} has no Update ${updateId}`);
  }
  const manifests = new Map<Platform, StoredManifest>();
  for (const platform of source.platforms) {
    const manifest = await store.getManifest(app, source.id, platform);
    if (manifest === undefined) {
      throw new Error(`Update ${source.id} has no stored Manifest for ${platform}`);
    }
    manifests.set(platform, manifest);
  }

  const update: UpdateRecord = {
    id: crypto.randomUUID(),
    createdAt: await laterThanEveryUpdate(store, releaseLine),
    platforms: source.platforms,
    ...(options.message === undefined ? {} : { message: options.message }),
    ...(source.gitCommit === undefined ? {} : { gitCommit: source.gitCommit }),
    republishedFrom: source.id,
  };
  for (const [platform, manifest] of manifests) {
    await store.putManifest(app, update.id, platform, {
      ...manifest,
      id: update.id,
      createdAt: update.createdAt,
    });
  }
  await store.putUpdate(releaseLine, update);
  const releaseState: ReleaseState = { status: "live", head: update.id };
  await swapReleaseState(store, releaseLine, releaseState, current?.version);
  return { releaseLine, update, releaseState, previousReleaseState };
}

/** Now, or 1 ms after the newest Update on the line right now if the clock says otherwise. */
async function laterThanEveryUpdate(store: Store, line: ReleaseLine): Promise<string> {
  let newest = Number.NEGATIVE_INFINITY;
  for (const update of await store.listUpdates(line)) {
    newest = Math.max(newest, Date.parse(update.createdAt));
  }
  return new Date(Math.max(Date.now(), newest + 1)).toISOString();
}

/**
 * Rolls a Release line back to the Embedded update: devices are told to discard downloaded
 * Updates and run what shipped in the store binary. The commit time is now. Works from any
 * Release state, even with nothing published, and publishing afterwards makes the line Live.
 */
export async function rollBackToEmbedded(options: ReleaseLineOptions): Promise<ReleaseStateChange> {
  const { store, releaseLine } = options;
  const current = await store.getReleaseState(releaseLine);
  const previousReleaseState = current?.state;
  const replacedHead =
    previousReleaseState?.status === "rolledBackToEmbedded"
      ? previousReleaseState.replacedHead
      : previousReleaseState?.head;
  const releaseState: ReleaseState = {
    status: "rolledBackToEmbedded",
    commitTime: new Date().toISOString(),
    ...(replacedHead === undefined ? {} : { replacedHead }),
  };
  await swapReleaseState(store, releaseLine, releaseState, current?.version);
  return { releaseLine, releaseState, previousReleaseState };
}

export interface ReleaseLineHistory {
  releaseLine: ReleaseLine;
  /** The current Release state and Head, or `undefined` if nothing has been published. */
  releaseState: ReleaseState | undefined;
  /** Every Update on the line, Republishes included, newest first. */
  updates: UpdateRecord[];
}

/** A Release line's Updates and current state, for picking a rollback target. */
export async function history(options: ReleaseLineOptions): Promise<ReleaseLineHistory> {
  const { store, releaseLine } = options;
  const [current, updates] = await Promise.all([
    store.getReleaseState(releaseLine),
    store.listUpdates(releaseLine),
  ]);
  const releaseState = current?.state;
  updates.sort(
    (a, b) =>
      Date.parse(b.createdAt) - Date.parse(a.createdAt) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
  );
  return { releaseLine, releaseState, updates };
}

/**
 * Writes the Release state over the version the operation read, as its last write. Anything an
 * operation wrote before a conflict is an orphan that no Release state references.
 */
async function swapReleaseState(
  store: Store,
  line: ReleaseLine,
  state: ReleaseState,
  expectedVersion: string | undefined,
): Promise<void> {
  const result = await store.compareAndSwapReleaseState(line, state, expectedVersion);
  if (!result.swapped) {
    throw new ReleaseStateConflictError(
      `${capitalize(lineName(line))} changed while this operation ran, so this operation didn't touch its Release state. ` +
        "Anything it wrote before then is an orphan that devices are never offered, " +
        "but an orphaned Update record still shows in history. Check the history and try again.",
    );
  }
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function lineName(line: ReleaseLine): string {
  return `the ${line.app} Release line for Channel "${line.channel}" and Runtime version "${line.runtimeVersion}"`;
}

interface PlatformFiles {
  bundle: string;
  assets: Array<{ path: string; ext: string }>;
}

type ExportedPlatforms = Partial<Record<Platform, PlatformFiles>>;

async function readExportMetadata(expoExport: ExportReader): Promise<ExportedPlatforms> {
  let metadata: unknown;
  try {
    metadata = JSON.parse(new TextDecoder().decode(await expoExport.readFile("metadata.json")));
  } catch (error) {
    throw new Error(`Can't read metadata.json from the export: ${(error as Error).message}`);
  }
  const fileMetadata = isObject(metadata) ? metadata.fileMetadata : undefined;
  if (!isObject(fileMetadata)) throw new Error("metadata.json has no fileMetadata");

  const exported: ExportedPlatforms = {};
  for (const platform of PLATFORMS) {
    const files = fileMetadata[platform];
    if (files === undefined) continue;
    if (!isObject(files) || typeof files.bundle !== "string" || !Array.isArray(files.assets)) {
      throw new Error(`metadata.json: fileMetadata.${platform} needs a bundle and an assets list`);
    }
    const assets = files.assets.map((asset: unknown, index) => {
      if (!isObject(asset) || typeof asset.path !== "string") {
        throw new Error(`metadata.json: fileMetadata.${platform}.assets[${index}] has no path`);
      }
      return { path: asset.path, ext: typeof asset.ext === "string" ? asset.ext : "" };
    });
    exported[platform] = { bundle: files.bundle, assets };
  }
  return exported;
}

function selectPlatforms(exported: ExportedPlatforms, requested?: Platform[]): Platform[] {
  const available = PLATFORMS.filter((platform) => exported[platform] !== undefined);
  if (requested === undefined) {
    if (available.length === 0) throw new Error("The export has no iOS or Android bundle");
    return available;
  }
  if (requested.length === 0) throw new Error("No Platforms selected to publish");
  for (const platform of requested) {
    if (!available.includes(platform)) {
      throw new Error(`The export has no bundle for ${platform}`);
    }
  }
  return PLATFORMS.filter((platform) => requested.includes(platform));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
