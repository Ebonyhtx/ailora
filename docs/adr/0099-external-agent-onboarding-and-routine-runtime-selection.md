# ADR-0099 · External Agent Onboarding, Zero-JSON Runner Pairing & Routine Runtime Selection

- **Status**: Accepted and implemented (2026-12-27).
- **Scope**: Protocol / Config / Orchestrator / Runner Service / Interaction / Web UI / Copy / Docs / Testing
- **Amends**: ADR-0071 (safe-transport default enablement for outbound runner, credential-free CLI discovery, zero-JSON `ailora-runner` pairing CLI, main-turn online agent visibility, and per-routine execution backend selection). All ADR-0040/0047/0071/0084 security boundaries remain unchanged (`main`/`worker`/`verifier`, depth 1, sole `main` presentation, outbound-only runner, local workspace allowlist authoritative, credential zero-upload, durable approval/checkpoint red lines, clean-room acceptance, no silent fallback to builtin).

---

## 1. Context & Problem

ADR-0071 and ADR-0084 delivered the security and protocol foundation for external ACP (`ailora-runner`) and A2A workers, but real end-to-end usability had four root-cause gaps:

1. **Runner panel dead by default on safe deployments**: `AILORA_RUNNER_ENABLED` defaulted to `false` even when the server already ran over HTTPS (`publicOrigin` starting with `https://`) or on local loopback dev/production, leaving Settings → `设备与备份 → 外部代理` permanently disabled with no pairing action.
2. **Manual JSON onboarding friction**: `ailora-runner` accepted only `--config <file.json>`. Users had no built-in way to discover installed local coding CLIs, verify whether an ACP bridge package was needed, know how to install/sign in locally, or pair in one command without hand-authoring JSON.
3. **No execution backend selection on routines / workflows**: `RoutineConfig` lacked `target_agent` and `runner_device_id`, `RoutineScheduler` did not forward `runtime_backend`/`target_agent`/`runner_device_id` to `task_meta`, routine APIs and `manage_commitment` did not accept execution backend choices, and `CommitmentDetailDialog` / `WatchWorkspace` had no UI to bind a workflow to an ACP or A2A external agent.
4. **Main agent blind to online external profiles**: `buildLiveWorkspaceSnapshot` exposed sandbox/build capabilities in the per-turn dynamic suffix, but did not list currently online external ACP/A2A profiles, preventing natural-language delegation by agent name.

---

## 2. Decisions

### 2.1 Safe-transport default enablement (`apps/server/src/config/env.ts`)

- Explicit `AILORA_RUNNER_ENABLED=true|false` is always honored, and `AILORA_RUNNER_ENABLED=true` continues to fail closed on non-HTTPS non-loopback production origins.
- When `AILORA_RUNNER_ENABLED` is omitted, `runnerEnabled` defaults to `true` **if and only if** the transport is safe (`publicOrigin.startsWith('https://')`, `NODE_ENV !== 'production'`, or `isLocalLoopback && publicOriginIsLoopback`); unsafe non-HTTPS non-loopback production continues to default to `false`.

### 2.2 Credential-free CLI catalog & read-only detection (`@ailora/protocol`, `ailora-runner`, `server-orchestrator`)

- `packages/protocol/src/worker-runtime.ts` defines the canonical `KNOWN_EXTERNAL_AGENT_CLIS` catalog (`claude-code`, `codex`, `gemini`, `opencode`, `agy`), `DetectedExternalAgentStatusSchema`, `DetectedExternalAgentSchema`, `HostExternalAgentsResponseSchema`, and `buildRunnerPairCommand`.
- Detection is strictly **credential-free** and **no-shell** (`shell: false`):
  - Walks `PATH` directories directly via filesystem checks (supporting POSIX executable bits and Windows `PATHEXT` / canonicalized npm `.cmd` shims without invoking a shell or following symlinks outside the shim directory; unlaunchable `.cmd`/`.bat` shims are skipped).
  - Probes `--version` with a short bounded timeout (2.5 s) and sanitized allowlisted environment (`buildSanitizedChildEnv` / `buildWorkerChildEnv`).
  - Never reads, inspects, or uploads home auth directories, token files, or environment secrets.
  - Reports honest status per CLI: `ready` (ACP-capable binary found), `needs_bridge` (base CLI found, ACP bridge package missing), or `not_installed`, alongside official install and terminal login guidance.
- Exposed read-only to authenticated Settings clients via `GET /api/runner/host-agents` (gated by `runnerEnabled`, `Cache-Control: no-store`, 15 s TTL cache, single-flight coalescing, `?refresh=1` opt-in bypass).

### 2.3 Zero-JSON `ailora-runner` CLI workflow (`services/ailora-runner`)

- Adds `"bin": { "ailora-runner": "./dist/cli.js" }` and subcommands while preserving full backward compatibility with `ailora-runner --config <path>`:
  - `ailora-runner detect [--json]`: scans local `PATH` credential-free and prints discovered CLIs and install/login commands.
  - `ailora-runner pair --server <https://...|wss://...> --code <code> --workspace <dir> [--workspace <dir2>] [--name <label>] [--config <path>] [--state <path>] [--agent <id>] [--allow-insecure-loopback] [--no-start]`:
    - Normalizes `https://` → `wss://` (and loopback `http://` → `ws://` only with `--allow-insecure-loopback`).
    - Enforces `validateAllowedWorkspaces` on every `--workspace` and refuses `config_path`/`state_path` inside any allowed workspace (both lexically and after `realpathSync`) **before** redeeming the one-time pairing code.
    - Auto-discovers `ready` ACP CLIs on `PATH`, redeems the one-time pairing code via `pairRunner`, persists only `state.json` (`0o600`), writes `config.json` (`0o600`) **without** storing the consumed `pairing_code`, and immediately connects unless `--no-start` is passed.
  - `ailora-runner start [--config <path>]`: defaults to `AILORA_RUNNER_CONFIG` or `~/.ailora-runner/config.json`.

### 2.4 Unified external profile listing & routine/chat execution selection

- `GET /api/runner/devices` (`Cache-Control: no-store`) keeps all existing fields and adds `public_origin`, `allow_insecure_loopback`, and `external_profiles` (unified read-only list of paired ACP profiles — both online and offline with honest `online` status, `runner_device_id`, `runner_device_name` — plus discovered A2A profiles).
- `RoutineConfigSchema` extends `worker_adapter` with optional `target_agent` and `runner_device_id`:
  - New/updated routines accept only active backends (`builtin | acp | a2a`); historical values remain read-only compatible until explicitly migrated.
  - `acp` / `a2a` are allowed only for `kind === 'agent'` routines (fixed reminders/SOPs remain built-in); switching backends clears stale `target_agent`/`runner_device_id`, and non-null external fields on incompatible backends fail closed with `ERR_VALIDATION`.
  - `RoutineScheduler.spawnRunForRoutine` forwards `worker_adapter`, `runtime_backend`, `target_agent`, `runner_device_id`, and `runner_profile_id` into `runs.worker_adapter` and `task_meta`.
  - `POST /api/routines`, `PATCH /api/routines/:id`, `RoutineSetupParamsSchema` / `POST /api/routines/setup/:cardId/decide`, and the `manage_commitment` tool accept and persist execution backend bindings cleanly, surfacing external execution in the out-of-band `routine_setup` confirmation slip before user approval.
  - When a bound external agent or pinned `runner_device_id` is offline or revoked at execution time, `AcpWorkerBackend` / `A2aWorkerBackend` fail closed honestly (`ERR_RUNNER_UNAVAILABLE` / `ERR_AGENT_NOT_FOUND`) with zero silent fallback to `builtin` or another runner device.
- `buildLiveWorkspaceSnapshot` (dynamic per-turn suffix, preserving frozen prompt-cache prefix) appends a bounded `external_agents` line wrapped via `wrapUntrustedExternalContent('runtime://external-agents', ...)` listing paired/configured ACP/A2A profiles with honest `online`/`offline` status so `main` can honor natural-language requests via `delegate_worker` or `manage_commitment`.

### 2.5 Product surface placement (no new tabs, no mixing into Models)

- **Settings → `设备与备份 → 外部代理`**: adds a compact read-only host CLI detection card (`已就绪` / `需装桥接` / `未安装` with copyable install & terminal login commands), upgrades the pairing box with a one-click copyable `ailora-runner pair ...` command pre-filled with the deployment's origin and pairing code, enriches runner device rows with profile/workspace chips, and shows configured A2A agents when present.
- **Commitment detail & Watch goal routines** (`CommitmentDetailDialog`, `WatchWorkspace`): adds an explicit **执行方式 / Execution backend** selector on agent routines (`Ailora 内置执行器（默认）` vs paired ACP / configured A2A agents, preserving removed/offline bindings honestly) and shows a subtle external-agent badge on bound routines. The `模型` tab remains strictly for LLM inference models.

---

## 3. Rollback

- Setting `AILORA_RUNNER_ENABLED=false` disables runner routes and ACP backend immediately without affecting `builtin` runs.
- Existing routines without `target_agent`/`runner_device_id` default unchanged to `builtin`.
- No SQLite schema migration is required (`config_json` in `routines` and `questions_json` in `interaction_cards` are backward-compatible JSON payloads).
