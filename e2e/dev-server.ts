/**
 * A local update server for the e2e app, wrapping @yotajs/core in `node:http` with an in-memory
 * Store. It's a stopgap until `yota serve` (#10) and `yota publish` (#12) exist; delete it then.
 *
 *   node e2e/dev-server.ts [--dist e2e/expo-app/dist] [--port 8787] [--channel production]
 *
 * It publishes the export in `--dist` on startup. Press Enter to publish it again after
 * re-running `npm run export` in the app. Updates live in memory, so restarting the server
 * forgets them.
 */
import { readFile } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingMessage } from "node:http";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createMemoryStore, createServer, publish } from "../packages/core/src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const { values: args } = parseArgs({
  options: {
    dist: { type: "string", default: join(here, "expo-app", "dist") },
    key: { type: "string", default: join(here, "expo-app", "signing", "private-key.pem") },
    port: { type: "string", default: "8787" },
    app: { type: "string", default: "e2e" },
    // Must match `codeSigningMetadata.keyid` in the app config, whatever the App slug is.
    "key-id": { type: "string", default: "e2e" },
    channel: { type: "string", default: "production" },
  },
});

const dist = resolve(args.dist);
const store = createMemoryStore();
const handler = createServer({
  store,
  apps: {
    [args.app]: { privateKey: await readFile(args.key, "utf8"), keyId: args["key-id"] },
  },
});

async function publishExport(): Promise<void> {
  const expoConfig = JSON.parse(await readFile(join(dist, "expo-config.json"), "utf8"));
  if (typeof expoConfig.runtimeVersion !== "string") {
    throw new Error("expo-config.json needs a plain string runtimeVersion");
  }
  const result = await publish({
    store,
    releaseLine: {
      app: args.app,
      channel: args.channel,
      runtimeVersion: expoConfig.runtimeVersion,
    },
    expoExport: { readFile: async (path) => new Uint8Array(await readFile(join(dist, path))) },
    expoClient: expoConfig,
  });
  const { app, channel, runtimeVersion } = result.releaseLine;
  console.log(
    `published ${result.update.id} to ${app}/${channel}/${runtimeVersion} ` +
      `(${result.update.platforms.join(", ")})`,
  );
}

function toRequest(req: IncomingMessage): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === "string") headers.set(name, value);
    else if (Array.isArray(value)) for (const item of value) headers.append(name, item);
  }
  return new Request(`http://${req.headers.host ?? "localhost"}${req.url ?? "/"}`, {
    method: req.method ?? "GET",
    headers,
  });
}

const server = createHttpServer(async (req, res) => {
  try {
    const response = await handler(toRequest(req));
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
    const platform = req.headers["expo-platform"] ?? "-";
    const current = req.headers["expo-current-update-id"] ?? "-";
    console.log(
      `${req.method} ${req.url} ${response.status} platform=${platform} current=${current}`,
    );
  } catch (error) {
    console.error(error);
    res.writeHead(500).end();
  }
});

await publishExport();
server.listen(Number(args.port), () => {
  console.log(`serving http://localhost:${args.port}/${args.app}/manifest`);
  console.log("press Enter to publish the export again");
});

createInterface({ input: process.stdin }).on("line", () => {
  publishExport().catch((error: unknown) => console.error(error));
});
