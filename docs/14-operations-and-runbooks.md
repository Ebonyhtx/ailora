# 14 · Production Operations & Incident Runbooks

> **Document Status**: Authoritative v4.1 (2026-12-15)  
> **Scope**: Practical procedures for self-hosters and operators running `deploy/compose.yaml` on 2 vCPU / 2 GB RAM appliances.

---

## 1. First-Time Production Bootstrap

**One-command path (recommended)**: run `./deploy/bootstrap.sh`. It generates `AILORA_MASTER_KEY` and `AILORA_BROKER_SECRET` into a gitignored `.env` when missing, prepares the data directories, and starts the default stack — `ailora-core` **plus `sandbox-broker` together**. The sandbox is infrastructure, not a Settings switch: core never touches the Docker socket, and `sandbox-broker` is the only service allowed to spawn isolated `--network=none` jobs.

1. **Prepare Host Data Directory & Permissions**:
   ```sh
   mkdir -p /var/lib/ailora-data/{data,vault,memory/reflections,config/skills,library,tasks,cache,logs}
   chmod 700 /var/lib/ailora-data/vault
   ```
2. **Generate High-Entropy Secrets (`.env` — never commit)**:
   - `AILORA_MASTER_KEY`: `openssl rand -base64 32` (KEK input for `vault/vault.enc`).
   - `AILORA_BROKER_SECRET`: `openssl rand -hex 32` (constant-time internal RPC secret shared solely by `ailora-core` and `sandbox-broker`). It also signs and verifies the HMAC-SHA256 sandbox approval tokens (`approval_token`); core and broker must share the same value and stay clock-synchronized. Default token TTL is `SANDBOX_APPROVAL_TOKEN_TTL_MS` (60s) and the broker rejects any expiry more than 10 minutes ahead; core must still authorize every `shell`/job/package/test/build/MCP/CLI/acceptance call through `ActionAuthorizer` first.
   - `AILORA_BACKUP_PASSPHRASE`: Optional passphrase (min 8 chars) for `POST /api/backup/export` with `format:"encrypted"` and matching restore requests (a per-request passphrase overrides it). The default `.zip` export remains unencrypted; the encrypted envelope is `ailora-enc-v1` (scrypt + AES-256-GCM) and there is still no 24-word recovery kit.
   - **Broker package profile (optional, opt-in)**: `AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK` (default `false`; set `true` only to allow `package_install` to request the broker `package` network profile), `AILORA_SANDBOX_PACKAGE_CACHE_DIR` (default `/var/lib/ailora/cache/packages`, mounted read-write at `/cache` inside the sandbox when `package_cache: true`), and `AILORA_SANDBOX_PACKAGE_REGISTRY` (required whenever package network is enabled; fail-closed if absent; a controlled mirror URL exported as `AILORA_PACKAGE_REGISTRY`, `NPM_CONFIG_REGISTRY`, `PIP_INDEX_URL`, `UV_INDEX_URL` and `GOPROXY`). Ensure the package cache directory exists under `$AILORA_DATA_HOST_DIR` when package installs are used; all other sandbox jobs remain `--network=none`.
3. **Verify First Boot & Health**:
   ```sh
   docker compose -f deploy/compose.yaml up -d
   curl -fsS http://127.0.0.1:8080/healthz
   ```
   Confirm `brain: "ok"` before pairing your first device. Store `AILORA_MASTER_KEY` (or the external seal file referenced by `AILORA_SEAL_KEY_PATH` / per-user config dir, never inside `$AILORA_DATA_DIR`) offline—there is no 24-word mnemonic recovery kit yet.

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
   cosign verify ghcr.io/ebonyhtx/ailora/ailora-core:v1.0.0 \
     --certificate-identity-regexp="https://github.com/Ebonyhtx/ailora/" \
     --certificate-oidc-issuer="https://token.actions.githubusercontent.com"
   gh attestation verify oci://ghcr.io/ebonyhtx/ailora/ailora-core:v1.0.0 -R Ebonyhtx/ailora
   docker compose -f deploy/compose.yaml pull
   docker compose -f deploy/compose.yaml up -d --remove-orphans
   ```
4. **Verify Post-Upgrade Integrity**:
   - Confirm `GET /healthz` returns `200 OK`.
   - Confirm unfinished Runs are marked `interrupted` with preserved state/artifacts and can be explicitly resumed (checkpoint continuation) or redone with `idempotency_key` deduplication (zero duplicate side effects).
   - Forward-only migrations apply on boot; ADR-0034 introduces `0012_toolchain_hardening.sql` (`boards.source_run_id`/`deliverable_key` 1:N boards, `goals.thread_id`/`routines.thread_id`, `sandbox_jobs`, `workspace_snapshots`, plan dependency columns). Take the pre-upgrade snapshot above before upgrading; persistent sandbox job metadata survives core restarts via the broker.

---

## 3. Monthly Automated Restore Drill

Run at least monthly (or after schema/Litestream upgrades) without stopping production:

```sh
rm -rf /tmp/ailora-restore-drill && mkdir -p /tmp/ailora-restore-drill
litestream restore -config deploy/litestream.yml -o /tmp/ailora-restore-drill/ailora.db /var/lib/ailora/data/ailora.db
sqlite3 /tmp/ailora-restore-drill/ailora.db "PRAGMA integrity_check;"
sqlite3 /tmp/ailora-restore-drill/ailora.db "SELECT count(*) FROM threads; SELECT count(*) FROM claims; SELECT count(*) FROM audit_logs;"
```

Confirm output prints `ok` for `PRAGMA integrity_check`, zero orphaned foreign keys (`PRAGMA foreign_key_check;`), and record drill completion in `audit_logs`.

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
- **`AILORA_MASTER_KEY`**: Re-wrap DEK inside `vault/vault.enc` atomically via Host Vault admin utility (plaintext secrets in `payload` stay untouched); update `.env` (or rotate the external per-user seal file at `AILORA_SEAL_KEY_PATH` / platform config dir) and restart `ailora-core`.
- **`AILORA_BROKER_SECRET`**: Drain active runs, update `.env`, and recreate `ailora-core` + `sandbox-broker` together so constant-time header checks and HMAC sandbox approval-token signing/verification stay synchronized; in-flight approval tokens (60s default TTL) become invalid.

### 4.5 Stuck or Circuit-Broken Runs (`escalated`)
- Query `run_incidents` (`reopen_count = 3` trips `circuit_broken`) and `run_steps` for the failing `run_id`.
- Resolve upstream issue (e.g., expired connector credential or unreachable host) before initiating a fresh Run—never override `max_cost_usd` or `max_reopens` limits globally.

### 4.6 Sandbox Broker, External CLI Agents or Lazy Browser Recovery
- Check `sandbox-broker` logs (`docker compose -f deploy/compose.yaml logs --tail=100 sandbox-broker`) and prune dangling stopped sandbox containers (`docker ps -a --filter label=ailora.sandbox=true`). Broker job routes require both `X-Ailora-Broker-Token` and a valid HMAC `approval_token`; `ERR_APPROVAL_REQUIRED`/`ERR_APPROVAL_EXPIRED`/`ERR_APPROVAL_MISMATCH` usually indicate missing/failed core authorization, clock skew beyond the 60s token TTL, or a `AILORA_BROKER_SECRET` mismatch between core and broker.
- External CLI adapters (`codex`, `claude_code`, `acp`) require the sandbox broker: they never execute on the host. If the broker or requested binary/image is unavailable, they fail closed (or suspend as an approval interruption); restore the broker and verify the pinned `DEFAULT_SANDBOX_IMAGE` / allowlist before retrying. Package installs also fail closed unless `AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK=true` and the cache/registry configuration are valid.
- For `ailora-browser` CDP freezes, stop the lazy sidecar container; the broker re-spawns a clean Chromium container on next demand. On core restart, any `browser_sessions` rows still open are marked `closed` with `end_reason = restart` so the UI never shows phantom live sessions. Browser HTML verification (`BrowserSessionManager.verifyHtml`) is fail-closed on real errors: when the sidecar or CDP URL is unavailable, a CSP-safe parseable self-contained app still passes the deterministic static floor (`smokeTestedInBrowser: false` with an explicit warning); a running browser that reports errors still blocks interactive-app publishing/finish.
- For the Chrome/Edge extension bridge, create a fresh pairing token (`POST /api/browser/bridge/pair`), update the Side Panel URL/token, grant only the intended tab, and revoke stale tokens (`POST /api/browser/bridge/tokens/:id/revoke`). Tokens are stored hashed and expire after 24h.
