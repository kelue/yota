// A Worker that exercises the R2 binding Store inside workerd against a real R2 binding (local,
// through Miniflare).
//
//   GET /conformance                lists the conformance cases
//   GET /conformance?case=<name>    runs one, with a fresh key prefix
//   GET /paged-list?count=<n>       puts n Updates and lists them through a bucket that returns
//                                   two keys per page

import { storeConformanceTests } from "@yotajs/core/conformance";
import { createR2Store, type R2BucketLike } from "../../src/index.ts";

interface Env {
  BUCKET: R2BucketLike;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const prefix = `test/${crypto.randomUUID()}`;
    if (url.pathname === "/paged-list") {
      const smallPages: R2BucketLike = {
        head: (key) => env.BUCKET.head(key),
        get: (key) => env.BUCKET.get(key),
        put: (key, value, options) => env.BUCKET.put(key, value, options),
        list: (options) => env.BUCKET.list({ ...options, limit: 2 } as typeof options),
      };
      const store = createR2Store({ bucket: smallPages, prefix });
      const line = { app: "my-app", channel: "production", runtimeVersion: "1" };
      const count = Number(url.searchParams.get("count"));
      const ids = Array.from({ length: count }, (_, i) => `update-${i}`);
      for (const id of ids) {
        await store.putUpdate(line, { id, createdAt: new Date(0).toISOString(), platforms: [] });
      }
      const listed = await store.listUpdates(line);
      return Response.json({ put: ids, listed: listed.map((update) => update.id).sort() });
    }

    const cases = await storeConformanceTests({
      createStore: () =>
        createR2Store({ bucket: env.BUCKET, prefix: `test/${crypto.randomUUID()}` }),
    });
    const name = url.searchParams.get("case");
    if (name === null) return Response.json(cases.map((c) => c.name));
    const found = cases.find((c) => c.name === name);
    if (!found) return Response.json({ passed: false, message: `No case ${name}` });
    try {
      await found.run();
      return Response.json({ passed: true });
    } catch (error) {
      return Response.json({ passed: false, message: (error as Error).message });
    }
  },
};
