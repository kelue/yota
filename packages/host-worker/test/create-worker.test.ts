// The Worker's start-up, through `createWorker`, with environments built here. The Worker code is
// web-standard, so it runs on Node too; worker.test.ts runs it in workerd.

import type { R2BucketLike } from "@yotajs/store-r2";
import { describe, expect, test } from "vitest";
import { createWorker, type WorkerHostLogEntry } from "../src/index.ts";

/** A binding the health check never touches. */
const bucket: R2BucketLike = {
  head: () => Promise.reject(new Error("not used")),
  get: () => Promise.reject(new Error("not used")),
  put: () => Promise.reject(new Error("not used")),
  list: () => Promise.reject(new Error("not used")),
};
const vars = { YOTA_APPS: "my-app", YOTA_STORE: "r2" };

function worker() {
  const logs: WorkerHostLogEntry[] = [];
  const instance = createWorker({
    logger: (entry) => {
      if (entry.event === "startupError") logs.push(entry);
    },
  });
  const healthz = async (env: Record<string, unknown>) => {
    const response = await instance.fetch(new Request("https://yota.example/healthz"), env);
    return response.status;
  };
  return { healthz, logs };
}

describe("the Worker's start-up", () => {
  test("happens once per environment", async () => {
    let reads = 0;
    const env: Record<string, unknown> = { ...vars };
    Object.defineProperty(env, "UPDATES", {
      enumerable: true,
      get: () => {
        reads++;
        return bucket;
      },
    });
    const { healthz } = worker();

    await healthz(env);
    const readsToStart = reads;
    await healthz(env);
    await healthz(env);

    expect(readsToStart).toBeGreaterThan(0);
    expect(reads).toBe(readsToStart);
  });

  test("is tried again after it fails", async () => {
    const env: Record<string, unknown> = { ...vars };
    const { healthz, logs } = worker();

    const failed = await healthz(env);
    env.UPDATES = bucket;
    const recovered = await healthz(env);

    expect(failed).toBe(500);
    expect(logs).toEqual([expect.objectContaining({ message: expect.stringMatching(/UPDATES/) })]);
    expect(recovered).toBe(200);
  });

  test.each([
    [
      "a key file",
      { YOTA_APP_MY_APP_PRIVATE_KEY_FILE: "/key.pem", UPDATES: bucket },
      /my-app.*key file.*secret YOTA_APP_MY_APP_PRIVATE_KEY/,
    ],
    [
      "a local-disk Store",
      { YOTA_STORE: "fs", YOTA_STORE_ROOT: "/data" },
      /no disk.*YOTA_STORE=r2/,
    ],
    ["a binding that isn't bound", { YOTA_STORE_BINDING: "ELSEWHERE" }, /R2 binding ELSEWHERE/],
    ["a var that isn't a binding", { UPDATES: "yota-updates" }, /R2 binding UPDATES/],
    ["an S3 Store without credentials", { YOTA_STORE: "s3", YOTA_STORE_BUCKET: "b" }, /AWS_/],
    ["invalid configuration", { YOTA_APPS: "" }, /YOTA_APPS/],
  ])("fails with a reason for %s", async (_, extra, message) => {
    const { healthz, logs } = worker();

    const status = await healthz({ ...vars, ...extra });

    expect(status).toBe(500);
    expect(logs).toEqual([expect.objectContaining({ message: expect.stringMatching(message) })]);
  });
});
