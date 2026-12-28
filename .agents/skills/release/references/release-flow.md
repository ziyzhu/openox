# App Store release flow

## Create the draft

1. Read the intended version from `apps/shared/version.yml` and inspect its live App Store Connect state. Reuse an existing draft; otherwise create the version for app `6802224502` with release type `MANUAL`, after checking installed CLI help.
2. Read back the version and confirm its draft state and that no build is attached. Do not select an uploaded build, upload a new one, or attach a build during draft preparation. A clean working tree, verified released-source baseline, and completed release notes are not prerequisites for creating the draft.
3. For a draft-only request, stop here and report the version, state, and absence of a selected build. Leave metadata and media unchanged. Continue with metadata preparation or build/staging only within the requested scope.

## Inspect

```sh
bun .agents/skills/release/scripts/ios-inspect.ts --version <version>
```

1. Use `--help` for options. Missing baseline, build selection, or release notes are later-step blockers, not draft-creation blockers. Supply `--since <verified-released-commit>` before deriving release notes; supply `--build-id <asc-build-id>` only for a later requested build/staging step. Resolve the report's blockers before the affected build/upload or staging step; the in-app What's New blockers must be resolved before archiving, then rerun inspection. Released-baseline metadata is not staged metadata. Offline reports allow only provisional drafts. Keep reports and release working files in a private temporary workspace outside Git.

## Resolve the released source

Before deriving release notes or asking the operator for a baseline, use the
installed `asc` CLI to trace the last released iOS version to its source commit.
Check each subcommand's `--help` before use.

1. Run `asc versions list --app 6802224502 --platform IOS --include build --paginate`. Identify the latest released version, not the newest draft or TestFlight upload, and record its attached build ID. Use `asc builds info --build-id <released-build-id>` to read its build number and marketing version. Record the listing version and the build's `preReleaseVersions` marketing version separately; they can differ. Apple upload validation uses the approved binary version, so do not infer the next binary version from the listing alone.
2. Run `git ls-remote origin refs/tags/ios-build-<build-number>`. The iOS Upload workflow creates this tag at the uploaded source commit; builds through 369 came from Xcode Cloud, so use `asc xcode-cloud build-runs builds --run-id <run-id>` and require the exact released build ID for those. Do not infer a commit from a version bump, release-note commit, or upload date.
3. Confirm the SHA exists locally and is an ancestor of the intended source with `git cat-file -e <sha>^{commit}` and `git merge-base --is-ancestor <sha> HEAD`. Save the version/build/tag/SHA evidence in the private temporary workspace, then pass that SHA as `--since` to release inspection. This ASC-verified chain establishes the baseline without operator confirmation.
4. Ask the operator only if ASC provenance is unavailable, missing, ambiguous, or inconsistent, or the released commit is not an ancestor of the intended source. Report what was checked; never guess the baseline. An unavailable baseline blocks release-note derivation, not draft creation.

## Listing metadata

App Store Connect owns listing metadata, screenshots, and previews. Read live state; don’t keep local copies or media inventories. Keep drafts, captures, CLI inputs, signing materials, review contacts, and demo access in private workspaces outside the repositories.

Use this exact operator-approved promotional text in every configured English locale:

> A self-evolving bot that runs locally on your phone.

Release preparation authorizes applying this text and translating release notes. Set missing or differing English promotional text and read it back. Preserve non-English promotional text unless explicitly asked to change it; do not translate the tagline or use it as release notes. For requested simulator screenshots or video, reserve a simulator per [simulator setup](../../setup/references/simulator.md) and capture with `xcrun simctl io <UDID> screenshot <path.png>` or `xcrun simctl io <UDID> recordVideo <path.mov>`.

## What's New in This Version

1. Draft the App Store Connect `whatsNew` field from actual user-visible changes since the last released version. Do not include unshipped work, internal implementation details, or screenshot-only fixtures as shipped features.
2. Use the report's locale inventory and existing notes; if it contains only released-baseline metadata, refresh inspection after the intended version exists. Write concise, release-specific notes for every configured locale, including `zh-Hans` and locales with copied metadata. Do not substitute the promotional tagline, silently carry forward old notes, or remove a locale to bypass validation.
3. Translate the release notes consistently without inventing additional features and review the complete text for each locale before staging. Do not add or remove locales without an explicit request.
4. Write for someone who just installed Ox and does not know how it works internally. Say what they can now do or what got better, in everyday words, not how Ox does it. Core Ox concepts people meet in the app (services, skills, Ox Farm, repositories, Profiles) are fine in moderation; add a few words of context when a line depends on one. Avoid implementation and developer terms such as remote agent, model provider, credentials, access token, CLI, streaming, Markdown, chip, or composer. Reread each line as a new user; if they would ask "what's that?", rewrite it or drop it.
5. Lead with the one to three changes people will care about most, then smaller improvements, then fixes. Keep each item to one sentence about one change and about six items in total; fold minor polish into one line. Describe fixes by what people experienced ("Fixed a crash when opening long conversations"), not their cause. Avoid hype words, jokes, and a bare "bug fixes and improvements".
6. Write the notes as `• ` bullets, one change per bullet, with no headings or paragraphs; each line becomes one numbered item in the app and the Discord announcement reuses the English text verbatim. App Store Connect is the only source of in-app What's New: the app reads `https://openox.ai/api/ios/versions`, shows one page per release newer than the last one seen, and lists every published release in Settings > What's New.
7. Validate the text against current Apple field requirements and available offline CLI validation. If a CLI metadata layout is required, populate it from the current remote state plus the intended changes in the temporary workspace; verify every intended locale and field is covered.

## Build

1. Confirm the selected source revision is reviewed and the remote build came from it; the script cannot prove either. For an official build/upload within the requested release, use `xcodebuild` with the reviewed project, scheme, signing configuration, and explicit output paths outside Git. Inspect native help; do not invent existing archive paths. Make version changes in `apps/shared/version.yml`, which every app and extension target inherits, and regenerate the Xcode project. Complete storage compatibility checks when applicable. These release checks are not required for ordinary commits.

## Stage

1. Record the exact version/build, What's New text, approved English promotional text, and intended remote changes for the handoff. Set missing or differing English promotional text to the operator-approved copy above as part of release preparation. Preserve non-English promotional text, descriptions, URLs, screenshots, and previews unless a separate change was requested.
2. Only when build attachment is requested, select the exact processed build with verified source provenance. Run available dry runs, apply only the intended fields, and attach that build without an additional approval prompt. Otherwise leave the draft without a selected build. Stop at preparation if no processed build or signed IPA from the requested release is available.
3. If media changes are requested, use current Apple specifications and synthetic content. Keep assets outside Git, inspect existing remote media, and validate and visually review replacements before applying the requested changes.
4. Wait for build/media processing and run the strongest available readiness validation. Read back What's New for every configured locale, require nonempty text for app updates, compare changed notes with the intended text, rerun inspection with the selected build, require exact approved promotional text in every configured English locale, and verify the selected build. Confirm unrelated fields and locales are unchanged. A successful write alone does not establish readiness. Report blockers and warnings; do not change privacy, pricing, agreements, or other account state beyond the requested scope.

## Manual submission and release

Stop with the exact version/build, reviewed release notes, validation results, and unresolved manual checks. Never call `asc review submit`, use `asc publish appstore --submit`, or invoke an equivalent submission operation; the operator submits in App Store Connect.

The operator also performs final release of versions pending developer release; do not invoke release operations. Monitor with bounded polling and report only states confirmed by App Store Connect. If a mutation times out, inspect remote state before retrying.

## Publish in-app What's New

The App Store Announcement workflow's `whats-new` job republishes every released version's notes to `https://openox.ai/api/ios/versions` daily and on manual dispatch, so no manual step is required after release. To publish sooner, dispatch the workflow or run `bun .agents/skills/release/scripts/appstore-versions.ts` locally with AWS credentials for the service assets bucket; `--out <dir>` writes the files without uploading. It publishes released versions only, so unreleased notes never reach the public endpoint. Verify `https://openox.ai/api/ios/versions/<version>` returns the new notes; CloudFront caches for up to 5 minutes. Users who open the app before publication see the notes on a later launch.

## Record the storage corpus

After the announcement creates `ios-v<version>`, the App Store Announcement workflow's `record-corpus` job records the release and commits its `corpus/` entry to `main`. No manual step is required. If that job fails, run `bun run compat record --missing` on macOS with the CI Xcode and commit the new entries.
