# OpenOx for Windows

Run **OpenOx-Setup** to install OpenOx for your Windows account; it needs Windows 10 or later and no administrator rights. Run a newer setup to update. Releases are built for x64 (Intel or AMD) PCs; on Windows on Arm the x64 build runs under emulation. Your conversations and files live in a portable Profile folder in **Documents > OpenOx**, and uninstalling keeps them. To run without installing, extract the entire ZIP and launch **OpenOx.exe**.

Use **Choose Model > ChatGPT > Continue with ChatGPT** to connect your ChatGPT plan in the browser. Choose **OpenAI** to use an OpenAI API key. Credentials are stored on the device. Use **Ctrl+N** for a new conversation, **Ctrl+K** to search history, and **Ctrl+,** for Settings. Press **Enter** to send and **Shift+Enter** for a new line. The tray keeps active conversations and schedules running after the window closes. Choose **Quit OpenOx** from the tray to exit.

From the repository root with Bun and Node 24 installed, run:

```powershell
$env:ELECTRON_SKIP_BINARY_DOWNLOAD = "1"
bun install --frozen-lockfile --ignore-scripts
node apps/windows/Windows/package.ts --arch x64 --installer
```

Use `--arch arm64` for Windows on Arm. `--installer` needs [NSIS 3](https://nsis.sourceforge.io) on the path or in `MAKENSIS`; leave it out to build only the ZIP. Packages are written to `apps/windows/dist`. For development, run `bun run build:agent` and `bun run build:windows`, install the host Electron binary with `node apps/windows/node_modules/electron/install.js`, and run `bun --cwd apps/windows run start`.

The Windows app has its own layout, color tokens, and typography with Windows window controls. Hanken Grotesk and Spline Sans Mono are bundled under the SIL Open Font License. Use the Profile backup feature to move a portable Profile folder, and the conversation export menu to share an Apple-format `.conversation` or a Windows full transcript.

In **Settings > Services > Import Service**, open an Ox `.service` package or a service folder. Review its source and actions before adding or replacing it. Open a Local web or API service and choose **Export Service Package** to share it. Local services use the Profile’s `repositories/Local` layout. Profiles created by earlier Windows previews are not supported; if one does not open, create a new Profile. Schedules use the shared Profile database and support one-time, interval, daily, and weekly runs, including time zones, conversation links, deadlines, and stop conditions. Legacy skill-invocation schedules are view-only on Windows.

For an API service that declares OAuth, open its service details and choose **Connect Account**. A registered `openox-windows://oauth/…` callback opens your default browser. Other application callbacks use the Ox sign-in window. Providers that require a system browser need a client registered with the OpenOx Windows callback.

Use **Services > Connect Remote MCP** to save an MCP endpoint, then **Discover Tools** to connect and authorize it if required. Use **Settings > Action Permissions** to set the default service action policy. Each service and action has its own override.

Ox runs the same agent core as the Apple apps: the model writes JavaScript that calls `ox.*` functions to fetch public pages, PDFs, and feeds, search across the Profile’s installed web services, drive the Ox Browser, and manage files. Search queries use each service’s declared search action and return per-service results and errors.

When Ox asks you to sign in to a website, complete the step in the Ox Browser window. Choose **Done** in that window or in the conversation to let Ox check the same page and continue. Choose **Cancel** to end the interaction.

Use **Settings > [your Profile] > Allow Connections** to let the `ox` CLI read the active Profile over Tailscale. The CLI can describe the Profile, list providers and services, and create, drive, inspect, and answer conversations.

Calendar and reminders open drafts in your default calendar app. Review and save them there. Messages use the Windows handler for SMS or email. Contacts searches vCards in the Profile’s `Contacts` folder. Location uses Windows location permissions, and map directions open in your browser. Scheduled work requires the tray process to be running. The first packaged launch creates an OpenOx Start menu shortcut for Windows notifications and registers the `openox-windows:` share URI.

The Windows workflow builds and checks both CPU architectures. From a completed development build, run `node apps/windows/Windows/smoke.ts` for the offline desktop check and `node apps/windows/Windows/cli-check.ts` for the CLI pass.
