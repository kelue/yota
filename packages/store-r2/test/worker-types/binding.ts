// Type-checked as a Worker program, never run: a Worker's own R2 binding, typed by
// @cloudflare/workers-types, must fit the Store's R2BucketLike.
import { createR2Store } from "../../src/index.ts";

export const storeOnBinding = (bucket: R2Bucket) => createR2Store({ bucket });
