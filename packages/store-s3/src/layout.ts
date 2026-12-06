// The object layout of a yota bucket, shared by the S3-compatible Store and the R2 binding Store.
// Because both use it, a bucket written over R2's S3 API (by `yota publish`, say) can be served
// from an R2 binding in a Worker, and the other way round. Changing it breaks existing buckets.
//
// Object keys, under an optional prefix, with every name escaped by `segment`:
//
//   apps/<app>/assets/<address>                         Asset bytes, with their content type
//   apps/<app>/manifests/<update id>/<platform>.json    stored Manifests
//   apps/<app>/lines/<channel>/<runtime version>/updates/<update id>.json
//   apps/<app>/lines/<channel>/<runtime version>/state.json
//
// A Release state object holds `{ writeId, state }`. The write id is new on every write, so
// writing the same state twice still gives a new ETag, and an ETag can serve as a version that's
// never reused.

import type { Platform, ReleaseLine, ReleaseState } from "@yotajs/core";
import { uriEncode } from "./sigv4.ts";

export interface ObjectLayout {
  /** The prefix every key starts with: `""`, or the configured prefix with one trailing `/`. */
  prefix: string;
  stateKey(line: ReleaseLine): string;
  updateKey(line: ReleaseLine, updateId: string): string;
  /** The prefix of every Update record key of the Release line. */
  updatesPrefix(line: ReleaseLine): string;
  manifestKey(app: string, updateId: string, platform: Platform): string;
  assetKey(app: string, address: string): string;
}

/** The layout under a key prefix, such as `yota/`. Leading and trailing slashes don't matter. */
export function objectLayout(prefix = ""): ObjectLayout {
  const trimmed = prefix.replace(/^\/+|\/+$/g, "");
  const root = trimmed ? `${trimmed}/` : "";
  const app = (name: string) => `${root}apps/${segment(name)}`;
  const line = (l: ReleaseLine) =>
    `${app(l.app)}/lines/${segment(l.channel)}/${segment(l.runtimeVersion)}`;
  return {
    prefix: root,
    stateKey: (l) => `${line(l)}/state.json`,
    updateKey: (l, id) => `${line(l)}/updates/${segment(id)}.json`,
    updatesPrefix: (l) => `${line(l)}/updates/`,
    manifestKey: (a, id, platform) =>
      `${app(a)}/manifests/${segment(id)}/${segment(platform)}.json`,
    assetKey: (a, address) => `${app(a)}/assets/${address}`,
  };
}

/** What a Release state object holds. */
export interface StateDocument {
  writeId: string;
  state: ReleaseState;
}

export function stateDocument(state: ReleaseState): StateDocument {
  return { writeId: crypto.randomUUID(), state };
}

/** An Asset address: the lowercase hex SHA-256 of its bytes. Anything else is never stored. */
export const ASSET_ADDRESS = /^[0-9a-f]{64}$/;

/** A key as a URL path, each segment encoded once: for object URLs and public Asset URLs. */
export function keyPath(key: string): string {
  return key.split("/").map(uriEncode).join("/");
}

/** A public Asset URL: the base URL that serves the bucket's root, plus the object's key. */
export function publicUrl(baseUrl: string, key: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/${keyPath(key)}`;
}

/**
 * A name as one key segment: `%`-escaped like a URI component, dots included, so names with
 * `/`, `.` or `..` can neither collide nor look like path segments to a URL parser.
 */
function segment(name: string): string {
  return uriEncode(name).replaceAll(".", "%2E");
}
