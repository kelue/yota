# The `yota` command

`yota --help` lists the commands and their options.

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
