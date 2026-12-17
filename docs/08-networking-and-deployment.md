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
| **`ailora-core`** | Debian distroless non-root (default) | Brain (all 11 server elements incl. Approval/Vault/ModelGateway) + static Web PWA (`~100–150MB` RSS) |
| **`sandbox-broker`** | Minimal hardened broker (default) | Sole service permitted constrained Docker socket access; requires the shared broker token plus broker-verified HMAC approval tokens on every job route; spawns `--network=none` `ailora-sandbox` jobs |
| **`ailora-browser`** | `mcr.microsoft.com/playwright` (lazy/on-demand) | Isolated Chromium CDP sidecar; starts lazily and sleeps after 5m idle (`0 MB` idle RAM) |
| **`litestream`** | `litestream/litestream:v0.5` (`--profile backup`) | Continuous WAL→LTX sync (`deploy/litestream.yml`) to S3/R2/B2/MinIO with SSE |
| **`cloudflared`** | `cloudflare/cloudflared` (`--profile tunnel`) | Zero-open-port HTTPS tunnel for home/CGNAT hosts |

**Lightweight Local Mode (`pnpm dev`)**: Runs `apps/server` + `apps/web` locally with `node:sqlite` (local unsandboxed tools clearly marked `[DEV-LOCAL]` in `audit_logs`).

**Outbound HTTP(S) proxy**: when standard `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` environment variables are present (typical in WSL, container or corporate-network deployments where a model provider requires a host proxy), core calls Node 24's `http.setGlobalProxyFromEnv` once at boot so built-in `fetch` and `http(s)` clients route through the proxy. `localhost`, `127.0.0.1`, and `::1` are always appended to `NO_PROXY` so local broker/sidecar/mock traffic stays direct. Startup logs only `network.outbound_proxy_enabled` (never the proxy URL or credentials); malformed proxy URLs log `network.outbound_proxy_invalid` and continue direct. On WSL preview, run the host proxy forwarder (for example a simple TCP bridge from the WSL gateway address to the Windows loopback proxy) and pass its address via `HTTPS_PROXY` in the WSL `.env` / start script.

**Sandbox broker authorization, jobs & package profile (ADR-0034)**:
- Core authorizes every sandbox exec/job/package/test/build/MCP/CLI/acceptance request through `ActionAuthorizer` and signs a short-lived HMAC-SHA256 `approval_token` with `AILORA_BROKER_SECRET` (default TTL `SANDBOX_APPROVAL_TOKEN_TTL_MS` 60s, broker cap 10m); `sandbox-broker` verifies the token/signature/expiry/request binding on every job route and rejects missing, tampered or expired envelopes. Keep core and broker clocks synchronized and recreate both services together after rotating the secret.
- Persistent shell jobs use broker routes `/v1/jobs/start`, `/v1/jobs/list`, `/v1/jobs/:job_id/poll|write|terminate` and durable `sandbox_jobs` metadata on core; long-lived containers remain hardened (`--network=none`, `--read-only`, `--cap-drop=ALL`, `--user=10001:10001`, workspace-only mount).
- Package installs use a controlled cache: `AILORA_SANDBOX_PACKAGE_CACHE_DIR` (default `/var/lib/ailora/cache/packages`, mounted read-write at `/cache` inside the sandbox when `package_cache: true`), required-when-enabled `AILORA_SANDBOX_PACKAGE_REGISTRY` mirror URL (fail-closed if omitted; exported as `AILORA_PACKAGE_REGISTRY`, `NPM_CONFIG_REGISTRY`, `PIP_INDEX_URL`, `UV_INDEX_URL` and `GOPROXY` so package managers target the controlled mirror), and opt-in network profile `AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK=true` (default `false`; otherwise package-network requests fail closed). Default jobs remain `--network=none`.
- External CLI adapters (`codex`/`claude_code`/`acp`) run only inside `sandbox-broker` under `worker_external_agent` authorization; HTML verification uses the managed `ailora-browser` sidecar when available. When the sidecar/CDP is unavailable, `verifyInteractiveAppHtml` applies the deterministic offline static floor (1 MiB, CSP/`eval` scan, JS syntax) and returns `verifiable: true`, `smokeTestedInBrowser: false` with an explicit warning; real browser errors still fail closed.

### 3.1 Container Supply-Chain Verification & Optional Relay E2E (`ADR-0014`)
- Official container images (`ailora-core`, `ailora-broker`, `ailora-sandbox`) are built via `.github/workflows/release.yml` with **SLSA Level 3 Build Provenance**, **CycloneDX SBOM** attestations, and **keyless Sigstore Cosign OIDC** signatures.
- If a zero-trust third-party relay transport profile is added in a future release, application frames MUST wrap payloads inside ephemeral **X25519 + HKDF-SHA256 + XChaCha20-Poly1305** E2E envelopes and surface any plaintext fallback visibly in UI chrome.

---

## 4. Operations, Health & Zero-Loss Upgrades

- **`GET /healthz`**: Returns `{ ok, brain, journal_mode, active_runs }`. `litestream_lag_sec`, `disk_usage_pct`, and warn/crit thresholds are **planned** operational metrics, not in the shipped endpoint yet.
- **Disk Quota Guardrails**: `>= 80%` purges `cache/` and expired `tasks/` (>7d); `>= 90%` pauses non-critical Steward indexing while keeping chat & approvals live.
- **Drain-Snapshot-Restart Upgrade**: call the loopback-only `POST /internal/admin/drain` (or authenticated `POST /api/system/drain`, inspect via `GET /api/system/drain`, undo via `POST /api/system/resume`). Draining rejects non-GET/HEAD `/api/*` writes (`503 ERR_CONFLICT`), runs `PRAGMA wal_checkpoint(TRUNCATE)`, and triggers graceful shutdown (`onDrain`); active browser sessions close with reason `shutdown`. Then `VACUUM INTO` a snapshot, restart the container, and let the Orchestrator resume interrupted Runs via `idempotency_key`. If the hook is unreachable, fall back to `docker compose stop -t 60 ailora-core`.
