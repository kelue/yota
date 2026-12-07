#!/usr/bin/env bash
# Deploys packages/host-lambda/template.yaml to LocalStack, as `sam deploy` would to AWS, with
# the e2e app's signing key in Secrets Manager. Then it prints how to reach the function and
# publish to its bucket. Run it from the repository root once LocalStack is up. Running it again
# updates the deployment.
#
#   e2e/localstack/deploy-lambda.sh
set -euo pipefail

export AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test AWS_REGION=us-east-1
export AWS_ENDPOINT_URL=http://localhost:4566
stack=yota-e2e
secret_name=yota/e2e-signing-keys

pnpm --filter @yotajs/host-lambda zip

secret=$(node -e 'const fs = require("node:fs");
  process.stdout.write(JSON.stringify({ e2e: fs.readFileSync(process.argv[1], "utf8") }))' \
  e2e/expo-app/signing/private-key.pem)
arn=$(aws secretsmanager create-secret --name "$secret_name" --secret-string "$secret" \
  --query ARN --output text 2>/dev/null ||
  aws secretsmanager put-secret-value --secret-id "$secret_name" --secret-string "$secret" \
    --query ARN --output text)

aws s3 mb s3://yota-e2e-artifacts >/dev/null 2>&1 || true
packaged=$(mktemp)
aws cloudformation package --template-file packages/host-lambda/template.yaml \
  --s3-bucket yota-e2e-artifacts --output-template-file "$packaged" >/dev/null
aws cloudformation deploy --template-file "$packaged" --stack-name "$stack" \
  --capabilities CAPABILITY_IAM \
  --parameter-overrides Apps=e2e "KeysSecretArn=$arn" AssetDelivery=signed

bucket=$(aws cloudformation describe-stacks --stack-name "$stack" \
  --query "Stacks[0].Outputs[?OutputKey=='BucketName'].OutputValue" --output text)
function=$(aws cloudformation describe-stack-resource --stack-name "$stack" \
  --logical-resource-id Server --query StackResourceDetail.PhysicalResourceId --output text)

# LocalStack's Hobby plan has no API Gateway v2, so the template's HTTP API is only a
# placeholder there. A Function URL sends the function the same payload format 2.0 events.
url=$(aws lambda get-function-url-config --function-name "$function" \
  --query FunctionUrl --output text 2>/dev/null ||
  aws lambda create-function-url-config --function-name "$function" --auth-type NONE \
    --query FunctionUrl --output text)

# LocalStack tells the function to reach S3 at LocalStack's Docker address, which a device
# can't reach, so presigned Asset URLs would lead nowhere. localhost.localstack.cloud reaches
# LocalStack both from Docker and from this machine, over HTTPS with a public certificate,
# which iOS accepts without an App Transport Security exception.
variables=$(aws lambda get-function-configuration --function-name "$function" \
  --query Environment.Variables --output json |
  node -e 'let input = ""; process.stdin.on("data", (chunk) => (input += chunk));
    process.stdin.on("end", () => {
      const variables = JSON.parse(input);
      variables.YOTA_STORE_ENDPOINT = "https://localhost.localstack.cloud:4566";
      process.stdout.write(JSON.stringify({ Variables: variables }));
    });')
aws lambda update-function-configuration --function-name "$function" \
  --environment "$variables" >/dev/null
aws lambda wait function-updated-v2 --function-name "$function"

host=${url#*://}
host=${host%%/*}
cat <<EOF

Deployed the Lambda Host to LocalStack.
  Function URL: https://$host
  Bucket:       $bucket

Send the app's requests to it (the app is built against http://localhost:8787):
  node e2e/forward.ts --to https://$host

Publish to its bucket, for iOS and Android (add --platform ios or android for one):
  AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test YOTA_APPS=e2e YOTA_STORE=s3 \\
    YOTA_STORE_BUCKET=$bucket YOTA_STORE_ENDPOINT=http://localhost:4566 \\
    node packages/cli/src/bin.ts publish --app-dir e2e/expo-app
EOF
