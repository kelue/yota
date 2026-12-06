// The Lambda Host: a thin adapter from Lambda's HTTP events to the core handler (ADR 0002). It
// answers API Gateway HTTP API events (payload format 2.0) and Lambda Function URL events, which
// share that format, and keeps Updates in an S3-compatible Store.

import {
  type AppConfig,
  configFromEnv,
  createServer,
  type Handler,
  type LogEntry,
} from "@yotajs/core";
import { createS3Store, s3SettingsFromEnv } from "@yotajs/store-s3";
import { readKeysSecret } from "./secrets.ts";

type Env = Record<string, string | undefined>;

/** An API Gateway HTTP API (payload format 2.0) or Lambda Function URL event. */
export interface LambdaHttpEvent {
  version: string;
  rawPath: string;
  rawQueryString?: string;
  /** Header names in lowercase. A repeated header's values are joined with commas. */
  headers?: Record<string, string | undefined>;
  requestContext: {
    domainName?: string;
    http: { method: string; path?: string };
    [field: string]: unknown;
  };
  [field: string]: unknown;
}

/** The response Lambda hands back to API Gateway or the Function URL. */
export interface LambdaHttpResult {
  statusCode: number;
  headers?: Record<string, string>;
  body: string;
  isBase64Encoded: boolean;
}

/** A log line from the Host itself, beside the core's. */
export interface LambdaHostLogEntry {
  level: "error";
  event: "startupError" | "unhandledError";
  message: string;
}

export interface LambdaHostOptions {
  /** Where the configuration and AWS credentials come from. Defaults to `process.env`. */
  env?: Env;
  /** How to call S3 and Secrets Manager. Defaults to the global `fetch`. */
  fetch?: (request: Request) => Promise<Response>;
  /** Receives every log line. Defaults to one JSON line each, which CloudWatch keeps. */
  logger?: (entry: LogEntry | LambdaHostLogEntry) => void;
}

/**
 * Builds the Lambda handler. It reads the configuration on the first invocation and keeps the
 * result for the life of the container. A start that fails is logged, answered with a 500 and
 * tried again on the next invocation.
 */
export function createLambdaHandler(
  options: LambdaHostOptions = {},
): (event: LambdaHttpEvent) => Promise<LambdaHttpResult> {
  const env = options.env ?? process.env;
  const log = options.logger ?? consoleLogger;
  let starting: Promise<{ handler: Handler; origin: string | undefined }> | undefined;

  return async (event) => {
    let started: Awaited<NonNullable<typeof starting>>;
    try {
      starting ??= start(env, options, log);
      started = await starting;
    } catch (error) {
      starting = undefined;
      log({ level: "error", event: "startupError", message: (error as Error).message });
      return internalError();
    }
    try {
      return await toResult(await started.handler(toRequest(event, started.origin)));
    } catch (error) {
      // The details stay in the log; the client only learns that something went wrong.
      log({ level: "error", event: "unhandledError", message: (error as Error).message });
      return internalError();
    }
  };
}

/** The handler for a deployment configured by `process.env`, for Lambda's `index.handler`. */
export const handler = createLambdaHandler();

async function start(
  env: Env,
  options: LambdaHostOptions,
  log: (entry: LogEntry | LambdaHostLogEntry) => void,
): Promise<{ handler: Handler; origin: string | undefined }> {
  const config = configFromEnv(env);
  if (config.store.kind !== "s3") {
    throw new Error(
      "The Lambda Host keeps Updates in an S3-compatible Store: set YOTA_STORE=s3 and YOTA_STORE_BUCKET",
    );
  }
  const aws = s3SettingsFromEnv(env);
  const send = options.fetch ?? ((request: Request) => fetch(request));
  const { kind: _, ...storeSettings } = config.store;
  const store = createS3Store({ ...aws, ...storeSettings, fetch: send });

  // Keys from the secret, if there is one. Entries for Apps this deployment doesn't serve are
  // ignored, so one secret can hold the keys of several deployments.
  const secretId = env.YOTA_KEYS_SECRET_ID?.trim();
  const secretKeys = secretId
    ? await readKeysSecret({ secretId, credentials: aws.credentials, env, fetch: send })
    : {};

  const apps: Record<string, AppConfig> = {};
  for (const [slug, settings] of Object.entries(config.apps)) {
    const app: AppConfig = {};
    if (settings.keyId !== undefined) app.keyId = settings.keyId;
    const fromSecret = Object.hasOwn(secretKeys, slug) ? secretKeys[slug] : undefined;
    const variable = `YOTA_APP_${slug.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_PRIVATE_KEY`;
    if (settings.privateKey && "file" in settings.privateKey) {
      throw new Error(
        `App "${slug}" has a key file, which the Lambda Host doesn't read: put the PEM in ${variable} or in the YOTA_KEYS_SECRET_ID secret`,
      );
    }
    if (settings.privateKey && fromSecret !== undefined) {
      throw new Error(
        `App "${slug}" has a key both in ${variable} and in the secret ${secretId}; keep one`,
      );
    }
    const pem = fromSecret ?? settings.privateKey?.pem;
    if (pem !== undefined) app.privateKey = pem;
    apps[slug] = app;
  }

  const publicUrl = env.YOTA_PUBLIC_URL?.trim();
  return {
    handler: createServer({
      store,
      apps,
      defaultChannel: config.defaultChannel,
      basePath: config.basePath,
      assetDelivery: config.assetDelivery,
      logger: log,
    }),
    origin: publicUrl ? new URL(publicUrl).origin : undefined,
  };
}

/** The core answers GET and HEAD only, so a request body never matters and isn't passed on. */
function toRequest(event: LambdaHttpEvent, origin: string | undefined): Request {
  if (event.version !== "2.0") {
    throw new Error(
      `The Lambda Host takes payload format version 2.0 events (API Gateway HTTP API or a Function URL), not ${event.version}`,
    );
  }
  const headers = new Headers();
  for (const [name, value] of Object.entries(event.headers ?? {})) {
    if (value !== undefined) headers.set(name, value);
  }

  const host = event.requestContext.domainName ?? headers.get("host") ?? "localhost";
  const base = origin ?? `${headers.get("x-forwarded-proto") ?? "https"}://${host}`;
  const query = event.rawQueryString ? `?${event.rawQueryString}` : "";
  return new Request(`${base}${event.rawPath}${query}`, {
    method: event.requestContext.http.method,
    headers,
  });
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Sends a body as text when it's valid UTF-8, and base64-encoded otherwise. The content type
 * can't decide it: a Hermes bundle is `application/javascript` but binary bytecode. A byte order
 * mark stays in the text, so the bytes devices hash are the bytes stored.
 */
async function toResult(response: Response): Promise<LambdaHttpResult> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });
  const bytes = new Uint8Array(await response.arrayBuffer());
  let body: string;
  let isBase64Encoded = false;
  try {
    body = utf8.decode(bytes);
  } catch {
    body = Buffer.from(bytes).toString("base64");
    isBase64Encoded = true;
  }
  return {
    statusCode: response.status,
    headers,
    body,
    isBase64Encoded,
  };
}

function internalError(): LambdaHttpResult {
  return {
    statusCode: 500,
    headers: { "content-type": "text/plain" },
    body: "Internal server error",
    isBase64Encoded: false,
  };
}

function consoleLogger(entry: LogEntry | LambdaHostLogEntry): void {
  if (entry.level === "error") console.error(JSON.stringify(entry));
  else console.log(JSON.stringify(entry));
}
