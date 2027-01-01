# 14 · Production Operations & Incident Runbooks

> **Document Status**: Authoritative v4.2 (2026-12-29)  
> **Scope**: Practical procedures for self-hosters and operators running Docker Compose (`deploy/compose.yaml`, 2C/2G+) or the zero-Docker personal Linux VPS / local CLI path (`deploy/install-vps.sh`, 4C/8G tuned; `pnpm start:local`).

---

## 1. First-Time Production Bootstrap

### 1.0 Zero-Docker Personal Linux VPS & Local CLI Path (ADR-0092 / ADR-0096)
- **Personal Linux VPS (recommended for 4C/8G single-user hosts)**: run `sudo bash deploy/install-vps.sh` (see [`docs/deployment-vps-remote.md`](deployment-vps-remote.md) for Tailscale Serve / Cloudflare Tunnel + Zero Trust Access setup). It installs Node 24, self-contained `pnpm@10.33.2`, optional Go/Rust/C++/ffmpeg toolchains, native Google Chrome / Chromium + `xvfb` + Ubuntu 24.04 AppArmor profile, PEP-668-safe `sherpa-onnx` voice venv, a `chmod 600 root:root` `/etc/ailora/ailora.env` (`AILORA_LOCAL_EXEC_ENABLED=true`), and a hardened `systemd` unit bound strictly to `127.0.0.1:8080`.
- **Single-machine local CLI**: run `pnpm start:local` (or `node apps/server/dist/cli.js`), which binds `127.0.0.1:8080` with external per-user seal-key custody, zero-Docker `LocalWorkspaceExecClient`, and on-demand local Chrome/Chromium.

### 1.1 Docker Compose Path (`deploy/compose.yaml`)

**One-command path (recommended)**: run `./deploy/bootstrap.sh` on Linux/macOS or `.\deploy\bootstrap.ps1` in PowerShell on Windows. The script checks Docker Engine/Desktop and Compose v2, generates `AILORA_MASTER_KEY` and `AILORA_BROKER_SECRET` into a gitignored `.env` when missing (never printing secrets; falls back to Node or `/dev/urandom` when `openssl` is absent), records the absolute `AILORA_DATA_HOST_DIR` and detected `DOCKER_GID`, prepares the data directories, pre-pulls or locally builds the pinned sandbox image, starts the default stack — `ailora-core` **plus `sandbox-broker` together** — and waits for core `/healthz` and broker `/v1/health` to pass. The sandbox is infrastructure, not a Settings switch: core never touches the Docker socket, and `sandbox-broker` is the only service allowed to spawn isolated `--network=none` jobs.

1. **Prepare Host Data Directory & Permissions**:
   ```sh
   mkdir -p /var/lib/ailora-data/{data,vault,memory/reflections,workspace/custom-skills,workspace/plugins,workspace/plugin-data,cache/packages,library,tasks,logs}
   chmod 700 /var/lib/ailora-data/vault
   # Native Linux: the distroless non-root containers run as uid 65532, and sandbox jobs as uid 10001.
   sudo chown -R 65532:65532 /var/lib/ailora-data
   chmod 777 /var/lib/ailora-data/workspace/plugin-data /var/lib/ailora-data/cache/packages
   ```
   `AILORA_DATA_HOST_DIR` MUST be an absolute host path (compose refuses to render without it). The broker sees the tree read-only at `/var/lib/ailora` (`AILORA_DATA_CONTAINER_DIR`), with only `workspace/plugin-data` and `cache/packages` mounted read-write; nested Docker binds resolve host paths from `AILORA_DATA_HOST_DIR`.
2. **Generate High-Entropy Secrets (`.env` — never commit)**:
   - `AILORA_MASTER_KEY`: `openssl rand -base64 32` (KEK input for `vault/vault.enc`; bootstrap scripts generate this automatically).
   - `AILORA_BROKER_SECRET`: `openssl rand -hex 32` (constant-time internal RPC secret shared solely by `ailora-core` and `sandbox-broker`). It also signs and verifies the HMAC-SHA256 sandbox approval tokens (`approval_token`); core and broker must share the same value and stay clock-synchronized. Default token TTL is `SANDBOX_APPROVAL_TOKEN_TTL_MS` (60s) and the broker rejects any expiry more than 10 minutes ahead; core must still authorize every `shell`/job/package/test/build/MCP/CLI/acceptance call through `ActionAuthorizer` first.
   - `DOCKER_GID`: GID of `/var/run/docker.sock` added to the broker's supplementary groups (`stat -c '%g' /var/run/docker.sock`; bootstrap detects it, Docker Desktop normally uses `0`). Without the right GID the broker still starts but reports `docker_unavailable` / degraded health.
   - `AILORA_BACKUP_PASSPHRASE`: Optional passphrase (min 8 chars) for `POST /api/backup/export` with `format:"encrypted"` and matching restore requests (a per-request passphrase overrides it). The default `.zip` export remains unencrypted; the encrypted envelope is `ailora-enc-v1` (scrypt + AES-256-GCM) and there is still no 24-word recovery kit.
   - **Images**: `AILORA_IMAGE_TAG` pins `ghcr.io/ebonyhtx/ailora-core` and `ghcr.io/ebonyhtx/ailora-sandbox-broker` (`latest` or a release semver); `AILORA_SANDBOX_IMAGE` pins `ghcr.io/ebonyhtx/ailora-sandbox` (default `ghcr.io/ebonyhtx/ailora-sandbox:latest`). Bootstrap runs `docker image inspect` and pulls/builds the sandbox image before `compose up` so missing images fail readably instead of inside an implicit `docker run`.
   - **Broker generic build profile (ADR-0088)**: `AILORA_SANDBOX_ALLOW_BUILD_NETWORK` (default `true`; set `false` for air-gapped offline sandboxes), `AILORA_SANDBOX_BUILD_EGRESS_ALLOWLIST` (default `*`, comma-separated public hostnames/wildcards intersected with vetted custom-skill `[domain, *.domain]` entries when a custom skill is active), `AILORA_SANDBOX_BUILD_EGRESS_PORTS` (default `80,443`), and `AILORA_SANDBOX_CACHE_DIR` (falling back to `AILORA_SANDBOX_PACKAGE_CACHE_DIR`, default `/var/lib/ailora/cache/packages`, mounted read-write at `/cache` during `build` jobs and read-only otherwise). On upgrade from ADR-0086, an explicit legacy `AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK=false` keeps the build network off and a legacy enabled controlled registry narrows egress to that registry's host:port and injects `NPM_CONFIG_REGISTRY`/`YARN_REGISTRY` into build containers; a new explicit `AILORA_SANDBOX_ALLOW_BUILD_NETWORK` always takes precedence (Compose passes both flags empty when unset so upgrade detection is preserved). Recreate core and broker together on upgrade (or upgrade core first then broker) because a newer broker's health payload adds `build_profile`, which older strict core clients reject, while new core safely keeps an older broker build-offline. Bootstrap creates `$AILORA_DATA_HOST_DIR/cache/packages` automatically and housekeeping never deletes it. Task-workspace build/shell/test commands run inside the isolated non-root read-only container with writable `/workspace` (`tasks/<run-id>`), `/sandbox-home` (`tasks/<run-id>-home`), `/scratch`, and `/cache` behind the SSRF-guarded egress proxy (blocking loopback, RFC1918/ULA, link-local, and cloud metadata IPs across all DNS answers while supporting IPv4-first multi-IP connection fallback) and broker HMAC `approval_token` verification without per-package approval cards; clean-room `verifier` jobs and external CLI adapters remain `--network=none`. Operators needing additional language toolchains can build/specify a custom `AILORA_SANDBOX_IMAGE` listed in the broker image allowlist.
3. **Verify First Boot & Health**:
   ```sh
   docker compose --env-file .env -f deploy/compose.yaml up -d
   docker compose --env-file .env -f deploy/compose.yaml ps
   docker compose --env-file .env -f deploy/compose.yaml exec -T ailora-core /nodejs/bin/node -e \
     "fetch('http://127.0.0.1:8080/healthz').then(r=>r.json()).then(j=>{console.log(j);process.exit(j.ok&&j.brain==='ok'?0:1)})"
   docker compose --env-file .env -f deploy/compose.yaml exec -T sandbox-broker /nodejs/bin/node -e \
     "fetch('http://127.0.0.1:9000/v1/health',{headers:{'x-ailora-broker-token':process.env.AILORA_BROKER_SECRET||''}}).then(r=>r.json()).then(j=>{console.log(j);process.exit(j.status==='ok'?0:1)})"
   ```
   `ailora-core` waits for the broker healthcheck (`depends_on: condition: service_healthy`). Confirm core `/healthz` reports `brain: "ok"` and `sandbox_ready: true`; broker health should report `status: "ok"`, `docker_ready: true`, `sandbox_image_present: true`, and empty `degraded_reasons`. If Docker or the image is unavailable, core still runs in reduced mode (sandbox-only worker tools hidden; the `runtime` field of `GET /api/settings` shows `degraded_reasons`). Store `AILORA_MASTER_KEY` (or the external seal file referenced by `AILORA_SEAL_KEY_PATH` / per-user config dir, never inside `$AILORA_DATA_DIR`) offline—there is no 24-word mnemonic recovery kit yet.

---

## 2. Zero-Loss Upgrade Procedure

1. **Drain Active Orchestrator Runs**: Call the loopback-only hook from the host/container network namespace (non-loopback Host or `X-Forwarded-For` is rejected):
   ```sh
   curl -fsS -X POST http://127.0.0.1:8080/internal/admin/drain
   ```
   Authenticated clients can use `POST /api/system/drain` (returns `draining`, `checkpointed`, `active_runs`), inspect `GET /api/system/drain`, and undo with `POST /api/system/resume`. While draining, non-GET/HEAD `/api/*` writes return `503 ERR_CONFLICT`, WAL is checkpointed with TRUNCATE, and `onDrain` triggers graceful shutdown; active browser sessions are closed with reason `shutdown`. If the endpoint is unavailable, fall back to `docker compose stop -t 60 ailora-core`. After restart, unfinished/legacy Runs are marked `interrupted` with state/artifacts preserved; `main` or the API can explicitly `resume` (checkpoint continuation) or `redo`, with `idempotency_key` deduplication preventing duplicate side effects.
2. **Create Consistent Pre-Upgrade Snapshot & Flush WAL**:
   ```sh
   sqlite3 /var/lib/ailora-data/data/ailora.db "PRAGMA wal_checkpoint(TRUNCATE); VACUUM INTO '/tmp/ailora-pre-upgrade.db';"
   ```
3. **Verify Official Image Signatures & Pull Containers** *(recommended for prebuilt GHCR releases per `ADR-0014`)*:
   ```sh
   cosign verify ghcr.io/ebonyhtx/ailora-core:v1.0.0 \
     --certificate-identity-regexp="https://github.com/Ebonyhtx/ailora/" \
     --certificate-oidc-issuer="https://token.actions.githubusercontent.com"
   gh attestation verify oci://ghcr.io/ebonyhtx/ailora-core:v1.0.0 -R Ebonyhtx/ailora
   cosign verify ghcr.io/ebonyhtx/ailora-sandbox-broker:v1.0.0 \
     --certificate-identity-regexp="https://github.com/Ebonyhtx/ailora/" \
     --certificate-oidc-issuer="https://token.actions.githubusercontent.com"
   gh attestation verify oci://ghcr.io/ebonyhtx/ailora-sandbox-broker:v1.0.0 -R Ebonyhtx/ailora
   AILORA_IMAGE_TAG=v1.0.0 AILORA_SANDBOX_IMAGE=ghcr.io/ebonyhtx/ailora-sandbox:v1.0.0 \
     docker compose --env-file .env -f deploy/compose.yaml pull
   AILORA_IMAGE_TAG=v1.0.0 AILORA_SANDBOX_IMAGE=ghcr.io/ebonyhtx/ailora-sandbox:v1.0.0 \
     docker compose --env-file .env -f deploy/compose.yaml up -d --remove-orphans
   ```
4. **Verify Post-Upgrade Integrity**:
   - Confirm `GET /healthz` returns `200 OK`.
   - Confirm unfinished Runs are marked `interrupted` with preserved state/artifacts and can be explicitly resumed (checkpoint continuation) or redone with `idempotency_key` deduplication (zero duplicate side effects).
   - Forward-only migrations apply on boot (`0001_baseline.sql` through `0007_mailbox_soft_delete.sql`, squashed per ADR-0091 and extended through ADR-0110). Take the pre-upgrade snapshot above before upgrading; persistent sandbox job metadata survives core restarts via the broker.

---

## 3. Monthly Automated Restore Drill

Run at least monthly (or after schema/Litestream upgrades) without stopping production. The script uses Node 24 `node:sqlite` (no host `sqlite3` needed), restores Litestream output or takes a transaction-consistent `VACUUM INTO` copy for `--db` into a temporary directory, always removes that directory in `finally`, and prints one JSON summary without row content or database paths:

```sh
# Litestream replica restore (install Litestream and provide its config/env; the sidecar config is deploy/litestream.yml):
node scripts/restore-drill.mjs --litestream-config deploy/litestream.yml

# Or verify the live database (safe while core is running) or an existing snapshot file:
# --db opens the source read-only and produces a transaction-consistent VACUUM INTO copy.
node scripts/restore-drill.mjs --db /var/lib/ailora-data/data/ailora.db

# Validate the drill itself (used by the nightly CI job):
node scripts/restore-drill.mjs --self-test
```

The JSON summary must report `"ok": true`, `"integrity": "ok"`, `"foreign_keys": "ok"`, `"cleaned": true`, and `counts` for `threads`/`claims`/`audit_logs`. Any integrity failure, foreign-key violation, missing table/file, or Litestream error exits nonzero with `{ "ok": false, "error": "..." }` on stderr. Record drill completion in `audit_logs`. Health diagnostics for this are available at authenticated `GET /api/system/health` (`disk`, `sqlite`, `litestream`, `sandbox_ready`); public `/healthz` only exposes `disk_state` and `litestream_configured`.

---

## 4. Incident Response Playbooks

### 4.1 Disk Usage Alert (`>= 80%` Warn / `>= 90%` Crit)
- **At `>= 80%`**: Trigger Steward housekeeping manually or wait for nightly pass to purge `cache/` and `tasks/*` older than 7 days, then run `PRAGMA wal_checkpoint(TRUNCATE)`.
- **At `>= 90%`**: Steward pauses non-essential archival indexing while keeping interactive chat and approval decisions responsive; inspect oversized files in `library/` (`du -sh /var/lib/ailora-data/*`).

### 4.2 SQLite `SQLITE_BUSY` or Oversized `-wal` File
- Confirm only **one** `ailora-core` writer instance is attached to `$AILORA_DATA_DIR/data/ailora.db` (never run parallel writers).
- Confirm startup pragmas (`journal_mode=WAL`, `busy_timeout=5000`) are active and run `PRAGMA wal_checkpoint(TRUNCATE)`.

### 4.3 Compromised Device Token
- Execute `DELETE /api/devices/:id` from another trusted device (or mark `revoked_at` on the offending device row and emit `device.revoked` in `event_log`).
- Existing Web cookies/Native Bearer hashes immediately fail verification; review recent `audit_logs` entries tied to that `granted_by_device_id`.

### 4.4 Secret Rotation (`AILORA_MASTER_KEY` / `AILORA_BROKER_SECRET`)
- **`AILORA_MASTER_KEY`**: There is currently no built-in admin CLI or HTTP endpoint for master-key rotation; `SealedVault.rotateMasterKey(current, new)` is a code/test-level method (`apps/server/src/vault/crypto.ts`). To rotate, stop `ailora-core`, back up `vault/vault.enc` and the database, and run a controlled local operator script against the compiled server module to re-wrap the existing DEK atomically (the encrypted `payload` stays untouched), then update `.env` (or the external per-user seal file at `AILORA_SEAL_KEY_PATH` / platform config dir) and restart/verify unlock. Never edit `vault.enc` by hand.
- **`AILORA_BROKER_SECRET`**: Drain active runs, update `.env`, and recreate `ailora-core` + `sandbox-broker` together so constant-time header checks and HMAC sandbox approval-token signing/verification stay synchronized; in-flight approval tokens (60s default TTL) become invalid.

### 4.5 Stuck or Circuit-Broken Runs (`escalated`)
- Query `run_incidents` (`reopen_count = 3` trips `circuit_broken`) and `run_steps` for the failing `run_id`.
- Resolve upstream issue (e.g., expired connector credential or unreachable host) before initiating a fresh Run—never override `max_cost_usd` or `max_reopens` limits globally.

### 4.6 Sandbox/Local Execution, External Runners, Direct MCP, Browser & Voice Recovery
- **Docker `sandbox-broker` mode**: check `docker compose --env-file .env -f deploy/compose.yaml logs --tail=100 sandbox-broker`, broker health (`/v1/health`: `status`, `docker_ready`, `sandbox_image_present`, `degraded_reasons`, `build_profile`, `package_profile`), and core `GET /api/settings` `runtime`. Common degraded reasons: `docker_unavailable` (verify `DOCKER_GID`), `sandbox_image_missing` (`docker pull $AILORA_SANDBOX_IMAGE` or build `deploy/docker/Dockerfile.sandbox`), `egress_proxy_unavailable`. Prune dangling stopped containers (`docker ps -a --filter label=ailora.sandbox=true`). `ERR_APPROVAL_REQUIRED`/`ERR_APPROVAL_EXPIRED`/`ERR_APPROVAL_MISMATCH` indicate missing core auth, clock skew past 60s TTL, or a `AILORA_BROKER_SECRET` mismatch.
- **Zero-Docker `LocalWorkspaceExecClient` mode (ADR-0096)**: runs directly inside `tasks/<run-id>/` with scrubbed env, isolated per-run `HOME`/`GOPATH`/`CARGO_HOME`/`TMPDIR`, and shared `/var/lib/ailora/local-exec-cache` (`AILORA_LOCAL_EXEC_ENABLED=true`). If commands fail with permission or missing-toolchain errors on Linux VPS, inspect `sudo journalctl -u ailora -n 100` and confirm `ProtectHome=true` is not hiding a `/home`-scoped binary (re-run `sudo bash deploy/install-vps.sh`).
- **External CLI agents & outbound runners (ADR-0071/0099/0102)**: legacy `codex`/`claude_code`/`http_agent` adapters are read-only history. Active external execution uses outbound `ailora-runner` (remote machines over WSS) or `SameHostRunnerManager` (same-host ACP CLIs installed/paired via Settings → `设备与备份` or `POST /api/runner/host-agents/*`). If a runner disconnects past grace, check `GET /api/runner/devices`, verify `AILORA_PUBLIC_ORIGIN` is HTTPS (and that Cloudflare Access bypasses `/api/runner/pairing/redeem` and `/ws/runner` if behind CF Tunnel), or re-pair with a fresh one-time code.
- **Direct MCP (`McpStdioPool`, ADR-0093)**: stateful local `stdio` MCP servers auto-restart on crash and can be reconnected via `POST /api/mcp-servers/:id/reconnect` (or `POST /api/mcp-servers/:id/test`); stateless `stdio_sandbox` components still require `sandbox-broker` readiness.
- **Cloud browser (Docker sidecar or native Chrome/Xvfb, ADR-0104/0105)**: in Docker mode, stop the lazy `ailora-browser` container so the broker respawns a clean instance on demand. In zero-Docker Linux VPS mode, verify `google-chrome-stable` (or `chromium`), `xvfb`, and `/etc/apparmor.d/ailora-google-chrome` (Ubuntu 24.04 userns), or set `AILORA_BROWSER_DISPLAY_MODE=headless` / `AILORA_BROWSER_NO_SANDBOX=true` only as a diagnostic fallback; check `AILORA_BROWSER_PROXY_URL` if proxying cloud browser egress. On core restart, open `browser_sessions` rows are marked `closed` (`end_reason = restart`).
- **Chrome extension v2.0.0 (`extensions/ailora-browser/`, ADR-0105/0108/0109)**: download the fresh bundle from `GET /api/browser/bridge/extension.zip`, reload it in `chrome://extensions`, open the Ailora Side Panel (auto-pairs when logged into the Ailora web tab, or paste a fresh code from `POST /api/browser/bridge/pair`), and revoke stale tokens via `POST /api/browser/bridge/tokens/:id/revoke`.
- **Local Voice ASR sidecar (`sherpa-onnx`, ADR-0095)**: check `GET /api/voice/status`, confirm `/var/lib/ailora/voice/venv/bin/python` (or `AILORA_VOICE_PYTHON_BIN`) can `import sherpa_onnx`, and re-download corrupted model packs from Settings → `分寸` → `语音输入` (SHA-256 verified; auto-unloads after 10m idle).

### 4.7 Cloudflare Tunnel Transport & Access Session Recovery (`ailora-cloudflared`, ADR-0124)
- **Slow WAN chunks or stalled lazy surfaces**: inspect `sudo journalctl -u ailora-cloudflared -n 100` (or `docker compose -f deploy/compose.yaml --profile tunnel logs cloudflared`). Remove any hardcoded `--protocol http2` flag and use `--protocol auto` with the keepalive pool settings in [`deploy/cloudflared.yml.example`](../deploy/cloudflared.yml.example) and [`deploy/ailora-cloudflared.service.example`](../deploy/ailora-cloudflared.service.example) so QUIC (UDP `7844`) is preferred.
- **Blocked UDP `7844` fallback**: if logs repeatedly report QUIC handshake timeouts against Cloudflare edge IPs on a restricted ISP/firewall, explicitly set `CLOUDFLARED_PROTOCOL=http2` (Compose) or `protocol: http2` (config template) as a deliberate fallback and confirm tunnel registration succeeds.
- **Cloudflare Access session expiry on PWA assets**: Ailora's Service Worker (`apps/web/public/sw.js`) aborts hung network fetches after 14s and refuses to cache `opaqueredirect`, non-2xx, or `text/html` responses for immutable `/assets/*` bundles, while `SurfaceBoundary` offers 1-retry, 8s timeout Retry/Close, `Esc` escape, and one-click reload to re-establish the Access session cleanly.
