---
name: setup
description: Set up OpenOx for CLI, macOS app, or iOS development. Use for dependencies, simulator provisioning, signing, bundled services, first launch, contribution preparation, or setup troubleshooting.
---

# Setup

Follow the repository's [SETUP.md](../../../SETUP.md) for the steps. This skill adds the rules an agent must follow on top of them.

## Ground rules

- Inspect existing tools and configuration before changing anything. Preserve the contributor's devices, bundle ID, signing team, `apps/ios/Local.xcconfig` and local data.
- Keep machine-specific values in ignored files. Never put a team ID, certificate, profile or credential in tracked files.
- On Linux, use the CLI and repository tooling only; native apps require a Mac.
- Don't overwrite an unrelated `ox` executable on PATH. Link the CLI from `apps/cli`, not the workspace root.
- Report what you actually verified and any remaining blockers. A successful build or launch is not verification; check onboarding or the main screen.

## Simulator

Use the fixed `ox-1`–`ox-5` pool and reserve a device before booting, installing or launching. Follow [simulator provisioning and QA](references/simulator.md) for claims, signing checks, loopback endpoints and cleanup. Release your claim and shut down any simulator you booted when done.

For seeded QA, use [device templates](references/device-templates.md). [ChatGPT login transfer](references/chatgpt-login.md) is a separate, opt-in workflow.

## Mac app

- Stop an existing Mac app before launching another, and never reuse an iOS container for it.
- `OX_PROFILE_ENDPOINT` selects the port, not the interface. For Debug-only local verification, launch with `OX_PROFILE_LOOPBACK=1 OX_PROFILE_ENDPOINT=ws://127.0.0.1:19876`.

## iPhone signing

If provisioning fails, follow [signing diagnostics](references/simulator.md#ios-signing-and-local-configuration). Don't create, revoke or replace certificates as a routine setup step.

## Contributing

The [build guide](../build/SKILL.md) covers native builds and project generation. Follow the [release guide](../release/SKILL.md#app-store-releases) only for App Store work. Keep credentials and diagnostics outside Git.
