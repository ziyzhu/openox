# Setup

Pick what you need. Each part stands on its own.

| Goal | Needs |
| --- | --- |
| Use Ox on iPhone | iOS 26+, the [App Store app](https://apps.apple.com/us/app/ox-self-evolving-agent/id6802224502) |
| Use the `ox` CLI | macOS or Linux (glibc) |
| Run a remote agent | Ox CLI, [Tailscale](https://tailscale.com/) with MagicDNS on both devices |
| Build from source | [Bun](https://bun.sh/) 1.3+; native apps also need macOS 26+, Xcode and XcodeGen 2.46+ (`brew install xcodegen`) |

## Use Ox on iPhone

Install Ox from the App Store, open a Profile, and add a model provider when asked.

## Install the CLI

```sh
curl -fsSL https://raw.githubusercontent.com/ziyzhu/openox/main/apps/cli/install.sh | sh
ox --help
```

Update with `ox update`. To build from a checkout instead, run `(cd apps/cli && bun run build && bun link)`. If `ox` is missing or shows stale commands, check `command -v ox` and your PATH. To run a different checkout without relinking, use `bun apps/cli/src/ox.ts`.

To connect the CLI to Ox on your phone, turn on **Settings → Profiles → your Profile → Allow Connections**, keep Ox open, then run `ox profile discover`. This works over Tailscale.

## Run a remote agent

A conversation can run on pi on your computer instead of on the phone.

```sh
ox agent login <provider>
ox agent serve
```

In Ox, open **Profile settings → Default agent → Add Remote Agent** and enter the computer's Tailscale name. Options, launchd setup and troubleshooting are in [apps/cli/README.md](apps/cli/README.md).

## Build from source

```sh
git clone https://github.com/ziyzhu/openox.git
cd openox
bun install
bun run build:services
bun run build:agent
```

Run the native builds below after these steps.

## Build for your iPhone

The iPhone must run iOS 26+ and your Xcode must support its iOS version. Sign in under **Xcode → Settings → Accounts**. You don't need App Store Connect access or a spot on the OpenOx team.

```sh
bun run setup:iphone
```

It asks for your signing team ID, writes `apps/ios/Local.xcconfig` with a unique bundle ID, and opens Xcode. Connect and unlock the phone, select it for the `ios` scheme, and press **⌘R**. If prompted, [enable Developer Mode](https://developer.apple.com/documentation/xcode/enabling-developer-mode-on-a-device).

To set it up by hand, copy one config to `apps/ios/Local.xcconfig` and set `OX_DEVELOPMENT_TEAM` and `OX_BUNDLE_IDENTIFIER` (any reverse-DNS ID such as `com.janedoe.openox`):

| Config | Account | iCloud |
| --- | --- | --- |
| `LocalOnly.xcconfig.example` | Free or paid | No |
| `Local.xcconfig.example` | Paid; needs container `iCloud.<bundle ID>` | Yes |

With a free Apple Account, use your [Personal Team](https://developer.apple.com/support/compare-memberships/). Builds expire after 7 days, so reinstall when needed. Personal Team signing hasn't been verified on an iPhone yet. If Xcode shows only the team name, create a throwaway iOS app project outside the checkout, select your Personal Team under **Signing & Capabilities**, and run `grep 'DEVELOPMENT_TEAM =' *.xcodeproj/project.pbxproj` in its folder to find the ID.

## Build for the iOS simulator

No Apple Account needed. Install the iOS runtime under **Xcode → Settings → Components**, copy `apps/ios/LocalOnly.xcconfig.example` to `apps/ios/Local.xcconfig`, boot a simulator and set `UDID` to its ID (`xcrun simctl list devices`). Then build with ad-hoc signing and launch:

```sh
DERIVED_DATA=$(mktemp -d)
xcodebuild -project apps/ios/Ox.xcodeproj -scheme ios -configuration Debug \
  -destination "platform=iOS Simulator,id=$UDID" -derivedDataPath "$DERIVED_DATA" \
  OX_DEVELOPMENT_TEAM= DEVELOPMENT_TEAM= CODE_SIGN_IDENTITY=- CODE_SIGNING_ALLOWED=YES build
xcrun simctl install "$UDID" "$DERIVED_DATA/Build/Products/Debug-iphonesimulator/Ox.app"
xcrun simctl launch "$UDID" com.example.openox --disable-icloud
```

## Build the Mac app

```sh
DERIVED_DATA=$(mktemp -d)
bun run build:macos -derivedDataPath "$DERIVED_DATA"
"$DERIVED_DATA/Build/Products/Debug/Ox.app/Contents/MacOS/Ox"
```

The Mac app lives in the menu bar and hosts a Profile for the CLI. Choose **Open Ox** from its menu, or pass `--window`, for the conversation window. Quit any running copy first. Pass `--allow-connections` or `--disable-connections` to turn remote access on or off; connections need Tailscale.

## Before sending a change

```sh
bun run lint
bun run build
```

Build each native target you touched. If you edit `apps/ios/project.yml` or `apps/shared/version.yml`, run `bun run generate:ios` and commit the regenerated project. Keep keys and personal data out of Git.

## Help

Ask in [Discord](https://discord.gg/Sre9DaKAAg) or open a [GitHub issue](https://github.com/ziyzhu/openox/issues).
