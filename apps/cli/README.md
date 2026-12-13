# Ox CLI agents

Each Ox conversation runs on an agent. The local agent runs inside Ox on your device. A remote agent is pi running on your computer, which Ox reaches over Tailscale. Both use Ox's tools, memory and context.

| | Local agent | Remote agent |
| --- | --- | --- |
| Runs on | Your iPhone or Mac, inside Ox | Your computer, through `ox agent serve` |
| Model sign-in | In Ox | On the computer, with `ox agent login` |
| Works offline from your computer | Yes | No, the computer must be on and reachable |
| Needs | Ox | Ox CLI, Tailscale on both devices |

## Local agent

1. Install Ox and open a Profile.
2. Add a model provider when Ox asks, or later in Profile settings.
3. Start a conversation.

New conversations use the local agent until you choose another default.

## Remote agent

Before you start, sign in to Tailscale on the computer and on your phone with the same account, and turn on MagicDNS.

1. Install the Ox CLI on the computer.

   ```sh
   curl -fsSL https://raw.githubusercontent.com/ziyzhu/openox/main/apps/cli/install.sh | sh
   ```

   The CLI tells you when a newer release is available; run `ox update` to install it.

   To build it from source instead, see [SETUP.md](../../SETUP.md#install-the-cli).

2. Sign pi in to a model provider.

   ```sh
   ox agent login <provider>
   ```

   Add `--api-key` to paste a key, or `--no-browser` on a machine without a browser.

3. Start the agent.

   ```sh
   ox agent serve
   ```

   It prints the address, for example `wss://my-mac.tailnet.ts.net:9878`. Only you, the machine's owner on your tailnet, can connect. Keep it running.

4. In Ox, open Profile settings → Default agent → Add Remote Agent. Enter a name and the computer's Tailscale name, such as `my-mac.tailnet.ts.net`.

5. Tap the new agent to make it the default for new conversations. Existing conversations keep their agent.

### Options

| Flag | Effect |
| --- | --- |
| `--port <n>` | Serve on another port. The default is 9878. |
| `--local` | Listen on `ws://127.0.0.1:<port>` only, without Tailscale. |
| `--allow-sleep` | Let macOS sleep while serving. By default the computer stays awake. |
| `--approve`, `--no-approve` | Pass pi's approval mode through. Without either, pi uses its own default. |

### Keep it running on macOS

Save this as `~/Library/LaunchAgents/dev.openox.agent-serve.plist`. Replace the `ox` path with the output of `command -v ox` and `you` with your user name.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.openox.agent-serve</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/ox</string>
    <string>agent</string>
    <string>serve</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  <key>WorkingDirectory</key><string>/Users/you</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>/Users/you/Library/Logs/ox-agent-serve.log</string>
  <key>StandardErrorPath</key><string>/Users/you/Library/Logs/ox-agent-serve.log</string>
</dict>
</plist>
```

```sh
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.openox.agent-serve.plist
launchctl kickstart -k gui/$(id -u)/dev.openox.agent-serve
```

The second command restarts the agent, for example after you update the CLI.

On macOS, give the `ox` binary Full Disk Access in System Settings > Privacy & Security. A background agent can't answer privacy prompts, so without it, commands that touch Desktop, Documents, Downloads, iCloud Drive and similar folders wait on a prompt nobody sees. Grant it to a standalone `ox` (from the release archive) rather than to `bun` or `node`, which would give every script they run the same access.

## Check and troubleshoot

See what an agent reports:

```sh
ox agent describe --endpoint wss://my-mac.tailnet.ts.net:9878
```

The agent logs one JSON line per event to stderr, or to the log file above under launchd:

```json
{"time":"2026-11-30T18:26:03.696Z","subsystem":"agent-serve","event":"rpc.call","method":"conversations.send","durationMs":9,"ok":true}
{"time":"2026-11-30T18:26:10.048Z","subsystem":"agent-serve","event":"tool.call","name":"execute","durationMs":1295,"outcome":"ok"}
```

To follow the log and show only tool calls and failures:

```sh
tail -f ~/Library/Logs/ox-agent-serve.log | jq -c 'select(.event=="tool.call" or .ok==false)'
```

| Message | Fix |
| --- | --- |
| Tailscale is not running | Connect Tailscale, or pass `--local`. |
| Tailscale MagicDNS is unavailable | Turn on MagicDNS in the Tailscale admin console. |
| Tailscale Serve already has a route on HTTPS port 9878 | Stop the other server, or pass `--port`. |
| pi has no signed-in model provider yet | Run `ox agent login <provider>`. |
| pi was not found | Reinstall the CLI with npm, or set `OX_AGENT_PI` to a pi executable. |
| Ox can't connect | Check that both devices are online in Tailscale and that `ox agent serve` is still running. |
| A conversation stays busy with no progress | Look for a tool command sleeping at 0% CPU under the pi process (`pgrep -P <pi pid>`, then `lsof -p <pid>` for its folder). Tap Stop or kill that command. |
