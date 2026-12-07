# @yotajs/host-node

Runs the [yota](https://github.com/kelue/yota) server on Node, over `node:http`. It works with the local-disk Store or an S3-compatible bucket, on a VM or in a container.

## Usage

Most people run it with `yota serve` from [`@yotajs/cli`](https://www.npmjs.com/package/@yotajs/cli), configured with `YOTA_*` environment variables:

```bash
export YOTA_APPS=my-app YOTA_APP_MY_APP_PRIVATE_KEY_FILE=keys/private-key.pem
export YOTA_STORE=fs YOTA_STORE_ROOT=/var/lib/yota
yota serve --port 8787
```

The Docker image `ghcr.io/kelue/yota` runs the same server.

To start it from your own code:

```bash
npm install @yotajs/core @yotajs/host-node
```

```ts
import { configFromEnv } from "@yotajs/core";
import { createHandler, startNodeHost } from "@yotajs/host-node";

const handler = await createHandler(configFromEnv(process.env));
await startNodeHost({ handler, port: 8787 });
```

## Docs

- [Node + local disk](https://github.com/kelue/yota/blob/main/docs/deploy/node-local-disk.md) and [Node + S3 or R2](https://github.com/kelue/yota/blob/main/docs/deploy/node-s3-r2.md)
- [Configuration](https://github.com/kelue/yota/blob/main/docs/configuration.md), including running behind a proxy and in Docker

MIT licensed.
