# ADR-0077: CJK Bigram Search Projections for Messages & Claims

- **Status**: Accepted and implemented (2026-12-23)
- **Date**: 2026-12-23
- **Domains**: DB / Steward / Interaction / Backup / Docs / Testing
- **Related**: ADR-0001, ADR-0070 (probe A), ADR-0074, ADR-0069

## Context

`messages_fts` and `claims_fts` (migration `0001`) use FTS5's `unicode61` tokenizer. It treats a continuous Han run as one token, so unspaced Chinese queries (for example `京都三日`) do not match, and `interaction/message-recall.ts` frequently fell back to a full-table `LIKE` scan. ADR-0070 probe A found a pure CJK-bigram FTS projection sufficient without a vector store. Migration files are immutable, so the fix must be a new forward-only migration and must keep existing message/claim write paths, backup/restore, and Day-0 reset synchronized.

## Decision

### 1. Derived projection tables (migration `0043_cjk_search_index.sql`)

- `messages_search_fts(message_id UNINDEXED, thread_id UNINDEXED, body_text, unigrams)` and `claims_search_fts(claim_id UNINDEXED, body_text, unigrams)` use FTS5 `unicode61` over pre-tokenized text. The legacy `messages_fts`/`claims_fts` tables are retained and still maintained by existing writers, but recall/search queries no longer read them.
- `search_index_pending(entity_kind, entity_id)` (STRICT, WITHOUT ROWID) is a trigger-maintained dirty queue. Triggers enqueue message ids on `messages` insert / update of `content_json, thread_id, role` / delete, and claim ids on `claims` insert / update of `topic, text, status` / delete. Because queueing happens in the writer's SQLite transaction, every insert/update/delete path stays synchronized without editing each writer.
- Migration `0043` also enqueues all existing `user`/`ailora` messages and active claims for one-time backfill.

### 2. Pure-JS tokenization and query planning (`apps/server/src/db/search-index.ts`)

- Index projection splits text into Han runs and lower-cased letter/number word runs. Each Han run produces overlapping bigrams in `body_text` (a one-character run produces that single token) and every Han character in the separate `unigrams` column; non-Han words keep their original token order, so bigram phrases match contiguous Chinese text. For deliverable-only messages with empty text, titles are extracted from `content_json.blocks` items to preserve the legacy `messages_fts` title coverage.
- Query construction keeps the legacy whitespace-token OR semantics (max 6 tokens for messages/search, 8 for claims), strips punctuation, turns each Han run into a phrase of bigram tokens (`京都三日` → `{body_text} : "京都 都三 三日"`), and uses `{unigrams} : "<char>"` for a single-Han-character token. Mixed Chinese/Latin/number tokens preserve adjacency inside one phrase; English/digit/case behavior matches the old `unicode61` behavior.
- `flushSearchIndex(db)` drains the pending queue inside `BEGIN IMMEDIATE` (or the active transaction) at the start of `recallMessages`/`recallClaims`/`/api/search`; `runMigrations` drains it after applying migrations so upgraded databases are backfilled immediately. `rebuildSearchIndex(db)` clears and rebuilds both projections atomically and runs inside backup restore. Day-0 reset and thread/workspace cleanup delete derived rows alongside legacy rows.
- Query contracts are unchanged: `recallMessages` returns the same fields/limit/thread scope and LIKE fallback for punctuation-only queries; `recallClaims` keeps its score order, tier/validity filters, and fallback semantics. LIKE fallback still escapes `\`, `%`, and `_`.

## Consequences

- Chinese continuous phrases and single-character queries hit FTS instead of scanning with `LIKE`; English recall and multi-word OR semantics remain compatible.
- Index size grows roughly with overlapping bigrams for Han text; no new dependency, vector store, or external service is introduced.
- Index updates are eventually applied by `flushSearchIndex` rather than synchronous triggers writing tokenized text (SQLite triggers cannot run the JS tokenizer). Read paths, startup migration, and backup restore all drain the queue before querying; any future writer that reads the projections directly must call `flushSearchIndex` first.
- Single-character queries are intentionally broader (unigram match) than phrase queries; full-text relevance remains deterministic, not semantic.
