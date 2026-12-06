import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, test } from "vitest";

const exec = promisify(execFile);
const script = new URL("../scripts/build.ts", import.meta.url).pathname;
const fixture = new URL("fixtures/function-url-event.json", import.meta.url);
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "yota-lambda-build-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("builds a zip holding one self-contained, readable index.mjs that answers Lambda events", async () => {
  await exec(process.execPath, [script, "--out-dir", dir]);
  const zip = join(dir, "yota-lambda.zip");

  const { stdout: entries } = await exec("unzip", ["-Z", zip]);
  const extracted = join(dir, "extracted");
  await mkdir(extracted);
  await exec("unzip", ["-q", zip, "-d", extracted]);
  // Run it far from any node_modules, the way Lambda does, with only the variables Lambda sets.
  const event = JSON.parse(await readFile(fixture, "utf8"));
  event.rawPath = "/healthz";
  const invoke = `const { handler } = await import(${JSON.stringify(join(extracted, "index.mjs"))});
    process.stdout.write(JSON.stringify(await handler(${JSON.stringify(event)})));`;
  const { stdout } = await exec(process.execPath, ["--input-type=module", "-e", invoke], {
    cwd: extracted,
    env: {
      PATH: process.env.PATH ?? "",
      AWS_REGION: "us-east-1",
      AWS_ACCESS_KEY_ID: "ASIAEXAMPLE",
      AWS_SECRET_ACCESS_KEY: "secret",
      YOTA_APPS: "my-app",
      YOTA_STORE: "s3",
      YOTA_STORE_BUCKET: "updates",
    },
  });

  // One file, world-readable, as Lambda needs to load it.
  const files = entries.split("\n").filter((line) => /^[-d]/.test(line));
  expect(files).toHaveLength(1);
  expect(files[0]).toMatch(/^-rw-r--r--.* index\.mjs$/);
  expect(JSON.parse(stdout)).toMatchObject({ statusCode: 200, body: "ok" });
});

test("builds the same zip twice, byte for byte", async () => {
  await exec(process.execPath, [script, "--out-dir", join(dir, "a")]);
  await exec(process.execPath, [script, "--out-dir", join(dir, "b")]);

  const [a, b] = await Promise.all([
    readFile(join(dir, "a", "yota-lambda.zip")),
    readFile(join(dir, "b", "yota-lambda.zip")),
  ]);

  expect(a.equals(b)).toBe(true);
});
