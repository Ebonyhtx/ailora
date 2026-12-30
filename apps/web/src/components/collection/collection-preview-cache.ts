import { ailoraApi } from '../../lib/api.js';
import type { LibraryItemRecord, OfficePreviewPayload } from '../../lib/types.js';
import { classifyLibraryItem } from '../collection-helpers.js';

export interface CollectionDeleteTarget {
  readonly kind: 'board' | 'item';
  readonly id: string;
  readonly mode: 'trash' | 'permanent';
}

const REVISION_HISTORY_MAX_BYTES = 16 * 1024 * 1024;

export function isRevisionHistoryEligibleItem(item: LibraryItemRecord): boolean {
  if (item.presentation_surface === 'app_bundle') return false;
  if (item.bytes > REVISION_HISTORY_MAX_BYTES) return false;
  const kind = classifyLibraryItem(item);
  if (
    kind === 'image' ||
    kind === 'video' ||
    kind === 'audio' ||
    kind === 'pdf' ||
    kind === 'slides' ||
    kind === 'document' ||
    kind === 'binary'
  ) {
    return false;
  }
  if (kind === 'spreadsheet') {
    const mime = item.mime_type.toLowerCase();
    return mime.includes('csv') || mime.includes('tab-separated');
  }
  return true;
}

interface VersionedPreviewEntry {
  readonly version: string;
  readonly promise: Promise<string>;
}

const MAX_PREVIEW_CACHE_ENTRIES = 64;
const collectionHtmlPreviewCache = new Map<string, VersionedPreviewEntry>();
const collectionOfficePreviewCache = new Map<string, VersionedPreviewEntry>();

export function resetCollectionPreviewCaches(): void {
  collectionHtmlPreviewCache.clear();
  collectionOfficePreviewCache.clear();
}

export function invalidateCollectionPreviewCache(libraryItemId: string): void {
  collectionHtmlPreviewCache.delete(libraryItemId);
  collectionOfficePreviewCache.delete(libraryItemId);
}

const EDITORIAL_COVERS = [
  '/assets/editorial/cover-ink-mountain.webp',
  '/assets/editorial/cover-moon-branch.webp',
  '/assets/editorial/cover-tea-book.webp',
  '/assets/editorial/cover-window.webp',
] as const;

export function pickEditorialCover(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return EDITORIAL_COVERS[hash % EDITORIAL_COVERS.length]!;
}

function extractOfficePreviewCardText(payload: OfficePreviewPayload): string {
  if (payload.kind === 'document') {
    return payload.paragraphs.slice(0, 12).join('\n');
  }
  if (payload.kind === 'text') {
    return payload.text.includes('\u0000') ? '' : payload.text;
  }
  if (payload.kind === 'slides') {
    return payload.slides
      .slice(0, 3)
      .map((slide) => [slide.title, ...slide.bullets.slice(0, 3)].filter(Boolean).join(' · '))
      .filter(Boolean)
      .join('\n');
  }
  if (payload.kind === 'table') {
    const sheet = payload.sheets[0];
    if (!sheet) return '';
    const headerLine = sheet.headers.filter(Boolean).join(' · ');
    const rowLines = sheet.rows
      .slice(0, 4)
      .map((row) => row.filter(Boolean).join(' · '))
      .filter(Boolean);
    return [headerLine, ...rowLines].filter(Boolean).join('\n');
  }
  return '';
}

export function loadCollectionOfficePreviewText(
  libraryItemId: string,
  version: string,
): Promise<string> {
  const existing = collectionOfficePreviewCache.get(libraryItemId);
  if (existing && existing.version === version) {
    collectionOfficePreviewCache.delete(libraryItemId);
    collectionOfficePreviewCache.set(libraryItemId, existing);
    return existing.promise;
  }
  const entry: VersionedPreviewEntry = {
    version,
    promise: ailoraApi
      .getLibraryPreview(libraryItemId)
      .then((payload) => extractOfficePreviewCardText(payload))
      .catch(() => {
        if (collectionOfficePreviewCache.get(libraryItemId) === entry) {
          collectionOfficePreviewCache.delete(libraryItemId);
        }
        return '';
      }),
  };
  collectionOfficePreviewCache.delete(libraryItemId);
  if (collectionOfficePreviewCache.size >= MAX_PREVIEW_CACHE_ENTRIES) {
    const oldestKey = collectionOfficePreviewCache.keys().next().value;
    if (oldestKey !== undefined) collectionOfficePreviewCache.delete(oldestKey);
  }
  collectionOfficePreviewCache.set(libraryItemId, entry);
  return entry.promise;
}

export function loadCollectionPreviewHtml(libraryItemId: string, version = ''): Promise<string> {
  const existing = collectionHtmlPreviewCache.get(libraryItemId);
  if (existing && existing.version === version) {
    collectionHtmlPreviewCache.delete(libraryItemId);
    collectionHtmlPreviewCache.set(libraryItemId, existing);
    return existing.promise;
  }
  const entry: VersionedPreviewEntry = {
    version,
    promise: ailoraApi
      .getLibraryRawText(libraryItemId)
      .then((raw) => (!raw || raw.includes('\u0000') ? '' : raw))
      .catch(() => {
        if (collectionHtmlPreviewCache.get(libraryItemId) === entry) {
          collectionHtmlPreviewCache.delete(libraryItemId);
        }
        return '';
      }),
  };
  collectionHtmlPreviewCache.delete(libraryItemId);
  if (collectionHtmlPreviewCache.size >= MAX_PREVIEW_CACHE_ENTRIES) {
    const oldestKey = collectionHtmlPreviewCache.keys().next().value;
    if (oldestKey !== undefined) collectionHtmlPreviewCache.delete(oldestKey);
  }
  collectionHtmlPreviewCache.set(libraryItemId, entry);
  return entry.promise;
}
