// The `yota` command. Each command is a thin layer over the core and the Hosts: it parses
// arguments, reads configuration and formats output.

import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { ConfigError, configFromEnv, type Platform, verifyUpdateCheck } from "@yotajs/core";
import { createHandler, startNodeHost } from "@yotajs/host-node";
import { publishCommand } from "./publish.ts";
import { historyCommand, pauseCommand, resumeCommand, rollbackCommand } from "./release-line.ts";

const USAGE = `Usage: yota <command> [options]

Commands:
  publish  Publish the app as a new Update and make it the Head of its Release line.
           Runs expo export, expo config and Expo's Runtime version resolution in the app
           directory, unless you pass what they'd produce. Settings come from
           yota.config.json (or --config), then YOTA_* variables, then these flags.
           --app <slug>                 The App (default: the only configured App)
           --channel <channel>          The Channel (default: the configured default Channel)
           --platform <ios|android|all> The Platforms to publish (default: all)
           --message <text>             What the Update is, for the history
           --git-commit <sha>           The commit it was built from (default: git rev-parse HEAD)
           --paused                     Publish it Paused, to check it before devices get it
           --export-dir <dir>           Use an existing expo export output
           --app-config <file>          Use this public app config JSON for extra.expoClient
           --runtime-version <version>  Use this Runtime version for every Platform
           --app-dir <dir>              The app directory (default: the current one)
           --config <file>              The config file (default: ./yota.config.json if present)
           --json                       Print the result as JSON

  pause    Pause a Release line: devices get nothing new and keep what they run.
           --reason <text>              Why, for the history
  resume   Resume a Paused Release line, offering its Head again.
  rollback Roll a Release line back, either to an earlier Update (by Republishing it) or
           to the Embedded update.
           --to <update-id>             The earlier Update to Republish
           --embedded                   Tell devices to run their Embedded update
           --message <text>             Why, for the history (with --to)
  history  List a Release line's Updates, newest first, with its Release state and Head.

           These four name the Release line with --runtime-version <version> (required),
           --app and --channel, and load settings like publish (--config, YOTA_*). Each
           takes --json.

  serve    Run the Node Host, configured by YOTA_* environment variables.
           --port <port>   Port to listen on (default: YOTA_PORT, then PORT, then 3000)
           --host <host>   Address to listen on (default: YOTA_HOST, then 0.0.0.0)

  verify   Run an Update check against a server as a device would, then check the
           signature and download every Asset to check its hash. Exits 1 on any mismatch.
           --url <url>                  The server, with its base path if it has one
           --app <slug>                 The App
           --platform <ios|android>     The device's Platform
           --runtime-version <version>  The device's Runtime version
           --channel <channel>          The device's Channel (default: the server's)
           --certificate <file>         The App's certificate (or public key) PEM. Without
                                        it, the check is unsigned
           --key-id <id>                The Key ID the device expects (default: the App slug)
           --current-update-id <id>     The Update the device runs
           --json                       Print the result as JSON

Configuration: docs/configuration.md
`;

type Env = Record<string, string | undefined>;

/** Runs the command and resolves with the exit code. */
export async function main(args: string[], env: Env): Promise<number> {
  const [command, ...rest] = args;
  if (command === "--help" || command === "-h" || command === "help") {
    process.stdout.write(USAGE);
    return 0;
  }
  if (command === "serve") return serve(rest, env);
  if (command === "publish") return publishCommand(rest, env, USAGE);
  if (command === "pause") return pauseCommand(rest, env, USAGE);
  if (command === "resume") return resumeCommand(rest, env, USAGE);
  if (command === "rollback") return rollbackCommand(rest, env, USAGE);
  if (command === "history") return historyCommand(rest, env, USAGE);
  if (command === "verify") return verify(rest);
  process.stderr.write(command ? `Unknown command: ${command}\n\n${USAGE}` : USAGE);
  return 2;
}

async function serve(args: string[], env: Env): Promise<number> {
  let flags: { port?: string; host?: string };
  try {
    flags = parseArgs({
      args,
      options: { port: { type: "string" }, host: { type: "string" } },
      strict: true,
    }).values;
  } catch (error) {
    process.stderr.write(`yota serve: ${(error as Error).message}\n\n${USAGE}`);
    return 2;
  }
  const port = Number(flags.port ?? env.YOTA_PORT ?? env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    process.stderr.write(`yota serve: the port must be a number from 0 to 65535\n`);
    return 2;
  }

  let host: Awaited<ReturnType<typeof startNodeHost>>;
  try {
    const config = configFromEnv(env);
    const handler = await createHandler(config, { env });
    host = await startNodeHost({
      handler,
      port,
      hostname: flags.host ?? env.YOTA_HOST ?? "0.0.0.0",
      ...(env.YOTA_PUBLIC_URL ? { publicUrl: env.YOTA_PUBLIC_URL } : {}),
    });
  } catch (error) {
    const message = error instanceof ConfigError ? error.message : (error as Error).message;
    process.stderr.write(`yota serve: ${message}\n`);
    return 1;
  }
  log({ level: "info", event: "listening", url: host.url });

  const signal = await new Promise<NodeJS.Signals>((resolve) => {
    process.once("SIGTERM", () => resolve("SIGTERM"));
    process.once("SIGINT", () => resolve("SIGINT"));
  });
  log({ level: "info", event: "stopping", signal });
  // A second signal while draining means stop now.
  const forceExit = () => process.exit(1);
  process.once("SIGTERM", forceExit);
  process.once("SIGINT", forceExit);
  await host.close();
  log({ level: "info", event: "stopped" });
  return 0;
}

function log(entry: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(entry)}\n`);
}

async function verify(args: string[]): Promise<number> {
  let flags: Record<string, string | boolean | undefined>;
  try {
    flags = parseArgs({
      args,
      options: {
        url: { type: "string" },
        app: { type: "string" },
        platform: { type: "string" },
        "runtime-version": { type: "string" },
        channel: { type: "string" },
        certificate: { type: "string" },
        "key-id": { type: "string" },
        "current-update-id": { type: "string" },
        json: { type: "boolean", default: false },
      },
      strict: true,
    }).values;
  } catch (error) {
    process.stderr.write(`yota verify: ${(error as Error).message}\n\n${USAGE}`);
    return 2;
  }
  const string = (name: string) =>
    typeof flags[name] === "string" ? (flags[name] as string) : undefined;
  const missing = ["url", "app", "platform", "runtime-version"].filter((name) => !string(name));
  if (missing.length > 0) {
    const list = missing.map((name) => `--${name}`).join(", ");
    process.stderr.write(`yota verify: missing ${list}\n\n${USAGE}`);
    return 2;
  }
  const platform = string("platform");
  if (platform !== "ios" && platform !== "android") {
    process.stderr.write(`yota verify: --platform must be ios or android\n\n${USAGE}`);
    return 2;
  }
  const app = string("app") as string;
  const runtimeVersion = string("runtime-version") as string;
  const channel = string("channel");
  const keyId = string("key-id") ?? app;
  const json = flags.json === true;
  const manifestUrl = `${(string("url") as string).replace(/\/+$/, "")}/${encodeURIComponent(app)}/manifest`;
  const device = `${app} on ${platform}, Runtime version ${runtimeVersion}, Channel ${channel ?? "(server default)"}`;

  const fail = (message: string): number => {
    if (json) process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    process.stderr.write(`✗ ${device}: ${message}\n`);
    return 1;
  };

  let certificate: string | undefined;
  const certificateFile = string("certificate");
  if (certificateFile !== undefined) {
    try {
      certificate = await readFile(certificateFile, "utf8");
    } catch (error) {
      return fail(
        `can't read ${certificateFile}: ${(error as NodeJS.ErrnoException).code ?? "error"}`,
      );
    }
  }

  let result: Awaited<ReturnType<typeof verifyUpdateCheck>>;
  try {
    result = await verifyUpdateCheck({
      url: manifestUrl,
      platform: platform as Platform,
      runtimeVersion,
      ...(channel === undefined ? {} : { channel }),
      ...(string("current-update-id")
        ? { currentUpdateId: string("current-update-id") as string }
        : {}),
      ...(certificate === undefined ? {} : { codeSigning: { certificate, keyId } }),
    });
  } catch (error) {
    // A failed Asset download is a VerificationError that names the Asset. fetch reports an
    // unreachable server as a TypeError, "fetch failed", with the reason in `cause`: that is the
    // Update check itself.
    if (!(error instanceof TypeError)) return fail((error as Error).message);
    const cause = error.cause as Error | undefined;
    const reason = cause?.message ? `${error.message}: ${cause.message}` : error.message;
    return fail(`couldn't reach ${manifestUrl}: ${reason}`);
  }

  const signed = certificate !== undefined;
  const signedLine = signed
    ? `  signed with Key ID "${keyId}", verified against ${certificateFile}`
    : "  unsigned: pass --certificate to check the signature as a device with code signing would";
  if (result.type === "manifest") {
    const { manifest, downloads } = result;
    const bytes = downloads.reduce((total, download) => total + download.size, 0);
    if (json) {
      report({
        ok: true,
        outcome: "manifest",
        updateId: manifest.id,
        createdAt: manifest.createdAt,
        signed,
        ...(signed ? { keyId } : {}),
        assets: { count: downloads.length, bytes },
      });
    } else {
      process.stdout.write(
        `✓ ${device}: Update ${manifest.id} (created ${manifest.createdAt})\n${signedLine}\n` +
          `  ${downloads.length} Assets, ${bytes} bytes, downloaded and verified\n`,
      );
    }
    return 0;
  }

  const { directive } = result;
  const commitTime = directive.parameters?.commitTime;
  if (json) {
    report({
      ok: true,
      outcome: directive.type,
      ...(typeof commitTime === "string" ? { commitTime } : {}),
      signed,
      ...(signed ? { keyId } : {}),
    });
  } else {
    const answer =
      directive.type === "noUpdateAvailable"
        ? "no update available"
        : directive.type === "rollBackToEmbedded"
          ? `roll back to the Embedded update (commit time ${String(commitTime)})`
          : `Directive ${directive.type}`;
    process.stdout.write(`✓ ${device}: ${answer}\n${signedLine}\n`);
  }
  return 0;
}

function report(result: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
