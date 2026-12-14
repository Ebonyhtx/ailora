# 14 · Production Operations & Incident Runbooks

> **Document Status**: Authoritative v4.0 (2026-12-12)  
> **Scope**: Practical procedures for self-hosters and operators running `deploy/compose.yaml` on 2 vCPU / 2 GB RAM appliances.

---

## 1. First-Time Production Bootstrap

**One-command path (recommended)**: run `./deploy/bootstrap.sh`. It generates `AILORA_MASTER_KEY` and `AILORA_BROKER_SECRET` into a gitignored `.env` when missing, prepares the data directories, and starts the default stack — `ailora-core` **plus `sandbox-broker` together**. The sandbox is infrastructure, not a Settings switch: core never touches the Docker socket, and `sandbox-broker` is the only service allowed to spawn isolated `--network=none` jobs.

1. **Prepare Host Data Directory & Permissions**:
   ```sh
   mkdir -p /var/lib/ailora-data/{data,vault,memory/reflections,memory/inbox,config/skills,library,tasks,cache,logs}
   chmod 700 /var/lib/ailora-data/vault
   ```
2. **Generate High-Entropy Secrets (`.env` — never commit)**:
   - `AILORA_MASTER_KEY`: `openssl rand -base64 32` (KEK input for `vault/vault.enc`).
   - `AILORA_BROKER_SECRET`: `openssl rand -hex 32` (constant-time internal RPC secret shared solely by `ailora-core` and `sandbox-broker`).
   - `AILORA_BACKUP_PASSPHRASE`: Optional passphrase (min 8 chars) for `POST /api/backup/export` with `format:"encrypted"` and matching restore requests (a per-request passphrase overrides it). The default `.zip` export remains unencrypted; the encrypted envelope is `ailora-enc-v1` (scrypt + AES-256-GCM) and there is still no 24-word recovery kit.
3. **Verify First Boot & Health**:
   ```sh
   docker compose -f deploy/compose.yaml up -d
   curl -fsS http://127.0.0.1:8080/healthz
   ```
   Confirm `brain: "ok"` before pairing your first device. Store `AILORA_MASTER_KEY` (or the local `vault/.local-seal.key`) offline—there is no 24-word mnemonic recovery kit yet.

---

## 2. Zero-Loss Upgrade Procedure

1. **Drain Active Orchestrator Runs**: Call the loopback-only hook from the host/container network namespace (non-loopback Host or `X-Forwarded-For` is rejected):
   ```sh
   curl -fsS -X POST http://127.0.0.1:8080/internal/admin/drain
   ```
   Authenticated clients can use `POST /api/system/drain` (returns `draining`, `checkpointed`, `active_runs`), inspect `GET /api/system/drain`, and undo with `POST /api/system/resume`. While draining, non-GET/HEAD `/api/*` writes return `503 ERR_CONFLICT`, WAL is checkpointed with TRUNCATE, and `onDrain` triggers graceful shutdown; active browser sessions are closed with reason `shutdown`. If the endpoint is unavailable, fall back to `docker compose stop -t 60 ailora-core`. Runs resume from checkpoints with `idempotency_key` deduplication after restart.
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
   - Confirm interrupted Runs resume cleanly using `idempotency_key` deduplication (zero duplicate side effects).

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
- **`AILORA_MASTER_KEY`**: Re-wrap DEK inside `vault/vault.enc` atomically via Host Vault admin utility (plaintext secrets in `payload` stay untouched; update `.env` and restart `ailora-core`).
- **`AILORA_BROKER_SECRET`**: Drain active runs, update `.env`, and recreate `ailora-core` + `sandbox-broker` together so constant-time header checks stay synchronized.

### 4.5 Stuck or Circuit-Broken Runs (`escalated`)
- Query `run_incidents` (`reopen_count = 3` trips `circuit_broken`) and `run_steps` for the failing `run_id`.
- Resolve upstream issue (e.g., expired connector credential or unreachable host) before initiating a fresh Run—never override `max_cost_usd` or `max_reopens` limits globally.

### 4.6 Sandbox Broker or Lazy Browser Recovery
- Check `sandbox-broker` logs (`docker compose -f deploy/compose.yaml logs --tail=100 sandbox-broker`) and prune dangling stopped sandbox containers (`docker ps -a --filter label=ailora.sandbox=true`).
- For `ailora-browser` CDP freezes, stop the lazy sidecar container; the broker re-spawns a clean Chromium container on next demand. On core restart, any `browser_sessions` rows still open are marked `closed` with `end_reason = restart` so the UI never shows phantom live sessions.
- For the Chrome/Edge extension bridge, create a fresh pairing token (`POST /api/browser/bridge/pair`), update the Side Panel URL/token, grant only the intended tab, and revoke stale tokens (`POST /api/browser/bridge/tokens/:id/revoke`). Tokens are stored hashed and expire after 24h.
