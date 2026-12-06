import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ExportReader,
  type Handler,
  publish,
  rollBackToEmbedded,
  validateConfig,
} from "@yotajs/core";
import { createHandler, type NodeHost, startNodeHost } from "@yotajs/host-node";
import { createFileStore } from "@yotajs/store-fs";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

const bin = new URL("../src/bin.ts", import.meta.url).pathname;
// The core's test-only keys: a PKCS#1 key and its X.509 certificate, as Expo's tool makes them.
const keys = new URL("../../core/test/fixtures/test-only-keys/", import.meta.url);
const certificate = new URL("pkcs1/certificate.pem", keys).pathname;
const otherCertificate = new URL("pkcs8/certificate.pem", keys).pathname;

const releaseLine = { app: "my-app", channel: "production", runtimeVersion: "1.0.0" };
let dir: string;
let host: NodeHost | undefined;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "yota-verify-"));
});

afterEach(async () => {
  await host?.close();
  host = undefined;
  await rm(dir, { recursive: true, force: true });
});

const image = "image bytes for yota verify";
const md5 = (text: string) => createHash("md5").update(text).digest("hex");
const files: Record<string, string> = {
  "metadata.json": JSON.stringify({
    fileMetadata: {
      ios: { bundle: "b.js", assets: [{ path: `assets/${md5(image)}`, ext: "png" }] },
    },
  }),
  "b.js": "console.log('verify me');",
  [`assets/${md5(image)}`]: image,
};
const expoExport: ExportReader = {
  async readFile(path) {
    return new TextEncoder().encode(files[path]);
  },
};

/** A Node Host for `my-app`, signing with the test-only PKCS#1 key. */
async function serve(wrap: (handler: Handler) => Handler = (handler) => handler) {
  const root = join(dir, "store");
  const pem = await readFile(new URL("pkcs1/private-key.pem", keys), "utf8");
  const config = validateConfig({
    apps: { "my-app": { privateKey: { pem } } },
    store: { kind: "fs", root },
  });
  const handler = await createHandler(config, { logger: () => {} });
  host = await startNodeHost({ handler: wrap(handler), port: 0, hostname: "127.0.0.1" });
  return { store: createFileStore({ root }), url: host.url };
}

/** A port on 127.0.0.1 with nothing listening on it, so connecting is refused. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Runs `yota` and resolves with its exit code and output. */
function yota(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, ...args], {
      env: { PATH: process.env.PATH ?? "" },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
}

/** `yota verify` as a device on iOS would check, with the test-only certificate. */
const deviceArgs = (url: string, extra: string[] = [], cert = certificate) => [
  "verify",
  "--url",
  url,
  "--app",
  "my-app",
  "--platform",
  "ios",
  "--runtime-version",
  "1.0.0",
  "--certificate",
  cert,
  ...extra,
];

describe("yota verify", () => {
  test("verifies a signed Manifest and every Asset, and says what it checked", async () => {
    const { store, url } = await serve();
    const published = await publish({ store, releaseLine, expoExport });

    const { code, stdout } = await yota(deviceArgs(url));

    expect(code).toBe(0);
    expect(stdout).toContain(published.update.id);
    expect(stdout).toMatch(/signed with Key ID "my-app"/);
    expect(stdout).toMatch(/2 Assets.*verified/);
  });

  test("reports JSON with --json", async () => {
    const { store, url } = await serve();
    const published = await publish({ store, releaseLine, expoExport });

    const { code, stdout } = await yota(deviceArgs(url, ["--json"]));

    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({
      ok: true,
      outcome: "manifest",
      updateId: published.update.id,
      createdAt: published.update.createdAt,
      signed: true,
      keyId: "my-app",
      assets: { count: 2, bytes: (files["b.js"]?.length ?? 0) + image.length },
    });
  });

  test("reports no update available", async () => {
    const { url } = await serve();

    const { code, stdout } = await yota(deviceArgs(url, ["--json"]));

    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({
      ok: true,
      outcome: "noUpdateAvailable",
      signed: true,
    });
  });

  test("reports a rollback to embedded with its commit time", async () => {
    const { store, url } = await serve();
    await publish({ store, releaseLine, expoExport });
    const rollback = await rollBackToEmbedded({ store, releaseLine });

    const { code, stdout } = await yota(deviceArgs(url, ["--json"]));

    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({
      ok: true,
      outcome: "rollBackToEmbedded",
      commitTime:
        rollback.releaseState.status === "rolledBackToEmbedded"
          ? rollback.releaseState.commitTime
          : "",
    });
  });

  test.each([
    ["another App's certificate", [], otherCertificate, /signature/],
    ["another Key ID", ["--key-id", "main"], certificate, /Key ID my-app, expected main/],
  ])("exits 1 when the signature doesn't check out: %s", async (_, extra, cert, message) => {
    const { store, url } = await serve();
    await publish({ store, releaseLine, expoExport });
    const args = deviceArgs(url, extra, cert);

    const human = await yota(args);
    const json = await yota([...args, "--json"]);

    expect(human.code).toBe(1);
    expect(human.stderr).toMatch(message);
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({
      ok: false,
      error: expect.stringMatching(message),
    });
  });

  test("exits 1 when an Asset's bytes don't match its hash", async () => {
    const { store, url } = await serve((handler) => async (request) => {
      const response = await handler(request);
      if (!new URL(request.url).pathname.includes("/assets/")) return response;
      return new Response("corrupted by a bad proxy", response);
    });
    await publish({ store, releaseLine, expoExport });

    const { code, stderr } = await yota(deviceArgs(url));

    expect(code).toBe(1);
    expect(stderr).toMatch(/hash/);
  });

  test("exits 1 when the server can't be reached", async () => {
    const { code, stderr } = await yota(deviceArgs("http://127.0.0.1:9"));

    expect(code).toBe(1);
    expect(stderr).toMatch(/couldn't reach http:\/\/127\.0\.0\.1:9\/my-app\/manifest/);
  });

  test("exits 1 naming the Asset, not the manifest URL, when an Asset can't be downloaded", async () => {
    // Presigned Asset URLs on an address the machine can't reach, signature in the query.
    const bucket = `http://127.0.0.1:${await closedPort()}/bucket`;
    const { store, url } = await serve((handler) => async (request) => {
      const response = await handler(request);
      if (!new URL(request.url).pathname.endsWith("/manifest")) return response;
      const body = (await response.text()).replace(
        /"url":"[^"]*\/assets\/([0-9a-f]+)"/g,
        `"url":"${bucket}/$1?X-Amz-Signature=0123456789abcdef"`,
      );
      return new Response(body, response);
    });
    await publish({ store, releaseLine, expoExport });
    // Unsigned, since rewriting the Manifest breaks its signature.
    const args = deviceArgs(url).filter((arg) => arg !== "--certificate" && arg !== certificate);

    const { code, stderr } = await yota(args);

    expect(code).toBe(1);
    expect(stderr).toContain(`Asset ${md5(files["b.js"] ?? "")}`);
    expect(stderr).toMatch(new RegExp(`${bucket}/[0-9a-f]{64}: fetch failed`));
    expect(stderr).not.toContain("couldn't reach");
    expect(stderr).not.toContain("X-Amz");
  });

  test("exits 2 with usage when a required option is missing", async () => {
    const { code, stderr } = await yota([
      "verify",
      "--url",
      "http://127.0.0.1:9",
      "--app",
      "my-app",
    ]);

    expect(code).toBe(2);
    expect(stderr).toMatch(/--platform/);
    expect(stderr).toContain("Usage: yota");
  });
});
