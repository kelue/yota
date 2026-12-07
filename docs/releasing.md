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
| `RELEASES_ENABLED` = `true` | Repository variable (Settings → Secrets and variables → Actions → Variables) | Turns the release workflow on. Until it's set, pushes to `main` release nothing. |
| `NPM_TOKEN` | Repository secret | An npm granular access token with read and write access to the `@yotajs` packages (or the `@yotajs` organization's packages). If the npm account requires two-factor authentication, tick "Bypass two-factor authentication (2FA)" when you create it. Otherwise npm rejects the publish with a 403. The release job publishes with it when [trusted publishing](#trusted-publishing) isn't set up for a package. |
| "Allow GitHub Actions to create and approve pull requests" | Settings → Actions → General | Changesets opens the "version packages" pull request with the workflow's token. |
| `RELEASE_TOKEN` (optional) | Repository secret | A fine-grained personal access token, or a GitHub App token, with read and write access to contents and pull requests. GitHub doesn't run workflows for pull requests opened with its own workflow token, so without this the "version packages" pull request gets no CI. If `main` requires status checks, it can't be merged. |
| Package visibility | GHCR, after the first image push | New GHCR packages are private. Make `yota` public so anyone can pull it. |

`GITHUB_TOKEN` is provided by Actions. The workflow uses it for releases, the Lambda zip and GHCR.

### Provenance

The release job sets `PNPM_CONFIG_PROVENANCE`, so pnpm signs a provenance statement for every package with the job's GitHub OIDC token (`id-token: write`). If the statement can't be signed, the publish fails rather than shipping the package without one. pnpm reads its settings from `PNPM_CONFIG_*` variables and ignores `NPM_CONFIG_*` ones.

### Trusted publishing

With npm [trusted publishing](https://docs.npmjs.com/trusted-publishers), the release job publishes with a short-lived OIDC token instead of `NPM_TOKEN`. On npmjs.com, open each package's settings and add a trusted publisher for GitHub Actions, with user or organization `kelue`, repository `yota` and workflow `release.yml`.

pnpm tries trusted publishing first and falls back to `NPM_TOKEN` for a package that doesn't trust the workflow, so you can set the packages up one at a time. Once all eight trust it, delete the `NPM_TOKEN` secret and revoke the token on npm.

## The first release

The first release, `1.0.0`, went out on 2026-12-07. Every package was at `0.0.0`, and with no changesets pending, Changesets publishes every version that isn't on npm. So a changeset that gave every package a `major` bump was merged first, and `RELEASES_ENABLED` was set after it.

`1.0.0` was published with `NPM_TOKEN` and without provenance. The workflow set `NPM_CONFIG_PROVENANCE` at the time, which pnpm doesn't read. A published version can't change, so only later versions carry provenance.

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
