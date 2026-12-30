import type { DatabaseSync } from 'node:sqlite';
import type { ContentBlock } from '@ailora/protocol';
import { DeclarativeUiComponentSchema } from '@ailora/protocol';

export interface LibraryBlockRow {
  readonly id: string;
  readonly title: string;
  readonly artifact_kind: string;
  readonly mime_type: string;
  readonly bytes: number;
  readonly presentation_surface?: string | null;
  readonly storage_path?: string | null;
}

export function isHtmlLibraryRow(
  row: Pick<LibraryBlockRow, 'artifact_kind' | 'mime_type' | 'storage_path'>,
): boolean {
  if (row.artifact_kind === 'html_preview') return true;
  const mime = (row.mime_type ?? '').toLowerCase();
  if (mime.includes('html')) return true;
  const path = (row.storage_path ?? '').toLowerCase().split(/[?#]/)[0] ?? '';
  return /\.html?$/.test(path);
}

export const LIBRARY_BLOCK_COLUMNS =
  'id, title, artifact_kind, mime_type, bytes, presentation_surface, storage_path';

export function validatePresentMediaBlocks(
  db: DatabaseSync,
  blocks: readonly ContentBlock[],
  reservedDeclarativeIds?: ReadonlySet<string>,
): { readonly valid: ContentBlock[]; readonly issues: string[]; readonly blocking: boolean } {
  const valid: ContentBlock[] = [];
  const issues: string[] = [];
  let blocking = false;
  const declarativeBlockIds = new Set<string>();
  const presentedLibraryBlocks = new Map<string, string>();
  const getLibraryRow = (id: string): LibraryBlockRow | undefined =>
    db
      .prepare(
        `SELECT ${LIBRARY_BLOCK_COLUMNS}
         FROM library_items WHERE id = ? AND deleted_at IS NULL`,
      )
      .get(id) as LibraryBlockRow | undefined;
  const libraryExists = (id: string): boolean => Boolean(getLibraryRow(id));
  const validateMediaUrl = (rawUrl: string): string | undefined => {
    const trimmed = rawUrl.trim();
    if (!trimmed) return 'media_url_empty';
    if (trimmed.startsWith('/')) {
      const rawMatch = /^\/api\/library\/([^/?#]+)\/raw(?:[?#].*)?$/.exec(trimmed);
      if (rawMatch?.[1]) {
        let decoded: string;
        try {
          decoded = decodeURIComponent(rawMatch[1]);
        } catch {
          return `invalid_library_url:${trimmed.slice(0, 120)}`;
        }
        return libraryExists(decoded) ? undefined : `library_item_not_found:${decoded}`;
      }
      if (trimmed.startsWith('/api/')) {
        return `unsupported_internal_media_url:${trimmed.slice(0, 120)}`;
      }
      return `unsupported_media_url:${trimmed.slice(0, 120)}`;
    }
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return undefined;
    } catch {
      // fall through to issue
    }
    return `unsafe_media_url:${trimmed.slice(0, 120)}`;
  };
  for (const block of blocks) {
    // Delivery groups are emitted only by the runtime after acceptance; model-authored
    // delivery_group blocks can reference fabricated run/library ids and trigger 404 previews.
    if (block.type === 'delivery_group') {
      issues.push('delivery_group_not_allowed_in_present_media');
      blocking = true;
      continue;
    }
    if (block.type === 'comparison_table' || block.type === 'slider' || block.type === 'rating') {
      const parsedDeclarative = DeclarativeUiComponentSchema.safeParse(block);
      if (!parsedDeclarative.success) {
        issues.push(`invalid_declarative_block:${block.type}`);
        blocking = true;
        continue;
      }
      if (
        declarativeBlockIds.has(parsedDeclarative.data.id) ||
        reservedDeclarativeIds?.has(parsedDeclarative.data.id)
      ) {
        issues.push(`duplicate_declarative_block_id:${parsedDeclarative.data.id}`);
        blocking = true;
        continue;
      }
      declarativeBlockIds.add(parsedDeclarative.data.id);
      valid.push(parsedDeclarative.data);
      continue;
    }
    let sanitizedBlock: ContentBlock = block;
    if (block.type === 'board_preview') {
      const board = db
        .prepare(
          `SELECT b.id, b.slug, b.entry_library_item_id,
                  li.id AS entry_library_id,
                  li.presentation_surface AS entry_presentation_surface
           FROM boards b
           LEFT JOIN library_items li
             ON li.id = b.entry_library_item_id AND li.deleted_at IS NULL
           WHERE b.id = ? AND b.deleted_at IS NULL`,
        )
        .get(block.board_id) as
        | {
            readonly id: string;
            readonly slug: string;
            readonly entry_library_item_id: string | null;
            readonly entry_library_id: string | null;
            readonly entry_presentation_surface: string | null;
          }
        | undefined;
      if (!board) {
        issues.push(`board_not_found:${block.board_id}`);
        blocking = true;
        continue;
      }
      if (!board.entry_library_item_id || !board.entry_library_id) {
        issues.push(`board_entry_library_missing:${board.id}`);
        blocking = true;
        continue;
      }
      // Model-authored previews must not forge verification states, surface kind, or library
      // identity; derive them from the trusted entry library row that the preview route uses.
      const rest = { ...block } as Record<string, unknown>;
      delete rest['acceptance_status'];
      rest['slug'] = board.slug;
      const trustedSurface =
        board.entry_presentation_surface === 'app_bundle' ? 'app_bundle' : 'micro_card';
      rest['library_item_id'] = board.entry_library_id;
      if (trustedSurface === 'app_bundle') {
        rest['presentation_surface'] = 'app_bundle';
      } else {
        delete rest['presentation_surface'];
      }
      if (
        block.presentation_surface !== undefined &&
        block.presentation_surface !== trustedSurface
      ) {
        issues.push('board_presentation_surface_normalized');
      }
      if (block.library_item_id !== undefined && block.library_item_id !== board.entry_library_id) {
        issues.push('board_library_item_normalized');
      }
      sanitizedBlock = rest as unknown as ContentBlock;
    }
    const libraryItemId =
      'library_item_id' in sanitizedBlock && typeof sanitizedBlock.library_item_id === 'string'
        ? sanitizedBlock.library_item_id
        : undefined;
    const linkedLibraryRow = libraryItemId ? getLibraryRow(libraryItemId) : undefined;
    if (libraryItemId && !linkedLibraryRow) {
      issues.push(`library_item_not_found:${libraryItemId}`);
      blocking = true;
      continue;
    }
    if (libraryItemId) {
      // A single call must state one presentation per library item; explicit duplicate or
      // conflicting blocks (for example file + board_preview for the same HTML app) are a
      // contract error, never merged or deduplicated in the presentation layer.
      const previousType = presentedLibraryBlocks.get(libraryItemId);
      if (previousType !== undefined) {
        issues.push(
          `${previousType === sanitizedBlock.type ? 'duplicate' : 'conflicting'}_library_presentation:${libraryItemId}`,
        );
        blocking = true;
        continue;
      }
      presentedLibraryBlocks.set(libraryItemId, sanitizedBlock.type);
    }
    if (sanitizedBlock.type === 'file' && linkedLibraryRow?.presentation_surface === 'app_bundle') {
      issues.push(`app_bundle_cannot_be_sent_as_file:${libraryItemId}`);
      blocking = true;
      continue;
    }
    const mediaUrls: string[] = [];
    if ('url' in block && typeof block.url === 'string') mediaUrls.push(block.url);
    if ('poster_url' in block && typeof block.poster_url === 'string') {
      mediaUrls.push(block.poster_url);
    }
    if (block.type === 'gallery') {
      for (const image of block.images) {
        mediaUrls.push(image.url);
        if (image.video_url) mediaUrls.push(image.video_url);
      }
    }
    let urlIssue: string | undefined;
    for (const rawUrl of mediaUrls) {
      urlIssue = validateMediaUrl(rawUrl);
      if (urlIssue) break;
    }
    if (urlIssue) {
      issues.push(urlIssue);
      blocking = true;
      continue;
    }
    valid.push(sanitizedBlock);
  }
  return { valid, issues, blocking };
}

export function findHtmlAppBoard(
  db: DatabaseSync,
  row: LibraryBlockRow,
): { readonly id: string; readonly slug: string; readonly title: string } | undefined {
  if (!isHtmlLibraryRow(row)) return undefined;
  return db
    .prepare(
      'SELECT id, slug, title FROM boards WHERE entry_library_item_id = ? AND deleted_at IS NULL LIMIT 1',
    )
    .get(row.id) as
    { readonly id: string; readonly slug: string; readonly title: string } | undefined;
}

export function buildLibraryItemBlock(row: LibraryBlockRow): ContentBlock {
  const rawUrl = `/api/library/${encodeURIComponent(row.id)}/raw`;
  const mime = row.mime_type.toLowerCase();
  if (mime.startsWith('image/')) {
    return {
      type: 'image',
      url: rawUrl,
      alt: row.title.slice(0, 200),
      caption: row.title.slice(0, 240),
      library_item_id: row.id,
    };
  }
  if (mime.startsWith('video/')) {
    return {
      type: 'video',
      url: rawUrl,
      caption: row.title.slice(0, 240),
      library_item_id: row.id,
    };
  }
  if (mime.startsWith('audio/')) {
    return {
      type: 'audio',
      url: rawUrl,
      title: row.title.slice(0, 160),
      library_item_id: row.id,
    };
  }
  return {
    type: 'file',
    title: row.title,
    mime_type: row.mime_type || 'application/octet-stream',
    bytes: row.bytes,
    library_item_id: row.id,
  };
}
