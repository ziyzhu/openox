---
name: rewrite
description: Mechanically port the iOS app, including its Profile runtime, Client and Profile server, to another platform such as Android, Windows, Linux or web, keeping the source tree file-for-file aligned with apps/ios and apps/shared, the ox CLI working against the port, and UX at parity. Use for starting a new platform port, continuing one, or auditing a port's tree, CLI and UX parity.
---

# Rewrite

A port is a translation of the Swift sources, not a redesign. iOS and `apps/shared`
are the source of truth for behavior, names, layout and copy. The port lives in
`apps/<target>/` and is registered in [ports.json](ports.json).

## Tree

Every port mirrors the Swift tree under four roots and keeps one platform-only root:

| Port path | Swift source |
| --- | --- |
| `apps/<target>/Client/…` | `apps/ios/Client/…` |
| `apps/<target>/Runtime/…` | `apps/shared/Runtime/…` or `apps/ios/Runtime/…` |
| `apps/<target>/Platform/…` | `apps/shared/Platform/…` or `apps/ios/Platform/…` |
| `apps/<target>/Diagnostics/…` | `apps/shared/Diagnostics/…` or `apps/ios/Diagnostics/…` |
| `apps/<target>/<PlatformPrefix>/…` | none: entry point, OS integrations, build glue |

A port file has the Swift file's relative path with the target extension, and an
`IOS` filename prefix becomes the target's `platformPrefix`
(`apps/ios/Runtime/IOSProfileRuntime.swift` → `apps/android/Runtime/AndroidProfileRuntime.kt`).
Keep types, functions, accessibility identifiers, log events and strings named as in
Swift. Put a Swift file's helpers, view models and extensions in that same port file
instead of new files. When the language forbids one-file-per-type, follow its
convention only inside the mirrored path. Configure the build to read sources from
these roots; do not nest them under the toolchain's default layout.

A Swift file with no meaning on the target (iOS system APIs such as APNs, iCloud,
BackgroundTasks, CADisplayLink or UIKit plumbing, and migrations of earlier iOS data) is
listed with its reason in [not-applicable.json](not-applicable.json) instead of being
ported as an empty stub. Keep each port's progress tree current with
`bun .agents/skills/rewrite/scripts/port-status.ts <target> --tree --write apps/<target>/PORT.md`
and commit it with the slice; it shows the Swift tree against the port, marking ported,
missing and not-applicable files.

`bun run lint` runs `port-parity-check.ts`, which fails on any port file without a
Swift counterpart at its mirrored path. Do not add exclusions; move or merge the file instead.

## Order of work

1. Register the target in `ports.json`, for example
   `"android": { "app": "android", "extension": ".kt", "platformOnly": "Android/", "platformPrefix": "Android" }`,
   and scaffold the project whose source roots are the four
   mirrored roots plus the platform root. Read [targets](references/targets.md) for
   the toolchain, packaging and Debug transport per platform.
2. Run `bun .agents/skills/rewrite/scripts/port-status.ts <target> --missing` and port
   in its order: Diagnostics, Platform, Runtime, then Client. Port the smallest
   vertical slice that runs end to end before widening: logging, Profile storage,
   the agent bundle runtime, one model provider (Mock first), conversations, `execute`
   with `ox.fs`, then the Profile server.
3. Port the Profile runtime by loading the same shipped bundles iOS loads (the
   `PiDurable.bundle` agent harness, prompts, web extraction, service validation and
   runtime, `providers.json`, function contracts and `OxServices.bundle`) from the
   build outputs of `bun run build:agent`. Never fork their logic; implement only the
   native callbacks (`nativeModel`, `nativeTool`, `agentEvents`, `fileBackend`).
4. Port `Runtime/ProfileServer` so Clients can reach the Profile: JSON-RPC 2.0 over
   WebSocket on port 9876, bound only to Tailscale addresses (`100.64.0.0/10`,
   `fd7a:115c:a1e0::/48`) plus `127.0.0.1` in Debug builds, off until the
   Profile's Allow Connections is on, rejecting requests with an `Origin` header,
   at most 8 clients and 16 in-flight requests each, 96 MiB message limit.
   `profile.describe` must report `protocols.rpc` containing the version in
   `packages/protocol/methods.json` and list only methods the port implements;
   unsupported methods return `-32601`.
5. Port the Client from `apps/ios/Client`, matching iOS screen by screen. Read
   [parity](references/parity.md) before judging UX.

## Following main

A port matches the Swift at the `syncedTo` commit recorded for it in `ports.json`.
After rebasing the port onto `main`, run
`bun .agents/skills/rewrite/scripts/port-status.ts <target> --stale` and clear its
changed, added and deleted Swift files before porting new ones, then set `syncedTo`
to the `main` commit the port was rebased onto in the same commit.

## CLI parity

The `ox` CLI is the contract test for the Runtime and Profile server; it validates
every result against `packages/protocol`. Read [verification](references/verification.md)
and run its CLI pass against a Debug build after every Runtime change. A method is
ported only when its results validate and the CLI commands that use it work: start
with `profile describe`, `profile providers`, `conversation list|new|send|inspect|respond|stop`
and `service list`. Change the protocol only through `packages/protocol` and
`bun run build:profile-schema`, never by loosening a port.

## Definition of done for a slice

- `bun run lint` passes, including port parity, and the target's own build passes
  with warnings as errors.
- The CLI pass in [verification](references/verification.md) passes against the port.
- The touched screens match iOS per [parity](references/parity.md), with screenshots
  from both kept outside the repository.
- `port-status.ts <target>` shows the new files as ported; report its totals.
- Setup instructions for the target live in the `setup` skill, not here.
