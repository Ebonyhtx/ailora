import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scrypt,
  type ScryptOptions,
} from 'node:crypto';
import { promisify } from 'node:util';
import { AiloraError } from '@ailora/protocol';
import { z } from 'zod';

export const EncryptedBackupEnvelopeSchema = z
  .object({
    format: z.literal('ailora-enc-v1'),
    schema_version: z.literal('2.0'),
    created_at: z.string().datetime({ offset: true }),
    kdf: z
      .object({
        name: z.literal('scrypt'),
        N: z.number().int(),
        r: z.number().int(),
        p: z.number().int(),
        key_len: z.number().int(),
      })
      .strict(),
    salt_b64: z.string().min(8),
    iv_b64: z.string().min(8),
    auth_tag_b64: z.string().min(8),
    ciphertext_b64: z.string().min(16),
  })
  .strict();
export type EncryptedBackupEnvelope = z.infer<typeof EncryptedBackupEnvelopeSchema>;

const BACKUP_KDF_PARAMS = { name: 'scrypt' as const, N: 16_384, r: 8, p: 1, key_len: 32 };
const BACKUP_AAD = Buffer.from('ailora-enc-v1', 'utf8');
const scryptAsync = promisify<
  string | NodeJS.ArrayBufferView,
  string | NodeJS.ArrayBufferView,
  number,
  ScryptOptions,
  Buffer
>(
  scrypt as (
    password: string | NodeJS.ArrayBufferView,
    salt: string | NodeJS.ArrayBufferView,
    keylen: number,
    options: ScryptOptions,
    callback: (err: Error | null, derivedKey: Buffer) => void,
  ) => void,
);

/**
 * Wraps the selective backup ZIP in an authenticated AES-256-GCM envelope with a random
 * scrypt-derived key computed off the main event loop on libuv's threadpool. Passphrases are
 * never persisted or logged.
 */
export async function encryptBackupBuffer(
  zipBuffer: Buffer,
  passphrase: string,
  nowIso = new Date().toISOString(),
): Promise<EncryptedBackupEnvelope> {
  if (passphrase.length < 8) {
    throw new AiloraError('ERR_VALIDATION', 'Backup passphrase must be at least 8 characters');
  }
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = await scryptAsync(passphrase, salt, BACKUP_KDF_PARAMS.key_len, {
    N: BACKUP_KDF_PARAMS.N,
    r: BACKUP_KDF_PARAMS.r,
    p: BACKUP_KDF_PARAMS.p,
    maxmem: 64 * 1024 * 1024,
  });
  try {
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(BACKUP_AAD);
    const ciphertext = Buffer.concat([cipher.update(zipBuffer), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return EncryptedBackupEnvelopeSchema.parse({
      format: 'ailora-enc-v1',
      schema_version: '2.0',
      created_at: nowIso,
      kdf: BACKUP_KDF_PARAMS,
      salt_b64: salt.toString('base64'),
      iv_b64: iv.toString('base64'),
      auth_tag_b64: authTag.toString('base64'),
      ciphertext_b64: ciphertext.toString('base64'),
    });
  } finally {
    key.fill(0);
  }
}

export async function decryptBackupEnvelope(
  rawEnvelope: unknown,
  passphrase: string,
): Promise<Buffer> {
  const parsed = EncryptedBackupEnvelopeSchema.safeParse(rawEnvelope);
  if (!parsed.success) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid encrypted backup envelope');
  }
  const envelope = parsed.data;
  if (passphrase.length < 8) {
    throw new AiloraError('ERR_VALIDATION', 'Backup passphrase is required');
  }
  const key = await scryptAsync(
    passphrase,
    Buffer.from(envelope.salt_b64, 'base64'),
    envelope.kdf.key_len,
    {
      N: envelope.kdf.N,
      r: envelope.kdf.r,
      p: envelope.kdf.p,
      maxmem: 64 * 1024 * 1024,
    },
  );
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv_b64, 'base64'));
    decipher.setAAD(BACKUP_AAD);
    decipher.setAuthTag(Buffer.from(envelope.auth_tag_b64, 'base64'));
    return Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext_b64, 'base64')),
      decipher.final(),
    ]);
  } catch {
    throw new AiloraError(
      'ERR_VAULT_DECRYPT_FAILED',
      'Unable to decrypt backup (invalid passphrase or tampered envelope)',
    );
  } finally {
    key.fill(0);
  }
}
