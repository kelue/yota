# Lambda + S3

One AWS SAM template, [`packages/host-lambda/template.yaml`](../../packages/host-lambda/template.yaml), creates the whole setup:

- the function on Node.js 24 (arm64);
- an HTTP API that sends every request to it;
- a private bucket, kept if you delete the stack;
- a role that can only read the bucket and your keys secret.

Devices download Assets straight from the bucket with signed URLs.

You need an AWS account, the [AWS SAM CLI](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/install-sam-cli.html), and credentials that can create those resources. You also need Node.js 22+ and pnpm for the build.

## 1. Build the artifact

From a clone of this repository:

```bash
pnpm install && pnpm --filter @yotajs/host-lambda zip
```

That writes `packages/host-lambda/build/yota-lambda.zip`: the Lambda Host and everything it needs, bundled into one file.

## 2. Put the signing keys in a secret

If your app uses code signing (see [app-setup.md](../app-setup.md)), store each App's private key in one Secrets Manager secret, as a JSON object from App slug to PEM:

```bash
aws secretsmanager create-secret --name yota/signing-keys \
  --secret-string "$(jq -n --rawfile key keys/private-key.pem '{"my-app": $key}')"
```

Note the ARN it prints. The function reads the secret once per container.

## 3. Deploy

```bash
sam deploy --guided --template-file packages/host-lambda/template.yaml --capabilities CAPABILITY_IAM
```

SAM uploads the zip and asks for the parameters:

- **`Apps`:** your App slugs, comma-separated, such as `my-app`.
- **`KeysSecretArn`:** the ARN from step 2, or empty for no code signing.
- **`AssetDelivery`:** keep `signed`. `proxied` streams Assets through the function, and Lambda responses can't exceed 6 MB.
- **`DefaultChannel`:** the Channel for checks that don't name one.

The stack's outputs are what you need next:

| Output | Use |
| --- | --- |
| `UpdateUrl` | `updates.url` in the app config |
| `ServerUrl` | `yota verify --url` |
| `BucketName` | `YOTA_STORE_BUCKET` when you publish |

## 4. Publish

Publish from your machine or CI. Its credentials need `s3:PutObject`, `s3:GetObject` and `s3:ListBucket` on the bucket:

```bash
YOTA_APPS=my-app YOTA_STORE=s3 YOTA_STORE_BUCKET=<BucketName> AWS_REGION=<region> \
  yota publish --app-dir ./my-app
```

A `yota.config.json` in the app directory saves repeating the variables. See [the CLI docs](../cli.md).

## 5. Verify

```bash
yota verify --url <ServerUrl> --app my-app --platform ios --runtime-version <rv> \
  --certificate ./certs/certificate.pem
```

Then run the [release checklist](../app-setup.md#release-checklist-on-a-device) on a device.

## Going further

- **A custom domain or CloudFront.** Set `YOTA_PUBLIC_URL` on the function to the domain devices use, so Manifest URLs are built from it.
- **Asset egress.** Signed URLs go straight to S3, so devices pay S3's internet egress price per GB. Past a few hundred GB a month, CloudFront in front of the bucket with `YOTA_ASSET_DELIVERY=public` is cheaper. See [costs.md](../costs.md).
- **A Function URL instead of the HTTP API.** It also works: the Host takes both event formats, and it saves API Gateway's per-request charge. The template uses the HTTP API.
- **Named stages.** If you put the API behind a named stage, set `YOTA_BASE_PATH=/<stage>`.

Lambda-specific settings and limits are in [configuration.md](../configuration.md#the-lambda-host).
