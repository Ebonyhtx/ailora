import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { AiloraError } from '@ailora/protocol';

export type VaultMasterKeySource =
  | 'env'
  | 'external_seal'
  | 'legacy_seal_migrated'
  | 'generated_external';

export interface ResolveVaultMasterKeyInput {
  /** Ailora data directory (contains `vault/vault.enc` and possibly the legacy `vault/.local-seal.key`). */
  readonly dataDir: string;
  /** `AILORA_MASTER_KEY` from validated config; takes precedence when non-empty. */
  readonly envMasterKey?: string | undefined;
  /** Optional explicit external seal path (`AILORA_SEAL_KEY_PATH`); overrides the platform default. */
  readonly sealKeyPath?: string | undefined;
  /** Environment used to resolve the per-user config directory (injectable for tests). */
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  /**
   * Verifies that a legacy seal key can still unlock an existing `vault.enc` before it is
   * migrated out of the data directory. When the vault exists and verification fails the
   * resolver fails closed instead of overwriting/copying an unusable key.
   */
  readonly verifyLegacyKey?: ((key: string) => boolean) | undefined;
}

export interface ResolvedVaultMasterKey {
  readonly key: string;
  readonly source: VaultMasterKeySource;
  /** External per-user seal path (not inside the data directory) used for local key storage. */
  readonly sealKeyPath: string;
  /** Legacy path when a key was migrated out of the data directory. */
  readonly legacySealPath?: string | undefined;
}

/**
 * Resolves the per-user external seal-file location. The key never lives under the Ailora
 * data directory by default, so copying/backing up the data directory does not copy the
 * encryption key alongside `vault.enc`.
 */
export function resolveVaultSealKeyPath(input: {
  readonly sealKeyPath?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly platform?: NodeJS.Platform | undefined;
} = {}): string {
  const explicit = input.sealKeyPath?.trim();
  if (explicit) return resolve(explicit);
  const env = input.env ?? process.env;
  const envPath = env['AILORA_SEAL_KEY_PATH']?.trim();
  if (envPath) return resolve(envPath);
  const platform = input.platform ?? process.platform;
  if (platform === 'win32') {
    const appData =
      env['APPDATA']?.trim() ||
      join(env['USERPROFILE']?.trim() || homedir(), 'AppData', 'Roaming');
    return join(appData, 'Ailora', 'seal.key');
  }
  const configHome =
    env['XDG_CONFIG_HOME']?.trim() || join(env['HOME']?.trim() || homedir(), '.config');
  return join(configHome, 'ailora', 'seal.key');
}

function readSealFile(path: string, label: string): string {
  let key = '';
  try {
    key = readFileSync(path, 'utf8').trim();
  } catch (error) {
    throw new AiloraError('ERR_VAULT_LOCKED', `Failed to read ${label} at ${path}`, {
      cause: error,
    });
  }
  if (!key) {
    throw new AiloraError('ERR_VAULT_LOCKED', `${label} at ${path} is empty`);
  }
  return key;
}

function writeExternalSealFile(path: string, key: string): void {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const tmpPath = `${path}.tmp`;
    writeFileSync(tmpPath, `${key}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, path);
  } catch (error) {
    throw new AiloraError(
      'ERR_VAULT_LOCKED',
      `Cannot write vault seal file at ${path}; set AILORA_MASTER_KEY or AILORA_SEAL_KEY_PATH to a writable location`,
      { cause: error },
    );
  }
}

/**
 * Resolves the vault master key in priority order:
 *   1. `AILORA_MASTER_KEY` (env; required in production by config validation)
 *   2. external per-user seal file (`AILORA_SEAL_KEY_PATH` or platform config dir)
 *   3. legacy `<dataDir>/vault/.local-seal.key` (verified, copied out, then removed)
 *   4. generate a fresh key in the external seal file only when no `vault.enc` exists
 *
 * When `vault.enc` exists but no valid key can be obtained, this fails closed and never
 * generates a new key that would make the existing vault undecryptable.
 */
export function resolveVaultMasterKey(
  input: ResolveVaultMasterKeyInput,
): ResolvedVaultMasterKey {
  const sealKeyPath = resolveVaultSealKeyPath({
    ...(input.sealKeyPath !== undefined ? { sealKeyPath: input.sealKeyPath } : {}),
    ...(input.env !== undefined ? { env: input.env } : {}),
    ...(input.platform !== undefined ? { platform: input.platform } : {}),
  });
  const envKey = input.envMasterKey?.trim();
  if (envKey) {
    return { key: envKey, source: 'env', sealKeyPath };
  }
  if (existsSync(sealKeyPath)) {
    return {
      key: readSealFile(sealKeyPath, 'vault seal key file'),
      source: 'external_seal',
      sealKeyPath,
    };
  }
  const vaultPath = join(input.dataDir, 'vault', 'vault.enc');
  const legacySealPath = join(input.dataDir, 'vault', '.local-seal.key');
  if (existsSync(legacySealPath)) {
    const legacyKey = readSealFile(legacySealPath, 'legacy vault seal key file');
    if (
      existsSync(vaultPath) &&
      input.verifyLegacyKey &&
      !input.verifyLegacyKey(legacyKey)
    ) {
      throw new AiloraError(
        'ERR_VAULT_DECRYPT_FAILED',
        'Legacy seal key cannot unlock the existing vault; set AILORA_MASTER_KEY or AILORA_SEAL_KEY_PATH explicitly',
      );
    }
    writeExternalSealFile(sealKeyPath, legacyKey);
    try {
      unlinkSync(legacySealPath);
    } catch {
      // Key is already safely copied out; leaving a stale legacy file is non-fatal but
      // should be reported by the caller for manual cleanup.
    }
    return {
      key: legacyKey,
      source: 'legacy_seal_migrated',
      sealKeyPath,
      legacySealPath,
    };
  }
  if (existsSync(vaultPath)) {
    throw new AiloraError(
      'ERR_VAULT_LOCKED',
      `Vault exists at ${vaultPath} but no master key is configured; set AILORA_MASTER_KEY or AILORA_SEAL_KEY_PATH`,
    );
  }
  const generated = randomBytes(32).toString('hex');
  writeExternalSealFile(sealKeyPath, generated);
  return { key: generated, source: 'generated_external', sealKeyPath };
}
