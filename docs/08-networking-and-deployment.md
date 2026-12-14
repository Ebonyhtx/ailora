# 08 · Networking, Pairing, Deployment & Operations

> **Document Status**: Authoritative v4.0 (2026-12-11)  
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
6. Revocable instantly via chat (*"看看我的设备"* / *"吊销旧手机"*) or Settings → Devices.

---

## 3. Production & Development Topologies (See [`deploy/compose.yaml`](../deploy/compose.yaml))

| Service | Image / Profile | Role & Resource Hygiene |
| :--- | :--- | :--- |
| **`caddy`** | `caddy:2-alpine` (default) | Single TLS ingress, disables buffering on `/ws` and SSE |
| **`ailora-core`** | Debian distroless non-root (default) | Brain (all five layers + Approval/Vault/ModelGateway) + static Web PWA (`~100–150MB` RSS) |
| **`sandbox-broker`** | Minimal hardened broker (default) | Sole service permitted constrained Docker socket access; spawns `--network=none` `ailora-sandbox` jobs |
| **`ailora-browser`** | `mcr.microsoft.com/playwright` (lazy/on-demand) | Isolated Chromium CDP sidecar; starts lazily and sleeps after 5m idle (`0 MB` idle RAM) |
| **`litestream`** | `litestream/litestream:v0.5` (`--profile backup`) | Continuous WAL→LTX sync (`deploy/litestream.yml`) to S3/R2/B2/MinIO with SSE |
| **`cloudflared`** | `cloudflare/cloudflared` (`--profile tunnel`) | Zero-open-port HTTPS tunnel for home/CGNAT hosts |

**Lightweight Local Mode (`pnpm dev`)**: Runs `apps/server` + `apps/web` locally with `node:sqlite` (local unsandboxed tools clearly marked `[DEV-LOCAL]` in `audit_logs`).

### 3.1 Container Supply-Chain Verification & Optional Relay E2E (`ADR-0014`)
- Official container images (`ailora-core`, `ailora-broker`, `ailora-sandbox`) are built via `.github/workflows/release.yml` with **SLSA Level 3 Build Provenance**, **CycloneDX SBOM** attestations, and **keyless Sigstore Cosign OIDC** signatures.
- If a zero-trust third-party relay transport profile is added in a future release, application frames MUST wrap payloads inside ephemeral **X25519 + HKDF-SHA256 + XChaCha20-Poly1305** E2E envelopes and surface any plaintext fallback visibly in UI chrome.

---

## 4. Operations, Health & Zero-Loss Upgrades

- **`GET /healthz`**: Returns `{ ok, brain, journal_mode, active_runs }`. `litestream_lag_sec`, `disk_usage_pct`, and warn/crit thresholds are **planned** operational metrics, not in the shipped endpoint yet.
- **Disk Quota Guardrails**: `>= 80%` purges `cache/` and expired `tasks/` (>7d); `>= 90%` pauses non-critical Steward indexing while keeping chat & approvals live.
- **Drain-Snapshot-Restart Upgrade**: call the loopback-only `POST /internal/admin/drain` (or authenticated `POST /api/system/drain`, inspect via `GET /api/system/drain`, undo via `POST /api/system/resume`). Draining rejects non-GET/HEAD `/api/*` writes (`503 ERR_CONFLICT`), runs `PRAGMA wal_checkpoint(TRUNCATE)`, and triggers graceful shutdown (`onDrain`); active browser sessions close with reason `shutdown`. Then `VACUUM INTO` a snapshot, restart the container, and let the Orchestrator resume interrupted Runs via `idempotency_key`. If the hook is unreachable, fall back to `docker compose stop -t 60 ailora-core`.
