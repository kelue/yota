# Deploying yota

yota splits a deployment into a **Host**, where the server runs, and a **Store**, where Updates are kept. Pick each separately. These four setups are the ones with a guide:

| Setup | Good for | Guide |
| --- | --- | --- |
| AWS Lambda + S3 | Teams already on AWS. One template creates everything. | [Lambda + S3](deploy/lambda-s3.md) |
| Cloudflare Worker + R2 | The lowest bill: no egress fees, and a free tier that covers small apps | [Worker + R2](deploy/worker-r2.md) |
| Node + local disk | The simplest setup: one VM or container, nothing else | [Node + local disk](deploy/node-local-disk.md) |
| Node + S3 or R2 | A server you run, with Updates in a bucket. With R2, egress is free. | [Node + S3 or R2](deploy/node-s3-r2.md) |

[costs.md](costs.md) estimates each one's monthly bill at a few sizes. [configuration.md](configuration.md) is the reference for every setting. Once the server is up, [app-setup.md](app-setup.md) points your app at it.

Every guide ends the same way:
1. Publish with `yota publish`.
2. Check the deployment with `yota verify`, which sends an Update check like a device's, verifies the signature, and downloads every Asset.
3. Run the [release checklist](app-setup.md#release-checklist-on-a-device) on a real device.

## Asset delivery

The Update check is small: one request, one Manifest. Most of the bytes are Assets, the JavaScript bundle and images each device downloads once per Update. How devices fetch them decides most of what yota costs to run. `YOTA_ASSET_DELIVERY` picks one of three modes:

| Mode | Devices download Assets from | Good | Watch out for |
| --- | --- | --- | --- |
| `proxied` (default) | The Host, which streams them from the Store | Works with every Store. Nothing but the Host is public. | Every byte passes through the Host. On Lambda, responses are capped at 6 MB (about 4.5 MB of binary after base64), too small for many bundles. |
| `signed` | The bucket, through a URL the Host signs for each Update check (`YOTA_ASSET_URL_EXPIRY`, default 6 hours) | The bucket stays private, and the Host only answers Update checks | S3 only (S3, R2's S3 API, MinIO). The bucket's egress price applies. Nothing caches the downloads. |
| `public` | A public URL in front of the bucket: a CDN, or the bucket's own public domain (`YOTA_ASSET_BASE_URL`) | A CDN can cache Assets and is often cheaper per GB. Asset responses are immutable, so caches can keep them forever. | Assets are readable by anyone who has the URL. They're content-addressed, so the URL is hard to guess, but not secret. |

Assets are public in practice in every mode: any device that checks for Updates can download them. Code signing protects the Manifest, and the Manifest pins each Asset's hash. So `public` delivery doesn't weaken what devices trust, only who can fetch the bytes.

Rules of thumb:

- **On Lambda,** use `signed` (the template's default) or `public`. `proxied` breaks on large bundles.
- **Where egress costs money** (S3, a VM with a small transfer allowance), put a CDN in front with `public` once traffic grows, or keep the bucket in R2, which doesn't charge for egress. [costs.md](costs.md) shows where that starts to matter.
- **On a Worker with R2,** `proxied` is fine: R2 egress is free and Worker requests are cheap. Use `public` with a custom domain on the bucket if you'd rather keep Asset requests off the Worker.

## Bucket permissions

**Give every S3 credential that reads the bucket `s3:ListBucket`, not just `s3:GetObject`.** Without list permission, S3 answers 403 instead of 404 for a key that doesn't exist. yota then can't tell "nothing published yet" from "not allowed", so a new Release line fails instead of answering "no update available". When it happens, the error says so.

| Who | Needs |
| --- | --- |
| The server | `s3:GetObject` on the bucket's objects, `s3:ListBucket` on the bucket |
| Whoever publishes (`yota publish`, `pause`, `rollback`) | Also `s3:PutObject` on the objects |

R2 API tokens with "Object Read & Write" access, or "Object Read only" for the server, cover the same operations.
