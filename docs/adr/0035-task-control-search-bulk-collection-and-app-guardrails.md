# ADR-0035: Task Control Clarity, Unified Search, Collection Bulk Actions & Generated-App Guardrails

- **Status**: Accepted (2026-12-15)
- **Date**: 2026-12-15
- **Domain**: Interaction / Orchestrator / Worker / Protocol / Web UI / Testing
- **Amends**: ADR-0021 (task control), ADR-0027 (search/library UI), ADR-0033 (interactive app contract)

## Context

A follow-up UX and runtime review found that most framework ideas were already implemented in
Waves 1–6, but a small set of concrete control-plane and interaction gaps remained:

1. `steer_worker` silently picked the most recently updated run when `run_id` was omitted, even
   when several tasks were active, so ambiguous stop/steer instructions could hit the wrong task.
2. ADR-0021 named pause/resume for Tasks and `ConcurrentRunPool` already had internal
   `interruptRun` / `resumeRun` helpers and a `paused` status, but no Turn tool or public endpoint
   could pause a running task and resume it from its checkpoint.
3. Search returned only remembered claims and chat messages; Collection items, apps/boards and
   Watch goals were not searchable, and message results only jumped to the thread without snippets.
4. The web client had only Escape dismissal shortcuts; there was no quick search, settings, or
   stop-stream keyboard affordance.
5. Collection and Trash had per-item actions and empty-trash only; there was no multi-select bulk
   move-to-trash or bulk restore.
6. Generated interactive apps had DTCG theme injection and null-origin sandboxing, but no board
   HTML byte cap and the interactive-app skill did not state theme/accessibility/icon rules.

## Decision

### 1. Explicit multi-run guard for task control

- When `steer_worker` is called without `run_id` and the current thread has more than one active
  top-level run (`parent_run_id IS NULL`; status `queued`, `running`, `awaiting_approval`, or
  `paused`), the tool does not guess: it returns
  `{ ok: false, ambiguous: true, active_runs: [...] }` and instructs the caller to pass `run_id` or
  ask the user which task they mean. Child subagent runs do not create ambiguity; cancelling a
  parent cascades to its descendants.
- Cancelling/steering a single active run remains seamless without an explicit `run_id`.
- The same guard applies to pause and resume actions.

### 2. Pause/resume task control plane

- `steer_worker.action` expands to `steer | cancel | pause | resume`.
- `pause` transitions a queued/running run to `paused` (via the pool abort controller when active)
  and records a checkpoint so the worker loop can resume. `queued -> paused` is added to the
  allowed run transitions. Pausing an `awaiting_approval` or terminal run is rejected with a clear
  state error.
- `resume` transitions `paused -> running` with the existing `resume_pending` lease and triggers
  the run drain; the worker resumes from persisted loop state/checkpoint without repeating
  idempotent side effects.
- Both built-in ReAct runs and SOP/DAG runs receive the abort signal: SOP step side effects are
  skipped once aborted, the run stays `paused` (never overwritten as `cancelled`/`failed`), and a
  direct SOP execute never silently unpauses a paused run.
- Pause followed immediately by resume while the interrupted executor is still unwinding stays
  race-safe: an executor whose abort signal fired never writes step success, terminal states,
  summaries, or replies (even when the DB row is already `running`/`resume_pending`), and
  `ConcurrentRunPool` frees the slot and nudges the host drain so a fresh executor continues from
  the durable checkpoint.
- Public control endpoints `POST /api/runs/:id/pause` and `POST /api/runs/:id/resume` expose the
  same behavior for authenticated clients. `steer_worker` uses the injected run-control callback
  wired by `main.ts`; if no callback is attached, it falls back to safe state transitions through
  `RunStore`.
- Natural-language stop handling treats explicit pause wording (`暂停`/`先停一下`) as pause when a
  task is active, while `/stop`, `停止`, `取消` remain cancellable stop controls; ambiguous
  multi-task natural-language stop asks the user rather than cancelling all.

### 3. Unified search extension

- `GET /api/search` keeps existing `claims` and `messages` arrays and adds:
  - claims matched on active non-pending tiers only (pending inbox candidates stay hidden until
    confirmed);
  - message `snippet` and `thread_title`, excluding system-only/background content;
  - `library_items` (non-deleted) matched on title/tags, with kind/mime/bytes/timestamps;
  - `boards` (non-deleted) matched on title and config summary;
  - `goals` matched on title/subtitle/status;
  - `workspace_files` bounded filename matches from the user workspace (no file content reading).
- Results are capped per category and escaped for SQL `LIKE`; no raw SQL or hidden internal data is
  exposed.
- `SearchDialog` renders category sections with snippets and lets the user jump to the thread,
  Collection item, board, Watch goal, or file view.

### 4. Desktop keyboard shortcuts

- Add minimal non-invasive desktop shortcuts:
  - `Cmd/Ctrl+K`: open 翻找 (Search)
  - `Cmd/Ctrl+,`: open 设置 (Settings)
  - `Esc`: existing overlay/drawer dismissal; when a reply stream is active and no modal is open,
    stop the active thread stream instead
  - `Cmd/Ctrl+Shift+P`: open the quick file view in Collection (only when not typing in an input)
- Shortcuts ignore editable targets (`input`/`textarea`/`select`/contenteditable) except Escape
  overlay handling; mobile/touch behavior is unchanged. Add a compact shortcut hint in the search
  dialog.

### 5. Collection and Trash bulk actions

- Add authenticated bulk endpoints:
  - `POST /api/library/bulk` with `{ action: 'trash' | 'restore' | 'permanent_delete', board_ids[]?, library_item_ids[]? }`
    (max 100 ids per category), applying the same transaction/event/audit semantics as the
    single-item routes (including `board.updated` tombstones for linked boards removed with a
    library item) and returning per-id outcomes; ids already handled through their linked
    counterpart in the same request count once as success.
  - Existing single-item routes remain supported.
- Collection and Trash UIs gain a multi-select mode with select-all/clear, selected count, and
  bulk move-to-trash/restore/permanent-delete actions guarded by confirmation for permanent delete.
  All actions preserve the 30-day Trash model and update the visible lists optimistically after
  server confirmation.

### 6. Generated app HTML guardrails and skill rules

- A published board HTML document is bounded to a hard 1 MiB (`1,048,576` bytes) limit, enforced
  at publish/verify time with a clear error; oversized documents are rejected instead of being
  stored in SQLite/iframe state.
- `docs/skills/interactive-app/SKILL.md` adds design-system rules: use injected Ailora DTCG CSS
  variables (no hard-coded palette), keep focus-visible states and 4.5:1 text contrast, use inline
  SVG with `currentColor` instead of emoji as UI icons, avoid inline base64 media, and keep
  artifacts self-contained.

## Out of scope for this ADR

- Custom-skill sandbox trial/canary promotion beyond static vetting and load re-vetting.
- Host UI callback for `approval_gated` MCP elicitation (kept fail-closed decline when no callback
  is injected; detail is in `docs/09` Phase 2).
- Goal-level `files/` + `hidden_files/` workspaces, and app-declared actions or scheduled refresh
  (Phase 3 Spaces; tracked in `docs/09`).

## Consequences

- Task control is deterministic under multi-run ambiguity and pause/resume works across process
  restarts via persisted checkpoints.
- Search and Collection become efficient for larger personal libraries without adding a new
  database or external index.
- Generated apps cannot balloon the database or silently ignore the paper-and-ink design system.
- All changes are additive to existing wire contracts and preserve current security/approval
  boundaries.
