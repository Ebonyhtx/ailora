# ADR-0071 · Standardized External Worker Runtime & Outbound Runner (ACP / A2A)

- **Status**: Accepted and implemented (2026-12-21, Phase 5).
- **Scope**: Protocol / DB / Orchestrator / Worker / Approval / Capabilities / Interaction / Config / Deploy / Docs / Testing
- **Amends**: ADR-0040/0047/0049/0058/0069 (adds standard ACP/A2A runtime backends and the outbound runner outside the existing two-layer roles; keeps `main`/`worker`/`verifier`, depth 1, clean-room acceptance, sole `main` presentation, vault and approval red lines unchanged). ADR-0058 adapter registry remains for built-in vs historical metadata; no second ACP scheduler is introduced.
- **Related**: ADR-0072 (Goal workspace CAS boundary for authorized write-back), ADR-0066 (deployment/network), ADR-0068 (health/restore-drill).

---

## 1. Context & Goals

Phase 4 finished the shared hidden workspace substrate and the clean-room acceptance pipeline. Phase 5 lets the user delegate worker tasks to **external Agent runtimes** without letting external CLIs or remote services bypass Ailora's role boundaries, approval red lines, or acceptance/evidence pipeline.

Goals:

1. One `WorkerRuntime` abstraction with three backends for **new** runs: `BuiltinWorkerBackend`, `AcpWorkerBackend`, `A2aWorkerBackend`.
2. A lightweight outbound-only local daemon `ailora-runner` that schedules locally logged-in coding agents over ACP JSON-RPC without exposing any inbound port and without uploading local credentials.
3. A2A as a formally in-scope backend (Agent Card discovery, task lifecycle, input-required bridging, SSRF/HTTPS/allowlist guards, untrusted-content wrapping).
4. All external results still pass artifact snapshot → Layer 0 carrier floor → Clean-Room Evaluator (when routed) → human gate → sole `main` presentation. External terminal noise is never shown to the user.
5. Keep existing `runs.worker_adapter` historical values readable; add `'a2a'` and optional `runs.runner_device_id`; backups exclude runner tokens and force re-pairing after restore/Day-0.

## 2. Decisions

### 2.1 WorkerRuntime abstraction

Protocol contract `packages/protocol/src/worker-runtime.ts` provides:

- `WorkerRuntime` lifecycle (`worker/runtime.ts`: `subscribe`, `emit`, `spawn`, `execute`, `cancel`, `kill`, steering hook), `WorkerRuntimeBackend` (`kind`, `runtimeKind`, `describeCapabilities`, `execute`), and a registry with exact lookup only (a missing external runtime never silently falls back to builtin).
- Shared `AgentProfileCard` (profile id, runtime kind `builtin|acp|a2a`, capabilities, tool families, workspace requirements, health/online, local-only hints) and `WorkerRuntimeEvent` (progress/update, permission request, artifact manifest, completion/failure, cancellation).
- `RunnerProtocol` Zod discriminated union with explicit `protocol_version` (`1.0`), `dispatch_id` idempotency key, replay protection, bounded payload sizes, heartbeats, and typed permission/cancel/kill messages.
- `runs` keeps `agent_role='worker'` and depth 1. `main` still selects/dispatches through `delegate_worker`; external runtimes are execution backends under the same task contract, not new conversation roles.

New/updated server paths:

- `worker/runtime.ts`, `worker/builtin-runtime.ts` (wraps existing `BuiltinGeneralWorkerAdapter` without behavior change), `worker/acp-runtime.ts` (outbound runner dispatch), `worker/a2a-runtime.ts`.
- `orchestrator/run-worker.ts` executes new runs through `WorkerRuntimeRegistry`; historical `codex`/`claude_code`/`http_agent` runs fail closed with `historical_adapter_read_only:<kind>` and are retained only for read-only metadata display.
- `delegate_worker` input may carry an optional `target_agent` (user-named agent) and/or `runtime_backend` hint. Selection is deterministic: hard-filter by online/authorized/workspace/capability/profile; an explicitly user-named agent always wins; otherwise `main` chooses from thin `AgentProfileCard`s (not a hidden small-model router). Selection and rejection are audited (`worker.runtime.selected`); failures are structured and never fall back to builtin.

### 2.2 `ailora-runner` (outbound-only local daemon)

New workspace package `services/ailora-runner/` (registered as **19th boundary element**; see §2.7):

- `src/cli.ts` (foreground daemon with safe stderr JSON logs), `src/config.ts` (local config/env: server URL, one-time pairing code, `agent_profiles`, `allowed_workspaces`), `src/connection.ts` (outbound WSS/HTTPS with independent device token, heartbeat, reconnect with backoff, protocol version negotiation, cached completion replay), `src/acp-client.ts` (zero-new-dependency ACP JSON-RPC 2.0 over stdio sessions: initialize, new session, prompt, streamed updates, permission callback, cancel), `src/permissions.ts` (surface permission requests to server and wait for out-of-band decision; timeout/disconnect fail-closed; local pre-authorization only for explicitly configured read-only kinds and never red lines), `src/workspace-guard.ts`, `src/process-tree.ts` (cross-platform process-group / `taskkill /T /F` termination), `src/artifact-upload.ts` (content-addressed upload with SHA-256 manifest, sensitive-file filtering).
- **Workspace guard**: explicit allowlisted local directories only; absolute canonical paths, symlink resolution, reject `/`, drive roots, user home root, `.ssh`, `.aws`, `.gnupg`, credential directories, and traversal escapes. Server-supplied workspace hints can only select within the local allowlist; the local config is the authoritative security boundary. Child CLIs launch with a sanitized allowlisted env (never runner token or unrelated secrets). Out-of-scope requests fail closed and are audited locally; server records the rejection.
- **Credential zero-upload**: runner launches locally installed CLIs using their existing local login state; it never reads/uploads credential files, OAuth tokens, environment secrets, or local auth stores into server payloads, DB, logs, or artifacts. `.env`, keys, `id_rsa`, credentialed directories and symlink escapes are filtered from artifact scans. Server DB/logs/network payload assertions prove no credential fields; runner config/state stores only the device token (owner-only file permissions) and non-secret profile metadata.
- **No inbound listener**: only outbound TLS connection to the configured Ailora server. One-time pairing code (256-bit entropy, domain-separated SHA-256 hash stored server-side, short TTL, single use) exchanges for a random 256-bit `arn_` device token; tokens are stored hashed on server, shown once, revocable immediately. Pairing redemption uses an atomic conditional update inside `BEGIN IMMEDIATE`. Revocation closes the socket, cancels active dispatches, and kills the process tree.
- **Compliance note**: single-user local automation only; README/docs state users must follow each vendor's terms for automated/local invocation; no multi-user resale/proxy.

### 2.3 Runner registry, pairing and routes

- `apps/server/src/orchestrator/runner-registry.ts`: online runner/profile/workspace state, dispatch ownership, heartbeat timeout, reconnect recovery (deterministic `dispatch_id` `dsp_<20hex>` prevents double submission; reconnect grace replays the same dispatch, grace expiry records lost cancel), permission request bridging, cancel/kill/revoke, artifact staging with canonical relative path validation, symlink-chain rejection, SHA-256/size/count caps, and manifest verification.
- `apps/server/src/interaction/routes/runner-routes.ts`:
  - Public `POST /api/runner/pairing/redeem` (enabled check, IP rate limit, ACP-only profiles, atomic single-use redeem, no-store response, audit).
  - Authenticated `POST /api/runner/pairing-codes`, `GET /api/runner/devices`, `DELETE /api/runner/devices/:id`.
  - Runner WebSocket endpoint `/ws/runner` accepting only Bearer device tokens, with pre-upgrade authentication and per-frame rate limits; Zod validation on every frame, replay/idempotency, audit writes on pair/revoke.
  - Feature is opt-in via config (`AILORA_RUNNER_ENABLED`, disabled by default); production requires an HTTPS public origin.
- Permission callbacks reuse durable `human_checkpoints` + out-of-band `approvals` (no separate permission-request table in `0041`): ACP permission request → pending checkpoint (`runner_permission:<request_id>`) → `main` presents → authenticated decision → runner receives decision; timeout/disconnect fails closed and cancels the task. Local pre-authorization policy may cover only already-approvable scopes; **payments, hard deletes, and external sends/messages remain non-delegable and always require explicit approval/refusal per red lines**, even if the external agent requests them.

### 2.4 A2A backend (formal Phase 5 scope)

- `packages/protocol/src/a2a.ts`: Agent Card schema, task/message/state Zod schemas (`submitted → working → input-required → completed / failed / cancelled`), bounded payloads, allowlist/host constraints.
- `worker/a2a-runtime.ts` (`A2aWorkerBackend`):
  - Agent Card discovery only over HTTPS and only against explicitly configured allowlisted endpoints (`AILORA_A2A_ALLOWED_ENDPOINTS`, disabled by default, never auto-discover arbitrary hosts).
  - API requests go through `capabilities/outbound-guard.ts` (`OutboundHttpGuard`), the narrow interface exposed by `server-capabilities` that internally reuses `validateOutboundUrl` from `server-vault` (keeping `server-worker → server-vault` forbidden): post-DNS private IP, IPv6 link-local, loopback, cloud metadata, redirects/DNS rebinding blocked; pinned validated peer; no ambient proxying; response byte caps/timeouts; optional `cred://` injection only inside the guard. `server-worker` does not import `server-vault`.
  - State mapping: `submitted/working` → run progress, `input-required` → `awaiting_user`/`human_checkpoints` presented via `main` with red-line warning, `completed/failed/cancelled` → handoff/acceptance inputs; timeouts/disconnects fail closed and propagate cancel.
  - All remote text/artifact lists/descriptions are wrapped as untrusted data via `packages/protocol/src/untrusted-content.ts`, frozen as SHA-256 artifacts, and passed through Layer 0 → Clean-Room Evaluator → `main`; remote raw prose never becomes a user-visible reply.
  - A2A runs have `worker_adapter='a2a'`, `runner_device_id=NULL`; successes/failures write `run_context.runtime_billing = external_unmetered` plus audit `worker.runtime.external_unmetered` (never a fake verified `$0` `model_usage` row).
  - Remote payment/hard-delete/external-send requests can only enter the same approval/refusal path; A2A invocation never executes them directly.

### 2.5 Legacy `external-adapters.ts` absorption

- `worker/external-adapters.ts` no longer dispatches **new** runs and main.ts never registers it. `ExternalCliWorkerAdapter` (`codex`/`claude_code`/`acp`) is retained only for read-only metadata normalization/display of historical `runs.worker_adapter` values; no new per-vendor parser/flag branch is added.
- Existing historical `http_agent` rows stay readable; new remote agent execution uses `A2aWorkerBackend`. No two ACP schedulers coexist.
- Built-in worker remains the default backend (`worker_adapter='builtin'`); all role boundaries and clean-room acceptance remain shared.

### 2.6 Data layer (migration `0041`)

`0041_runner_devices.sql`:

- Adds `runner_devices` and `runner_pairing_codes` STRICT tables:
  - `runner_devices(id PK, display_name, token_hash UNIQUE, profiles_json array-valid, allowed_workspaces_json array-valid, capabilities_json object-valid, paired_at, last_seen_at, revoked_at, created_at)`.
  - `runner_pairing_codes(code_hash PK, expires_at, used_at, created_by_device_id, created_at)`.
  - No `runner_permission_requests` table (reuses `human_checkpoints`/`approvals`).
- Rebuilds `runs` with `@requires-foreign-keys-off`, preserving rowids/all 45 existing columns/defaults/CHECKs/rows:
  - `worker_adapter` CHECK adds `'a2a'` and keeps `builtin|codex|claude_code|acp|http_agent` for historical rows.
  - Appends nullable `runner_device_id REFERENCES runner_devices(id) ON DELETE SET NULL`.
  - Explicitly drops/recreates `v_active_runs` with the exact 19-column shape, recreates all five existing `runs` indexes plus `idx_runs_runner_device`, and asserts `v_run_cost`, audit/episode triggers, indexes, views, columns, row/rowid preservation, empty `foreign_key_check`, and `integrity_check`.
- **Backup / restore / Day-0**:
  - Backup snapshots do not include `runner_devices` (notably `token_hash`) or `runner_pairing_codes` (notably `code_hash`), including the optional `VACUUM INTO` binary SQLite snapshot which is sanitized after dump.
  - Restore clears existing runner device/pairing rows and forces every runner to re-pair with a new code; old tokens become invalid and live sockets are revoked. Before deleting `runner_devices`, restore explicitly runs `UPDATE runs SET runner_device_id = NULL WHERE runner_device_id IS NOT NULL` (even though FK is `ON DELETE SET NULL`), then clears runner tables; historical runs remain.
  - Day-0 reset follows the same NULL-then-delete order and revokes live runner connections.
- Covered by `apps/server/src/__tests__/phase5-migration.test.ts` and `phase5-runner-store-backup.test.ts`.

### 2.7 Boundary matrix (19 elements) & package plumbing

- Added to `scripts/boundary-matrix.mjs`:
  ```js
  {
    type: 'ailora-runner',
    pattern: 'services/ailora-runner/src/**',
    allow: ['ailora-runner', 'protocol'],
  }
  ```
  Boundary coverage is **19 elements**. `eslint.config.mjs` derives elements from the matrix; `scripts/check-boundaries.mjs` self-tests the runner element (allowed protocol import and forbidden server import). `pnpm-workspace.yaml` already includes `services/*`; `services/ailora-runner` has build/typecheck/test/start scripts and a pnpm workspace lock entry.
- Dependency direction: `ailora-runner` imports only `@ailora/protocol` contracts (Runner/A2A schemas); it never imports server code. `server-interaction`/`server-orchestrator`/`server-worker` do not import runner implementation; they consume `@ailora/protocol` schemas over the network channel.

### 2.8 UI / interaction

- No new top-level pages or ribbon entries. Runner device/pairing/revocation management lives under Settings → `设备与备份` (new section inside `DeviceDataSection`), with explicit one-time pairing code, runner CLI config hint, online/offline status, profile/workspace counts, last seen and two-step revoke; disabled feature shows honest unavailable copy.
- Runtime/profile selection is presented through existing `delegate_worker`/task flow; user-named agent wins. External/ACP/A2A progress remains ordinary `足迹`/`进度` states; permission callbacks reuse existing `请示`/checkpoint cards; `main` remains sole presentation exit.
- Honest unavailable states: offline runner, no matching profile, unsupported CLI, A2A policy disabled, or revoked device return structured failures, never silent fallback to builtin or raw errors.

### 2.9 Tests, fixtures & Probe D②

**Deterministic fixtures (CI, no vendor CLIs/credentials):**

- `services/ailora-runner/test-fixtures/fake-acp-agent.mjs`: minimal ACP JSON-RPC 2.0 stdio agent (initialize, new session, prompt, streamed updates, permission request, write/credential-lookalike/symlink scenarios, cancel, child process tree, env probe, exit).
- `services/ailora-runner/test-fixtures/fake-a2a-server.mjs`: minimal local HTTPS A2A server (Agent Card, task submit, working/input-required, user-input resume, completed/failed/cancel, redirect hook, ephemeral test cert generated at runtime; no committed private key).

**Integration coverage:**

- Full ACP flow: runner package tests (`runner-core.test.ts`, `runner-connection.test.ts`) + server tests (`phase5-acp-backend.test.ts`, `phase5-runner-registry.test.ts`) cover pairing, registration, dispatch, streaming updates, permission callback → durable checkpoint → resume, artifact upload/staging/materialization, symlink/traversal/size/SHA checks, disconnect/reconnect idempotency, revocation/kill process tree, and credential zero-upload/redaction.
- A2A flow (`phase5-a2a.test.ts`, `phase5-outbound-guard.test.ts`): Card discovery → submit → working → input-required checkpoint with red-line warning → resume same task → completed artifact, untrusted wrapping, `external_unmetered`, no `model_usage`; negatives for non-HTTPS/allowlist/credentials/query, private DNS/IP literals, redirects, response caps, timeouts/cancel, verifier role rejection.
- Disconnect/reconnect idempotency and revoke: `phase5-runner-registry.test.ts` + `runner-connection.test.ts` (same dispatch id replay, cached completion replay, lost cancel replay, process-tree kill).
- Workspace guard: `runner-core.test.ts` (filesystem roots, user-home, sensitive directories, traversal, symlinks, sensitive artifacts), `runner-connection.test.ts` (server-supplied out-of-allowlist rejection), `phase5-acp-backend.test.ts` (unsafe workspace symlink fail closed).
- Backup/restore/Day-0: `phase5-runner-store-backup.test.ts` (token/code hash-only storage, JSON + binary snapshot exclusion, forced re-pair, explicit unlink ordering, live socket revocation) and `phase5-migration.test.ts`.
- Red-line negatives: `runner-core.test.ts` classifier + `runner-connection.test.ts` red-line permission round trip + `phase5-acp-backend.test.ts` durable red-line checkpoint; existing approval/human-gate/acceptance suites remain green.
- Migration `0041` tests live in `apps/server/src/__tests__/phase5-migration.test.ts`.

**Probe D② (credential-free inventory):**

1. Inventory locally installed target CLIs on Windows/WSL using only `command -v`/`--version` (no auth export, no credential file reads); record binary availability/version in local gitignored probe notes (never tracked, never CI, no credential upload).
2. Confirm whether each candidate natively speaks ACP JSON-RPC or needs a thin wrapper; verify against the local `fake-acp-agent` harness first.
3. Real logged-in CLI smoke is opt-in only after explicit user consent; never a CI dependency.

## 3. Rollback

- New package is an independent process: stopping/uninstalling `ailora-runner` and disabling runner routes/A2A backend returns server behavior to builtin-only; builtin remains the default.
- `0041` adds tables and rebuilds `runs` (forward-only; old binaries reject `worker_adapter='a2a'`). Rollback to the Phase 4 binary requires stopping new run creation and restoring the pre-Phase 5 backup; existing external run records remain read-only audit.
- Revoking/deleting runner devices invalidates old tokens immediately. Restored backups never carry runner tokens/pairing codes; users re-pair with a fresh one-time code.

## 4. Confirmed implementation decisions

1. `0041_runner_devices.sql` schema/view/index/CHECK shape implemented as approved (46 runs columns, `a2a`/legacy CHECKs, `runner_device_id` FK `ON DELETE SET NULL`, 19-column `v_active_runs`, six `runs` indexes, runner tables STRICT, no `runner_permission_requests`).
2. `services/ailora-runner` registered as the 19th boundary element with `allow: ['ailora-runner','protocol']`; boundary self-tests synced.
3. ACP uses a minimal JSON-RPC 2.0 implementation with no new official SDK dependency; only `ws`/`zod` dependencies added for the runner package.
4. Probe D② is credential-free only; any real CLI smoke requires explicit user consent.
5. UI surface is confined to Settings → `设备与备份`; no new top-level or ribbon entries.
