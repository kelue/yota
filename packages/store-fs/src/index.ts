// The local-disk Store, for a single VM or container. Node only.
//
// Layout under the root, with every name escaped by `segment`:
//
//   apps/<app>/assets/<address>/bytes and content-type     one directory per Asset
//   apps/<app>/manifests/<update id>/<platform>.json       stored Manifests
//   apps/<app>/lines/<channel>/<runtime version>/updates/<update id>.json
//   apps/<app>/lines/<channel>/<runtime version>/state/<n>.json   Release states, version n
//   .tmp/                                                  files being written
//
// Readers never see a partly written file. JSON documents are written to .tmp and renamed into
// place. An Asset directory is built in .tmp and renamed into place whole. A Release state is
// written to .tmp and hard-linked to the next version's name, which fails if another writer got
// there first. Linking and renaming are atomic on one filesystem, so this holds across
// processes on the same machine.

import { randomUUID } from "node:crypto";
import {
  link,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import type {
  Platform,
  ReleaseLine,
  ReleaseState,
  Store,
  StoredAsset,
  StoredManifest,
  UpdateRecord,
} from "@yotajs/core";

export interface FileStoreOptions {
  /** The directory to keep everything in. It's created on the first write. */
  root: string;
}

const ASSET_ADDRESS = /^[0-9a-f]{64}$/;
const VERSION = /^[1-9][0-9]*$/;

export function createFileStore(options: FileStoreOptions): Store {
  const { root } = options;
  const appDir = (app: string) => join(root, "apps", segment(app));
  const lineDir = (line: ReleaseLine) =>
    join(appDir(line.app), "lines", segment(line.channel), segment(line.runtimeVersion));
  const stateFile = (line: ReleaseLine, version: number) =>
    join(lineDir(line), "state", `${version}.json`);
  const updateFile = (line: ReleaseLine, id: string) =>
    join(lineDir(line), "updates", `${segment(id)}.json`);
  const manifestFile = (app: string, id: string, platform: Platform) =>
    join(appDir(app), "manifests", segment(id), `${segment(platform)}.json`);
  const assetDir = (app: string, address: string) => join(appDir(app), "assets", address);

  /** A fresh path in .tmp, on the same filesystem as everything else. */
  const tempPath = async () => {
    const dir = join(root, ".tmp");
    await mkdir(dir, { recursive: true });
    return join(dir, randomUUID());
  };

  /** Writes a JSON document so readers see the old one or the new one, never a mix. */
  const writeJson = async (path: string, value: unknown) => {
    const temp = await tempPath();
    await writeFile(temp, JSON.stringify(value));
    await mkdir(join(path, ".."), { recursive: true });
    await rename(temp, path);
  };

  return {
    assetDeliveryModes: ["proxied"],

    async getReleaseState(line) {
      const versions = (await readdirOrEmpty(join(lineDir(line), "state")))
        .map((name) => name.replace(/\.json$/, ""))
        .filter((name) => VERSION.test(name))
        .map(Number);
      if (versions.length === 0) return undefined;
      const latest = Math.max(...versions);
      const state = await readJson<ReleaseState>(stateFile(line, latest));
      return state && { state, version: String(latest) };
    },

    async compareAndSwapReleaseState(line, state, expectedVersion) {
      // Versions are 1, 2, 3... and each is created only if the one before it exists, so they
      // stay contiguous: if version n exists and n + 1 doesn't, n is the latest.
      let next = 1;
      if (expectedVersion !== undefined) {
        if (!VERSION.test(expectedVersion)) return { swapped: false };
        const expected = Number(expectedVersion);
        if (!(await exists(stateFile(line, expected)))) return { swapped: false };
        next = expected + 1;
      }
      const temp = await tempPath();
      await writeFile(temp, JSON.stringify(state));
      const target = stateFile(line, next);
      await mkdir(join(target, ".."), { recursive: true });
      try {
        // Unlike rename, link fails if the target exists: only one writer can create version n.
        await link(temp, target);
      } catch (error) {
        if (codeOf(error) === "EEXIST") return { swapped: false };
        throw error;
      } finally {
        await unlink(temp);
      }
      return { swapped: true, version: String(next) };
    },

    getUpdate: (line, id) => readJson<UpdateRecord>(updateFile(line, id)),
    putUpdate: (line, update) => writeJson(updateFile(line, update.id), update),
    async listUpdates(line) {
      const dir = join(lineDir(line), "updates");
      const updates: UpdateRecord[] = [];
      for (const name of await readdirOrEmpty(dir)) {
        const update = await readJson<UpdateRecord>(join(dir, name));
        if (update) updates.push(update);
      }
      return updates;
    },

    getManifest: (app, id, platform) => readJson<StoredManifest>(manifestFile(app, id, platform)),
    putManifest: (app, id, platform, manifest) =>
      writeJson(manifestFile(app, id, platform), manifest),

    async hasAsset(app, address) {
      return ASSET_ADDRESS.test(address) && exists(join(assetDir(app, address), "bytes"));
    },

    async putAsset(app, address, asset) {
      if (!ASSET_ADDRESS.test(address)) throw new Error(`Not an Asset address: ${address}`);
      const target = assetDir(app, address);
      if (await exists(join(target, "bytes"))) return;
      const temp = await tempPath();
      await mkdir(temp);
      await writeFile(join(temp, "content-type"), asset.contentType);
      await writeFile(join(temp, "bytes"), asset.bytes);
      await mkdir(join(target, ".."), { recursive: true });
      try {
        await rename(temp, target);
      } catch (error) {
        // Renaming onto an Asset directory that exists fails: another writer put it first, and
        // the Asset stays as that writer left it.
        await rm(temp, { recursive: true, force: true });
        if (!["ENOTEMPTY", "EEXIST", "EPERM"].includes(codeOf(error) ?? "")) throw error;
      }
    },

    async getAsset(app, address): Promise<StoredAsset | undefined> {
      if (!ASSET_ADDRESS.test(address)) return undefined;
      const dir = assetDir(app, address);
      try {
        const [contentType, bytes] = await Promise.all([
          readFile(join(dir, "content-type"), "utf8"),
          readFile(join(dir, "bytes")),
        ]);
        return { contentType, body: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length) };
      } catch (error) {
        if (codeOf(error) === "ENOENT") return undefined;
        throw error;
      }
    },
  };
}

/**
 * A name as one safe path segment: lowercase letters, digits, `-` and `_` stay, and every other
 * character becomes `~` plus its UTF-8 bytes in uppercase hex. Distinct names never collide, even
 * on a case-insensitive filesystem, and no name can be `.`, `..` or contain a separator.
 */
function segment(name: string): string {
  let out = "";
  for (const char of name) {
    if (/^[a-z0-9_-]$/.test(char)) {
      out += char;
    } else {
      for (const byte of new TextEncoder().encode(char)) {
        out += `~${byte.toString(16).toUpperCase().padStart(2, "0")}`;
      }
    }
  }
  return out === "" ? "~" : out;
}

async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (error) {
    if (codeOf(error) === "ENOENT") return undefined;
    throw error;
  }
}

async function readdirOrEmpty(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (error) {
    if (codeOf(error) === "ENOENT") return [];
    throw error;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (codeOf(error) === "ENOENT") return false;
    throw error;
  }
}

function codeOf(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined;
}
