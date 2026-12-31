/**
 * Public facade for workspace backup preview, selective export, encrypted envelope
 * sealing/unsealing, and validated transactional restore.
 */
export {
  BACKUP_SCOPES,
  BackupScopeSchema,
  parseBackupScopeList,
  sanitizeVoiceConfigForBackup,
  type BackupPreviewReport,
  type BackupScope,
  type BackupScopeEstimate,
  type RestoreBackupOptions,
  type ScopedSnapshotPayload,
} from './backup/types.js';
export {
  EncryptedBackupEnvelopeSchema,
  decryptBackupEnvelope,
  encryptBackupBuffer,
  type EncryptedBackupEnvelope,
} from './backup/crypto.js';
export { buildScopedSnapshot, computeBackupPreview, exportBackupZip } from './backup/export.js';
export { planAndRestoreBackup } from './backup/restore.js';
