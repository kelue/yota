# Releasing

yota's packages are versioned separately and released with [Changesets](https://github.com/changesets/changesets). A release publishes three kinds of artifact:

- **npm packages** under `@yotajs`, with [provenance](https://docs.npmjs.com/generating-provenance-statements): `core`, `store-fs`, `store-s3`, `store-r2`, `host-node`, `host-lambda`, `host-worker` and `cli` (which installs the `yota` command). Each holds built JavaScript and type declarations in `dist/`. In this repository the packages resolve to their TypeScript sources instead, through `publishConfig`, which only applies when a package is packed.
- **The Lambda zip**, `yota-lambda.zip`, attached to the `@yotajs/host-lambda` GitHub Release.
- **The Docker image**, `ghcr.io/kelue/yota`, for `linux/amd64` and `linux/arm64`, tagged with the `@yotajs/cli` version and `latest`.

## In a pull request

If your change affects what a published package does, add a changeset:

```bash
pnpm changeset
```

Pick the packages and the bump, and write a line for the changelog. Commit the file it creates in `.changeset/`. Changes that don't touch a published package, such as docs or tests, don't need one.

## What happens on main

Once releases are enabled (see [One-time setup](#one-time-setup)), [`.github/workflows/release.yml`](../.github/workflows/release.yml) runs on every push to `main`:

1. While there are unreleased changesets, it opens or updates the **"chore: version packages"** pull request. It bumps versions, writes each package's `CHANGELOG.md`, and deletes the changesets. A package whose dependency was bumped gets a patch bump too, so the CLI and the Hosts always ship with their latest dependencies.
2. When you merge that pull request, it publishes every package with a new version to npm. Each one gets a git tag and a GitHub Release, named `@yotajs/<package>@<version>`.
3. If `@yotajs/host-lambda` was published, it builds the Lambda zip and attaches it to that release.
4. If `@yotajs/cli` was published, it builds the Docker image and pushes it to GHCR.

Nothing is released until a "version packages" pull request is merged.

## One-time setup

A maintainer adds these once.

| What | Where | Why |
| --- | --- | --- |
| `RELEASES_ENABLED` = `true` | Repository variable (Settings → Secrets and variables → Actions → Variables) | Turns the release workflow on. Until it's set, pushes to `main` release nothing. Set it last, as [the first release](#the-first-release) describes. |
| `NPM_TOKEN` | Repository secret | An npm granular access token with read and write access to the `@yotajs` packages (or the `@yotajs` organization's packages). The release job publishes with it. |
| "Allow GitHub Actions to create and approve pull requests" | Settings → Actions → General | Changesets opens the "version packages" pull request with the workflow's token. |
| `RELEASE_TOKEN` (optional) | Repository secret | A fine-grained personal access token, or a GitHub App token, with read and write access to contents and pull requests. GitHub doesn't run workflows for pull requests opened with its own workflow token, so without this the "version packages" pull request gets no CI. If `main` requires status checks, it can't be merged. |
| Package visibility | GHCR, after the first image push | New GHCR packages are private. Make `yota` public so anyone can pull it. |

`GITHUB_TOKEN` is provided by Actions. The workflow uses it for releases, the Lambda zip and GHCR.

npm also supports [trusted publishing](https://docs.npmjs.com/trusted-publishers), which needs no long-lived token. It can only be set up for packages that already exist on npm, so the first release needs `NPM_TOKEN`.

## The first release

Every package is at `0.0.0`, and the first release is `1.0.0`. With no changesets pending, Changesets publishes every version that isn't on npm, so enabling releases without a changeset would publish `0.0.0`. Do it in this order:

1. Add `NPM_TOKEN` and the other settings above, except `RELEASES_ENABLED`.
2. Merge a changeset that gives every published package a `major` bump, such as `.changeset/first-release.md`.
3. Set `RELEASES_ENABLED` to `true` and re-run the latest Release workflow on `main` (or push to `main`). It opens the "version packages" pull request for `1.0.0`.
4. Merge that pull request. The packages, the Lambda zip and the Docker image are published.

## Building the artifacts locally

```bash
pnpm build                                  # every package's dist/
```

```bash
pnpm --filter @yotajs/host-lambda zip       # packages/host-lambda/build/yota-lambda.zip
```

```bash
docker build -t yota .                      # the Node Host image
```

Don't run `pnpm release` yourself: it publishes to npm. `packages/packaging` tests the packages the way npm users get them. It packs each one, installs the tarballs into an empty project, and uses them from JavaScript and TypeScript.
