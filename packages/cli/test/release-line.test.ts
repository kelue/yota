import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExportReader, publish } from "@yotajs/core";
import { createFileStore } from "@yotajs/store-fs";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

const bin = new URL("../src/bin.ts", import.meta.url).pathname;
const releaseLine = { app: "my-app", channel: "production", runtimeVersion: "1.0.0" };
let dir: string;
let root: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "yota-line-"));
  root = join(dir, "store");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const store = () => createFileStore({ root });
const env = () => ({ YOTA_APPS: "my-app", YOTA_STORE: "fs", YOTA_STORE_ROOT: root });

const expoExport: ExportReader = {
  async readFile(path) {
    const bundle = "console.log('release line');";
    const files: Record<string, string> = {
      "metadata.json": JSON.stringify({ fileMetadata: { ios: { bundle: "b.js", assets: [] } } }),
      "b.js": bundle,
    };
    return new TextEncoder().encode(files[path] ?? createHash("md5").update(path).digest("hex"));
  },
};

const publishUpdate = (message?: string) =>
  publish({ store: store(), releaseLine, expoExport, ...(message ? { message } : {}) });

interface Result {
  code: number | null;
  stdout: string;
  stderr: string;
}

function yota(args: string[], extraEnv: Record<string, string> = env()): Promise<Result> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, ...args], {
      cwd: dir,
      env: { PATH: process.env.PATH ?? "", ...extraEnv },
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

const line = ["--runtime-version", "1.0.0"];
const stateOf = async () => (await store().getReleaseState(releaseLine))?.state;

describe("yota pause and resume", () => {
  test("pause stops the line with a reason, and resume starts it again", async () => {
    const { update } = await publishUpdate();

    const paused = await yota(["pause", ...line, "--reason", "crash on launch"]);
    const pausedState = await stateOf();
    const resumed = await yota(["resume", ...line]);

    expect(paused.code, paused.stderr).toBe(0);
    expect(paused.stdout).toMatch(/Paused/);
    expect(paused.stdout).toContain(update.id);
    expect(pausedState).toMatchObject({
      status: "paused",
      head: update.id,
      reason: "crash on launch",
    });
    expect(resumed.code, resumed.stderr).toBe(0);
    expect(resumed.stdout).toMatch(/Live/);
    expect(await stateOf()).toEqual({ status: "live", head: update.id });
  });

  test("reports JSON, including whether anything changed", async () => {
    const { update } = await publishUpdate();

    const first = await yota(["pause", ...line, "--json"]);
    const again = await yota(["pause", ...line, "--json"]);

    expect(JSON.parse(first.stdout)).toMatchObject({
      ok: true,
      changed: true,
      releaseLine,
      previousReleaseState: { status: "live", head: update.id },
      releaseState: { status: "paused", head: update.id },
    });
    expect(again.code).toBe(0);
    expect(JSON.parse(again.stdout)).toMatchObject({ ok: true, changed: false });
  });

  test("says when there was nothing to do", async () => {
    await publishUpdate();

    const result = await yota(["resume", ...line]);

    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/already Live/i);
  });

  test.each([
    ["pause with nothing published", ["pause"], async () => {}, /nothing has been published/],
    ["resume with nothing published", ["resume"], async () => {}, /nothing has been published/],
    [
      "pause when Rolled back to embedded",
      ["pause"],
      async () => {
        await publishUpdate();
        await yota(["rollback", ...line, "--embedded"]);
      },
      /Rolled back to embedded/,
    ],
  ])("exits 1 naming the current Release state: %s", async (_, command, arrange, message) => {
    await arrange();

    const human = await yota([...command, ...line]);
    const json = await yota([...command, ...line, "--json"]);

    expect(human.code).toBe(1);
    expect(human.stderr).toMatch(message);
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({
      ok: false,
      error: expect.stringMatching(message),
    });
  });
});

describe("yota rollback", () => {
  test("to an Update Republishes it as the new Head", async () => {
    const good = await publishUpdate("good");
    const bad = await publishUpdate("bad");

    const result = await yota([
      "rollback",
      ...line,
      "--to",
      good.update.id,
      "--message",
      "back to good",
      "--json",
    ]);

    expect(result.code, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output).toMatchObject({
      ok: true,
      update: { republishedFrom: good.update.id, message: "back to good" },
      previousReleaseState: { status: "live", head: bad.update.id },
      releaseState: { status: "live", head: output.update.id },
    });
    expect(output.update.id).not.toBe(good.update.id);
    expect(await stateOf()).toEqual({ status: "live", head: output.update.id });
  });

  test("to embedded tells devices to run their Embedded update", async () => {
    const { update } = await publishUpdate();

    const result = await yota(["rollback", ...line, "--embedded"]);

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/Embedded update/);
    expect(await stateOf()).toMatchObject({
      status: "rolledBackToEmbedded",
      replacedHead: update.id,
    });
  });

  test("exits 1 for an Update that isn't on the Release line", async () => {
    await publishUpdate();

    const result = await yota([
      "rollback",
      ...line,
      "--to",
      "00000000-0000-4000-8000-000000000000",
    ]);

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/has no Update 00000000-0000-4000-8000-000000000000/);
  });

  test.each([
    ["neither --to nor --embedded", []],
    ["both --to and --embedded", ["--to", "x", "--embedded"]],
  ])("exits 2 with %s", async (_, extra) => {
    const result = await yota(["rollback", ...line, ...extra]);

    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/--to.*--embedded/);
  });
});

describe("yota history", () => {
  test("lists the line's Updates newest first, with its Release state and Head", async () => {
    const first = await publishUpdate("first");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await publishUpdate("second");
    await yota(["pause", ...line, "--reason", "checking"]);

    const human = await yota(["history", ...line]);
    const json = await yota(["history", ...line, "--json"]);

    expect(human.code, human.stderr).toBe(0);
    expect(human.stdout).toMatch(/Paused/);
    expect(human.stdout.indexOf(second.update.id)).toBeLessThan(
      human.stdout.indexOf(first.update.id),
    );
    expect(human.stdout).toMatch(new RegExp(`${second.update.id}.*Head`));
    const output = JSON.parse(json.stdout);
    expect(output).toMatchObject({
      ok: true,
      releaseLine,
      releaseState: { status: "paused", head: second.update.id, reason: "checking" },
    });
    expect(output.updates.map((u: { id: string; message: string }) => [u.id, u.message])).toEqual([
      [second.update.id, "second"],
      [first.update.id, "first"],
    ]);
  });

  test("of an empty line says nothing has been published", async () => {
    const result = await yota(["history", ...line]);

    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/nothing has been published/i);
  });
});

describe("the Release line commands", () => {
  test("load configuration the way yota publish does: file, then env, then flags", async () => {
    await writeFile(
      join(dir, "yota.config.json"),
      JSON.stringify({
        apps: { "my-app": {} },
        defaultChannel: "beta",
        store: { kind: "fs", root },
      }),
    );
    await publish({ store: store(), releaseLine: { ...releaseLine, channel: "beta" }, expoExport });
    await publish({ store: store(), releaseLine: { ...releaseLine, channel: "rc" }, expoExport });

    const fromFile = await yota(["pause", ...line, "--json"], {});
    const fromEnv = await yota(["pause", ...line, "--json"], { YOTA_DEFAULT_CHANNEL: "rc" });
    const fromFlag = await yota(["resume", ...line, "--channel", "beta", "--json"], {
      YOTA_DEFAULT_CHANNEL: "rc",
    });

    expect(JSON.parse(fromFile.stdout).releaseLine.channel).toBe("beta");
    expect(JSON.parse(fromEnv.stdout).releaseLine.channel).toBe("rc");
    expect(JSON.parse(fromFlag.stdout).releaseLine.channel).toBe("beta");
  });

  test.each(["pause", "resume", "rollback", "history"])(
    "%s exits 2 without --runtime-version",
    async (command) => {
      const result = await yota([command]);

      expect(result.code).toBe(2);
      expect(result.stderr).toMatch(/missing --runtime-version/);
    },
  );
});
