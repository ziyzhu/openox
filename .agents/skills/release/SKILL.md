---
name: release
description: Prepare and verify OpenOx iOS App Store, npm services, and standalone CLI releases. Use for App Store metadata and manual review handoff, package checks, and authorized publication. App Store operations use the `asc` CLI.
---

# Release

Work on `main`. Before preparing a release, inspect `git status` and update with `git pull --ff-only`. Preserve local work; stop if the pull cannot fast-forward. Never publish as a verification step. Website and infrastructure deployment remain in `openox-dev`.

## Storage compatibility

Releases containing persisted-storage changes require a passing [storage compatibility](../test/references/storage-compatibility.md) upgrade matrix.

## App Store releases

Use the [App Store Connect CLI](https://asccli.sh) (`asc`). Check `asc auth status` and use an existing App Store Connect API key if needed. The app ID is `6802224502`. Follow the [App Store release flow](references/release-flow.md) for provenance, listing metadata, release notes, and staging. Keep private artifacts and credentials outside Git.

Do not submit App Review or release the app; the operator does both manually. For TestFlight-only distribution or upload maintenance, see [iOS CI upload and announcement](references/ios-ci.md).

## Prepare packages

Update the selected package’s `package.json` on `main`. Package metadata and package-owned checks are the sources of truth.

| Package | Directory | Release tag | Distribution |
| --- | --- | --- | --- |
| Ox CLI | `apps/cli` | `ox-cli-v<version>` | GitHub Release, installed by `apps/cli/install.sh` |
| `@openox/services` | `packages/services` | `services-v<version>` | npm |

Run `bun run ci`. The CLI is private to npm and ships only as standalone executables; verify it with `apps/cli/standalone-check.ts`, and the release requires the four-platform checks in `.github/workflows/cli.yml`, which CI also runs when CLI inputs change. Installed CLIs check GitHub Releases at most daily and update with `ox update`, so publish a GitHub Release for every CLI version. `.github/workflows/cli-release.yml` releases the CLI daily: when CLI inputs changed since the latest `ox-cli-v*` tag, it patch-bumps `apps/cli/package.json` and `bun.lock` on `main`, verifies, and publishes. Dispatch it with `mode: dry-run` to preview, or `mode: release` with `bump: minor` or `major` for a larger bump. For services, run `bun run build:services`, then `packages/services/package-check.ts`. `@openox/protocol` is private and bundled into the CLI; the services package ships repository data only. Keep release artifacts outside Git.

## Publish packages

Publication requires explicit authorization; do not create or push release tags or dispatch `mode: release` without permission. The daily CLI schedule is the operator's standing authorization. For CLI releases, `.github/workflows/cli-release.yml` validates the version against `main`, runs `bun run ci`, requires all four standalone platforms to pass, and publishes archives, `SHA256SUMS`, and `install.sh` to a GitHub Release. For services tags, `.github/workflows/npm-release.yml` validates the tag, main ancestry, and artifacts before invoking `scripts/npm-publish.ts` with the verified tarball.

First npm releases require authorized interactive publication of the verified tarball with two-factor authentication. Later releases use Trusted Publishing through the `npm-publish` environment. The publisher checks package name, version, archive name, and integrity; an identical published version is a no-op and different contents fail closed. `--dry-run` still queries npm and exercises publication validation; it is not an offline test.

Report package/version, artifact checks, publication result, and unperformed steps. Never expose signing keys, npm tokens, or reusable credentials.
