# @yotajs/host-lambda

Runs the [yota](https://github.com/kelue/yota) server on AWS Lambda, behind an API Gateway HTTP API or a Lambda Function URL, with Updates in S3. It's configured with the same `YOTA_*` environment variables as every Host, and it can read the Apps' signing keys from AWS Secrets Manager (`YOTA_KEYS_SECRET_ID`).

## Usage

The [Lambda + S3 guide](https://github.com/kelue/yota/blob/main/docs/deploy/lambda-s3.md) builds `yota-lambda.zip`, the Host bundled into one file, and deploys it with the repository's [SAM template](https://github.com/kelue/yota/blob/main/packages/host-lambda/template.yaml). The template adds an S3 bucket, a read-only role and an HTTP API. Each release also attaches a ready-built `yota-lambda.zip` to its [`@yotajs/host-lambda` GitHub Release](https://github.com/kelue/yota/releases).

To bundle the handler yourself:

```bash
npm install @yotajs/host-lambda
```

```ts
export { handler } from "@yotajs/host-lambda";
```

## Docs

- [Lambda + S3](https://github.com/kelue/yota/blob/main/docs/deploy/lambda-s3.md): the deployment guide
- [The Lambda Host](https://github.com/kelue/yota/blob/main/docs/configuration.md#the-lambda-host): its settings

MIT licensed.
