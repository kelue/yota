import { describe, expect, test } from "vitest";
import {
  createMemoryStore,
  createServer,
  publish,
  type Store,
  VerificationError,
  verifyUpdateCheck,
} from "../src/index.ts";
import {
  APP,
  fixtureExport,
  fixtureFile,
  fixtureMetadata,
  manifestUrl,
  md5Hex,
  ORIGIN,
  recordingStore,
  sha256Hex,
} from "./helpers.ts";

const releaseLine = { app: APP, channel: "production", runtimeVersion: "1.0.0" };

async function publishedDeployment(store: Store = createMemoryStore()) {
  await publish({ store, releaseLine, expoExport: fixtureExport() });
  const handler = createServer({ store, apps: { [APP]: {}, "other-app": {} } });
  return { store, handler };
}

function assetUrl(address: string, app = APP): string {
  return `${ORIGIN}/${app}/assets/${address}`;
}

describe("proxied Asset delivery", () => {
  test("every URL in the Manifest can be fetched from the handler", async () => {
    const { handler } = await publishedDeployment();

    // The verifier downloads every Asset and checks its hash and content type.
    const result = await verifyUpdateCheck({
      fetch: handler,
      url: manifestUrl(),
      platform: "ios",
      runtimeVersion: "1.0.0",
    });

    expect(result.type).toBe("manifest");
  });

  test("serves an Asset by its SHA-256 with the stored content type, cached as immutable", async () => {
    const { handler } = await publishedDeployment();
    const { fileMetadata } = await fixtureMetadata();
    const png = await fixtureFile(fileMetadata.ios.assets[0]?.path ?? "");

    const response = await handler(new Request(assetUrl(sha256Hex(png))));

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(png);
  });

  test("serves the launch Asset as application/javascript", async () => {
    const { handler } = await publishedDeployment();
    const { fileMetadata } = await fixtureMetadata();
    const bundle = await fixtureFile(fileMetadata.android.bundle);

    const response = await handler(new Request(assetUrl(sha256Hex(bundle))));

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/javascript");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bundle);
  });

  test("an address that isn't stored gets 404", async () => {
    const { handler } = await publishedDeployment();

    const response = await handler(new Request(assetUrl("0".repeat(64))));

    expect(response.status).toBe(404);
  });

  test("Assets belong to the App they were published for", async () => {
    const { handler } = await publishedDeployment();
    const { fileMetadata } = await fixtureMetadata();
    const png = await fixtureFile(fileMetadata.ios.assets[0]?.path ?? "");

    const response = await handler(new Request(assetUrl(sha256Hex(png), "other-app")));

    expect(response.status).toBe(404);
  });

  test.each([
    ["a relative path", "..%2F..%2Fmetadata.json"],
    ["an encoded dot segment", "%2e%2e"],
    ["an encoded slash", `${"a".repeat(32)}%2F${"a".repeat(31)}`],
    ["a file name", "metadata.json"],
    ["uppercase hex", "A".repeat(64)],
    ["a short hash", "a".repeat(63)],
    ["a long hash", "a".repeat(65)],
    ["an MD5 key", "b357a19c87624c7c4d131aeeb4ae677f"],
    ["a base64url hash", "nfeHCm0vlXJTHC5r5GaRnmSZmVFAOp9i1mJ1hVfxsIY"],
  ])("%s gets 404 without touching the Store", async (_, address) => {
    const recording = recordingStore(createMemoryStore());
    const { handler } = await publishedDeployment(recording.store);
    recording.calls.length = 0;

    const response = await handler(new Request(assetUrl(address)));

    expect(response.status).toBe(404);
    expect(recording.calls).toEqual([]);
  });

  test("a path below an Asset gets 404", async () => {
    const { handler } = await publishedDeployment();
    const { fileMetadata } = await fixtureMetadata();
    const png = await fixtureFile(fileMetadata.ios.assets[0]?.path ?? "");

    const response = await handler(new Request(`${assetUrl(sha256Hex(png))}/x`));

    expect(response.status).toBe(404);
  });

  test("a non-GET request gets 405", async () => {
    const { handler } = await publishedDeployment();

    const response = await handler(new Request(assetUrl("0".repeat(64)), { method: "PUT" }));

    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET");
  });
});

describe("the verifier", () => {
  test("fails when an Asset's bytes don't match its hash", async () => {
    // A real Store whose Asset reads come back corrupted, as a broken Store or CDN might.
    const inner = createMemoryStore();
    const corrupting: Store = {
      ...inner,
      async getAsset(app, address) {
        const asset = await inner.getAsset(app, address);
        if (asset === undefined || asset.contentType !== "font/ttf") return asset;
        return { contentType: asset.contentType, body: new TextEncoder().encode("tampered") };
      },
    };
    const { handler } = await publishedDeployment(corrupting);

    const check = verifyUpdateCheck({
      fetch: handler,
      url: manifestUrl(),
      platform: "ios",
      runtimeVersion: "1.0.0",
    });

    await expect(check).rejects.toThrow(VerificationError);
    await expect(check).rejects.toThrow(/hash/);
  });

  // Presigned URLs, as an S3 Store hands out: the signature and credentials ride in the query.
  const BUCKET = "https://bucket.example";
  const QUERY = "?X-Amz-Credential=AKIDEXAMPLE&X-Amz-Signature=0123456789abcdef";

  async function presignedDeployment() {
    const inner = createMemoryStore();
    const store: Store = {
      ...inner,
      assetDeliveryModes: ["proxied", "signed"],
      async assetUrl(app, address) {
        return `${BUCKET}/${app}/${address}${QUERY}`;
      },
    };
    await publish({ store, releaseLine, expoExport: fixtureExport() });
    return createServer({
      store,
      apps: { [APP]: {} },
      assetDelivery: { mode: "signed", expiresInSeconds: 300 },
    });
  }

  test.each<[string, (request: Request) => Promise<Response>, RegExp]>([
    [
      "the connection fails",
      async () => {
        // What Node's fetch rejects with when the host can't be reached.
        throw new TypeError("fetch failed", {
          cause: new Error("Connect Timeout Error (attempted address: 172.20.0.2:4566)"),
        });
      },
      /: fetch failed: Connect Timeout Error \(attempted address: 172\.20\.0\.2:4566\)$/,
    ],
    [
      "the connection drops mid-download",
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new TypeError("terminated"));
            },
          }),
          { headers: { "content-type": "application/javascript" } },
        ),
      /: terminated$/,
    ],
    [
      "the failure echoes the URL",
      async (request) => {
        throw new TypeError(`fetch failed for ${request.url}`);
      },
      /: fetch failed for https:\/\/bucket\.example\/my-app\/[0-9a-f]{64}$/,
    ],
  ])("names the Asset and where, without the query string, when %s", async (_, download, cause) => {
    const handler = await presignedDeployment();
    const { fileMetadata } = await fixtureMetadata();
    const bundle = await fixtureFile(fileMetadata.ios.bundle);

    const error = await verifyUpdateCheck({
      fetch: (request) => (request.url.startsWith(BUCKET) ? download(request) : handler(request)),
      url: manifestUrl(),
      platform: "ios",
      runtimeVersion: "1.0.0",
    }).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(VerificationError);
    const { message } = error as VerificationError;
    expect(message).toContain(`Asset ${md5Hex(bundle)}`);
    expect(message).toContain(`${BUCKET}/${APP}/${sha256Hex(bundle)}`);
    expect(message).toMatch(cause);
    expect(message).not.toContain("?");
    expect(message).not.toContain("X-Amz");
  });
});
