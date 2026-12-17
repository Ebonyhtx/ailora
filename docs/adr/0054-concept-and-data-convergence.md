# ADR-0054 · Concept and Data Convergence (Phase 3)

- **Status**: Accepted and implemented (2026-12-17)
- **Scope**: Protocol / DB / Orchestrator / Steward / Interaction / Web UI / Docs / Testing
- **Related**: ADR-0012 (boards), ADR-0022 (memory/steward), ADR-0033 (board bridge), ADR-0038 (attention budget — budget precedence amended here), ADR-0053 (authorization)

## 1. Decision

### 1.1 Boards converge on `html_app` and drop dead declarations (C4)

- `BoardManifestSchema` and `docs/schemas/board.schema.json` no longer declare client-side
  `data_bindings` or `allowed_actions`; the sandboxed `BoardBridge` remains the typed action
  surface and the host provides `board_state`.
- Migration `0029_board_kind_and_config_convergence.sql` rebuilds `boards` with
  `CHECK (kind = 'html_app')`, normalizes legacy `gallery`/`collection`/`dashboard`/`note` rows
  to `html_app`, strips dead `data_bindings`/`allowed_actions` keys from persisted
  `config_json`, and preserves rowids/indexes. Backup restore normalizes legacy board kinds
  and strips the same dead keys.
- Board HTML double-storage is retained only as a read fallback for legacy rows and app
  preview metadata; the library file remains the served source for `/api/library/:id/raw`.

### 1.2 Requests, attention and goal projection converge server-side (C5/C6)

- `spark_review` is removed from the writable `AttentionKind` union and web types; legacy DB
  CHECK rows remain read-only compatible and no new rows are written.
- `GET /api/requests` remains the single server-side dedupe/aggregation projection over
  approvals, checkpoints, cards and proposals.
- Goal runtime projection is owned by `GET /api/goals/:id/detail` (`derived_status`,
  `next_run_at`, `current_state`); the duplicate `attention_marker` field and frontend
  `resolveDerivedStatus`/`resolveNextRunAt` fallback projections are deleted.

### 1.3 Memory surface converges (C7/C11)

- The experimental `memory/inbox/*.md` ingestion and `/api/memory/inbox/*` routes were
  retired; pending claims stay out of recall and `/api/memory/claims/:id/explain` remains
  the lineage endpoint.
- `memory/ALIGNMENT.md` (frontmatter content + version) is the sole source of inferred
  alignment; `system_meta.alignment_synthesis_v1` / `alignment_version` are no longer read or
  written, and the settings/chat user edit path snapshots and bumps the file version in place.
- The Markdown projection of memories is written to `memory/memory-projection.md` so it no
  longer collides with the editable `identity_docs.MEMORY.md` card. Identity defaults are
  versioned code templates (`IDENTITY_TEMPLATE_VERSION`).
- Internal naming inside `steward/projector.ts` uses `goalLines` (C9); the outward tool name
  `manage_commitment` and UI `约定` copy remain stable for compatibility.

### 1.4 `system_meta` registry and one budget authority (C10)

- `config/system-meta.ts` is the key registry/helper module for persisted `system_meta`
  keys (`SYSTEM_META_KEYS`, `readSystemMeta`, `writeSystemMeta`, `updateSystemMeta`,
  `parseDailyBudgetDirective`). New code must reference the registry rather than raw literals.
- `ui_prefs_v1.max_proactive_per_day` is the single authoritative daily proactive budget.
  `update_preference` synchronizes an explicit budget directive from `PROACTIVE_PREFERENCES.md`
  into that key inside the same transaction; the Attention Gate no longer parses a second
  budget source. `user_state.interruption_budget_daily` remains legacy storage projected as the
  effective value in `/api/attention/capsule`, never read by runtime budget checks.

## 2. Red lines preserved

No approval/payment/delete/send red line changes; no external content bypass; no new secret
storage; migration `0029` is forward-only and preserves all existing board rows and indexes.

## 3. Tests

- `apps/server/src/__tests__/db.test.ts`: migration `0029` normalizes legacy board kinds and
  strips dead config keys, rejects new non-`html_app` rows.
- `apps/server/src/__tests__/steward.test.ts` / `wave4-steward-lifecycles.test.ts`: alignment
  file single-source version/body, retired inbox endpoints/pending recall exclusion,
  budget directive synchronization, memory projection filename.
- `apps/server/src/__tests__/live-workflows.test.ts`, `worker.test.ts`: board manifest
  contract and KV state operations without dead declarations.
- `apps/web/src/__tests__/web.test.tsx`: goal projection fields/resolve fallback removed.
