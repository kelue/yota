import { build } from "esbuild";
import { Miniflare } from "miniflare";

/**
 * Bundles a test Worker and starts it in workerd through Miniflare, with an empty in-memory R2
 * bucket bound as BUCKET.
 */
export async function startWorker(entry: URL): Promise<Miniflare> {
  const result = await build({
    entryPoints: [entry.pathname],
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2023",
    conditions: ["workerd", "worker", "browser"],
    write: false,
    logLevel: "warning",
  });
  const [bundle] = result.outputFiles;
  if (!bundle) throw new Error("esbuild produced no output");
  return new Miniflare({
    modules: true,
    script: bundle.text,
    compatibilityDate: "2026-07-01",
    r2Buckets: ["BUCKET"],
  });
}
