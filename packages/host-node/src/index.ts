// The Node Host: a thin adapter from node:http to the core handler (ADR 0002), plus the
// Node-only parts of turning a configuration into a running server: reading key files and
// opening the Store, with S3 credentials from the environment.

import { readFile } from "node:fs/promises";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import {
  type AppConfig,
  createServer,
  type Handler,
  type LogEntry,
  type Store,
  type StoreSettings,
  type YotaConfig,
} from "@yotajs/core";
import { createFileStore } from "@yotajs/store-fs";
import { createS3Store, s3SettingsFromEnv } from "@yotajs/store-s3";

type Env = Record<string, string | undefined>;

export interface CreateHandlerOptions {
  /** Receives the core's log lines. Defaults to one JSON line each on stdout or stderr. */
  logger?: (entry: LogEntry) => void;
  /** Where an S3-compatible Store's credentials come from. Defaults to `process.env`. */
  env?: Env;
}

/**
 * Turns a configuration into a core handler: reads each App's key, from the environment or a
 * file, and opens the Store. Fails with the App and file named when a key can't be read.
 */
export async function createHandler(
  config: YotaConfig,
  options: CreateHandlerOptions = {},
): Promise<Handler> {
  const apps: Record<string, AppConfig> = {};
  for (const [slug, settings] of Object.entries(config.apps)) {
    const app: AppConfig = {};
    if (settings.keyId !== undefined) app.keyId = settings.keyId;
    if (settings.privateKey && "pem" in settings.privateKey) {
      app.privateKey = settings.privateKey.pem;
    } else if (settings.privateKey && "file" in settings.privateKey) {
      const path = settings.privateKey.file;
      try {
        app.privateKey = await readFile(path, "utf8");
      } catch (error) {
        throw new Error(
          `App "${slug}": can't read the private key file ${path}: ${(error as NodeJS.ErrnoException).code ?? "error"}`,
        );
      }
    }
    apps[slug] = app;
  }
  return createServer({
    store: openStore(config.store, options.env),
    apps,
    defaultChannel: config.defaultChannel,
    basePath: config.basePath,
    assetDelivery: config.assetDelivery,
    ...(options.logger ? { logger: options.logger } : {}),
  });
}

/**
 * Opens the Store a configuration names. The Publisher uses it too. An S3-compatible Store takes
 * its credentials, and its region and endpoint when the configuration leaves them out, from the
 * AWS variables in `env`.
 */
export function openStore(settings: StoreSettings, env: Env = process.env): Store {
  switch (settings.kind) {
    case "fs":
      return createFileStore({ root: resolve(settings.root) });
    case "s3": {
      const { kind: _, ...options } = settings;
      return createS3Store({ ...s3SettingsFromEnv(env), ...options });
    }
    case "r2":
      throw new Error(
        "An R2 binding only exists inside a Worker. To reach the same bucket from here, use YOTA_STORE=s3 with YOTA_STORE_REGION=auto and YOTA_STORE_ENDPOINT=https://<account id>.r2.cloudflarestorage.com",
      );
  }
}

export interface NodeHostOptions {
  handler: Handler;
  /** The port to listen on; 0 picks a free one. */
  port: number;
  /** The address to listen on. Defaults to every interface. */
  hostname?: string;
  /**
   * The origin devices reach this server at, such as `https://ota.example.com`, when it sits
   * behind a proxy that terminates TLS. Manifest Asset URLs are built from it. Without it they
   * come from the request's Host header over plain HTTP.
   */
  publicUrl?: string;
  /** How long `close` waits for requests in flight before cutting connections. */
  shutdownTimeoutMs?: number;
  /** Receives the Host's own log lines, such as an unhandled error. */
  logger?: (entry: Record<string, unknown>) => void;
}

export interface NodeHost {
  /** Where the server listens, such as `http://127.0.0.1:3000`. */
  url: string;
  port: number;
  /**
   * Stops accepting connections and resolves once the requests in flight have finished, or
   * the shutdown timeout has passed.
   */
  close(): Promise<void>;
}

/** Serves a core handler over node:http. */
export async function startNodeHost(options: NodeHostOptions): Promise<NodeHost> {
  const { handler } = options;
  const log = options.logger ?? ((entry) => console.error(JSON.stringify(entry)));
  const origin = options.publicUrl ? new URL(options.publicUrl).origin : undefined;

  const server = createHttpServer(async (incoming, outgoing) => {
    let response: Response;
    try {
      response = await handler(toRequest(incoming, origin));
    } catch (error) {
      // The details stay in the log; the client only learns that something went wrong.
      log({ level: "error", event: "unhandledError", message: (error as Error).message });
      response = new Response("Internal server error", {
        status: 500,
        headers: { "content-type": "text/plain" },
      });
    }
    await send(response, outgoing, incoming.method === "HEAD");
  });

  await new Promise<void>((resolveListening, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.hostname, () => resolveListening());
  });
  const { port } = server.address() as AddressInfo;
  const shownHost =
    !options.hostname || options.hostname === "0.0.0.0" || options.hostname === "::"
      ? "localhost"
      : options.hostname.includes(":")
        ? `[${options.hostname}]`
        : options.hostname;

  let closing: Promise<void> | undefined;
  return {
    url: `http://${shownHost}:${port}`,
    port,
    close() {
      closing ??= new Promise<void>((resolveClosed) => {
        const timeout = setTimeout(
          () => server.closeAllConnections(),
          options.shutdownTimeoutMs ?? 10_000,
        );
        server.close(() => {
          clearTimeout(timeout);
          resolveClosed();
        });
        // Keep-alive connections with no request in flight would hold close() open.
        server.closeIdleConnections();
      });
      return closing;
    },
  };
}

function toRequest(incoming: IncomingMessage, origin: string | undefined): Request {
  const base = origin ?? `http://${incoming.headers.host ?? "localhost"}`;
  const url = new URL(incoming.url ?? "/", base);
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    else if (value !== undefined) headers.set(name, value);
  }
  const method = incoming.method ?? "GET";
  const hasBody = method !== "GET" && method !== "HEAD";
  return new Request(url, {
    method,
    headers,
    ...(hasBody
      ? { body: Readable.toWeb(incoming) as ReadableStream<Uint8Array>, duplex: "half" }
      : {}),
  } as RequestInit);
}

async function send(
  response: Response,
  outgoing: ServerResponse,
  headOnly: boolean,
): Promise<void> {
  outgoing.statusCode = response.status;
  response.headers.forEach((value, name) => {
    outgoing.setHeader(name, value);
  });
  if (!response.body || headOnly) {
    outgoing.end();
    return;
  }
  await new Promise<void>((resolveSent, reject) => {
    Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>)
      .on("error", reject)
      .pipe(outgoing)
      .on("finish", () => resolveSent())
      .on("error", reject);
  }).catch(() => outgoing.destroy());
}
