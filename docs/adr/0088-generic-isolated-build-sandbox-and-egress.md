# ADR-0088: Generic Isolated Build Sandbox, Hardened Public Egress, Toolchain Ownership & Retry Workspace Seeding

- **Status**: Accepted and implemented (2026-12-25)
- **Date**: 2026-12-25
- **Domains**: Protocol / Sandbox Broker / Approval / Capabilities / Orchestrator / Worker / Interaction / Steward / Deploy / Web Copy / Docs / Testing
- **Amends**: ADR-0086 W1–W3 (replaces Node-only `package_install`, single npm-compatible registry, and `packageManager`/lockfile identity gate with a generic isolated build sandbox and `network_profile: 'build'`; retains ADR-0086 W4 single `APP_DELIVERY_CONTRACT` and W5 loop guard, phase budgets, and headless WebGL), ADR-0034 §10 (removes Node-only `package_install` and adds generic `command` support to `run_tests`/`run_build`), ADR-0046 §4 & ADR-0083 §5 (retires `worker_package_install` and manifest-digest authorization while keeping historical rows/receipts read-compatible), ADR-0066 §2.2 (replaces default-off single-registry package profile with default-on generic build network behind the SSRF-guarded egress proxy, operator-disableable)
- **Related**: ADR-0040, ADR-0041, ADR-0062, ADR-0069, ADR-0072, ADR-0087

## Context

Real creation tasks exposed a structural modeling error in ADR-0086 W1–W3 and its predecessors:

1. **Runtime isolation was conflated with build-time ecosystem allowlisting**: Delivered interactive apps rightly run offline inside a sandboxed iframe under strict CSP with zero external CDN requests. However, modeling build-time dependency acquisition as a dedicated Node-only `package_install` tool behind a single `AILORA_SANDBOX_PACKAGE_REGISTRY` and a mandatory `packageManager`/lockfile identity check created an open-ended ecosystem allowlist trap:
   - Offline `--network=none` `shell` prevented workers from querying live registry/Git metadata (`npm view`, `pip index`, `cargo`, `git ls-remote`), forcing models to guess stale package versions from training memory and manually patch `"packageManager"` fields into `package.json` just to pass the identity gate;
   - Python, Rust, Go, C/C++, Git/HTTPS dependencies, GitHub Release binaries, and self-hosted private registries were structurally blocked;
   - Registry/manifest allowlisting did not prevent supply-chain code execution inside the task container (malicious install scripts already executed inside the sandbox), yielding high developer friction with negligible security gain over container + network-layer isolation.
2. **Container `$HOME=/tmp` (`64 MiB`, `noexec`, ephemeral `--rm`) and missing base utilities**: `Dockerfile.sandbox` set `HOME=/tmp` over a 64 MiB `noexec` tmpfs and deleted `curl`/`wget` without installing `git`. Standard package managers and user-space toolchains writing caches or native binaries under `$HOME` hit `ENOSPC`, `EACCES` (`noexec`), or lost state across consecutive `shell` calls.
3. **Dual-stack DNS `AAAA` failures & single-slot build contention**: `egress-proxy.ts` validated all DNS answers against `isBlockedIpAddress` but connected only to `resolved[0]`, failing with `502 Bad Gateway` when dual-stack hosts returned IPv6 `AAAA` first inside an IPv4-only Docker `bridge` container. Meanwhile, persistent `shell_job_start` jobs shared the single one-shot `build` slot and parallel `build` tool calls had no client-side FIFO serialization, causing `429 Build concurrency cap reached` failures.
4. **Full dependency re-installation on task retry**: Retrying a failed or interrupted task created a fresh empty `tasks/<new-run-id>` directory (and `steer_worker` `redo` rejected `failed` runs), discarding `node_modules`/`.venv` and forcing repeated dependency installations across retries.

## Decision

### 1. Remove `package_install` and ecosystem/manifest gates; keep one generic build surface

- Remove `package_install` from `TOOL_REGISTRY`, `SANDBOX_DEPENDENT_WORKER_TOOLS`, worker tool sessions, and system skill tool lists (`worker` profile registers 32 tools: 31 always-on tools plus Goal-bound `commit_goal_changes`). Retain `'package_install'` in `CANONICAL_SKILL_TOOL_NAMES` solely so historical stored plugin/skill manifests and backups continue to parse without error.
- Remove `worker_package_install`, `detectWorkspaceToolchain` install gating, and `resolvePackageInstallIdentity` from active authorization. Reversible sandbox execution inside `tasks/<run-id>/` (`worker_shell_exec`, `worker_shell_job`, `worker_test_run`, `worker_build_run`, `worker_acceptance_check`) remains default-allowed via `PermissionEngine` (`own_workspace_reversible`) with HMAC-signed broker tokens and zero approval cards. Historical `package_set` grants, `worker.package_profile.v1` `run_context` rows, and `task_workspace_package_registry` audit entries remain read/backup-compatible.
- `run_tests` and `run_build` accept an optional explicit `command` string for any language or build system (`pytest`, `cargo test`, `go build`, `make`, custom bundlers), keeping `package.json` script lookup only as an optional zero-config convenience when `command` is omitted.
- Update `APP_DELIVERY_CONTRACT` (`2026-12-25.v2`), main/worker prompts, `self-handbook` (`1.17.0`), and `interactive-app` skill guidance: runtime delivered apps keep strict offline CSP and zero external CDN/scripts; during build time, workers probe installed tools, query live upstream versions/metadata via `shell`, and bundle/inline dependencies into `html_path` or `bundle_dir`. When build network or a required toolchain is unavailable, workers report the environment blocker honestly without falling back to CDN URLs or fabricating libraries.

### 2. Generic `network_profile: 'build'` & hardened network-layer egress

- Add `network_profile: 'build'` to `@ailora/protocol` and `sandbox-broker` (`AILORA_SANDBOX_ALLOW_BUILD_NETWORK`, default `true`, operator-disableable to `false` failing closed with `ERR_SANDBOX_BUILD_NETWORK_DISABLED`).
- Security sits at **container isolation + hardened network-layer egress proxy**, never ecosystem or package allowlists:
  - Containers run `--read-only`, non-root `10001`, `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`, cgroup limits, zero host credentials, zero `vault.enc`/`ailora.db`/`memory/`/`notes/` mounts, and attach only to `--internal` `ailora-egress-net` (no raw TCP/UDP/DNS bypass).
  - `ailora-egress-proxy` authenticates per-job 256-bit one-time tokens, enforces `isEgressEligibleHostname` (blocking IP literals, `localhost`, `.local`, `.internal`, `metadata.google.internal`, `.home.arpa`), enforces operator-configurable `AILORA_SANDBOX_BUILD_EGRESS_ALLOWLIST` (default `*`) and `AILORA_SANDBOX_BUILD_EGRESS_PORTS` (default `80,443`), resolves all DNS `A`/`AAAA` records and fails closed (`403 blocked_address`) if **any** record hits `isBlockedIpAddress` (loopback, RFC1918, CGNAT, link-local/cloud metadata, multicast, ULA, IPv4-mapped/compatible/NAT64 IPv6), strips proxy/hop-by-hop headers, follows zero redirects in the proxy, audits requests, and revokes tokens + active sockets on job end.
  - **Dual-stack validated IP fallback**: `egress-proxy` sorts validated DNS answers IPv4-first and sequentially attempts pinned socket connections across the validated IP list, eliminating `ENETUNREACH` `502` failures on IPv4-only Docker bridge networks.
  - **Custom/plugin skill egress containment**: When a custom or plugin skill with an explicit `activeSkillScope` is active, `shell`/`shell_job_start`/`run_tests`/`run_build` automatically scope down from `'build'` to `'none'` (when `egress_domains` is empty) or `'egress'` with `egress_allowlist: scope.egress_domains`, preserving `ADR-0034 §4` / `ADR-0062` skill vetting boundaries.
  - Clean-room verifier (`clean_room: true`) and stdio MCP plugin mounts continue to forbid `'build'`/`'package'` network profiles and remain `--network=none`.

### 3. Toolchain ownership, persistent per-task `$HOME`, shared `/cache`, and build serialization

- **Persistent per-task `/sandbox-home` & shared `/cache`**:
  - Core `prepareSandboxWorkspaceDir` pre-creates `tasks/<run-id>-home` (`0770`, sibling to `tasks/<run-id>` and `tasks/<run-id>-evidence`, protected while the run is active and cleaned by `steward/housekeeping` under the same TTL). Broker validates no symlinks and mounts it at `/sandbox-home:rw` (`HOME=/sandbox-home`, `PATH=/sandbox-home/.local/bin:...`), falling back to `/scratch/.ailora-home` (`exec`-enabled tmpfs) only on read-only fixtures where `-home` was not pre-created.
  - Shared cache (`AILORA_SANDBOX_CACHE_DIR`, defaulting to `/var/lib/ailora/cache/packages` for seamless Compose volume compatibility) mounts at `/cache:rw` on build jobs with generic `AILORA_CACHE_DIR=/cache` and `XDG_CACHE_HOME=/cache/xdg` — zero Node-only registry env injection.
- **Deployment/user-owned image**: `deploy/docker/Dockerfile.sandbox` serves as an extensible convenience base (`node`, `npm`, `yarn`, `pnpm`, `bun`, `python3`, `python3-venv`, `git`, `curl`, `jq`, `ca-certificates`) replaceable via `AILORA_SANDBOX_IMAGE` with zero code-level language or version allowlists.
- **Build concurrency serialization**: Broker counts one-shot `build` jobs separately from persistent `shell_job_start` jobs (which use standard job limits rather than holding the 3 GiB `build` slot), and `SandboxBrokerClient` serializes `sandbox_profile: 'build'` `execJob` calls through an abort-aware FIFO queue so parallel tool calls in one step or concurrent `project_apps[]` runs queue cleanly instead of failing with HTTP 429.

### 4. Deterministic retry & app-iteration workspace seeding

- Keep the isolated `tasks/<run-id>` per-run directory contract intact (no shared mutable cross-run workspace).
- Extend `redoInterruptedRun`, `POST /api/runs/:id/redo`, and `steer_worker(action="redo")` to accept terminal `failed` worker runs in addition to `interrupted` runs, surface recent `failed_workers` in `buildLiveWorkspaceSnapshot`, and add optional `retry_of_run_id` to `delegate_worker` (validated to same `thread_id`, `worker` role, and non-active terminal status).
- When a new run is spawned via `redo`, `delegate_worker(retry_of_run_id)`, or iteration on an existing board whose `source_run_id` workspace still exists and is terminal, seed `tasks/<new-run-id>` and `tasks/<new-run-id>-home` from the source run (including `node_modules`/`.venv` and build artifacts while excluding `tool-outputs/`, `.snapshots/`, `quarantine/`, `incoming/`). Regular files are copied safely without mutating historical run state; symlinks are inspected via `lstat` + `readlink` and copied verbatim **only** when their relative lexical target resolves strictly inside the workspace root (preserving `node_modules/.bin` and `node_modules/.pnpm` while blocking all absolute or escaping symlinks), bounded by entry/byte caps. Unrelated new tasks in the same conversation thread start with a clean empty workspace.

## Consequences

- Out-of-the-box deployments support arbitrary build-time languages, live version queries, Git/HTTPS dependencies, GitHub Release binaries, user-space tool installs, and custom sandbox images with zero approval popups and zero allowlist maintenance debt.
- Runtime app CSP/zero-CDN isolation, container privilege drops, vault/host secret isolation, SSRF protection, and plugin `egress_domains` confinement remain strictly enforced.
- Retrying a failed/interrupted build or iterating on an app reuses the installed dependency tree in `tasks/<new-run-id>` instead of re-installing from scratch.
