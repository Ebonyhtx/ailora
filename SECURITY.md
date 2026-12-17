# Security Policy

## Architectural Security Model

Ailora operates under an **"assume prompt injection and untrusted tool outputs"** threat model. Security guarantees are enforced at architectural boundaries in code and SQLite constraints—never by relying solely on LLM system prompts. Full design details (including the `vault.enc` KEK/DEK envelope specification and post-DNS SSRF blocking) live in [`docs/07-security-and-self-mod.md`](docs/07-security-and-self-mod.md).

1. **Untrusted Data Isolation**: External inputs (emails, web pages, RSS, notifications) are framed as untrusted data with provenance and cannot trigger unapproved mutating actions.
2. **Out-of-Band Approval Gateway (`approval/`)**: Agents propose capabilities; execution requires an out-of-band authenticated client grant matching `{ connector, destination, use_case, scope, expires_at, granted_by }`. Fail-closed on unreachable clients or expired TTL.
3. **Vault & Brokered Egress (`vault/`)**: Raw secrets live exclusively in `vault/vault.enc` (AES-256-GCM + Argon2id). The master key / local seal file is kept outside the data directory by default (`AILORA_MASTER_KEY` in production, or the external per-user seal file via `AILORA_SEAL_KEY_PATH` / platform config dir) so copying or backing up the data directory does not copy the key alongside the vault; legacy data-directory seal keys are migrated out and removed on startup. Models and sandboxes see only surrogate handles (`cred://...`); secrets are injected strictly at the trusted host-side Egress boundary.
4. **Hardened Sandbox Execution (`sandbox-broker`)**: Untrusted code runs inside `--network=none`, `--read-only`, `--cap-drop=ALL` containers scoped solely to `tasks/<run-id>/`. `ailora-core` never mounts `/var/run/docker.sock`.

---

## Supported Versions

Ailora is currently in **Foundation & Architecture Specification** phase (pre-code). Security policies apply from the initial commit onward.

---

## Reporting a Vulnerability

**Do NOT open public GitHub Issues for security vulnerabilities** (especially Vault exposure, Approval bypass, sandbox escape, SSRF/egress bypass, or QR pairing/auth flaws).

Report privately via:
- **GitHub Security Advisories**: Open a private advisory on `github.com/Ebonyhtx/ailora/security/advisories/new`.
- **Include**: Affected plane/component, reproduction steps or minimal PoC, and boundary crossed.

We aim to acknowledge reports within **48 hours** and coordinate disclosure responsibly after patching.
