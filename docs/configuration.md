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
| `YOTA_STORE` | yes | The Store: `fs` for the local-disk Store, `s3` for an S3-compatible bucket. The R2 Store adds its own kind. |
| `YOTA_STORE_ROOT` | for `fs` | The directory the local-disk Store keeps its files in. |
| `YOTA_STORE_BUCKET` | for `s3` | The bucket, which must already exist. |
| `YOTA_STORE_REGION` | no | For `s3`: the bucket's region. Defaults to `AWS_REGION`, then `AWS_DEFAULT_REGION`, then `us-east-1`. Use `auto` for R2. |
| `YOTA_STORE_ENDPOINT` | no | For `s3`: the S3 API endpoint of a service other than AWS, such as `http://minio:9000`. Defaults to `AWS_ENDPOINT_URL_S3`, then `AWS_ENDPOINT_URL`, then AWS S3 in the region. |
| `YOTA_STORE_PREFIX` | no | For `s3`: a key prefix, so several deployments can share a bucket. |
| `YOTA_STORE_PATH_STYLE` | no | For `s3`: `true` to put the bucket in the URL path (`endpoint/bucket/key`), `false` for the bucket's own host name. Defaults to `true` with an endpoint, which is what MinIO needs, and `false` for AWS. |
| `YOTA_ASSET_DELIVERY` | no | How devices fetch Assets: `proxied` (through the Host, the default), `public` or `signed`. The Store must support the mode. The local-disk Store supports `proxied` only; the S3-compatible Store supports all three. |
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

## Health and logs

`GET {base}/healthz` answers `200 ok` while the server is up, for load balancers and uptime checks.

Every Host writes one JSON line per Update check:

```json
{"level":"info","event":"updateCheck","app":"my-app","channel":"production","runtimeVersion":"1.0.0","platform":"ios","outcome":"manifest","updateId":"…","signed":true,"status":200}
```

`outcome` is one of `manifest`, `noUpdateAvailable`, `rollBackToEmbedded`, `badRequest`, `notAcceptable` or `error`. Errors, such as a signature request for an App with no key, are separate lines with `"level":"error"`. Log lines never contain keys, credentials, signatures or URLs.
