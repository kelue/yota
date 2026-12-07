# @yotajs/store-r2

A [yota](https://github.com/kelue/yota) Store on a Cloudflare R2 bucket binding, for the Worker Host. It supports `proxied` and `public` Asset delivery.

## Install

```bash
npm install @yotajs/store-r2
```

## Usage

[`@yotajs/host-worker`](https://www.npmjs.com/package/@yotajs/host-worker) opens it when `YOTA_STORE=r2`, from the binding named in `YOTA_STORE_BINDING` (`UPDATES` by default). To use it in your own Worker:

```ts
import { createR2Store } from "@yotajs/store-r2";

const store = createR2Store({ bucket: env.UPDATES });
```

A binding only exists inside a Worker. To publish from your machine, `yota publish` writes to the same bucket through R2's S3 API with [`@yotajs/store-s3`](https://www.npmjs.com/package/@yotajs/store-s3).

## Docs

- [Worker + R2](https://github.com/kelue/yota/blob/main/docs/deploy/worker-r2.md): deploying with this Store
- [The R2 binding Store](https://github.com/kelue/yota/blob/main/docs/configuration.md#the-r2-binding-store)

MIT licensed.
