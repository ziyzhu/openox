# Storage compatibility

Use this guide whenever a change affects persisted filenames, directory layouts,
Codable schemas, UserDefaults, Keychain metadata, service repositories, Profiles,
conversations, indexes, or legacy formats. It applies during development, not only release
preparation; transient in-memory state with no persisted representation is excluded.

Preserve user data across app upgrades. Treat a clean install as insufficient evidence whenever code changes a persisted path, name, identifier, encoding, ownership boundary, or input to derived indexing.

Read [storage.md](storage.md) before changing or reviewing storage. Update it in the same change whenever a storage location, format, retention rule, backup policy, or owner changes.

## Compatibility boundary

Use `StorageMigrator` as the ordered startup and recovery coordinator. Keep compatibility transforms in `ProfileMigrator`, `ApplicationStorageMigrator`, `CredentialMigrator`, and `RepositoryMigrator` under `apps/shared/Runtime/Storage/`; share stateless conversion and verified-copy helpers through `StorageMigrationSupport`. Profile activation must pass through `ProfileMigrator` before publishing its scope; repositories and schedules must pass through their scoped preparation before loading. Runtime consumers must not infer legacy formats or read potentially old state before preparation completes.

Run application-wide migration before constructing storage consumers. Resolve and migrate the active Profile before publishing it to conversations, skills, artifacts, or other readers. Prepare the Local service repository before service discovery and search indexing. Apply the same gate before activating another Profile. Keep upgrades lazy: discovery must not migrate inactive Profiles, and their settings must not open old-format content before activation. Existing interrupted-publication recovery remains an application-wide prerequisite.

Do not expect runtime code to infer arbitrary incompatibilities. Every incompatible change needs an explicit version milestone or an unambiguous structural probe for formats that predate versioning. Reject unknown future versions rather than interpreting them as current data.

Treat milestone identifiers as immutable persisted data, not editable labels. Once any build, including a local development build, can stamp a milestone, never rename, remove, reuse, or reorder it; append a new milestone and migration instead. A newer build opening a Profile creates a downgrade boundary for every older build that shares that app container.

## Design a migration

Identify:

- the last shipped representation and every supported legacy representation;
- the authoritative data, derived purgeable data, user-owned working state, and credentials involved;
- the first reader that could observe the new representation;
- how partial migration is detected and resumed.

Before running another checkout or older build against an existing app container, compare its current schema with the stored milestone. Use an isolated numbered QA simulator or a restored upgrade fixture when they differ. If downgrade compatibility is required, design and verify it explicitly; otherwise fail closed with an actionable message that tells the user to reinstall the version that last opened the data or a newer one.

Build inventory-relative paths from traversed entry names, not by slicing absolute URL strings: Foundation enumeration can expand `/var` or `/tmp` aliases to `/private/...`. Verify aliased roots and nested entries while retaining symlink rejection. For URL enumerators, derive relative paths from `pathComponents.suffix(enumerator.level)`. Run `bun run lint` to catch the known absolute-path slicing and replacement patterns.

Prefer ordered, retry-safe milestones. Stamp a milestone only after all of its operations succeed. Preserve a recoverable source or equivalent destination across interruption. Define collision behavior explicitly; never replace ambiguous user data. Preserve Local Git history, index state, working-tree changes, and detached views unless the migration specifically and safely transforms them.

When moving UserDefaults values into authoritative files, read the app's persistent domain rather than its search-list getters. Registered, argument, suite, and global fallbacks are not persisted app input; after cleanup they can otherwise recreate removed keys, import unintended approval policies, or cause false destination conflicts. Verify the first launch and relaunch with fallback-domain values present.

Run legacy Profile transforms on an isolated verified copy, then publish the complete validated destination through the recovery journal. Preserve the original representation until publication; milestone progress on a working copy must not advance the original Profile.

Migration and recovery failures are never shown to users. They log a structured deferral, keep the source, and isolate the affected feature with all readers, writers, and background execution gated. There is no timed retry: migrations run again only on app launch, Profile activation, or conversation open. When the selected Profile cannot migrate, startup opens another current Profile without changing the stored selection; with none, it stays loading until foreground. Only conditions that require user action (a newer schema, an unreachable Profile folder, a missing Keychain entitlement) are surfaced. Never require the user to repair files or discard data, and never roll back to a stale snapshot that could replay effects.

Keep a legacy read fallback during the migration window when it materially reduces data-loss risk, but make the migrator responsible for converging storage to the current representation. Entity conversion may be lazy: publish the current entity and its owned references atomically, use its ordinary representation as completion evidence, and retain the source for retries without separate progress records. Gate every history/execution path, keep listings metadata-only, serialize file-index publication with file mutations, and preserve deletion tombstones so retained sources cannot resurrect entities. Derived caches may be invalidated and rebuilt after authoritative migration succeeds.

Log structured detection, start, completion, deferral, and failure events without credentials or reusable secrets. Include the source and target milestone and bounded item counts so TestFlight diagnostics can distinguish absent data from failed discovery or indexing. For decoder failures, log the source-relative file, record number, coding path, and error kind without payload values; a “missing data” Cocoa error can mean an omitted field, not a missing file. A current milestone does not prove every historical transcript record uses the current encoding: retain structural compatibility probes at the conversion boundary.

## Before and after templates

Every persisted-storage change requires paired `before.json` and `after.json`
device templates, immutable snapshots, and expected results before it is considered
verified. Keep templates, snapshots, and evidence in a private workspace outside
Git. Record the exact source revisions, build identities, schema milestones,
snapshot hashes, and affected storage owners for both sides.

Use the [device-template workflow](../../setup/references/device-templates.md). Capture
`before` from the actual predecessor build before changing its data; capture
`after` from the changed build after migration and representative ordinary writes.
Logical templates serialized with current types and provenance labels alone do
not prove compatibility. Use `storage` replay entries for exact encoded data,
including required preferences, app-group state, and SQLite sidecars captured
with the app stopped. Provision device-bound credentials, bookmarks, and OS
permissions separately; never put secrets in tracked templates. Preserve the Profile root directory identity when replaying its contents; replacing the directory itself can invalidate its bookmark even at the same path.

Validate both templates offline, then replay each on an isolated, reserved
simulator using the matching build, bundle identifier, and explicit write
permissions. Never replay over another agent's or personal data. Preserve
immutable inputs and collect separate results for every matrix row:

| Build | Template | Required result |
| --- | --- | --- |
| Predecessor | Before | Establish the predecessor baseline and expected user-visible data. |
| Changed | Before | Read and migrate older data completely; perform ordinary writes and verify second-launch stability. |
| Changed | After | Read its own output, preserve user edits, and verify second-launch stability. |

The changed build reading `before` proves upgrade compatibility. Verify data
completeness, ownership, retained edits, and bounded resource use, not just startup
success. Compare complete before/after trees and structured migration logs.
Missing predecessor builds or snapshots block upgrade verification and must be
reported, not replaced by a clean install.

Downgrade compatibility and approval are not release gates. Run the predecessor
against `after` only when downgrade testing is explicitly requested, including
ordinary writes and a return to the changed build. Report known incompatibilities
without blocking release; never remove or rewrite milestones to make a test pass.

## Verify upgrades

Exercise an upgrade fixture produced by the oldest supported shipped representation. Prefer a snapshot written by the actual predecessor build; a fixture serialized only through current types is not evidence that every shipped representation is covered. Verify:

- first launch migrates before any consumer or indexer reads the state;
- the migrated data is complete and user-owned edits remain intact;
- a second launch is a no-op;
- interruption or unavailable iCloud content defers safely and resumes;
- collisions and unknown future versions fail closed with actionable diagnostics;
- an older build is never installed over data stamped by a newer build during upgrade testing unless the downgrade path is explicitly under test;
- fresh install still works, but is not the only tested path.

Include oversized predecessor transcripts and individual JSONL records when verifying conversation migrations. A generic file-read cap is not a format incompatibility, and line-by-line processing is not bounded if one record contains huge invocation results. Hash and archive source bytes incrementally; validate checkpoints against the original representation before changing payloads to references.
Also bound aggregate Profile imports: stage and verify conversations individually, and pass bridge payloads as data instead of compiling them into JavaScript source. A fresh or small Profile cannot expose whole-history allocation failures.

Keep sanitized predecessor snapshots and upgrade evidence outside the repository. For Local services, include dirty and clean Git states when relevant. Run the relevant repository checks and exercise the installed iOS build through the startup flow before calling the migration verified.

## Required repository gate

Run this gate after every coordinator or scoped migrator change, including refactors and diagnostic-only edits:

1. Select a numbered QA simulator and use its assigned debug port.
2. Force-build, install, and launch the DEBUG app on that simulator with bundled services.
3. Run the before/after template matrix on isolated reserved targets, including upgrade and second-launch stability. Store templates, snapshots, and evidence outside the repository. Older-reader checks are optional and require an explicit downgrade-testing request.
4. Run `bun run lint` and `bun run build`.
5. Confirm the installed app reaches its normal UI and logs `StorageMigrator.prepare done` followed by `HostRuntime storage prepared` and `HostRuntime profile prepared`.

Use [simulator setup](../../setup/references/simulator.md) for the build, install, launch, and port assignment. Resolve the installed data container with `xcrun simctl get_app_container <UDID> <bundle-id> data`.
Use task-specific DerivedData outside the repository. Installing the new app must
preserve the predecessor container; do not uninstall or erase as upgrade setup.

For every newly added ordered Profile milestone, compare complete before/after trees from an actual predecessor build and verify second-run stability. Sanitize snapshots without changing their encoded shape and retain them outside the repository.

The [release corpus](../compatibility/README.md) replays every App Store release's own macOS output through the current build with `bun run compat verify`; CI runs it when storage inputs change and nightly. It proves macOS upgrade from each release for Mock-written data only; it does not replace the matrix above for iOS-only, iCloud, credential, interrupted or large-Profile paths. Do not claim automated migration coverage from the iOS conversation smoke.
