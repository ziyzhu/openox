# Storage upgrade corpus

`corpus/` holds one entry per App Store release (`ios-v*` tag): a sanitized container
written by that release's own macOS build, and the user-visible data it must keep.

```sh
bun run compat record (--tag ios-vX.Y.Z | --missing)
bun run compat verify [--app <Ox.app>] [--keep]
bun run compat coverage
```

`record` builds the tag in a temporary worktree, launches it with an isolated home,
bundle identifier and Keychain service, drives Mock through that tag's own CLI
(memory, a titled conversation, thinking, a file written by a tool), then stops it,
removes logs and replaces the host name. It refuses to overwrite an entry and fails if
the archive still contains the user name, host name or temporary paths.

`verify` replays every entry through the current macOS build twice. It requires the
current milestone, the same memory, conversation, transcript and file, a completed
ordinary write, the write retained on relaunch, no second migration and no error logs.
CI runs it when storage inputs in `.github/ci.json` change and nightly.

`coverage` fails if any `ios-v*` tag has no entry. The App Store Announcement
workflow runs it daily after tagging; when an entry is missing, its `record-corpus`
job runs `record --missing` and commits the result to `main`.

Entries are immutable: never re-record, edit or delete one to make verification pass.

The corpus covers macOS containers produced by Mock. It does not cover iOS-only
paths, iCloud, Keychain credentials, real providers, interrupted migrations, large
Profiles, or downgrades; use the before/after template matrix for those.
