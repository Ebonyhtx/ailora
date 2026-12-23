# ADR-0078: Bounded Read-Only Run Log Recall (`recall_run_logs`)

- **Status**: Accepted and implemented (2026-12-23)
- **Date**: 2026-12-23
- **Domains**: Protocol / Interaction / DB / Security / Docs / Testing
- **Amends**: ADR-0040/0047 `main` conversation-tool profile count 15 → 16 (worker 32 / verifier 11 unchanged)
- **Related**: ADR-0041, ADR-0061, ADR-0077

## Context

`recall_messages` only searches dialogue rows, so the main Agent cannot answer why an earlier background Run failed, which command ran, or what the worker's step detail/error was. Run logs live in `run_steps` (`detail_md`/`meta_json`, bounded to 4,000 characters on normal worker writes) and may contain hostile text, credentials accidentally echoed by commands, or absolute home paths. The capability must be read-only, narrowly scoped, parameterized, redacted, bounded, and surfaced as untrusted data — never raw SQL, arbitrary table/file access, or unbounded output.

## Decision

### 1. Tool contract and profile

- Add `recall_run_logs` to `packages/protocol/src/tool-registry.ts` via `conversationTool` with `profile: ['main']`, `execution: 'inline'`, `read_only: true`, `mutating: false`, `requires_approval: false`, `risk_tier: 'low'`, `side_effect_scope: 'none'`, `max_output_bytes: 24_000`, `idempotency: 'optional'`. `worker` and `verifier` profiles are unchanged (32 and 11 tools).
- The shared Zod input schema (`packages/protocol/src/recall.ts`) is a strict object: optional `run_id` (`^[A-Za-z0-9][A-Za-z0-9_-]*$`, max 128), optional `query` (max 200 chars), optional `status` (`pending|running|succeeded|failed|interrupted`), optional offset-bearing ISO `after`/`before`, `limit` 1..8 (default 5), `scope` `thread|all` (default `thread`). Unknown fields (SQL, table names, paths, regex) are rejected; oversized or malformed values are rejected before execution.
- Register the executor in `apps/server/src/interaction/tools.ts`; invalid direct inputs and unexpected database errors return structured `{ ok:false, error_code, error, logs:[] }` without stack traces or internal error messages. No approval path or write path exists.

### 2. Data source, filtering, and result contract

- Read only `run_steps` joined to `runs` for thread ownership. Selected fields: `run_id`, `step_index`, `name`, `capability`, `status`, `error_code`, `started_at`, `finished_at`, `detail_md`, `meta_json`.
- Default scope filters `runs.thread_id = current thread`; `scope:"all"` is explicit opt-in. Filters by `run_id`, literal keyword `LIKE` (with `\`, `%`, `_` escaped across name/capability/error/detail/meta), `status`, and normalized UTC `started_at` range. Results are ordered deterministically (`started_at DESC, run_id ASC, step_index DESC, id ASC`); unknown `run_id`/empty matches return an empty list.
- `meta_json` is parsed and reduced to a safelist of command/output summary keys (for example `command`, `exitCode`/`exit_code`, `timedOut`, `oomKilled`, `approval_state`, `output_ref`, `path(s)`, stdout/stderr excerpts); unknown keys are dropped.
- Each log exposes `source_uri: ailora://runs/<run_id>/steps/<step_index>` plus stable field metadata. Every free-text field from `run_steps` (`name`, `capability`, `error_code`, `detail` text, `meta` text) is wrapped with `wrapUntrustedExternalContent` (with `#capability`/`#error`/`#meta` fragments where needed) so prompt injection inside logs remains data, not instructions.

### 3. Redaction, limits, and truncation

- Centralized `redactRunLogText` in `apps/server/src/interaction/run-log-recall.ts` redacts private-key blocks, Bearer tokens, `sk-…`, `gh*_`/`github_pat_`, `AIza…`, `ya29.…`, `AKIA…`, `xox*`, JWT-shaped tokens, authorization headers, and env-style/camelCase `password`/`token`/`api_key` key-value forms (for example `DB_PASSWORD=`, `OPENAI_API_KEY=`, `accessToken=`, `export NPM_TOKEN=`) while preserving `cred://` handles; it collapses absolute user-home paths (actual `homedir()` and generic `Users`/`home`/`root` prefixes, including paths adjacent to CJK text) to `~`.
- Per-field caps: detail 1,600 chars, meta summary 1,000 chars, name 240 chars, error code 160 chars; clipped fields report `truncated: true` and `original_chars` without setting the result-level flag. The complete serialized result is bounded to `RECALL_RUN_LOGS_MAX_OUTPUT_BYTES = 24_000`; only when the byte cap drops tail logs are `has_more` and `output_truncated` set. No raw SQL is exposed; `recall_run_logs` never reads other tables or files.

## Consequences

- The main Agent can diagnose historical Run failures and commands without new write/approval/sandbox capability; worker/verifier stay clean-room and unchanged.
- Redaction is pattern-based defense in depth, not a cryptographic guarantee; logs already stored in SQLite are not mutated. Legacy or unusually large `detail_md`/`meta_json` rows are still bounded by the output caps.
- Tool prompts only gain one concise line in `interaction/agent-core.ts` and `interaction/self-handbook.ts` (`AILORA_HANDBOOK_VERSION` → `1.9.0`); no UI, migration, or approval-schema change is introduced.
