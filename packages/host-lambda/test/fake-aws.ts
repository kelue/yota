// A small in-memory AWS behind `fetch`: S3 objects with conditional writes, and Secrets Manager
// secrets. It stands in for the network, so the Lambda Host's tests run without an AWS account.

export interface FakeAws {
  fetch: (request: Request) => Promise<Response>;
  /** Every request sent, in order. */
  requests: Request[];
  /** Secrets by id, as `GetSecretValue` returns their `SecretString`. */
  secrets: Map<string, string>;
}

interface StoredObject {
  body: Uint8Array<ArrayBuffer>;
  contentType: string;
  etag: string;
}

export function fakeAws(): FakeAws {
  const objects = new Map<string, StoredObject>();
  const secrets = new Map<string, string>();
  const requests: Request[] = [];
  let writes = 0;

  async function secretsManager(request: Request): Promise<Response> {
    const { SecretId } = (await request.json()) as { SecretId: string };
    const secret = secrets.get(SecretId);
    if (secret === undefined) {
      return Response.json(
        {
          __type: "ResourceNotFoundException",
          message: "Secrets Manager can't find the specified secret.",
        },
        { status: 400 },
      );
    }
    return Response.json({ Name: SecretId, SecretString: secret, VersionId: "v1" });
  }

  async function s3(request: Request): Promise<Response> {
    const url = new URL(request.url);
    // Virtual-hosted style, as the S3 Store addresses AWS: the bucket is in the host name.
    const key = url.pathname.slice(1).split("/").map(decodeURIComponent).join("/");
    if (request.method === "GET" && url.searchParams.get("list-type") === "2") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix));
      const xml = keys.map((k) => `<Contents><Key>${escapeXml(k)}</Key></Contents>`).join("");
      return new Response(
        `<ListBucketResult><IsTruncated>false</IsTruncated>${xml}</ListBucketResult>`,
      );
    }
    const stored = objects.get(key);
    if (request.method === "PUT") {
      const ifNoneMatch = request.headers.get("if-none-match");
      const ifMatch = request.headers.get("if-match");
      if (ifNoneMatch === "*" && stored) return new Response(null, { status: 412 });
      if (ifMatch !== null && !stored) return new Response(null, { status: 404 });
      if (ifMatch !== null && stored?.etag !== ifMatch) return new Response(null, { status: 412 });
      const etag = `"${++writes}"`;
      objects.set(key, {
        body: new Uint8Array(await request.arrayBuffer()),
        contentType: request.headers.get("content-type") ?? "application/octet-stream",
        etag,
      });
      return new Response(null, { status: 200, headers: { etag } });
    }
    if (!stored) return new Response(null, { status: 404 });
    const headers = { "content-type": stored.contentType, etag: stored.etag };
    return new Response(request.method === "HEAD" ? null : stored.body, { headers });
  }

  return {
    requests,
    secrets,
    async fetch(request) {
      requests.push(request.clone());
      const host = new URL(request.url).hostname;
      if (host.startsWith("secretsmanager.")) return secretsManager(request);
      if (host.includes(".s3.")) return s3(request);
      return new Response("unknown fake AWS service", { status: 500 });
    },
  };
}

function escapeXml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
