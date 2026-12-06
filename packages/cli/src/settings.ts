// What every command that touches a Store shares: loading the configuration the same way, and
// picking the App it acts on.

import { access, readFile } from "node:fs/promises";
import {
  ConfigError,
  configOverridesFromEnv,
  type ReleaseState,
  validateConfig,
  type YotaConfig,
} from "@yotajs/core";

type Env = Record<string, string | undefined>;

/** A failure the operator can act on, reported without a stack trace. */
export class CommandError extends Error {}

/**
 * The config file (`--config`, or ./yota.config.json when it exists), then `YOTA_*` variables,
 * each laid over the one before. Each command applies its flags on top.
 */
export async function loadConfig(file: string | undefined, env: Env): Promise<YotaConfig> {
  let fromFile: unknown = {};
  const path = file ?? "yota.config.json";
  const exists = await access(path).then(
    () => true,
    () => false,
  );
  if (file !== undefined && !exists) throw new CommandError(`No config file at ${file}`);
  if (exists) {
    try {
      fromFile = JSON.parse(await readFile(path, "utf8"));
    } catch (error) {
      throw new CommandError(`Can't read ${path}: ${(error as Error).message}`);
    }
  }
  try {
    return validateConfig(merge(fromFile, configOverridesFromEnv(env)));
  } catch (error) {
    if (error instanceof ConfigError) {
      throw new CommandError(
        `${error.message}\nSet it in ${exists ? path : "yota.config.json"} or with YOTA_* variables (docs/configuration.md)`,
      );
    }
    throw error;
  }
}

/** `--app`, or the only configured App. It must be one of the configured Apps. */
export function chooseApp(config: YotaConfig, flag: string | undefined): string {
  const slugs = Object.keys(config.apps);
  const app = flag ?? (slugs.length === 1 ? slugs[0] : undefined);
  if (app === undefined) {
    throw new CommandError(`Pass --app: the configuration lists ${slugs.join(", ")}`);
  }
  if (!slugs.includes(app)) {
    throw new CommandError(
      `"${app}" isn't one of the configured Apps (${slugs.join(", ")}). Add it to YOTA_APPS or the config file`,
    );
  }
  return app;
}

/** Objects merge key by key; anything else in `over` replaces what's in `under`. */
function merge(under: unknown, over: unknown): unknown {
  if (!isObject(under) || !isObject(over)) return over === undefined ? under : over;
  const merged: Record<string, unknown> = { ...under };
  for (const [key, value] of Object.entries(over)) merged[key] = merge(under[key], value);
  return merged;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function describeState(state: ReleaseState | undefined): string {
  if (state === undefined) return "nothing published";
  if (state.status === "live") return `Live, Head ${state.head}`;
  if (state.status === "paused") {
    return `Paused since ${state.pausedAt}, Head ${state.head}${state.reason ? ` (${state.reason})` : ""}`;
  }
  return `Rolled back to embedded at ${state.commitTime}`;
}
