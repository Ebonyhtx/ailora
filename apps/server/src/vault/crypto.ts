import {
  argon2Sync,
  createCipheriv,
  createDecipheriv,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { AiloraError, CredentialHandleSchema, safeJsonParse } from '@ailora/protocol';

const VAULT_AAD = Buffer.from('ailora-vault-v1', 'utf8');
const VAULT_KDF_PARAMS = {
  alg: 'argon2id',
  m_kib: 65536,
  t: 3,
  p: 1,
} as const;

const AesGcmBoxSchema = z
  .object({
    alg: z.literal('aes-256-gcm'),
    iv_b64: z.string().min(1),
    tag_b64: z.string().min(1),
    ciphertext_b64: z.string().min(1),
  })
  .strict();

export const VaultEnvelopeSchema = z
  .object({
    version: z.literal(1),
    kdf: z
      .object({
        alg: z.literal('argon2id'),
        m_kib: z.number().int().positive(),
        t: z.number().int().positive(),
        p: z.number().int().positive(),
        salt_b64: z.string().min(1),
      })
      .strict(),
    wrapped_dek: AesGcmBoxSchema,
    payload: AesGcmBoxSchema,
  })
  .strict();

export type VaultEnvelope = z.infer<typeof VaultEnvelopeSchema>;

const VaultPayloadSchema = z
  .object({
    secrets: z.record(CredentialHandleSchema, z.string()),
    updated_at: z.string().datetime({ offset: true }),
  })
  .strict();

type AesGcmBox = z.infer<typeof AesGcmBoxSchema>;

function deriveKek(masterKey: string, salt: Buffer, params: VaultEnvelope['kdf']): Buffer {
  return argon2Sync('argon2id', {
    message: Buffer.from(masterKey, 'utf8'),
    nonce: salt,
    memory: params.m_kib,
    passes: params.t,
    parallelism: params.p,
    tagLength: 32,
  });
}

function sealBox(key: Buffer, plaintext: Buffer): AesGcmBox {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(VAULT_AAD);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    alg: 'aes-256-gcm',
    iv_b64: iv.toString('base64'),
    tag_b64: tag.toString('base64'),
    ciphertext_b64: encrypted.toString('base64'),
  };
}

function openBox(key: Buffer, box: AesGcmBox): Buffer {
  const iv = Buffer.from(box.iv_b64, 'base64');
  const tag = Buffer.from(box.tag_b64, 'base64');
  const ciphertext = Buffer.from(box.ciphertext_b64, 'base64');
  if (iv.length !== 12 || tag.length !== 16) {
    throw new AiloraError('ERR_VAULT_CORRUPT', 'Invalid AES-256-GCM box parameters');
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(VAULT_AAD);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch (error) {
    throw new AiloraError('ERR_VAULT_DECRYPT_FAILED', 'Failed to decrypt vault envelope', {
      cause: error,
    });
  }
}

function atomicWriteFile0600(filePath: string, data: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  writeFileSync(tmpPath, data, { encoding: 'utf8', mode: 0o600 });
  const fd = openSync(tmpPath, 'r+');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmpPath, filePath);
}

export interface SecretObserver {
  registerSecret(secret: string): void;
  clearSecrets?(): void;
}

/**
 * Encrypted local Vault (`vault/vault.enc`) using Argon2id KEK + AES-256-GCM wrapped 256-bit DEK
 * (`docs/07-security-and-self-mod.md` Section 2.3.1).
 */
export class SealedVault {
  private dek: Buffer | null = null;
  private wrappedDekBox: AesGcmBox | null = null;
  private kdfParams: VaultEnvelope['kdf'] | null = null;
  private secrets = new Map<string, string>();
  private unlocked = false;

  constructor(
    private readonly vaultPath: string,
    private readonly observer?: SecretObserver | undefined,
  ) {}

  get isUnlocked(): boolean {
    return this.unlocked && this.dek !== null;
  }

  /**
   * Unlocks an existing vault file or creates a fresh sealed vault if none exists yet.
   */
  unlockOrCreate(masterKey: string): void {
    if (existsSync(this.vaultPath)) {
      this.unlock(masterKey);
    } else {
      this.create(masterKey);
    }
  }

  create(masterKey: string): void {
    if (!masterKey || masterKey.length < 16) {
      throw new AiloraError(
        'ERR_VAULT_LOCKED',
        'Master key must contain at least 16 characters to initialize vault',
      );
    }
    const salt = randomBytes(16);
    const kdf: VaultEnvelope['kdf'] = {
      ...VAULT_KDF_PARAMS,
      salt_b64: salt.toString('base64'),
    };
    const kek = deriveKek(masterKey, salt, kdf);
    const newDek = randomBytes(32);

    try {
      const wrappedDek = sealBox(kek, newDek);
      const initialPayload = VaultPayloadSchema.parse({
        secrets: {},
        updated_at: new Date().toISOString(),
      });
      const payloadBox = sealBox(newDek, Buffer.from(JSON.stringify(initialPayload), 'utf8'));

      const envelope: VaultEnvelope = {
        version: 1,
        kdf,
        wrapped_dek: wrappedDek,
        payload: payloadBox,
      };
      atomicWriteFile0600(this.vaultPath, JSON.stringify(envelope, null, 2));

      this.lock();
      this.dek = newDek;
      this.wrappedDekBox = wrappedDek;
      this.kdfParams = kdf;
      this.secrets = new Map();
      this.unlocked = true;
    } catch (error) {
      newDek.fill(0);
      throw error;
    } finally {
      kek.fill(0);
    }
  }

  unlock(masterKey: string): void {
    if (!existsSync(this.vaultPath)) {
      throw new AiloraError('ERR_VAULT_LOCKED', `Vault file not found at ${this.vaultPath}`);
    }
    const raw = readFileSync(this.vaultPath, 'utf8');
    const envelope = safeJsonParse(raw, VaultEnvelopeSchema);
    const salt = Buffer.from(envelope.kdf.salt_b64, 'base64');
    if (salt.length !== 16) {
      throw new AiloraError('ERR_VAULT_CORRUPT', 'Invalid KDF salt length in vault');
    }

    const kek = deriveKek(masterKey, salt, envelope.kdf);
    let unwrappedDek: Buffer | null = null;
    try {
      unwrappedDek = openBox(kek, envelope.wrapped_dek);
      if (unwrappedDek.length !== 32) {
        throw new AiloraError('ERR_VAULT_CORRUPT', 'Unwrapped DEK length mismatch');
      }
      const payloadBuf = openBox(unwrappedDek, envelope.payload);
      let payloadJson: z.infer<typeof VaultPayloadSchema>;
      try {
        payloadJson = safeJsonParse(payloadBuf.toString('utf8'), VaultPayloadSchema);
      } finally {
        payloadBuf.fill(0);
      }

      this.lock();
      this.dek = unwrappedDek;
      unwrappedDek = null;
      this.wrappedDekBox = envelope.wrapped_dek;
      this.kdfParams = envelope.kdf;
      this.secrets = new Map(Object.entries(payloadJson.secrets));
      this.unlocked = true;

      for (const value of this.secrets.values()) {
        this.observer?.registerSecret(value);
      }
    } finally {
      kek.fill(0);
      if (unwrappedDek) {
        unwrappedDek.fill(0);
      }
    }
  }

  setSecret(handle: string, plaintext: string): void {
    const validatedHandle = CredentialHandleSchema.parse(handle);
    if (!this.isUnlocked || !this.dek || !this.wrappedDekBox || !this.kdfParams) {
      throw new AiloraError('ERR_VAULT_LOCKED', 'Vault is locked');
    }
    this.secrets.set(validatedHandle, plaintext);
    this.observer?.registerSecret(plaintext);
    this.persistCurrentPayload();
  }

  getSecret(handle: string): string {
    const validatedHandle = CredentialHandleSchema.parse(handle);
    if (!this.isUnlocked || !this.dek) {
      throw new AiloraError('ERR_VAULT_LOCKED', 'Vault is locked');
    }
    const secret = this.secrets.get(validatedHandle);
    if (secret === undefined) {
      throw new AiloraError(
        'ERR_VAULT_HANDLE_MISSING',
        `Secret handle "${validatedHandle}" is not bound in vault`,
      );
    }
    return secret;
  }

  deleteSecret(handle: string): boolean {
    const validatedHandle = CredentialHandleSchema.parse(handle);
    if (!this.isUnlocked || !this.dek) {
      throw new AiloraError('ERR_VAULT_LOCKED', 'Vault is locked');
    }
    const existed = this.secrets.delete(validatedHandle);
    if (existed) {
      this.persistCurrentPayload();
    }
    return existed;
  }

  listHandles(): readonly string[] {
    if (!this.isUnlocked) {
      throw new AiloraError('ERR_VAULT_LOCKED', 'Vault is locked');
    }
    return [...this.secrets.keys()].sort();
  }

  /**
   * Re-wraps the existing 256-bit DEK under a fresh Argon2id KEK derived from `newMasterKey`.
   */
  rotateMasterKey(currentMasterKey: string, newMasterKey: string): void {
    if (!newMasterKey || newMasterKey.length < 16) {
      throw new AiloraError('ERR_VALIDATION', 'New master key must contain at least 16 characters');
    }
    // Verify current master key prior to rotation cleanly.
    const raw = readFileSync(this.vaultPath, 'utf8');
    const currentEnvelope = safeJsonParse(raw, VaultEnvelopeSchema);
    const currentSalt = Buffer.from(currentEnvelope.kdf.salt_b64, 'base64');
    const oldKek = deriveKek(currentMasterKey, currentSalt, currentEnvelope.kdf);
    let verifiedDek: Buffer;
    try {
      verifiedDek = openBox(oldKek, currentEnvelope.wrapped_dek);
    } finally {
      oldKek.fill(0);
    }

    const newSalt = randomBytes(16);
    const newKdf: VaultEnvelope['kdf'] = {
      ...VAULT_KDF_PARAMS,
      salt_b64: newSalt.toString('base64'),
    };
    const newKek = deriveKek(newMasterKey, newSalt, newKdf);
    try {
      if (this.dek && timingSafeEqual(this.dek, verifiedDek) === false) {
        throw new AiloraError('ERR_VAULT_CORRUPT', 'Unlocked DEK diverged from vault file');
      }
      const nextWrappedDek = sealBox(newKek, verifiedDek);
      const nextEnvelope: VaultEnvelope = {
        version: 1,
        kdf: newKdf,
        wrapped_dek: nextWrappedDek,
        payload: currentEnvelope.payload,
      };
      atomicWriteFile0600(this.vaultPath, JSON.stringify(nextEnvelope, null, 2));
      this.wrappedDekBox = nextWrappedDek;
      this.kdfParams = newKdf;
    } finally {
      newKek.fill(0);
      verifiedDek.fill(0);
    }
  }

  lock(): void {
    if (this.dek) {
      this.dek.fill(0);
      this.dek = null;
    }
    this.wrappedDekBox = null;
    this.kdfParams = null;
    this.secrets.clear();
    this.unlocked = false;
  }

  private persistCurrentPayload(): void {
    if (!this.dek || !this.wrappedDekBox || !this.kdfParams) {
      throw new AiloraError('ERR_VAULT_LOCKED', 'Vault is locked');
    }
    const payload = VaultPayloadSchema.parse({
      secrets: Object.fromEntries(this.secrets.entries()),
      updated_at: new Date().toISOString(),
    });
    const payloadBuf = Buffer.from(JSON.stringify(payload), 'utf8');
    let payloadBox: AesGcmBox;
    try {
      payloadBox = sealBox(this.dek, payloadBuf);
    } finally {
      payloadBuf.fill(0);
    }
    const envelope: VaultEnvelope = {
      version: 1,
      kdf: this.kdfParams,
      wrapped_dek: this.wrappedDekBox,
      payload: payloadBox,
    };
    atomicWriteFile0600(this.vaultPath, JSON.stringify(envelope, null, 2));
  }
}
