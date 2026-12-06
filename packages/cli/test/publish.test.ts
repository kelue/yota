import { execFile, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { history } from "@yotajs/core";
import { createFileStore } from "@yotajs/store-fs";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

const run = promisify(execFile);
const bin = new URL("../src/bin.ts", import.meta.url).pathname;
const coreFixtures = new URL("../../core/test/fixtures/", import.meta.url);
const fixtureExport = new URL("expo-export/", coreFixtures).pathname;
const keys = new URL("test-only-keys/", coreFixtures);

let dir: string;
let root: string;
let appDir: string;
let fakeBin: string;
let calls: string;
let appConfigFile: string;

/**
 * A stand-in for `npx` that answers the three Expo commands `yota publish` runs, records each
 * call, and never touches the network. CI never runs a real `expo export`.
 */
const FAKE_NPX = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_CALLS, JSON.stringify({ args, cwd: process.cwd(), ci: process.env.CI }) + "\\n");
const flag = (name) => args[args.indexOf(name) + 1];
if (args[0] === "expo" && args[1] === "export") {
  if (process.env.FAKE_FAIL_EXPORT) {
    process.stderr.write("Error: Unable to resolve module ./App\\n");
    process.exit(1);
  }
  fs.cpSync(process.env.FAKE_EXPORT_SOURCE, flag("--output-dir"), { recursive: true });
} else if (args[0] === "expo" && args[1] === "config") {
  process.stdout.write(process.env.FAKE_APP_CONFIG ?? "{}");
} else if (args[0] === "expo-updates" && args[1] === "runtimeversion:resolve") {
  const platform = flag("--platform");
  const runtimeVersion = process.env["FAKE_RUNTIME_" + platform.toUpperCase()] ?? "1.0.0";
  process.stdout.write(JSON.stringify({ runtimeVersion, fingerprintSources: null }));
} else {
  process.stderr.write("unexpected npx " + args.join(" ") + "\\n");
  process.exit(9);
}
`;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "yota-publish-"));
  root = join(dir, "store");
  appDir = join(dir, "app");
  fakeBin = join(dir, "bin");
  calls = join(dir, "npx-calls.jsonl");
  appConfigFile = join(dir, "app-config.json");
  await writeFile(appConfigFile, JSON.stringify({ name: "Fixture" }));
  await mkdir(appDir);
  await mkdir(fakeBin);
  await writeFile(join(fakeBin, "npx"), FAKE_NPX);
  await chmod(join(fakeBin, "npx"), 0o755);
  await writeFile(calls, "");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

interface Result {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs `yota` in the app directory with the fake `npx` first on PATH. */
function yota(args: string[], env: Record<string, string> = {}): Promise<Result> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, ...args], {
      cwd: appDir,
      env: {
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        FAKE_CALLS: calls,
        FAKE_EXPORT_SOURCE: fixtureExport,
        ...env,
      },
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

const storeEnv = () => ({ YOTA_APPS: "my-app", YOTA_STORE: "fs", YOTA_STORE_ROOT: root });

async function npxCalls(): Promise<Array<{ args: string[]; cwd: string; ci: string }>> {
  const text = await readFile(calls, "utf8");
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

const line = (runtimeVersion: string, channel = "production") => ({
  app: "my-app",
  channel,
  runtimeVersion,
});

describe("yota publish", () => {
  test("runs expo export, captures the app config, resolves the Runtime version, and publishes", async () => {
    const expoClient = {
      name: "Fixture",
      slug: "fixture",
      runtimeVersion: { policy: "appVersion" },
    };

    const result = await yota(["publish", "--json"], {
      ...storeEnv(),
      FAKE_APP_CONFIG: JSON.stringify(expoClient),
    });

    expect(result.code, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout);
    const [published] = output.updates;
    expect(output.ok).toBe(true);
    expect(published).toMatchObject({
      platforms: ["ios", "android"],
      releaseLine: line("1.0.0"),
      releaseState: { status: "live", head: published.updateId },
      previousReleaseState: null,
      pauseLifted: false,
    });
    const invoked = await npxCalls();
    expect(invoked.map((call) => call.args.slice(0, 2).join(" "))).toEqual([
      "expo export",
      "expo config",
      "expo-updates runtimeversion:resolve",
      "expo-updates runtimeversion:resolve",
    ]);
    expect(invoked[0]?.args).toEqual(
      expect.arrayContaining(["--output-dir", expect.any(String), "--platform", "all"]),
    );
    expect(invoked[1]?.args).toEqual(["expo", "config", "--type", "public", "--json"]);
    expect(invoked.every((call) => call.ci === "1" && call.cwd.endsWith("app"))).toBe(true);
    const manifest = await createFileStore({ root }).getManifest(
      "my-app",
      published.updateId,
      "ios",
    );
    expect(manifest?.extra).toEqual({ expoClient });
  });

  test("creates one Update per Runtime version when the Platforms resolve differently", async () => {
    const result = await yota(["publish", "--json"], {
      ...storeEnv(),
      FAKE_RUNTIME_IOS: "1.0.0",
      FAKE_RUNTIME_ANDROID: "2.0.0",
    });

    expect(result.code, result.stderr).toBe(0);
    const { updates } = JSON.parse(result.stdout);
    expect(
      updates.map((u: { platforms: string[]; releaseLine: unknown }) => [
        u.platforms,
        u.releaseLine,
      ]),
    ).toEqual([
      [["ios"], line("1.0.0")],
      [["android"], line("2.0.0")],
    ]);
    const store = createFileStore({ root });
    expect((await history({ store, releaseLine: line("1.0.0") })).updates).toHaveLength(1);
    expect((await history({ store, releaseLine: line("2.0.0") })).updates).toHaveLength(1);
  });

  test("uses an existing export, a supplied app config and an explicit Runtime version without running Expo", async () => {
    const appConfig = join(dir, "app.json");
    await writeFile(appConfig, JSON.stringify({ name: "Supplied" }));

    const result = await yota(
      [
        "publish",
        "--export-dir",
        fixtureExport,
        "--app-config",
        appConfig,
        "--runtime-version",
        "3.1.4",
        "--platform",
        "android",
        "--json",
      ],
      storeEnv(),
    );

    expect(result.code, result.stderr).toBe(0);
    const [published] = JSON.parse(result.stdout).updates;
    expect(published).toMatchObject({ platforms: ["android"], releaseLine: line("3.1.4") });
    expect(await npxCalls()).toEqual([]);
    const manifest = await createFileStore({ root }).getManifest(
      "my-app",
      published.updateId,
      "android",
    );
    expect(manifest?.extra).toEqual({ expoClient: { name: "Supplied" } });
  });

  test("records the message and the git commit, detected or given", async () => {
    await run("git", ["init", "-q"], { cwd: appDir });
    await run(
      "git",
      [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "x",
      ],
      { cwd: appDir },
    );
    const { stdout: head } = await run("git", ["rev-parse", "HEAD"], { cwd: appDir });
    const args = [
      "publish",
      "--export-dir",
      fixtureExport,
      "--runtime-version",
      "1.0.0",
      "--app-config",
      appConfigFile,
    ];

    const detected = await yota([...args, "--message", "Fix the crash"], storeEnv());
    const given = await yota([...args, "--git-commit", "abc123"], storeEnv());

    expect(detected.code, detected.stderr).toBe(0);
    expect(given.code, given.stderr).toBe(0);
    const { updates } = await history({
      store: createFileStore({ root }),
      releaseLine: line("1.0.0"),
    });
    expect(updates.map((update) => [update.message, update.gitCommit])).toEqual([
      [undefined, "abc123"],
      ["Fix the crash", head.trim()],
    ]);
  });

  test("publishes Paused with --paused, and says so when a later publish lifts the pause", async () => {
    const args = [
      "publish",
      "--export-dir",
      fixtureExport,
      "--runtime-version",
      "1.0.0",
      "--app-config",
      appConfigFile,
    ];

    const paused = await yota([...args, "--paused"], storeEnv());
    const lifted = await yota(args, storeEnv());

    expect(paused.code, paused.stderr).toBe(0);
    expect(paused.stdout).toMatch(/Now: Paused/);
    expect(lifted.code, lifted.stderr).toBe(0);
    expect(lifted.stdout).toMatch(/Before: Paused/);
    expect(lifted.stdout).toMatch(/pause was lifted/i);
  });

  test("reads settings from a config file, then the environment, then flags", async () => {
    const config = join(dir, "yota.config.json");
    await writeFile(
      config,
      JSON.stringify({
        apps: { "my-app": {} },
        defaultChannel: "from-file",
        store: { kind: "fs", root: join(dir, "file-store") },
      }),
    );
    const args = [
      "publish",
      "--config",
      config,
      "--export-dir",
      fixtureExport,
      "--runtime-version",
      "1.0.0",
      "--app-config",
      appConfigFile,
      "--json",
    ];
    const channelOf = (result: Result) => JSON.parse(result.stdout).updates[0].releaseLine.channel;

    const fileOnly = await yota(args);
    const withEnv = await yota(args, { YOTA_DEFAULT_CHANNEL: "from-env", YOTA_STORE_ROOT: root });
    const withFlag = await yota([...args, "--channel", "from-flag"], {
      YOTA_DEFAULT_CHANNEL: "from-env",
      YOTA_STORE_ROOT: root,
    });

    expect(channelOf(fileOnly)).toBe("from-file");
    expect(channelOf(withEnv)).toBe("from-env");
    expect(channelOf(withFlag)).toBe("from-flag");
    const fileStore = createFileStore({ root: join(dir, "file-store") });
    expect(await fileStore.listUpdates(line("1.0.0", "from-file"))).toHaveLength(1);
    expect(await createFileStore({ root }).listUpdates(line("1.0.0", "from-env"))).toHaveLength(1);
  });

  test("exits 1 with Expo's error when expo export fails, and publishes nothing", async () => {
    const result = await yota(["publish"], { ...storeEnv(), FAKE_FAIL_EXPORT: "1" });

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/expo export/);
    expect(result.stderr).toMatch(/Unable to resolve module/);
    expect(await createFileStore({ root }).listUpdates(line("1.0.0"))).toEqual([]);
  });

  test("exits 1 for an App the configuration doesn't list", async () => {
    const result = await yota(
      ["publish", "--app", "other-app", "--export-dir", fixtureExport],
      storeEnv(),
    );

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/other-app/);
  });
});

describe("the golden path", () => {
  test("yota publish to the local-disk Store, yota serve, then yota verify passes", {
    timeout: 30_000,
  }, async () => {
    const keyFile = new URL("pkcs1/private-key.pem", keys).pathname;
    const certificate = new URL("pkcs1/certificate.pem", keys).pathname;
    const env = {
      ...storeEnv(),
      YOTA_APP_MY_APP_PRIVATE_KEY_FILE: keyFile,
      YOTA_HOST: "127.0.0.1",
    };
    const appConfig = join(dir, "app.json");
    await writeFile(appConfig, JSON.stringify({ name: "Golden path" }));

    const published = await yota(
      [
        "publish",
        "--export-dir",
        fixtureExport,
        "--app-config",
        appConfig,
        "--runtime-version",
        "1.0.0",
        "--message",
        "golden",
        "--json",
      ],
      env,
    );
    expect(published.code, published.stderr).toBe(0);
    const updateId = JSON.parse(published.stdout).updates[0].updateId;

    const server = spawn(process.execPath, [bin, "serve", "--port", "0"], {
      env: { PATH: process.env.PATH ?? "", ...env },
    });
    try {
      const url = await new Promise<string>((resolve, reject) => {
        let output = "";
        server.stdout.on("data", (chunk: Buffer) => {
          output += chunk.toString();
          const match = /"event":"listening","url":"([^"]+)"/.exec(output);
          if (match?.[1]) resolve(match[1]);
        });
        server.on("exit", () => reject(new Error(`serve exited early: ${output}`)));
      });

      for (const platform of ["ios", "android"]) {
        const verified = await yota([
          "verify",
          "--url",
          url,
          "--app",
          "my-app",
          "--platform",
          platform,
          "--runtime-version",
          "1.0.0",
          "--certificate",
          certificate,
          "--json",
        ]);
        expect(verified.code, verified.stderr).toBe(0);
        expect(JSON.parse(verified.stdout)).toMatchObject({
          ok: true,
          outcome: "manifest",
          updateId,
          signed: true,
          assets: { count: 3 },
        });
      }
    } finally {
      server.kill("SIGTERM");
    }
  });
});
