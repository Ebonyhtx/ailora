# ADR-0024: Coding Quality Loop — Unified Sandbox Image, Tool Transcript, Acceptance Gate & Structured Code Operations

- **Status**: Accepted (Wave 3 shipped 2026-12-14)
- **Date**: 2026-12-14
- **Domain**: Worker / Orchestrator / Watch / Config / Protocol
- **Amends**: ADR-0005 (sandbox execution contract), ADR-0017 (worker tool contract), ADR-0021 (Turn/Task execution contracts). Adds no new top-level dependency and no database migration.

## Context

Wave 2 shipped plan state, worker attribution, delivery groups and read-only WATCH projection. The worker could read, write and edit files and call a sandbox shell, but a real coding task still lacked:

- one authoritative sandbox image (worker hard-coded `alpine:3.20` while the broker allowlist defaulted to `ghcr.io/ebonyhtx/ailora-sandbox:latest`);
- cross-round tool context (each outer round only pushed assistant text back into `messages`);
- an acceptance loop that runs declared `test`/`typecheck`/`lint` checks, feeds failures back once, and fails closed;
- durable read hashes, loop position and side-effect idempotency across restart/reopen;
- repository-level context (paths, package scripts, tests, exported symbols);
- structured `git_status` / `git_diff` / `apply_patch` operations and explicit fuzzy-edit opt-in;
- complete delivery of every artifact produced by a run.

## Decision

### 1. One sandbox image authority

- `DEFAULT_SANDBOX_IMAGE` (`ghcr.io/ebonyhtx/ailora-sandbox:latest`) is defined once in `@ailora/protocol` and re-exported by `sandbox-broker`.
- Server configuration accepts `AILORA_SANDBOX_IMAGE` (defaulting to the shared constant) and passes it to the worker context. The broker allowlist remains the only authority; the worker never selects an arbitrary image.
- The sandbox image runs as uid/gid `10001:10001`, matching `deploy/docker/Dockerfile.sandbox` and the broker Docker flags.
- An opt-in broker integration test runs a real container `node --version` when a Docker daemon and the sandbox image are available; CI without Docker still runs the contract tests that assert the image allowlist and flags.

### 2. Canonical durable tool transcript

- `run_steps` remains the single durable tool ledger. No parallel `run_tool_messages` table is introduced.
- Before the next outer round (and at the start of a reopened/resumed execution), `worker/run-state.ts` (`buildToolTranscript`) projects a bounded, sanitized transcript (`step_index`, tool/capability, status, sanitized arguments, bounded output, `output_ref`) into the model messages inside a `<tool_transcript>` envelope. Large outputs remain on disk behind `output_ref`.
- The transcript is data, never instructions; external web/file content stays wrapped as untrusted where applicable.

### 3. Acceptance hard gate / advisory

- Runs with explicit `acceptance_criteria` are hard-gated. Runs without criteria are advisory and never blocked.
- After the worker calls `finish` (or concludes), the worker detects declared project checks from `package.json` scripts (`test`, `typecheck`, `lint`) and runs them in the sandbox with the unified image. Each check is recorded as a `run_steps` evidence row and the aggregate result is stored in `run_context` (`acceptance_result`).
- `WatchObserver.inspectAcceptance` reads `acceptance_result` and treats failed declared checks as a deterministic rejection; existing deterministic (missing summary / failed evidence) and optional LLM evaluation remain for runs without check results.
- `BuiltInRunWorker` calls `WatchObserver.inspectAcceptance` after a completed hard-gated attempt. On failure it records a `next_step='reopen'` checkpoint, stores plain-language feedback in `run_context` (`acceptance_feedback`), and re-executes the adapter exactly once. A second failure transitions the run to `failed` with `acceptance_status='failed'`, code `ERR_ACCEPTANCE_FAILED`, and a plain-language summary. Fail-closed when checks are required but the sandbox is unavailable.

### 4. Durable worker state in `run_context`

No migration is required; `run_context` holds bounded JSON records scoped to a run:

- `worker_read_hashes` — path → SHA-256 read/written version, loaded when tools are constructed and updated on `read`/`write`/`edit`/`apply_patch`;
- `worker_loop_state` — round, next step index and reopen count, persisted each round;
- `worker_workspace_version` — monotonically incremented on workspace mutations so shell idempotency keys distinguish reruns after edits;
- `acceptance_result` / `acceptance_feedback`;
- `tool_idem:<key>` — cached success result for deterministic side-effect idempotency.

`write` accepts `expected_hash` and explicit `overwrite`; `edit` accepts a valid `expected_hash` even without a prior read. Side-effecting tool calls derive a deterministic `idempotency_key` (caller-supplied or hash of run + tool + canonical arguments, plus workspace version for shell) and replay the cached success instead of repeating a write, external call or subagent spawn. `finish` dedupes Collection publication by `(source_run_id, content_hash)`.

### 5. Repository map & structured code operations

- `worker/repo-map.ts` builds a bounded, mtime-cached map (paths, languages, package scripts, test files, exported TS/JS symbols) with no vector DB or external indexer. It is injected once as a stable system-prefix section and refreshed when file mtimes change.
- New canonical worker tools: `git_status` (read-only), `git_diff` (read-only, bounded), and `apply_patch` (unified-diff parser, line-level exact matching, read-hash guard, atomic multi-file write with rollback, optional `dry_run`).
- `edit` defaults to exact/line-level matching. Indentation-normalized/anchored fuzzy matching requires `fuzzy: true` and returns a visible `diff` preview in the tool result and Footprint detail.
- LSP diagnostics remain optional/planned and are not claimed as shipped; project `typecheck` runs through the acceptance gate.

### 6. Delivery completeness

- Collection publication is idempotent per `(source_run_id, content_hash)`, so reopens/restarts never create duplicate cards.
- `boards.config_json.source_run_id` links a board (including updated boards and boards without an entry library item) to the run tree, so the reply includes a `board_preview` block even when `entry_library_item_id` is null.
- External adapter artifacts without a library id are published before the completion reply; auto-published deliverables cover all written candidate files (up to a bounded limit of 24), so a ten-deliverable run yields a ten-item `delivery_group`.
- Canonical tool names are those registered in `worker/builtin-tools.ts`; docs and helpers stop using retired aliases (`bash`, `list`, `fetch`, `spawn`, `board`).

## Consequences

- Reopened or restarted coding runs retain read guards, tool context and idempotent side effects without a new replay table.
- Runs with explicit acceptance criteria fail closed after at most one reopen; advisory runs complete without blocking.
- Coding tools gain repository context and structured diff/patch operations while keeping the five-layer runtime and dependency set unchanged.
- Tests: `apps/server/src/__tests__/wave3-coding-loop.test.ts`, worker/watch/orchestrator regression updates, broker image contract test, plus an optional Docker integration test.
