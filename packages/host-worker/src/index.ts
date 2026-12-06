// The Worker Host: the core handler as a Cloudflare Worker (ADR 0002). Requests are already web
// `Request`s, so the Host's job is turning the Worker's environment into a running server:
// configuration from vars, keys from secrets, and the Store from an R2 binding or S3 credentials.

import {
  type AppConfig,
  configFromEnv,
  createServer,
  type Handler,
  type LogEntry,
  type Store,
  type YotaConfig,
} from "@yotajs/core";
import { createR2Store, type R2BucketLike } from "@yotajs/store-r2";
import { createS3Store, s3SettingsFromEnv } from "@yotajs/store-s3";

/** A log line from the Host itself, beside the core's. */
export interface WorkerHostLogEntry {
  level: "error";
  event: "startupError" | "unhandledError";
  message: string;
}

export interface WorkerHostOptions {
  /** Receives every log line. Defaults to one JSON line each, which Workers Logs keeps. */
  logger?: (entry: LogEntry | WorkerHostLogEntry) => void;
}

/** A Worker's environment: vars and secrets as strings, bindings as objects. */
export type WorkerEnv = Record<string, unknown>;

export interface YotaWorker {
  fetch(request: Request, env: WorkerEnv): Promise<Response>;
}

/**
 * Builds the Worker. It reads its environment on the first request and keeps the server for the
 * life of the isolate. A start that fails is logged, answered with a 500 and tried again on the
 * next request.
 */
export function createWorker(options: WorkerHostOptions = {}): YotaWorker {
  const log = options.logger ?? consoleLogger;
  const started = new WeakMap<object, Promise<Handler>>();

  return {
    async fetch(request, env) {
      let handler: Handler;
      try {
        let starting = started.get(env);
        if (!starting) {
          starting = start(env, log);
          started.set(env, starting);
        }
        handler = await starting;
      } catch (error) {
        started.delete(env);
        log({ level: "error", event: "startupError", message: (error as Error).message });
        return internalError();
      }
      try {
        return await handler(request);
      } catch (error) {
        // The details stay in the log; the client only learns that something went wrong.
        log({ level: "error", event: "unhandledError", message: (error as Error).message });
        return internalError();
      }
    },
  };
}

/** The Worker, configured by its vars, secrets and bindings. Point Wrangler's `main` here. */
export default createWorker();

async function start(
  env: WorkerEnv,
  log: (entry: LogEntry | WorkerHostLogEntry) => void,
): Promise<Handler> {
  const strings: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (typeof value === "string") strings[name] = value;
  }
  const config = configFromEnv(strings);

  const apps: Record<string, AppConfig> = {};
  for (const [slug, settings] of Object.entries(config.apps)) {
    const app: AppConfig = {};
    if (settings.keyId !== undefined) app.keyId = settings.keyId;
    if (settings.privateKey && "file" in settings.privateKey) {
      const variable = `YOTA_APP_${slug.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_PRIVATE_KEY`;
      throw new Error(
        `App "${slug}" has a key file, which a Worker can't read: set the PEM as the secret ${variable}`,
      );
    }
    if (settings.privateKey) app.privateKey = settings.privateKey.pem;
    apps[slug] = app;
  }

  return createServer({
    store: openStore(config.store, env, strings),
    apps,
    defaultChannel: config.defaultChannel,
    basePath: config.basePath,
    assetDelivery: config.assetDelivery,
    logger: log,
  });
}

function openStore(
  settings: YotaConfig["store"],
  env: WorkerEnv,
  strings: Record<string, string>,
): Store {
  switch (settings.kind) {
    case "r2": {
      const bucket = env[settings.binding];
      if (typeof bucket !== "object" || bucket === null || !("put" in bucket)) {
        throw new Error(
          `The R2 binding ${settings.binding} isn't bound: add it to r2_buckets in the Wrangler config`,
        );
      }
      return createR2Store({
        bucket: bucket as R2BucketLike,
        ...(settings.prefix === undefined ? {} : { prefix: settings.prefix }),
      });
    }
    case "s3": {
      const { kind: _, ...options } = settings;
      return createS3Store({ ...s3SettingsFromEnv(strings), ...options });
    }
    case "fs":
      throw new Error("A Worker has no disk: set YOTA_STORE=r2 for an R2 binding, or s3");
  }
}

function internalError(): Response {
  return new Response("Internal server error", {
    status: 500,
    headers: { "content-type": "text/plain" },
  });
}

function consoleLogger(entry: LogEntry | WorkerHostLogEntry): void {
  if (entry.level === "error") console.error(JSON.stringify(entry));
  else console.log(JSON.stringify(entry));
}
