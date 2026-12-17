import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AiloraError } from '@ailora/protocol';
import {
  resolveVaultMasterKey,
  resolveVaultSealKeyPath,
  SealedVault,
} from '../vault/index.js';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'ailora-master-key-'));
}

describe('apps/server vault master key custody', () => {
  it('resolves the external seal path per platform and honours explicit overrides', () => {
    const winAppData = ['C:', 'Users', 'demo', 'AppData', 'Roaming'].join('\\');
    const nixHome = ['', 'home', 'demo'].join('/');
    const nixConfig = [nixHome, '.config'].join('/');
    const customSeal = ['', 'tmp', 'custom-seal.key'].join('/');
    const explicitSeal = ['', 'var', 'seals', 'ailora.key'].join('/');
    expect(
      resolveVaultSealKeyPath({
        platform: 'win32',
        env: { APPDATA: winAppData },
      }),
    ).toBe(join(winAppData, 'Ailora', 'seal.key'));
    expect(
      resolveVaultSealKeyPath({
        platform: 'linux',
        env: { XDG_CONFIG_HOME: nixConfig },
      }),
    ).toBe(join(nixConfig, 'ailora', 'seal.key'));
    expect(
      resolveVaultSealKeyPath({
        platform: 'linux',
        env: { HOME: nixHome },
        sealKeyPath: customSeal,
      }),
    ).toBe(resolve(customSeal));
    expect(
      resolveVaultSealKeyPath({
        platform: 'linux',
        env: { HOME: nixHome, AILORA_SEAL_KEY_PATH: explicitSeal },
      }),
    ).toBe(resolve(explicitSeal));
  });

  it('prefers AILORA_MASTER_KEY and never creates seal files in the data directory', () => {
    const dir = tempDir();
    try {
      const dataDir = join(dir, 'data');
      const sealPath = join(dir, 'config', 'seal.key');
      const resolved = resolveVaultMasterKey({
        dataDir,
        envMasterKey: 'env-master-key-'.padEnd(40, 'x'),
        sealKeyPath: sealPath,
        env: {},
        platform: 'linux',
      });
      expect(resolved.source).toBe('env');
      expect(resolved.key.startsWith('env-master-key-')).toBe(true);
      expect(existsSync(sealPath)).toBe(false);
      expect(existsSync(join(dataDir, 'vault', '.local-seal.key'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('generates a fresh key outside dataDir when no vault or legacy key exists', () => {
    const dir = tempDir();
    try {
      const dataDir = join(dir, 'data');
      const sealPath = join(dir, 'config', 'seal.key');
      const resolved = resolveVaultMasterKey({
        dataDir,
        sealKeyPath: sealPath,
        env: {},
        platform: 'linux',
      });
      expect(resolved.source).toBe('generated_external');
      expect(resolved.sealKeyPath).toBe(sealPath);
      expect(resolved.key).toHaveLength(64);
      expect(readFileSync(sealPath, 'utf8').trim()).toBe(resolved.key);
      expect(existsSync(join(dataDir, 'vault', '.local-seal.key'))).toBe(false);
      // Second resolution reads the external seal file and returns the same key.
      const again = resolveVaultMasterKey({
        dataDir,
        sealKeyPath: sealPath,
        env: {},
        platform: 'linux',
      });
      expect(again.source).toBe('external_seal');
      expect(again.key).toBe(resolved.key);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('migrates a verified legacy seal key out of dataDir and deletes the legacy file', () => {
    const dir = tempDir();
    try {
      const dataDir = join(dir, 'data');
      const vaultDir = join(dataDir, 'vault');
      mkdirSync(vaultDir, { recursive: true });
      const legacyKey = 'legacy-seal-key-'.padEnd(40, 'l');
      const vault = new SealedVault(join(vaultDir, 'vault.enc'));
      vault.create(legacyKey);
      vault.setSecret('cred://openai', 'sk-legacy');
      vault.lock();
      const legacySealPath = join(vaultDir, '.local-seal.key');
      writeFileSync(legacySealPath, `${legacyKey}\n`, { encoding: 'utf8', mode: 0o600 });
      const sealPath = join(dir, 'config', 'seal.key');
      const resolved = resolveVaultMasterKey({
        dataDir,
        sealKeyPath: sealPath,
        env: {},
        platform: 'linux',
        verifyLegacyKey: (key) => {
          const probe = new SealedVault(join(vaultDir, 'vault.enc'));
          try {
            probe.unlock(key);
            return true;
          } catch {
            return false;
          } finally {
            probe.lock();
          }
        },
      });
      expect(resolved.source).toBe('legacy_seal_migrated');
      expect(resolved.key).toBe(legacyKey);
      expect(readFileSync(sealPath, 'utf8').trim()).toBe(legacyKey);
      expect(existsSync(legacySealPath)).toBe(false);
      const probe = new SealedVault(join(vaultDir, 'vault.enc'));
      probe.unlock(resolved.key);
      expect(probe.getSecret('cred://openai')).toBe('sk-legacy');
      probe.lock();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed without generating a new key when vault.enc exists but the key is missing or wrong', () => {
    const dir = tempDir();
    try {
      const dataDir = join(dir, 'data');
      const vaultDir = join(dataDir, 'vault');
      mkdirSync(vaultDir, { recursive: true });
      const sealPath = join(dir, 'config', 'seal.key');
      const vault = new SealedVault(join(vaultDir, 'vault.enc'));
      vault.create('existing-vault-key-'.padEnd(40, 'v'));
      vault.lock();
      expect(() =>
        resolveVaultMasterKey({
          dataDir,
          sealKeyPath: sealPath,
          env: {},
          platform: 'linux',
        }),
      ).toThrowError(AiloraError);
      expect(existsSync(sealPath)).toBe(false);
      expect(existsSync(join(vaultDir, '.local-seal.key'))).toBe(false);

      // Legacy file with a key that cannot unlock the existing vault must not be copied.
      writeFileSync(join(vaultDir, '.local-seal.key'), 'wrong-legacy-key\n', {
        encoding: 'utf8',
        mode: 0o600,
      });
      expect(() =>
        resolveVaultMasterKey({
          dataDir,
          sealKeyPath: sealPath,
          env: {},
          platform: 'linux',
          verifyLegacyKey: () => false,
        }),
      ).toThrowError(AiloraError);
      expect(existsSync(sealPath)).toBe(false);
      expect(existsSync(join(vaultDir, '.local-seal.key'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed when the external seal directory is not writable', () => {
    const dir = tempDir();
    try {
      const dataDir = join(dir, 'data');
      const blocker = join(dir, 'not-a-dir');
      writeFileSync(blocker, 'x');
      // Parent path cannot be created because it is a file.
      expect(() =>
        resolveVaultMasterKey({
          dataDir,
          sealKeyPath: join(blocker, 'seal.key'),
          env: {},
          platform: 'linux',
        }),
      ).toThrowError(AiloraError);
      expect(existsSync(join(dataDir, 'vault', '.local-seal.key'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
