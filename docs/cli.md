# The `yota` command

`yota --help` lists the commands and their options.

## `yota publish`

Publishes your app as a new Update and makes it the Head of its Release line. Run it from the app directory:

```bash
yota publish --app my-app --channel production --message "Fix the crash on launch"
```

By default it does what a hosted service's publish command does, using Expo's own tools in the app directory, non-interactively (`CI=1`):

1. `npx expo export --output-dir <temporary directory> --platform <ios|android|all>` builds the export.
2. `npx expo config --type public --json` captures the resolved public app config, which devices get as `Constants.expoConfig` through `extra.expoClient`.
3. `npx expo-updates runtimeversion:resolve --platform <platform>` resolves each Platform's Runtime version with Expo's own logic, runtime version policies included. This command comes with `expo-updates`, but Expo doesn't document it, so check it on your SDK version. If it doesn't work, pass `--runtime-version`.

When iOS and Android resolve to different Runtime versions, `yota publish` creates one Update per Runtime version, each on its own Release line. Each step can be replaced:

- `--export-dir <dir>` uses an existing `expo export` output, so a CI pipeline can export in an earlier step.
- `--app-config <file>` reads the public app config from a JSON file.
- `--runtime-version <version>` uses one Runtime version for every Platform.

Other options:
- `--platform <ios|android|all>` publishes one Platform or both (default `all`).
- `--message` records what the Update is.
- `--git-commit` records the commit it was built from. It defaults to `git rev-parse HEAD` in the app directory, when that's a git repository.
- `--paused` publishes it Paused, so you can check it with `yota verify` before devices get it.
- `--json` prints `{ "ok": true, "updates": [{ "updateId", "createdAt", "platforms", "releaseLine", "releaseState", "previousReleaseState", "pauseLifted" }] }`.

The output shows each Update id, its Release line, the Release state before and after, and a notice when a pause was lifted.

Settings come from `yota.config.json` in the current directory (or `--config <file>`), then the `YOTA_*` variables in [configuration.md](configuration.md), then flags, with later sources winning. The config file holds the same settings as the variables, in the shape `validateConfig` accepts:

```json
{
  "apps": { "my-app": {} },
  "defaultChannel": "production",
  "store": { "kind": "fs", "root": "/var/lib/yota" }
}
```

`--app` defaults to the only configured App, and `--channel` to the default Channel. The Publisher writes the Store with your own credentials. Hosts only ever read it (ADR 0003).

`yota publish` exits 0 on success, 1 when a step fails (with the step's error), and 2 when an option is missing or wrong.

## Stopping and rolling back: `pause`, `resume`, `rollback`, `history`

These commands act on one Release line, named by App, Channel and Runtime version. `--runtime-version` is required. `--app` and `--channel` default as for `yota publish`, and settings load the same way: `yota.config.json` or `--config`, then `YOTA_*` variables, then flags.

```bash
yota history  --runtime-version 1.0.0
yota pause    --runtime-version 1.0.0 --reason "crash on launch in 2.3.1"
yota resume   --runtime-version 1.0.0
yota rollback --runtime-version 1.0.0 --to 2f6c…  --message "back to 2.3.0"
yota rollback --runtime-version 1.0.0 --embedded
```

- `pause` stops a bad Update from spreading. Devices get "no update available" and keep whatever they run. Pausing a Paused line changes nothing.
- `resume` offers the Head again. Resuming a Live line changes nothing.
- `rollback --to <update-id>` Republishes an earlier Update from this Release line as a new Update, which becomes the Head. Devices accept it even if they already ran the bad Update (ADR 0004).
- `rollback --embedded` tells devices to discard downloaded Updates and run the one built into the store binary. Publishing again makes the line Live.
- `history` lists the line's Updates newest first, with their messages, commits and Republish sources, and marks the Head and the current Release state. Use it to pick a rollback target.

With `--json`, each command prints one object with `ok`, the `releaseLine`, the `releaseState` and the `previousReleaseState`. `pause` and `resume` add `changed`, a rollback to an Update adds the new `update`, and `history` gives the `updates`. Nothing is ever deleted.

Each command exits 0 on success, no-ops included. It exits 1 when the operation isn't allowed, with the error naming the current Release state (for example "nothing has been published", or "it's Rolled back to embedded"), or when another operation changed the line at the same time. It exits 2 when an option is missing or wrong.

## `yota serve`

Runs the Node Host, configured by the `YOTA_*` environment variables in [configuration.md](configuration.md).

## `yota verify`

Checks a deployed server the same way a device does, so you know a release works before users find out. It sends a device-like Update check and verifies the signature and Key ID against the App's certificate. Then it downloads every Asset and checks its SHA-256.

```bash
yota verify --url https://ota.example.com --app my-app --platform ios \
  --runtime-version 1.0.0 --channel production --certificate ./certs/certificate.pem
```

```
✓ my-app on ios, Runtime version 1.0.0, Channel production: Update 2f6c… (created 2026-03-01T12:00:00.000Z)
  signed with Key ID "my-app", verified against ./certs/certificate.pem
  4 Assets, 1843211 bytes, downloaded and verified
```

- `--certificate` takes the X.509 certificate that `expo-updates codesigning:generate` writes, or a public key PEM. Without it, the check is unsigned, like a device built without code signing.
- `--key-id` is the Key ID the device expects (`codeSigningMetadata.keyid` in the app config). It defaults to the App slug.
- `--current-update-id` checks as a device already running that Update. Pass the Head and you should see "no update available".
- `--json` prints one JSON object: `{ "ok": true, "outcome": "manifest", "updateId", "createdAt", "signed", "keyId", "assets": { "count", "bytes" } }`. For a Directive it has the `outcome` (`noUpdateAvailable` or `rollBackToEmbedded`, with its `commitTime`). On failure it's `{ "ok": false, "error" }`.

`yota verify` exits 0 when everything checks out. It exits 1 on any mismatch (signature, Key ID, Asset hash or content type, malformed response) or when the server can't be reached, and 2 when an option is missing or wrong.
