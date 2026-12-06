# Writing a Store

A Store is where yota keeps Updates and Release states. yota's own Stores (in memory, local disk and S3-compatible buckets, with Cloudflare R2 to come) all pass the same conformance suite. If you want another one, such as Google Cloud Storage or Azure Blob, implement the `Store` contract from `@yotajs/core` and run the suite against it. A Store that passes it works with every Host and with the Publisher.

## The contract

The full contract, with comments, is in [`packages/core/src/store.ts`](../packages/core/src/store.ts). In short:

- **JSON documents.** Release states, Update records and per-Platform stored Manifests are small JSON documents. Round-trip them exactly as JSON would, and don't share mutable objects with the caller.
- **Assets.** Assets are immutable blobs, stored per App under their address (the lowercase hex SHA-256 of the bytes) with a content type. `putAsset` is idempotent: if the address already exists, the stored Asset stays as it was.
- **Not found.** A missing object is `undefined` (or `false` from `hasAsset`, or `[]` from `listUpdates`), never an error. Throw only when the Store can't answer at all. On S3 this needs bucket list permission, or a missing key comes back as 403.
- **Compare-and-swap.** Release states are only ever written by `compareAndSwapReleaseState(line, state, expectedVersion)`. It writes only if the stored version is still `expectedVersion`, or, when that's `undefined`, only if the line has no state yet. It must be atomic, and a lost race returns `{ swapped: false }`. The version is any opaque string that's new on every write and never reused, even when the same state is written again (pausing, then resuming to the same Head). A conditional write maps onto it directly: `If-Match` / `If-None-Match: *` with ETags on S3, or `onlyIf` on R2. An ETag is a hash of the content, so store a unique write id alongside the state to make every write's ETag new.
- **Asset delivery.** `assetDeliveryModes` lists the modes the Store supports. Every Store supports `proxied`, where the Host streams Assets from `getAsset`. A Store that also supports `public` or `signed` implements `assetUrl(app, address, delivery)`:
  - `public` returns the base URL plus the Asset's address, for a CDN or public bucket in front of the Store.
  - `signed` returns a time-limited URL into the private Store.

Release lines are named by App, Channel and Runtime version, and those are arbitrary strings that can contain `/`, `..`, `%` or non-ASCII text. Encode them in your key layout so that no two lines can collide.

## Running the conformance suite

The suite lives at `@yotajs/core/conformance`. It doesn't depend on a test framework: `storeConformanceTests` returns a list of `{ name, run }` cases, and you register them with your runner. Each case calls `createStore` for a fresh, empty Store. A Store backed by a shared bucket can give each case its own key prefix.

With Vitest:

```ts
import { test } from "vitest";
import { storeConformanceTests } from "@yotajs/core/conformance";
import { createMyStore } from "../src/index.ts";

const cases = await storeConformanceTests({
  createStore: () => createMyStore({ prefix: `conformance/${crypto.randomUUID()}/` }),
  // Only used when the Store declares public delivery.
  publicBaseUrl: "https://assets.example.com/yota",
});

for (const { name, run } of cases) test(name, run);
```

With `node:test`, the loop is the same with `import { test } from "node:test"`. Under the Workers test pool, run the same code inside the pool so the Store can reach its bindings.

The suite makes one Store up front to read `assetDeliveryModes`, and includes the public and signed cases only for the modes the Store declares. The signed case fetches the URL with the global `fetch`. Pass `fetch` in the options to send that request some other way.

A failing case rejects with a `StoreConformanceError` that says what the Store did and what the contract expects. If the Store throws instead, the error names the case and keeps the Store's error as its `cause`.
