# @yotajs/host-worker

Runs the [yota](https://github.com/kelue/yota) server as a Cloudflare Worker, with Updates in an R2 bucket binding or an S3-compatible bucket. R2 doesn't charge for egress, so this is yota's lowest-cost setup.

## Install

```bash
npm install @yotajs/host-worker
```

## Usage

Make the package your Worker's entry point:

```ts
// src/index.ts
export { default } from "@yotajs/host-worker";
```

Then configure it with `YOTA_*` vars and an R2 binding in your Wrangler config. The repository's [`wrangler.jsonc`](https://github.com/kelue/yota/blob/main/packages/host-worker/wrangler.jsonc) is a template. Put the Apps' private keys in Worker secrets, not vars.

## Docs

- [Worker + R2](https://github.com/kelue/yota/blob/main/docs/deploy/worker-r2.md): the deployment guide
- [The Worker Host](https://github.com/kelue/yota/blob/main/docs/configuration.md#the-worker-host): its settings

MIT licensed.
