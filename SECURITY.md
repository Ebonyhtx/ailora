# Security Policy

## Architectural Security Model

Ailora operates under an **"assume prompt injection and untrusted tool outputs"** threat model. Security guarantees are enforced at architectural boundaries in code and SQLite constraints—never by relying solely on LLM system prompts. Full design details (including the `vault.enc` KEK/DEK envelope specification and post-DNS SSRF blocking) live in [`docs/07-security-and-self-mod.md`](docs/07-security-and-self-mod.md).

1. **Untrusted Data Isolation**: External inputs (emails, web pages, RSS, notifications) are framed as untrusted data with provenance and cannot trigger unapproved mutating actions.
2. **Out-of-Band Approval Gateway (`approval/`)**: Agents propose capabilities; execution requires an out-of-band authenticated client grant matching `{ connector, destination, use_case, scope, expires_at, granted_by }`. Fail-closed on unreachable clients or expired TTL.
3. **Vault & Brokered Egress (`vault/`)**: Raw secrets live exclusively in `vault/vault.enc` (AES-256-GCM + Argon2id). The master key / local seal file is kept outside the data directory by default (`AILORA_MASTER_KEY` in production, or the external per-user seal file via `AILORA_SEAL_KEY_PATH` / platform config dir) so copying or backing up the data directory does not copy the key alongside the vault; legacy data-directory seal keys are migrated out and removed on startup. Models and sandboxes see only surrogate handles (`cred://...`); secrets are injected only at trusted host-side boundaries—Egress/Connector after approval checks, or a managed CDP browser session after a fresh high-risk `once` approval bound to the exact origin (never into model context, logs, or sandbox environment variables).
4. **Hardened Sandbox Execution (`sandbox-broker`)**: Untrusted code runs inside `--network=none`, `--read-only`, `--cap-drop=ALL` containers scoped solely to `tasks/<run-id>/`. `ailora-core` never mounts `/var/run/docker.sock`.


### Credential Trust Boundary (`cred://`)

`cred://...` values are opaque surrogate handles, never raw secrets. Raw credentials live only in `vault/vault.enc` (AES-256-GCM + Argon2id) and are decrypted inside the `ailora-core` host process; plaintext is injected only at host-side Egress/Connector boundaries after approval checks, or by the host-side managed-CDP autofill path into a matching-origin browser page after a fresh high-risk `once` approval. Models, workers, and sandboxes receive only surrogate handles—never vault plaintext or master keys.

This is an explicit **same-process trust boundary**, not a separate-process isolation boundary: the process that hosts the agent runtime also transiently holds decrypted secrets in memory while performing host-side injection or vault operations, and the master key is available to that process from `AILORA_MASTER_KEY` or the external per-user seal file. Compromise of `ailora-core` process memory or its OS user account is therefore outside the current credential-isolation boundary; vault encryption protects at-rest copies and data-directory backups, not a compromised host process. Moving credential decryption/injection into a separate least-privilege broker process is a future hardening direction, not a current guarantee.

---

## Supported Versions

Ailora is currently at **v0.2.0 · Working Kernel** (active development). Security policies apply to the current `main` branch and tagged releases.

---

## Reporting a Vulnerability

**Do NOT open public GitHub Issues for security vulnerabilities** (especially Vault exposure, Approval bypass, sandbox escape, SSRF/egress bypass, or QR pairing/auth flaws).

Report privately via:
- **GitHub Security Advisories**: Open a private advisory on `github.com/Ebonyhtx/ailora/security/advisories/new`.
- **Include**: Affected plane/component, reproduction steps or minimal PoC, and boundary crossed.

We aim to acknowledge reports within **48 hours** and coordinate disclosure responsibly after patching.
