import { describe, expect, test } from "vitest";
import { publish, verifyUpdateCheck } from "../src/index.ts";
import {
  APP,
  deployment,
  fixtureExport,
  fixtureFile,
  fixtureMetadata,
  manifestUrl,
  md5Hex,
  sha256Base64Url,
} from "./helpers.ts";

const releaseLine = { app: APP, channel: "production", runtimeVersion: "1.0.0" };

describe("the Manifest of a published Update", () => {
  test("lists the launch Asset and every Asset with hashes and keys that match the export", async () => {
    const { store, handler } = deployment();
    const published = await publish({ store, releaseLine, expoExport: fixtureExport() });

    const result = await verifyUpdateCheck({
      fetch: handler,
      url: manifestUrl(),
      platform: "android",
      runtimeVersion: "1.0.0",
      channel: "production",
    });

    if (result.type !== "manifest") throw new Error(`expected a Manifest, got ${result.type}`);
    const { manifest } = result;
    const { fileMetadata } = await fixtureMetadata();
    const bundle = await fixtureFile(fileMetadata.android.bundle);

    expect(manifest.id).toBe(published.update.id);
    expect(manifest.createdAt).toBe(published.update.createdAt);
    expect(manifest.runtimeVersion).toBe("1.0.0");
    expect(manifest.metadata).toEqual({});
    expect(manifest.launchAsset).toEqual({
      hash: sha256Base64Url(bundle),
      key: md5Hex(bundle),
      contentType: "application/javascript",
      url: expect.stringMatching(/^https:\/\/updates\.example\/my-app\/assets\//),
    });
    expect(manifest.assets).toEqual([
      {
        hash: sha256Base64Url(await fixtureFile(fileMetadata.android.assets[0]?.path ?? "")),
        key: "b357a19c87624c7c4d131aeeb4ae677f",
        contentType: "image/png",
        fileExtension: ".png",
        url: expect.stringMatching(/^https:\/\/updates\.example\/my-app\/assets\//),
      },
      {
        hash: sha256Base64Url(await fixtureFile(fileMetadata.android.assets[1]?.path ?? "")),
        key: "9cd3aa318e6d0c60b44a34321ccf12f6",
        contentType: "font/ttf",
        fileExtension: ".ttf",
        url: expect.stringMatching(/^https:\/\/updates\.example\/my-app\/assets\//),
      },
    ]);
  });
});

describe("Manifest extra", () => {
  test("carries the app config snapshot as extra.expoClient when one is supplied", async () => {
    const { store, handler } = deployment();
    const expoClient = { name: "Fixture", slug: "fixture", version: "1.0.0", extra: { a: [1, 2] } };
    await publish({ store, releaseLine, expoExport: fixtureExport(), expoClient });

    const result = await verifyUpdateCheck({
      fetch: handler,
      url: manifestUrl(),
      platform: "ios",
      runtimeVersion: "1.0.0",
    });

    expect(result.type === "manifest" && result.manifest.extra).toEqual({ expoClient });
  });

  test("has no expoClient when no snapshot is supplied", async () => {
    const { store, handler } = deployment();
    await publish({ store, releaseLine, expoExport: fixtureExport() });

    const result = await verifyUpdateCheck({
      fetch: handler,
      url: manifestUrl(),
      platform: "ios",
      runtimeVersion: "1.0.0",
    });

    expect(result.type === "manifest" && result.manifest.extra).toEqual({});
  });
});

describe("the Manifest for each Platform", () => {
  test("launches that Platform's bundle", async () => {
    const { store, handler } = deployment();
    await publish({ store, releaseLine, expoExport: fixtureExport() });
    const { fileMetadata } = await fixtureMetadata();

    for (const platform of ["ios", "android"] as const) {
      const result = await verifyUpdateCheck({
        fetch: handler,
        url: manifestUrl(),
        platform,
        runtimeVersion: "1.0.0",
      });
      const bundle = await fixtureFile(fileMetadata[platform].bundle);
      expect(result.type === "manifest" && result.manifest.launchAsset.hash).toBe(
        sha256Base64Url(bundle),
      );
      expect(result.type === "manifest" && result.manifest.launchAsset).not.toHaveProperty(
        "fileExtension",
      );
    }
  });
});

describe("the verifier's report of a Manifest", () => {
  test("lists every Asset it downloaded, with its size", async () => {
    const { store, handler } = deployment();
    await publish({ store, releaseLine, expoExport: fixtureExport() });
    const { fileMetadata } = await fixtureMetadata();

    const result = await verifyUpdateCheck({
      fetch: handler,
      url: manifestUrl(),
      platform: "ios",
      runtimeVersion: "1.0.0",
    });

    if (result.type !== "manifest") throw new Error("expected a Manifest");
    const expected = [];
    for (const path of [fileMetadata.ios.bundle, ...fileMetadata.ios.assets.map((a) => a.path)]) {
      const bytes = await fixtureFile(path);
      expected.push({ key: md5Hex(bytes), size: bytes.length });
    }
    expect(result.downloads).toEqual(expected);
  });
});
