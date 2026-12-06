import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createMemoryStore, createServer, type ExportReader, type Store } from "../src/index.ts";

export const ORIGIN = "https://updates.example";
export const APP = "my-app";

/** The manifest URL of an App on the test deployment. */
export function manifestUrl(app: string = APP, basePath = ""): string {
  return `${ORIGIN}${basePath}/${app}/manifest`;
}

/** Reads the synthetic `expo export` fixture from disk, the way the CLI would. */
export function fixtureExport(): ExportReader {
  return {
    readFile: (path) => fixtureFile(path),
  };
}

/** An `expo export` output held in memory, for tests that need files the fixture doesn't have. */
export function inMemoryExport(
  files: Record<string, Uint8Array<ArrayBuffer> | string>,
): ExportReader {
  return {
    async readFile(path) {
      const file = files[path];
      if (file === undefined) throw new Error(`No such file in export: ${path}`);
      return typeof file === "string" ? new TextEncoder().encode(file) : file;
    },
  };
}

const fixtureRoot = new URL("./fixtures/expo-export/", import.meta.url);

export async function fixtureFile(path: string): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await readFile(fileURLToPath(new URL(path, fixtureRoot))));
}

interface FixtureMetadata {
  fileMetadata: Record<
    "ios" | "android",
    { bundle: string; assets: Array<{ path: string; ext: string }> }
  >;
}

export async function fixtureMetadata(): Promise<FixtureMetadata> {
  return JSON.parse(new TextDecoder().decode(await fixtureFile("metadata.json")));
}

// Independent of the core: expected values come from node:crypto.
export const sha256Base64Url = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("base64url");
export const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export const md5Hex = (bytes: Uint8Array) => createHash("md5").update(bytes).digest("hex");

/** A device-like Update check for the default test App. */
export function updateCheck(headers: Record<string, string>, init: RequestInit = {}): Request {
  return new Request(manifestUrl(), {
    ...init,
    headers: {
      accept: "multipart/mixed,application/expo+json,application/json",
      "expo-protocol-version": "1",
      ...headers,
    },
  });
}

/** A deployment of one App over a fresh in-memory Store. */
export function deployment(store: Store = createMemoryStore()) {
  const handler = createServer({ store, apps: { [APP]: {} } });
  return { store, handler };
}

export interface StoreCall {
  method: keyof Store;
  args: unknown[];
}

/**
 * Wraps a real Store and records every call made through the Store contract, so tests can see
 * what the Publisher and the handler ask of the Store. It changes nothing about the Store.
 */
export function recordingStore(inner: Store): { store: Store; calls: StoreCall[] } {
  const calls: StoreCall[] = [];
  const store = new Proxy(inner, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        calls.push({ method: property as keyof Store, args });
        return value.apply(target, args);
      };
    },
  });
  return { store, calls };
}

/** A test-only key or certificate from `fixtures/test-only-keys`, as PEM text. */
export async function testKey(
  format: "pkcs1" | "pkcs8",
  file: "private-key" | "public-key" | "certificate",
): Promise<string> {
  const url = new URL(`./fixtures/test-only-keys/${format}/${file}.pem`, import.meta.url);
  return readFile(fileURLToPath(url), "utf8");
}

/** The Store calls that write, in order: every `put*` and the Release state compare-and-swap. */
export function storeWrites(calls: StoreCall[]): StoreCall[] {
  return calls.filter(
    (call) => call.method.startsWith("put") || call.method === "compareAndSwapReleaseState",
  );
}
