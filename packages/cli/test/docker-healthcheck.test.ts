// The Docker image's healthcheck script, run against a real Node Host: it finds /healthz on the
// port and base path that configure `yota serve`.

import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateConfig } from "@yotajs/core";
import { createHandler, type NodeHost, startNodeHost } from "@yotajs/host-node";
import { afterEach, beforeEach, expect, test } from "vitest";

const script = new URL("../../../docker/healthcheck.mjs", import.meta.url).pathname;
let dir: string;
let host: NodeHost;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "yota-healthcheck-"));
  const config = validateConfig({
    apps: { "my-app": {} },
    basePath: "/updates",
    store: { kind: "fs", root: dir },
  });
  host = await startNodeHost({
    handler: await createHandler(config, { logger: () => {} }),
    port: 0,
    hostname: "127.0.0.1",
  });
});

afterEach(async () => {
  await host.close();
  await rm(dir, { recursive: true, force: true });
});

function healthcheck(env: Record<string, string>): Promise<number> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [script],
      { env: { PATH: process.env.PATH ?? "", ...env } },
      (error) => resolve(error ? Number(error.code ?? 1) : 0),
    );
  });
}

test.each([
  ["the port and base path", { YOTA_BASE_PATH: "/updates/" }, 0],
  ["no base path, so the wrong path", {}, 1],
])("exits as the server answers, given %s", async (_, env, expected) => {
  const port = new URL(host.url).port;

  expect(await healthcheck({ YOTA_PORT: port, ...env })).toBe(expected);
});

test("reads PORT when YOTA_PORT isn't set", async () => {
  const port = new URL(host.url).port;

  expect(await healthcheck({ PORT: port, YOTA_BASE_PATH: "updates" })).toBe(0);
});
