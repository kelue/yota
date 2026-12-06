// Smoke tests in workerd, the Workers runtime: the Worker is built from the Wrangler template with
// `wrangler deploy --dry-run`, exactly what a deploy would upload, and run through Miniflare
// with the template's own vars and R2 binding.

import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { promisify } from "node:util";
import { type ExportReader, publish, verifyUpdateCheck } from "@yotajs/core";
import { createR2Store, type R2BucketLike } from "@yotajs/store-r2";
import { createS3Store } from "@yotajs/store-s3";
import { Miniflare } from "miniflare";
import { afterAll, describe, expect, test } from "vitest";

const exec = promisify(execFile);
const packageDir = new URL("..", import.meta.url).pathname;
const releaseLine = { app: "my-app", channel: "production", runtimeVersion: "1.0.0" };

interface WranglerConfig {
  compatibility_date: string;
  vars: Record<string, string>;
  r2_buckets: Array<{ binding: string }>;
}
// The template's comments are whole lines, so dropping them leaves plain JSON.
const template = JSON.parse(
  (await readFile(join(packageDir, "wrangler.jsonc"), "utf8")).replace(/^\s*\/\/.*$/gm, ""),
) as WranglerConfig;

const outdir = await mkdtemp(join(tmpdir(), "yota-worker-"));
await exec(
  join(packageDir, "node_modules/.bin/wrangler"),
  ["deploy", "--dry-run", "--outdir", outdir],
  {
    cwd: packageDir,
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
  },
);
const script = await readFile(join(outdir, "index.js"), "utf8");

const workers: Miniflare[] = [];
afterAll(async () => {
  await Promise.all(workers.map((worker) => worker.dispose()));
  await rm(outdir, { recursive: true, force: true });
});

/** The built Worker with the template's vars and bindings, plus `vars`, and what it logs. */
function startWorker(vars: Record<string, string> = {}) {
  let output = "";
  const worker = new Miniflare({
    modules: true,
    script,
    compatibilityDate: template.compatibility_date,
    bindings: { ...template.vars, ...vars },
    r2Buckets: template.r2_buckets.map((bucket) => bucket.binding),
    handleRuntimeStdio(stdout: Readable, stderr: Readable) {
      stdout.on("data", (chunk: Buffer) => {
        output += chunk.toString();
      });
      stderr.on("data", (chunk: Buffer) => {
        output += chunk.toString();
      });
    },
  });
  workers.push(worker);
  return { worker, logs: () => output };
}

/** A `fetch` that sends requests for yota.example to the Worker, and the rest to the network. */
function viaWorker(worker: Miniflare): (request: Request) => Promise<Response> {
  return async (request) => {
    if (new URL(request.url).host !== "yota.example") return fetch(request);
    const response = await worker.dispatchFetch(request.url, {
      method: request.method,
      headers: [...request.headers],
    });
    return new Response(await response.arrayBuffer(), {
      status: response.status,
      headers: [...response.headers],
    });
  };
}

const md5 = (bytes: Uint8Array | string) => createHash("md5").update(bytes).digest("hex");
const image = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00]);
const expoExport: ExportReader = {
  async readFile(path) {
    const files: Record<string, Uint8Array<ArrayBuffer> | string> = {
      "bundle.js": "console.log('hello from a Worker');",
      [`assets/${md5(image)}`]: image,
      "metadata.json": JSON.stringify({
        fileMetadata: {
          ios: { bundle: "bundle.js", assets: [{ path: `assets/${md5(image)}`, ext: "png" }] },
        },
      }),
    };
    const file = files[path];
    if (file === undefined) throw new Error(`missing ${path}`);
    return typeof file === "string" ? new TextEncoder().encode(file) : file;
  },
};

function keyPair() {
  return generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
}

describe("the Worker built from the Wrangler template", () => {
  test("answers a signed Update check and serves its Assets from the R2 binding", async () => {
    const { privateKey, publicKey } = keyPair();
    // The key arrives the way `wrangler secret put` delivers it: as a variable.
    const { worker } = startWorker({ YOTA_APP_MY_APP_PRIVATE_KEY: privateKey });
    // Miniflare's Node-side proxy of the binding types its streams as Node's, not the Workers
    // runtime's; it behaves as the binding does.
    const bucket = (await worker.getR2Bucket("UPDATES")) as unknown as R2BucketLike;
    const { update } = await publish({ store: createR2Store({ bucket }), releaseLine, expoExport });

    const result = await verifyUpdateCheck({
      url: "https://yota.example/my-app/manifest",
      platform: "ios",
      runtimeVersion: "1.0.0",
      codeSigning: { certificate: publicKey, keyId: "my-app" },
      fetch: viaWorker(worker),
    });

    expect(result.type).toBe("manifest");
    if (result.type !== "manifest") return;
    expect(result.manifest.id).toBe(update.id);
    expect(result.manifest.launchAsset.url).toMatch(/^https:\/\/yota\.example\/my-app\/assets\//);
    // The launch Asset and the binary image, proxied through the Worker and hash-checked.
    expect(result.downloads).toHaveLength(2);
  });

  test("answers 500 when it can't start, and logs why", async () => {
    const { worker, logs } = startWorker({ YOTA_STORE_BINDING: "MISSING" });

    const response = await worker.dispatchFetch("https://yota.example/healthz");

    expect(response.status).toBe(500);
    expect(await response.text()).toBe("Internal server error");
    await expect.poll(logs).toMatch(/startupError.*R2 binding MISSING/);
  });

  const s3 = {
    endpoint: process.env.YOTA_TEST_S3_ENDPOINT,
    bucket: process.env.YOTA_TEST_S3_BUCKET,
    accessKeyId: process.env.YOTA_TEST_S3_ACCESS_KEY_ID,
    secretAccessKey: process.env.YOTA_TEST_S3_SECRET_ACCESS_KEY,
  };
  test.skipIf(!(s3.endpoint && s3.bucket && s3.accessKeyId && s3.secretAccessKey))(
    "can use an S3-compatible Store instead, with credentials from Worker secrets",
    async () => {
      const settings = {
        endpoint: s3.endpoint as string,
        bucket: s3.bucket as string,
        prefix: `host-worker/${crypto.randomUUID()}`,
        credentials: {
          accessKeyId: s3.accessKeyId as string,
          secretAccessKey: s3.secretAccessKey as string,
        },
      };
      const { update } = await publish({ store: createS3Store(settings), releaseLine, expoExport });
      const { worker } = startWorker({
        YOTA_STORE: "s3",
        YOTA_STORE_BUCKET: settings.bucket,
        YOTA_STORE_ENDPOINT: settings.endpoint,
        YOTA_STORE_PREFIX: settings.prefix,
        YOTA_ASSET_DELIVERY: "signed",
        AWS_ACCESS_KEY_ID: settings.credentials.accessKeyId,
        AWS_SECRET_ACCESS_KEY: settings.credentials.secretAccessKey,
      });

      const result = await verifyUpdateCheck({
        url: "https://yota.example/my-app/manifest",
        platform: "ios",
        runtimeVersion: "1.0.0",
        fetch: viaWorker(worker),
      });

      expect(result.type === "manifest" && result.manifest.id).toBe(update.id);
      expect(result.type === "manifest" && result.manifest.launchAsset.url).toMatch(
        /X-Amz-Signature=/,
      );
      expect(result.type === "manifest" && result.downloads).toHaveLength(2);
    },
  );
});
