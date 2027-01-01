import { createHash } from 'node:crypto';
import { AiloraError } from '@ailora/protocol';
import {
  LIBRARY_REVISION_MAX_BYTES,
  LibraryRevisionSummarySchema,
  libraryRevisionStoragePath,
} from '../../db/index.js';
import {
  loadStoredBundleManifest,
  validateBundleStaticFiles,
  validateBundleSurfaceCompatibility,
} from '../../config/bundle-static.js';
import type { BackupScope, RestoredBundleEntry } from './types.js';

export const MAX_BACKUP_AVATAR_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_BACKUP_AVATAR_VIDEO_BYTES = 20 * 1024 * 1024;
export const MAX_BACKUP_AVATAR_FILE_BYTES = MAX_BACKUP_AVATAR_VIDEO_BYTES;
const BACKUP_AVATAR_REL_PATH_RE =
  /^library\/avatars\/([a-z0-9_-]{1,36})\/([a-z0-9][a-z0-9_.-]{0,80}\.(png|jpg|jpeg|webp|mp4|webm))$/i;

interface DetectedBackupAvatarMedia {
  readonly allowedExts: readonly string[];
  readonly mime: string;
  readonly kind: 'image' | 'video';
}

/**
 * Sniffs strict magic bytes aligned with `memory(action="set_avatar")`: allows only
 * PNG, JPEG, WebP images and MP4, WebM loop videos (never SVG, HTML, or scripts).
 */
export function detectBackupAvatarMediaMagic(bytes: Buffer): DetectedBackupAvatarMedia | null {
  if (bytes.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { allowedExts: ['png'], mime: 'image/png', kind: 'image' };
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { allowedExts: ['jpg', 'jpeg'], mime: 'image/jpeg', kind: 'image' };
  }
  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { allowedExts: ['webp'], mime: 'image/webp', kind: 'image' };
  }
  // MP4 / ISO BMFF: ....ftyp
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    return { allowedExts: ['mp4'], mime: 'video/mp4', kind: 'video' };
  }
  // WebM / EBML: 1A 45 DF A3 + "webm" DocType in header
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    const headerAscii = bytes.subarray(0, Math.min(bytes.length, 64)).toString('latin1');
    if (headerAscii.includes('webm')) {
      return { allowedExts: ['webm'], mime: 'video/webm', kind: 'video' };
    }
  }
  return null;
}

export function isValidBackupAvatarPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (normalized.includes('..') || normalized.includes('\0')) return false;
  return BACKUP_AVATAR_REL_PATH_RE.test(normalized);
}

export function validateBackupAvatarFile(storagePath: string, data: Buffer): void {
  const normalized = storagePath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (normalized.includes('..') || normalized.includes('\0')) {
    throw new AiloraError(
      'ERR_VALIDATION',
      `Backup contains invalid custom avatar path "${storagePath}"`,
    );
  }
  const match = BACKUP_AVATAR_REL_PATH_RE.exec(normalized);
  if (!match) {
    throw new AiloraError(
      'ERR_VALIDATION',
      `Backup contains invalid custom avatar path "${storagePath}"`,
    );
  }
  if (data.byteLength <= 0) {
    throw new AiloraError('ERR_VALIDATION', `Backup custom avatar file "${storagePath}" is empty`);
  }
  if (data.byteLength > MAX_BACKUP_AVATAR_VIDEO_BYTES) {
    throw new AiloraError(
      'ERR_VALIDATION',
      `Backup custom avatar file "${storagePath}" exceeds size limit`,
    );
  }
  const detected = detectBackupAvatarMediaMagic(data);
  if (!detected) {
    throw new AiloraError(
      'ERR_VALIDATION',
      `Backup custom avatar file "${storagePath}" failed media magic-byte validation; only PNG, JPEG, WebP, MP4, and WebM are allowed`,
    );
  }
  const ext = (match[3] ?? '').toLowerCase();
  if (!detected.allowedExts.includes(ext)) {
    throw new AiloraError(
      'ERR_VALIDATION',
      `Backup custom avatar file "${storagePath}" extension ".${ext}" does not match detected MIME type ${detected.mime}`,
    );
  }
  if (detected.kind === 'image' && data.byteLength > MAX_BACKUP_AVATAR_IMAGE_BYTES) {
    throw new AiloraError(
      'ERR_VALIDATION',
      `Backup custom avatar image "${storagePath}" exceeds maximum image size limit`,
    );
  }
}

export function validateRestoredLibraryFiles(
  scopeSet: ReadonlySet<BackupScope>,
  libraryItems: readonly Record<string, unknown>[],
  restoredLibraryRevisions: readonly Record<string, unknown>[],
  binaryFiles: ReadonlyMap<string, Buffer>,
): {
  readonly restoredBundles: Map<string, RestoredBundleEntry>;
  readonly allowedBundleBlobPaths: Set<string>;
  readonly allowedRevisionSnapshotPaths: Set<string>;
} {
  const restoredBundles = new Map<string, RestoredBundleEntry>();
  const allowedBundleBlobPaths = new Set<string>();
  const allowedRevisionSnapshotPaths = new Set<string>();

  if (scopeSet.has('settings') || scopeSet.has('library_files')) {
    for (const [storagePath, data] of binaryFiles.entries()) {
      const normalized = storagePath.replace(/\\/g, '/').replace(/^\/+/, '');
      if (normalized === 'library/avatars' || normalized.startsWith('library/avatars/')) {
        validateBackupAvatarFile(storagePath, data);
      }
    }
  }

  if (!scopeSet.has('library_files')) {
    return { restoredBundles, allowedBundleBlobPaths, allowedRevisionSnapshotPaths };
  }

  for (const item of libraryItems) {
    const itemId = String(item['id'] ?? '');
    const rawSurface = item['presentation_surface'];
    const surface =
      rawSurface === undefined || rawSurface === null ? 'micro_card' : String(rawSurface);
    if (surface !== 'micro_card' && surface !== 'app_bundle') {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Backup item "${itemId}" has invalid presentation_surface "${surface}"`,
      );
    }
    if (surface !== 'app_bundle') continue;
    const storagePath = typeof item['storage_path'] === 'string' ? item['storage_path'] : '';
    const manifestJson =
      typeof item['bundle_manifest_json'] === 'string' ? item['bundle_manifest_json'] : '';
    const loaded = loadStoredBundleManifest(storagePath, manifestJson);
    if (!loaded.ok || !loaded.manifest || !loaded.bundleId) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Backup bundle "${itemId}" has an invalid manifest: ${loaded.errors.join('; ')}`,
      );
    }
    const bundleFilesForValidation: Array<{ readonly path: string; readonly bytes: Uint8Array }> =
      [];
    for (const file of loaded.manifest.files) {
      const blobPath = `${storagePath}/blobs/${file.sha256}`;
      const blob = binaryFiles.get(blobPath);
      if (!blob) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup bundle "${itemId}" is missing blob for "${file.path}"`,
        );
      }
      const digest = createHash('sha256').update(blob).digest('hex');
      if (blob.byteLength !== file.bytes || digest !== file.sha256) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup bundle "${itemId}" failed checksum/size validation for "${file.path}"`,
        );
      }
      allowedBundleBlobPaths.add(blobPath);
      bundleFilesForValidation.push({ path: file.path, bytes: blob });
    }
    const bundleValidationErrors = [
      ...validateBundleStaticFiles(bundleFilesForValidation),
      ...validateBundleSurfaceCompatibility(bundleFilesForValidation),
    ];
    if (bundleValidationErrors.length > 0) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Backup bundle "${itemId}" failed static/surface validation: ${bundleValidationErrors
          .slice(0, 4)
          .join('; ')}`,
      );
    }
    restoredBundles.set(itemId, {
      storagePath,
      manifestJson: JSON.stringify(loaded.manifest),
    });
  }

  for (const storagePath of binaryFiles.keys()) {
    if (storagePath.startsWith('bundles/') && !allowedBundleBlobPaths.has(storagePath)) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Backup contains an unreferenced bundle blob "${storagePath}"`,
      );
    }
  }

  const restoredItemById = new Map<string, Record<string, unknown>>();
  for (const item of libraryItems) {
    restoredItemById.set(String(item['id'] ?? ''), item);
  }
  const revisionKeys = new Set<string>();
  for (const row of restoredLibraryRevisions) {
    const itemId = String(row['item_id'] ?? '');
    const item = restoredItemById.get(itemId);
    if (!item) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Backup Collection revision references missing item "${itemId}"`,
      );
    }
    const surface = item['presentation_surface'];
    if (surface === 'app_bundle') {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Backup Collection revision "${itemId}" belongs to an app bundle`,
      );
    }
    const rev = Number(row['rev']);
    if (!Number.isInteger(rev) || rev < 1) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Backup Collection revision "${itemId}" has an invalid rev`,
      );
    }
    const key = `${itemId}:${rev}`;
    if (revisionKeys.has(key)) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Backup contains duplicate Collection revision ${key}`,
      );
    }
    revisionKeys.add(key);
    const contentHash = String(row['content_hash'] ?? '');
    const storagePath = String(row['storage_path'] ?? '');
    const bytes = Number(row['bytes']);
    const chars = Number(row['chars']);
    const lines = Number(row['lines']);
    if (
      !/^[0-9a-f]{64}$/.test(contentHash) ||
      !Number.isInteger(bytes) ||
      bytes < 0 ||
      bytes > LIBRARY_REVISION_MAX_BYTES ||
      !Number.isInteger(chars) ||
      chars < 0 ||
      !Number.isInteger(lines) ||
      lines < 0 ||
      typeof row['title'] !== 'string' ||
      typeof row['created_at'] !== 'string'
    ) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Backup Collection revision "${key}" has invalid metadata`,
      );
    }
    if (storagePath !== libraryRevisionStoragePath(itemId, rev, contentHash)) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Backup Collection revision "${key}" has a non-canonical snapshot path`,
      );
    }
    let summaryValue: unknown;
    try {
      summaryValue = JSON.parse(String(row['change_summary_json'] ?? ''));
    } catch {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Backup Collection revision "${key}" has an invalid change summary`,
      );
    }
    if (!LibraryRevisionSummarySchema.safeParse(summaryValue).success) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Backup Collection revision "${key}" has an invalid change summary`,
      );
    }
    const blob = binaryFiles.get(storagePath);
    if (!blob) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Backup is missing Collection revision snapshot "${key}"`,
      );
    }
    const digest = createHash('sha256').update(blob).digest('hex');
    if (blob.byteLength !== bytes || digest !== contentHash) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Backup Collection revision snapshot "${key}" failed checksum/size validation`,
      );
    }
    allowedRevisionSnapshotPaths.add(storagePath);
  }

  for (const storagePath of binaryFiles.keys()) {
    if (
      storagePath.startsWith('library-revisions/') &&
      !allowedRevisionSnapshotPaths.has(storagePath)
    ) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Backup contains an unreferenced Collection revision snapshot "${storagePath}"`,
      );
    }
  }

  return { restoredBundles, allowedBundleBlobPaths, allowedRevisionSnapshotPaths };
}
