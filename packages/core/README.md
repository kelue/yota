# @yotajs/core

The runtime-agnostic core of [yota](https://github.com/kelue/yota), a self-hosted server for Expo over-the-air updates. It speaks the [Expo Updates protocol](https://docs.expo.dev/technical-specs/expo-updates-1/) to the stock `expo-updates` client and runs anywhere with web-standard `Request` and `Response`.

It contains:

- **`createServer`**, a `(request: Request) => Promise<Response>` handler. It answers Update checks with signed Manifests and serves Assets.
- **The Publisher:** `publish`, `pause`, `resume`, `rollBackToUpdate`, `rollBackToEmbedded` and `history`. These write Updates and Release states straight to a Store.
- **`verifyUpdateCheck`**, which checks a deployment the way a device does.
- **The `Store` contract**, with an in-memory Store (`createMemoryStore`) and the conformance suite at `@yotajs/core/conformance`.

You only need this package directly to build your own Host or Store. To run a server, use a Host such as [`@yotajs/host-node`](https://www.npmjs.com/package/@yotajs/host-node) or the [`yota` command](https://www.npmjs.com/package/@yotajs/cli).

## Install

```bash
npm install @yotajs/core
```

## Example

```ts
import { createMemoryStore, createServer } from "@yotajs/core";

const handler = createServer({
  store: createMemoryStore(),
  // The App's code signing private key, as PEM text.
  apps: { "my-app": { privateKey: privateKeyPem } },
});

// Devices ask https://<your host>/my-app/manifest.
const response = await handler(request);
```

## Docs

- [Writing a Store](https://github.com/kelue/yota/blob/main/docs/writing-a-store.md): the contract and the conformance suite
- [Configuration](https://github.com/kelue/yota/blob/main/docs/configuration.md): the `YOTA_*` variables every Host reads, through `configFromEnv`
- [CONTEXT.md](https://github.com/kelue/yota/blob/main/CONTEXT.md): what Update, Release line, Head, Store and Host mean here

MIT licensed.
