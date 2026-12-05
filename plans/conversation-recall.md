# Conversation recall

Status: not started. Let the agent search its own past conversations and read exact turns instead of relying on compressed memory. Based on [The bitter lesson for agent memory](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory): agentic search over an immutable event log matched or beat specialised memory systems, scaled with model capability, and made sleep-time consolidation unnecessary on frontier models.

## Problem

| Layer | Today | Gap |
|---|---|---|
| Hot cache | `MEMORY.md`, frozen snapshot in the prompt | facts have no source, so they cannot be verified or invalidated |
| Index | `conversation.json` metadata | weak scent: no first/last user message, active range, or turn count |
| Event log | `conversations/<id>/turns.jsonl`, lossless, read-only | reachable only through `ox.fs.grep`: regex, unranked, paginated byte budgets |
| Discovery | none | no prompt tells the agent to recall from history |
| Compaction | `pi.compaction` summary | the agent is not told the exact earlier turns remain readable |

## Goal

- The agent searches past conversations before claiming ignorance about past work, preferences, or decisions, and cites what it found.
- `MEMORY.md` holds only facts most conversations need, each pointing to its source entry.
- One new function, `ox.conversation.search`, returns ranked hits over user and assistant text.
- Exact reads keep using `ox.fs.read` on `turns.jsonl`.

Non-goals: a new namespace, raw SQL for the agent, dreaming or wiki consolidation, LLM-written summaries, embeddings.

## Storage ownership

`state.sqlite` is opened by OpenOx (`DurableDatabase.swift`). pi-durable owns its schema and migrations; OpenOx owns `ox_*` tables and `ox.*` entry and document kinds.

```diff
  state.sqlite                         file and connection: OpenOx
  ├─ durable_schema, durable_metadata, record_ids        pi
  ├─ conversations, tasks, submissions                   pi
  ├─ entries                           schema pi; rows pi.* and ox.native.*
  ├─ documents, document_revisions     schema pi; rows pi.* and ox.*
  ├─ ox_blobs, ox_blob_chunks          OpenOx
+ └─ ox_conversation_fts               OpenOx
```

Rules for the new table:

- `CREATE VIRTUAL TABLE IF NOT EXISTS`, like `ox_blobs`; no version, no meta table. It is derived and may be dropped and rebuilt at any time. A future format change renames the table and drops the old one.
- Fill it from the harness API (`observeCommits`, `conversation.entries()`), never by SQL over pi tables, so pi's record layout stays private.
- Write outside pi transactions; the index may lag and is repaired lazily.
- Reference hits by pi `EntryId`.

```sql
CREATE VIRTUAL TABLE IF NOT EXISTS ox_conversation_fts USING fts5(
  text, conversation_id UNINDEXED, entry_id UNINDEXED, role UNINDEXED, at UNINDEXED
);
```

## Interface

```diff
  ox.conversation
~   namespace  "Search past conversations, delegate work to child conversations, delete …"
+   search({ purpose, query, conversation?, since?, until?, limit? })
+     → [{ conversationId, entryId, line, at, role, snippet }]
    read / wait / children / start / send / stop   unchanged, child-only
    delete / rename / model / setModel             unchanged
```

`line` is the 1-based line of the entry in `conversations/<id>/turns.jsonl`, computed at query time, so the follow-up is `ox.fs.read({ path, offset: line - k, limit })`.

Call stack:

```text
agent JS ox.conversation.search
  → OxConversations shim → ConversationFunctions.searchConversations (Swift, tracked)
    → agent bridge conversationSearch → ConversationSearchIndexer.search
      → FTS5 MATCH … ORDER BY rank
agent JS ox.fs.read conversations/<id>/turns.jsonl   (existing)
```

## Steps

1. Prompts, memory guidance, eval
   - `core/prompts.ts`: recall rule — for past work, preferences, or decisions, search then read before answering; cite `(conv <id> entry <id>)`.
   - `core/ox-prompts.ts`: precedence — current request > fresh history evidence > `MEMORY.md` snapshot.
   - `functions/fs/guidance.ts`, `skills/onboard/references/import-memory.md`: keep only facts most conversations need, each with a source suffix; replace facts that history contradicts.
   - Recall eval: remark in conversation A drives behaviour in B; schema-change transfer; with and without the recall rule × weak and strong model.
2. Search
   - `profile/conversation-search.ts`: `ConversationSearchIndexer`, shaped like `ConversationIndexer` — commits mark conversations dirty and append to FTS; lazy full build on first search; lazy per-conversation catch-up by comparing indexed entries with history; structured logs for rows indexed, build ms, query ms, failures.
   - `profile/conversation-index.ts`: export shared entry helpers.
   - `adapters/ios/agent.ts`: `conversationSearch(query, filters)` bridge.
   - Swift: contract and shim in `OxConversations.swift`, tracked handler in `ConversationFunctions.swift`, action name in `Actions.swift`, regenerate `ModelGuidance.generated.swift`.
   - `functions/conversation/guidance.ts`: namespace wording and `search` guidance.
3. Scent and compaction
   - `profile/filesystem.ts`: derived `conversation.json` fields `firstUserMessage`, `lastUserMessage`, `activeFrom`, `activeTo`, `turnCount`.
   - `adapters/ios/agent.ts`: after a compaction, state that earlier turns remain readable in `turns.jsonl`.

Run the recall eval after each step before starting the next.

## Compatibility

```diff
  Endpoints
+ ox.conversation.search                     additive
  ox.conversation.* (others), ox.fs.*        unchanged
~ conversations/<id>/conversation.json       + optional fields
  conversations/<id>/turns.jsonl             unchanged

  On-device storage
+ state.sqlite: ox_conversation_fts          derived; ignored by older apps
  pi-durable tables and migrations           untouched
  MEMORY.md                                  same format; optional source suffixes
```

## Open checks

- FTS5 is compiled into the SQLite used by `sqlite3_open_v2` (`PRAGMA compile_options` on a simulator).
- Computing `line` for a hit stays cheap for long conversations.
- Indexing cost on first build for large Profiles, and whether it should run in the background.
