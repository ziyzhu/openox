# On-Device Storage

This is the canonical map of state Ox persists. Update it whenever a storage
location, retention rule, backup policy, or owning component changes. Encoded
types remain authoritative in their `Codable` implementations.

## Storage map

```text
<app container>/
├── Library/
│   ├── Preferences/                         framework preferences and ignored predecessor keys
│   │   └── appearance                      iOS system, light, or dark appearance selection
│   ├── Application Support/
│   │   ├── Configuration/
│   │   │   ├── settings.json               format-1 app language selection
│   │   │   ├── profiles/<Profile UUID>/secrets.json  macOS only: version-1 Secret metadata/bindings of that Profile; no secret values
│   │   │   ├── profiles/<Profile UUID>/connections.json format-1 allowConnections of that Profile; defaults off
│   │   │   ├── mounted-repositories.json   version-1 bindings to Files grants
│   │   │   ├── external-profiles.json      selected Profile bookmarks/display names
│   │   │   └── device-folder-grants.json    Profile-bound native bookmarks
│   │   ├── state.json                      format-1 onboarding, starter count, active Profile,
│   │   │                                   cached region, ChatGPT agent identity,
│   │   │                                   optional What's New version and Profile configuration migration flag
│   │   ├── service-repositories/development/ simulator development HEAD snapshot
│   │   ├── RepositoryStaging/<Profile UUID>/ private repository downloads, recoverable snapshot backups, and mutation staging
│   │   ├── RepositoryMigrationBackups/     retained predecessor repository-skill migration sources
│   │   ├── scheduled-skills.json             legacy schedule migration source
│   │   ├── Profiles/<uuid>/profile.json    predecessor registration and downgrade guard
│   │   ├── Profiles/<uuid>/state.sqlite    retained predecessor database; inactive after portable migration
│   │   ├── Profiles/<uuid>/staging/        private owner lock and recoverable transfer staging
│   │   ├── Profiles/<uuid>/payloads/       private source/diagnostic archives, not attachment history
│   │   ├── StorageMigration/RetainedStages/ abandoned predecessor working copies/stages
│   │   ├── StorageMigration/PiProfiles/<uuid>/public-journal.json public/private publication and retained original
│   │   ├── StorageMigration/PiProfiles/<uuid>/journal.json  publication journal + conversion mappings
│   │   ├── StorageMigration/PiProfiles/<uuid>/source-<uuid>/ retained native source Profile
│   │   └── logs.jsonl                       capped structured diagnostics
│   ├── Caches/
│   │   ├── PiDurableProof/Native/<uuid>/session.sqlite  Opt-in temporary-conversation cache Session; WAL sidecars
│   │   ├── PiDurableProof/NativeFiles/<uuid>/state.sqlite + conversation/shared files  Temporary-conversation filesystem
│   │   ├── PiDurableDiagnostics/<action>/<uuid>/session.sqlite  Upstream storage conformance/benchmarks; removed after each request
│   │   ├── DeviceTemplates/<run UUID>/input.json Debug Simulator-only transient setup input
│   │   ├── DeviceTemplates/<run UUID>/result.json redacted application result
│   │   ├── DeviceTemplates/<run UUID>/preferences-before.plist original changed preferences
│   │   ├── DeviceTemplates/<run UUID>/providers-before.json original provider configuration before typed default-model changes
│   │   ├── DiscoveredModels.json            purgeable per-provider model discovery results and fetch times
│   │   ├── ProviderModelCatalog.json        purgeable upstream model capability metadata
│   │   └── ServiceSearchVectors.plist       purgeable service-search embeddings
│   └── ...                                  system-managed framework state
├── Documents/                               visible in Apple Files
│   └── Profiles/<ProfileName>/              complete portable Profile
│       ├── profile.json                 identity and portable storage milestone
│       ├── .ox/state.sqlite             conversations, settings, indexes; DELETE journal
│       ├── .ox/service-repositories.json    repository enablement, origins, conflict resolutions
│       ├── .ox/policy.json                   format-2 global/source/action approval overrides within this Profile
│       ├── .ox/services.json                 format-1 service display names
│       ├── .ox/providers.json                format-2 provider overrides and optional defaultModel
│       ├── .ox/remote-agents.json            remote agent connection configuration
│       ├── repositories/Local/              complete editable Local repository
│       ├── repositories/<repository name>/ installed remote snapshots; stable folder names
│       ├── repositories/<name> Copy <uuid>/ interrupted-publication recovery copies
│       ├── .ox/payloads/, .ox/staging/ retained payloads, owner lock and file staging
│       ├── MEMORY.md                        authoritative memory and response preferences
│       ├── .ox/legacy-soul.md                exact retired voice source, when present
│       ├── skills/<name>/...                authoritative editable user skill packages
│       ├── conversations/<Pi-ID>/...        mutable conversation-owned files and directories
│       ├── <shared folders>/...             mutable Profile-owned files; no required hierarchy
│       └── artifacts/<filename>             retained ordinary predecessor files only
├── Keychain                                 provider and service credentials, accounts prefixed `<Profile UUID>/`
└── WKWebsiteDataStore(forIdentifier:)       website state per Profile

<configured iCloud container>/
└── Documents/<ProfileName>/              predecessor Profiles; live Pi activation refused

<configured app group>/
└── ShareImports/
    ├── Staging/<uuid>/<artifact>             incomplete extension write
    └── Pending/<uuid>/<artifact>             complete copy awaiting import

<developer host Keychain>/
└── service <configured bundle identifier>.dev.llm
    └── account api:<provider-id>             simulator bootstrap API key
```

The ignored `apps/ios/Local.xcconfig` supplies the development team and application
bundle identifier. Build settings, property lists, and entitlements derive the Share
Extension bundle identifier, app group, iCloud container, Keychain service, and
website-data namespace directly from that bundle identifier. Agent skill and conversation
packages use canonical OpenOx type identifiers; the app continues importing the
legacy bundle-derived identifiers.

At startup, `StorageMigrator` removes retired Gemma 4 model artifacts and clears
that provider when it was the saved default.

Primary owners:

Choice, approval, and secret-entry prompts are transient `Conversation` interactions, not new persisted presentation steps. Resolving one returns its answer to the waiting operation without recording a separate prompt receipt. Older prompt steps remain readable but are omitted from conversation display. Model-facing tool results and explicit Always allow policies retain their existing persistence.

User turns optionally retain `scheduleName` in native presentation annotations. Scheduled submissions snapshot the schedule name without changing their intent or model messages. Older turns omit the field and remain readable; no migration is required. The initial user turn of a schedule-created conversation can also use its existing conversation-level schedule identity for display. Unmarked later historical turns cannot be safely distinguished from manual messages.

Service-inspector conversation content optionally stores `pageID`, a transient live service-page UUID. Older links omit it and keep their existing inspector behavior. Service-page cards resolve only the matching resident page; after closure or restart they show unavailable rather than creating a replacement or repeating an action. The optional field requires no migration and contains no website data.

- App state file — owners: Platform/Models/AppState.swift and its concrete AppStateStore; UI onboarding/starter count/What's New seen version, StorageRoot, AppRegion, and ChatGPTSubscriptionAccount use the same serialized MainActor writer.
- Connection settings files — owner: Platform/Models/ConnectionAccess.swift; one per Profile, kept when switching Profiles, normal device backup eligibility, absent permission defaults off. Only trusted user controls can change them.
- Language settings file — owners: Platform/Models/AppSettings.swift and AppLocale; persisted before publishing the observable language and nonisolated locale cache.
- Service preferences and Action policy files — owner: Services/ServiceManager.swift; persist before publishing changes. Unavailable policy is Ask, and failed Always allow publication does not approve the pending operation.
- Provider configuration and model caches — owner: Runtime/ModelProviders/ProviderRegistry.swift; configuration uses the Profile state directory and derived model caches use Caches; preference conversion belongs to ApplicationStorageMigrator
- Keychain credentials — owner: Runtime/Credentials/Credentials.swift
- Retired read-aloud voice preference — retained in UserDefaults and ignored
- iOS appearance — owner: Client/UI/Theme.swift; `appearance` in the app's standard UserDefaults domain stores `system`, `light`, or `dark` through SwiftUI AppStorage. Missing values follow System. App-wide across Profiles, eligible for normal device backup, retained until changed or app data is removed. OxApplicationView applies the override; SettingsSheet edits it.
- iOS voice input language — owner: Client/Features/Conversation/SpeechRecording.swift (`SpeechLanguage`); `speech.language` in the app's standard UserDefaults domain stores a BCP 47 identifier through SwiftUI AppStorage. Missing or empty values follow the app language. App-wide across Profiles, eligible for normal device backup, retained until changed or app data is removed. SettingsSheet edits it.
- Fixed app-storage paths and backup policy — owner: Runtime/Storage/AppStoragePaths.swift
- Active and saved profiles — owners: Runtime/Storage/StorageRoot.swift and Runtime/Profile/ProfileStore.swift
- Profile execution/history/documents — owner: Pi Durable; host-neutral open runtime: packages/agent/src/profile/runtime.ts (`ProfileRuntime`, formerly `OxAgentSession`; persisted formats unchanged); native Session/owner lifetime: Runtime/Durable/DurableProfileStore.swift; native conversation/presentation: Runtime/Conversations/Conversation.swift and ConversationManager.swift; application facade: Runtime/Profile/ProfileRepository.swift. Native type renames do not change persisted ConversationMeta, Turn, RPC, or compatibility-ID formats.
- Compatibility startup/recovery ordering — owner: Runtime/Storage/StorageMigration.swift
- Profile milestones, conversion, and publication recovery — owner: Runtime/Storage/ProfileMigrator.swift and its `ProfileMigrator+*.swift` extensions
- App-wide preferences, catalogs, bookmarks, and schedules — owner: Runtime/Storage/ApplicationStorageMigrator.swift
- Credential conversion — owner: Runtime/Storage/CredentialMigrator.swift
- Repository compatibility — owner: Runtime/Storage/RepositoryMigrator.swift
- Shared stateless conversion and verified-copy helpers — owner: Runtime/Storage/StorageMigrationSupport.swift
- File metadata — owner: Runtime/Files/FileItem.swift
- Folder bookmarks — owner: Services/Native/DeviceFolderStore.swift; records include nullable profileId, with unassigned grants inaccessible until explicitly assigned. ApplicationStorageMigrator stamps predecessor records as unassigned while preserving bookmarks. ProfileMigrator filters retired ios:files attachments at the ProfileRepository metadata boundary; ordinary saves converge them. ApplicationStorageMigrator expands Files source policies into filesystem Action overrides without widening approval. Older readers ignore Profile ownership, and older writes can lose ownership fields; downgrade is not ownership-compatible. iOS uses minimal bookmarks, macOS uses security-scoped bookmarks through target-owned adapters. New grant IDs include UUIDs so revocation followed by mounting another folder cannot revive an old binding.
- Mounted repository bindings — owner: Services/Repository/MountedRepositoryStore.swift; device-local, visible/executable only through a grant owned by the active Profile, no source copies or migration. Missing settings mean no connections; malformed or future versions are preserved and block binding mutations. Revoked grants leave unavailable bindings until explicitly disconnected. Older builds retain but do not discover these bindings; mounted-repository functionality is not downgrade-compatible.
- Service repositories — owner: Services/Repository/Repository.swift and its Repository+*.swift extensions
- Service-search vector cache — owner: Services/Repository/ServiceSearchIndex.swift
- App log file — owner: Diagnostics/LogFile.swift
- Shared note inbox — owner: Runtime/Profile/SharedNoteInbox.swift and ShareExtension
- Scheduled skill definitions and run state — owners: Runtime/Skills/ScheduledSkills.swift and Runtime/Conversations/ScheduledSkillScheduler.swift
- Developer bootstrap credentials — owner: .agents/skills/setup/scripts/bootstrap.ts
- Debug Simulator device templates — schema/launcher: .agents/skills/setup/scripts/template-schema.ts and template.ts; native startup importer: Development/DeviceTemplate.swift. Control files live under Library/Caches/DeviceTemplates, are excluded from normal startup without explicit launch opt-in, and never become Profiles. Loaded input is removed and private credentials are released after application. Result/previous-preference files are purgeable QA artifacts; evidence copies stay outside Git. Template-created Profiles use ordinary production storage and remain until explicitly removed.

## Profile filesystem

`ProfileFiles` is the Profile file API. Its owned `ProfileFileStore` coordinates file identities, paths, ownership, directories, and a resumable mutation journal. The persisted Pi document retains its historical `ox.workspace` key. File bytes live in the Profile directory, never in SQLite blobs. `DurableFileStore` owns the native lock, staged transfers, pinned reads, verification, and atomic replacement; it composes descriptor-relative `DurableFileDirectory` operations. Normal runtimes inject `ProfileFileBackend` through `fileStorage`, without `FileFiles`, an artifact index, or immutable publication. Memory (up to 512 KiB) and user skills are authoritative physical public files; their predecessor Pi text documents are retired only by trusted preparation. Skill selections remain private Pi documents, and bundled System resources stay app-managed/read-only. Services and granted device folders retain their scoped mounts and permissions.

`ox.fs.rm({path, recursive?})` replaces `ox.fs.delete` and `ox.fs.rmdir`. Ordinary Profile files and selected-folder items move through native `FileManager.trashItem`; native failures never fall back to permanent deletion. Files and empty directories are accepted; nonempty directories require explicit recursive removal, including dotfiles. The OS and provider own trash location, recovery, and retention; OpenOx creates no custom trash folder. Local service source items also use native trash through their scoped owner; service roots retain their lifecycle APIs. Conversation deletion, internal cleanup, and replacement are unchanged. Ordinary dotfiles are addressable; `.ox`, retained private staging, and legacy private file metadata remain protected. Profile removal journals one whole-item `trash` operation in `ox.workspace` version 2, with an identity migration from version 1; existing version-1 pending operations retain their original semantics. Native completion precedes index publication; replay accepts an absent source and trash failures reconcile the current disk state without a permanent-delete fallback. Older document readers reject version 2; downgrade compatibility is not a release gate. Old filesystem Action Ask/Block policies conservatively constrain `ox.fs.rm`; old Allow policies are not widened into recursive removal, and predecessor keys remain stored.

New files have opaque registrations with an initial extension hint, not artifact paths. Same-path edits retain references. Rename and move retire the old registration and create a new one; old messages show the file as deleted rather than following it. Current paths determine content type. Messages read current contents; copy creates an independent file, and deletion makes references unavailable. Request-owned verified bytes and temporary exports/previews are not persisted attachment versions. Empty directories persist. Relative file paths use `conversations/<Pi-ID>/`; `/` addresses the Profile root. Read-only virtual `conversation.json` and `turns.jsonl` live alongside working files under `conversations/<Pi-ID>/`; these filenames are reserved by the agent filesystem. `conversations/<Pi-ID>/` is the sole advertised conversation namespace. `history/`, `chats/`, and UUID conversation paths resolve to it as unlisted compatibility aliases; native UUID requests are resolved to Profile-qualified Pi IDs before filesystem routing. No disk transcript is introduced. Existing working-file collisions remain on disk and in the file index; virtual record access reports the conflict without overwriting user bytes. Generic operations cannot mutate conversation roots, mounted roots, database/sidecars, the manifest, hidden staging, or private archives.

New conversation uploads and imported service files are published into `conversations/<Pi-ID>/`, including before the first message; temporary conversations use their isolated runtime. Profile imports without a conversation use `imports/`. Attaching an existing Profile file keeps its location and ownership. Model-facing references carry the current absolute virtual path; opaque file registrations remain at persisted and wire boundaries.

Ownership follows destination folders, not references. Conversation deletion records a tombstone before aborting work and removing its files, directories, and proven-owned private archives. Startup retries interrupted deletion. Moved-out shared files survive; forks and other references do not transfer ownership. Mutation intent and a prospective metadata delta commit before filesystem effects; registrations publish only after replay verifies completed replacements/moves. Conflict reconciliation starts from the prior committed registrations, so failed moves do not invalidate references at unchanged source paths. The additive nullable `pendingIndex` contains only file metadata changes and directories, never file bytes. Preflight rejects collisions, links, untracked destinations, and unexpected directory contents. Exact edits reject stale reads. Limits are 200 KiB text, 32 MiB ordinary binary files, and 10,000 Profile file entries. External content is reconciled before filesystem operations and through foreground/presentation refresh. Inventory is bounded, descriptor-pinned, link-safe, and caches hashes using modification/change/size stamps, without tracking inode identity. Observed missing paths retire registrations; recreating that path does not revive them. A delete/recreate between observations is indistinguishable from same-path replacement and is treated as an edit. Recovery conflicts discard interrupted intents and reconcile actual disk state, never reconstruct deleted attachment bytes or blindly overwrite external edits. Simulator evidence does not establish physical-device power-loss durability.

Profile discovery reads manifests only. Startup prepares the selected Profile; inactive Profiles migrate when selected or opened. Current-layout preparation requests only SQLite and its recovery sidecars at the final and interrupted-move locations. File operations reconcile their requested paths or subtrees, preserving unrelated registrations; explicit root listings/searches and recovery can scan the full tree. Native conversation summaries and stable Pi identities are installed without decoding transcripts. Opening, reading history, forking, or executing a conversation awaits its conversion; listing and deleting it do not. Export retains pending source entries and their payloads. Settings defer old-format content until activation. Recovery journals for already-started Profile publications still complete before discovery.

`StorageMigrator` appends `2026-10-10-profile-filesystem`, `2026-10-10-workspace-binding`, and `2026-10-10-profile-files` after the Pi milestone. Trusted preparation inventories predecessor metadata, preserves legacy aliases in the normalized file index, removes artifact entries from the text-document index and binds `ox.filesystem` to `profile-files-v1`. The gate alone resumes the prototype journal format. Ambiguous/shared/saved predecessor files remain Profile-owned. Private generated archives receive conversation ownership only from matching canonical source descriptors and their producing entry IDs; ambiguous producers remain Profile-owned. Existing artifact UI, wire fields, and user-authored helpers are compatibility facades over the filesystem, not another store; artifact helpers are excluded from normal discovery. `2026-10-11-public-profile-files` adds a fingerprint-verified, recoverably published split: public `Documents/Profiles/<name>` and private `Application Support/Profiles/<UUID>`. The private manifest registers the public folder; backups and abandoned stages remain private. Hidden source payloads move to private `payloads/` with legacy aliases; preparation binds `public-profile-files-v1`. The subsequent `2026-10-14-portable-profile` milestone stages and validates private state inside the Profile, stamps the retained predecessor registration to reject older readers, then atomically publishes `.ox/`. A prepared `.ox-stage-<id>` resumes after interruption. The original private database is retained for recovery. `2026-10-14-visible-profile` moves the contents of `.ox` into the Profile root after collision checks and snapshot validation. The source manifest is stamped first to guard older readers and moved last to publish; interrupted moves resume from the remaining source entries. Refresh the source inventory after validation closes SQLite, because checkpointing can remove WAL/SHM sidecars before publication. The empty `.ox` directory is removed. `2026-10-14-internal-profile-state` subsequently keeps `profile.json` at the root and moves `state.sqlite`, `payloads/`, and `staging/` under `.ox/`. It checks collisions and validates state before stamping the root manifest, which guards older readers; partial moves resume at the new milestone. Portable Profiles open in place from Files; SQLite uses DELETE journaling without a lifetime file ownership lock. Simultaneous editing across devices is unsupported. Cloud upload completion and third-party provider semantics require device verification. A full file-manager UI remains deferred; current viewers resolve nested Profile files and refresh deleted references.

Conversation export verifies live metadata and bytes, maps references to current file types, and includes referenced local dependencies in the existing portable package format. Import first creates an empty conversation, publishes files directly into its final working directory, rewrites references and sibling dependencies, then populates turns. Failures attempt conversation-owned cleanup and log cleanup failures; this is not an atomic package transaction. Retained migration source backups remain private recovery material outside the active Profile, not attachment history.

## Pi Durable Sessions and upstream diagnostics

The legacy cache and physical-publication formats below are predecessor representations consumed through `StorageMigrator`; ordinary temporary conversations now use the same filesystem in their isolated `NativeFiles` cache. SQLite-blob caches remain explicit diagnostic fixtures only.

`DurableConversationController` owns opt-in temporary-conversation Sessions under
`Library/Caches/PiDurableProof/Native/<uuid>/`. Several temporary conversations share each
Session. These private caches are purgeable, outside backup/sync/export, and never
opened by normal startup or Profile activation. They have no credentials or
website state. Native Sessions add `ox.profile`/`ox.file` documents and
`ox.chat` v1 conversation metadata plus `ox_blobs`/`ox_blob_chunks` for bounded
binary content. Pi conversation records are authoritative. `ox.chat` contains only
the external Ox UUID; a disposable UUID-to-Pi-ID lookup is rebuilt from Pi records
on open. No separate `ox.chats` registry is created or consulted; unconsumed cache
documents are left untouched, without converting user Profile data.
Blob commits precede document-reference commits; orphan reclamation is serialized
against readers/writers. This is not one combined document/blob transaction.
Submitted messages, contextual snapshots, model replies and native diagnostics
can be present: these are private user-owned scratch data, not anonymous fixtures.
The controller handles temporary conversations only; normal Profile activation never opens these caches. Ordinary temporary conversations now attach automatically, while the explicit launch flag retains a chosen QA cache identity.
An explicit launch with `OX_DURABLE_TEMPORARY_SESSION=<UUID>` allows an idle conversation
switched to temporary in the actual UI to attach to `NativeFiles`, including
Release builds on physical devices. Diagnostic RPCs remain DEBUG Simulator-only.
Admission waits for attachment and rejects preparation failure without selecting
the legacy loop. Preparing/attached conversations cannot become persisted. The test
skill's actual UI replay verifies reasoning, Markdown, native tools, Stop and
history retained across process reopen. Its stopped-process cache copies include
WAL/SHM and are private diagnostics, never Profile export/import or activation.

`DurableStorageController` owns fresh
`PiDurableDiagnostics/<storageConformance|storageBenchmark>/<uuid>/` fixtures for
published Pi storage conformance and benchmarks only. They use the native SQLite
facade without an Ox Session, Harness, scheduler, Profile content or provider
requests. One read dataset serves its warmup/retained sweeps; each write sample
and conformance case uses a separate database. The controller serializes requests
and refuses stale fixture reuse. SQLite closes before runtime disposal and
fixture/WAL removal on success/error. Abrupt termination or failed cleanup may
leave purgeable synthetic caches, never adopted or reopened by the runner.
Reports and whole-app process gauges stay outside the repository under `/tmp`.

Custom mock proofs, effect receipts, fault-injection hooks, artifact/security
fixtures, conversion/package experiments and the agent-overhead benchmark have
been removed. Existing retired cache directories remain untouched and ignored;
no production Profile format or compatibility milestone is changed.

### Predecessor physical files and conversation projections

`NativeFiles` uses `state.sqlite` and flat ordinary files in
`artifacts/`, including UTF-8 text artifacts. The native `DurableFileStore`
acquires the descriptor-relative `.owner` lock **before** SQLite opens and retains
it until database close. Files/directories reject links; published files are
single-link regular files. Private transfer staging, `.owner`, WAL and SHM are
implementation details, not independent authorities. Transfers use 128 KiB chunks;
reads still assemble a whole bounded file. Limits are 200 KiB text, 32 MiB binary,
10,000 indexed files, four native transfer handles and 240 UTF-8 bytes per basename.
Publication is write-once, digest-checked and flushed; metadata commits follow
physical publication. Failure between them can retain unreferenced physical bytes.
Logical removal hides the index entry but retains historical metadata/bytes.
Overwrite, edit, filename reuse and physical-backend orphan collection are refused.
`F_FULLFSYNC` has an explicit supported-platform fallback; simulator passes do not
establish physical-device power-loss durability.

Pi Durable 1.4.0 automatically upgrades SQLite schema 1 to 2 when opening storage,
rebuilding the task table to support sleeping tasks. Pi Durable 1.3.0 and earlier
reject the upgraded database; downgrade requires a retained predecessor snapshot.
Pi Durable 1.5.0 keeps SQLite schema 2 but migrates `pi.live` to version 3,
`pi.generation` tasks to version 2, and `pi.tool` tasks to version 3. Older
Pi runtimes cannot read or resume these newer document/task versions. Streaming
progress is held in memory for up to one second before storage publication.
Pi Durable 1.8.0 upgrades SQLite schema 2 to 3, storing task kinds, request IDs
and document kinds/keys as plain text instead of JSON string literals; earlier
runtimes reject the upgraded database, so downgrade needs a predecessor snapshot.
Pi Durable 1.10.0 keeps SQLite schema 3 but migrates `pi.live` to version 4
(retry backoffs gain `from`) and `pi.tool` tasks to version 5 (nested `namespace`
and checkpoint `tool`); 1.8.0 runtimes cannot read or resume them.
`ox_conversation_search` is an Ox-owned FTS5 table (trigram, `detail=none`) in
the same `state.sqlite`, created on first Profile open by a build that has it and
holding one row per entry with message text, capped at 32 KiB. It is derived from
Pi entries with no version: older builds ignore it, dropping it triggers a rebuild
on the next open, and a format change renames it. Progress is the highest indexed
entry per conversation; deleting a conversation deletes its rows. Temporary
Sessions never create it.
Pi's nine tables own history, documents and execution. `ox.profile` v1 provides
an index/integrity binding, not a competing manifest. `ox.file` v1 holds UTF-8
memory/skill documents. `ox.filesystem` v1 binds the backend as
`artifact-files-v1` or explicit `fixture-blobs-v1`; implicit transitions are refused.
`ox.artifact` v1 holds `{path,size,sha256,binary,saved}` without artifact bytes.
The Profile document kinds checkpoint every 32 ordinary changes.
`ox.conversation.presentation`, `.favorite` and `.read` v1 are conversation-scoped
latest projections. Title/visibility fork current; favorite/read fork initial.
Qualified `(profileID,conversationID)` references and bound cursors route full
fork-aware scrollback separately from active model context. Read-only virtual
`conversations/<Pi-ID>/metadata` and `history` are generated from Pi, never disk transcripts. The native UUID projection uses `conversations/<uuid>/conversation.json` and `turns.jsonl`. Old `chats/` virtual paths and `ox.chat` calls remain compatibility aliases for user-authored code. `StorageMigrator` rewrites stored `ox.chat.start` and `ox.chat.delete` approval keys to `ox.conversation.start` and `ox.conversation.delete` before policy consumers initialize; existing destination policies win collisions, and subsequent launches are no-ops. Predecessor disk paths, document kinds, and UUID binding keys are unchanged.
Physical image results use `oxAttachment`/`oxProfileID`, not image Base64 in history.
Temporary native routing still retains explicit `ox.chat` UUID compatibility.
Portable Profiles activate Pi after the storage gate at their selected folder. No simultaneous cross-device editing or raw active-database export is supported. Native UI testing uses direct simulator interaction; Profile RPC still requires authorized VPN ingress without loopback exceptions.

Profile export captures a complete, closed snapshot, validates its SHA-256 inventory, and returns a directory containing visible files plus `profile.json`, `.ox/state.sqlite`, and `.ox/payloads`. The format-1 ZIP is an internal temporary encoding, not the exported document. Capture refuses pending tasks, submissions, and file changes, closes/checkpoints the runtime, and coordinates the folder read without a file ownership lock. Exports retain the Profile identity and are bounded to 128 MiB and 10,000 entries. Credentials, folder grants, app settings, staging, temporary conversations, and migration journals are excluded; schedules are included in the Profile database. Files chooses the destination; a completed save does not establish completed iCloud upload. Open Existing opens the exported directory in place; there is no separate Import action. Create accepts a Files-selected parent and publishes a verified fresh Profile there. Move first closes the source, verifies a complete copy including empty directories, switches its bookmark, and retains the original until explicit removal confirmation. Removal checks the original inventory again; changed originals remain untouched. Missing remembered folders stay unavailable and can be reconnected only to the same Profile identity; they do not silently select another copy or create an empty replacement. Optional bookmark display names are additive; older records remain readable.

`ProfileMigrator.stageDurableProfile` builds an unpublished portable Profile from the last native representation, preserving source fingerprints, link rejection, and Profile publication journals. Initial native-to-Pi publication still materializes and copies the complete legacy source; deferred decoding is not lazy first-upgrade iCloud downloading. Earlier native milestones still run on a verified working copy. Metadata, transcripts, and optional checkpoints are archived in streaming 128 KiB buffers and referenced by ordinary `ox.native.conversation`, `ox.native.transcript`, and `ox.native.context` entries. No per-conversation progress document, status, or journal is stored.

`ConversationMigrator` decodes one archived native entity when accessed. It retains checkpoint validation, legacy effect/purpose handling, bounded oversized invocation references, unavailable-attachment notices, and transcript recovery for stale checkpoints. Native payload publication precedes one atomic Pi commit containing canonical entries, the normal `ox.native.metadata` source entry, the active-context reset, and owned payload registrations. Canonical entries take precedence over the retained raw source. In-flight conversion is deduplicated in memory and joined before close; failures before publication leave the source retryable. Existing deletion tombstones reject publication after deletion and prevent resurrection.
The shared normalized installer has no legacy decoder or model/tool execution.
Conversation drafts are spooled one at a time to `.migration-conversations/` inside the unpublished stage, then loaded and verified individually by the installer. The spool is removed before the staged manifest is stamped; failed stages retain it for diagnosis. Native runtime commands pass JSON as data to a fixed JavaScript function rather than compiling each payload as script source.
Pi entries retain the full ledger and application payloads; self-head checkpoints
retain compacted active context separately. `ox.conversation.metadata` v1 stores
non-identity application settings, with latest history, current forks and bounded
checkpoints. Optional `turnEnding` (`stopped` or `failed`) mirrors the last agent turn so
listings can show it without loading history; absent on predecessor records until their next save. Source-key mappings are returned to the migrator, not stored in a
runtime registry. Physical artifacts are digest-checked and flushed before Pi
metadata commits. The installer closes SQLite and its artifact owner before the
staged manifest receives `2026-10-15-lazy-conversations`, after preparing the final `.ox/` layout. Earlier Pi milestones remain immutable supported predecessors; current Profiles advance to the appended milestone before activation. Older readers reject this milestone without opening its database; this is an explicit downgrade incompatibility, not a release gate. Legacy milestones run on a fingerprint-verified `.pi-source-work-<uuid>` copy rather than the original Profile. A prepared publication journal retains conversion mappings and original source fingerprints; the untouched source moves to a private retained backup before stage publication. The working copy is removed after publication; failed working copies remain hidden and are never adopted implicitly. Recovery runs before Profile enumeration and completes interrupted publication before consumers open. Failed unjournaled stages are retained for diagnosis and never reused implicitly. Fresh Profiles install and validate an empty dormant Pi database before publishing their manifest.

The predecessor Pi Profile was `profile.json`, `state.sqlite`, and immutable files at `artifacts/<filename>`. `profile.json` alone owns identity, creation date, and migration milestone; database bindings are integrity checks. Production identity is `(Profile ID, Pi conversation ID)`. Native UUIDs are deterministic presentation projections, not a registry. Source UUID conversion mappings remain in `StorageMigrator` journals.

`ox.native.presentation` entries retain immutable current rich UI decorations without contributing model context. A save appends a turn only when it changed; while the turn is running, only after its encoding at least doubles since the stored copy, so an interrupted turn can lose up to half of its newest decorations. Loads return only the newest copy per turn; superseded copies already in the ledger stay stored. `ox.conversation.metadata` stores `nativeProviderID` for credential routing and native-only reasoning options; Pi AgentDoc owns model/thinking choices. Canonical Pi models override decoration text/calls/results. New migration entries retain exact source JSON through `{path,size,sha256}` file references; older inline `sourceJSON` entries remain readable without rewriting. Runtime presentation never decodes the source archive. Legacy invocation arguments and results larger than 16 KiB use `oxPayload: {format:1,source,offset,length}` plus a bounded omission notice instead of embedding their full bytes. Existing archive descriptors remain available to migration readers. These content-addressed immutable `artifacts/payload-<sha256>.json` archives are committed as `ox.artifact` metadata without entering the visible `ox.profile` file index. They share the native artifact owner, are retained with history, and have no automatic reclamation. `ox.output.read` reads only conversation-local captured JavaScript output; model-facing archive retrieval is retired. Existing archives and migration readers are retained without a storage-format change. Publication and streaming digest verification precede migration references; no raw payload SQL blobs are introduced. New Actions do not create diagnostic archives. Whole skill package and selection changes use one Pi document/index commit. File edits/renames choose new immutable filenames and retain prior metadata/bytes.

New native Action traces retain bounded JSON previews rather than complete inner results. `Invocation.preview` records argument, result, and purpose clipping; optional `sources` retains bounded query/domain/link metadata for source chips. `Execution.invocationTrace` counts retained and omitted calls and preview bytes. Each execution retains at most 256 Actions and a 64 KiB combined preview/source budget, with 8 KiB arguments and 4 KiB results per call. Preview traversal also limits depth, nodes, keys, and array items. Purpose/error text is limited to 500 Unicode scalars. `ThinkingTrace.omittedInvocations` projects omissions into the inspector. These optional fields are additive; older records, canonical Pi context, source archives, and artifact effects are unchanged. Recording is synchronous and nonthrowing; approvals, Actions, and JavaScript receive complete original values. Temporary conversations use the same preview policy. Actual artifact effects keep their existing byte-retention policy; diagnostic previews do not publish artifacts.

Pi scheduling is global to a Session. Before any progress, every recovered task/submission conversation must have its qualified native route and saved model/transport configuration installed. Recovery uses existing durable submissions and waits for both settlement and committed native-event delivery; it never resubmits user input. Cold native tools hydrate from actual Pi task/assistant/context proof without model re-stream or native hook replay. Unsafe interrupted tool intents are not rerun. Storage admission failure can poison a Pi Session even after SQLite rolls back: report failure and explicitly close/reacquire; never blindly retry effects through the failed Session.

Provider media uses request-owned verified bytes, and preview/share/HTML sibling readers use pinned bytes or owned immutable snapshots. An ordinary file URL is routing metadata, not snapshot proof. No live SQLite sync, external in-place edits, unsafe artifact garbage collection, or adoption of old debug caches is authorized. Native migration/normal-conversation/process-recovery evidence is simulator-specific; released-predecessor and physical-power-loss acceptance remain separate gates.

## Compatibility gate

`StorageMigrator` coordinates three levels. App: `migrateApp` runs structural
migrations before Ox and its storage consumers are constructed. Profile:
Runtime preparation validates application storage, migrates the selected Profile,
its repositories and its Profile-bound credentials, and prepares the Local
service repository before conversations, service discovery, or search indexing
load persisted state. Selecting or opening another Profile also migrates it
before publishing its `ProfileScope`. Conversation: `ConversationMigrator`
converts one conversation when it is opened.

`ProfileMigrator` owns ordered Profile milestones and publication recovery;
`ApplicationStorageMigrator`, `CredentialMigrator`, and `RepositoryMigrator`
own their scoped transforms. `StorageMigrationSupport` shares stateless helpers.
The coordinator preserves prerequisite ordering. Service-repository repair remains
structurally detected because the old Local layouts predate a shared application
schema marker. Profile milestone identifiers are immutable after any build can
stamp them. Unsuccessful migrations are logged and deferred without user-facing
errors or timed retries; consumers never interpret unmigrated data. A failed
selected Profile falls back to another current Profile without changing the
stored selection. An unknown version or unreachable folder still fails closed
and directs the user to update Ox or locate the folder.

Local repository and scheduled-skill preparation failures isolate those resources
instead of blocking a compatible Profile. Normal resource access and writes remain
gated; Local services/skills are excluded and schedules neither execute nor accept
edits. Ox retries through `StorageMigrator` with backoff capped at five minutes
while foregrounded, pauses in background, and retries on later launches and foreground
activation. Successful recovery reloads the catalog or activates scheduling without
requiring user action. Incompatible data is retained, never reset or replaced with a
stale snapshot to force recovery. Resource readiness is reconstructed, not persisted
in a separate status file.

Repository configuration keeps format version 1. Local is always enabled; new
builds ignore and stop writing the legacy `localEnabled` field, and older builds
default it to true when it is absent.

Repository packages live in each Profile's `repositories/` folder and follow that Profile's move, export, and backup policy. Configuration lives at `.ox/service-repositories.json` (format 1) and is included in Profile exports. `2026-10-22-profile-repositories` guards older readers; startup moves the predecessor app-wide repository folder and configuration into the existing active Profile before repository preparation. Migration normalizes older layouts first, checks destination collisions before moving, verifies file fingerprints, preserves hidden files and empty directories, and resumes partial moves on the next launch. Other Profiles receive independent empty Local repositories; no shared sources are duplicated. Switching or moving Profiles rebinds repository paths and clears source/catalog caches. Private staging is partitioned by Profile UUID, remains device-local, and is excluded from exports. Mounted repository grants and bindings remain device-local. `RepositoryMigrator` moves predecessor Local and UUID remote folders before repository preparation; it verifies source/destination file fingerprints, retains hidden Git state and empty directories through whole-folder moves, and refuses destination collisions. Development snapshots and predecessor migration backups remain private. Missing Local manifests fail without recreating a manifest over existing files. Remote origins, enablement, resolutions, and optional `directoryName` mappings remain in `service-repositories.json` format 1. New installations sanitize the repository manifest name, reserve Local, and add numeric suffixes for occupied or registered folder names. The chosen name is stable across syncs, even when the manifest name changes. `RepositoryMigrator` journals the chosen directory in configuration before moving each predecessor UUID folder; a restart resumes pending moves, and conflicting folders are never replaced. Publication backups remain keyed by private installation UUID and resolve through the saved directory mapping. Older readers ignore that mapping and cannot discover renamed remote folders; ordinary older writes can discard the mapping. This path change is not downgrade-compatible. Remote source is authoritative: sync replaces the entire downloaded snapshot, including local edits and extra files, without merging, prompting, or keeping an edit copy. Downloads are validated before publication; failed downloads leave the installed snapshot unchanged. Previously written optional snapshot inventories are ignored and omitted when configuration is next saved; predecessor readers accept their absence. Startup restores interrupted snapshot backups when the active folder is missing, or preserves them as visible copies when a new snapshot is already present. Disconnect retains repository files; deletion is performed explicitly in Files. Repository settings reload after browsing or foregrounding.

Older builds do not discover the new paths and can recreate stale private repositories. This location change is not downgrade-compatible; downgrade testing and approval are not release gates. Returning to the changed build refuses conflicting private/public folders rather than merging or overwriting them.

Remote MCP connections are Local services at `<Profile>/repositories/Local/mcp/<id>/service.json`.
The id is derived from the endpoint host, with a numeric suffix for collisions,
and is the runtime service domain. Creating or migrating a connection selects Local
for any same-id conflict. Local preparation converts the legacy
`remoteMCPServers` (and its older `remoteMCPEndpoints` form) into these manifests,
renames display-name and `actionApprovalPolicies` references from the legacy
`mcp.<endpoint hash>` domain, then deletes the preference. Conversation attachments
keep their stored legacy domain until the conversation resolves its services, which
rewrites it to the Local id. Older builds show migrated connections as repository
MCP definitions that they cannot update.

## Shared preferences

Language remains an app-wide JSON file under Application Support/Configuration and Allow Connections is device-local per Profile, with internal state in Application Support/state.json. Secret metadata is scoped by Profile UUID; Keychain values and device-bound bookmarks are not in exported copies. ApplicationStorageMigrator converts predecessor JSON catalogs and preferences, including the actual `chatgpt.agentHostID` key. Ignored `chatgpt.installationId`, `api.url`, retired voice/theme keys, and framework preferences are not activated or swept.

Startup adopts the legacy global policy, service preferences, provider catalog, and remote agent configuration into the active Profile's state directory. It verifies new copies before removing their sources; an existing Profile file takes precedence over its global predecessor. The optional app-state flag suppresses the old global policy, service preference, and provider migrations after adoption. A Profile without one of these files uses defaults: no providers or default model, ask-by-default policies, no service names, no remote agents. The service manager, provider registry and remote agent directory reload them after startup preparation and on every Profile switch. Profile packages include these four files. Older builds do not read them from Profile storage; downgrade is not configuration-compatible.

The agent accesses one virtual `app/` mount. settings.json, providers.json, and services.json accept bounded validated edits through their owners, requiring current revisions, normal filesystem policy, and existing semantic Action approval. Provider definitions and default-model changes must be separate writes. policy.json is read-only. status.json and exact-action views under actions/ are generated on demand, not persisted copies. Secret metadata, bookmarks, installation identity, state.json, and connections.json are not mounted; status exposes only Allow Connections. Logs are a separate redacted approval-gated JSONL view, readable/searchable only by explicitly naming app/logs.jsonl, never by directory-wide content searches. App files cannot be attached, deleted, moved, or copied; temporary conversations cannot mutate them. A preexisting physical Profile app path retains its user-file access and disables the virtual app mount for that Profile; no collision bytes are moved or hidden. The ox.app function namespace and its aliases are removed; historical Action identifiers remain policy keys for equivalent filesystem operations.

The predecessor preference behavior below describes migration sources.

The app follows the saved `appearance` selection; ShareExtension follows the system.
Current builds ignore the retired `app.theme` preference, so a downgraded build keeps its saved selection.

Application migration converts the legacy `autoApproveActions` allow-list and
`autoApproveAll` preference into `actionApprovalPolicies`. The versioned JSON value
stores an optional global override plus optional source and Action overrides. No
global override means Automatic: registered built-in Ox Actions default to Allow
except deletion, while unknown Actions default to Ask. Service and device Actions
use their declared defaults. The
version-one Ask default migrates to Automatic; explicit source and Action policies
remain unchanged. Missing state uses Automatic, while malformed and unknown future
formats fail closed to Ask without discarding the stored bytes. Migration removes standing
approvals for retired Action identifiers, including `ox.app.inspect`, every
`ios:browser:*` Action, and the legacy Browser attachment Action. It does not
transfer approval to replacement Actions; `ox.web.browser.*` functions follow
the current built-in Action defaults and explicit user overrides.

## Profiles

A profile is a directory whose `profile.json` contains its stable UUID, creation
date, and schema milestone. Its folder name is the user-visible name. The folder
is the unit Ox creates, renames, duplicates, moves, and deletes.

Exactly one profile is active. `StorageRoot` publishes an immutable `ProfileScope`
for asynchronous operations; work never resolves a path through a mutable global
after it begins. The active UUID is device-local and persists as activeProfileID in Application Support/state.json.

Profile identity is discovered from profile.json; preferred activation is stored in state.json.

Ox automatically discovers valid profiles that are immediate children of its
local and iCloud Documents directories. It does not scan elsewhere in Files.
Bookmarks for explicitly opened folders are persisted in `external-profiles.json`,
including local selections so reopening a copied Profile consistently selects the
chosen folder. Selected bookmarks take precedence over discovered copies of the
same identity. Stale bookmarks are renewed after successful resolution.

Profiles can use three storage locations:

- Local profiles are immediate children of the app's Documents directory. They are
  visible in Files and excluded from iCloud device backup.
- iCloud profiles are immediate children of the app's public iCloud Documents
  directory. They have the same internal layout and may be evicted or changed by
  another device.
- External profiles remain in a user-selected Files folder outside Ox's local and
  iCloud Documents directories. Ox holds the folder's security scope while it
  is registered and reads and writes the profile in place. Closing an external
  profile removes its bookmark without deleting the folder.

Saved profiles deduplicate by profile UUID. If the active profile is unavailable,
Ox selects another saved profile or creates a new local profile named `Default`.
Creating a named profile stages and validates the complete directory before
installing it. Moving a
managed profile between local and iCloud storage uses coordinated iCloud operations;
Ox does not create Git working trees inside a Profile; retained predecessor Git metadata travels with Local unchanged. Opened profiles are renamed and
moved in Files rather than by Ox.

`ProfileRepository` is the sole application writer for Profile content. It serializes
filesystem coordination per immutable scope and rejects stale results after a
Profile switch. While foregrounded, file presentation reconciles external changes
to memory, skills, visible files, and conversation summaries. Hydrated conversations
remain authoritative in memory and are not blindly replaced.

Multi-writer conflict preservation for a conversation simultaneously edited on more than
one device remains undefined. Current ordering guarantees apply to one running
app's writes.

## Conversations

Each persisted conversation owns one directory:

- `chat.json` contains `ConversationMeta` in the predecessor disk format: schema version, identity, dates, title,
  favorite state, one provider/model/thinking `ModelSelection`, MonoRepository hash, attached
  services, sidebar preview, and whether the latest completed response is
  unread. Conversations created by a scheduled skill execution also retain that
  schedule's identifier so clients can group them separately from recent conversations.
- `turns.jsonl` contains one semantic `Turn` per line. Stable IDs and tagged
  outcomes represent user turns, agent generations, reasoning, text, executions,
  prompts, tool calls, and effects. UI blocks and provider wire messages are
  derived projections, not additional persisted stores. A skill-submitted user
  turn retains the expanded provider intent plus a skill snapshot and trailing
  user argument for compact transcript projection.
- `context.json` normally exists only after compaction and contains the provider-neutral
  agent context checkpoint, provider metadata required for continuation,
  transcript boundary and digests, and compaction accounting. Before compaction,
  the complete current context is projected from `turns.jsonl`. Hydration accepts
  a compacted checkpoint only when its schema and digests match the transcript;
  otherwise transcript projection recovers context. Migration removes a redundant
  legacy checkpoint only after its complete transcript decodes; if any historical
  turn is unreadable, the checkpoint is retained and ignored rather than risking
  destructive cleanup.

Completed generations and agent turns are persistence checkpoints. Streaming
presentation does not write every token. A save writes the transcript, writes or
removes the optional compacted context, then atomically publishes metadata, so
the sidebar never advances beyond the durable payload.

`ConversationManager` retains the selected conversation and up to four inactive conversations in memory.
Each conversation has one save pump: one immutable request may be in flight, and newer
complete state replaces one pending-latest slot. Exact save IDs prevent an old
completion from acknowledging newer state.

Hydrating interrupted work converts running turns, executions, and invocations,
plus pending prompts, to terminal cancelled or failed states and persists the
repair. Backgrounding flushes all conversations while active workers continue under
their execution leases. Submissions not yet posted to the transcript are not
durable.

A temporary conversation has no directory, summary, persistence callback, or
notification preview. It is discarded when left or when the process ends and
cannot mutate Profile-owned content.

The Browser-to-built-in-function migration removes the retired `ios:browser`
domain from persisted conversation attachments. Existing Browser inspector transcript
rows remain readable and resolve to the intrinsic Browser runtime.

Conversation sharing creates a transient `.chat` ZIP package whose `chat.json` stores
the package and transcript schema versions, source metadata, content counts,
service-domain disclosure, and SHA-256 inventory. `turns.jsonl` retains the
semantic transcript; `context.json` is included only for compacted conversations so
continuation state is not lost. Legacy packages with redundant uncompacted
context remain readable and normalize to transcript-only storage on import. The
package also contains transcript- or
checkpoint-referenced artifacts and supported sibling media dependencies.
Import validates ZIP paths, compression, CRCs, declared hashes, transcript
state, checkpoint digests, compaction completeness, and artifact references
before presentation. Confirmation stages a new conversation identity and collision-safe
artifact filenames, rewrites both transcript and checkpoint references, rebuilds
checkpoint digests, and installs the files as one repository transaction. It
does not restore provider selection, service attachments, pending work, or any
state outside the package.

Legacy conversation and artifact layouts migrate through retry-safe Profile schema
milestones. A milestone is stamped only after every required operation succeeds;
an interrupted migration preserves a recoverable source or equivalent
destination and resumes on the next activation.

## Predecessor artifacts

This section records the native representation preceding Pi and the filesystem. It is not the current runtime storage model.

`artifacts/` is a flat directory of ordinary files plus a hidden `.saved.json`
index containing the basenames the user saved. The case-insensitive basename is
the stable identity; type, MIME type, size, and dates are derived from the file.
Imports sanitize names and resolve collisions with numbered suffixes. Text is
limited to 200 KB, other files to 32 MB, and imported images are bounded before
storage. File rename and deletion keep the saved index aligned with the
user-visible file operation.

Conversations persist live filename references. Editing changes what an old conversation opens.
Deleting or externally renaming a file leaves a missing reference. Profile-owned
renames rewrite persisted conversation references and canonicalize later saves from
already-hydrated conversations.

Remote MCP image and embedded-resource tool content is imported into the active
Profile before it is presented in conversation. The MCP server retains its source copy;
Ox stores a collision-safe artifact file and the conversation stores the same live
filename reference used by locally created artifacts. Local, iCloud, and
external Profile locations therefore keep their existing artifact persistence
and synchronization behavior.

Browser full-page PDF exports remain transient unless the action supplies an
artifact filename. Named exports use the same validation, collision-safe import
path, Profile ownership, live conversation reference, and synchronization behavior as
other PDF artifact imports.

The model accesses files only through `execute` → `ox.fs.*`. Agent-owned mount routing, pagination, exact-edit preflight/diffs, serialized mutations, and bounded traversal/search live in `packages/agent/src/core/filesystem.ts`. iOS supplies operation-scoped backing-store capabilities and retains `StorageMigrator` aliases, native approval, source permissions, Files grants, media conversion, and immutable physical publication. Read/write/edit inputs follow pinned Pi, with optional `purpose`; reads return at most 2,000 lines or 50 KiB with continuation offsets. No persisted path, encoding, milestone, or retention policy changes for this routing consolidation.

The agent sees a virtual filesystem containing `MEMORY.md`,
`artifacts/<filename>`, persisted conversation history, and source-aware skill and service
mounts:

```text
skills/<name>/
├── SKILL.md                                    resolved package instructions
├── references/<path>                           optional nested UTF-8 references
└── scripts/<path>.js                           optional Ox VM helpers

services/
└── <kind>/<id>/
    ├── service.json                            read-only except Local
    └── ...                                      visible and editable only for Local

conversations/
└── <conversation-uuid>/
    ├── conversation.json                                read-only, current or stored metadata
    └── turns.jsonl                              read-only, current or stored transcript
```

Bundled System packages are owned by `packages/agent/skills/` and exported through
the same skills catalog and `skills/<name>/SKILL.md` namespace as other packages.
They are available before attachment and in temporary conversations, remain read-only,
and copy into a distinct-name Profile package for customization. Relative resource
links preserve customization; custom copies do not authorize System-gated effects.
The trusted runtime supplies scoped packages and activation requirements to hosts.
No guidance bundle, generated inventory, or separate workflow mount remains.
`ProfileMigrator.legacyWorkflowLocation` redirects old `guidance/<name>/guide.md`
and reference/helper paths to canonical skills without exposing another root.
Only the five known names are accepted; aliases have the same read-only permission
and activation behavior. Persisted formats and captured historical snapshots remain
unchanged; non-System snapshots cannot override a reserved System path or policy.

The mount resolves permissions from the selected source, never frontmatter.
System, enabled repository, and active Profile packages share one catalog before
service attachment. Duplicate non-System names require a Profile source selection;
System packages always own their reserved names. Untrusted packages cannot shadow
System names or grant mutation permissions. Local packages are writable;
installed and bundled packages are read-only. Repository package files are exposed independently under
`repositories/<repository-id>/`, including manifests, service source, and skill files.
Only Local is writable through this view; Bundled, Development, Remote, and
connected repositories are read-only. Connected files retain separately granted
write access through mounts/. Reading a repository never selects its services. Repository host paths, markers,
`chats/<chat-uuid>/context.json`, and unrelated secret contents are not
addressable. The conversation mount returns a current snapshot for loaded persisted conversations and the saved
files for unloaded conversations. `ProfileRepository` encodes both with the same metadata
and transcript format; reads do not write snapshots or change storage checkpoints.
Temporary conversations remain excluded. `ox.conversation.start` creates a normal persisted conversation
without selecting it, and its ID is immediately readable through this mount.
Built-in JavaScript guidance is readable as source, but is not installed,
importable, or resolvable from a service action runtime. `StorageMigrator` owns
read-only compatibility snapshots for old `skills/<system-name>/` paths, using
the current guidance and its resources. Existing run snapshots take precedence;
frozen invocations, schedules, historical migrations, user copies, and transcript
bytes are unchanged. No persisted format or milestone changes for this move.
Retired workflows are excluded from catalog/root skill listings. Named Pi system
sections replace the old `ox` section through Pi's normal transcript patching;
memory remains frozen per conversation. Each run stores its turn state in the
conversation metadata `turnState` field, and named sections render it as Pi system
patches. Models with `systemUpdates` receive patches in place; others receive the
collapsed prompt. Legacy `<turn-state>` user blocks stay in transcripts but are
omitted from model context.
Unscoped root grep excludes conversation files, while an explicit `conversations` path searches
JSONL records with a separate bounded byte budget and match-centered excerpts.
Reads and searches are bounded; writes are atomic; writes and edits to the same
file are serialized; edits require exact non-overlapping matches.

User-selected Files folders appear separately as `mounts/<grant-id>/...` (legacy `files/` paths remain aliases) after
the grant belongs to the conversation's Profile; no Files service is required. Security-scoped bookmarks live in
`Application Support/device-folder-grants.json`, outside every Profile and outside
backup. Each operation rejects traversal and symbolic links. `ox.vision.analyze` reads
bounded image snapshots from these folders for on-device OCR and classification.
`ox.fs.attach` explicitly attaches file byte snapshots through the existing
immutable native media publication path; binary format support depends on the selected
provider, and original external paths are never durable
attachment references. Saved conversations retain published bytes in their Profile;
temporary conversations use their purgeable Session. No new storage format is introduced.
Writes, edits, and deletes require a valid folder grant owned by the requesting Profile. Built-in
writes and edits default to Allow, while delete defaults to Ask. File import
and rename default to Allow; artifact and filesystem deletion default to Ask.

HTML artifacts remain ordinary UTF-8 files. Presentation creates a fresh
non-persistent WebKit store and reads the current artifact plus bounded sibling
media through `ox-artifact:` URLs. Maps use `<ox-map>` and `<ox-marker>`. The
renderer itself does not add durable website state. Canvas service calls use the
Ox's existing service accounts. Canvas owns no conversation, attachment list, or permission
store. Service-produced files live in a presentation-owned temporary directory,
are bounded by Ox, and are deleted on close.

Shoveler cards persist an optional artifact filename in the conversation transcript.
Opening a card resolves that reference in the active Profile and uses the same
native artifact preview as other conversation artifact references. Conversation package export
includes artifacts referenced only by Shoveler cards.

Video and image widgets persist a public HTTPS source or an artifact filename in
the conversation transcript. File-backed widgets participate in rename, package export,
and collision rewriting like other artifact references. Image widgets add an
`image` execution effect and content item using the same tagged source encoding as
video; existing records are unchanged and require no transform. Older builds cannot
read new image effects. Remote image bytes are credential-free, bounded, held only
for presentation, and never published as artifacts or model attachments.

The Share extension converts user-selected shared text into a Markdown file in
the app-group staging directory, then atomically moves its directory to Pending.
The app reads only complete Pending directories on activation, imports each file
through the normal collision-safe artifact path, and removes a directory only
after its artifact succeeds. Failed copies remain pending for a later retry.

## Memory and skills

`MEMORY.md` is plain UTF-8 text, seeded when absent, cached for presentation,
and written atomically. Each conversation snapshots loaded memory so later edits
apply to new conversations without invalidating its prompt cache. An unreadable
or cloud-evicted file is not overwritten. Default voice is part of the shared core
prompt; there is no separately loaded personality document or Voice editor.

`2026-10-21-response-preferences` is an appended Profile milestone, applied before
opening the runtime. `ProfileMigrator` preserves original `SOUL.md` bytes privately
at `.ox/legacy-soul.md`, appends customized text to `MEMORY.md` under Response
preferences, and removes the old public document. Empty content and the previous
default voice are archived without adding memory. Existing memory bytes remain a
prefix; retries recognize the exact migrated section and do not append it again.
Conflicting backups, invalid text, concurrent changes, or combined text exceeding
512 KiB fail preparation with originals preserved. Memory alone accepts 512 KiB
to fit both formerly valid 200 KiB documents and migration framing; other text
limits remain unchanged. Legacy Profile installation
retains the old document identifier until public-file conversion and this migration
finish. No Pi document schema changes. Older builds reject the new milestone
before database access; this is a downgrade incompatibility, not a release gate. Legacy RPC `soul` read fields are empty; writes are rejected with
guidance to update memory. Current CLI and template inputs expose only memory.

Each skill package contains `SKILL.md` and optional nested UTF-8 files under
`references/` and JavaScript helpers under `scripts/`. Names use lowercase kebab-case;
frontmatter includes the matching name, description, and optional comma-separated
service dependencies. Packages are limited to 64 files and 512 KiB. Symlinks and
traversal are rejected. Profile packages live at `skills/<name>/`; repository
packages live at the repository root `skills/<name>/` and are declared in version 3
`repository.json`. Services no longer declare or contain skills.

`skill-selections.json` in each Profile is version 1, with `sources` mapping skill
names to stable owner IDs (`user` or `repository:<id>`). Absent selection resolves a
unique name automatically. A missing selected source remains unresolved. Source
labels and writable state are derived from the current catalog. Selection metadata
syncs and exports with the Profile. Packages read during a run are frozen together
with all references and helpers for that run.

Customizing makes an independent complete Profile copy. Sharing into Local copies
the complete package for direct editing. `.skill` exports contain every supported
resource and strip source ownership; imports create a Profile package after user
confirmation. The archive itself is transient.

The `2026-09-24-repository-skills` Profile milestone normalizes old virtual paths
and API names in authored instructions and renames reserved user names to
`user-<name>`, failing on unequal collisions. Transcript bytes remain unchanged.
Repository version 2 conversion preserves original manifests and packages in a
sibling `.<directory>-repository-v2-backup` journal. The journal is retained for
recovery. Conversion operates on the current source files without reading or
updating retained Git metadata. Invalid legacy drafts defer migration with
originals retained. Future versions fail closed.
The existing `service-repositories` disk paths, configuration filename, and PAT
Keychain account remain stable despite the product/API rename to Repository.

The `2026-09-25-import-memory` Profile milestone reserves `import-memory` for a
bundled system skill. An existing Profile skill with that name moves to
`user-import-memory`, preserving its package resources and moving an explicit
user source selection to the new name. An unequal destination collision stops
the migration without replacing either package.

The `2026-09-27-outcome-skills` Profile milestone reserves `evolve` and
`visualize`, replacing the bundled `manage-services` and `manage-artifacts`
packages. Existing Profile skills with either new name move to `user-<name>`
with resources and explicit user source selections preserved. Unequal destination
collisions stop migration without replacing either package. Existing repository
packages using a newly reserved name fail catalog validation with their files
untouched; their author must rename them. Saved invocations and schedules keep
their frozen packages, and transcript bytes remain unchanged.

The `2026-09-28-provider-skill` Profile milestone reserves `manage-providers` for
on-device provider/model catalog management. An existing Profile package moves
to `user-manage-providers`, preserving its resources and explicit user source
selection. Unequal destination collisions stop migration with both packages
intact. Repository packages using the reserved name must be renamed by their
author; frozen invocations, schedules, and transcripts remain unchanged. Provider
catalog storage and credential ownership are unchanged.

The `2026-11-24-farm-skill` Profile milestone reserves `farm` for the bundled
Ox Farm System skill. An existing Profile package moves to `user-farm`, preserving
its resources and explicit user source selection. Unequal destination collisions
stop migration with both packages intact. Repository packages using the reserved
name must be renamed by their author; frozen invocations, schedules, and
transcripts remain unchanged.

The `2026-11-29-authenticate-skill` Profile milestone renames the bundled
`authentication` System skill to `authenticate`. An existing Profile package
named `authenticate` moves to `user-authenticate`, preserving its resources and
explicit user source selection. Unequal destination collisions stop migration
with both packages intact. `authentication` is no longer reserved. Repository
packages using the reserved name must be renamed by their author; frozen
invocations, schedules, and transcripts that cite `skills/authentication/`
remain unchanged.

Schedules are a version 1 Pi Durable session-scoped document, `ox.schedules`, in
each Profile's `.ox/state.sqlite`. Its ID-keyed records hold prompt definitions,
recurrence, optional condition/deadline and conversation references, execution
state, and bounded run outcomes. A revision protects writes from stale snapshots;
native mutation intent is serialized before committing. Ox owns execution
and observes a cache scoped to the active Profile; switching Profiles unloads it.

Profile milestone `2026-10-20-schedules` gates older readers before database access.
ProfileMigrator lazily imports the owning Profile's records from the legacy
`Application Support/scheduled-skills.json` (versions 1–3), preserving schedule IDs
and frozen legacy invocations. Import accepts both `lastChatID` and
`lastConversationID` from legacy records; the durable document retains `lastChatID`
as its persisted key. The source stays intact for inactive Profiles.
The document's `legacyImported` marker is committed with the records so deletion
or interruption cannot resurrect a legacy schedule. Later writes use only Pi.
Unknown/malformed legacy data isolates scheduling and retains the source for retry.

Profile exports include schedules in the database. Import remaps Profile ownership,
pauses active/running schedules, and clears old conversation links. Opening on a
different device also pauses active schedules; explicit resumption is required.
Moving a Profile on the same device retains its schedules. Conversation forks do not
copy the session-scoped document. Profile removal removes its schedule ownership.

Only schedules in the active Profile execute; inactive-Profile schedules stay due.
A persisted running token claims each occurrence before execution. The run uses
an existing idle conversation when explicitly selected, or creates an unselected
persisted conversation. Its conversation UUID is saved before submission. The
active run alone can mark its own condition complete. Pause, deletion, expiry, and
App shutdown cancel active checks. Failed or interrupted runs pause for review;
restart never silently replays an uncertain effect. Missed intervals coalesce into
one check; the next interval starts after completion. One-time schedules complete
after success. Deadlines are enforced before claiming and during execution. iOS
uses a foreground timer plus best-effort BGProcessing requests; suspended apps
cannot guarantee exact polling intervals. macOS uses its own timer and wake hook.

Opening a Profile uses the Files folder picker. Ox validates the selected
directory's `profile.json`, saves a security-scoped bookmark, and activates the
directory in place. The profile retains its UUID and is not copied, packaged, or
merged. Closing it removes the saved bookmark and leaves every file untouched.

## Service repositories

`OxServices.bundle` is the built-in service repository in the signed app bundle.
Service manifests and actions are read directly from the app without a Git
repository or Application Support copy. Web favicon bytes are not packaged:
each generated manifest stores an `https://openox.ai/assets/services/<domain>/favicon.png`
URL backed by a private S3 bucket through CloudFront. The app downloads bounded
PNG or JPEG data without cookies or credential storage and keeps successful
images in memory for the process lifetime. Every service source has a top-level
`repository.json` with a string array of canonical `<kind>:<identity>` service IDs.
The kind and relative path are derived from the ID; for example,
`web:example.com` resolves to `web/example.com`.

`<Profile>/.ox/service-repositories.json` stores which read-only
repositories are enabled and the user's whole-service choice for each conflict.
HTTPS Git repositories are cloned into temporary staging directories. A private
repository's access token lives only in the Profile's Secrets: a `token` entry
`ox.repository.<installation UUID>` with use policy `publicationOnly`, bound as
consumer kind `repositoryPublication`, consumer `source:<installation UUID>`,
destination `https://<host>`, and fingerprint equal to the origin. Repository
records are unchanged, so older builds keep the entry but sync without it and
fail authentication. Disconnecting deletes the token.
After validation, their `.git` metadata is removed and the resulting `HEAD`
snapshot replaces `<Profile>/repositories/<repository name>/`. The folder name is chosen at installation, collision-safe, and stored alongside the installation UUID. An installation may also store an optional `commit`, a full 40-character hash: the snapshot is then taken at that commit instead of `HEAD`, and sync re-downloads the same commit. Records without `commit` follow `HEAD` as before, so the field needs no migration and format version 1 is unchanged; older builds ignore it and sync such a repository to `HEAD`. Connecting an origin that is already installed replaces its snapshot and `commit` in place, keeping its UUID, folder, and conflict choices. These snapshots are visible in Files and follow the Profile's backup policy. Sync replaces local edits; disconnecting removes the connection and saved conflict choices without deleting files or website data.

The editable Local repository always exists at `<Profile>/repositories/Local/`.
It is always enabled and cannot be removed. Local edits persist
directly without Git initialization, commits, checkout, or a separate Save step.
Existing `.git` metadata is retained untouched for external recovery, but is not
read or updated by Ox; the current source files are authoritative, including when
an older build left a detached checkout. There is no built-in version history or
automatic rollback. The virtual filesystem exposes Local at `repositories/local/`, independently
of selected service sources. New services are registered in repository.json;
filesystem copies and edits neither select sources nor reload attachments. Local file writes are atomic and
enforce write permissions, path containment, symbolic-link rejection, and the
general file size limit without validating service contents. Local drafts
may contain incomplete, missing, or inconsistent service files across app restarts.
Their paths and encoding are unchanged. Local discovery validates repository
metadata separately from draft contents and retains source access for repairing
invalid drafts; incomplete services do not make the entire Local repository
unavailable. Read-only repositories still require valid service file structure.
Portable repository, manifest, installer, and skill-package contracts are owned
by `packages/protocol`, including filesystem skill readers.
The iOS supported-version list is generated from the shared repository contract. Native codecs, persisted paths, and representations
are unchanged by this ownership extraction; legacy handling stays behind
`StorageMigrator`.

Repositories declare `version` 3 in `repository.json`; version 2 is normalized
by the repository-skill migration before loading. Version 1 is retired for external
repositories. `service.json` carries no version. `actions.js`
calls `window.ox.install(installer)`, and the installer receives only `action` for
web and `action` plus `request` for API. On preparation, `StorageMigrator`
rewrites a Local `repository.json` at version 1 to version 2 without changing
retained Git metadata. The app does not rewrite Action implementation source: sources that pass a
version to `install` or use the retired `retryFetch`, `log`, `lib`, or fetch
capture fail validation with an actionable error and must be repaired by hand.
Builds older than iOS 1.0.7 reject version 2 Local repositories and
single-argument installers instead of interpreting them.
`ox.service.validate` checks a complete Local draft, including file structure,
manifest, action registration, and service size limits. Root skill packages are
validated separately with the shared package loader. The same
validator runs before loading Local source for a caller. Failed
validation leaves the draft untouched. Service inspection and invocation resolve the
current valid source on demand; invalid current source fails rather than silently
executing a previous revision. No validation result is persisted. Agent-driven use
surfaces runtime conversation chips without saving services or granting permissions;
existing attachedServiceDomains metadata retains explicit user selections.

Development and installed sources are read-only `HEAD` snapshots without Git metadata.
Local source and installed snapshots travel with their owning Profile; development snapshots remain device-local.
Exporting Local creates a transient Files-shareable folder copy containing all
current source, repository-root skills, incomplete drafts, and any retained legacy
`.git` directory. Retained Git history does not track edits made by this build. The
copy excludes repository enablement, conflict choices, credentials, and installed
repository snapshots. Export does not validate or modify the source repository.

Simulator builds may also load the launch-configured Ox Server `HEAD` snapshot at
`Application Support/service-repositories/development/` as a separate development
repository.

## Website state

The iOS service page pool uses one persistent `WKWebsiteDataStore` per Profile.
The Profile active when this build first opens a store adopts the predecessor
app-wide store (its identifier is recorded as `websiteDataProfileID` in
`state.json`); other Profiles use identifiers derived from the website-data
namespace and the Profile UUID. Changing Profiles discards service pages before
the next store is opened. Deleting a local or iCloud Profile removes its store;
closing an external Profile keeps it.
WebKit's same-origin policy separates origin storage, while cookies follow
normal browser domain rules. Signing out enumerates WebKit records and cookies,
then removes only entries mapped to that website's Public Suffix List-aware
registrable domain. The list is shipped in `PublicSuffixList.bundle` and looked
up by [WebsitePublicSuffixList](../../../../apps/shared/Runtime/Services/Web/WebsitePublicSuffixList.swift)
using [the bundled rules](../../../../apps/shared/Resources/PublicSuffixList.bundle/public_suffix_list.dat).
Interactive login and throwaway browsing use separate
pages with the same persistent store but separate DOM, history, and
`sessionStorage`.

Website conversations use owned pages separate from the ordinary Action pool.
`WebConversation` routes the shared `conversation` Action for conversation-tool,
Canvas, and direct Client owners. Websites cannot run the Ox agent's model loop.
Owners share the persistent website
account store, but not pages, DOM, history, session storage, or conversation IDs.
The native conversation/submission registry is process-local and is never
checkpointed. Opaque handles appearing in archived tool results cannot restore
work after page/process loss. Source replacement, scope cleanup, interruption,
and memory pressure release pages; idle nonbusy sessions expire when pruned
(after ten minutes; active submissions have an absolute one-hour lifetime,
without claiming remote cancellation). Retention is bounded to 12 open/opening pages and, for the
shared contract, 32 submissions per page. Existing installed/Local manifests,
JavaScript, saved selections, and approvals are not rewritten by this additive
contract. No new persisted format or migration is introduced.

Simulator bootstrap can make an explicit one-way copy of cookies and local
storage between two running numbered simulators. It serializes the source's
global website data store with WebKit, holds the opaque credential-bearing blob
only in host process memory, replaces those target data types, then discards
the blob. Bootstrap profiles persist only whether website data should be copied. Device templates can additionally reference an explicit private website-session snapshot captured by `sim:website-export`; those credential-bearing files stay outside Git with mode 0600. Restore uses the same cookie/local-storage owner and requires independent authentication verification. The simulator-to-simulator transfer does not
merge state, continuously synchronize devices, enter logs or arguments, or
become part of Ox and test artifacts.

WebKit 26.0 and 26.2 reject IndexedDB as unsupported by this serialization API;
bootstrap therefore leaves target IndexedDB data unchanged.

## Provider configuration and credentials

New-conversation provider/model defaults and provider additions/overrides live together
in `Library/Application Support/Configuration/providers.json`, written atomically by `ProviderCatalog`.
Region is internal cached state in state.json; language is in Configuration/settings.json. Each conversation persists its own
provider/model selection. Conversation saves write the existing `nativeReasoningEffort`
metadata field for non-Pi effort values; null defers to Pi thinking. They explicitly
clear Pi thinking when the selected model has no compatible effort; a switch must not retain
its predecessor's reasoning choice. `providers.json` contains a format-2 JSON envelope
with saved provider definitions, their declared models, and an optional `defaultModel`
using the existing `ModelSelection` encoding. Missing `defaultModel` means automatic selection. Bundled definitions
remain the base; a saved definition replaces the entire bundled definition with
the same ID or adds a new provider. Deleting an override restores its bundled
default; deleting an added definition removes it entirely. A saved definition
with no models disables that provider for model selection. An empty saved catalog
uses bundled defaults. `ox.provider.default` returns a fresh copy of
bundled definitions without changing storage. Provider JSON excludes credentials.
Providers use API transports; website services never enter the provider catalog.
Existing website defaults and conversation selections remain stored as unavailable choices
until the user explicitly selects a replacement. They cannot silently fall back to
another provider. History, credentials, website state, service sources, and approvals
are retained; no new persisted format or Profile milestone is introduced. Catalog format compatibility, conversion from the earlier format-1 overlay
(deleted built-ins become saved replacements with no models), removal of legacy
saved website provider definitions,
legacy `llm.customProviders`, and regional selection transforms belong solely
to `StorageMigrator`. Unknown catalog formats fail closed without overwriting
their bytes.

`ApplicationStorageMigrator` converts legacy provider preferences before constructing
consumers, atomically publishes and verifies `providers.json`, then removes
`llm.providerCatalog`, `llm.defaultModel`, and retired custom-provider preferences.
Interrupted publication resumes only when legacy and file configurations agree;
conflicting older-reader writes block preparation with both representations intact.
Once the file exists, startup does not rerun preference-based provider transforms.
Malformed or future files are retained and block startup and configuration writes.
`llm.discoveredModels` moves to `Caches/DiscoveredModels.json`; invalid legacy
cache bytes may be discarded because discovery can rebuild them. An existing cache
wins, and cache-copy failures retain the preference for retry without blocking startup.
Caches follow system eviction and are not authoritative configuration; runtime cache-write
failures are logged without discarding freshly discovered models.
The configuration remains eligible for normal app backup, outside Profiles and exports.
Older builds ignore the file and can recreate empty or divergent provider preferences.
Downgrade is not configuration-compatible; downgrade testing and approval are not
release gates. Returning to the changed build
rejects divergent legacy preferences instead of silently discarding either side.

Credential accounts belong to the active Profile: `Credentials` prefixes every
account with `<Profile UUID>/` once a Profile is active, except the device-wide
`remote-agent-push-key`. Application-wide migrations run before a Profile is
active and see unprefixed accounts. The first Profile step,
`profile.credentialScope`, moves every unprefixed account into the active Profile
(copy, verify, delete) and merges `Configuration/secrets.json` into
`Configuration/profiles/<Profile UUID>/secrets.json`, keeping the Profile's entry
when keys collide. Later launches find nothing to move. Other Profiles start
without credentials. Deleting a local or iCloud Profile removes its accounts,
including synchronized ones on every device, and its configuration folder. Older builds read only unprefixed accounts and the
app-wide index, so after a downgrade credentials appear missing until they are
entered again.

Allow Connections belongs to each Profile: `Configuration/profiles/<Profile UUID>/connections.json`
is format 1 with `format` and `allowConnections`, defaulting off when absent. Ox
serves remote clients only while the active Profile allows it, and a connection reaches
only that Profile. `profile.connectionScope` adopts the predecessor app-wide
`Configuration/host.json`, or the older `host.allowConnections` preference when no file
exists, into the active Profile in one step (write, verify, then delete both sources);
its value replaces the Profile's. The remote Host list and selection the predecessor
stored in `host.json` are dropped; nothing read them. Older builds recreate the app-wide file off, so a
downgrade turns connections off until re-enabled; the next upgrade carries the
older build's value into the active Profile.

Reusable credentials use generic-password Keychain accounts `secret:<key>` under
the bundle-derived `<application bundle identifier>.llm` service. Each item is a
validated flat UTF-8 JSON object of string fields (16 KiB maximum). New items use After First Unlock
This Device Only accessibility. The version-1 `SecretIndex` has entries (key,
display name, origin, use policy) and bindings (consumer kind and ID, key,
destination, configuration fingerprint, required fields); values are absent from it.
A missing Keychain item keeps its metadata but cannot authenticate. Unknown index
versions fail closed. macOS keeps the index in
`Configuration/profiles/<Profile UUID>/secrets.json`.

iOS keeps the index in Keychain, one item per record: `secret-entry:<key>` holds one
entry and `secret-binding:<consumer kind>:<consumer ID>` one binding, each as the
sorted-key JSON of that record, so devices merge records instead of replacing a list.
`profile.secretItems` runs at startup, on Profile activation and before a Profile's
first synchronization: it adds every record of the Profile's `secrets.json` as a
This Device Only item, keeps an item that already exists, then deletes the file.
Later runs find no file. A binding whose entry has not arrived is ignored until it does.

`secret:`, `secret-entry:`, `secret-binding:` and managed OAuth items
(`oauth:model-provider:`, `oauth:mcp-service:`, `oauth:api-service:`) of a Profile
synchronize through iCloud Keychain once the user saves an exported copy of it: each
device-only item is added as a synchronizable After First Unlock item, verified, and
the device-only item removed. From then on new items of that Profile are created
synchronizable; other Profiles stay device-only. The push key and website state never
synchronize. An entry whose value has not arrived shows as syncing.

Synchronized items are read from Keychain on every use rather than from the process
cache, and a model-provider sign-in is reloaded before each refresh, so a device uses
a token another device already renewed. A rejected refresh of a synchronized sign-in
is remembered in memory only: this device asks to sign in again without saving the
signed-out state, and resumes when a different item arrives. A device-only sign-in
still saves the signed-out state. Two devices refreshing the same sign-in at the same
moment can still invalidate one of them. Signing out removes the synchronized item on
every device. There is no way to stop synchronizing a Profile short of deleting it. Older
builds and macOS do not read the Keychain index, so they list no secrets for a
Profile opened by this build; downgrade is not secret-compatible.
`StorageMigrator` converts predecessor `vault.index` metadata and `vault:<key>`
Keychain accounts into `secret.index` and `secret:<key>` before credentials are
read. It renames each binding's `vaultKey` field to `secretKey`, verifies copied
values, and removes old records only after the new records are durable. The
compatibility gate copies and verifies old `api:<credential ID>` provider
keys before deleting their source items. Standard provider credential IDs include
the provider ID and a hash of endpoint and auth; registered custom adapters
retain their credential identity and check the current configuration at use.
Older provider-ID accounts can coexist with their destination-scoped copies;
the compatibility gate removes each old account only when its value exactly
matches a bound Secret entry, retaining any unmatched account for recovery.
Provider deauthentication removes its binding and deletes an unshared entry
generated for that provider. Named entries remain until removed in Secrets.

Flow-managed OAuth bundles remain separate Keychain items with After First Unlock
accessibility. Their account families are `oauth:model-provider:<credential ID>`,
`oauth:mcp-service:<endpoint hash>`, and `oauth:api-service:<identity hash>`.
`StorageMigrator` copies, verifies, and removes predecessor `oauth:<credential ID>`,
`oauth:mcp:<endpoint hash>`, and OAuth `service:api:<identity hash>` items. OAuth
envelopes are never exposed as Secret entries.

Repository proposals store a validated classic GitHub personal access token in
`secret:ox.repository.github` as `{"token":"…"}` with a publication-only binding
to OpenOx's GitHub API destination. `StorageMigrator` moves the predecessor
`pat:service-repository:github` item after verifying the new entry. The account
login is fetched from GitHub, not persisted. Invalid or revoked saved tokens and tokens missing
public-repository scope are removed before prompting for replacement. Transient
network failures preserve the token. Tokens never enter conversation transcripts or
model inputs. Users can revoke the token in GitHub Settings.

The application compatibility gate deletes the former
`oauth:service-repository:github` item before consumers start. OAuth tokens are
never copied to the PAT account, and provider credentials remain separate.
Deletion is retryable; the PAT flow never reads the legacy item, even if cleanup
is deferred by Keychain availability. Local deletion does not revoke GitHub grants.

Built-in provider keys in `apps/shared/Runtime/ModelProviders/Secrets.swift` are compile-time binary
contents rather than device storage.

## Logs

`<Profile>/.ox/logs.jsonl` is the Profile-owned structured diagnostic log. Each
line contains timestamp, level, category, source location, and message. Writes
flush periodically, on a pending threshold, and during lifecycle transitions.
When the file exceeds 10 MiB, compaction retains roughly the newest 5 MiB of
complete lines. There is no age-based expiry. Activation flushes and closes the
previous Profile's log before switching destinations. Before the first Profile
activates, at most 64 startup entries are buffered for that Profile; OS logging
remains available if activation fails. Rename, move, and deletion suspend the
active writer before changing its folder.

The CLI and other Clients read the active Profile through `logs.list` (up to
2,000 records per page). The approval-gated virtual `app/logs.jsonl` view reads
the conversation's Profile, redacts retained entries including previous runs,
clips individual messages at 2,048 characters with an explicit truncated field,
and preserves chronological order. Directory searches exclude this protected
view. Each operation observes a fresh snapshot; offsets are not durable cursors
across compaction. Snapshot reads flush pending writes on the serial utility
queue; redacted serialization runs off MainActor. RPC cursors bind the Profile
path, file identity, and filters; switching Profiles, compaction, or replacement
expires mismatched cursors. No pagination state is persisted.

Logs travel with Profile folders and explicit Profile exports, remain excluded
from automatic device backup, and follow Profile deletion. Log writes do not
trigger Profile content reloads. The JSONL record format is unchanged; missing
logs start empty without a Profile schema milestone. The predecessor app-wide
`Library/Application Support/logs.jsonl` is retained untouched for recovery,
never imported into a Profile or exposed by Profile log readers because its
entries can mix multiple Profiles. Older builds continue using that predecessor
file and cannot import backups containing `state/logs.jsonl`. Logs may contain
user data needed for diagnosis but never credentials or reusable secrets.

## Retention summary

| State | Location | Backup or sync | Removal |
|---|---|---|---|
| Local Profile content | Documents/Profiles/<name> | No device backup | Delete or move the Profile |
| Profile state | <selected folder>/.ox (identity manifest at root) | Travels with the folder; no cross-device editing coordination | Delete the Profile; closing an external Profile preserves it |
| Profile migration recovery | Application Support/StorageMigration | Private retained source/stage material | Explicit recovery/diagnostic cleanup |
| iCloud Profile content | iCloud Documents | iCloud Drive | Delete or move the Profile |
| Temporary conversation | Memory and isolated filesystem cache | None; cache is purgeable | Leave conversation; private cache by eviction, app deletion, or explicit QA cleanup after close |
| Conversation-owned files | Profile directory | Profile policy | Delete owner conversation or delete file |
| Shared files | Profile directory | Profile policy | Delete file, folder, or Profile |
| Provider overrides and default selection | Application Support/providers.json | Device backup policy | Delete provider, reset default, or delete app |
| Discovered models and model capabilities | Caches | Purgeable local cache | System eviction or refresh |
| Secret values | Keychain | This device only; iCloud Keychain after the Profile is exported | Sign out generated entry, delete any entry, or delete the Profile |
| Secret metadata and bindings | Keychain on iOS; Configuration/profiles/<Profile UUID>/secrets.json on macOS | Same as secret values on iOS; device backup policy on macOS | Sign out, delete entry, or delete the Profile |
| Allow Connections | Configuration/profiles/<Profile UUID>/connections.json | Device backup policy | Turn off, or delete the Profile |
| Managed provider, MCP and API OAuth | Keychain | System policy; iCloud Keychain after the Profile is exported | Sign out, or delete the Profile |
| Service website state | Domain website store | Local persistent state | Sign out service family |
| Remote MCP endpoints and transports | <Profile>/repositories/Local | Profile policy | Disconnect the MCP server |
| Scheduled skill definitions | Application Support | Device backup policy | Delete the schedule or app |
| Remote MCP OAuth registration and tokens | Keychain | System policy | Disconnect the MCP server |
| Service repository configuration | <Profile>/.ox/service-repositories.json | Profile policy; included in exports | Remove repository or reset choices |
| Local repository and service snapshots | <Profile>/repositories | Profile policy; included in exports | Delete files or Profile; sync replaces remote snapshots |
| Service-search vectors | Caches | Purgeable local cache | System eviction or MonoRepository rebuild |
| Pi Durable temporary-conversation caches | Caches (explicit launch opt-in) | Purgeable; no backup/sync/export | System eviction, app deletion, or explicit QA cleanup after close |
| Pi Durable upstream storage diagnostics | Caches (DEBUG Simulator only) | Purgeable; no backup/sync/export | Removed after each request; crash remnants by system eviction or QA cleanup |
| Folder grants | Application Support | Excluded from backup | Remove or replace grant |
| Profile logs | <Profile>/.ox/logs.jsonl | Excluded from device backup; travels with folder and exports | Retention compaction or Profile deletion |

## API service credentials

API service manifests and handlers use the existing repository package layout at
`api/<service-id>/service.json` and `actions.js`, with `api:<service-id>` entries
in repository.json. Existing web, iOS, and MCP representations are unchanged.
Older readers reject the unsupported API package identity rather than interpreting
it as a website service. No legacy data transform is needed for this additive kind.

The API-service identity hash derives from repository ID and service domain.
Static API keys, bearer tokens, and Basic username/password pairs are JSON Secret
entries with a binding to that identity, canonical auth configuration, and API
base URL. `StorageMigrator` converts matching version-1 predecessor envelopes
from `service:api:<identity hash>` and removes each source after verifying its
new credential and binding. OAuth version-1 envelopes retain their format under
`oauth:api-service:<identity hash>`. The binding hash covers auth configuration,
API base URL, repository ID, and service domain; a mismatch requires setup.
Sign out unbinds static credentials or removes the managed OAuth envelope.
Replacing a static credential writes a dedicated Secret entry for that service.
Auth status is observed at runtime rather than persisted.

## External Pi session server

[pi-mcp](https://github.com/ziyzhu/pi-mcp) owns the former `ox serve` storage;
it is not an iOS Profile. Existing `~/.openox/serve` stores remain unchanged and
can be opened with `--data-dir ~/.openox/serve` after stopping the old server.
Version-1 metadata, Pi JSONL files, and lock layout are unchanged; no app migration
or automatic relocation occurs. New stores default to `~/.pi-mcp`. See pi-mcp's
README for storage, locking, and retention details.

Saved-service bookmarks are retired. `Configuration/services.json` remains format 1 with `format` and `names`; readers ignore the predecessor `saved` field, and ordinary preference writes omit it. The retired `savedServices` UserDefaults key is ignored and retained. Service inventory, inspection, search, and attachment snapshots no longer expose `saved`. `app/services.json` accepts only `format` and `names`. Service definitions, conversation attachments, and saved files are unaffected.
