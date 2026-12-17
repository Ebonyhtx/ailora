# ADR 0011: Broker RPC, Vault Cryptographic Envelope, Wire Auth & DB-Enforced Invariants

- **Status**: Accepted
- **Date**: 2026-12-12

## Context
Following UI/UX alignment, an end-to-end audit of Ailora's non-UI engineering foundation identified critical invariants that previously lived only in prose rather than enforceable database constraints, cryptographic container formats, authenticated broker RPC schemas, or static boundary rules:
- Financial/high-risk `always`-approval prevention and `audit_logs` immutability must be enforced by SQLite itself, not solely application logic.
- Wire protocol documentation (`03-protocols-and-contracts.md`) still mentioned generic Bearer headers for WebSocket without specifying Web cookie + ticket auth or forbidding raw query-string tokens.
- `vault/vault.enc` key derivation parameters, key-wrapping separation, and host-side post-DNS SSRF blocking lacked a concrete byte/JSON envelope specification.
- `sandbox-broker` and lazy `ailora-browser` needed an explicit authenticated RPC schema and host-path traversal guard (`^tasks/[a-zA-Z0-9_-]+$`).

## Decision
1. **Database-Enforced Security & Structural Invariants (`apps/server/src/db/migrations/0001_initial.sql`, single source of truth; old `docs/schemas` SQL copies removed 2026-12-17)**:
   - Enforce append-only `audit_logs` via SQLite `BEFORE UPDATE` and `BEFORE DELETE` triggers (`RAISE(ABORT, ...)`).
   - Enforce `CHECK (NOT (risk_tier = 'high' AND scope = 'always'))` directly on `approvals` alongside `biometric_verified` tracking.
   - Enforce a single `main` thread per Brain via partial unique index `idx_threads_single_main`, unique `runs.idempotency_key`, and add `pairing_invites`, `config_snapshots`, `mcp_servers`, and `messages_fts`.
2. **Dual-Transport Auth & Zero Query-String Token Exposure (`docs/03-protocols-and-contracts.md`)**:
   - Web/PWA uses `HttpOnly; Secure; SameSite=Strict` cookies + strict `Origin` header validation on mutating routes (`POST`/`PATCH`/`DELETE`) and cookie-authenticated `/ws` upgrades.
   - Native Mobile/Desktop/CLI use `Authorization: Bearer <device_token>` stored in OS hardware-backed stores; `/ws` accepts `Authorization` headers or a single-use 30s `POST /api/ws-ticket` opaque ticket—never `?token=...` in URLs.
3. **`vault/vault.enc` KEK/DEK Envelope & Post-DNS SSRF Defense (`docs/07-security-and-self-mod.md`)**:
   - Tune Argon2id to `m_kib = 65536` (`64 MiB`), `t = 3`, `p = 1` for 2C/2G VPS hosts, wrapping a random 256-bit DEK under AES-256-GCM with AAD `ailora-vault-v1` and atomic `tmp → fsync → rename` writes.
   - Require post-DNS IP resolution validation + resolved-IP socket pinning on Host Egress connectors/MCP HTTP transport, blocking loopback, RFC1918 private networks, link-local/cloud metadata, CGNAT, and IPv6 ULA across all redirect hops (unless explicitly allowlisted LAN host).
4. **Authenticated `sandbox-broker` RPC & Hardened Deployment (`deploy/`)**:
   - Require constant-time verified `X-Ailora-Broker-Token` (`AILORA_BROKER_SECRET`) between `ailora-core` and `sandbox-broker`, strict `tasks/<run-id>/` regex validation, non-root `distroless` container builds, strict Caddy security headers, and concrete operator runbooks (`docs/14-operations-and-runbooks.md`).

## Consequences
- Every critical security rule (`once`-only high-risk payments, immutable `audit_logs`, broker auth, SSRF pinning, zero JSX in shared packages) is anchored at the schema, container, ESLint, and CI layers before application code begins.
- Future code implementations in `apps/server`, `services/sandbox-broker`, and `packages/*` must satisfy these contracts and the deterministic golden eval suite (`evals/run-evals.mjs` via `evals/local-harness.mjs`; Promptfoo removed by ADR-0054).