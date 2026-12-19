# iOS App Store releases in GitHub

Status: tagging shipped. `.github/workflows/ios-annouce.yml` polls App Store Connect daily and, through `.agents/skills/release/scripts/appstore-announce.ts`, pushes an `ios-v<version>` tag at the shipped build's commit and posts the announcement. The work below remains.

## Remaining

- Create a stable GitHub Release for each `ios-v<version>` tag, titled `Ox iOS <version> (<build>)`, with the source SHA, App Store link, and change notes since the previous iOS release. Only CLI releases exist today.
- Grant the workflow `contents: write` only for that step, and keep iOS releases separate from CLI and package releases.
- Do not modify App Review submission or App Store release controls; this reflects a release that already happened.
