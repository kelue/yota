// `yota pause`, `resume`, `rollback` and `history`: thin layers over the Publisher's Release
// line operations. Each names the Release line by App, Channel and Runtime version.

import { parseArgs } from "node:util";
import {
  history,
  pause,
  type ReleaseLine,
  type ReleaseStateChange,
  resume,
  rollBackToEmbedded,
  rollBackToUpdate,
  type Store,
} from "@yotajs/core";
import { openStore } from "@yotajs/host-node";
import { chooseApp, describeState, loadConfig } from "./settings.ts";

type Env = Record<string, string | undefined>;
type Flags = Record<string, string | boolean | undefined>;

const LINE_OPTIONS = {
  app: { type: "string" },
  channel: { type: "string" },
  "runtime-version": { type: "string" },
  config: { type: "string" },
  json: { type: "boolean", default: false },
} as const;

/** Thrown for a misused command: exit 2 with usage. */
class UsageError extends Error {}

type Action = (target: {
  store: Store;
  releaseLine: ReleaseLine;
  flags: Flags;
  json: boolean;
}) => Promise<void>;

/** Parses the Release line options plus the command's own, then runs it with exit codes. */
async function runLineCommand(
  name: string,
  args: string[],
  env: Env,
  usage: string,
  extraOptions: Record<string, { type: "string" | "boolean"; default?: boolean }>,
  action: Action,
  check: (flags: Flags) => void = () => {},
): Promise<number> {
  let flags: Flags;
  try {
    flags = parseArgs({ args, options: { ...LINE_OPTIONS, ...extraOptions }, strict: true }).values;
    if (typeof flags["runtime-version"] !== "string") {
      throw new UsageError(
        "missing --runtime-version: a Release line is an App, a Channel and a Runtime version",
      );
    }
    check(flags);
  } catch (error) {
    process.stderr.write(`yota ${name}: ${(error as Error).message}\n\n${usage}`);
    return 2;
  }
  const json = flags.json === true;
  try {
    const config = await loadConfig(stringFlag(flags, "config"), env);
    const releaseLine: ReleaseLine = {
      app: chooseApp(config, stringFlag(flags, "app")),
      channel: stringFlag(flags, "channel") ?? config.defaultChannel,
      runtimeVersion: flags["runtime-version"] as string,
    };
    await action({ store: openStore(config.store, env), releaseLine, flags, json });
    return 0;
  } catch (error) {
    // Errors from the Publisher already name the Release line and its current state.
    const message = error instanceof Error ? error.message : String(error);
    if (json) process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    process.stderr.write(`yota ${name}: ${message}\n`);
    return 1;
  }
}

function stringFlag(flags: Flags, name: string): string | undefined {
  return typeof flags[name] === "string" ? (flags[name] as string) : undefined;
}

function lineName({ app, channel, runtimeVersion }: ReleaseLine): string {
  return `App ${app}, Channel ${channel}, Runtime version ${runtimeVersion}`;
}

function printChange(
  change: ReleaseStateChange & { changed?: boolean },
  json: boolean,
  extra = {},
): void {
  if (json) {
    process.stdout.write(
      `${JSON.stringify({
        ok: true,
        ...(change.changed === undefined ? {} : { changed: change.changed }),
        ...extra,
        releaseLine: change.releaseLine,
        releaseState: change.releaseState,
        previousReleaseState: change.previousReleaseState ?? null,
      })}\n`,
    );
  }
}

export function pauseCommand(args: string[], env: Env, usage: string): Promise<number> {
  return runLineCommand(
    "pause",
    args,
    env,
    usage,
    { reason: { type: "string" } },
    async (target) => {
      const reason = stringFlag(target.flags, "reason");
      const result = await pause({
        store: target.store,
        releaseLine: target.releaseLine,
        ...(reason === undefined ? {} : { reason }),
      });
      printChange(result, target.json);
      if (!target.json) {
        process.stdout.write(
          result.changed
            ? `✓ Paused ${lineName(result.releaseLine)}: devices get nothing new.\n  Now: ${describeState(result.releaseState)}\n`
            : `The line is already Paused; nothing changed.\n  Now: ${describeState(result.releaseState)}\n`,
        );
      }
    },
  );
}

export function resumeCommand(args: string[], env: Env, usage: string): Promise<number> {
  return runLineCommand("resume", args, env, usage, {}, async (target) => {
    const result = await resume({ store: target.store, releaseLine: target.releaseLine });
    printChange(result, target.json);
    if (!target.json) {
      process.stdout.write(
        result.changed
          ? `✓ Resumed ${lineName(result.releaseLine)}: devices get the Head again.\n  Now: ${describeState(result.releaseState)}\n`
          : `The line is already Live; nothing changed.\n  Now: ${describeState(result.releaseState)}\n`,
      );
    }
  });
}

export function rollbackCommand(args: string[], env: Env, usage: string): Promise<number> {
  return runLineCommand(
    "rollback",
    args,
    env,
    usage,
    {
      to: { type: "string" },
      embedded: { type: "boolean", default: false },
      message: { type: "string" },
    },
    async (target) => {
      const to = stringFlag(target.flags, "to");
      if (to !== undefined) {
        const message = stringFlag(target.flags, "message");
        const result = await rollBackToUpdate({
          store: target.store,
          releaseLine: target.releaseLine,
          updateId: to,
          ...(message === undefined ? {} : { message }),
        });
        printChange(result, target.json, { update: result.update });
        if (!target.json) {
          process.stdout.write(
            `✓ Rolled back ${lineName(result.releaseLine)} to Update ${to} by Republishing it as Update ${result.update.id}\n` +
              `  Before: ${describeState(result.previousReleaseState)}\n  Now: ${describeState(result.releaseState)}\n`,
          );
        }
        return;
      }
      const result = await rollBackToEmbedded({
        store: target.store,
        releaseLine: target.releaseLine,
      });
      printChange(result, target.json);
      if (!target.json) {
        process.stdout.write(
          `✓ Rolled back ${lineName(result.releaseLine)} to the Embedded update: devices discard downloaded Updates.\n` +
            `  Before: ${describeState(result.previousReleaseState)}\n  Now: ${describeState(result.releaseState)}\n`,
        );
      }
    },
    (flags) => {
      const to = typeof flags.to === "string";
      if (to === (flags.embedded === true)) {
        throw new UsageError("pass exactly one of --to <update-id> and --embedded");
      }
    },
  );
}

export function historyCommand(args: string[], env: Env, usage: string): Promise<number> {
  return runLineCommand("history", args, env, usage, {}, async (target) => {
    const result = await history({ store: target.store, releaseLine: target.releaseLine });
    if (target.json) {
      process.stdout.write(
        `${JSON.stringify({
          ok: true,
          releaseLine: result.releaseLine,
          releaseState: result.releaseState ?? null,
          updates: result.updates,
        })}\n`,
      );
      return;
    }
    const lines = [
      `${lineName(result.releaseLine)}`,
      `  Now: ${describeState(result.releaseState)}`,
    ];
    if (result.updates.length === 0) {
      lines.push("  Nothing has been published to this Release line.");
    }
    const head =
      result.releaseState && "head" in result.releaseState ? result.releaseState.head : undefined;
    for (const update of result.updates) {
      const details = [
        update.createdAt,
        update.platforms.join("+"),
        update.message ? `"${update.message}"` : undefined,
        update.gitCommit ? `commit ${update.gitCommit.slice(0, 12)}` : undefined,
        update.republishedFrom ? `Republish of ${update.republishedFrom}` : undefined,
      ].filter(Boolean);
      lines.push(`  ${update.id}${update.id === head ? "  (Head)" : ""}  ${details.join("  ")}`);
    }
    process.stdout.write(`${lines.join("\n")}\n`);
  });
}
