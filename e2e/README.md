# End-to-end testing with a real app

`expo-app/` is a minimal Expo app that runs the stock `expo-updates` client against a local yota server. Tests pass a request to the core handler and check the response. This app checks the part tests can't: whether a real device actually accepts and runs what yota serves.

The app stays out of the pnpm workspace on purpose. It has its own `package.json` and `package-lock.json`, so React Native never enters the main lockfile or `pnpm check`.

Below, `yota` means `node packages/cli/src/bin.ts`, run from the repository root.

## What you need

- Node.js 22 or newer.
- **iOS:** the full Xcode app (the Command Line Tools alone aren't enough), selected with `sudo xcode-select -s /Applications/Xcode.app/Contents/Developer`, plus a simulator runtime and CocoaPods.
- **Android:** the Android SDK with an emulator image (Android Studio installs both), `ANDROID_HOME` pointing at it, and JDK 17. The first release build fetches the NDK, CMake and build tools React Native needs if the SDK lacks them, and took about 13 minutes here.
- **For the AWS checks:** Docker, the AWS CLI, and a LocalStack auth token. A free Hobby account works for non-commercial use.

## One-time setup

```bash
cd e2e/expo-app
npm install
npm run keys   # test-only signing key and certificate in signing/, which git ignores
```

The certificate is compiled into the app and the server signs with the matching private key. If you regenerate the keys, rebuild the app.

The first build generates `ios/` and `android/` from `app.config.ts`, and later builds reuse them. After changing `app.config.ts` or the keys, run `npx expo prebuild --clean` before building again so the native projects pick up the change.

## The loop

This runs the Node Host with the local-disk Store, as on a single VM.

1. **Build and install a release build.** `expo-updates` is off in debug builds. The binary embeds the bundle as it is at build time, so leave `MARKER` in `src/marker.ts` as `embedded`.
   - iOS: `npm run ios:release`
   - Android: `npm run android:release`, then `adb reverse tcp:8787 tcp:8787` so the emulator's `localhost` reaches your machine.
2. **Start the server.** From the repository root:

   ```bash
   export YOTA_APPS=e2e YOTA_APP_E2E_PRIVATE_KEY_FILE=e2e/expo-app/signing/private-key.pem
   export YOTA_STORE=fs YOTA_STORE_ROOT=/tmp/yota-e2e
   yota serve --port 8787
   ```

   It logs one JSON line per Update check. Asset downloads aren't logged.
3. **Publish an Update.** Change `MARKER` (for example to `ota-1`). Then, in another terminal with the same variables:

   ```bash
   yota publish --app-dir e2e/expo-app --platform ios
   ```

   It runs `expo export`, resolves the Runtime version with Expo's own tools, and writes the Update to the Store. The running server serves it straight away.
4. **Relaunch the app twice.** With `fallbackToCacheTimeout: 0`, the first launch still runs the old bundle while the Update downloads in the background. The second launch shows `ota-1`, with "Launched from: downloaded update".
5. **Ship another Update.** Change the marker and publish again.

The screen's buttons drive `expo-updates` by hand: check, download, restart. **Show expo-updates log** prints the client's own log, which is where signature and download errors show up.

## What to check

The `yota` commands below take the same `YOTA_*` variables as the server.

- **The Update arrives.** The marker changes by the second launch.
- **No re-download.** On the next launch the server logs `"outcome":"noUpdateAvailable"`, and the app stays on the same Update.
- **Updates survive a restart.** Stop the server with Ctrl-C and start it again. `yota verify --url http://localhost:8787 --app e2e --platform ios --runtime-version 1.0.0 --certificate e2e/expo-app/signing/certificate.pem` still finds the Head and checks every Asset.
- **Pause.** Publish, then `yota pause --runtime-version 1.0.0` before the app sees it. **Check for update** finds nothing. `yota resume --runtime-version 1.0.0` offers it again.
- **Roll back to an earlier Update.** `yota history --runtime-version 1.0.0` lists the Updates. `yota rollback --runtime-version 1.0.0 --to <update id>` Republishes one as a new Update, so a device that already ran a newer one still takes it.
- **Roll back to embedded.** `yota rollback --runtime-version 1.0.0 --embedded`. **Check for update** shows an available update with no id. Download and restart, and the app runs the embedded Update again. Publishing makes the line Live again.
- **The runtime version gate.** Set `runtimeVersion` to `2.0.0` in `app.config.ts` and publish, without rebuilding. The `1.0.0` binary keeps what it has.
- **Signatures are enforced.** Generate a second key pair into another folder, then restart the server with `YOTA_APP_E2E_PRIVATE_KEY_FILE` pointing at that private key. The app refuses the Update and keeps running what it has. The error reads "Code signing incorrect signature" on iOS and "Code signing verification failed for manifest: Incorrect signature" on Android.

## AWS, on LocalStack

[LocalStack](https://www.localstack.cloud) emulates AWS on port 4566. With it you can run the S3-compatible Store under the Node Host, and the Lambda Host deployed from its SAM template.

1. Put your LocalStack auth token in `e2e/localstack/.env`, which git ignores:

   ```
   LOCALSTACK_AUTH_TOKEN=<your token>
   ```

2. Start LocalStack:

   ```bash
   docker compose -f e2e/localstack/compose.yaml up -d
   ```

LocalStack keeps nothing between restarts, so after one, create the bucket or deploy again.

On Android, also run `adb reverse tcp:4566 tcp:4566`. With `signed` delivery the Manifest's Asset URLs point at port 4566 on `localhost`, and without the reverse the emulator's `localhost` is the emulator itself.

### The S3-compatible Store

```bash
export AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test AWS_REGION=us-east-1
aws --endpoint-url http://localhost:4566 s3 mb s3://yota-e2e
export YOTA_APPS=e2e YOTA_APP_E2E_PRIVATE_KEY_FILE=e2e/expo-app/signing/private-key.pem
export YOTA_STORE=s3 YOTA_STORE_BUCKET=yota-e2e YOTA_STORE_ENDPOINT=http://localhost:4566
export YOTA_ASSET_DELIVERY=signed
yota serve --port 8787
```

Publish and check as in the loop above. With `signed` delivery, the Manifest sends the device straight to the bucket with presigned URLs, and the server only answers Update checks.

### The Lambda Host

```bash
e2e/localstack/deploy-lambda.sh
```

The script builds the Lambda artifact, puts the app's signing key in Secrets Manager, and deploys `packages/host-lambda/template.yaml` with `signed` Asset delivery. It then prints the function's URL, its bucket, and the commands for the next two steps:

1. **Forward the app to the function** with `node e2e/forward.ts --to <function URL>`. The app is built against `http://localhost:8787`, and the forwarder passes requests on to the function, as a CDN in front of it would.
2. **Publish to the function's bucket** with the printed command. Its variables also work for `yota pause`, `rollback` and the rest.

Then relaunch the app and run the checks above.

Where LocalStack differs from AWS:

- **No HTTP API.** The Hobby plan doesn't include API Gateway v2, so the stack's HTTP API is only a placeholder there. The script adds a Lambda Function URL, which sends the function the same payload format 2.0 events. The HTTP API itself is only exercised on AWS or a paid LocalStack plan.
- **The function's S3 endpoint.** LocalStack tells the function to reach S3 at LocalStack's Docker address, which a device can't reach, so presigned URLs would lead nowhere. The script sets `YOTA_STORE_ENDPOINT` on the function to `https://localhost.localstack.cloud:4566`, which reaches LocalStack from Docker and from your machine, with a certificate iOS and Android trust.
- **No permission checks.** LocalStack accepts any credentials and doesn't enforce IAM or bucket policies. The template's read-only role and the bucket's HTTPS-only policy go unchecked, and so does the S3 conformance test for bad credentials. The rest of the S3 Store's conformance suite passes against LocalStack.

## Last verified

On 2026-12-06, with Expo SDK 58 (`expo-updates` 58.0) on an iOS 27.2 simulator (Xcode 27.2), starting from a fresh install of the release build and an empty Store:

- **Node Host, local-disk Store:** every check in "What to check" passed.
  - An Update arrived by the second launch, and a relaunch on it downloaded nothing.
  - The Head was still served after a server restart, and `yota verify` passed.
  - Pause and resume worked, and so did a rollback to an earlier Update on a device that had already run the newer one.
  - Rolling back to embedded worked, and publishing afterwards made the line Live again.
  - The `1.0.0` binary ignored an Update published under `2.0.0`.
  - An Update signed with a key the app doesn't trust was refused with "Code signing incorrect signature".
- **Node Host, S3-compatible Store on LocalStack 2026.11.2, signed delivery:** the device downloaded the Update straight from the bucket, and `yota verify` passed.
- **Lambda Host on LocalStack 2026.11.2**, through a Function URL, with keys from Secrets Manager and signed delivery:
  - `deploy-lambda.sh` deployed to a fresh LocalStack.
  - An Update arrived, and `forward.ts` saw only Update checks, so the Assets came from the bucket.
  - Pause held back a newer Head, and rolling back to embedded worked on the device.
  - `yota verify` passed through `forward.ts`.
- **Earlier the same day,** against an in-memory server: only the JS bundle was downloaded for an Update whose other Assets matched the binary.

On 2026-12-07, the same checks passed on an Android 17 (API 37) arm64 emulator, starting from a fresh install of the release build and an empty Store:

- **Node Host, local-disk Store:** every check in "What to check" passed, as on iOS.
  - The startup check and **Check for update** both refused the Update signed with the untrusted key. The app kept what it had.
  - On Android the error reads "Code signing verification failed for manifest: Incorrect signature".
- **Node Host, S3-compatible Store on LocalStack 2026.11.2, signed delivery:**
  - Every Asset URL in the Manifest was a presigned bucket URL, and the device downloaded the Update from them.
  - A relaunch downloaded nothing, and `yota verify` passed.
- **Lambda Host on LocalStack 2026.11.2:**
  - `deploy-lambda.sh` deployed to a fresh LocalStack.
  - The device took the Assets over HTTPS from `localhost.localstack.cloud`, and `forward.ts` saw only Update checks.
  - Pause held back a newer Head, and rolling back to embedded worked on the device.
  - `yota verify` passed through `forward.ts`.

## Build-time settings

These environment variables are read when the native projects are generated, so changing them means rebuilding the app:

- `YOTA_UPDATE_URL` sets the manifest URL. Default: `http://localhost:8787/e2e/manifest`.
- `YOTA_CHANNEL` sets the Channel sent as `expo-channel-name`. Default: `production`.
