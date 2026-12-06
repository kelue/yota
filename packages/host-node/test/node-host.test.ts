import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  configFromEnv,
  type ExportReader,
  type Handler,
  publish,
  validateConfig,
  verifyUpdateCheck,
} from "@yotajs/core";
import { createFileStore } from "@yotajs/store-fs";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createHandler, type NodeHost, openStore, startNodeHost } from "../src/index.ts";

let dir: string;
let host: NodeHost | undefined;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "yota-host-node-"));
});

afterEach(async () => {
  await host?.close();
  host = undefined;
  await rm(dir, { recursive: true, force: true });
});

/** A throwaway key pair in the formats `expo-updates codesigning:generate` writes. */
function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  return { privateKey, publicKey };
}

/** A tiny `expo export` output held in memory. */
function smallExport(): ExportReader {
  const md5 = (text: string) => createHash("md5").update(text).digest("hex");
  const image = "not really a png";
  const files: Record<string, string> = {
    "bundle.js": "console.log('hello from the Node Host');",
    [`assets/${md5(image)}`]: image,
    "metadata.json": JSON.stringify({
      fileMetadata: {
        ios: { bundle: "bundle.js", assets: [{ path: `assets/${md5(image)}`, ext: "png" }] },
      },
    }),
  };
  return {
    async readFile(path) {
      const file = files[path];
      if (file === undefined) throw new Error(`missing ${path}`);
      return new TextEncoder().encode(file);
    },
  };
}

const releaseLine = { app: "my-app", channel: "production", runtimeVersion: "1.0.0" };

describe("the Node Host", () => {
  test("serves a signed Update check, its Assets and the health endpoint over HTTP", async () => {
    const { privateKey, publicKey } = keyPair();
    const keyFile = join(dir, "private-key.pem");
    await writeFile(keyFile, privateKey);
    const root = join(dir, "store");
    const config = validateConfig({
      apps: { "my-app": { privateKey: { file: keyFile } } },
      store: { kind: "fs", root },
    });
    const published = await publish({
      store: createFileStore({ root }),
      releaseLine,
      expoExport: smallExport(),
    });

    host = await startNodeHost({
      handler: await createHandler(config),
      port: 0,
      hostname: "127.0.0.1",
    });
    const result = await verifyUpdateCheck({
      url: `${host.url}/my-app/manifest`,
      platform: "ios",
      runtimeVersion: "1.0.0",
      codeSigning: { certificate: publicKey, keyId: "my-app" },
    });
    const health = await fetch(`${host.url}/healthz`);

    expect(result.type === "manifest" && result.manifest.id).toBe(published.update.id);
    expect(health.status).toBe(200);
    expect(await health.text()).toBe("ok");
  });

  test("takes keys from environment variables", async () => {
    const { privateKey, publicKey } = keyPair();
    const root = join(dir, "store");
    const config = configFromEnv({
      YOTA_APPS: "my-app",
      YOTA_APP_MY_APP_KEY_ID: "main",
      YOTA_APP_MY_APP_PRIVATE_KEY: privateKey.replaceAll("\n", "\\n"),
      YOTA_STORE: "fs",
      YOTA_STORE_ROOT: root,
    });
    await publish({ store: createFileStore({ root }), releaseLine, expoExport: smallExport() });

    host = await startNodeHost({
      handler: await createHandler(config),
      port: 0,
      hostname: "127.0.0.1",
    });
    const result = await verifyUpdateCheck({
      url: `${host.url}/my-app/manifest`,
      platform: "ios",
      runtimeVersion: "1.0.0",
      codeSigning: { certificate: publicKey, keyId: "main" },
    });

    expect(result.type).toBe("manifest");
  });

  const s3 = {
    endpoint: process.env.YOTA_TEST_S3_ENDPOINT,
    bucket: process.env.YOTA_TEST_S3_BUCKET,
    accessKeyId: process.env.YOTA_TEST_S3_ACCESS_KEY_ID,
    secretAccessKey: process.env.YOTA_TEST_S3_SECRET_ACCESS_KEY,
  };
  test.skipIf(!(s3.endpoint && s3.bucket && s3.accessKeyId && s3.secretAccessKey))(
    "serves from an S3-compatible Store with credentials from the AWS variables",
    async () => {
      const env = {
        AWS_ACCESS_KEY_ID: s3.accessKeyId,
        AWS_SECRET_ACCESS_KEY: s3.secretAccessKey,
        AWS_ENDPOINT_URL_S3: s3.endpoint,
      };
      const config = configFromEnv({
        YOTA_APPS: "my-app",
        YOTA_STORE: "s3",
        YOTA_STORE_BUCKET: s3.bucket,
        YOTA_STORE_PREFIX: `host-node/${crypto.randomUUID()}`,
        YOTA_ASSET_DELIVERY: "signed",
      });
      const published = await publish({
        store: openStore(config.store, env),
        releaseLine,
        expoExport: smallExport(),
      });

      host = await startNodeHost({
        handler: await createHandler(config, { env }),
        port: 0,
        hostname: "127.0.0.1",
      });
      const result = await verifyUpdateCheck({
        url: `${host.url}/my-app/manifest`,
        platform: "ios",
        runtimeVersion: "1.0.0",
      });

      expect(result.type).toBe("manifest");
      if (result.type !== "manifest") return;
      expect(result.manifest.id).toBe(published.update.id);
      expect(result.manifest.launchAsset.url.startsWith(`${s3.endpoint}/`)).toBe(true);
      expect(result.manifest.launchAsset.url).toMatch(/X-Amz-Signature=/);
      expect(result.downloads).toHaveLength(2);
    },
  );

  test("says which variables an S3-compatible Store needs when credentials are missing", () => {
    expect(() => openStore({ kind: "s3", bucket: "updates" }, {})).toThrow(
      /AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY/,
    );
  });

  test("explains that an R2 binding Store needs a Worker, and what to use instead", () => {
    expect(() => openStore({ kind: "r2", binding: "UPDATES" }, {})).toThrow(
      /R2 binding.*Worker.*YOTA_STORE=s3.*r2\.cloudflarestorage\.com/,
    );
  });

  test("names the App and the file when a key file can't be read", async () => {
    const config = validateConfig({
      apps: { "my-app": { privateKey: { file: join(dir, "missing.pem") } } },
      store: { kind: "fs", root: join(dir, "store") },
    });

    await expect(createHandler(config)).rejects.toThrow(/my-app.*missing\.pem/);
  });

  test("builds Asset URLs from the public URL when one is set", async () => {
    const root = join(dir, "store");
    const config = validateConfig({ apps: { "my-app": {} }, store: { kind: "fs", root } });
    await publish({ store: createFileStore({ root }), releaseLine, expoExport: smallExport() });

    host = await startNodeHost({
      handler: await createHandler(config),
      port: 0,
      hostname: "127.0.0.1",
      publicUrl: "https://ota.example.com",
    });
    const response = await fetch(`${host.url}/my-app/manifest`, {
      headers: {
        accept: "application/json",
        "expo-platform": "ios",
        "expo-runtime-version": "1.0.0",
      },
    });
    const manifest = await response.json();

    expect(manifest.launchAsset.url).toMatch(/^https:\/\/ota\.example\.com\/my-app\/assets\//);
  });

  test("answers 500 when the handler throws, and keeps serving", async () => {
    let calls = 0;
    const handler: Handler = async () => {
      calls++;
      if (calls === 1) throw new Error("boom");
      return new Response("fine");
    };
    host = await startNodeHost({ handler, port: 0, hostname: "127.0.0.1", logger: () => {} });

    const first = await fetch(`${host.url}/x`);
    const second = await fetch(`${host.url}/x`);

    expect(first.status).toBe(500);
    expect(await first.text()).not.toContain("boom");
    expect(second.status).toBe(200);
  });

  test("finishes requests in flight when closing, then refuses new connections", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const handler: Handler = async () => {
      markStarted();
      await gate;
      return new Response("finished");
    };
    const running = await startNodeHost({ handler, port: 0, hostname: "127.0.0.1" });

    const inFlight = fetch(running.url);
    await started;
    const closing = running.close();
    release();
    const response = await inFlight;
    await closing;

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("finished");
    await expect(fetch(running.url)).rejects.toThrow();
  });
});
