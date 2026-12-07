# @yotajs/store-s3

A [yota](https://github.com/kelue/yota) Store for AWS S3 and S3-compatible services, such as Cloudflare R2's S3 API and MinIO. It signs requests with SigV4 over `fetch`, with no AWS SDK, so it runs on Node, Lambda and Cloudflare Workers. It supports `proxied`, `public` and `signed` Asset delivery.

## Install

```bash
npm install @yotajs/store-s3
```

## Usage

Most setups never import it. The Hosts and the `yota` command open it when `YOTA_STORE=s3`:

```bash
export YOTA_STORE=s3 YOTA_STORE_BUCKET=my-yota-updates YOTA_STORE_REGION=us-east-1
```

To use it in code, pass it to `createServer` or the Publisher from [`@yotajs/core`](https://www.npmjs.com/package/@yotajs/core):

```ts
import { createS3Store } from "@yotajs/store-s3";

const store = createS3Store({
  bucket: "my-yota-updates",
  region: "us-east-1",
  // For a service other than AWS, add its endpoint, such as "http://minio:9000".
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
  },
});
```

The bucket must already exist. yota needs to list it as well as read and write objects. Without list permission, S3 answers 403 instead of 404 for a missing key.

## Docs

- [The S3-compatible Store](https://github.com/kelue/yota/blob/main/docs/configuration.md#the-s3-compatible-store): settings and permissions
- [Lambda + S3](https://github.com/kelue/yota/blob/main/docs/deploy/lambda-s3.md) and [Node + S3 or R2](https://github.com/kelue/yota/blob/main/docs/deploy/node-s3-r2.md)

MIT licensed.
