# Web-standard core with thin Hosts

The core is written only against web-standard APIs (`Request`/`Response`, `fetch`, WebCrypto), and each Host (AWS Lambda, Cloudflare Worker, Node server) is a thin adapter that turns its native event into a `Request` and back. That lets one implementation of the protocol run on all three Hosts, and lets Hosts and Stores combine freely. The S3-compatible Store therefore calls the S3 API with SigV4-signed `fetch` instead of the AWS SDK, so the same Store runs inside a Worker and keeps bundles small.

## Consequences

- WebCrypto cannot import the PKCS#1 private key that `expo-updates codesigning:generate` produces, so the core converts PKCS#1 to PKCS#8 itself. Users supply Expo's key file unchanged.
- Node-only conveniences, such as reading a key from a file path, belong in the Node Host or the CLI, never in the core.
