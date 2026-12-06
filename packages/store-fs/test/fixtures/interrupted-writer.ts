// Run as a separate Node process: starts putting a large Asset and reports when it has begun.
// The test kills this process partway through the write.
import { createFileStore } from "../../src/index.ts";

const [root = "", address = ""] = process.argv.slice(2);
const store = createFileStore({ root });
const bytes = new Uint8Array(256 * 1024 * 1024).fill(7);
process.stdout.write("writing\n");
await store.putAsset("my-app", address, { contentType: "application/javascript", bytes });
process.stdout.write("done\n");
