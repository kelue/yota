import { describe, expect, test } from "vitest";
import {
  StoreConformanceError,
  type StoreConformanceOptions,
  type StoreConformanceTest,
  storeConformanceTests,
} from "../src/conformance.ts";
import {
  createMemoryStore,
  type ReleaseLine,
  type Store,
  type StoredManifest,
  type UpdateRecord,
  type VersionedReleaseState,
} from "../src/index.ts";

// The in-memory Store is the reference Store: it must pass every case.
const memoryTests = await storeConformanceTests({ createStore: createMemoryStore });

describe("the in-memory Store passes the conformance suite", () => {
  for (const { name, run } of memoryTests) test(name, run);
});

/** Runs the suite and returns the names of the cases that failed. */
async function failingCases(options: StoreConformanceOptions): Promise<string[]> {
  const tests: StoreConformanceTest[] = await storeConformanceTests(options);
  const failed: string[] = [];
  for (const { name, run } of tests) {
    try {
      await run();
    } catch {
      failed.push(name);
    }
  }
  return failed;
}

/** A real in-memory Store with some of its behaviour replaced. */
function broken(overrides: (inner: Store) => Partial<Store>): () => Store {
  return () => {
    const inner = createMemoryStore();
    return { ...inner, ...overrides(inner) } as Store;
  };
}

/** Squashes Channel and Runtime version into one string, the way a naive key layout would. */
const collide = (line: ReleaseLine): ReleaseLine => ({
  app: line.app,
  channel: `${line.channel}/${line.runtimeVersion}`,
  runtimeVersion: "",
});

/** Serves Asset URLs from the in-memory Store, as a bucket behind them would. */
function servingFetch(store: () => Store) {
  return async (request: Request): Promise<Response> => {
    const [, app = "", address = ""] = new URL(request.url).pathname.split("/");
    const asset = await store().getAsset(app, address);
    if (!asset) return new Response(null, { status: 404 });
    return new Response(asset.body, { headers: { "content-type": asset.contentType } });
  };
}

describe("the conformance suite catches a Store that", () => {
  test.each([
    [
      "throws for a missing object",
      broken((inner) => ({
        async getUpdate(line, id) {
          const update = await inner.getUpdate(line, id);
          if (!update) throw new Error("NoSuchKey");
          return update;
        },
      })),
      "reports missing objects as not found, never as errors",
    ],
    [
      "loses an Asset's content type",
      broken((inner) => ({
        async getAsset(app, address) {
          const asset = await inner.getAsset(app, address);
          return asset && { ...asset, contentType: "application/octet-stream" };
        },
      })),
      "round-trips Asset bytes with their content type",
    ],
    [
      "overwrites an existing Asset",
      broken((inner) => {
        const latest = new Map<string, Awaited<ReturnType<Store["getAsset"]>>>();
        return {
          async putAsset(app, address, asset) {
            latest.set(`${app}/${address}`, { contentType: asset.contentType, body: asset.bytes });
            await inner.putAsset(app, address, asset);
          },
          async getAsset(app, address) {
            return latest.get(`${app}/${address}`) ?? inner.getAsset(app, address);
          },
        };
      }),
      "leaves an existing Asset as it was when it's put again",
    ],
    [
      "shares Assets across Apps",
      broken((inner) => ({
        hasAsset: (_app, address) => inner.hasAsset("shared", address),
        putAsset: (_app, address, asset) => inner.putAsset("shared", address, asset),
        getAsset: (_app, address) => inner.getAsset("shared", address),
      })),
      "keeps Assets per App",
    ],
    [
      "drops part of a JSON document",
      broken((inner) => ({
        async getManifest(app, id, platform) {
          const manifest = await inner.getManifest(app, id, platform);
          return manifest && { ...manifest, extra: {} };
        },
      })),
      "round-trips Manifests exactly",
    ],
    [
      "lists Updates from other Release lines",
      broken((inner) => {
        const everyUpdate: UpdateRecord[] = [];
        return {
          async putUpdate(line, record) {
            everyUpdate.push(record);
            await inner.putUpdate(line, record);
          },
          listUpdates: async () => [...everyUpdate],
        };
      }),
      "lists exactly the Release line's Updates",
    ],
    [
      "lets Release lines with slashes in their names collide",
      broken((inner) => ({
        getReleaseState: (line) => inner.getReleaseState(collide(line)),
        compareAndSwapReleaseState: (line, state, version) =>
          inner.compareAndSwapReleaseState(collide(line), state, version),
        getUpdate: (line, id) => inner.getUpdate(collide(line), id),
        putUpdate: (line, update) => inner.putUpdate(collide(line), update),
        listUpdates: (line) => inner.listUpdates(collide(line)),
      })),
      "keeps Release lines with unusual names apart",
    ],
    [
      "ignores the expected version",
      broken((inner) => ({
        async compareAndSwapReleaseState(line, state) {
          const current = await inner.getReleaseState(line);
          return inner.compareAndSwapReleaseState(line, state, current?.version);
        },
      })),
      "refuses a compare-and-swap over a stale version",
    ],
    [
      "lets concurrent swaps all win",
      broken((inner) => ({
        async compareAndSwapReleaseState(line, state, version) {
          const result = await inner.compareAndSwapReleaseState(line, state, version);
          return result.swapped ? result : { swapped: true, version: "forged" };
        },
      })),
      "lets exactly one of several concurrent compare-and-swaps win",
    ],
    [
      "doesn't declare proxied delivery",
      broken(() => ({ assetDeliveryModes: [] })),
      "declares proxied Asset delivery",
    ],
    [
      "keeps Manifests by reference",
      broken(() => {
        const manifests = new Map<string, StoredManifest>();
        return {
          async putManifest(app, id, platform, manifest) {
            manifests.set(`${app}/${id}/${platform}`, manifest);
          },
          getManifest: async (app, id, platform) => manifests.get(`${app}/${id}/${platform}`),
        };
      }),
      "keeps a stored document apart from the objects it was written from and read into",
    ],
    [
      "keeps Release states by reference",
      broken((inner) => {
        const states = new Map<string, VersionedReleaseState>();
        return {
          getReleaseState: async (line) => states.get(JSON.stringify(line)),
          async compareAndSwapReleaseState(line, state, version) {
            const result = await inner.compareAndSwapReleaseState(line, state, version);
            if (result.swapped)
              states.set(JSON.stringify(line), { state, version: result.version });
            return result;
          },
        };
      }),
      "keeps a stored document apart from the objects it was written from and read into",
    ],
    [
      "keys Manifests by App and Platform only",
      broken((inner) => ({
        putManifest: (app, _id, platform, manifest) =>
          inner.putManifest(app, "any", platform, manifest),
        getManifest: (app, _id, platform) => inner.getManifest(app, "any", platform),
      })),
      "keeps Manifests per App, Update and Platform",
    ],
    [
      "derives versions from the state's content",
      broken((inner) => {
        const versionOf = (state: unknown) => `hash:${JSON.stringify(state)}`;
        return {
          async getReleaseState(line) {
            const stored = await inner.getReleaseState(line);
            return stored && { state: stored.state, version: versionOf(stored.state) };
          },
          async compareAndSwapReleaseState(line, state, version) {
            const stored = await inner.getReleaseState(line);
            const current = stored && versionOf(stored.state);
            if (current !== version) return { swapped: false };
            const result = await inner.compareAndSwapReleaseState(line, state, stored?.version);
            return result.swapped ? { swapped: true, version: versionOf(state) } : result;
          },
        };
      }),
      "never reuses a version, even when a state is written again",
    ],
  ])("%s", async (_, createStore, expectedFailure) => {
    expect(await failingCases({ createStore })).toContain(expectedFailure);
  });

  test("declares public delivery but resolves URLs that aren't the base URL plus the address", async () => {
    const createStore = broken(() => ({
      assetDeliveryModes: ["proxied", "public"],
      assetUrl: async (app) => `https://elsewhere.example/${app}`,
    }));

    expect(await failingCases({ createStore })).toContain(
      "resolves public Asset URLs to the base URL plus the address",
    );
  });

  test("declares signed delivery but hands out URLs that don't fetch the bytes", async () => {
    const createStore = broken(() => ({
      assetDeliveryModes: ["proxied", "signed"],
      assetUrl: async () => "https://bucket.example/expired",
    }));
    const fetch = async () => new Response("AccessDenied", { status: 403 });

    expect(await failingCases({ createStore, fetch })).toContain(
      "resolves signed Asset URLs that fetch the Asset's bytes",
    );
  });

  test("declares public or signed delivery without resolving URLs", async () => {
    const createStore = broken(() => ({ assetDeliveryModes: ["proxied", "public", "signed"] }));

    expect(await failingCases({ createStore })).toContain(
      "can resolve a URL for every Asset delivery mode it declares",
    );
  });
});

describe("the conformance suite", () => {
  test("reports a Store that throws as a StoreConformanceError naming the case", async () => {
    const tests = await storeConformanceTests({
      createStore: broken(() => ({
        getUpdate: () => Promise.reject(new Error("NoSuchKey: the specified key does not exist")),
      })),
    });
    const notFound = tests.find((t) => t.name.startsWith("reports missing objects"));

    const error = await notFound?.run().then(
      () => undefined,
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(StoreConformanceError);
    expect(String(error)).toContain("reports missing objects as not found");
    expect(String(error)).toContain("NoSuchKey: the specified key does not exist");
    expect((error as Error).cause).toBeInstanceOf(Error);
  });

  test("passes a Store that resolves public and signed URLs correctly", async () => {
    let current: Store = createMemoryStore();
    const createStore = () => {
      const inner = createMemoryStore();
      current = inner;
      return {
        ...inner,
        assetDeliveryModes: ["proxied", "public", "signed"] as const,
        async assetUrl(app: string, address: string, delivery) {
          return delivery.mode === "public"
            ? `${delivery.baseUrl}/${app}/${address}`
            : `https://signed.example/${app}/${address}?expires=${delivery.expiresInSeconds}`;
        },
      } satisfies Store;
    };

    const tests = await storeConformanceTests({
      createStore,
      fetch: servingFetch(() => current),
    });

    expect(tests.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        "resolves public Asset URLs to the base URL plus the address",
        "resolves signed Asset URLs that fetch the Asset's bytes",
      ]),
    );
    expect(await failingCases({ createStore, fetch: servingFetch(() => current) })).toEqual([]);
  });

  test("leaves out the URL cases for a Store that only proxies", () => {
    const names = memoryTests.map((t) => t.name);

    expect(names).not.toContain("resolves public Asset URLs to the base URL plus the address");
    expect(names).not.toContain("resolves signed Asset URLs that fetch the Asset's bytes");
    expect(names).toContain("declares proxied Asset delivery");
  });
});
