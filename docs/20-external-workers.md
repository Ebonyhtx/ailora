# 20 · External Worker Runtimes & Outbound Runner (ADR-0071 / 0084 / 0099 / 0102 / 0103)

This document is the public operator/engineering guide for external worker execution. ADR-0071,
ADR-0084, ADR-0099, ADR-0102, and ADR-0103 are the normative decisions; hard security red lines
remain in `AGENTS.md` and `docs/core/`.

## Overview

New worker Runs execute through one of three `WorkerRuntimeBackend` implementations:

| Backend | `worker_adapter` | Transport / execution | Default |
| :--- | :--- | :--- | :--- |
| `BuiltinWorkerBackend` | `builtin` | Existing in-process Ailora worker | On |
| `AcpWorkerBackend` | `acp` | Outbound local `ailora-runner` daemon (remote machine over WSS **or** same-host `SameHostRunnerManager`) → local ACP JSON-RPC CLI | Auto-enabled on safe transports (`https://`, non-production, or loopback; ADR-0099) once a runner or same-host CLI is paired |
| `A2aWorkerBackend` | `a2a` | Explicit allowlisted HTTPS Agent-to-Agent endpoints | Off until `AILORA_A2A_ALLOWED_ENDPOINTS` is configured |

Historical `runs.worker_adapter` values (`codex`, `claude_code`, `http_agent`) remain readable for
metadata display only. They cannot dispatch new runs (`historical_adapter_read_only:<kind>`) and
never fall back to `builtin`.

All external results still follow the shared subagent contract (ADR-0123): artifact staging validation → explicit `publish(file | app)` / `send_message` handoff into `thread_inbox` → orthogonal human gate (`human_checkpoints` / `approval/`) → sole `main` presentation (clean-room `verifier` and multi-gate acceptance pipelines were excised by ADR-0123).
External terminal noise, raw vendor output and raw remote prose never become user-visible bubbles.

## Configuration

Server environment variables:

- `AILORA_RUNNER_ENABLED`: defaults to **`true` whenever the server transport is safe** (`https://` `AILORA_PUBLIC_ORIGIN`, non-production, or local loopback per ADR-0099), and fails closed if explicitly set `true` on an insecure non-loopback HTTP production origin. Set `false` to disable runner pairing and `/ws/runner`.
- `AILORA_A2A_ALLOWED_ENDPOINTS`: comma-separated explicit HTTPS endpoints without embedded
  credentials/query/fragment. Invalid entries fail config validation; an empty list disables A2A.
- `AILORA_PUBLIC_ORIGIN`: canonical public HTTPS origin used for runner pairing URLs and `wss://`
  endpoints (if sitting behind Cloudflare Zero Trust Access, add bypass rules for
  `/api/runner/pairing/redeem` and `/ws/runner` per ADR-0102 — both authenticate via their own
  cryptographic tokens). Local Windows/WSL dev preview notes are in
  `docs/08-networking-and-deployment.md`.

Runner configuration and CLI usage live in `services/ailora-runner/README.md`. Operators can
manage remote runners and same-host ACP CLIs either under Settings → `设备与备份` → 外部代理（本地运行器）
or conversationally via Ailora's `present(kind: "setup", setup_kind: "external_agent_setup")` (formerly `present_setup_card`, ADR-0103/0123).
Routines and subagent runs can also bind an explicit backend (`worker_adapter` in `RoutineConfig`,
`runtime_backend` in `spawn_subagent`/`manage_schedules`, ADR-0099/0123).

### Same-Host ACP Onboarding (ADR-0099 / ADR-0102)

When ACP-compatible CLIs are installed on the same VPS/host as Ailora, `SameHostRunnerManager`
eliminates manual YAML/terminal setup:

- `GET /api/runner/host-agents` detects installed CLIs, login status, and managed runner state.
- `POST/GET /api/runner/host-agents/:id/install` runs and polls approval-gated 1-click official CLI
  installation into `<dataDir>/host-agent-tools` (closed `KNOWN_EXTERNAL_AGENT_CLIS` catalog,
  `shell: false`).
- `POST /api/runner/host-agents/:id/login/start|submit|cancel` and `GET .../login/status` run an
  interactive in-app headless login flow (`device_code`, `oauth_code_paste`, SSRF-locked
  `oauth_callback_replay`, or Vault-backed `api_key`).
- `GET /api/runner/local-host/status` and `POST /api/runner/local-host/enable|disable` pair, start,
  and stop the managed local `ailora-runner` automatically over loopback/configured origin with
  explicit in-memory `passthrough_env_vars` allowlisting for required runtime vars.

## Runner pairing and lifecycle

1. An authenticated user device creates a one-time pairing code (`POST /api/runner/pairing-codes`).
   Only a domain-separated SHA-256 hash of the 256-bit code is stored, with a short TTL (30–900 s).
2. The runner exchanges the code over HTTPS (`POST /api/runner/pairing/redeem`). Redemption performs
   a conditional update (`used_at IS NULL AND expires_at > now`) inside `BEGIN IMMEDIATE`, so
   concurrent replay cannot mint two devices. ACP-only profile cards are accepted and registered.
3. The server returns a random 256-bit `arn_` device token once; only its SHA-256 hash is persisted.
   The runner saves its token in `state_path` with owner-only permissions and authenticates
   `/ws/runner` with `Authorization: Bearer <token>`.
4. Device presence, profiles and allowed workspaces are updated on `register`/`heartbeat` and shown
   under Settings → `设备与备份`. `allowed_workspaces_json` is a display/routing hint only; the
   local runner config is the authoritative directory security boundary.
5. Revocation (`DELETE /api/runner/devices/:id`) marks the device revoked, sends `revoked`, closes
   the socket with code `4003`, cancels active dispatches, and the runner kills child process trees.

## Dispatch, reconnect & artifacts

- Dispatches use a deterministic id `dsp_<20hex>` derived from `runId`, brief version and repair key.
  Duplicate scheduling joins the in-flight dispatch; cached completion replay avoids a second child.
- On transient disconnect, active dispatches survive for the reconnect grace window. Reconnect
  re-registration resends the same dispatch id; if grace expires the dispatch fails
  `ERR_RUNNER_DISCONNECTED` and a lost-cancel frame is delivered on the next reconnect.
- Runner-uploaded artifacts are validated server-side: strict canonical relative path (no absolute
  paths, backslash, NUL, `.`/`..`, traversal or symlink chains), per-file 2 MiB / total 12 MiB /
  32 artifact limits, base64 + SHA-256 + size + MIME checks, idempotent replay for identical
  content, and manifest equality with declared result artifacts. They land only in the per-run
  isolated staging area (`tasks/<runId>/incoming/<dispatchId>/...`) and are materialized into the
  run task workspace's safe task directory after verification — never directly into a Goal
  workspace. Authorized Goal write-back still goes through `commit_goal_changes` CAS.
- Any path/hash/manifest/extra-artifact violation sends `kill`, records audit
  `runner.artifact.rejected`, and fails the dispatch closed.

## Permission callbacks (ACP) & Autonomous Grants (ADR-0084)

Local ACP `session/request_permission` requests carry structured `context` (canonical absolute
workspace root matching `allowed_workspaces`, typed capability, workspace-relative paths, and typed
protected-action metadata; regex title classifiers were deleted in ADR-0084) and are bridged to the
server as `permission_request` frames.

- **Exact `project` grant auto-approval**: `PermissionEngine` evaluates structured in-workspace
  `runner_file_read` / `runner_file_write` / `runner_command` requests against active `project`
  grants bound to the exact `(runner_device_id, workspace_path)` and covering subpaths. When
  matched, the server replies with `decision_source: 'grant'`; the runner independently verifies
  `runnerAcceptsGrantApproval` locally and rejects any grant-sourced approval outside structured
  in-workspace non-red-line capabilities.
- **Checkpoints & deterministic denials**: Ask-mode requests, unstructured legacy payloads,
  cross-workspace requests, and `inbound_email`-tainted flows never auto-approve and route to
  durable `human_checkpoints` (`runner_permission:<request_id>`) presented by `main`. Policy
  rejections return structured `ERR_POLICY_DENIED` (`reason_code`, `agent_feedback`, `user_summary`)
  without consuming grants. Missing live dispatch on resume fails closed with
  `ERR_RUNNER_DISPATCH_MISSING`; duplicate scheduling re-surfaces the existing checkpoint.
- **Revocation cascade & red lines**: Revoking a runner device (`DELETE /api/runner/devices/:id`)
  atomically revokes its active runner-workspace `project` grants and expires its pending runner
  approvals in the same transaction. Payments, hard deletes, credential access, and external
  sends/messages are never locally pre-authorized and always round-trip for an explicit user
  decision. There is no `runner_permission_requests` table; the existing checkpoint/approval ledger
  stays authoritative.

ACP uses a zero-new-dependency JSON-RPC 2.0 stdio client (initialize → `session/new` →
`session/prompt`, streamed `session/update`, permission callback, `session/cancel`). Child processes
spawn without a shell, with a sanitized allowlisted environment; `fs/read_text_file` and
`fs/write_text_file` are workspace-guarded and terminal capability is disabled on the runner side.

## A2A backend

- Agent Card discovery (`GET <endpoint>/.well-known/agent-card.json`) and JSON-RPC
  `tasks/send` / `tasks/get` / `tasks/cancel` run only against explicit allowlisted HTTPS endpoints
  (normalized; no credentials/query/hash). Card `url` must normalize exactly to the configured
  endpoint. Multi-endpoint configs require explicit `a2a_endpoint` metadata or a matching
  `target_agent`.
- Outbound HTTP goes through `capabilities/outbound-guard.ts` (`OutboundHttpGuard`): HTTPS only,
  DNS-resolved private/loopback/link-local/metadata addresses blocked, pinned validated address
  (single DNS lookup per request), redirects disabled, response byte caps + timeouts, sensitive
  response headers stripped, optional `cred://` injection only inside the server vault boundary.
  `server-worker` does not import `server-vault`.
- Remote `input-required` becomes a durable checkpoint (key `a2a_input:<taskId>:<round>`, or a
  deterministic digest form when the raw key would exceed the schema's 80-character limit) with a
  red-line warning when remote text mentions payment/deletion/external-send terms; resuming sends
  the user's decision input to the same remote task id. Remote summary/evidence text is wrapped
  with `<external_data source="a2a://..." trust="untrusted">` at the runtime boundary; artifacts are
  materialized with canonical, Windows-reserved-name-safe, case-insensitively unique filenames into
  the run task workspace (titles and summaries remain untrusted-wrapped at the `thread_inbox` handoff boundary).
- Remote A2A work has no USD cost data: completion/failure persists
  `run_context.runtime_billing = {"mode":"external_unmetered","backend":"a2a",...}` and audit
  `worker.runtime.external_unmetered`, never a fake verified `$0` `model_usage` row.

## Backup, restore and Day-0

- Backup snapshots (JSON and optional `VACUUM INTO` binary SQLite snapshot) exclude
  `runner_devices` (`token_hash`) and `runner_pairing_codes` (`code_hash`). The binary snapshot is
  sanitized after `VACUUM INTO` with `secure_delete=ON` followed by `VACUUM` so deleted hash bytes
  do not linger in free pages.
- Restore and Day-0 reset revoke live runner connections, explicitly run
  `UPDATE runs SET runner_device_id = NULL WHERE runner_device_id IS NOT NULL` before clearing
  runner tables, and force every runner to re-pair with a fresh one-time code. All old device tokens
  become invalid immediately; historical runs remain readable with `runner_device_id = NULL`.

## Failure codes (selected)

| Code | Meaning |
| :--- | :--- |
| `ERR_RUNNER_DISABLED` | Runner feature/config is off |
| `ERR_RUNNER_UNAVAILABLE` | Device offline or no eligible online runner/profile |
| `ERR_RUNNER_PROFILE_UNAVAILABLE` | Requested profile not registered/unhealthy |
| `ERR_RUNNER_DISPATCH_MISSING` | Permission resume has no live dispatch (restart/grace expiry) |
| `ERR_RUNNER_DISCONNECTED` | Runner dropped past reconnect grace |
| `ERR_RUNNER_ARTIFACT_PATH` / `_INVALID` / `_MISMATCH` / `_DUPLICATE` / `_UNDECLARED` / `_LIMIT` / `_WRITE` | Artifact staging policy rejection |
| `ERR_RUNNER_WORKSPACE_UNSAFE` | Symlink/escape while materializing into run workspace |
| `ERR_AGENT_NOT_FOUND` | No online/eligible profile matches target agent/capability/workspace |
| `ERR_A2A_ENDPOINT_FORBIDDEN` / `ERR_A2A_ENDPOINT_REQUIRED` | Endpoint not allowlisted / ambiguous |
| `ERR_A2A_DISCOVERY` / `ERR_A2A_PROTOCOL` / `ERR_A2A_HTTP` / `ERR_A2A_RPC` / `ERR_A2A_TASK_FAILED` / `ERR_A2A_RESPONSE_TOO_LARGE` | A2A card/task policy failures |
| `ERR_A2A_STATE_MISSING` / `ERR_A2A_STATE_MISMATCH` | Missing/mismatched durable input-required state |
| `ERR_ACP_SPAWN` / `ERR_ACP_RPC` / `ERR_ACP_EXITED` / `ERR_ACP_PROTOCOL` | Local ACP process/RPC failures |
| `ERR_RUNTIME_BACKEND_MISMATCH` | Task metadata backend conflicts with selected runtime |
| `ERR_WORKSPACE_FORBIDDEN` | Runner rejected workspace outside its local allowlist |
| `ERR_SSRF_BLOCKED` | Guard blocked private/non-HTTPS/redirect target |

## Testing

Deterministic fixtures (no vendor CLI or credentials):

- `services/ailora-runner/test-fixtures/fake-acp-agent.mjs`
- `services/ailora-runner/test-fixtures/fake-a2a-server.mjs` (runtime-generated ephemeral test cert)

Coverage lives in `services/ailora-runner/src/__tests__/` and server suites
`phase3-runner-autonomy`, `phase5-migration`, `phase5-runner-store-backup`,
`phase5-runner-registry`, `phase5-acp-backend`, `phase5-a2a`, `phase5-outbound-guard`,
`phase5-runtime-selection`, plus same-host runner & onboarding route tests; UI coverage lives in
`apps/web/src/__tests__/phase5-ui.test.tsx`. Real logged-in CLI smoke tests are opt-in only after
explicit user consent, never CI, and must never upload credentials.
