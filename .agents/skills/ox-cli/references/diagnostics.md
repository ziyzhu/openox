# Diagnostics

- To find a root cause from logs, start with `ox profile logs --triage`. It scopes to the latest app launch (override with `--launch <id>`, `--since`, or `--around`), prints the `App.launch` line (version, build, OS, device), and ranks warning/error groups by severity and first occurrence. Each group shows its newest row, the structured error chain, and the preceding rows that share its request, turn, or conversation. Treat the earliest error in the causal chain, not the noisiest group, as the first candidate.
- Rows carry structured correlation fields: `launch` (one app process), `conversation`, `submission`, `turn`, and `request` (the JSON-RPC id of the Profile request that caused the work, set only until it replies). Filter on them with `--launch`, `--request`, or `ox --conversation <full-id> conversation logs`; these also match older rows that only mention the id in their message. `--around <ISO-8601> --window <seconds>` shows rows near a timestamp. The human view prints a `── launch <id> ──` header at each launch boundary, short ids in trailing brackets, and `↳ Type Domain#code "message" <- underlying…` under rows with an error. `--json` returns every field, including `error.type`, `error.domain`, `error.code`, `error.detail`, and `error.underlying`.
- `--summary` counts rows by level, category, and event (the first message token, such as `Conversation.runOne`). Narrow with `--level warning`, `--category`, or `--grep`, which also searches ids and error text. Times are UTC. `durable=` is the Pi Durable integer id, not a conversation id.
- `ProfileRPC.failed` records every failed Profile request with method, code, duration, and message; `ProfileRPC.invalidParams` records decode failures. `LogFile.compacted` and `LogFile.inactiveOverflow` mark where older rows were discarded, so absence of earlier evidence before them is not evidence of absence.
- For agent-loop diagnostics, filter logs by `AgentLatency.summary`, `AgentModel.end`, or `AgentCall.`. Correlate `conversation`, `submission`, and `turn`; `tools` counts model-tool executions, while `functions` counts nested `ox.*` invocations. For browser efficiency, compare `totalMs`, `modelRoundTrips` (excluding compaction), `browserCalls`, and `browserResultBytes` (successful serialized invocation results, not model-visible bytes). Browser call counts include failed and unfinished calls; result bytes do not. `handoffMs` is user time in login, verification, and other handoffs; subtract it from `totalMs` and `toolWallMs` before judging agent speed. These metrics do not verify task completion. Token totals cover reported model usage, including compaction; check `usageComplete`, `missingUsage`, and `unfinishedCalls` before treating a summary as complete. All-zero provider usage is conservatively reported as unknown, not measured zero.

Use the CLI paging flags to inspect a bounded log window:

```sh
ox --profile "$ENDPOINT" profile logs --all --level warning --grep timeout
ox --profile "$ENDPOINT" profile logs --page --limit 100 --json
ox --profile "$ENDPOINT" profile logs --cursor '<nextCursor>' --limit 100 --json
```

## Diagnose live connection failures

1. Confirm Ox is running and Allow Connections is on.
2. Run `ox vm inspect` or `ox service list` as the smallest probe.
3. Check `--profile`, `OX_PROFILE_ENDPOINT`, then the compatibility
   `OX_DEBUG_ENDPOINT`.
4. Run `ox profile logs --level warning` before widening to device logs.

A dispatcher-unavailable error does not establish a broken service implementation.
Inspect `service list` navigation state and `Service.navigation` logs first; a
terminated web process can leave a resident page unavailable. Verify recovery with
a new read-only invocation, never by automatically replaying an interrupted write.
Use `ox.repository.conflicts` to distinguish Local overrides from Built-in sources.

Report the exact command, Profile endpoint selection method, target resource, and
relevant failure text when blocked. Never print credentials or repository URLs
containing credentials.
