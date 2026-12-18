# ADR-0066 · Sandbox Deployment and Package Network

- **Status**: Accepted and implemented (2026-12-19, Phase 4)
- **Scope**: Deploy / Sandbox Broker / Web/Server Bootstrap / Orchestrator / Worker / Protocol / Docs / CI / Testing
- **Related**: ADR-0005 (brokered sandbox), ADR-0028/0029 (sandbox & approval), ADR-0046 (package install approval), ADR-0062 (plugin stdio broker mounts)

## 1. Context

`deploy/compose.yaml` includes `sandbox-broker` by default but lacks a healthcheck, core `depends_on`, CPU quota, sandbox-image pre-pull/build and consistent image naming. Release workflow GHCR image paths/tags disagree with compose/protocol/docs. There is no Windows bootstrap, no broker/Docker probe at startup, and worker tools expose sandbox-dependent tools even when no broker exists. The browser sidecar is profile-gated and not default. Also `bootstrap.sh` creates `config/skills` instead of the real custom-skills directory.

## 2. Decision

### 2.1 Broker stays installed by default

- Keep the broker in the default compose topology (network-off/read-only/non-root isolation is the safety baseline when self-hosting lacks a cloud VM layer; bare host subprocess is forbidden).
- Compose: add broker `healthcheck` (`/v1/health`), core `depends_on` broker `condition: service_healthy`, explicit CPU target/documentation, broker on internal network only. Unify GHCR paths/tags across release workflow, compose, protocol constant and docs/14; pre-pull/build `DEFAULT_SANDBOX_IMAGE` before startup and fail with readable instructions; expose broker health readiness (`docker_ready`, `sandbox_image_present`, degraded reason).
- `deploy/bootstrap.sh`: fix custom-skills path to `workspace/custom-skills`, check Docker/Compose v2, wait for core `/healthz` and broker `/v1/health`, handle missing openssl, explain pull/build. Add `deploy/bootstrap.ps1` for Windows (CSPRNG secret generation, no secret printing, directory/env setup, compose up, health waits, readable failures). Add installation sections to READMEs and docs/08/14.
- Startup probes broker/Docker readiness asynchronously; `runtime.sandbox_ready` reflects real probe state; `/healthz`/diagnostics include broker/sandbox status without exposing secrets or adding non-editable Settings rows. Without Docker/broker, worker tools that depend on sandbox are hidden or fail closed with readable availability (keep direct-call fail-closed); reconcile tool schema/prefix impact with ADR-0036 in the implementation ADR/tests. A brand-new Run waits briefly for the initial probe (and retries one transient `unavailable`) before freezing its per-run sandbox availability, so a cold-start `unchecked` snapshot cannot permanently lock it to the sandbox-less prompt/tool schema.
- Broker execution preflights Docker/image readiness per requested image before spawning `docker run`/`docker run -i` and always passes `--pull=never`: a missing image fails closed with `ERR_SANDBOX_IMAGE_MISSING` (503), an unavailable Docker daemon with `ERR_SANDBOX_BROKER_UNAVAILABLE` (503), and Docker CLI exit code 125 is classified instead of returned as ordinary command output. Compose healthcheck checks broker HTTP 200 liveness; `bootstrap.sh`/`bootstrap.ps1` explicitly require `status === 'ok'` after the container is healthy.
- Browser sidecar: default startup/health dependency documented and coordinated with ADR-0064/0065; no silent fallback to extension injection.

### 2.2 Package network explicit opt-in and approval

- Broker env defaults `AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK=false`; compose passes through allow-network, package cache dir and registry env vars. When enabled without a valid registry, fail fast or health reports degraded with a readable reason; health includes a non-secret package profile.
- Add explicit error codes for package network disabled and missing registry; approval flow (`worker_package_install`, `ActionAuthorizer`, `approval_token`, package-scoped grants) remains mandatory; no one-click Settings switch — enabling stays an explicit deployment env decision. Cache cleanup/housekeeping must not delete package cache unintentionally.
- Tests cover env pass-through, missing registry, disabled/enabled errors, health fields, approval card/error presentation.

### 2.3 Plugin stdio mount coordination

- ADR-0062 requires broker-controlled read-only plugin snapshots and quota-limited `${PLUGIN_DATA}` mounts for stdio MCP components; broker policy/path tests must ensure containment and reject host paths. Bind sources use resolved real paths mapped back onto the host data tree (rejecting symlink escapes and preventing a symlink swap from redirecting the host bind). Without broker readiness, plugin stdio MCP components fail closed as `unavailable`.

### 2.4 LSP boundary

- No default LSP server this phase. Record a future on-demand design (one-shot read-only diagnostics via sandbox exec job, untrusted-wrapped, or later persistent LSP requiring image/JSON-RPC work and new ADR); docs must not claim shipped support.

## 3. Consequences

- Self-hosted startup reliably brings up core + broker, verifies both, and fails readably; Windows users get a native bootstrap.
- Package installation can only use network when the deployment explicitly enables it, and still requires approval.
- Hidden tools change worker prompt/tool schema; cache/contract tests must account for this and preserve fail-closed direct calls.

## 4. Tests

- Compose config/healthcheck/bootstrap shell & PowerShell smoke (including degraded broker/core health exit and PowerShell parser validation); broker health fields, per-image preflight, `--pull=never`, exit-125 classification and image-missing errors; no-broker tool availability/prompt tests; cold-start probe wait/retry and per-run availability freeze; docs/README checks; Docker integration job in CI (ADR-0067/Phase 5 scope).
- Package network env pass-through, registry validation, error codes, health, approval flow, cache cleanup isolation.
- Plugin stdio mount policy/containment tests.
