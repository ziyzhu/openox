# Build architecture

Provider definitions and discovery settings live in
`apps/shared/Runtime/ModelProviders/providers.json`; integration and account references
live alongside it in `references/`, starting with
[native integrations](../../../apps/shared/Runtime/ModelProviders/references/native-integrations.md).
Providers with discovery bundle no models: their model list is exactly what
runtime discovery returns, so express per-model options and token caps as discovery
rules. Only providers without discovery bundle models. Preserve intentional token
caps and regional/subscription boundaries. Change discovery formats, catalogs, rules,
and data-expressible options in `providers.json`; Swift owns transports, custom
adapter authentication, and OAuth. Never promote credentials, personal overrides,
or account-specific availability into bundled defaults. Run `bun run lint` and `bun run build`
after provider changes; shared Swift changes require both native builds.

`apps/shared/Resources/OxServices.bundle/` is the single built-in repository source.
Both native targets compile `apps/shared` and their own platform sources; neither compiles the other app. `lint` enforces this boundary and rejects OS conditionals in native Swift sources. Keep shared/platform Swift filenames distinct: localization extraction writes their `.stringsdata` outputs into the same target directory.
`build:services` validates it, refreshes its content hash without rewriting service
files, and generates model-action resources. It mirrors `packages/agent/skills/`
into `OxServices.bundle/skills/` for repository browsing and exports. Keep the
manifest's skill names in sync and check in the regenerated mirror; the agent
still loads the trusted packages from its own bundle. Package builds copy the repository source.
Build and lint use the protocol package's manifest and installer validators; Ox runs the same validators from `PiDurable.bundle/service-validation.js` in JavaScriptCore. Keep contract rules there, not in parallel Swift validators. Native filesystem and network-policy checks remain in Swift. These checks are not live service verification. Bundled installers register handlers through `window.ox.install`; Ox runtime owns dispatch and error logging. Do not replace `window.ox` or retain a second dispatcher.
Native targets default to MainActor with approachable concurrency. Use worker actors or `@concurrent` async helpers for CPU work and synchronous I/O; `nonisolated async` and inherited `Task` closures alone do not establish an off-main boundary. Publish observable state on MainActor after validating the captured scope or revision.
Do not overwrite unrelated repository or generated changes.
The iOS project uses synchronized source groups: adding or moving Swift files within included directories does not require XcodeGen regeneration.
`PiDurable.bundle` and `ModelGuidance.generated.swift` are ignored build outputs: edit bundled packages in `packages/agent/skills/`, then run `build:agent` before native builds. The package exports normal System skill packages. Ox receives a scoped `skillPackages` snapshot from the trusted runtime and resolve them through the normal skills catalog and filesystem. Skill activation loads workflow context; runtime permissions are independent of activation. The iOS Upload workflow installs the pinned Bun version and generates it before archiving; the target rejects missing or empty runtime resources. Verify the built `.app` when changing this packaging path. Follow the [iOS runtime dependency checks](../../../packages/agent/ios-runtime-dependencies.md) for dependency upgrades.
The same build generates native filesystem contracts from `packages/agent/src/core/filesystem-contract.ts`, using pinned Pi read/write/edit schemas. Edit agent contracts and logic, not the generated Swift. Run `build:agent` before native compilation when changing function guidance or filesystem schemas; native compilation alone can reuse stale generated resources. Keep `packages/agent/src/functions/*/contracts.json` synchronized with a fresh Ox build's `ox vm functions --json`, including descriptions and required-field ordering. The built-in agent reads and edits files with the top-level `read` and `edit` tools and reaches other files through `execute` → `ox.fs.*`; remote agents keep `ox.fs.read`/`ox.fs.edit` in their `execute` catalog. Native backends retain source permissions, platform effects, and storage safety.
All hosts share one core prompt. Put presentation facts in current turn context and detailed capability guidance in function help or matching skills; avoid capability-driven prose parsing or rendered-text patching.
