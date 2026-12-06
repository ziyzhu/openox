# Conversation search

Status: search shipped; eval, metadata fields and one refactor remain. The agent searches its own past conversations with `ox.conversation.search`, which can return the messages around each hit, instead of relying on compressed memory.

## Shipped

- `ox_conversation_search`, one Ox-owned FTS5 table (trigram, `detail=none`) in `state.sqlite`, built by `ConversationSearch` in `packages/agent/src/profile/conversation-search.ts`. Progress is the highest indexed entry per conversation, read once on open.
- `ox.conversation.search({ purpose, query, conversation?, role?, after?, before?, limit?, context? })` over any saved conversation; `conversation` accepts a UUID or the number under `conversations/`, and `context: true` adds up to three messages before and after each hit. `ox.conversation.read` was folded into it; `turns.jsonl` holds the complete record.
- Prompt rule: search with context, name the source; history outranks `MEMORY.md`; `ox.fs.grep` over `turns.jsonl` is the fallback. `MEMORY.md` guidance asks for a source on each fact.
- Verified on ox-2 (iOS 26.5) against a 1,205-entry Profile: first build 260 ms, reopen 2 ms, append 2–6 ms per turn, search 3–11 ms, `state.sqlite` 20.4 MB to 27.7 MB. FTS5 with trigram is present on iOS 26.5 and iOS 27.0.

## Decisions that differ from the first plan

- Queries use `LIKE` on the trigram index, not `MATCH` with bm25. Every term must appear in the message as a substring, results are newest first, and terms under three characters scan the table. This keeps punctuation, partial words and Chinese working with one query path.
- `detail=none` halves the index (16.9 MB to 6.7 MB on the test Profile); it rules out phrase `MATCH`, which `LIKE` does not need.
- Rows are capped at 32 KiB and tool results at 4 KiB; without the cap one Profile's index was 53 MB against 6 MB with it.

## Remaining

1. Recall eval on a simulator with a real model: a remark in conversation A decides an action in B; a convention learned in A is applied in B; a detail survives compaction. Compare with and without the prompt rule, on a weak and a strong model. Needs authorization to spend on a provider.
2. `conversation.json` fields `firstUserMessage`, `lastUserMessage`, `activeFrom`, `activeTo`, `turnCount`, so a listing helps pick a conversation before searching.
3. Lift the commit-watching loop shared by `ConversationIndexer` and `ConversationSearch` into one helper.
4. Measure on a 1,000-conversation Profile; move the index to its own file only if growth or turn latency is a measured problem. The verified Profile already runs in `DELETE` journal mode.

Open questions: whether remote agents (`ox agent serve`) get the same functions, and whether ranking by relevance is worth a second query path.
