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
  const previousReleaseState = await store.getReleaseState(releaseLine);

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
  await store.putReleaseState(releaseLine, releaseState);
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
  const previousReleaseState = await store.getReleaseState(releaseLine);
  if (previousReleaseState === undefined) {
    throw new ReleaseStateError(`Can't pause ${lineName(releaseLine)}: nothing has been published`);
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
  await store.putReleaseState(releaseLine, releaseState);
  return { releaseLine, releaseState, previousReleaseState, changed: true };
}

/** Resumes a Paused Release line, offering its Head again. A no-op on a Live line. */
export async function resume(options: ReleaseLineOptions): Promise<PauseResult> {
  const { store, releaseLine } = options;
  const previousReleaseState = await store.getReleaseState(releaseLine);
  if (previousReleaseState === undefined) {
    throw new ReleaseStateError(
      `Can't resume ${lineName(releaseLine)}: nothing has been published`,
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
  await store.putReleaseState(releaseLine, releaseState);
  return { releaseLine, releaseState, previousReleaseState, changed: true };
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
