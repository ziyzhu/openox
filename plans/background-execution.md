# Background execution on iOS

Status: proposed; no runtime changes. Hold one background task from the first busy conversation until every conversation is idle, so local turns, remote turns, and phone-hosted tools called by a remote agent keep going after Ox leaves the foreground.

## Problem

`IOSConversationBackgroundLease` already holds a single `BGContinuedProcessingTask`, but it lets go too early. iPhone logs from 2026-12-01 (09:40–14:30 PT, Ox 1.2.0):

- Waiting on the person releases the task after a 10 s grace: 6 releases. The phone then suspends and the turn cannot resume when the answer arrives.
- Progress advances only on transcript events. Two of four expirations came about 85 s after the task started, while the only run was a remote turn waiting to connect and reporting nothing. This fits iOS ending tasks that stop reporting progress; it is not proven.
- A remote turn outlives the phone, but its `tools.call` requests need the phone's socket. `ox agent serve` fails them as unavailable after 10 minutes.
- Connecting to agents fails often: 33 opens against about 400 failed attempts, half of them 20 s timeouts. From 13:45 to 13:53 PT Ox appears to have been in the foreground with the Tailscale interface up and every attempt to both agents still timed out. The log line carries no cause.

## Limits

iOS has no background task that never ends. `BGContinuedProcessingTask` must be requested from the foreground, and iOS or the person can end it at any time. A run that starts while Ox is backgrounded with no task held still waits for the foreground.

## Change

One task, held while any run exists:

```text
IOSConversationBackgroundLease
  State: unavailable | idle | requested(Runs) | running(task, Runs, heartbeat)
  hold(runID, conversationID, title)   at run start
  release(runID)                       in finishWorker
  heartbeat                            advances progress every second while any run is held
```

- Remove `Member` step counters, `Crew.awaiting`, the `.paused` state, and the 10 s release grace.
- `ConversationBackgroundLease` shrinks from `join / advance / pause / leave` to `hold / release`. `Conversation` stops pausing on interactions and handoffs and stops advancing on transcript events.
- The Live Activity keeps its text: "Ox is plowing", or "Waiting for you" when every held run awaits the person.
- Expiry is unchanged: a local run stops and resumes on foreground; a remote run continues on the agent's machine and catches up through `conversations.open` with `since`.
- `ExecutionLease` and scheduled runs are unchanged.

Say why a connect failed: when a connect times out, `RemoteAgentClient` also logs the app state and network path.

## Decisions

- Hold the task while every run waits on the person. The Live Activity can then stay on the lock screen until answered or dismissed.
- A run stuck connecting keeps holding the task, because that run is what reconnects when the network returns. Revisit with a cap if it wastes background time in practice.
- The heartbeat is synthetic progress. It keeps the task alive; a turn has no known length.

## Not doing

These were measured and judged too small to justify their complexity:

- Connecting to agents only on demand.
- Caching the model list and push registration across connects, which needs two new `agent.describe` fields and a persisted cache.
- Batching stream events, sending context and tools by hash, and binary file frames.
- A new "Open Ox to continue" notification for remote turns after expiry.

## Verification

Simulators cannot run Live Activities; verify on a physical iPhone and read `ConversationBackground.*` logs.

- Local turn: background Ox mid-turn; the turn completes and the task finishes once.
- Remote turn that calls a phone-hosted tool after several quiet minutes: the tool call succeeds without foregrounding Ox.
- Turn that asks for input: the task is still held after 10 s, and answering resumes the turn.
- Two conversations at once: the task finishes only after both are idle.
- Regressions: expiry of a local run still resumes on foreground; expiry of a remote run still catches up.
