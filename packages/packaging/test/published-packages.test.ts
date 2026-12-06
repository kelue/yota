// The published packages, as npm users get them: built, packed with `pnpm pack` (which applies
// each package's publishConfig), installed from the tarballs into an empty project, and used
// from plain JavaScript and from TypeScript, with none of the repository's sources in reach.

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

const exec = promisify(execFile);
const root = new URL("../../../", import.meta.url).pathname;
const PUBLISHED = [
  "core",
  "store-fs",
  "store-s3",
  "store-r2",
  "host-node",
  "host-lambda",
  "host-worker",
  "cli",
];

let dir: string;
let consumer: string;
const tarballs = new Map<string, string>();

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "yota-packages-"));
  await exec(join(root, "node_modules/.bin/tsc"), ["-b", "tsconfig.build.json"], { cwd: root });
  for (const name of PUBLISHED) {
    const before = new Set(await readdir(dir));
    await exec("pnpm", ["pack", "--pack-destination", dir], { cwd: join(root, "packages", name) });
    const [tarball] = (await readdir(dir)).filter((file) => !before.has(file));
    if (!tarball) throw new Error(`pnpm pack made no tarball for ${name}`);
    tarballs.set(name, join(dir, tarball));
  }

  consumer = join(dir, "consumer");
  await mkdir(consumer);
  const dependencies = Object.fromEntries(
    PUBLISHED.map((name) => [`@yotajs/${name}`, `file:${tarballs.get(name)}`]),
  );
  await writeFile(
    join(consumer, "package.json"),
    JSON.stringify({ name: "consumer", private: true, type: "module", dependencies }),
  );
  // Offline: everything the packages need must come from the tarballs themselves.
  await exec("npm", ["install", "--offline", "--no-audit", "--no-fund", "--ignore-scripts"], {
    cwd: consumer,
  });
}, 180_000);

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("the published packages", () => {
  test.each(PUBLISHED)("@yotajs/%s ships built JavaScript and declarations only", async (name) => {
    const { stdout } = await exec("tar", ["-tzf", tarballs.get(name) as string]);
    const files = stdout.trim().split("\n");

    expect(files).toContain("package/package.json");
    expect(files.filter((file) => file.endsWith(".js")).length).toBeGreaterThan(0);
    expect(files.filter((file) => file.endsWith(".d.ts")).length).toBeGreaterThan(0);
    expect(files.filter((file) => /\.ts$/.test(file) && !file.endsWith(".d.ts"))).toEqual([]);
    expect(files.filter((file) => /\/(test|scripts)\//.test(file))).toEqual([]);
  });

  test("work from plain JavaScript: publish, then answer a signed Update check", async () => {
    await writeFile(
      join(consumer, "check.mjs"),
      `
import { generateKeyPairSync } from "node:crypto";
import { createMemoryStore, createServer, publish, verifyUpdateCheck } from "@yotajs/core";
import { storeConformanceTests } from "@yotajs/core/conformance";
import { createFileStore } from "@yotajs/store-fs";
import { createS3Store } from "@yotajs/store-s3";
import { objectLayout } from "@yotajs/store-s3/layout";
import { createR2Store } from "@yotajs/store-r2";
import { createHandler } from "@yotajs/host-node";
import { createLambdaHandler } from "@yotajs/host-lambda";
import worker, { createWorker } from "@yotajs/host-worker";

for (const loaded of [storeConformanceTests, createFileStore, createS3Store, objectLayout,
  createR2Store, createHandler, createLambdaHandler, createWorker, worker.fetch]) {
  if (typeof loaded !== "function") throw new Error("an export didn't load");
}

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const store = createMemoryStore();
const files = {
  "metadata.json": JSON.stringify({ fileMetadata: { ios: { bundle: "b.js", assets: [] } } }),
  "b.js": "console.log('installed from npm');",
};
const { update } = await publish({
  store,
  releaseLine: { app: "my-app", channel: "production", runtimeVersion: "1" },
  expoExport: { readFile: async (path) => new TextEncoder().encode(files[path]) },
});
const handler = createServer({ store, apps: { "my-app": { privateKey } }, logger: () => {} });
const result = await verifyUpdateCheck({
  url: "https://ota.example.com/my-app/manifest",
  platform: "ios",
  runtimeVersion: "1",
  codeSigning: { certificate: publicKey, keyId: "my-app" },
  fetch: handler,
});
if (result.type !== "manifest" || result.manifest.id !== update.id) throw new Error("wrong Update");
console.log("ok");
`,
    );

    const { stdout } = await exec(process.execPath, ["check.mjs"], { cwd: consumer });

    expect(stdout.trim()).toBe("ok");
  });

  test("typecheck for TypeScript users, declarations included", async () => {
    await writeFile(
      join(consumer, "check.ts"),
      `
import { createMemoryStore, createServer, type Store, type YotaConfig } from "@yotajs/core";
import { storeConformanceTests } from "@yotajs/core/conformance";
import { createS3Store, type S3StoreOptions } from "@yotajs/store-s3";
import { createR2Store, type R2BucketLike } from "@yotajs/store-r2";
import { createHandler } from "@yotajs/host-node";
import { createLambdaHandler, type LambdaHttpEvent } from "@yotajs/host-lambda";
import { createWorker } from "@yotajs/host-worker";

export const store: Store = createMemoryStore();
export const handler = createServer({ store, apps: { "my-app": {} } });
export const cases = storeConformanceTests({ createStore: () => store });
export const s3 = (options: S3StoreOptions): Store => createS3Store(options);
export const r2 = (bucket: R2BucketLike): Store => createR2Store({ bucket });
export const node = (config: YotaConfig) => createHandler(config);
export const lambda = (event: LambdaHttpEvent) => createLambdaHandler()(event);
export const worker = createWorker();
`,
    );
    await writeFile(
      join(consumer, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2023",
          module: "nodenext",
          moduleResolution: "nodenext",
          lib: ["ES2023", "DOM", "DOM.Iterable"],
          strict: true,
          noEmit: true,
          skipLibCheck: false,
          typeRoots: [join(root, "node_modules/@types")],
          types: ["node"],
        },
        files: ["check.ts"],
      }),
    );

    const result = await exec(join(root, "node_modules/.bin/tsc"), ["-p", "."], {
      cwd: consumer,
    }).catch((error: { stdout: string }) => ({ stdout: error.stdout, failed: true }));

    expect(result.stdout).toBe("");
  });

  test("install the yota command", async () => {
    const { stdout } = await exec(join(consumer, "node_modules/.bin/yota"), ["--help"], {
      cwd: consumer,
    });

    expect(stdout).toMatch(/^Usage: yota <command>/);
  });
});
