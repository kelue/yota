/**
 * The Store contract: everything the core reads and writes, and nothing about how it's laid out.
 *
 * Release states, Update records and stored Manifests are small JSON documents. A Store keeps
 * them exactly as JSON would round-trip them. Assets are immutable blobs, stored per App under
 * their address with a content type.
 *
 * A missing object is reported as `undefined` (or `false`), never as an error. Errors are for
 * when the Store can't answer at all.
 *
 * Release states are only ever written by compare-and-swap, so two Publishers working on the
 * same Release line can't silently overwrite each other (ADR 0003).
 */
export interface Store {
  /**
   * The Asset delivery modes this Store supports. Every Store supports proxied delivery, where
   * the Host streams Assets from `getAsset`. A Store that adds public or signed delivery
   * implements `assetUrl` for them.
   */
  readonly assetDeliveryModes: readonly AssetDeliveryMode[];
  /** The URL devices fetch an Asset from, for the public and signed modes the Store declares. */
  assetUrl?(app: string, address: string, delivery: AssetUrlDelivery): Promise<string>;

  /**
   * The Release line's state with its version, or `undefined` when nothing has been published
   * to it.
   */
  getReleaseState(line: ReleaseLine): Promise<VersionedReleaseState | undefined>;
  /**
   * Writes the Release state only if the stored version is still `expectedVersion`, or, when
   * that's `undefined`, only if the line has no Release state yet. Atomic: of two writes made
   * over the same version, at most one swaps. A lost race is `{ swapped: false }`, not an error.
   */
  compareAndSwapReleaseState(
    line: ReleaseLine,
    state: ReleaseState,
    expectedVersion: string | undefined,
  ): Promise<SwapResult>;

  /** The Update record, or `undefined` when the Release line has no Update with that id. */
  getUpdate(line: ReleaseLine, updateId: string): Promise<UpdateRecord | undefined>;
  putUpdate(line: ReleaseLine, update: UpdateRecord): Promise<void>;
  /** Every Update record of the Release line, in no particular order. */
  listUpdates(line: ReleaseLine): Promise<UpdateRecord[]>;

  getManifest(
    app: string,
    updateId: string,
    platform: Platform,
  ): Promise<StoredManifest | undefined>;
  putManifest(
    app: string,
    updateId: string,
    platform: Platform,
    manifest: StoredManifest,
  ): Promise<void>;

  hasAsset(app: string, address: string): Promise<boolean>;
  /** Idempotent: putting an address that exists leaves the stored Asset as it was. */
  putAsset(app: string, address: string, asset: AssetBlob): Promise<void>;
  getAsset(app: string, address: string): Promise<StoredAsset | undefined>;
}

/** How devices fetch Asset bytes: through the Host, from a public base URL, or a signed URL. */
export type AssetDeliveryMode = "proxied" | "public" | "signed";

export type AssetUrlDelivery =
  /** A public base URL, such as a CDN or public bucket, in front of the Store. */
  | { mode: "public"; baseUrl: string }
  /** A time-limited signed URL into a private Store. */
  | { mode: "signed"; expiresInSeconds: number };

/** How devices fetch Asset bytes, with the settings each mode needs. */
export type AssetDelivery = { mode: "proxied" } | AssetUrlDelivery;

export type Platform = "ios" | "android";

export const PLATFORMS: readonly Platform[] = ["ios", "android"];

/** All Updates for one App, Channel and Runtime version. */
export interface ReleaseLine {
  app: string;
  channel: string;
  runtimeVersion: string;
}

export interface VersionedReleaseState {
  state: ReleaseState;
  /**
   * An opaque token, new on every write and never reused. A hash of the content alone, such as
   * a plain S3 ETag, isn't enough: writing the same state twice would repeat it. Store a unique
   * write id with the state, so its ETag changes too.
   */
  version: string;
}

export type SwapResult = { swapped: true; version: string } | { swapped: false };

/** The status of a Release line, and its Head. */
export type ReleaseState =
  | {
      /** Devices are offered the Head. */
      status: "live";
      head: string;
    }
  | {
      /** Devices are offered nothing new and keep whatever they run. */
      status: "paused";
      head: string;
      /** ISO 8601. */
      pausedAt: string;
      reason?: string;
    }
  | {
      /** Devices are told to discard downloaded Updates and run their Embedded update. */
      status: "rolledBackToEmbedded";
      /** When the rollback happened, ISO 8601. Sent to devices as the Directive's commit time. */
      commitTime: string;
      /** The Head the rollback replaced, if the line had one. */
      replacedHead?: string;
    };

export interface UpdateRecord {
  id: string;
  /** ISO 8601. */
  createdAt: string;
  /** The Platforms this Update has a stored Manifest for. */
  platforms: Platform[];
  message?: string;
  gitCommit?: string;
  /** For a Republish, the id of the Update it copies. */
  republishedFrom?: string;
}

/**
 * The Manifest of one Update for one Platform, as the Publisher wrote it. Assets are referenced
 * by address; the handler fills in each URL from the Asset delivery mode at request time.
 */
export interface StoredManifest {
  id: string;
  createdAt: string;
  runtimeVersion: string;
  launchAsset: AssetReference;
  assets: AssetReference[];
  metadata: Record<string, string>;
  extra: Record<string, unknown>;
}

export interface AssetReference {
  /** The Asset's address in the Store: the lowercase hex SHA-256 of its bytes. */
  address: string;
  /** MD5 hex of the bytes, matching how `expo export` names Asset files. */
  key: string;
  contentType: string;
  /** With a leading dot. Absent on the launch Asset. */
  fileExtension?: string;
}

export interface AssetBlob {
  contentType: string;
  bytes: Uint8Array<ArrayBuffer>;
}

export interface StoredAsset {
  contentType: string;
  body: Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array<ArrayBuffer>>;
}
