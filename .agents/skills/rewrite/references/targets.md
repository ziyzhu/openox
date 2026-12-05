# Targets

| Target | Language and UI | Agent bundle engine | Browser |
| --- | --- | --- | --- |
| Android | Kotlin, Jetpack Compose | QuickJS | Android WebView |
| Windows | C#, WinUI 3 | V8 through ClearScript, or the Node build of `packages/agent` | WebView2 |
| Linux | Kotlin/JVM with Compose Desktop, or Rust with GTK 4 | QuickJS or Node | WebKitGTK |
| Web | TypeScript, React | the browser's own engine running the same bundles | iframe-free page proxy owned by a Host process |

Each target keeps `ports.json` fields `extension` (`.kt`, `.cs`, `.rs`, `.tsx`/`.ts`)
and `platformPrefix` (`Android`, `Windows`, `Linux`, `Web`). For a target with two
source extensions, register the primary one and keep the other inside the platform root.

Shared rules for every target:

- The bundle identifier comes from `apps/ios/Local.xcconfig` `OX_BUNDLE_IDENTIFIER`,
  falling back to `.github/ci.json` `iosBundleIdentifier`.
- The build copies the agent and service bundles produced by `bun run build:agent`
  and `apps/shared/Resources/OxServices.bundle`; it never vendors edited copies.
- Warnings fail the build. Add the target build to `.github/workflows/ci.yml`.
- Storage keeps the iOS Profile layout (`files/`, `repositories/local/`, `skills/`,
  `.ox/state.sqlite`) so Profiles move between devices.
- Credentials use the OS keystore (Android Keystore, Windows Credential Manager,
  libsecret, WebCrypto-wrapped IndexedDB) and never enter logs or the CLI.
