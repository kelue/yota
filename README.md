# yota

**Your OTA.** A self-hosted server for over-the-air updates in Expo and React Native apps. It speaks the [Expo Updates protocol](https://docs.expo.dev/technical-specs/expo-updates-1/), so your app keeps using the stock `expo-updates` client. You point it at your own infrastructure instead of a hosted update service.

> **Status: 1.0.0 is released.** It covers everything in the [v1 spec (issue #1)](https://github.com/kelue/yota/issues/1):
>
> - the protocol core, with code signing;
> - pause and rollback;
> - the local-disk, S3 and R2 Stores;
> - the Node, Lambda and Worker Hosts.
>
> Install the `yota` command with `npm install --global` [`@yotajs/cli`](https://www.npmjs.com/package/@yotajs/cli), on Node.js 22 or newer. The Node Host is also the Docker image `ghcr.io/kelue/yota`, and each [`@yotajs/host-lambda` release](https://github.com/kelue/yota/releases) carries a ready-built `yota-lambda.zip`. The Stores and Hosts are on npm under `@yotajs` too. The [deployment guides](docs/deploying.md) cover each setup. Contributions welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Why this exists

Hosted OTA services usually charge per monthly active user. That's reasonable while your app is small. Once it isn't, the update bill can grow faster than anything else you run. The update protocol itself is small and public: one endpoint that answers "what should I run?", some static files, and a signature. yota implements that protocol on infrastructure you already pay for.

To be clear about cost: yota doesn't make hosting free. You still pay your cloud provider for requests, storage and bandwidth. For most apps that's a small fraction of per-user pricing, and the deployment targets below were picked to stay cheap. Cloudflare R2, for example, doesn't charge for egress.

## What changes in your app

Your JavaScript doesn't change. `checkForUpdateAsync`, `fetchUpdateAsync`, `reloadAsync` and `useUpdates` work as before. What changes is your app config:

```ts
// app.config.ts
updates: {
  url: "https://ota.example.com/my-app/manifest",
  codeSigningCertificate: "./certs/certificate.pem",
  codeSigningMetadata: { keyid: "my-app", alg: "rsa-v1_5-sha256" },
},
```

Then ship one new store build so the binary carries the new URL and certificate. From then on, updates come from your server. [docs/app-setup.md](docs/app-setup.md) walks through it: keys, the Channel header, moving off a hosted service, a release checklist for a real device, and rotating the signing key.

The usual OTA rule still applies: an update only reaches binaries with the exact same `runtimeVersion`, and native changes still need a store release. yota can't change that, because it's how React Native works.

## Where it runs

You pick where the server runs (the Host) and where updates are kept (the Store) separately:

| Host | Store | Good for |
| --- | --- | --- |
| AWS Lambda | S3 | Teams already on AWS. This is the setup yota grew out of. |
| Cloudflare Worker | R2 | Lowest cost: no egress fees, generous free tier |
| Node server (VM or container) | Local disk | The simplest single-box setup |
| Any of the above | Any S3-compatible bucket (S3, R2, MinIO...) | Mixing and matching, e.g. a VM serving from R2 |

[docs/deploying.md](docs/deploying.md) has a getting-started guide for each of these, and [docs/costs.md](docs/costs.md) estimates what each one costs at 10,000, 100,000 and 1 million monthly users.

Need a different Store? [docs/writing-a-store.md](docs/writing-a-store.md) explains the contract and the conformance suite every Store passes.

Every Host is configured with the same `YOTA_*` environment variables. [docs/configuration.md](docs/configuration.md) lists them, along with `yota serve` for the Node Host. [docs/cli.md](docs/cli.md) covers the `yota` command, including `yota verify`, which checks a deployment the way a device does.

## How it works

1. `yota publish` runs `expo export`, uploads the bundles and assets to your Store, and makes the new update the head of its channel.
2. When the app launches, `expo-updates` asks your server what to run. The server answers with a signed manifest for the newest update, or tells the app there's nothing new.
3. When an update turns out to be bad, `yota pause` stops it from spreading, and `yota rollback` sends devices back to an earlier update or to the version shipped in the binary.

The words used here (update, channel, head, Store, Host) have precise meanings in this project. They're defined in [CONTEXT.md](CONTEXT.md).

## Origins

yota started as an internal tool at a company whose OTA bill had become a real line item. This repository is a clean-room rewrite built from the public protocol spec, opened up because other teams kept solving the same problem on their own.

yota is not affiliated with or endorsed by Expo. "Expo" and "EAS" are trademarks of 650 Industries, Inc.

## License

[MIT](LICENSE)
