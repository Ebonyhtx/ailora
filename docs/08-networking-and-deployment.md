# 08 · Networking, Pairing, Deployment & Operations

> **Document Status**: Authoritative v4.1 (2026-12-15)  
> **Target**: Zero-config onboarding on a **2 vCPU / 2 GB RAM** VPS (`<30s` cold start) with end-to-end encrypted multi-device sync.

---

## 1. Realistic Zero-Config Connectivity

All clients connect in a **star topology** directly to the Brain via one HTTPS/WSS edge (`caddy` → `ailora-core`).

| Scenario | Transport & TLS Mechanism | Client Label |
| :--- | :--- | :--- |
| **1. Cloud VPS + Domain (Recommended)** | `caddy` on `443` (`80` for ACME HTTP-01) with automatic Let's Encrypt TLS | `直连 (TLS)` |
| **2. Same WiFi LAN** | mDNS (`_ailora._tcp.local`) + **QR-Pinned Local ECDSA TLS** (SPKI SHA-256 fingerprint pinned during QR pairing) | `局域网直连` |
| **3. Home Behind CGNAT / Zero Ports** | Outbound tunnel profile: `cloudflared` (default zero-config HTTPS) or Tailscale/Headscale; optional UPnP only with public IP + DDNS | `加密隧道` |

Paired clients race LAN mDNS (`300ms`) before transparently falling back to public/tunnel HTTPS+WSS.

---

## 2. Cryptographic QR Device Pairing (6-Step Mutual Handshake)

1. Host creates a single-use invite (`60s–180s` TTL).
2. QR encodes `{ invite_id, one_time_secret, candidate_endpoints[], lan_spki_sha256, server_x25519_pub }`.
3. Scanning client generates an ephemeral X25519 keypair and calls `POST /api/pairing/redeem` over TLS (pinning `lan_spki_sha256` on LAN).
4. Both devices compute `HKDF(shared_secret, invite_id)` and show a **6-digit SAS verification code**.
5. User confirms SAS match on host → Brain issues a 32-byte CSPRNG `device_token`, storing **only `SHA-256(device_token)`** in `devices`. Web/PWA clients receive an **`HttpOnly; Secure; SameSite=Strict` cookie** (never stored in `localStorage`, protected by strict `Origin` check); Native Mobile/Desktop store the token in OS `SecureStore` / Keychain.
6. Revocable instantly via chat (*"看看我的设备"* / *"吊销旧手机"*) or 设置 → 设备与备份.

---

## 3. Production & Development Topologies (See [`deploy/compose.yaml`](../deploy/compose.yaml))

| Service | Image / Profile | Role & Resource Hygiene |
| :--- | :--- | :--- |
| **`caddy`** | `caddy:2-alpine` (default) | Single TLS ingress, disables buffering on `/ws` and SSE |
| **`ailora-core`** | Debian distroless non-root (default); `ghcr.io/ebonyhtx/ailora-core` | Brain (all 11 server elements incl. Approval/Vault/ModelGateway) + static Web PWA (`~100–150MB` RSS); waits for broker health, <=1.5 vCPU / 768M, writes only its data mount |
| **`sandbox-broker`** | Minimal hardened broker (default); `ghcr.io/ebonyhtx/ailora-sandbox-broker` | Sole service permitted constrained Docker socket access; requires the shared broker token plus broker-verified HMAC approval tokens on every job route; spawns `--network=none` `ailora-sandbox` jobs; internal network only, healthcheck `/v1/health`, <=0.5 vCPU / 128M |
| **`ailora-browser`** | `mcr.microsoft.com/playwright` (lazy/on-demand) | Isolated Chromium CDP sidecar; starts lazily and sleeps after 5m idle (`0 MB` idle RAM) |
| **`litestream`** | `litestream/litestream:v0.5` (`--profile backup`) | Continuous WAL→LTX sync (`deploy/litestream.yml`) to S3/R2/B2/MinIO with SSE |
| **`cloudflared`** | `cloudflare/cloudflared` (`--profile tunnel`) | Zero-open-port HTTPS tunnel for home/CGNAT hosts |

**One-command bootstrap**: `./deploy/bootstrap.sh` (Linux/macOS) or `.\deploy\bootstrap.ps1` (Windows) checks Docker/Compose v2, generates `.env` secrets without printing them, creates `$AILORA_DATA_HOST_DIR` with `workspace/{custom-skills,plugins,plugin-data}` and `cache/packages`, pre-pulls or locally builds `ghcr.io/ebonyhtx/ailora-sandbox:latest`, starts the stack, and waits for both core `/healthz` and broker `/v1/health` to pass with readable failure hints. Compose wires `sandbox-broker` healthcheck (`/v1/health`) and `ailora-core` `depends_on: service_healthy`; the broker mounts `/var/run/docker.sock`, the data tree read-only, and only `workspace/plugin-data` + `cache/packages` read-write. Image tags are unified under `ghcr.io/ebonyhtx/ailora-{core,sandbox-broker,sandbox}` (`AILORA_IMAGE_TAG` / `AILORA_SANDBOX_IMAGE` pin versions).

**Lightweight Local Mode (`pnpm dev`)**: Runs `apps/server` + `apps/web` locally with `node:sqlite` (local unsandboxed tools clearly marked `[DEV-LOCAL]` in `audit_logs`). No Docker is required; the startup sandbox probe reports `sandbox_ready: false` and the worker hides sandbox-dependent tools (direct calls remain fail-closed).

**No-Docker / degraded desktop**: Core starts even when the broker is missing or Docker/image is unavailable. The async probe (`SandboxStatusProbe`) caches broker status and logs `sandbox.probe_complete` / `sandbox.probe_failed` without blocking startup; `GET /api/settings` returns the probe state as its `runtime` object (`{configured, sandbox_ready, broker_status, docker_ready, sandbox_image_present, degraded_reasons, package_profile, last_checked_at}`) and `/healthz` includes `sandbox_ready`. File/chat/web tools continue to work; `shell`/`shell_job_*`/`package_install`/`run_tests`/`run_build` are hidden from the worker prompt/tool schema until readiness returns, while external CLI adapters also report unavailable.

**Outbound HTTP(S) proxy**: when standard `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` environment variables are present (typical in WSL, container or corporate-network deployments where a model provider requires a host proxy), core calls Node 24's `http.setGlobalProxyFromEnv` once at boot so built-in `fetch` and `http(s)` clients route through the proxy. `localhost`, `127.0.0.1`, and `::1` are always appended to `NO_PROXY` so local broker/sidecar/mock traffic stays direct. Startup logs only `network.outbound_proxy_enabled` (never the proxy URL or credentials); malformed proxy URLs log `network.outbound_proxy_invalid` and continue direct. On WSL preview, run the host proxy forwarder (for example a simple TCP bridge from the WSL gateway address to the Windows loopback proxy) and pass its address via `HTTPS_PROXY` in the WSL `.env` / start script.

**Sandbox broker authorization, jobs & package profile (ADR-0034)**:
- Core authorizes every sandbox exec/job/package/test/build/MCP/CLI/acceptance request through `ActionAuthorizer` and signs a short-lived HMAC-SHA256 `approval_token` with `AILORA_BROKER_SECRET` (default TTL `SANDBOX_APPROVAL_TOKEN_TTL_MS` 60s, broker cap 10m); `sandbox-broker` verifies the token/signature/expiry/request binding on every job route and rejects missing, tampered or expired envelopes. Keep core and broker clocks synchronized and recreate both services together after rotating the secret.
- Persistent shell jobs use broker routes `/v1/jobs/start`, `/v1/jobs/list`, `/v1/jobs/:job_id/poll|write|terminate` and durable `sandbox_jobs` metadata on core; long-lived containers remain hardened (`--network=none`, `--read-only`, `--cap-drop=ALL`, `--user=10001:10001`, workspace-only mount).
- Package installs use a controlled cache: `AILORA_SANDBOX_PACKAGE_CACHE_DIR` (default `/var/lib/ailora/cache/packages`, mounted read-write at `/cache` inside the sandbox when `package_cache: true`; compose mounts only this subtree writable under the data host dir), required-when-enabled `AILORA_SANDBOX_PACKAGE_REGISTRY` mirror URL (fail-closed; broker fails fast at startup if package network is enabled without a valid http(s) mirror, and health reports `package_registry_missing`/`package_registry_invalid`; exported as `AILORA_PACKAGE_REGISTRY`, `NPM_CONFIG_REGISTRY`, `PIP_INDEX_URL`, `UV_INDEX_URL` and `GOPROXY`), and opt-in network profile `AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK=true` (default `false`; otherwise broker rejects with `ERR_SANDBOX_PACKAGE_NETWORK_DISABLED`). Health returns a non-secret `package_profile: {enabled, registry_configured, cache_dir}` plus `docker_ready`, `sandbox_image_present`, and `degraded_reasons`; package requests still require `worker_package_install` approval/grant and signed `approval_token`. Housekeeping never deletes the package cache directory. Default jobs remain `--network=none`.
- External CLI adapters (`codex`/`claude_code`/`acp`) run only inside `sandbox-broker` under `worker_external_agent` authorization and advertise availability only while the sandbox probe is ready; HTML verification uses the managed `ailora-browser` sidecar when available. When the sidecar/CDP is unavailable, `verifyInteractiveAppHtml` applies the deterministic offline static floor (1 MiB, CSP/`eval` scan, JS syntax) and returns `verifiable: true`, `smokeTestedInBrowser: false` with an explicit warning; real browser errors still fail closed.
- Plugin stdio MCP mounts are coordinated through the broker: snapshots come from `workspace/plugins/<name>` read-only at `/plugin-root`, persistent data from `workspace/plugin-data/<name>` at `/plugin-data` with quota enforcement, and the broker maps its container-local data view (`AILORA_DATA_CONTAINER_DIR`) to host paths for Docker bind mounts. Without broker readiness, stdio MCP components fail closed as unavailable.
- **Coding capabilities & LSP boundary (ADR-0066 §2.4)**: there is no built-in LSP client/server this phase. `grep`/`read`/`apply_patch`/`git`, repo map, and declared test/typecheck/build checks provide the shipped coding loop. Future on-demand diagnostics may run one-shot read-only tools through `execJob` (for example `tsc --noEmit`/`pyright`, output wrapped as untrusted data and truncated); a persistent LSP would require image pre-installation, project dependencies, persistent jobs and JSON-RPC stdio work under a new ADR. Docs do not claim LSP support.

### 3.1 Container Supply-Chain Verification & Optional Relay E2E (`ADR-0014`)
- Official container images (`ailora-core`, `ailora-sandbox-broker`, `ailora-sandbox`) are published under `ghcr.io/ebonyhtx/ailora-{core,sandbox-broker,sandbox}` (`latest` on version tags plus semver/SHA tags) via `.github/workflows/release.yml` with **SLSA Level 3 Build Provenance**, **CycloneDX SBOM** attestations, and **keyless Sigstore Cosign OIDC** signatures.
- If a zero-trust third-party relay transport profile is added in a future release, application frames MUST wrap payloads inside ephemeral **X25519 + HKDF-SHA256 + XChaCha20-Poly1305** E2E envelopes and surface any plaintext fallback visibly in UI chrome.

---

## 4. Operations, Health & Zero-Loss Upgrades

- **`GET /healthz`** (public, lightweight): Returns `{ ok, brain, journal_mode, active_runs, sandbox_ready, disk_state, litestream_configured }` where `disk_state` is `ok | warn | crit | unknown` and `litestream_configured` is boolean. It never exposes exact percentages, byte sizes, lag values, paths, or URLs (ADR-0068).
- **`GET /api/system/health`** (authenticated operational diagnostics): Returns schema-validated `{ ok, brain, journal_mode, active_runs, disk: { usage_pct, warn_pct, crit_pct, state }, litestream: { configured, lag_sec }, sqlite: { database_bytes, wal_bytes }, sandbox_ready }`. `usage_pct`/`state` are `null`/`unknown` when `statfs` fails; `litestream.lag_sec` is `null` when not configured, unreachable, or not exposed. Set `LITESTREAM_METRICS_URL=http://litestream:9090/metrics` when running `--profile backup` (the `deploy/litestream.yml` sidecar exposes Prometheus metrics on `:9090`; compose forwards the env var with an empty default, so the probe stays unconfigured unless the operator sets it). `GET /api/settings`'s `runtime` field remains the sandbox/broker readiness diagnostics view.
- **Disk Quota Guardrails**: One shared module (`steward/disk-metrics.ts`) defines `80%` warn / `90%` crit and the canonical `dataDir/data/ailora.db` path for housekeeping, health diagnostics, and SQLite byte metrics. `>= 80%` purges non-package `cache/` and expired `tasks/` (>7d) while preserving `cache/packages` for the broker package cache; `>= 90%` pauses non-critical Steward indexing while keeping chat & approvals live.
- **Restore drill**: `node scripts/restore-drill.mjs --litestream-config deploy/litestream.yml` (or `--db <snapshot>`) restores/copies into a temporary directory, checks `PRAGMA integrity_check`, `PRAGMA foreign_key_check`, and `threads`/`claims`/`audit_logs` counts, prints a JSON summary without row content, removes the temporary directory in `finally`, and exits nonzero on failure. `--self-test` validates the drill itself; nightly CI runs it without secrets.
- **Docker integration**: CI builds `deploy/docker/Dockerfile.sandbox` as `DEFAULT_SANDBOX_IMAGE` and runs the broker suite with `AILORA_REQUIRE_DOCKER_INTEGRATION=1` so a missing Docker/image fails instead of skipping.
- **Drain-Snapshot-Restart Upgrade**: call the loopback-only `POST /internal/admin/drain` (or authenticated `POST /api/system/drain`, inspect via `GET /api/system/drain`, undo via `POST /api/system/resume`). Draining rejects non-GET/HEAD `/api/*` writes (`503 ERR_CONFLICT`), runs `PRAGMA wal_checkpoint(TRUNCATE)`, and triggers graceful shutdown (`onDrain`); active browser sessions close with reason `shutdown`. Then `VACUUM INTO` a snapshot, restart the container, and let the Orchestrator resume interrupted Runs via `idempotency_key`. If the hook is unreachable, fall back to `docker compose stop -t 60 ailora-core`.
