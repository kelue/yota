# Worker + R2

The server runs as a Cloudflare Worker, and Updates live in an R2 bucket bound to it. R2 doesn't charge for egress, and Workers' free plan covers small apps. [`packages/host-worker/wrangler.jsonc`](../../packages/host-worker/wrangler.jsonc) is the template: the Worker, its vars, and the bucket bound as `UPDATES`.

You need a Cloudflare account, plus Node.js 22+ and pnpm. Wrangler comes with the repository's dependencies.

## 1. Configure the template

From a clone of this repository, run `pnpm install`, then edit `packages/host-worker/wrangler.jsonc`:

- **`YOTA_APPS`:** your App slugs, comma-separated.
- **`bucket_name`:** the R2 bucket to create (default `yota-updates`).
- **`name`:** the Worker's name. It becomes part of its URL.

The other vars select the R2 binding Store (`YOTA_STORE=r2`, binding `UPDATES`) and proxied Asset delivery. Any `YOTA_*` setting from [configuration.md](../configuration.md) can be added under `vars`.

## 2. Create the bucket and add the keys

From `packages/host-worker`:

```bash
npx wrangler r2 bucket create yota-updates
```

For code signing, add each App's private key as a Worker secret:

```bash
npx wrangler secret put YOTA_APP_MY_APP_PRIVATE_KEY < ../../keys/private-key.pem
```

## 3. Deploy

```bash
npx wrangler deploy
```

The update URL is the Worker's URL plus `/<app>/manifest`, such as `https://yota.<your subdomain>.workers.dev/my-app/manifest`. To use your own domain, add a route or custom domain to the Worker in Cloudflare.

## 4. Publish over R2's S3 API

`yota publish` runs on your machine or in CI, which can't use a Worker binding. It writes to the same bucket over R2's S3-compatible API. Both Stores use the same object layout. Create an R2 API token with **Object Read & Write** access to the bucket, then:

```bash
YOTA_APPS=my-app YOTA_STORE=s3 YOTA_STORE_BUCKET=yota-updates YOTA_STORE_REGION=auto \
YOTA_STORE_ENDPOINT=https://<account id>.r2.cloudflarestorage.com \
AWS_ACCESS_KEY_ID=<token access key> AWS_SECRET_ACCESS_KEY=<token secret> \
  yota publish --app-dir ./my-app
```

If you set `YOTA_STORE_PREFIX` on the Worker, publish with the same prefix.

## 5. Verify

```bash
yota verify --url https://yota.<your subdomain>.workers.dev --app my-app --platform ios \
  --runtime-version <rv> --certificate ./certs/certificate.pem
```

Then run the [release checklist](../app-setup.md#release-checklist-on-a-device) on a device.

## Going further

- **Keep Asset requests off the Worker.** Connect a custom domain to the bucket and set `YOTA_ASSET_DELIVERY=public` with `YOTA_ASSET_BASE_URL=https://<that domain>`. Use a custom domain rather than the bucket's `r2.dev` URL, which Cloudflare intends for development.
- **Signed URLs.** The R2 binding can't sign URLs. For `signed` delivery, set `YOTA_STORE=s3` with R2's S3 endpoint, and add `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` as Worker secrets.
- **Logs.** The template turns on Workers Logs. Each Update check is one JSON line.

Worker-specific settings are in [configuration.md](../configuration.md#the-worker-host).
