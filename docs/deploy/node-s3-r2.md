# Node + S3 or R2

The server runs on your own VM or container platform, and Updates live in a bucket: AWS S3, Cloudflare R2 through its S3 API, or any S3-compatible service. Publishing from CI is easy, because it only needs the bucket. The server keeps no state, so you can run more than one.

## 1. Create the bucket and credentials

- **AWS S3:** create a private bucket. Make two IAM credentials:
  - one for the server: `s3:GetObject` on its objects and `s3:ListBucket` on the bucket;
  - one for publishing: those, plus `s3:PutObject`.

  Without `s3:ListBucket`, S3 answers 403 for keys that don't exist yet, and yota can't tell that from a real denial (see [deploying.md](../deploying.md#bucket-permissions)).
- **Cloudflare R2:** create a bucket and two R2 API tokens scoped to it: "Object Read only" for the server, and "Object Read & Write" for publishing. The endpoint is `https://<account id>.r2.cloudflarestorage.com` and the region is `auto`.

## 2. Run the server

```bash
docker build -t yota .
```

For S3, with signed Asset URLs so devices download straight from the bucket:

```bash
docker run -d --name yota --restart unless-stopped -p 3000:3000 \
  -e YOTA_APPS=my-app \
  -e YOTA_APP_MY_APP_PRIVATE_KEY="$(cat keys/private-key.pem)" \
  -e YOTA_PUBLIC_URL=https://ota.example.com \
  -e YOTA_STORE=s3 -e YOTA_STORE_BUCKET=my-updates -e AWS_REGION=eu-west-1 \
  -e AWS_ACCESS_KEY_ID=<server key> -e AWS_SECRET_ACCESS_KEY=<server secret> \
  -e YOTA_ASSET_DELIVERY=signed \
  yota
```

For R2, use the same command with these differences:
- `YOTA_STORE_REGION=auto` and `YOTA_STORE_ENDPOINT=https://<account id>.r2.cloudflarestorage.com` instead of `AWS_REGION`;
- the read-only token's key and secret.

R2 doesn't charge for egress, so signed delivery straight from R2 costs nothing per GB.

Without Docker, run `yota serve` with the same variables. As with any Node Host, put HTTPS in front and set `YOTA_PUBLIC_URL` (see [Node + local disk](node-local-disk.md#2-put-https-in-front)).

## 3. Publish

From your machine or CI, with the publishing credentials:

```bash
YOTA_APPS=my-app YOTA_STORE=s3 YOTA_STORE_BUCKET=my-updates AWS_REGION=eu-west-1 \
AWS_ACCESS_KEY_ID=<publish key> AWS_SECRET_ACCESS_KEY=<publish secret> \
  yota publish --app-dir ./my-app
```

For R2, use the same region and endpoint settings as the server.

## 4. Verify

```bash
yota verify --url https://ota.example.com --app my-app --platform ios \
  --runtime-version <rv> --certificate ./certs/certificate.pem
```

Then run the [release checklist](../app-setup.md#release-checklist-on-a-device) on a device.

## Going further

- **Asset delivery.** `signed` sends devices to the bucket, so the server only answers Update checks. With S3, the per-GB egress then dominates the bill as you grow. Put CloudFront in front with `YOTA_ASSET_DELIVERY=public`, or move the bucket to R2. See [deploying.md](../deploying.md#asset-delivery) and [costs.md](../costs.md).
- **More than one server.** Run as many instances as you like behind a load balancer. Release states are written with conditional writes, so publishing stays safe too.

Store settings are in [configuration.md](../configuration.md#the-s3-compatible-store).
