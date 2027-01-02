<div align="center">

<img alt="Ox app icon" src="/apps/shared/Resources/SharedAssets.xcassets/OxIcon.imageset/OxIcon.svg" width="160" height="160">

<h1>OpenOx</h1>

OpenOx is an open-source project for building and running Ox.

[![Discord](https://img.shields.io/badge/Join_Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white)](https://discord.gg/Sre9DaKAAg)

</div>

## What is an Ox?

Each Ox is a self-evolving bot that runs locally on your phone and builds new tools on demand.

1. **Connect to anything** by turning any website into tools, using your device’s capabilities, and mounting directories.
1. **Stay yours** by running on your device and keeping conversation data in a portable folder.
1. **Pick any model** without changing how you use Ox.

How it looks and feels is just as important. [The first Ox](https://apps.apple.com/us/app/ox-self-evolving-agent/id6802224502) is made to have the same ease and polish as ChatGPT.

## Demo

Watch Ox use LinkedIn to find jobs, build an integration with Workday on the fly, and draft a submission using the local file system.

<a href="https://openox.ai/#demo">
  <img src="https://openox.ai/assets/media/demos/78dbbd00cd76/github-thumbnail-65s.jpg" alt="Watch Ox create a reusable service and prepare a job application" width="240">
</a>

[Full demo →](https://openox.ai/#demo)

## Download

Run Ox on your iPhone or iPad with **Ox for iOS**, available on the [App Store](https://apps.apple.com/us/app/ox-self-evolving-agent/id6802224502).

- **Ox app:** iPhone and iPad, iOS/iPadOS 26 or later
- **ox CLI:** macOS and Linux (glibc)

Run Ox on Windows with the [Windows desktop app](apps/windows/README.md).

To build and run your own Ox from this repository, follow [SETUP.md](SETUP.md).

## How it works

- **Ox** is malleable. Change settings by chatting with it.
- **Ox Client** is where you chat with Ox: the app, which opens the Profile on your device, or the `ox` CLI, which can also open the Profile active on another device such as your Mac for long-running tasks.
- **Ox VM** provides a persistent execution environment with a common interface across supported devices.
- **Ox Agent** builds on [Pi Durable](https://earendil.com/posts/pi-durable/) and uses Code Mode to interact with the Ox VM. A conversation can also run on pi on another machine with `ox agent serve`; see [apps/cli/README.md](apps/cli/README.md).
- **Ox Profile** keeps your memory, conversations and settings in a plain folder that you can move between devices. Secrets and website logins are separate for each Profile. On iPhone and iPad, exporting a Profile syncs its secrets and service sign-ins through iCloud Keychain; website logins stay on each device.
- **Ox Repository** packages services and skills in Git, so you can share capabilities with other Ox users.

## A random sketch

<img src="https://openox.ai/assets/media/slides/openox/img-5332-94c0c8e1b754.jpg" alt="Whiteboard sketch comparing access to the internet through websites and apps with access through Ox or another personal assistant" width="720">

The internet started small and open. Google became the organizing layer. Then came walled platforms built to feed on our attention. Many user interfaces were never designed for the people using them, but for the businesses behind them. The internet should be open, but for most of us, using it has meant working through whatever websites and apps we were given. That’s starting to change. We can now use agents to move beyond those interfaces and interact with the internet more freely and much faster.

## Contributing

OpenOx is developed by [@ziyzhu](https://x.com/ziyzhu) and users like you. We welcome both pull requests and issues on GitHub.

- Join the [community Discord](https://discord.gg/Sre9DaKAAg).
- Check [SETUP.md](SETUP.md) for CLI, macOS, and iOS workflows.

## Troubleshooting

| Issue | Fix |
| --- | --- |
| ChatGPT login fails with “HTTP URL with HTTPS-Only enabled” in Safari. | Temporarily turn off **Not Secure Connection Warning** in **Settings → Apps → Safari**, retry login, then turn the setting back on. Verified on iOS 27. |

