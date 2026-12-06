// The `yota` command. Each command is a thin layer over the core and the Hosts: it parses
// arguments, reads configuration and formats output.

import { parseArgs } from "node:util";
import { ConfigError, configFromEnv } from "@yotajs/core";
import { createHandler, startNodeHost } from "@yotajs/host-node";

const USAGE = `Usage: yota <command> [options]

Commands:
  serve    Run the Node Host, configured by YOTA_* environment variables.
           --port <port>   Port to listen on (default: YOTA_PORT, then PORT, then 3000)
           --host <host>   Address to listen on (default: YOTA_HOST, then 0.0.0.0)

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
    const handler = await createHandler(config);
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
