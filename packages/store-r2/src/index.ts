// The R2 binding Store: a Store on a Cloudflare R2 bucket bound to a Worker. It needs no S3
// credentials, and R2 doesn't charge for egress.
//
// It shares its object layout with the S3-compatible Store (`@yotajs/store-s3/layout`), so a
// bucket that `yota publish` writes over R2's S3 API is served from the binding as it is.
// Release states are written with conditional puts: only over no object for a line's first
// state, then only over the ETag that was read. Each state object carries a unique write id, so
// its ETag is a version that's never reused.

import type {
  AssetDeliveryMode,
  Store,
  StoredAsset,
  StoredManifest,
  UpdateRecord,
} from "@yotajs/core";
import {
  ASSET_ADDRESS,
  objectLayout,
  publicUrl,
  type StateDocument,
  stateDocument,
} from "@yotajs/store-s3/layout";

/**
 * The parts of the Workers runtime's `R2Bucket` this Store uses. A Worker's R2 binding
 * (`env.MY_BUCKET`) fits it.
 */
export interface R2BucketLike {
  head(key: string): Promise<R2ObjectLike | null>;
  get(key: string): Promise<R2ObjectBodyLike | null>;
  put(
    key: string,
    value: string | Uint8Array<ArrayBuffer>,
    options: {
      onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string };
      httpMetadata?: { contentType?: string };
    },
  ): Promise<R2ObjectLike | null>;
  list(options: { prefix: string; cursor?: string }): Promise<{
    objects: Array<{ key: string }>;
    truncated: boolean;
    cursor?: string;
  }>;
}

export interface R2ObjectLike {
  key: string;
  etag: string;
  httpMetadata?: { contentType?: string };
}

export interface R2ObjectBodyLike extends R2ObjectLike {
  body: ReadableStream;
  text(): Promise<string>;
}

export interface R2StoreOptions {
  /** The R2 binding, such as `env.UPDATES`. */
  bucket: R2BucketLike;
  /** A key prefix, so several deployments can share a bucket. */
  prefix?: string;
}

/** Proxied delivery, or public through the bucket's public URL. Signing URLs needs S3 credentials. */
const MODES: readonly AssetDeliveryMode[] = ["proxied", "public"];
const LIST_READ_CONCURRENCY = 16;

export function createR2Store(options: R2StoreOptions): Store {
  const { bucket } = options;
  const { stateKey, updateKey, updatesPrefix, manifestKey, assetKey } = objectLayout(
    options.prefix,
  );

  const getJson = async <T>(key: string): Promise<{ value: T; etag: string } | undefined> => {
    const object = await bucket.get(key);
    if (!object) return undefined;
    return { value: JSON.parse(await object.text()) as T, etag: object.etag };
  };

  const putJson = (key: string, value: unknown, onlyIf?: Record<string, string>) =>
    bucket.put(key, JSON.stringify(value), {
      httpMetadata: { contentType: "application/json" },
      ...(onlyIf ? { onlyIf } : {}),
    });

  return {
    assetDeliveryModes: MODES,

    async getReleaseState(line) {
      const stored = await getJson<StateDocument>(stateKey(line));
      return stored && { state: stored.value.state, version: stored.etag };
    },

    async compareAndSwapReleaseState(line, state, expectedVersion) {
      const written = await putJson(
        stateKey(line),
        stateDocument(state),
        expectedVersion === undefined
          ? { etagDoesNotMatch: "*" }
          : { etagMatches: expectedVersion },
      );
      return written ? { swapped: true, version: written.etag } : { swapped: false };
    },

    async getUpdate(line, id) {
      return (await getJson<UpdateRecord>(updateKey(line, id)))?.value;
    },
    async putUpdate(line, update) {
      await putJson(updateKey(line, update.id), update);
    },
    async listUpdates(line) {
      const keys: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await bucket.list({
          prefix: updatesPrefix(line),
          ...(cursor ? { cursor } : {}),
        });
        for (const object of page.objects) keys.push(object.key);
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
      const updates: UpdateRecord[] = [];
      for (let i = 0; i < keys.length; i += LIST_READ_CONCURRENCY) {
        const batch = keys.slice(i, i + LIST_READ_CONCURRENCY);
        for (const stored of await Promise.all(batch.map((key) => getJson<UpdateRecord>(key)))) {
          if (stored) updates.push(stored.value);
        }
      }
      return updates;
    },

    async getManifest(app, id, platform) {
      return (await getJson<StoredManifest>(manifestKey(app, id, platform)))?.value;
    },
    async putManifest(app, id, platform, manifest) {
      await putJson(manifestKey(app, id, platform), manifest);
    },

    async hasAsset(app, address) {
      if (!ASSET_ADDRESS.test(address)) return false;
      return (await bucket.head(assetKey(app, address))) !== null;
    },

    async putAsset(app, address, asset) {
      if (!ASSET_ADDRESS.test(address)) throw new Error(`Not an Asset address: ${address}`);
      // Only over no object: the first writer wins, so an existing Asset stays as it was.
      await bucket.put(assetKey(app, address), asset.bytes, {
        onlyIf: { etagDoesNotMatch: "*" },
        httpMetadata: { contentType: asset.contentType },
      });
    },

    async getAsset(app, address): Promise<StoredAsset | undefined> {
      if (!ASSET_ADDRESS.test(address)) return undefined;
      const object = await bucket.get(assetKey(app, address));
      if (!object) return undefined;
      return {
        contentType: object.httpMetadata?.contentType ?? "application/octet-stream",
        body: object.body as ReadableStream<Uint8Array<ArrayBuffer>>,
      };
    },

    async assetUrl(app, address, delivery) {
      if (delivery.mode !== "public") {
        throw new Error("The R2 binding Store can't sign URLs; use the S3-compatible Store");
      }
      return publicUrl(delivery.baseUrl, assetKey(app, address));
    },
  };
}
