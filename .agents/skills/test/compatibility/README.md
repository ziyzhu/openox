# Storage upgrade cases

No automated upgrade case is currently established; portable checks and conversation
smoke do not count. Run cases with [the upgrade procedure](../references/storage-compatibility.md).

Each case records the source release, exact source revision/build, target
revision/build, affected storage owners, immutable milestone identities, snapshot
hashes, expected preserved data, allowed transformations and private evidence path.
Choose supported historical source versions explicitly; do not infer support for
every release from one predecessor. Validate templates with
`bun run sim:launch --template <path> --validate`. Add concrete cases only after
the predecessor artifacts and expected data are available.
