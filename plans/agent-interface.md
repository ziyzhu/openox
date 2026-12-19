# Agent interface

Status: shipped. A conversation runs on Ox's built-in agent or on pi on another machine through `ox agent serve`, with branching, agent child conversations, catch-up, stop, and push notifications. See `apps/cli/README.md`. The work below remains.

## Remaining

- Send a `tools.cancel` notification to the agent when the Host cancels its tool calls.
- Catch up after the Host app is relaunched mid-run.
- Show the agent's name in background phase titles.
- Open or fork a terminal-started pi session as a Host conversation; listing already works through `agents.conversations`.
- Terminal presence.
- Read agent-side files from the Client.
- Describe remote agents in onboarding and on the website.

## Retiring pi-manager

`ox agent serve` plus agent child conversations replaces pi-manager. Port these first: terminal presence and forking external sessions, `read_file`/`read_attachment`, the multi-machine dashboard, and the menu bar app.

## Open questions

- Where the push relay runs, and how it limits who can send to a token (pairing secret, rate limits, App Attest).
- Whether `ox agent serve` advertises itself for discovery the way Hosts do, or is added by endpoint only.
- How an older Host should present a conversation whose agent it does not know.
- Whether to revisit tailcat as the transport if Ox needs to work without a Tailscale account.
