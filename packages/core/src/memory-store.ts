import type {
  AssetBlob,
  Platform,
  ReleaseLine,
  ReleaseState,
  Store,
  StoredAsset,
  StoredManifest,
  UpdateRecord,
} from "./store.ts";

/**
 * A Store that keeps everything in memory, for tests and for trying yota out. It's a real Store,
 * not a mock: documents go through JSON on the way in and out, so callers can't share mutable
 * state with it, and Asset bytes are copied.
 */
export function createMemoryStore(): Store {
  const releaseStates = new Map<string, { json: string; version: string }>();
  let versions = 0;
  const updates = new Map<string, Map<string, string>>();
  const manifests = new Map<string, string>();
  const assets = new Map<string, AssetBlob>();

  const lineKey = (line: ReleaseLine) =>
    JSON.stringify([line.app, line.channel, line.runtimeVersion]);
  const manifestKey = (app: string, updateId: string, platform: Platform) =>
    JSON.stringify([app, updateId, platform]);
  const assetKey = (app: string, address: string) => JSON.stringify([app, address]);

  return {
    assetDeliveryModes: ["proxied"],

    async getReleaseState(line) {
      const stored = releaseStates.get(lineKey(line));
      return stored && { state: JSON.parse(stored.json) as ReleaseState, version: stored.version };
    },
    async compareAndSwapReleaseState(line, state, expectedVersion) {
      // No await between the check and the write, so this is atomic.
      const key = lineKey(line);
      if (releaseStates.get(key)?.version !== expectedVersion) return { swapped: false };
      const version = String(++versions);
      releaseStates.set(key, { json: JSON.stringify(state), version });
      return { swapped: true, version };
    },

    async getUpdate(line, updateId) {
      return parse<UpdateRecord>(updates.get(lineKey(line))?.get(updateId));
    },
    async putUpdate(line, update) {
      const key = lineKey(line);
      const records = updates.get(key) ?? new Map<string, string>();
      records.set(update.id, JSON.stringify(update));
      updates.set(key, records);
    },
    async listUpdates(line) {
      const records = updates.get(lineKey(line));
      return records ? [...records.values()].map((json) => JSON.parse(json) as UpdateRecord) : [];
    },

    async getManifest(app, updateId, platform) {
      return parse<StoredManifest>(manifests.get(manifestKey(app, updateId, platform)));
    },
    async putManifest(app, updateId, platform, manifest) {
      manifests.set(manifestKey(app, updateId, platform), JSON.stringify(manifest));
    },

    async hasAsset(app, address) {
      return assets.has(assetKey(app, address));
    },
    async putAsset(app, address, asset) {
      const key = assetKey(app, address);
      if (assets.has(key)) return;
      assets.set(key, { contentType: asset.contentType, bytes: asset.bytes.slice() });
    },
    async getAsset(app, address): Promise<StoredAsset | undefined> {
      const asset = assets.get(assetKey(app, address));
      return asset && { contentType: asset.contentType, body: asset.bytes.slice() };
    },
  };
}

function parse<T>(json: string | undefined): T | undefined {
  return json === undefined ? undefined : (JSON.parse(json) as T);
}
