# ADR-0092: Zero-Docker Local Runtime, CLI Entrypoint, and On-Demand Local Playwright Browser

- **Status**: Accepted and implemented (2026-12-26)
- **Domain**: Config / Capabilities / Orchestrator / Protocol / Operations / Testing
- **Amends**: ADR-0023 (adds zero-Docker on-demand local headless browser alongside the Docker `ailora-browser` CDP sidecar), ADR-0049 (preserves seal-key custody separation for local production loopback runs)

## Context

Previously, running Ailora outside Docker Compose failed or degraded across several coupled hardcodings:
1. `loadServerConfig()` required `AILORA_BROKER_SECRET` (>=32 chars) and `AILORA_MASTER_KEY` (>=32 chars) in `NODE_ENV=production` even when no `sandbox-broker` was configured and the server was bound strictly to loopback.
2. In `NODE_ENV=production` on loopback (`127.0.0.1`/`localhost`), `publicOrigin` defaulted to `https://localhost` (breaking local HTTP cookies and bundle `frame-ancestors`), `bundleOrigin` was unset, `AILORA_RUNNER_ENABLED` rejected loopback `http://`, and `bundlePreviewSecret` fell back to `config.masterKey` instead of the resolved vault key (`seal.key`).
3. Managed browser verification (`verifyHtml`, `verifyBundle`, `verifyArtifact`) and managed browser sessions short-circuited immediately whenever `AILORA_BROWSER_CDP_URL` was empty, making interactive app smoke-testing and browsing unavailable without running the Docker `ailora-browser` sidecar.
4. There was no single-package local CLI binary (`ailora` / `pnpm start:local`) with OS-standard per-user data directories strictly separated from `seal.key`, nor explicit fail-fast validation for a misconfigured `AILORA_PUBLIC_DIR`.

Meanwhile, launching a local Playwright browser without the sidecar's TCP-layer SSRF proxy would introduce a regression: Playwright's `context.route('**/*', ...)` alone cannot structurally prevent multi-hop 3xx redirect SSRF or DNS-rebinding TOCTOU.

## Decision

1. **Loopback-Scoped Local Production Configuration (`apps/server/src/config/env.ts`)**:
   - Define `isLoopbackHost()` (`localhost`, `::1`, `127.0.0.0/8`) and `isLocalLoopbackDeployment(host, domain)` (`isLoopbackHost(host) && isLoopbackHost(domain)`).
   - Non-loopback deployments (e.g., Docker Compose `AILORA_HOST=0.0.0.0` or any public `AILORA_DOMAIN`) keep all strict cloud production gates (`AILORA_MASTER_KEY >= 32`, `https://` `AILORA_BUNDLE_ORIGIN`, `https://` `publicOrigin` for `AILORA_RUNNER_ENABLED`).
   - Require `AILORA_BROKER_SECRET >= 32` in production only when `sandboxEnabled && AILORA_SANDBOX_BROKER_URL` is active, while still rejecting weak explicit secrets (<32 chars) anywhere in production.
   - In local loopback production, allow external per-user `seal.key` auto-custody (ADR-0049) when `AILORA_MASTER_KEY` is unset (still rejecting weak explicit keys), default `publicOrigin` to `http://<domain>:<port>` and `bundleOrigin` to `http://bundle.localhost:<port>`, allow loopback `http://` bundle/runner origins, and add `AILORA_SANDBOX_ENABLED`, `AILORA_BROWSER_EXECUTABLE`, `AILORA_BROWSER_IDLE_TIMEOUT_MS` (default 300,000 ms), and `AILORA_BROWSER_NO_SANDBOX` (default `false`).
   - In `main.ts`, derive the `bundlePreviewSecret` fallback from `resolvedVaultKey.key`, support `dist/public` static assets, and fail fast if an explicitly configured `AILORA_PUBLIC_DIR` lacks `index.html`.

2. **Single-Package Local CLI (`apps/server/src/cli.ts`)**:
   - Register `"bin": { "ailora": "./dist/cli.js" }` in `apps/server/package.json` and `"start:local"` in root `package.json`.
   - Resolve OS-standard per-user data directories (`%LOCALAPPDATA%\Ailora\data`, `~/Library/Application Support/Ailora`, `${XDG_DATA_HOME:-~/.local/share}/ailora`) strictly separated from `resolveVaultSealKeyPath()`, failing closed if a configured seal-key path falls inside the data directory.

3. **On-Demand Local Playwright Driver + In-Process DNS-Pinned SSRF Proxy**:
   - Unify RFC 8215 `64:ff9b:1::/48` and 6to4 `2002::/16` IPv6 SSRF classifications into `packages/protocol/src/net-guard.ts` and align `validateBrowserRequestUrl` (`capabilities/browser-engine.ts`) to `isInternalEgressHostname`.
   - Move `buildWorkerChildEnv` to `apps/server/src/config/child-env.ts` (`server-config`, boundary-safe for both `server-capabilities` and `server-worker`) and add `buildBrowserChildEnv` stripping all `AILORA_*` and sensitive variables.
   - Add `apps/server/src/capabilities/browser-ssrf-proxy.ts`: in-process loopback DNS-pinned HTTP/`CONNECT`/`ws://` proxy reusing `@ailora/protocol`'s single-source IP/hostname guards, rejecting any multi-answer DNS response containing a private/internal IP.
   - Add `apps/server/src/capabilities/local-browser-driver.ts`: pure-FS browser binary discovery (explicit `AILORA_BROWSER_EXECUTABLE` fail-closed -> Playwright Chromium -> OS Chrome/Edge/Chromium/Brave), Chromium OS sandbox **ON by default** (opt-out only via `AILORA_BROWSER_NO_SANDBOX=true`), anonymous Playwright stdio pipe (no exposed TCP 9222 port), hardened `--proxy-server`/`--host-resolver-rules`/`--force-webrtc-ip-handling-policy=disable_non_proxied_udp`/`--disable-quic` flags, single-flight launch, per-instance refcounting, crash recovery, idle auto-reclaim (default 5 min), and deterministic `dispose()` wired into `BrowserSessionManager.shutdown()` / `runtimeHandle.stop()`.
   - `PlaywrightCdpBrowserEngine` supports either remote CDP (`connectOverCDP` when `AILORA_BROWSER_CDP_URL` is configured, acquiring broker leases when `browserBrokerManaged`) or `LocalPlaywrightBrowserDriver` (zero-Docker mode, no broker lease). When neither is configured, browser calls continue to fail closed honestly as unavailable.

## Consequences

- **Positive**: Ailora boots cleanly in zero-Docker local mode via `pnpm start:local` / `ailora` with one command, stable preview HMAC secrets, preserved vault custody separation, and on-demand local headless browser verification/browsing without sacrificing socket-layer SSRF protection or Chromium's OS sandbox.
- **Residual Boundary**: Without Docker `sandbox-broker`, untrusted code execution (`shell`, `run_build`, `run_tests`) remains honestly unavailable rather than falling back to an unsandboxed host shell (ADR-0029 preserved).
