import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storeConformanceTests } from "@yotajs/core/conformance";
import { afterAll, describe, test } from "vitest";
import { createFileStore } from "../src/index.ts";

const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

// Each case gets its own empty directory.
const cases = await storeConformanceTests({
  createStore: async () => {
    const root = await mkdtemp(join(tmpdir(), "yota-store-fs-"));
    roots.push(root);
    return createFileStore({ root });
  },
});

describe("the local-disk Store passes the conformance suite", () => {
  for (const { name, run } of cases) test(name, run);
});
