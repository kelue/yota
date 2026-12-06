// The image's healthcheck: GET {base}/healthz on the port `yota serve` listens on, as configured
// by YOTA_PORT (or PORT) and YOTA_BASE_PATH. Exits 0 when the server answers 200.

const port = process.env.YOTA_PORT || process.env.PORT || "3000";
const base = (process.env.YOTA_BASE_PATH || "").replace(/^\/+|\/+$/g, "");
const url = `http://127.0.0.1:${port}${base ? `/${base}` : ""}/healthz`;

try {
  const response = await fetch(url, { signal: AbortSignal.timeout(4000) });
  process.exit(response.ok ? 0 : 1);
} catch {
  process.exit(1);
}
