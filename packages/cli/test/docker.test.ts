// The Docker image, run as an operator would: configured by environment variables, Updates in a
// mounted volume. Set YOTA_TEST_DOCKER_IMAGE to an image built from the repository's Dockerfile
// (`docker build -t yota:test .`) to run it; CI does.

import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { type ExportReader, publish, verifyUpdateCheck } from "@yotajs/core";
import { createFileStore } from "@yotajs/store-fs";
import { afterEach, describe, expect, test } from "vitest";

const exec = promisify(execFile);
const image = process.env.YOTA_TEST_DOCKER_IMAGE;
const docker = async (...args: string[]) => (await exec("docker", args)).stdout.trim();

let dir: string | undefined;
let container: string | undefined;

afterEach(async () => {
  if (container) await docker("rm", "-f", container).catch(() => {});
  if (dir) await rm(dir, { recursive: true, force: true });
  container = undefined;
  dir = undefined;
});

const md5 = (text: string) => createHash("md5").update(text).digest("hex");
const expoExport: ExportReader = {
  async readFile(path) {
    const image = "not really a png";
    const files: Record<string, string> = {
      "bundle.js": "console.log('hello from Docker');",
      [`assets/${md5(image)}`]: image,
      "metadata.json": JSON.stringify({
        fileMetadata: {
          ios: { bundle: "bundle.js", assets: [{ path: `assets/${md5(image)}`, ext: "png" }] },
        },
      }),
    };
    const file = files[path];
    if (file === undefined) throw new Error(`missing ${path}`);
    return new TextEncoder().encode(file);
  },
};

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const value = await read();
    if (done(value) || Date.now() > deadline) return value;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

describe.skipIf(!image)("the Docker image", () => {
  test("serves signed Updates from the /data volume as a non-root user, reports healthy, and stops cleanly", {
    timeout: 120_000,
  }, async () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    dir = await mkdtemp(join(tmpdir(), "yota-docker-"));
    const releaseLine = { app: "my-app", channel: "production", runtimeVersion: "1.0.0" };
    const { update } = await publish({
      store: createFileStore({ root: dir }),
      releaseLine,
      expoExport,
    });
    // The container's user isn't this one, so let it read the published files.
    await exec("chmod", ["-R", "a+rX", dir]);

    container = await docker(
      "run",
      "--detach",
      "--publish",
      "127.0.0.1::3000",
      "--volume",
      `${dir}:/data`,
      "--env",
      "YOTA_APPS=my-app",
      "--env",
      `YOTA_APP_MY_APP_PRIVATE_KEY=${privateKey}`,
      "--health-interval",
      "1s",
      image as string,
    );
    const health = await until(
      () => docker("inspect", "--format", "{{.State.Health.Status}}", container as string),
      (status) => status === "healthy",
    );
    const port = (await docker("port", container, "3000/tcp")).split(":").pop();
    const result = await verifyUpdateCheck({
      url: `http://127.0.0.1:${port}/my-app/manifest`,
      platform: "ios",
      runtimeVersion: "1.0.0",
      codeSigning: { certificate: publicKey, keyId: "my-app" },
    });
    const uid = await docker("exec", container, "id", "-u");
    await docker("stop", container);
    const exitCode = await docker("inspect", "--format", "{{.State.ExitCode}}", container);

    expect(health).toBe("healthy");
    expect(result.type === "manifest" && result.manifest.id).toBe(update.id);
    expect(result.type === "manifest" && result.downloads).toHaveLength(2);
    expect(uid).not.toBe("0");
    expect(exitCode).toBe("0");
  });
});
