import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publish, verifyUpdateCheck } from "@yotajs/core";
import { createFileStore } from "@yotajs/store-fs";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

const bin = new URL("../src/bin.ts", import.meta.url).pathname;
let dir: string;
let child: ChildProcessWithoutNullStreams | undefined;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "yota-cli-"));
});

afterEach(async () => {
  child?.kill("SIGKILL");
  child = undefined;
  await rm(dir, { recursive: true, force: true });
});

/** Runs `yota` with only the given environment, collecting its output. */
function yota(args: string[], env: Record<string, string>) {
  const process_ = spawn(process.execPath, [bin, ...args], {
    env: { PATH: process.env.PATH ?? "", ...env },
  });
  child = process_;
  const output = { stdout: "", stderr: "" };
  process_.stdout.on("data", (chunk: Buffer) => {
    output.stdout += chunk.toString();
  });
  process_.stderr.on("data", (chunk: Buffer) => {
    output.stderr += chunk.toString();
  });
  const exited = new Promise<number | null>((resolve) => process_.on("exit", resolve));
  return { process: process_, output, exited };
}

/** Waits until the process logs a JSON line for `event`, and returns it. */
async function logged(output: { stdout: string }, event: string): Promise<Record<string, unknown>> {
  for (let i = 0; i < 200; i++) {
    for (const line of output.stdout.split("\n")) {
      if (line.includes(`"event":"${event}"`)) return JSON.parse(line);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`never logged ${event}; stdout was:\n${output.stdout}`);
}

describe("yota serve", () => {
  test("serves the configured Store until SIGTERM, then shuts down cleanly", {
    timeout: 20_000,
  }, async () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const keyFile = join(dir, "key.pem");
    await writeFile(keyFile, privateKey);
    const root = join(dir, "store");
    const bundle = "console.log('served by yota serve');";
    const published = await publish({
      store: createFileStore({ root }),
      releaseLine: { app: "my-app", channel: "production", runtimeVersion: "1.0.0" },
      expoExport: {
        async readFile(path) {
          const files: Record<string, string> = {
            "metadata.json": JSON.stringify({
              fileMetadata: { android: { bundle: "b.js", assets: [] } },
            }),
            "b.js": bundle,
          };
          return new TextEncoder().encode(files[path]);
        },
      },
    });

    const {
      process: server,
      output,
      exited,
    } = yota(["serve", "--port", "0"], {
      YOTA_APPS: "my-app",
      YOTA_APP_MY_APP_PRIVATE_KEY_FILE: keyFile,
      YOTA_STORE: "fs",
      YOTA_STORE_ROOT: root,
      YOTA_HOST: "127.0.0.1",
    });
    const { url } = (await logged(output, "listening")) as { url: string };

    const result = await verifyUpdateCheck({
      url: `${url}/my-app/manifest`,
      platform: "android",
      runtimeVersion: "1.0.0",
      codeSigning: { certificate: publicKey, keyId: "my-app" },
    });
    const health = await fetch(`${url}/healthz`);
    const check = await logged(output, "updateCheck");
    server.kill("SIGTERM");

    expect(result.type === "manifest" && result.manifest.id).toBe(published.update.id);
    expect(createHash("sha256").update(bundle).digest("base64url")).toBe(
      result.type === "manifest" ? result.manifest.launchAsset.hash : "",
    );
    expect(health.status).toBe(200);
    expect(check).toMatchObject({
      app: "my-app",
      platform: "android",
      outcome: "manifest",
      signed: true,
    });
    expect(await exited).toBe(0);
    expect(output.stdout).toContain('"event":"stopped"');
    expect(output.stdout + output.stderr).not.toContain(privateKey.split("\n")[1]);
  });

  test("exits 1 listing every configuration problem, without echoing keys", async () => {
    const { output, exited } = yota(["serve"], {
      YOTA_APP_OTHER_PRIVATE_KEY:
        "-----BEGIN PRIVATE KEY-----\nSECRETKEYBODY\n-----END PRIVATE KEY-----",
    });

    expect(await exited).toBe(1);
    expect(output.stderr).toContain("YOTA_APPS");
    expect(output.stderr).toContain("YOTA_STORE");
    expect(output.stderr).toContain("YOTA_APP_OTHER_PRIVATE_KEY");
    expect(output.stderr).not.toContain("SECRETKEYBODY");
  });

  test("exits 2 with usage for an unknown command or flag", async () => {
    for (const args of [["deploy"], ["serve", "--prot", "80"], []]) {
      const { output, exited } = yota(args, {});
      expect(await exited, args.join(" ")).toBe(2);
      expect(output.stderr, args.join(" ")).toContain("Usage: yota");
    }
  });

  test("prints usage for --help", async () => {
    const { output, exited } = yota(["--help"], {});

    expect(await exited).toBe(0);
    expect(output.stdout).toContain("Usage: yota");
    expect(output.stdout).toContain("serve");
  });
});
