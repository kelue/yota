# Setting up an app

This guide points an Expo or React Native app at yota, and moves it off a hosted update service without stranding the users you already have. Your JavaScript doesn't change: `expo-updates` talks to yota the way it talks to any server that speaks the [Expo Updates protocol](https://docs.expo.dev/technical-specs/expo-updates-1/).

## The rule that matters most

**An Update only reaches binaries with exactly the same Runtime version.** A device on Runtime version `1.4.0` never gets an Update published for `1.4.1`, and the other way round. That's how `expo-updates` keeps JavaScript from running on native code it wasn't built for.

So any native change needs a new Runtime version and a store build: a new native module, an Expo SDK upgrade, a changed native config. A JavaScript-only change can go out as an Update to the Runtime version that's already in users' hands. `yota publish` resolves the Runtime version the same way Expo does (your `runtimeVersion` string or policy), and publishes one Update per Runtime version.

The app config fields below are native configuration, too. They're built into the binary, so changing them takes a store build, never an Update.

## 1. Generate a signing key

Code signing lets devices refuse any Manifest your server didn't sign. Generate a key pair and a certificate:

```bash
npx expo-updates codesigning:generate \
  --key-output-directory keys \
  --certificate-output-directory certs \
  --certificate-validity-duration-years 10 \
  --certificate-common-name "My App"
```

This writes:

- `keys/private-key.pem` for the server. Keep it secret: out of the repository, and in a secret store or environment variable.
- `certs/certificate.pem` for the app. It's public and gets committed, because it's built into the binary.

Note the validity period. Plan a [key rotation](#rotating-the-signing-key) well before it ends.

## 2. Change the app config

```ts
// app.config.ts
export default {
  // ...
  runtimeVersion: { policy: "appVersion" }, // or a string, or another policy
  updates: {
    url: "https://ota.example.com/my-app/manifest",
    codeSigningCertificate: "./certs/certificate.pem",
    codeSigningMetadata: { keyid: "my-app", alg: "rsa-v1_5-sha256" },
  },
};
```

- **`updates.url`** is your server's URL, plus the App slug, plus `/manifest`. Add the base path if the server has one (`YOTA_BASE_PATH`). One deployment can serve several Apps, each under its own slug.
- **`updates.codeSigningCertificate`** is the certificate from step 1.
- **`updates.codeSigningMetadata.keyid`** must match the Key ID the server signs with. That's the App slug unless you set `YOTA_APP_<NAME>_KEY_ID`. `npx expo-updates codesigning:configure` can write these fields for you, but check the `keyid` it chooses and make the two agree.

Give the server the private key as `YOTA_APP_MY_APP_PRIVATE_KEY` (or `_PRIVATE_KEY_FILE` on the Node Host). See [configuration](configuration.md) for every Host's options.

## 3. Set the Channel

Each Update check names its Channel in the `expo-channel-name` request header. Builds made with EAS Build send the channel you configure for them. **Binaries built any other way** (`npx expo run`, Xcode, Gradle, your own CI) send no Channel unless you add the header to the app config:

```ts
updates: {
  // ...
  requestHeaders: { "expo-channel-name": "production" },
},
```

A check without a Channel gets the deployment's default Channel, `production` unless `YOTA_DEFAULT_CHANNEL` says otherwise. Setting the header explicitly avoids surprises, for example a staging build quietly taking production Updates.

## 4. Ship a build, then publish

Build and release the app as usual. Until you publish, devices get "no update available" and run their Embedded update. Then:

```bash
yota publish --channel production --message "First Update from yota"
```

Check the deployment the way a device would before trusting it with users:

```bash
yota verify --url https://ota.example.com --app my-app --platform ios \
  --runtime-version 1.0.0 --channel production --certificate ./certs/certificate.pem
```

See [the CLI docs](cli.md) for every command.

## Moving off a hosted service

The update URL is built into every binary. **Installed builds keep asking the old service until their users install a build that points at yota.** You can't redirect them with an Update. So the move takes a store release, and some overlap:

1. **Set up yota first.** Deploy it, publish your current JavaScript for the Runtime version your next build will use, and run `yota verify`.
2. **Make one store build that points at yota:** the new `updates.url`, your certificate and `keyid`, and `requestHeaders` if you don't use EAS Build. Code signing set up with the old service doesn't carry over: the new build trusts your certificate.
3. **Keep the old service running.** Users who haven't updated from the store still check it, and only it can reach them. Ship urgent fixes for those builds there, and new work through yota.
4. **Watch adoption.** Once the old builds are a share you can accept losing, stop publishing to the old service. Don't turn it off while builds that depend on it are still in wide use: they'd keep running whatever they last downloaded.

You don't have to change the Runtime version for the move. The URL decides which server a build asks, not the Runtime version.

## Release checklist on a device

Run this on a real device before the first production release, and after upgrading yota or `expo-updates`. Use a **release build**: debug builds load JavaScript from the development server and don't use `expo-updates` at all.

Two things help:
- A screen that shows `Updates.updateId` and `Updates.isEmbeddedLaunch` from `expo-updates`, so you can see what's running.
- `yota history --runtime-version <rv>`, which shows the Release state and Head at each step.

By default, `expo-updates` checks on launch, downloads in the background and runs a new Update on the **next** launch. So each step below says to relaunch twice: once to download, once to run.

1. **Install the build and launch it.** It runs the Embedded update: `isEmbeddedLaunch` is true.
2. **Publish:** `yota publish --message "checklist A"`. Relaunch twice. The app runs Update A: `updateId` is A's id.
3. **Pause:** `yota pause --runtime-version <rv> --reason "checklist"`. Then publish another Update while Paused: `yota publish --paused --message "checklist B"`. Relaunch twice. The app stays on A.
4. **Resume:** `yota resume --runtime-version <rv>`. Relaunch twice. The app runs B.
5. **Roll back to an Update:** `yota rollback --runtime-version <rv> --to <A's id>`. This Republishes A as a new Update with a new id. Relaunch twice. The app runs A's code, under the new id.
6. **Roll back to embedded:** `yota rollback --runtime-version <rv> --embedded`. Relaunch twice. The app runs its Embedded update again: `isEmbeddedLaunch` is true.
7. **Publish again:** `yota publish --message "checklist C"`. The Release line is Live again. Relaunch twice. The app runs C.

If any step doesn't behave as described, don't ship. `yota verify` against the same Release line usually tells you why.

## Rotating the signing key

Devices only trust the certificate built into their binary, and the server signs each App with one key. So **a new key needs a store build that carries its certificate.** You can't rotate keys with an Update. The way to rotate without breaking installed builds is a new App slug for the new key:

1. **Generate a new key and certificate,** as in [step 1](#1-generate-a-signing-key), into new directories.
2. **Add an App for them** to the deployment, alongside the old one: `YOTA_APPS=my-app,my-app-2` with `YOTA_APP_MY_APP_2_PRIVATE_KEY` set to the new key. Its Key ID is `my-app-2`, or set `YOTA_APP_MY_APP_2_KEY_ID`.
3. **Point new builds at it:** `updates.url` ending in `/my-app-2/manifest`, the new certificate, and the new `keyid`. Release them to the stores.
4. **Publish every Update to both Apps** while old builds are still in use. Export once and publish the same files twice:

   ```bash
   npx expo export --output-dir dist
   yota publish --app my-app --export-dir dist
   yota publish --app my-app-2 --export-dir dist
   ```

5. **Retire the old App** once its builds are gone: remove it from `YOTA_APPS` and delete its key.

If the old key may have leaked, do the same, urgently. Rotation can't protect the builds that still trust the old certificate. Getting users onto the new store build is what fixes them, so ship it fast, and keep the server and its Store locked down in the meantime.
