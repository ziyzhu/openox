---
name: build
description: Build native apps and bundled services, regenerate schemas, and run static, type, packaging, generated-artifact and build-tool checks. Storage upgrades and live Profile verification are separate; publication belongs to release.
---

# Build

Run from the repository root after `bun install`. Executable maintenance helpers
live in `scripts/`; shared subprocess and generated-file helpers live in
`../../lib.ts`. They resolve repository paths independently of the caller's directory.

## Commands

| Command | Purpose |
| --- | --- |
| `bun run lint` | Repository source policies, resource validation, exact dependency pins, and five TypeScript projects. |
| `bun run lint:isolated` | Run `lint` with an empty environment and a throwaway home; the pre-commit hook uses it. |
| `bun run audit` | Report dependency advisories at moderate severity or higher; CI runs it weekly and on dependency changes. |
| `bun run build` | Verify generated schemas, generate agent/service resources, and build/verify portable packages and CLI consumers. |
| `bun run ci` | Run lint and build with frozen dependencies, no `.env` loading and generated-resource drift checks; see [portable checks](portable.md). |
| `bun run ci --ios-only` | Validate the native toolchain, install frozen dependencies, generate the agent, and build unsigned iOS only. |
| `bun run ci --macos-only` | Validate the native toolchain, install frozen dependencies, generate the agent, and build unsigned macOS. |
| `bun run build:profile-schema` | Regenerate Profile RPC JSON/Swift artifacts. |
| `bun run build:repository-schema` | Regenerate repository JSON/Swift artifacts. |
| `bun run build:provider-schema` | Regenerate provider definitions schema. |
| `bun run build:services` | Rebuild bundled services and model-action resources. |
| `bun run generate:ios` / `bun run generate:macos` | Generate Xcode projects from each app's `project.yml`; commit generated iOS changes. |
| `bun run build:macos` | Generate the native host-only project with XcodeGen and build for macOS 26+. |
| `bun run build:ios` | Build the iOS app for a generic Simulator without booting one. |
| `bun run build:android` | Rebuild agent bundles, assemble the Android debug and release APKs, and run Android Lint; CI runs the same command. |
| `bun run build:agent` | Rebuild native bundles, the portable prompt renderer, package-owned bundled skills, and TS-owned `ModelGuidance.generated.swift`. |

Both native builds write the full xcodebuild log to the system temporary directory and print
only `PASS` or the unique compiler errors with the log path; a Swift warning in `apps/` fails the build; read the log only when the summary
is not enough. Append xcodebuild arguments such as `-derivedDataPath <dir>` to either command.
For changes confined to `apps/shared`, `build:macos` compiles the same shared sources without
a Simulator; use it as the first compile check, then `build:ios` before iOS verification.

`postinstall` sets `core.hooksPath` to `.agents/hooks`. The pre-commit hook blocks staged lockfiles unless `OX_ALLOW_LOCKFILE_CHANGE=1` and runs `lint:isolated`. Bun runs dependency lifecycle scripts only for `trustedDependencies`; keep that list empty unless a script is reviewed.

The pre-push hook acts on pushes to `main`. It warns when the latest CI run on `main` failed, then verifies the pushed commit in a detached worktree under the temporary directory: `lint`, `build` and the generated-file drift check always, plus the builds its changed paths select. A failure blocks the push; `OX_SKIP_PREPUSH=1` skips verification.

## What runs for a change

`.github/ci.json` `inputs` is the only path map. CI, the pre-push hook, iOS Upload and the CLI release planner read it through `scripts/changed-targets.ts`; change paths there, not in workflows.

| Changed | CI on `main` and pull requests | Pre-push |
| --- | --- | --- |
| anything | `bun run ci` | `lint`, `build`, drift |
| iOS inputs | unsigned iOS build | `ci --ios-only` |
| macOS inputs | unsigned macOS build | `ci --macos-only` when no iOS build ran |
| storage inputs | macOS build and `compat verify` | not run |
| Android inputs | `build:android` | `assembleDebug` |
| CLI inputs | four-platform standalone checks | not run |

The nightly schedule and manual dispatch run every target. iOS Upload runs as its own workflow after a green CI run on `main`, so App Store Connect failures do not fail CI.

`lint` rejects code comments and unit tests in Swift, TypeScript, and JavaScript.
Keep existing build and integration checks; do not add to the comment baseline
or the allowlist of existing checks. `lint` also validates public/private-content
boundaries, iOS Client-runtime layering, platform source ownership, unsafe absolute-path
slicing, unreviewed raw continuation bridges (framework callbacks use `withOnceContinuation`), bundled skill packages and links,
translations, provider models, and bundled service manifests/installers. It runs the explicit check list in `scripts/lint.ts`
against the full repository, then checks TypeScript without generating or fixing files. Keep cross-file and resource checks here rather than forcing them into
per-file JavaScript lint rules. `build` checks schema consistency before generating
resources and verifying packages; native compilation remains explicit through
`build:ios` and `build:macos`. `.agents/tsconfig.json` includes test, Gym, demo,
setup, build, and release code.

## Maintain generated sources

Change the owning source, regenerate with its public command, and review the
focused output diff. Do not change contract schemas merely to make checks pass;
service manifest changes require maintainer approval.

Provider, bundled-service, native-target and agent-bundle rules are in [architecture](architecture.md); read it before changing those sources.

Run `bun run ci` after maintenance. `.bun-version` and `.github/ci.json` own shared
CI toolchain and platform requirements; applicable versions are checked before installation.
`scripts/ci.sh` owns credential-free orchestration.
Simulator provisioning belongs to `setup`; publication belongs to `release`.
Individual checks may be invoked directly for debugging.
