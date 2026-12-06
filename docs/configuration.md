# Configuration

Every Host reads the same configuration from environment variables. The variables map onto one shape, `YotaConfig` in `@yotajs/core`, which you can also build in code and check with `validateConfig`. Invalid configuration fails at startup with every problem listed. Errors name variables, never key material.

## Environment variables

| Variable | Required | Meaning |
| --- | --- | --- |
| `YOTA_APPS` | yes | The App slugs this deployment serves, comma-separated, such as `my-app,other-app`. A slug is the App's part of the update URL: letters, digits, `.`, `_` and `-`, starting with a letter or digit. |
| `YOTA_APP_<NAME>_KEY_ID` | no | The App's Key ID, matching `codeSigningMetadata.keyid` in the app config. Defaults to the slug. |
| `YOTA_APP_<NAME>_PRIVATE_KEY` | no | The App's code signing private key as PEM text. Both the PKCS#1 file `expo-updates codesigning:generate` writes and PKCS#8 work. Escaped `\n` is read as a newline, for platforms that can't hold multi-line values. |
| `YOTA_APP_<NAME>_PRIVATE_KEY_FILE` | no | The path of the App's PEM file, instead of the PEM text. Node Host only. |
| `YOTA_DEFAULT_CHANNEL` | no | The Channel for Update checks that don't name one. Defaults to `production`. |
| `YOTA_BASE_PATH` | no | A path prefix to mount under, such as `/updates`. Defaults to none. |
| `YOTA_STORE` | yes | The Store: `fs` for the local-disk Store, `s3` for an S3-compatible bucket, `r2` for an R2 binding (Worker Host only). |
| `YOTA_STORE_ROOT` | for `fs` | The directory the local-disk Store keeps its files in. |
| `YOTA_STORE_BUCKET` | for `s3` | The bucket, which must already exist. |
| `YOTA_STORE_REGION` | no | For `s3`: the bucket's region. Defaults to `AWS_REGION`, then `AWS_DEFAULT_REGION`, then `us-east-1`. Use `auto` for R2. |
| `YOTA_STORE_ENDPOINT` | no | For `s3`: the S3 API endpoint of a service other than AWS, such as `http://minio:9000`. Defaults to `AWS_ENDPOINT_URL_S3`, then `AWS_ENDPOINT_URL`, then AWS S3 in the region. |
| `YOTA_STORE_PREFIX` | no | For `s3` and `r2`: a key prefix, so several deployments can share a bucket. |
| `YOTA_STORE_BINDING` | no | For `r2`: the R2 binding's name in the Wrangler config. Defaults to `UPDATES`. |
| `YOTA_STORE_PATH_STYLE` | no | For `s3`: `true` to put the bucket in the URL path (`endpoint/bucket/key`), `false` for the bucket's own host name. Defaults to `true` with an endpoint, which is what MinIO needs, and `false` for AWS. |
| `YOTA_ASSET_DELIVERY` | no | How devices fetch Assets: `proxied` (through the Host, the default), `public` or `signed`. The Store must support the mode. The local-disk Store supports `proxied` only, the R2 binding Store `proxied` and `public`, and the S3-compatible Store all three. |
| `YOTA_ASSET_BASE_URL` | for `public` | The http(s) URL in front of the Store, such as a CDN. |
| `YOTA_ASSET_URL_EXPIRY` | no | For `signed`: how long signed URLs last, in seconds. Defaults to 21600 (6 hours). |

`<NAME>` is the App slug in uppercase, with every other character turned into `_`. So `my-app` is `MY_APP`, and its key goes in `YOTA_APP_MY_APP_PRIVATE_KEY`. Two slugs that map to the same name are an error, and so is a `YOTA_APP_*` variable for an App that isn't in `YOTA_APPS`. That catches typos.

An App without a key still answers Update checks that don't ask for a signature. A device built with code signing gets a 500, and the log names the App.

## The S3-compatible Store

`YOTA_STORE=s3` keeps everything in one bucket on AWS S3 or any service with the S3 API, such as MinIO or R2's S3 endpoint. It signs requests itself with SigV4 over `fetch`, so it runs on every Host.

Credentials never go in the yota configuration. The Node Host and the CLI read the standard AWS variables: `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and `AWS_SESSION_TOKEN` for temporary credentials. Give them these permissions on the bucket:

- `s3:GetObject` and `s3:PutObject` on its objects.
- `s3:ListBucket` on the bucket. yota lists a Release line's Updates, and without list permission S3 answers 403 instead of 404 for a missing key, so yota can't tell "not published yet" from "not allowed". The error message says so when it happens.

The service must support conditional writes (`If-Match` and `If-None-Match: *` on `PutObject`). That's how two publishes to the same Release line can't overwrite each other. AWS S3, MinIO and R2 all do.

With `YOTA_ASSET_DELIVERY=public`, set `YOTA_ASSET_BASE_URL` to the URL that serves the bucket's root, such as the bucket's public URL or a CDN in front of it. Asset URLs are that base URL plus the object key, `{prefix}/apps/{app}/assets/{address}`. With `signed`, devices get presigned `GET` URLs straight into the private bucket.

For example, against a local MinIO:

```bash
YOTA_APPS=my-app \
YOTA_STORE=s3 YOTA_STORE_BUCKET=yota YOTA_STORE_ENDPOINT=http://localhost:9000 \
AWS_ACCESS_KEY_ID=minioadmin AWS_SECRET_ACCESS_KEY=minioadmin \
YOTA_ASSET_DELIVERY=signed \
yota serve
```

## The R2 binding Store

`YOTA_STORE=r2` keeps everything in a Cloudflare R2 bucket bound to the Worker, through the binding itself, so it only works in [the Worker Host](#the-worker-host). It needs no S3 credentials, and R2 doesn't charge for egress. It supports `proxied` and `public` Asset delivery. Signed URLs need S3 credentials, so for `signed`, use the S3-compatible Store against R2's S3 endpoint instead.

It uses the same object layout as the S3-compatible Store, so the usual setup is to publish over R2's S3 API from the CLI and serve from the binding in the Worker. Give both the same bucket and prefix. To publish, create an R2 API token with read and write access to the bucket, and use its access key:

```bash
YOTA_APPS=my-app YOTA_STORE=s3 YOTA_STORE_BUCKET=my-updates YOTA_STORE_REGION=auto \
YOTA_STORE_ENDPOINT=https://<account id>.r2.cloudflarestorage.com \
AWS_ACCESS_KEY_ID=<token access key> AWS_SECRET_ACCESS_KEY=<token secret> \
yota publish
```

## The Node Host and `yota serve`

`yota serve` runs the Node Host with the configuration above, plus:

| Variable | Flag | Meaning |
| --- | --- | --- |
| `YOTA_PORT`, then `PORT` | `--port` | The port to listen on. Defaults to 3000. |
| `YOTA_HOST` | `--host` | The address to listen on. Defaults to `0.0.0.0`. |
| `YOTA_PUBLIC_URL` | | The origin devices reach the server at, such as `https://ota.example.com`. Set it when a proxy in front terminates TLS: Manifest Asset URLs are built from it. Without it they come from the request's `Host` header over plain HTTP. |

For example:

```bash
YOTA_APPS=my-app \
YOTA_APP_MY_APP_PRIVATE_KEY_FILE=./keys/private-key.pem \
YOTA_STORE=fs YOTA_STORE_ROOT=/var/lib/yota \
YOTA_PUBLIC_URL=https://ota.example.com \
yota serve --port 8080
```

On SIGTERM or SIGINT the server stops accepting connections, finishes the requests in flight (for up to 10 seconds), and exits 0. A second signal stops it at once.

### Running in Docker

The repository's [`Dockerfile`](../Dockerfile) builds an image that runs `yota serve`, for VMs and container platforms. It's configured with the same environment variables, runs as the unprivileged `node` user (uid 1000), and listens on port 3000.

```bash
docker build -t yota .
```

```bash
docker run -d -p 3000:3000 -v yota-data:/data \
  -e YOTA_APPS=my-app -e YOTA_APP_MY_APP_PRIVATE_KEY="$(cat keys/private-key.pem)" \
  -e YOTA_PUBLIC_URL=https://ota.example.com yota
```

- **The `/data` volume** holds the local-disk Store: the image sets `YOTA_STORE=fs` and `YOTA_STORE_ROOT=/data`. Publish into the same directory, or set `YOTA_STORE=s3` and its variables to serve from a bucket instead. A host directory mounted there must be readable by uid 1000.
- **The healthcheck** requests `/healthz` every 30 seconds, on the port and base path from `YOTA_PORT` and `YOTA_BASE_PATH`. Set the port with `YOTA_PORT`, not `--port`, so the healthcheck finds it.
- **`docker stop`** sends SIGTERM, so the server drains and exits 0.

## The Lambda Host

`@yotajs/host-lambda` runs the server on AWS Lambda (Node.js 22 or newer), behind an API Gateway HTTP API or a Lambda Function URL. Set the function's handler to the package's exported `handler`. It reads the configuration above from the function's environment variables, plus:

| Variable | Meaning |
| --- | --- |
| `YOTA_KEYS_SECRET_ID` | The name or ARN of an AWS Secrets Manager secret holding the Apps' private keys, instead of `YOTA_APP_<NAME>_PRIVATE_KEY`. |
| `YOTA_PUBLIC_URL` | The origin devices reach the server at, when that isn't the API's or Function URL's own domain, such as a CloudFront distribution in front. Manifest Asset URLs are built from it. |

What's different on Lambda:

- **Store.** The Store must be `YOTA_STORE=s3`. Lambda supplies the credentials and `AWS_REGION`. The server only reads, so the function's role needs `s3:GetObject` on the objects and `s3:ListBucket` on the bucket (see [The S3-compatible Store](#the-s3-compatible-store)).
- **Keys.** Give each App's PEM in `YOTA_APP_<NAME>_PRIVATE_KEY`, or put them all in a Secrets Manager secret named by `YOTA_KEYS_SECRET_ID`. The secret string is a JSON object from App slug to PEM, such as `{"my-app": "-----BEGIN RSA PRIVATE KEY-----\n..."}`. The role needs `secretsmanager:GetSecretValue` on the secret, and `kms:Decrypt` if a customer managed key encrypts it. The secret is read once per container, on its first request. Entries for Apps the deployment doesn't serve are ignored, so one secret can serve several deployments. A key in both places is an error, and key files aren't read.
- **Events.** An HTTP API integration must use payload format version 2.0. Function URLs always do.
- **Stages.** With a named stage, the stage is part of the path devices request, such as `/prod/my-app/manifest`. Set `YOTA_BASE_PATH=/prod` to match.
- **Response size.** Lambda caps a response at 6 MB. Binary bodies are base64-encoded, which adds a third, so proxied delivery can't serve a binary Asset larger than about 4.5 MB. Hermes bundles are binary and often bigger than that. Use `YOTA_ASSET_DELIVERY=signed` or `public`, so devices download Assets straight from the bucket.
- **Signed URLs** are signed with the function's temporary credentials, so they stop working when those credentials expire, even if `YOTA_ASSET_URL_EXPIRY` is longer. Devices download Assets right after the Update check, so this rarely matters.

If the function can't start (invalid configuration, an unreadable secret), each request gets a 500 and the log gets a `"event":"startupError"` line saying why. The next request tries again.

### Deploying to Lambda

[`packages/host-lambda/template.yaml`](../packages/host-lambda/template.yaml) is an [AWS SAM](https://docs.aws.amazon.com/serverless-application-model/) template. It creates the function (Node.js 24, arm64), an HTTP API that sends every request to it, a private bucket, and a role that can only read the bucket and the keys secret. You need the AWS SAM CLI and AWS credentials that can create those.

1. Build the artifact, a single-file bundle at `packages/host-lambda/dist/yota-lambda.zip`:

   ```bash
   pnpm install && pnpm --filter @yotajs/host-lambda build
   ```

2. If your app uses code signing, put the keys in a secret, a JSON object from App slug to PEM:

   ```bash
   aws secretsmanager create-secret --name yota/signing-keys \
     --secret-string "$(jq -n --rawfile key keys/private-key.pem '{"my-app": $key}')"
   ```

3. Deploy. SAM uploads the zip and asks for the parameters: `Apps` (such as `my-app`), the secret's ARN as `KeysSecretArn` (or empty), and `AssetDelivery` (`signed` unless you have a reason).

   ```bash
   sam deploy --guided --template-file packages/host-lambda/template.yaml --capabilities CAPABILITY_IAM
   ```

4. The stack's outputs say what to do next. Put `UpdateUrl` in the app config as `updates.url`. Publish to `BucketName` with your own credentials, which need `s3:PutObject`, `s3:GetObject` and `s3:ListBucket` on it:

   ```bash
   YOTA_APPS=my-app YOTA_STORE=s3 YOTA_STORE_BUCKET=<BucketName> AWS_REGION=<region> \
     yota publish --app-dir ./my-app
   ```

5. Check the deployment as a device would, with `yota verify --url <ServerUrl> --app my-app ...` (see [the CLI docs](cli.md)).

Deleting the stack keeps the bucket, so published Updates are never deleted by accident.

## The Worker Host

`@yotajs/host-worker` runs the server as a Cloudflare Worker. Its default export is the Worker, so point Wrangler's `main` at it. Vars set the configuration above, and keys go in Worker secrets, which reach the Worker as variables: `YOTA_APP_<NAME>_PRIVATE_KEY`. The Store is `YOTA_STORE=r2` with an R2 binding, or `YOTA_STORE=s3` with `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` as secrets (use that for `signed` delivery). Key files aren't read.

If the Worker can't start (invalid configuration, a missing binding), each request gets a 500 and the log gets a `"event":"startupError"` line saying why. The next request tries again.

### Deploying a Worker

[`packages/host-worker/wrangler.jsonc`](../packages/host-worker/wrangler.jsonc) is a Wrangler template: the Worker, its vars, and an R2 bucket bound as `UPDATES`. Edit `YOTA_APPS` and the bucket name, then from `packages/host-worker`:

```bash
npx wrangler r2 bucket create yota-updates
```

```bash
npx wrangler secret put YOTA_APP_MY_APP_PRIVATE_KEY < ../../keys/private-key.pem
```

```bash
npx wrangler deploy
```

The update URL is the Worker's URL plus `/<app>/manifest`, such as `https://yota.<your subdomain>.workers.dev/my-app/manifest`. Publish to the bucket over R2's S3 API, as [the R2 binding Store](#the-r2-binding-store) describes, then check the Worker with `yota verify`.

## Health and logs

`GET {base}/healthz` answers `200 ok` while the server is up, for load balancers and uptime checks.

Every Host writes one JSON line per Update check:

```json
{"level":"info","event":"updateCheck","app":"my-app","channel":"production","runtimeVersion":"1.0.0","platform":"ios","outcome":"manifest","updateId":"…","signed":true,"status":200}
```

`outcome` is one of `manifest`, `noUpdateAvailable`, `rollBackToEmbedded`, `badRequest`, `notAcceptable` or `error`. Errors, such as a signature request for an App with no key, are separate lines with `"level":"error"`. Log lines never contain keys, credentials, signatures or URLs.
