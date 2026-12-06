import { describe, expect, test } from "vitest";
import { ConfigError, configFromEnv, validateConfig } from "../src/index.ts";

const minimal = {
  apps: { "my-app": {} },
  store: { kind: "fs", root: "/var/lib/yota" },
};

describe("validateConfig", () => {
  test("fills in the defaults", () => {
    expect(validateConfig(minimal)).toEqual({
      apps: { "my-app": {} },
      defaultChannel: "production",
      basePath: "",
      store: { kind: "fs", root: "/var/lib/yota" },
      assetDelivery: { mode: "proxied" },
    });
  });

  test("keeps every setting it's given, normalizing the base path", () => {
    const config = validateConfig({
      apps: {
        "my-app": { keyId: "main", privateKey: { pem: "-----BEGIN PRIVATE KEY-----" } },
        other: { privateKey: { file: "/run/secrets/other.pem" } },
      },
      defaultChannel: "staging",
      basePath: "updates/",
      store: { kind: "fs", root: "./data" },
      assetDelivery: { mode: "signed", expiresInSeconds: 600 },
    });

    expect(config).toEqual({
      apps: {
        "my-app": { keyId: "main", privateKey: { pem: "-----BEGIN PRIVATE KEY-----" } },
        other: { privateKey: { file: "/run/secrets/other.pem" } },
      },
      defaultChannel: "staging",
      basePath: "/updates",
      store: { kind: "fs", root: "./data" },
      assetDelivery: { mode: "signed", expiresInSeconds: 600 },
    });
  });

  test("defaults a signed URL's expiry to 6 hours", () => {
    const config = validateConfig({ ...minimal, assetDelivery: { mode: "signed" } });

    expect(config.assetDelivery).toEqual({ mode: "signed", expiresInSeconds: 21_600 });
  });

  test("reports every problem at once, naming each setting", () => {
    let error: unknown;
    try {
      validateConfig({
        apps: { "bad/slug": {}, ok: { keyId: "", privateKey: { pem: "x", file: "y" } } },
        defaultChannel: "",
        basePath: "has space",
        store: { kind: "dropbox" },
        assetDelivery: { mode: "public", baseUrl: "not a url" },
      });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(ConfigError);
    const problems = (error as ConfigError).problems;
    expect(problems).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/apps\["bad\/slug"\].*slug/),
        expect.stringMatching(/apps\.ok\.keyId/),
        expect.stringMatching(/apps\.ok\.privateKey.*one of/),
        expect.stringMatching(/defaultChannel/),
        expect.stringMatching(/basePath/),
        expect.stringMatching(/store\.kind.*dropbox/),
        expect.stringMatching(/assetDelivery\.baseUrl/),
      ]),
    );
    expect(String(error)).toContain("Invalid yota configuration");
  });

  test.each([
    ["no Apps", { ...minimal, apps: {} }, /apps.*at least one/],
    ["no Store", { apps: minimal.apps }, /store/],
    ["a local-disk Store without a root", { ...minimal, store: { kind: "fs" } }, /store\.root/],
    [
      "an unknown Asset delivery mode",
      { ...minimal, assetDelivery: { mode: "ftp" } },
      /assetDelivery\.mode/,
    ],
    [
      "a zero expiry",
      { ...minimal, assetDelivery: { mode: "signed", expiresInSeconds: 0 } },
      /expiresInSeconds/,
    ],
    ["a slug that's a dot segment", { ...minimal, apps: { "..": {} } }, /slug/],
    ["something that isn't an object", "apps=my-app", /object/],
  ])("rejects %s", (_, input, message) => {
    expect(() => validateConfig(input)).toThrow(ConfigError);
    expect(() => validateConfig(input)).toThrow(message);
  });
});

describe("configFromEnv", () => {
  test("reads every setting from YOTA_ environment variables", () => {
    const config = configFromEnv({
      YOTA_APPS: "my-app, other.app",
      YOTA_APP_MY_APP_KEY_ID: "main",
      YOTA_APP_MY_APP_PRIVATE_KEY:
        "-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----\n",
      YOTA_APP_OTHER_APP_PRIVATE_KEY_FILE: "/run/secrets/other.pem",
      YOTA_DEFAULT_CHANNEL: "staging",
      YOTA_BASE_PATH: "/ota",
      YOTA_STORE: "fs",
      YOTA_STORE_ROOT: "/var/lib/yota",
      YOTA_ASSET_DELIVERY: "public",
      YOTA_ASSET_BASE_URL: "https://cdn.example.com/yota",
      UNRELATED: "ignored",
    });

    expect(config).toEqual({
      apps: {
        "my-app": {
          keyId: "main",
          privateKey: {
            pem: "-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----\n",
          },
        },
        "other.app": { privateKey: { file: "/run/secrets/other.pem" } },
      },
      defaultChannel: "staging",
      basePath: "/ota",
      store: { kind: "fs", root: "/var/lib/yota" },
      assetDelivery: { mode: "public", baseUrl: "https://cdn.example.com/yota" },
    });
  });

  test("turns escaped newlines in a PEM back into newlines", () => {
    const config = configFromEnv({
      YOTA_APPS: "my-app",
      YOTA_APP_MY_APP_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\\nAAAA\\n-----END PRIVATE KEY-----",
      YOTA_STORE: "fs",
      YOTA_STORE_ROOT: "/data",
    });

    expect(config.apps["my-app"]?.privateKey).toEqual({
      pem: "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----",
    });
  });

  test("reads a signed URL expiry in seconds", () => {
    const config = configFromEnv({
      YOTA_APPS: "my-app",
      YOTA_STORE: "fs",
      YOTA_STORE_ROOT: "/data",
      YOTA_ASSET_DELIVERY: "signed",
      YOTA_ASSET_URL_EXPIRY: "900",
    });

    expect(config.assetDelivery).toEqual({ mode: "signed", expiresInSeconds: 900 });
  });

  test.each([
    ["no YOTA_APPS", { YOTA_STORE: "fs", YOTA_STORE_ROOT: "/d" }, /YOTA_APPS/],
    ["no YOTA_STORE", { YOTA_APPS: "a" }, /YOTA_STORE/],
    [
      "two slugs with the same variable name",
      { YOTA_APPS: "my-app,my.app", YOTA_STORE: "fs", YOTA_STORE_ROOT: "/d" },
      /my-app.*my\.app.*YOTA_APP_MY_APP_/,
    ],
    [
      "a key given both inline and as a file",
      {
        YOTA_APPS: "a",
        YOTA_APP_A_PRIVATE_KEY: "pem",
        YOTA_APP_A_PRIVATE_KEY_FILE: "/k.pem",
        YOTA_STORE: "fs",
        YOTA_STORE_ROOT: "/d",
      },
      /YOTA_APP_A_PRIVATE_KEY.*YOTA_APP_A_PRIVATE_KEY_FILE/,
    ],
    [
      "a key for an App that isn't listed",
      { YOTA_APPS: "a", YOTA_APP_B_PRIVATE_KEY: "pem", YOTA_STORE: "fs", YOTA_STORE_ROOT: "/d" },
      /YOTA_APP_B_PRIVATE_KEY.*YOTA_APPS/,
    ],
    [
      "an expiry that isn't a number",
      {
        YOTA_APPS: "a",
        YOTA_STORE: "fs",
        YOTA_STORE_ROOT: "/d",
        YOTA_ASSET_DELIVERY: "signed",
        YOTA_ASSET_URL_EXPIRY: "6h",
      },
      /YOTA_ASSET_URL_EXPIRY/,
    ],
  ])("rejects %s", (_, env, message) => {
    expect(() => configFromEnv(env)).toThrow(ConfigError);
    expect(() => configFromEnv(env)).toThrow(message);
  });

  test("never puts a key's value in an error", () => {
    const secret = "-----BEGIN PRIVATE KEY-----\nTOPSECRET\n-----END PRIVATE KEY-----";

    expect(() =>
      configFromEnv({ YOTA_APPS: "a", YOTA_APP_B_PRIVATE_KEY: secret, YOTA_STORE: "x" }),
    ).toThrow(expect.objectContaining({ message: expect.not.stringContaining("TOPSECRET") }));
  });
});
