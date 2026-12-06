// Run as a separate Node process: one compare-and-swap on a shared root, result on stdout.
import { createFileStore } from "../../src/index.ts";

const [root = "", version = "", head = ""] = process.argv.slice(2);
const store = createFileStore({ root });
const result = await store.compareAndSwapReleaseState(
  { app: "my-app", channel: "production", runtimeVersion: "1.0.0" },
  { status: "live", head },
  version === "none" ? undefined : version,
);
process.stdout.write(JSON.stringify(result));
