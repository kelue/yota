/**
 * Forwards http://localhost:8787 to a yota server somewhere else, such as the Lambda Host in
 * LocalStack, so the e2e app (built against http://localhost:8787) reaches it without a rebuild.
 * It stands where a CDN would: requests and responses pass through unchanged apart from the
 * Host header.
 *
 *   node e2e/forward.ts --to <server url> [--port 8787]
 */
import { createServer } from "node:http";
import { parseArgs } from "node:util";

const { values: args } = parseArgs({
  options: { to: { type: "string" }, port: { type: "string", default: "8787" } },
});
if (!args.to) {
  console.error("Usage: node e2e/forward.ts --to <server url> [--port 8787]");
  process.exit(2);
}
const target = new URL(args.to);

// Hop-by-hop headers, and the ones fetch sets itself.
const SKIP_REQUEST = new Set(["host", "connection", "keep-alive", "transfer-encoding"]);
// fetch decodes compressed bodies, so the original encoding and length no longer apply.
const SKIP_RESPONSE = new Set([
  "connection",
  "content-encoding",
  "content-length",
  "transfer-encoding",
]);

const server = createServer(async (req, res) => {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || SKIP_REQUEST.has(name)) continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  }
  try {
    // Devices only send GET, so there's no request body to pass on.
    const response = await fetch(new URL(req.url ?? "/", target), {
      method: req.method ?? "GET",
      headers,
    });
    const body = Buffer.from(await response.arrayBuffer());
    const outgoing: Record<string, string> = {};
    response.headers.forEach((value, name) => {
      if (!SKIP_RESPONSE.has(name)) outgoing[name] = value;
    });
    res.writeHead(response.status, outgoing).end(body);
    const platform = req.headers["expo-platform"] ?? "-";
    const current = req.headers["expo-current-update-id"] ?? "-";
    const path = (req.url ?? "/").split("?")[0];
    console.log(`${req.method} ${path} ${response.status} platform=${platform} current=${current}`);
  } catch (error) {
    console.error(error);
    res.writeHead(502).end();
  }
});

server.listen(Number(args.port), () => {
  console.log(`forwarding http://localhost:${args.port} to ${target.origin}`);
});
