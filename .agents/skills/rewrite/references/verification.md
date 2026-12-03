# Verification

Run against a Debug build with the port's Allow Connections on. Reach its loopback
Profile server from the Mac, then point the CLI at it:

| Target | Loopback route |
| --- | --- |
| Android emulator or device | `adb forward tcp:9876 tcp:9876` |
| Windows, Linux | run on the Mac or reach the machine over Tailscale |
| Web | the page's Host process serves 9876 directly |

```sh
export OX_PROFILE_ENDPOINT=ws://127.0.0.1:9876
ox profile describe
ox profile providers
ox service list | head
ox conversation list
ID=$(ox conversation new --provider mock --model mock)
ox --conversation "$ID" conversation send "hello"
ox --conversation "$ID" conversation send 'js return 40+2'
ox --conversation "$ID" conversation send --no-wait 'js return 1'
ox --conversation "$ID" conversation inspect --messages
```

Every command must exit 0. `send` must wait for `completed` and print the reply;
`--no-wait` must print the conversation ID immediately. `js <script>` runs the
script through the Mock model's `execute` call.

Approval: send `js` that opens `ox.web.browser.newPage` on a public site. `send`
must exit 1 with `needsAttention`; `inspect --pending --json` must show the prompt;
`ox --conversation "$ID" conversation respond --prompt <id> Allow` must let the
turn finish with the page result.

Schema: for each method in `profile describe`, call it once over a raw WebSocket from
`apps/cli` and check `validateResult(method, result)` from `@openox/protocol`; any
failure is a port bug.

Security: a WebSocket upgrade carrying an `Origin` header must get 403, and turning
Allow Connections off must make `ox profile describe` fail to connect.

Also drive the Client UI through the same flows: onboarding, first message, `js`
scripts using `ox.fs`, `ox.web.fetch` and `ox.web.browser`, the approval card,
the sidebar, settings and Allow Connections. Use the target's UI automation (Android:
`adb shell uiautomator dump` plus `adb shell input`) with the iOS accessibility
identifiers, never coordinates alone.
