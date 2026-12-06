import { execFile, spawn } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ReleaseLine, SwapResult } from "@yotajs/core";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createFileStore } from "../src/index.ts";

const run = promisify(execFile);
const line: ReleaseLine = { app: "my-app", channel: "production", runtimeVersion: "1.0.0" };
let parent: string;
let root: string;

beforeEach(async () => {
  parent = await mkdtemp(join(tmpdir(), "yota-store-fs-"));
  root = join(parent, "store");
});

afterEach(async () => {
  await rm(parent, { recursive: true, force: true });
});

const bytes = (size: number) => new Uint8Array(size).map((_, i) => (i * 13) % 256);
const address = (n: number) => n.toString(16).padStart(64, "0");

describe("the local-disk Store", () => {
  test("declares proxied Asset delivery only", () => {
    expect(createFileStore({ root }).assetDeliveryModes).toEqual(["proxied"]);
  });

  test("keeps everything on disk, so a new Store on the same root sees it", async () => {
    const first = createFileStore({ root });
    await first.putAsset("my-app", address(1), { contentType: "font/ttf", bytes: bytes(100) });
    await first.putUpdate(line, {
      id: "u1",
      createdAt: "2026-01-01T00:00:00.000Z",
      platforms: ["ios"],
    });
    const swap = await first.compareAndSwapReleaseState(
      line,
      { status: "live", head: "u1" },
      undefined,
    );

    const second = createFileStore({ root });

    expect(await second.getAsset("my-app", address(1))).toEqual({
      contentType: "font/ttf",
      body: bytes(100),
    });
    expect(await second.listUpdates(line)).toHaveLength(1);
    expect(await second.getReleaseState(line)).toEqual({
      state: { status: "live", head: "u1" },
      version: swap.swapped ? swap.version : "",
    });
  });

  test("never shows a reader a partly written Asset", { timeout: 30_000 }, async () => {
    const store = createFileStore({ root });
    const big = bytes(8 * 1024 * 1024);
    let writing = true;
    const write = store
      .putAsset("my-app", address(2), { contentType: "application/javascript", bytes: big })
      .finally(() => {
        writing = false;
      });

    // Poll while the write runs. The Asset must be missing until it's complete, so the first
    // time a reader sees it at all, every byte and the content type are there.
    let polls = 0;
    let firstSeen: Awaited<ReturnType<typeof store.getAsset>>;
    while (writing && firstSeen === undefined) {
      polls++;
      firstSeen = await store.getAsset("my-app", address(2));
    }
    await write;
    firstSeen ??= await store.getAsset("my-app", address(2));

    expect(polls).toBeGreaterThan(0);
    expect(firstSeen?.contentType).toBe("application/javascript");
    expect(firstSeen?.body).toEqual(big);
  });

  test("leaves nothing visible when a write is killed partway", { timeout: 30_000 }, async () => {
    const writer = new URL("./fixtures/interrupted-writer.ts", import.meta.url).pathname;
    const child = spawn(process.execPath, [writer, root, address(4)]);
    let output = "";
    await new Promise<void>((resolve) => {
      child.stdout.on("data", (chunk: Buffer) => {
        output += chunk.toString();
        if (output.includes("writing")) resolve();
      });
    });
    // Let the write get going, then kill the process mid-write, as a crash or deploy would.
    await new Promise((resolve) => setTimeout(resolve, 50));
    child.kill("SIGKILL");
    await new Promise((resolve) => child.on("exit", resolve));

    const store = createFileStore({ root });
    const asset = await store.getAsset("my-app", address(4));
    if (output.includes("done")) {
      expect((asset?.body as Uint8Array | undefined)?.length).toBe(256 * 1024 * 1024);
    } else {
      expect(asset).toBeUndefined();
      expect(await store.hasAsset("my-app", address(4))).toBe(false);
    }
  });

  test("refuses a compare-and-swap over a version it never issued", async () => {
    const store = createFileStore({ root });
    const first = await store.compareAndSwapReleaseState(
      line,
      { status: "live", head: "a" },
      undefined,
    );
    const version = Number(first.swapped ? first.version : 0);

    for (const unissued of [version + 1, version + 5, 0]) {
      const result = await store.compareAndSwapReleaseState(
        line,
        { status: "live", head: "b" },
        String(unissued),
      );
      expect(result, `version ${unissued}`).toEqual({ swapped: false });
    }
    expect((await store.getReleaseState(line))?.state).toEqual({ status: "live", head: "a" });
  });

  test("lets exactly one of several processes win a compare-and-swap", async () => {
    const store = createFileStore({ root });
    const first = await store.compareAndSwapReleaseState(
      line,
      { status: "live", head: "seed" },
      undefined,
    );
    const version = first.swapped ? first.version : "";
    const racer = new URL("./fixtures/cas-racer.ts", import.meta.url).pathname;

    for (const expected of ["none", version]) {
      const results = await Promise.all(
        Array.from({ length: 6 }, async (_, i) => {
          const { stdout } = await run(process.execPath, [racer, root, expected, `racer-${i}`]);
          return JSON.parse(stdout) as SwapResult;
        }),
      );
      const winners = results.filter((result) => result.swapped);
      expect(winners, `racing over ${expected}`).toHaveLength(expected === "none" ? 0 : 1);
    }
    const stored = await store.getReleaseState(line);
    expect(stored?.state.status).toBe("live");
    expect(stored?.state).not.toEqual({ status: "live", head: "seed" });
  });

  test("keeps Release lines whose names differ only in letter case apart", async () => {
    const store = createFileStore({ root });
    const upper = { ...line, channel: "Production" };
    await store.compareAndSwapReleaseState(line, { status: "live", head: "lower" }, undefined);
    await store.compareAndSwapReleaseState(upper, { status: "live", head: "upper" }, undefined);

    expect((await store.getReleaseState(line))?.state).toEqual({ status: "live", head: "lower" });
    expect((await store.getReleaseState(upper))?.state).toEqual({ status: "live", head: "upper" });
  });

  test("keeps every file under the root, whatever the names", async () => {
    const store = createFileStore({ root });
    const escaping = { app: "../../outside", channel: "../..", runtimeVersion: "/etc/passwd" };
    const dots = { app: "..", channel: "..", runtimeVersion: ".." };
    await store.compareAndSwapReleaseState(escaping, { status: "live", head: "x" }, undefined);
    await store.compareAndSwapReleaseState(dots, { status: "live", head: "y" }, undefined);
    await store.putUpdate(dots, {
      id: "..",
      createdAt: "2026-01-01T00:00:00.000Z",
      platforms: ["ios"],
    });
    await store.putUpdate(escaping, {
      id: "../../u",
      createdAt: "2026-01-01T00:00:00.000Z",
      platforms: ["ios"],
    });
    await store.putManifest("../../outside", "../../u", "ios", {
      id: "u",
      createdAt: "2026-01-01T00:00:00.000Z",
      runtimeVersion: "1",
      launchAsset: { address: address(3), key: "k", contentType: "application/javascript" },
      assets: [],
      metadata: {},
      extra: {},
    });
    await store.putAsset("../../outside", address(3), {
      contentType: "image/png",
      bytes: bytes(8),
    });

    expect(await readdir(parent)).toEqual(["store"]);
    expect((await store.listUpdates(escaping)).map((update) => update.id)).toEqual(["../../u"]);
    expect((await store.getReleaseState(dots))?.state).toEqual({ status: "live", head: "y" });
  });

  test("treats an address that isn't a SHA-256 as not found, so it can't reach another file", async () => {
    const store = createFileStore({ root });
    await store.putAsset("other-app", address(5), { contentType: "image/png", bytes: bytes(4) });
    const traversal = `../../other-app/assets/${address(5)}`;

    expect(await store.hasAsset("my-app", traversal)).toBe(false);
    expect(await store.getAsset("my-app", traversal)).toBeUndefined();

    expect(await store.hasAsset("my-app", "../../etc/passwd")).toBe(false);
    expect(await store.getAsset("my-app", "../../etc/passwd")).toBeUndefined();
    await expect(
      store.putAsset("my-app", "not-a-hash", { contentType: "image/png", bytes: bytes(1) }),
    ).rejects.toThrow(/address/);
  });
});
