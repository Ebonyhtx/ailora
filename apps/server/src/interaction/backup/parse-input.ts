import { createHash } from 'node:crypto';
import { AiloraError, safeJsonParse } from '@ailora/protocol';
import { readZipArchive } from '../zip.js';
import {
  BACKUP_SCOPES,
  type BackupScope,
  type ParsedRestoreBundle,
  type RestoreBackupInput,
  type ScopedSnapshotPayload,
} from './types.js';

export function parseZipRestoreInput(
  zipBuffer: Buffer,
  filterScopes?: readonly BackupScope[],
): ParsedRestoreBundle {
  const zipEntries = readZipArchive(zipBuffer);
  const byPath = new Map(zipEntries.map((e) => [e.path, e.data]));

  const snapEntry = byPath.get('snapshot.json');
  if (!snapEntry) {
    throw new AiloraError('ERR_VALIDATION', 'Backup ZIP missing snapshot.json');
  }
  const snapText = snapEntry.toString('utf8');

  const manifestEntry = byPath.get('manifest.json');
  if (manifestEntry) {
    const manifest = safeJsonParse<{ snapshot_sha256?: string; scopes?: string[] }>(
      manifestEntry.toString('utf8'),
    );
    if (manifest.snapshot_sha256) {
      const actual = createHash('sha256').update(snapText, 'utf8').digest('hex');
      if (actual !== manifest.snapshot_sha256) {
        throw new AiloraError('ERR_VALIDATION', 'Backup snapshot.json SHA-256 checksum mismatch');
      }
    }
  }

  const parsedSnap = safeJsonParse<ScopedSnapshotPayload>(snapText);
  const availableScopes = BACKUP_SCOPES.filter((s) => parsedSnap[s] !== undefined) as BackupScope[];
  const activeScopes =
    filterScopes && filterScopes.length > 0
      ? availableScopes.filter((s) => filterScopes.includes(s))
      : availableScopes;

  const binaryFiles = new Map<string, Buffer>();
  const pluginFiles = new Map<string, Map<string, Buffer>>();
  for (const entry of zipEntries) {
    if (entry.path.startsWith('files/') && entry.path.length > 6) {
      binaryFiles.set(entry.path.slice('files/'.length), entry.data);
    }
    if (entry.path.startsWith('plugins/')) {
      const rest = entry.path.slice('plugins/'.length);
      const slash = rest.indexOf('/');
      if (slash <= 0 || slash === rest.length - 1) continue;
      const pluginName = rest.slice(0, slash);
      const rel = rest.slice(slash + 1);
      if (!/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/.test(pluginName) || pluginName.length > 64) continue;
      const map = pluginFiles.get(pluginName) ?? new Map<string, Buffer>();
      map.set(rel, entry.data);
      pluginFiles.set(pluginName, map);
    }
  }

  return {
    scopes: activeScopes,
    snapshot: parsedSnap,
    binaryFiles,
    pluginFiles,
  };
}

export function parseLegacyJsonRestoreInput(
  rawData: Record<string, unknown>,
  filterScopes?: readonly BackupScope[],
): ParsedRestoreBundle {
  const arr = (k: string) =>
    Array.isArray(rawData[k]) ? (rawData[k] as Array<Record<string, unknown>>) : [];

  const binaryFiles = new Map<string, Buffer>();
  const libraryItems = arr('library_items');
  for (const item of libraryItems) {
    const rawPath = typeof item['storage_path'] === 'string' ? item['storage_path'].trim() : '';
    const contentB64 = typeof item['content_b64'] === 'string' ? item['content_b64'] : '';
    if (!rawPath || !contentB64) continue;
    // Reject traversal, backslashes, null bytes, and leading slashes in legacy JSON backup paths (ADR-0111).
    if (
      rawPath.includes('\0') ||
      rawPath.includes('\\') ||
      rawPath.startsWith('/') ||
      rawPath.split('/').some((seg) => seg === '..' || seg === '.')
    ) {
      continue;
    }
    binaryFiles.set(rawPath, Buffer.from(contentB64, 'base64'));
  }

  const snapshot: ScopedSnapshotPayload = {
    conversations: {
      threads: arr('threads'),
      messages: arr('messages'),
      thread_summaries: arr('thread_summaries'),
      thread_episodes: arr('thread_episodes'),
      thread_pinned_facts: arr('thread_pinned_facts'),
    },
    memories: {
      // Legacy backup JSON may still carry `sparks`; the retired table is ignored on restore.
      goals: arr('goals'),
      claims: arr('claims'),
      identity_docs: arr('identity_docs'),
    },
    settings: {
      theme_id: typeof rawData['theme_id'] === 'string' ? rawData['theme_id'] : 'cotton-paper',
      ui_prefs:
        rawData['ui_prefs'] && typeof rawData['ui_prefs'] === 'object'
          ? (rawData['ui_prefs'] as Record<string, unknown>)
          : null,
      character:
        rawData['character'] && typeof rawData['character'] === 'object'
          ? (rawData['character'] as Record<string, unknown>)
          : {},
      approval_policy: null,
    },
    library_files: {
      library_items: libraryItems,
      library_item_revisions: arr('library_item_revisions'),
    },
    boards_apps: {
      boards: arr('boards'),
    },
    routines: {
      routines: arr('routines'),
    },
  };

  const scopes = filterScopes && filterScopes.length > 0 ? [...filterScopes] : [...BACKUP_SCOPES];
  return { scopes, snapshot, binaryFiles, pluginFiles: new Map() };
}

export function parseRestoreBundle(input: RestoreBackupInput): ParsedRestoreBundle {
  return input.format === 'zip'
    ? parseZipRestoreInput(input.zipBuffer, input.scopes)
    : parseLegacyJsonRestoreInput(input.data, input.scopes);
}
