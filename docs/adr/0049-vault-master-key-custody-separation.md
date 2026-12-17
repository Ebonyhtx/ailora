# ADR-0049: Vault Master-Key Custody Separation from the Data Directory

- **Status**: Accepted and implemented (2026-12-17)
- **Date**: 2026-12-17
- **Domains**: Security / Vault / Config / Operations / Testing
- **Amends**: ADR-0005, ADR-0011 (key-storage clauses only)
- **Related**: ADR-0047, ADR-0048

## Context

`vault/vault.enc` encrypts raw credentials with an Argon2id KEK wrapping a random DEK.
In development/self-hosted defaults the server previously stored the auto-generated master
key at `<dataDir>/vault/.local-seal.key` (mode `0600`) next to `vault.enc`, and a second
`ensureVaultUnlocked` helper in the interaction app generated a different UUID-derived key
on demand. Copying or backing up the data directory therefore copied the ciphertext and its
unlocking key together; the two generators could also disagree and leave an existing vault
undecryptable. Production already requires `AILORA_MASTER_KEY` (>=32 chars).

## Decision

1. **Single resolver** (`apps/server/src/vault/master-key.ts`): both startup and lazy
   settings unlock paths resolve the vault master key through `resolveVaultMasterKey`.
2. **Priority order**:
   1. `AILORA_MASTER_KEY` (environment; required in production).
   2. External per-user seal file: `AILORA_SEAL_KEY_PATH` when set; otherwise platform
      config directory — Windows `%APPDATA%\Ailora\seal.key`, other platforms
      `${XDG_CONFIG_HOME:-~/.config}/ailora/seal.key`.
   3. Legacy `<dataDir>/vault/.local-seal.key`: verified against an existing `vault.enc`
      when present, copied to the external seal path, then deleted; a verified mismatch fails
      closed instead of copying.
   4. Generate a fresh 32-byte hex key in the external seal file only when no `vault.enc`
      exists.
3. **Fail closed**: if `vault.enc` exists but no valid key is available (including an
   unwritable external path), startup throws `ERR_VAULT_LOCKED`/`ERR_VAULT_DECRYPT_FAILED`
   and never generates a new key over an existing vault.
4. **No duplicate generator**: `interaction/app.ts` lazy unlock uses a key provider injected
   by the server; when absent it throws `ERR_VAULT_LOCKED` instead of writing any seal file.
   The external seal file is written atomically (temp file mode `0600` in a `0700` directory,
   then renamed). Backups continue to exclude vault files and keys.
5. **Threat boundary honesty**: the seal file protects against copying the data directory
   alone (including backups/archive export), not against an attacker with access to the same
   OS user account. A system keychain/OS keystore integration is out of scope for this round
   and requires a future ADR (native dependency cost).

## Alternatives Considered

- **Require `AILORA_MASTER_KEY` everywhere**: safest operators path, but breaks zero-config
  local development and existing installations unless they first obtain their old seal key.
- **OS keychain integration now**: adds native/platform dependencies and headless container
  complexity; deferred.
- **Keep sibling key with chmod 600**: fails the custody-separation goal—data-directory
  copies and backups still carry both halves.

## Consequences

- `dataDir/vault` no longer contains a key file after migration; copying `vault.enc` alone
  cannot unlock the vault.
- Existing dev installs migrate automatically on first boot (verified, copied, legacy file
  removed, warning logged). Production remains explicit `AILORA_MASTER_KEY`.
- Regression tests cover path resolution (Windows/Linux/override), env precedence, external
  generation, verified legacy migration, fail-closed missing/mismatched keys, and unwritable
  seal paths (`vault-master-key.test.ts`).
