# Contributing to yota

Thanks for helping. yota is small and early, so a few conventions go a long way.

## Before you start

- For anything bigger than a typo or an obvious bug, open an issue first so we can agree on the approach before you write code.
- Issues labelled `good first issue` are a good place to start. Issues labelled `ready-for-agent` are fully specified and can be picked up as written.
- Read [CONTEXT.md](CONTEXT.md). It defines the words we use (Update, Release line, Head, Store, Host...). Use them in code, issues and PRs.
- Skim [docs/adr/](docs/adr/) for decisions that are already settled, and why.

## Setup

You need Node.js 22 or newer. pnpm comes through Corepack:

```bash
corepack enable
pnpm install
pnpm check   # lint, typecheck, test
```

The S3-compatible Store's tests need an S3 service and are skipped without one. CI runs them against MinIO; to run them locally:

```bash
docker run -d --name yota-minio -p 9000:9000 \
  -e MINIO_ROOT_USER=yotatest -e MINIO_ROOT_PASSWORD=yotatestsecret \
  -e MINIO_DEFAULT_BUCKETS=yota-test bitnamilegacy/minio:2025.7.23-debian-12-r5
YOTA_TEST_S3_ENDPOINT=http://localhost:9000 YOTA_TEST_S3_BUCKET=yota-test \
  YOTA_TEST_S3_ACCESS_KEY_ID=yotatest YOTA_TEST_S3_SECRET_ACCESS_KEY=yotatestsecret pnpm check
```

To watch a real app take Updates from yota on a simulator, see [e2e/README.md](e2e/README.md).

## Making changes

- **Tests.** Test behaviour through public interfaces: send a `Request` to the core handler and check the `Response`, or run the shared Store conformance suite against a new Store. Avoid tests that reach into internals. If you change behaviour, a test should show it.
- **Clean room.** Write code from the public [Expo Updates protocol spec](https://docs.expo.dev/technical-specs/expo-updates-1/), Expo's public docs and your own understanding. Code from closed-source OTA implementations stays out of this repository, including as "reference" snippets. Expo's open-source code is MIT licensed; if you adapt any of it, say so in the PR and keep its license notice.
- **Scope.** Keep PRs to one change. A refactor and a feature are two PRs.
- **Changesets.** If your change affects what a published package does, run `pnpm changeset` and commit the file it writes. See [docs/releasing.md](docs/releasing.md).
- **Commits.** Use [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`, `chore:`...) with a short imperative summary.
- **Attribution.** Commits, PRs, issues and review comments carry human authorship only. Author them yourself, with no AI tool attribution: leave out `Co-Authored-By` trailers that name an AI, "Generated with ..." footers, and tool links or signatures. If your tool adds these by default, turn that off for this repo. PRs that include them will be asked to amend.

## Pull requests

1. Fork, branch from `main`, make your change.
2. Run `pnpm check` until it passes.
3. Open the PR and link the issue it closes. Say what you changed, why, and how you tested it.

A maintainer will review. Expect questions. They're about the code, not you.

## Security

Please don't report vulnerabilities in public issues. See [SECURITY.md](SECURITY.md).

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
