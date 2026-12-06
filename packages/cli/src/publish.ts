// `yota publish`: export the app (or take an existing export), resolve each Platform's Runtime
// version and the public app config with Expo's own tools, and publish one Update per Runtime
// version through the core Publisher.

import { execFile } from "node:child_process";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import {
  ConfigError,
  configOverridesFromEnv,
  type ExportReader,
  type Platform,
  type PublishResult,
  publish,
  type ReleaseState,
  validateConfig,
  type YotaConfig,
} from "@yotajs/core";
import { openStore } from "@yotajs/host-node";

const exec = promisify(execFile);

type Env = Record<string, string | undefined>;

/** A failure the operator can act on, reported without a stack trace. */
class PublishError extends Error {}

export async function publishCommand(args: string[], env: Env, usage: string): Promise<number> {
  let flags: Record<string, string | boolean | undefined>;
  try {
    flags = parseArgs({
      args,
      options: {
        app: { type: "string" },
        channel: { type: "string" },
        platform: { type: "string" },
        message: { type: "string" },
        "git-commit": { type: "string" },
        paused: { type: "boolean", default: false },
        "export-dir": { type: "string" },
        "app-dir": { type: "string" },
        "app-config": { type: "string" },
        "runtime-version": { type: "string" },
        config: { type: "string" },
        json: { type: "boolean", default: false },
      },
      strict: true,
    }).values;
  } catch (error) {
    process.stderr.write(`yota publish: ${(error as Error).message}\n\n${usage}`);
    return 2;
  }
  const string = (name: string) =>
    typeof flags[name] === "string" ? (flags[name] as string) : undefined;
  const json = flags.json === true;
  const platformFlag = string("platform") ?? "all";
  if (!["ios", "android", "all"].includes(platformFlag)) {
    process.stderr.write(`yota publish: --platform must be ios, android or all\n\n${usage}`);
    return 2;
  }

  let exportDir: string | undefined;
  let temporaryExport: string | undefined;
  try {
    const config = await loadConfig(string("config"), env);
    const slugs = Object.keys(config.apps);
    const app = string("app") ?? (slugs.length === 1 ? slugs[0] : undefined);
    if (app === undefined) {
      throw new PublishError(`Pass --app: the configuration lists ${slugs.join(", ")}`);
    }
    if (!slugs.includes(app)) {
      throw new PublishError(
        `"${app}" isn't one of the configured Apps (${slugs.join(", ")}). Add it to YOTA_APPS or the config file`,
      );
    }
    const channel = string("channel") ?? config.defaultChannel;
    const appDir = resolve(string("app-dir") ?? process.cwd());
    const requested: Platform[] =
      platformFlag === "all" ? ["ios", "android"] : [platformFlag as Platform];

    exportDir = string("export-dir");
    if (exportDir === undefined) {
      temporaryExport = await mkdtemp(join(tmpdir(), "yota-export-"));
      exportDir = temporaryExport;
      await npx(["expo", "export", "--output-dir", exportDir, "--platform", platformFlag], appDir);
    }
    const reader = exportReader(exportDir);
    const platforms = await exportedPlatforms(reader, requested);

    const expoClient = await appConfig(string("app-config"), appDir);
    const byRuntimeVersion = new Map<string, Platform[]>();
    for (const platform of platforms) {
      const runtimeVersion =
        string("runtime-version") ?? (await resolveRuntimeVersion(platform, appDir));
      byRuntimeVersion.set(runtimeVersion, [
        ...(byRuntimeVersion.get(runtimeVersion) ?? []),
        platform,
      ]);
    }
    const gitCommit = string("git-commit") ?? (await detectGitCommit(appDir));
    const message = string("message");

    const store = openStore(config.store);
    const results: PublishResult[] = [];
    for (const [runtimeVersion, group] of byRuntimeVersion) {
      results.push(
        await publish({
          store,
          releaseLine: { app, channel, runtimeVersion },
          expoExport: reader,
          platforms: group,
          expoClient,
          paused: flags.paused === true,
          ...(message === undefined ? {} : { message }),
          ...(gitCommit === undefined ? {} : { gitCommit }),
        }),
      );
    }
    report(results, json);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (json) process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    process.stderr.write(`yota publish: ${message}\n`);
    return 1;
  } finally {
    if (temporaryExport) await rm(temporaryExport, { recursive: true, force: true });
  }
}

/** The config file, then `YOTA_*` variables, each laid over the one before. */
async function loadConfig(file: string | undefined, env: Env): Promise<YotaConfig> {
  let fromFile: unknown = {};
  const path = file ?? "yota.config.json";
  const exists = await access(path).then(
    () => true,
    () => false,
  );
  if (file !== undefined && !exists) throw new PublishError(`No config file at ${file}`);
  if (exists) {
    try {
      fromFile = JSON.parse(await readFile(path, "utf8"));
    } catch (error) {
      throw new PublishError(`Can't read ${path}: ${(error as Error).message}`);
    }
  }
  try {
    return validateConfig(merge(fromFile, configOverridesFromEnv(env)));
  } catch (error) {
    if (error instanceof ConfigError) {
      throw new PublishError(
        `${error.message}\nSet it in ${exists ? path : "yota.config.json"} or with YOTA_* variables (docs/configuration.md)`,
      );
    }
    throw error;
  }
}

/** Objects merge key by key; anything else in `over` replaces what's in `under`. */
function merge(under: unknown, over: unknown): unknown {
  if (!isObject(under) || !isObject(over)) return over === undefined ? under : over;
  const merged: Record<string, unknown> = { ...under };
  for (const [key, value] of Object.entries(over)) merged[key] = merge(under[key], value);
  return merged;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exportReader(dir: string): ExportReader {
  return {
    async readFile(path) {
      return new Uint8Array(await readFile(join(dir, path)));
    },
  };
}

async function exportedPlatforms(reader: ExportReader, requested: Platform[]): Promise<Platform[]> {
  let metadata: { fileMetadata?: Record<string, unknown> };
  try {
    metadata = JSON.parse(new TextDecoder().decode(await reader.readFile("metadata.json")));
  } catch (error) {
    throw new PublishError(`The export has no readable metadata.json: ${(error as Error).message}`);
  }
  const available = requested.filter((platform) => metadata.fileMetadata?.[platform] !== undefined);
  if (available.length === 0) {
    throw new PublishError(`The export has no bundle for ${requested.join(" or ")}`);
  }
  return available;
}

async function appConfig(
  file: string | undefined,
  appDir: string,
): Promise<Record<string, unknown>> {
  const text =
    file !== undefined
      ? await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
          throw new PublishError(
            `Can't read the app config ${file}: ${error.code ?? error.message}`,
          );
        })
      : await npx(["expo", "config", "--type", "public", "--json"], appDir);
  try {
    const parsed = JSON.parse(text);
    if (!isObject(parsed)) throw new Error("not an object");
    return parsed;
  } catch {
    throw new PublishError(
      `The public app config isn't a JSON object (${file ?? "from expo config"}). Pass --app-config <file>`,
    );
  }
}

/** Expo's own resolution, runtime version policies included. */
async function resolveRuntimeVersion(platform: Platform, appDir: string): Promise<string> {
  const output = await npx(
    ["expo-updates", "runtimeversion:resolve", "--platform", platform],
    appDir,
  );
  try {
    const { runtimeVersion } = JSON.parse(output) as { runtimeVersion?: unknown };
    if (typeof runtimeVersion !== "string" || runtimeVersion === "") throw new Error("missing");
    return runtimeVersion;
  } catch {
    throw new PublishError(
      `Couldn't read the ${platform} Runtime version from expo-updates runtimeversion:resolve. Set runtimeVersion in the app config, or pass --runtime-version`,
    );
  }
}

async function detectGitCommit(appDir: string): Promise<string | undefined> {
  try {
    const { stdout } = await exec("git", ["rev-parse", "HEAD"], { cwd: appDir });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Runs an Expo CLI command in the app directory, non-interactively. */
async function npx(args: string[], appDir: string): Promise<string> {
  try {
    const { stdout } = await exec("npx", args, {
      cwd: appDir,
      env: { ...process.env, CI: "1" },
      maxBuffer: 64 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    const stderr = String((error as { stderr?: unknown }).stderr ?? "").trim();
    const tail = stderr.split("\n").slice(-20).join("\n");
    throw new PublishError(`npx ${args.slice(0, 2).join(" ")} failed${tail ? `:\n${tail}` : ""}`);
  }
}

function report(results: PublishResult[], json: boolean): void {
  if (json) {
    const updates = results.map((result) => ({
      updateId: result.update.id,
      createdAt: result.update.createdAt,
      platforms: result.update.platforms,
      releaseLine: result.releaseLine,
      releaseState: result.releaseState,
      previousReleaseState: result.previousReleaseState ?? null,
      pauseLifted: result.pauseLifted,
    }));
    process.stdout.write(`${JSON.stringify({ ok: true, updates })}\n`);
    return;
  }
  for (const result of results) {
    const { app, channel, runtimeVersion } = result.releaseLine;
    const lines = [
      `✓ Published Update ${result.update.id} (${result.update.platforms.join(", ")})`,
      `  Release line: App ${app}, Channel ${channel}, Runtime version ${runtimeVersion}`,
      `  Before: ${describeState(result.previousReleaseState)}`,
      `  Now: ${describeState(result.releaseState)}`,
    ];
    if (result.pauseLifted) {
      lines.push("  The pause was lifted: the line was Paused and this publish made it Live.");
    }
    process.stdout.write(`${lines.join("\n")}\n`);
  }
}

function describeState(state: ReleaseState | undefined): string {
  if (state === undefined) return "nothing published";
  if (state.status === "live") return `Live, Head ${state.head}`;
  if (state.status === "paused") {
    return `Paused, Head ${state.head}${state.reason ? ` (${state.reason})` : ""}`;
  }
  return `Rolled back to embedded at ${state.commitTime}`;
}
