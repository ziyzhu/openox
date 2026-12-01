# Paged conversation history

Status: paging shipped in `ba805b13`. Opening a conversation loads the newest 5 user turns, and scrolling to the top prepends older pages through `ConversationHistory` (`.complete`, `.partial`, `.loading`). On the 1,000-turn chat, the first page loads in 13 ms instead of 6.4–6.9 s, and tap to ready drops from 642 ms to about 263 ms. The work below remains. Goal: at 1,000 turns, open, hydrate, memory on open, bytes per save, save CPU, turn latency and full-history actions are each within 1.2× of an 11-turn chat.

## 1. Full-history actions read from storage

Branch, retry, edit, export and client reads call `loadCompleteHistory()`, which still takes about 6.5 s at 1,000 turns. `DurableProfileStore.fork(beforeUser:)` also runs a full `applicationLoad` just to count user messages.

- Add `forkPoint(reference, turnID)` in `presentation.ts`. It scans newest-first to the user turn's entry and returns the entry before it. `fork(beforeTurn:)` replaces `fork(beforeUser:)`.
- Branch, rerun and edit cut at the loaded turn, and storage forks at its entry. The new chat opens paged.
- Export streams from storage through `repository.export(reference)`. `ConversationPackageDocument` uses `exportTranscript`.
- `loadForClient` returns the latest page, and client reads page on demand.
- Copy and private-data continuations keep the full load.

No storage change.

## 2. Incremental save

JS `save()` scans the ledger newest-first for each changed turn ID through `storedTurns()`, then compares canonical JSON.

- `ConversationSaveRequest.Payload.conversation(state)` becomes `.turns(meta, changed: [Turn])`. `Conversation` tracks dirty turn IDs and the canonical size of each saved turn, and applies the running-turn rule: save again once the size has doubled, and always save a finished turn.
- JS appends the given turns without reading the ledger and takes the read-state entry from `tx.latestEntryId`.

## 3. Memory bounds

- `deselect()` trims the conversation to its newest page and sets history to `.partial`, so resident conversations hold one page each.
- `TranscriptWindow.reconcile` moves its lower bound up once the tail grows past `2 × batchSize` while pinned to the bottom. It currently shrinks only after a send.

## 4. One copy per turn

Each page is still rebuilt by `DurableConversationProjection`, which joins presentation copies to Pi entries by text and timestamps. The paging cursor works around this with `deferred` IDs and 60 s timestamp slack.

- `ox.native.presentation` data becomes `{ turn, entries: { first, last } }`. `DurableAgentHost` keeps the Pi entry `id` from `message_end` and `tool_execution_end`. A user turn covers its user message entry. An agent turn covers its assistant and tool-result entries.
- Transcript order is the order of `entries.first`, and the latest copy of a turn ID wins. Restored turns keep their stored IDs.
- Model entries newer than the highest `entries.last` are projected with today's matching, limited to those entries.
- Legacy chats get one full pass on their first open, which appends `ox.native.coverage` `{ through, turns: [{ id, copy, first, last }] }`. Coverage is immutable. A gap written later by an older build gets its own pass.
- `historyPage` collects the latest copy per turn ID until the page holds at least 16 blocks and 256 KB, ending on a user turn. The cursor becomes an `EntryId`, and `PartialHistory.older` becomes typed.
- `prepareConversation` skips the legacy decode scan once a stamped copy or coverage entry exists.

Compatibility: `entries` is additive next to `data.turn`, and `ox.native.coverage` is a new entry kind. Predecessor readers decode only `data.turn` and must ignore coverage. Verify with storage before/after fixtures, a predecessor read check, and export/import. Before stamping, run a parity check: for every finished turn in the benchmark and exported chats, the latest copy must equal today's projected turn apart from IDs.

## Order and measurement

Do 1, 2, 3, then 4. Re-run the benchmark after each step on ox-1 with Debug and Mock, using the 1,000-turn chat `…0111` and the `…0427` baseline. Record open, hydrate, memory on open, bytes per save, save CPU, tool-turn latency and branch/export time.

## Open questions

- Can a queued or steered user message land inside a running agent turn's range? If so, `entries` needs a list rather than bounds.
- Once copies name their entries, could they drop tool results that the model entries already hold, roughly halving storage?
- Should the page budget scale with device memory?
