# @yotajs/store-fs

A [yota](https://github.com/kelue/yota) Store that keeps Updates on local disk. It runs on Node only and suits a single VM or container. Devices fetch Assets through the Host (`proxied` delivery).

## Install

```bash
npm install @yotajs/store-fs
```

## Usage

Most setups never import it. `yota serve` and `yota publish` open it when `YOTA_STORE=fs`, with the directory in `YOTA_STORE_ROOT`:

```bash
export YOTA_STORE=fs YOTA_STORE_ROOT=/var/lib/yota
```

To use it in code, pass it to `createServer` or the Publisher from [`@yotajs/core`](https://www.npmjs.com/package/@yotajs/core):

```ts
import { createFileStore } from "@yotajs/store-fs";

const store = createFileStore({ root: "/var/lib/yota" });
```

## Docs

- [Node + local disk](https://github.com/kelue/yota/blob/main/docs/deploy/node-local-disk.md): deploying with this Store
- [Configuration](https://github.com/kelue/yota/blob/main/docs/configuration.md)

MIT licensed.
