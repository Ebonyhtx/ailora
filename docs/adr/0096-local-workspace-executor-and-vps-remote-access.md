# ADR-0096: Zero-Docker Local Workspace Executor, Cross-Platform Hardening & Domainless VPS Remote Access

- **Status**: Accepted and implemented (2026-12-26)
- **Scope**: Protocol / Config / Capabilities / Worker / Evaluator / Interaction / CLI / Web UI / Deploy / Docs / Testing
- **Relates to**: ADR-0069, ADR-0086, ADR-0088, ADR-0092, ADR-0093, ADR-0095

## 1. Context

1. **Zero-Docker build deadlock**: ADR-0092 introduced zero-Docker local Playwright browsing, while `APP_DELIVERY_CONTRACT` (ADR-0086/ADR-0088) rightly forbids external runtime CDN scripts inside delivered HTML iframes. However, `sandboxClient` remained wired exclusively to Docker `sandbox-broker`. In zero-Docker local runs (`pnpm start:local`), workers had neither runtime CDN nor build-time `shell`/`run_build`/`run_tests`, forcing models to either inline huge libraries via 50 KB `web_fetch` or fall back to hand-written substitutes (e.g. raw WebGL instead of `npm install three`). Clean-room `verify_exec` also assumed Docker `/bin/sh` + `/scratch`/`/evidence`/`/artifact` mounts.
2. **Cross-platform & Phase 0–3 audit gaps**: Independent user-perspective auditing uncovered real-world gaps across Windows and 4C8G Linux VPS hosts:
   - Missing UTF-8 stdio flags on the Windows Python voice sidecar (`PYTHONUTF8=1`, `PYTHONIOENCODING=utf-8`, `reconfigure`), plus PEP 668 system-pip failure on Debian/Ubuntu without `<dataDir>/voice/venv` probing.
   - `app_bundle` preview `frame-ancestors` hard-pinned to `http://localhost:<port>`, breaking `http://127.0.0.1:<port>` printed by `cli.ts`.
   - Localhost HTTP/SSE MCP servers (`http://127.0.0.1:<port>/sse`) rejected by `fetchWithSsrfGuard` despite explicit loopback permission in `assertMcpRemoteUrlSecurity`.
   - Local Playwright proxy ignoring host `HTTP_PROXY`/`HTTPS_PROXY`, missing `chromium_headless_shell` discovery, and lacking actionable Ubuntu 24.04 AppArmor/root sandbox errors.
   - Raw Markdown formatting (`**bold**`, `` `code` ``) leaking into plain-text Run / step / board titles.
   - Factory reset and backup restore leaving live voice sidecar or stdio MCP child processes running.
3. **Domainless 4C8G VPS & beginner-friendly remote pairing**: Self-hosting on a personal Linux VPS without buying a public domain (recommended: loopback bind + Tailscale Serve `https://<host>.<tailnet>.ts.net`, or Cloudflare Tunnel) broke on reverse-proxy `Origin` vs `Host` mismatch, `/ws/voice` lacking `/api/ws-ticket` auth, bogus `bundle.<host>.ts.net` subdomain synthesis, secret leakage in `?secret=` query strings instead of `#fragment`, localhost QR generation, and missing one-command VPS install / terminal QR pairing (`ailora pair`).

## 2. Decision

### 2.1 Zero-Docker `LocalWorkspaceExecClient` (`apps/server/src/capabilities/local-exec-client.ts`)
- Implement a structural local workspace executor matching `SandboxBrokerClient`'s contract (`health`, `authorizeSandboxAction`, `execJob`, `execJobWithReceipt`, `startJob`, `startJobWithReceipt`, `pollJob`, `writeJob`, `killPersistentJob`, `listPersistentJobs`, `shutdown`) and preserving the exact `ActionAuthorizer` + `ApprovalGate` + `ConnectorPolicyStore` enforcement path.
- **Precedence & honesty**: When Docker `AILORA_SANDBOX_BROKER_URL` + `AILORA_BROKER_SECRET` are configured, `SandboxBrokerClient` (`execution_mode: 'docker_container'`) always takes priority. Otherwise, `LocalWorkspaceExecClient` (`execution_mode: 'local_process'`) attaches automatically unless `AILORA_LOCAL_EXEC_ENABLED=false`. Extend `BrokerHealthResponseSchema` and `SandboxRuntimeStatusSchema` with optional `execution_mode?: 'docker_container' | 'local_process'` so `SandboxStatusProbe`, runtime prompts, and CLI banners honestly distinguish process-level local execution from Docker container isolation.
- **Structural isolation (zero domain allowlists)**:
  - Confine working directory to canonicalized `<dataDir>/<workspace_subdir>` via `prepareSandboxWorkspaceDir()`.
  - Sanitize child environment via `buildWorkerChildEnv()` (stripping `AILORA_*`, vault secrets, API keys), redirect `HOME`/`USERPROFILE`/`NPM_CONFIG_CACHE`/`PIP_CACHE_DIR`/`XDG_CACHE_HOME` into `<dataDir>/local-exec-home` & `<dataDir>/local-exec-cache`, force `PYTHONUTF8=1` & `PYTHONIOENCODING=utf-8`, and strip dangerous env overrides (`NODE_OPTIONS`, `LD_PRELOAD`, proxy overrides).
  - Route `network_profile: 'build' | 'egress' | 'package'` jobs through an in-process DNS-pinned loopback SSRF egress proxy (`startLocalBrowserSsrfProxy`, optionally chaining host `HTTPS_PROXY`/`HTTP_PROXY` strictly *after* blocking loopback/private/link-local/metadata destinations). Keep `network_profile: 'none'` jobs offline.
  - Execute POSIX `/bin/sh -lc` natively on POSIX and via Git for Windows `sh.exe` (excluding WSL `System32\bash.exe`) or clean `cmd.exe /d /s /c` fallback on Windows; terminate entire process trees (`taskkill /T /F` on Windows, negative-PGID `SIGTERM`/`SIGKILL` on POSIX) on timeout, abort, or shutdown.
  - Parameterize clean-room evaluator scripts (`apps/server/src/worker/evaluator/session.ts`) with `${AILORA_SCRATCH_DIR:-/scratch}`, `${AILORA_EVIDENCE_DIR:-/evidence}`, and `${AILORA_ARTIFACT_DIR:-/artifact}` so `verify_exec` works transparently in both Docker containers and local zero-Docker workspaces.

### 2.2 Cross-Platform & Phase 0–3 Hardening
- **Voice sidecar UTF-8 & Linux venv**: Inject `PYTHONUTF8=1` & `PYTHONIOENCODING=utf-8` in `sidecar-manager.ts`, reconfigure `sys.stdin`/`sys.stdout` to UTF-8 in `voice-sidecar.py`, probe `<dataDir>/voice/venv` before global Python (PEP 668 Debian/Ubuntu safe), and cap `num_threads` cleanly for 4C8G hosts.
- **Plain-text title normalization**: Add `stripInlineMarkdownForPlainTitle()` in `@ailora/protocol` and apply it at server title-creation boundaries (`deriveDelegatedTitle`, `deriveConciseBranchTitle`, `derivePublishedCollectionTitle`, plan/board/artifact titles) plus defensive client rendering (`CompanionPanel`, `ActiveRunsBoard`, `FootprintDetailDialog`).
- **Bundle preview, Localhost MCP, Local Playwright & Reset cleanup**:
  - Allow loopback origin aliases (`localhost` / `127.0.0.1` on same port) in `BundlePreviewService` `frame-ancestors` in local loopback mode; avoid fabricating impossible wildcard `bundle.*` subdomains for `.ts.net`, `.trycloudflare.com`, or raw IP hosts.
  - Allow loopback target hosts through `fetchWithSsrfGuard` in `mcp-client.ts` only when `assertMcpRemoteUrlSecurity` already validated loopback HTTP, while still blocking non-loopback private/metadata IPs.
  - Extend `local-browser-driver.ts` to discover `chromium_headless_shell` and surface clear Ubuntu 24.04 AppArmor/root sandbox guidance; extend `browser-ssrf-proxy.ts` with post-SSRF-validation upstream proxy chaining.
  - Call `mcpCloseAll()` and `voiceService.unload()` on factory reset (`POST /api/system/reset`), `voiceService.unload()` on backup restore, and `localExecClient.shutdown()` on server exit.

### 2.3 Domainless VPS Remote Access & Beginner-Friendly Pairing
- Add `AILORA_ALLOWED_ORIGINS` (comma-separated origins) to `loadServerConfig()` and always pass `[config.publicOrigin, ...config.allowedOrigins]` into `createInteractionApp()` so reverse proxies (`Tailscale Serve`, `Cloudflare Tunnel`, `Caddy`) pass strict Origin CSRF checks without disabling them.
- Preserve strict `AILORA_MASTER_KEY` (>=32 chars) in non-loopback `production` (auto-generated with `chmod 600` in `deploy/install-vps.sh`), while skipping impossible wildcard `bundle.*` subdomains for `.ts.net`, `.trycloudflare.com`, and raw IP hosts and defaulting raw IP domains without explicit `AILORA_PUBLIC_ORIGIN` to `http://` instead of breaking cookies with bogus `https://<ip>`.
- Authenticate `/ws/voice` with single-use `/api/ws-ticket` tickets (matching `/ws` in `ws-multiplexer.ts`) so Bearer/PWA/desktop clients and strict proxies work identically to browser cookies.
- Move pairing secrets out of `?secret=` query strings into URL `#fragment` (`${origin}/#pair=<id>&secret=<secret>`), return `public_origin`, `pair_url`, and `desktop_pair_url` (`ailora://pair#origin=...&pair=...&secret=...`) from `POST /api/pairing/invites`, strip `#pair` from browser history immediately on mount, add live invite expiry timers, and add `ailora pair` CLI command printing a terminal ASCII QR code + one-click link.
- Ship `deploy/install-vps.sh` (zero-Docker Linux 4C8G + `systemd` + `voice/venv` + optional Tailscale Serve guide), update `deploy/Caddyfile` to proxy `/ws/voice` and `/ws/runner`, fix `cli.ts` to print its banner only after the HTTP socket binds, and bypass `/ws/*` in `sw.js`.

## 3. Consequences
- Zero-Docker local users can install arbitrary open-source libraries (`three`, `vite`, `esbuild`, `python` packages, Git repos) and deliver verified offline apps without Docker, without CDN CSP relaxation, and without domain allowlists.
- Personal 4C8G Linux VPS users without a custom domain get turnkey HTTPS + microphone-ready Tailscale Serve deployment and 1-scan QR pairing across browser, phone PWA, and future desktop clients.
- Security posture remains fail-closed: container isolation is automatically preferred whenever Docker `sandbox-broker` is configured, and local mode honestly declares `execution_mode: 'local_process'`.
