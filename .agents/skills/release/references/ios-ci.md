# iOS CI upload and announcement

## Prepare and upload

- [iOS Upload](../../../../.github/workflows/ios-release.yml) runs whenever a [CI](../../../../.github/workflows/ci.yml) run on `main` completes. It takes the newest commit whose push CI passed, compares it with the newest `ios-build-*` tag and continues only when iOS inputs in `.github/ci.json` changed; bundled agent skills count as shipped content.
- It then calls [iOS Prepare](../../../../.github/workflows/ios-prepare.yml) and uploads with the build number and immutable artifact ID. Only the IPA crosses jobs. Upload verifies its build number, bundle ID, and signature. An upload failure fails iOS Upload, not CI.
- Every run shares the `ios-upload` concurrency group to serialize build-number selection through upload; GitHub keeps one pending run, so pushes that land during an upload are covered by the newest one. Manual `dry-run` and `upload` prepare their own IPA. Use `dry-run` for workflow verification; do not upload just to test the workflow.

## TestFlight

Internal testers in `beta` get every build automatically, with no review. CI adds each uploaded build to the external `gamma` group and submits it for Beta App Review. Apple allows one build per version in review at a time and closes a version for beta review once it is released; in either case CI only adds the new build to `gamma` with a notice, and the next push submits. To submit a specific build sooner, run `asc builds add-groups --build-id <id> --group gamma --submit --confirm`.

## Signing and credentials

For archiving, import the existing Apple Development identity from `IOS_SIGNING_P12_BASE64` and `IOS_SIGNING_P12_PASSWORD` in the `appstore` environment into a temporary keychain. Apply cloud-managed distribution signing during export. Reuse the identity; unsigned archives lose capability entitlements during export. Delete the temporary keychain and certificate file on the prepare runner.

The `appstore` environment secret `BUILD_SOURCE_TOKEN` needs Contents and Workflows write permissions. Prefer a token restricted to this repository; reusing a broader CLI token requires explicit operator approval. Only the build-source tagging step uses it. The built-in token can reject tags for older commits whose workflow files differ from current `main`; upload mode checks for the credential before uploading.

The `appstore-announce` environment secret `RELEASE_TAG_TOKEN` needs the same Contents and Workflows write permissions to create `ios-v<version>` tags. Announce mode creates the tag before posting to Discord and deletes it if the post fails, so a failed run never repeats an announcement.
