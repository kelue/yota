# End-to-end testing with a real app

`expo-app/` is a minimal Expo app that runs the stock `expo-updates` client against a local yota server. Tests pass a request to the core handler and check the response. This app checks the part tests can't: whether a real device actually accepts and runs what yota serves.

The app stays out of the pnpm workspace on purpose. It has its own `package.json` and `package-lock.json`, so React Native never enters the main lockfile or `pnpm check`.

## What you need

- Node.js 22 or newer.
- **iOS:** the full Xcode app (the Command Line Tools alone aren't enough), selected with `sudo xcode-select -s /Applications/Xcode.app/Contents/Developer`, plus a simulator runtime and CocoaPods.
- **Android:** the Android SDK with an emulator image (Android Studio installs both), `ANDROID_HOME` pointing at it, and JDK 17.

## One-time setup

```bash
cd e2e/expo-app
npm install
npm run keys   # test-only signing key and certificate in signing/, which git ignores
```

The certificate is compiled into the app and the server signs with the matching private key. If you regenerate the keys, rebuild the app.

The first build generates `ios/` and `android/` from `app.config.ts`, and later builds reuse them. After changing `app.config.ts` or the keys, run `npx expo prebuild --clean` before building again so the native projects pick up the change.

## The loop

1. **Build and install a release build.** `expo-updates` is off in debug builds. The binary embeds the bundle as it is at build time, so leave `MARKER` in `src/marker.ts` as `embedded`.
   - iOS: `npm run ios:release`
   - Android: `npm run android:release`, then `adb reverse tcp:8787 tcp:8787` so the emulator's `localhost` reaches your machine.
2. **Make an Update.** Change `MARKER` (for example to `ota-1`), then run `npm run export`. That writes the bundles and assets to `dist/`, plus the resolved app config.
3. **Serve it.** From the repository root, run `node e2e/dev-server.ts`. It publishes `e2e/expo-app/dist` on startup and logs every request.
4. **Relaunch the app twice.** With `fallbackToCacheTimeout: 0`, the first launch still runs the old bundle while the Update downloads in the background. Expect the download to fetch only the new JS bundle: Assets that are byte-identical to the ones in the binary are reused. The second launch shows `ota-1`, with "Launched from: downloaded update".
5. **Ship another Update.** Change the marker, run `npm run export` again, and press Enter in the server's terminal to publish it.

The screen's buttons drive `expo-updates` by hand: check, download, restart. **Show expo-updates log** prints the client's own log, which is where signature and download errors show up.

`dev-server.ts` keeps Updates in memory, so restarting it forgets them. It's a stopgap until `yota serve` (#10) and `yota publish` (#12) exist. Its flags are `--dist`, `--key`, `--port`, `--app`, `--key-id` and `--channel`. `--key-id` must match `codeSigningMetadata.keyid` in `app.config.ts` (`e2e`), even when `--app` is a different slug.

## What to check

- **The Update arrives.** The marker changes by the second launch.
- **No re-download.** On the next launch, the server log shows `current=<update id>`, and the app stays on the same Update.
- **The runtime version gate.** Set `runtimeVersion` to `2.0.0` in `app.config.ts`, export, and restart the server. The `1.0.0` binary keeps what it has.
- **Signatures are enforced.** Generate a second key pair into another folder, then start the server with `--key` pointing at that private key. The app refuses the Update with "Code signing incorrect signature" and keeps running what it has.
- **Pause and rollback.** Checkable once the Publisher supports them (#5, #6) and the CLI exposes them (#13).

## Last verified

On 2026-12-06, with Expo SDK 58 (`expo-updates` 58.0) on an iOS 27.2 simulator (Xcode 27.2), against `dev-server.ts`:

- The embedded launch showed the embedded Update id, the Channel and the runtime version.
- An Update arrived by the second launch, and only the JS bundle was downloaded.
- A relaunch on the latest Update downloaded nothing.
- Check, download and restart worked from the app's buttons, and picked the newest Head.
- An Update signed with the wrong key was rejected.

Android hasn't been run yet.

## Build-time settings

These environment variables are read when the native projects are generated, so changing them means rebuilding the app:

- `YOTA_UPDATE_URL` sets the manifest URL. Default: `http://localhost:8787/e2e/manifest`.
- `YOTA_CHANNEL` sets the Channel sent as `expo-channel-name`. Default: `production`.
