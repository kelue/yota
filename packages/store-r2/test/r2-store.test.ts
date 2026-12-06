import { afterAll, describe, expect, test } from "vitest";
import { startWorker } from "./workerd.ts";

// Everything runs inside workerd, the Workers runtime; each test asks the Worker to do one thing.
const worker = await startWorker(new URL("worker/store-worker.ts", import.meta.url));
const call = async <T>(path: string) =>
  (await (await worker.dispatchFetch(`http://store.test${path}`)).json()) as T;
const names = await call<string[]>("/conformance");

afterAll(async () => {
  await worker.dispose();
});

describe("the R2 binding Store passes the conformance suite in workerd", () => {
  test("has cases to run", () => {
    expect(names.length).toBeGreaterThan(10);
  });
  for (const name of names) {
    test(name, async () => {
      const result = await call<{ passed: boolean; message?: string }>(
        `/conformance?case=${encodeURIComponent(name)}`,
      );
      if (!result.passed) throw new Error(result.message);
    });
  }
});

describe("the R2 binding Store", () => {
  test("follows list cursors to list every Update", async () => {
    const result = await call<{ put: string[]; listed: string[] }>("/paged-list?count=5");

    expect(result.listed).toEqual([...result.put].sort());
    expect(result.listed).toHaveLength(5);
  });
});
