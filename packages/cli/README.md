# @yotajs/cli

The `yota` command for [yota](https://github.com/kelue/yota), a self-hosted server for Expo over-the-air updates. It publishes Updates, pauses and rolls back Release lines, runs the Node Host, and checks a deployment the way a device does.

## Install

```bash
npm install --global @yotajs/cli
```

It needs Node.js 22 or newer.

## Usage

`yota` writes straight to your Store with your own credentials. It reads the same `YOTA_*` environment variables as the server.

```bash
yota publish --app-dir . --platform ios            # expo export, then upload and make it the Head
yota pause --runtime-version 1.0.0                 # stop a bad Update from spreading
yota rollback --runtime-version 1.0.0 --to <id>    # or --embedded
yota history --runtime-version 1.0.0
yota serve --port 8787                             # run the Node Host
yota verify --url https://ota.example.com --app my-app --platform ios --runtime-version 1.0.0
```

## Docs

- [The `yota` command](https://github.com/kelue/yota/blob/main/docs/cli.md): every command and option
- [Configuration](https://github.com/kelue/yota/blob/main/docs/configuration.md)
- [Setting up your app](https://github.com/kelue/yota/blob/main/docs/app-setup.md): keys, the update URL and moving off a hosted service

MIT licensed.
