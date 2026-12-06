// The configuration shape that Hosts and the Publisher share. It's plain data, so it can come
// from environment variables, a config file or code. Turning it into a running server (reading
// key files, opening a Store) is each Host's job, since that's where runtime-specific APIs live.

import type { AssetDelivery } from "./store.ts";

export interface YotaConfig {
  /** The Apps this deployment serves, by URL slug. */
  apps: Record<string, AppSettings>;
  /** The Channel for Update checks that don't name one. */
  defaultChannel: string;
  /** A path prefix to mount under, such as `/updates`, or `""` for none. */
  basePath: string;
  store: StoreSettings;
  assetDelivery: AssetDelivery;
}

export interface AppSettings {
  /** The Key ID devices use to pick the App's certificate. Defaults to the slug. */
  keyId?: string;
  /** Where the App's code signing private key comes from. */
  privateKey?: KeySource;
}

/** A PEM given inline, or the path of a PEM file (for Hosts that have a filesystem). */
export type KeySource = { pem: string } | { file: string };

/** Which Store to open. */
export type StoreSettings = { kind: "fs"; root: string } | S3StoreSettings | R2StoreSettings;

/** An R2 bucket bound to the Worker. Only the Worker Host can open it. */
export interface R2StoreSettings {
  kind: "r2";
  /** The binding's name in the Wrangler config. Defaults to `UPDATES`. */
  binding: string;
  /** A key prefix, so several deployments can share a bucket. */
  prefix?: string;
}

/**
 * An S3-compatible Store: AWS S3, MinIO, R2's S3 API and others. Credentials aren't part of the
 * configuration; each Host reads them from where its platform keeps them, such as the AWS
 * environment variables.
 */
export interface S3StoreSettings {
  kind: "s3";
  bucket: string;
  /** Defaults to the Host's AWS region, then `us-east-1`. */
  region?: string;
  /** The S3 API endpoint for a service other than AWS, such as `http://minio:9000`. */
  endpoint?: string;
  /** A key prefix, so several deployments can share a bucket. */
  prefix?: string;
  /** Put the bucket in the URL path. Defaults to true with an endpoint, false without. */
  pathStyle?: boolean;
}

/** Signed Asset URLs last this long unless configured otherwise. */
export const DEFAULT_SIGNED_URL_EXPIRY_SECONDS = 6 * 60 * 60;

const APP_SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Whether a string can be an App slug: one URL path segment, never `.` or `..`. */
export function isAppSlug(slug: string): boolean {
  return APP_SLUG.test(slug);
}

/** Thrown for an invalid configuration. `problems` lists every problem found, one per line. */
export class ConfigError extends Error {
  override name = "ConfigError";
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`Invalid yota configuration:\n${problems.map((problem) => `- ${problem}`).join("\n")}`);
    this.problems = problems;
  }
}

/** Checks a configuration from code or a config file and fills in the defaults. */
export function validateConfig(input: unknown): YotaConfig {
  return check(input, configPathName);
}

/**
 * Reads the configuration from environment variables, as every Host does. It takes the
 * variables as a plain map, so it works with `process.env`, a Worker's `env` or a Lambda's.
 *
 * - `YOTA_APPS`: the App slugs, comma-separated. Required.
 * - `YOTA_APP_<NAME>_KEY_ID`: an App's Key ID. Defaults to the slug.
 * - `YOTA_APP_<NAME>_PRIVATE_KEY`: an App's private key as PEM text. Escaped `\n` becomes a newline.
 * - `YOTA_APP_<NAME>_PRIVATE_KEY_FILE`: the path of an App's PEM file, instead.
 * - `YOTA_DEFAULT_CHANNEL`, `YOTA_BASE_PATH`.
 * - `YOTA_STORE`: `fs`, `s3` or `r2`.
 * - `YOTA_STORE_ROOT`: the local-disk Store's directory.
 * - `YOTA_STORE_BUCKET`, `YOTA_STORE_REGION`, `YOTA_STORE_ENDPOINT`, `YOTA_STORE_PREFIX` and
 *   `YOTA_STORE_PATH_STYLE` (`true` or `false`): the S3-compatible Store's settings.
 * - `YOTA_STORE_BINDING` and `YOTA_STORE_PREFIX`: the R2 binding Store's settings.
 * - `YOTA_ASSET_DELIVERY` (`proxied`, `public` or `signed`), `YOTA_ASSET_BASE_URL`,
 *   `YOTA_ASSET_URL_EXPIRY` (seconds).
 *
 * `<NAME>` is the slug in uppercase with every other character as `_`: `my-app` is `MY_APP`.
 */
export function configFromEnv(env: Record<string, string | undefined>): YotaConfig {
  const { raw, problems } = readEnv(env);
  if (raw.apps === undefined) problems.unshift("YOTA_APPS must list at least one App slug");
  if (raw.store === undefined) problems.push("YOTA_STORE must name the Store: fs, s3 or r2");
  if (problems.length > 0) throw new ConfigError(problems);
  return check(raw, envPathName);
}

/**
 * Only the settings the `YOTA_*` variables actually set, as a partial configuration to lay over
 * another source such as a config file. Nothing is required here; validate the merged result
 * with `validateConfig`. Throws a ConfigError for variables that can't be read at all.
 */
export function configOverridesFromEnv(
  env: Record<string, string | undefined>,
): Record<string, unknown> {
  const { raw, problems } = readEnv(env);
  if (problems.length > 0) throw new ConfigError(problems);
  return raw;
}

function readEnv(env: Record<string, string | undefined>): {
  raw: Record<string, unknown>;
  problems: string[];
} {
  const problems: string[] = [];
  const raw: Record<string, unknown> = {};
  const get = (name: string) => {
    const value = env[name]?.trim();
    return value === undefined || value === "" ? undefined : value;
  };

  const slugs = (get("YOTA_APPS") ?? "")
    .split(",")
    .map((slug) => slug.trim())
    .filter((slug) => slug !== "");
  const apps: Record<string, AppSettings> = {};
  const knownVariables = new Set<string>();
  const slugByName = new Map<string, string>();
  for (const slug of slugs) {
    const name = envName(slug);
    const clash = slugByName.get(name);
    if (clash !== undefined) {
      problems.push(
        `The Apps ${clash} and ${slug} both use the variables YOTA_APP_${name}_*; rename one`,
      );
      continue;
    }
    slugByName.set(name, slug);
    const prefix = `YOTA_APP_${name}_`;
    for (const suffix of ["KEY_ID", "PRIVATE_KEY", "PRIVATE_KEY_FILE"]) {
      knownVariables.add(prefix + suffix);
    }
    const app: Record<string, unknown> = {};
    const keyId = get(`${prefix}KEY_ID`);
    if (keyId !== undefined) app.keyId = keyId;
    const pem = env[`${prefix}PRIVATE_KEY`];
    const file = get(`${prefix}PRIVATE_KEY_FILE`);
    if (pem?.trim() && file !== undefined) {
      problems.push(`Set ${prefix}PRIVATE_KEY or ${prefix}PRIVATE_KEY_FILE, not both`);
    } else if (pem?.trim()) {
      // Many platforms can't hold newlines in a variable, so accept them escaped.
      app.privateKey = { pem: pem.includes("\n") ? pem : pem.replaceAll("\\n", "\n") };
    } else if (file !== undefined) {
      app.privateKey = { file };
    }
    apps[slug] = app;
  }
  if (slugs.length > 0) raw.apps = apps;
  for (const variable of Object.keys(env)) {
    if (variable.startsWith("YOTA_APP_") && !knownVariables.has(variable)) {
      problems.push(`${variable} is set, but it isn't a setting of any App in YOTA_APPS`);
    }
  }

  const defaultChannel = get("YOTA_DEFAULT_CHANNEL");
  if (defaultChannel !== undefined) raw.defaultChannel = defaultChannel;
  const basePath = get("YOTA_BASE_PATH");
  if (basePath !== undefined) raw.basePath = basePath;

  const store: Record<string, unknown> = {};
  const storeVariables = {
    kind: "YOTA_STORE",
    root: "YOTA_STORE_ROOT",
    bucket: "YOTA_STORE_BUCKET",
    region: "YOTA_STORE_REGION",
    endpoint: "YOTA_STORE_ENDPOINT",
    prefix: "YOTA_STORE_PREFIX",
    binding: "YOTA_STORE_BINDING",
  };
  for (const [setting, variable] of Object.entries(storeVariables)) {
    const value = get(variable);
    if (value !== undefined) store[setting] = value;
  }
  const pathStyle = get("YOTA_STORE_PATH_STYLE");
  if (pathStyle === "true" || pathStyle === "false") store.pathStyle = pathStyle === "true";
  else if (pathStyle !== undefined) {
    problems.push(`YOTA_STORE_PATH_STYLE must be true or false, not "${pathStyle}"`);
  }
  if (Object.keys(store).length > 0) raw.store = store;

  const assetDelivery: Record<string, unknown> = {};
  const mode = get("YOTA_ASSET_DELIVERY");
  const baseUrl = get("YOTA_ASSET_BASE_URL");
  const expiry = get("YOTA_ASSET_URL_EXPIRY");
  if (mode !== undefined) assetDelivery.mode = mode;
  if (baseUrl !== undefined) assetDelivery.baseUrl = baseUrl;
  if (expiry !== undefined) {
    if (/^[0-9]+$/.test(expiry)) assetDelivery.expiresInSeconds = Number(expiry);
    else problems.push(`YOTA_ASSET_URL_EXPIRY must be a whole number of seconds, not "${expiry}"`);
  }
  if (Object.keys(assetDelivery).length > 0)
    raw.assetDelivery = { mode: "proxied", ...assetDelivery };

  return { raw, problems };
}

/** `my-app` as it appears in variable names: `MY_APP`. */
function envName(slug: string): string {
  return slug.toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

type Path = Array<string>;
type NamePath = (path: Path) => string;

function configPathName(path: Path): string {
  return path
    .map((part, i) =>
      i === 0 ? part : /^[A-Za-z_$][\w$]*$/.test(part) ? `.${part}` : `[${JSON.stringify(part)}]`,
    )
    .join("");
}

function envPathName(path: Path): string {
  const [first, second, third] = path;
  if (first === "apps") {
    if (second === undefined) return "YOTA_APPS";
    if (third === undefined) return `the App "${second}" in YOTA_APPS`;
    const name = `YOTA_APP_${envName(second)}`;
    return third === "keyId" ? `${name}_KEY_ID` : `${name}_PRIVATE_KEY or ${name}_PRIVATE_KEY_FILE`;
  }
  const names: Record<string, string> = {
    defaultChannel: "YOTA_DEFAULT_CHANNEL",
    basePath: "YOTA_BASE_PATH",
    store: "YOTA_STORE",
    "store.kind": "YOTA_STORE",
    "store.root": "YOTA_STORE_ROOT",
    "store.bucket": "YOTA_STORE_BUCKET",
    "store.region": "YOTA_STORE_REGION",
    "store.endpoint": "YOTA_STORE_ENDPOINT",
    "store.prefix": "YOTA_STORE_PREFIX",
    "store.pathStyle": "YOTA_STORE_PATH_STYLE",
    "store.binding": "YOTA_STORE_BINDING",
    "assetDelivery.mode": "YOTA_ASSET_DELIVERY",
    "assetDelivery.baseUrl": "YOTA_ASSET_BASE_URL",
    "assetDelivery.expiresInSeconds": "YOTA_ASSET_URL_EXPIRY",
  };
  return names[path.join(".")] ?? configPathName(path);
}

function check(input: unknown, nameOf: NamePath): YotaConfig {
  const problems: string[] = [];
  const problem = (path: Path, message: string) => problems.push(`${nameOf(path)} ${message}`);

  if (!isObject(input)) throw new ConfigError(["The configuration must be an object"]);

  const apps: Record<string, AppSettings> = {};
  if (!isObject(input.apps) || Object.keys(input.apps).length === 0) {
    problem(["apps"], "must list at least one App");
  } else {
    for (const [slug, settings] of Object.entries(input.apps)) {
      if (!isAppSlug(slug)) {
        problem(
          ["apps", slug],
          `isn't a valid App slug: use letters, digits, ".", "_" and "-", starting with a letter or digit`,
        );
        continue;
      }
      apps[slug] = checkApp(slug, settings, problem);
    }
  }

  const defaultChannel = input.defaultChannel ?? "production";
  if (typeof defaultChannel !== "string" || defaultChannel === "") {
    problem(["defaultChannel"], "must be a non-empty Channel name");
  }

  const rawBasePath = input.basePath ?? "";
  let basePath = "";
  if (typeof rawBasePath !== "string" || !/^[A-Za-z0-9._~/-]*$/.test(rawBasePath)) {
    problem(["basePath"], "must be a URL path such as /updates, using letters, digits and ._~-/");
  } else {
    const trimmed = rawBasePath.replace(/^\/+|\/+$/g, "");
    if (trimmed.split("/").some((segment) => segment === "." || segment === "..")) {
      problem(["basePath"], "can't contain . or .. segments");
    }
    basePath = trimmed === "" ? "" : `/${trimmed}`;
  }

  const store = checkStore(input.store, problem);
  const assetDelivery = checkAssetDelivery(input.assetDelivery, problem);

  if (problems.length > 0) throw new ConfigError(problems);
  return {
    apps,
    defaultChannel: defaultChannel as string,
    basePath,
    store: store as StoreSettings,
    assetDelivery: assetDelivery as AssetDelivery,
  };
}

type Report = (path: Path, message: string) => void;

function checkApp(slug: string, settings: unknown, problem: Report): AppSettings {
  const app: AppSettings = {};
  if (settings === undefined || settings === null) return app;
  if (!isObject(settings)) {
    problem(["apps", slug], "must be an object of settings");
    return app;
  }
  if (settings.keyId !== undefined) {
    if (typeof settings.keyId !== "string" || !/^[\x20-\x7e]+$/.test(settings.keyId)) {
      problem(["apps", slug, "keyId"], "must be non-empty printable ASCII");
    } else {
      app.keyId = settings.keyId;
    }
  }
  if (settings.privateKey !== undefined) {
    const key = settings.privateKey;
    const sources = isObject(key)
      ? (["pem", "file"] as const).filter((source) => key[source] !== undefined)
      : [];
    const [source] = sources;
    if (!isObject(key) || sources.length !== 1 || source === undefined) {
      problem(
        ["apps", slug, "privateKey"],
        `must be one of { pem: "<PEM>" } or { file: "<path>" }`,
      );
    } else if (typeof key[source] !== "string" || key[source] === "") {
      problem(["apps", slug, "privateKey"], `${source} must be a non-empty string`);
    } else {
      app.privateKey = source === "pem" ? { pem: key.pem as string } : { file: key.file as string };
    }
  }
  return app;
}

function checkStore(store: unknown, problem: Report): StoreSettings | undefined {
  if (!isObject(store)) {
    problem(
      ["store"],
      'must say which Store to use, such as { kind: "fs", root: "/var/lib/yota" }',
    );
    return undefined;
  }
  if (store.kind === "fs") {
    if (typeof store.root !== "string" || store.root === "") {
      problem(["store", "root"], "must be the directory the local-disk Store keeps its files in");
      return undefined;
    }
    return { kind: "fs", root: store.root };
  }
  if (store.kind === "s3") return checkS3Store(store, problem);
  if (store.kind === "r2") return checkR2Store(store, problem);
  problem(
    ["store", "kind"],
    `is ${JSON.stringify(store.kind)}; the supported Stores are: fs, s3, r2`,
  );
  return undefined;
}

function checkS3Store(
  store: Record<string, unknown>,
  problem: Report,
): S3StoreSettings | undefined {
  let ok = true;
  const fail = (setting: string, message: string) => {
    problem(["store", setting], message);
    ok = false;
  };
  if (typeof store.bucket !== "string" || store.bucket === "") {
    fail("bucket", "must be the name of the bucket the S3 Store keeps its objects in");
  }
  if (store.region !== undefined && (typeof store.region !== "string" || store.region === "")) {
    fail("region", "must be a region name such as us-east-1, or auto for R2");
  }
  if (
    store.endpoint !== undefined &&
    (typeof store.endpoint !== "string" || !isHttpUrl(store.endpoint))
  ) {
    fail("endpoint", "must be the http(s) URL of the S3 API, such as http://minio:9000");
  }
  if (store.prefix !== undefined && typeof store.prefix !== "string") {
    fail("prefix", "must be a key prefix such as yota/");
  }
  if (store.pathStyle !== undefined && typeof store.pathStyle !== "boolean") {
    fail("pathStyle", "must be true or false");
  }
  if (!ok) return undefined;
  const settings: S3StoreSettings = { kind: "s3", bucket: store.bucket as string };
  for (const setting of ["region", "endpoint", "prefix"] as const) {
    if (store[setting] !== undefined) settings[setting] = store[setting] as string;
  }
  if (store.pathStyle !== undefined) settings.pathStyle = store.pathStyle as boolean;
  return settings;
}

function checkR2Store(
  store: Record<string, unknown>,
  problem: Report,
): R2StoreSettings | undefined {
  const binding = store.binding ?? "UPDATES";
  let ok = true;
  if (typeof binding !== "string" || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(binding)) {
    problem(["store", "binding"], "must be the R2 binding's name, such as UPDATES");
    ok = false;
  }
  if (store.prefix !== undefined && typeof store.prefix !== "string") {
    problem(["store", "prefix"], "must be a key prefix such as yota/");
    ok = false;
  }
  if (!ok) return undefined;
  const settings: R2StoreSettings = { kind: "r2", binding: binding as string };
  if (store.prefix !== undefined) settings.prefix = store.prefix as string;
  return settings;
}

function checkAssetDelivery(delivery: unknown, problem: Report): AssetDelivery | undefined {
  if (delivery === undefined) return { mode: "proxied" };
  if (!isObject(delivery)) {
    problem(["assetDelivery"], 'must be an object such as { mode: "proxied" }');
    return undefined;
  }
  switch (delivery.mode) {
    case "proxied":
      return { mode: "proxied" };
    case "public": {
      const baseUrl = delivery.baseUrl;
      if (typeof baseUrl !== "string" || !isHttpUrl(baseUrl)) {
        problem(["assetDelivery", "baseUrl"], "must be the http(s) URL in front of the Store");
        return undefined;
      }
      return { mode: "public", baseUrl };
    }
    case "signed": {
      const expiry = delivery.expiresInSeconds ?? DEFAULT_SIGNED_URL_EXPIRY_SECONDS;
      if (typeof expiry !== "number" || !Number.isInteger(expiry) || expiry <= 0) {
        problem(
          ["assetDelivery", "expiresInSeconds"],
          "must be a positive whole number of seconds",
        );
        return undefined;
      }
      return { mode: "signed", expiresInSeconds: expiry };
    }
    default:
      problem(
        ["assetDelivery", "mode"],
        `is ${JSON.stringify(delivery.mode)}; use proxied, public or signed`,
      );
      return undefined;
  }
}

function isHttpUrl(value: string): boolean {
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
