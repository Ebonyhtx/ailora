import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AiloraError } from '@ailora/protocol';
import { hasBlockedFsSegment, isSensitiveFsPath } from '../config/workspace-fs.js';
import { withImmediateTxIfNeeded } from './tx.js';
import { validateOwnerId } from './workspace-service.js';

export const MANAGED_WORKSPACE_README_PATH = 'AILORA_README.md';
export const MANAGED_WORKSPACE_README_MARKER = '<!-- ailora:managed-workspace-readme v1 -->';
export const GOAL_WORKSPACE_README_MAX_BYTES = 1800;
export const GOAL_WORKSPACE_README_MAX_CHARS = 1800;

export interface GoalWorkspaceManagedReadmeRecord {
  readonly goal_id: string;
  readonly path: string;
  readonly rev: number;
  readonly content_md: string;
  readonly content_sha256: string;
  readonly bytes: number;
  readonly generated_at: string;
  readonly updated_at: string;
}

export interface GoalWorkspaceReadmeFile {
  readonly path: string;
  readonly bytes: number;
}

/** Hidden/blocked/credential-like workspace paths never appear in the managed README. */
export function isReadmeVisibleWorkspacePath(rawPath: string): boolean {
  if (typeof rawPath !== 'string') return false;
  if (rawPath.length < 1 || rawPath.length > 400) return false;
  if (rawPath.includes('\\') || rawPath.includes(':') || rawPath.includes('\0')) return false;
  if (rawPath.startsWith('/') || rawPath.endsWith('/')) return false;
  for (const char of rawPath) {
    const code = char.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return false;
  }
  const segments = rawPath.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return false;
  if (hasBlockedFsSegment(rawPath) || isSensitiveFsPath(rawPath)) return false;
  for (const segment of segments) {
    const lower = segment.toLowerCase();
    if (segment.startsWith('.')) return false;
    if (lower === 'node_modules' || lower === 'dist' || lower === 'vault') return false;
  }
  return true;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function sanitizeUserText(raw: string | null | undefined, maxChars: number): string {
  if (!raw) return '';
  const printable = Array.from(raw, (ch) => {
    const code = ch.charCodeAt(0);
    return code < 0x20 || code === 0x7f ? ' ' : ch;
  }).join('');
  let text = printable
    .replace(/<!--|-->/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Collapse common absolute host path shapes so generated self-description never echoes them.
  text = text
    .replace(/[A-Za-z]:[\\/][^\s"'`]+/g, '~')
    .replace(/\\\\[^\s"'`]+/g, '~')
    .replace(
      /\/(?:Users|home|root|Volumes|private|etc|tmp|var|opt|srv|mnt|media)(?:\/[^\s"'`]*)?/g,
      '~',
    );
  if (text.length > maxChars) return `${text.slice(0, maxChars)}…`;
  return text;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function shortPath(path: string): string {
  const clean = path.replace(/`/g, "'");
  if (clean.length <= 96) return clean;
  return `${clean.slice(0, 92)}…`;
}

function buildReadmeContent(input: {
  readonly title: string;
  readonly subtitle: string | null;
  readonly entries: readonly GoalWorkspaceReadmeFile[];
}): string {
  const title = sanitizeUserText(input.title, 60) || '工作区';
  const subtitle = sanitizeUserText(input.subtitle, 120);
  const entries = [...input.entries]
    .filter((entry) => isReadmeVisibleWorkspacePath(entry.path))
    .filter((entry) => entry.path !== MANAGED_WORKSPACE_README_PATH)
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const hasUserReadme = entries.some((entry) => entry.path === 'README.md');

  const compose = (shown: number): string => {
    const lines: string[] = [`# ${title}`, ''];
    lines.push(
      subtitle ? `这份工作区用于：${subtitle}` : `这里收集与「${title}」有关的文件和进展。`,
    );
    lines.push('这份目录自述由 Ailora 按当前文件自动整理，只列名称与大小，不替代手写说明。');
    if (hasUserReadme) {
      lines.push('目录里已有你写的 README.md，这份自述保持独立，不会改动它。');
    }
    lines.push('');
    if (entries.length === 0) {
      lines.push('当前还没有可列出的文件。');
    } else {
      lines.push('当前主要文件：');
      for (const entry of entries.slice(0, shown)) {
        lines.push(`- \`${shortPath(entry.path)}\`（${formatBytes(entry.bytes)}）`);
      }
      const remaining = entries.length - shown;
      if (remaining > 0) lines.push(`- 还有 ${remaining} 个文件未列出。`);
    }
    lines.push('', MANAGED_WORKSPACE_README_MARKER);
    return `${lines.join('\n')}\n`;
  };

  let shown = entries.length;
  let content = compose(shown);
  while (Buffer.byteLength(content, 'utf8') > GOAL_WORKSPACE_README_MAX_BYTES && shown > 0) {
    shown -= 1;
    content = compose(shown);
  }
  if (Buffer.byteLength(content, 'utf8') > GOAL_WORKSPACE_README_MAX_BYTES) {
    // Extreme edge: a very long sanitized subtitle still exceeds the cap; trim the footer copy.
    const fallback = `# ${title.slice(0, 40)}\n\n当前还没有可列出的文件。\n\n${MANAGED_WORKSPACE_README_MARKER}\n`;
    content = fallback;
  }
  return content;
}

/** Deterministic managed directory self-description (no LLM, no timestamps). */
export function buildManagedWorkspaceReadme(input: {
  readonly title: string;
  readonly subtitle: string | null;
  readonly files: readonly GoalWorkspaceReadmeFile[];
}): { readonly content_md: string; readonly content_sha256: string; readonly bytes: number } {
  const content_md = buildReadmeContent({
    title: input.title,
    subtitle: input.subtitle,
    entries: input.files,
  });
  return {
    content_md,
    content_sha256: sha256Hex(content_md),
    bytes: Buffer.byteLength(content_md, 'utf8'),
  };
}

/**
 * Ensures every Goal has an up-to-date managed README (used on startup/upgrade and restore
 * so pre-existing workspaces gain a self-description without waiting for the next edit).
 */
export function refreshAllGoalWorkspaceReadmes(
  db: DatabaseSync,
  nowIso?: string | undefined,
): number {
  const timestamp = nowIso ?? new Date().toISOString();
  return withImmediateTxIfNeeded(db, () => {
    const rows = db.prepare('SELECT id FROM goals ORDER BY id ASC').all() as Array<{ id: string }>;
    let updated = 0;
    for (const row of rows) {
      if (refreshGoalWorkspaceReadme(db, row.id, timestamp)) updated += 1;
    }
    return updated;
  });
}

export function getGoalWorkspaceManagedReadme(
  db: DatabaseSync,
  goalId: string,
): GoalWorkspaceManagedReadmeRecord | null {
  const row = db
    .prepare(
      `SELECT goal_id, path, rev, content_md, content_sha256, bytes, generated_at, updated_at
       FROM goal_workspace_readme WHERE goal_id = ?`,
    )
    .get(goalId) as GoalWorkspaceManagedReadmeRecord | undefined;
  return row ?? null;
}

export function deleteGoalWorkspaceManagedReadme(db: DatabaseSync, goalId: string): void {
  db.prepare('DELETE FROM goal_workspace_readme WHERE goal_id = ?').run(goalId);
}

/**
 * Recomputes and stores the managed README for the Goal's current head tree. Runs inside the
 * caller's transaction; never creates commits/revisions or touches user files. If the user
 * already owns a real file at the managed path, the managed row is removed instead of
 * overriding the user's content.
 */
export function refreshGoalWorkspaceReadme(
  db: DatabaseSync,
  goalId: string,
  nowIso?: string | undefined,
): GoalWorkspaceManagedReadmeRecord | null {
  validateOwnerId(goalId);
  const timestamp = nowIso ?? new Date().toISOString();
  return withImmediateTxIfNeeded(db, () => {
    const goal = db.prepare('SELECT id, title, subtitle FROM goals WHERE id = ?').get(goalId) as
      { id: string; title: string; subtitle: string | null } | undefined;
    if (!goal) {
      db.prepare('DELETE FROM goal_workspace_readme WHERE goal_id = ?').run(goalId);
      return null;
    }
    const workspace = db
      .prepare('SELECT head_rev FROM goal_workspaces WHERE goal_id = ?')
      .get(goalId) as { head_rev: number } | undefined;
    const headRev = workspace?.head_rev ?? 0;
    const fileRows = db
      .prepare(
        `SELECT path, bytes FROM goal_files
         WHERE goal_id = ? AND rev = ? ORDER BY path ASC`,
      )
      .all(goalId, headRev) as Array<{ path: string; bytes: number }>;
    if (fileRows.some((row) => row.path === MANAGED_WORKSPACE_README_PATH)) {
      // A real user file occupies the managed path: preserve it and never synthesize a shadow.
      db.prepare('DELETE FROM goal_workspace_readme WHERE goal_id = ?').run(goalId);
      return null;
    }
    const generated = buildManagedWorkspaceReadme({
      title: goal.title,
      subtitle: goal.subtitle,
      files: fileRows,
    });
    const existing = getGoalWorkspaceManagedReadme(db, goalId);
    if (
      existing &&
      existing.path === MANAGED_WORKSPACE_README_PATH &&
      existing.rev === headRev &&
      existing.content_md === generated.content_md &&
      existing.content_sha256 === generated.content_sha256
    ) {
      return existing;
    }
    if (existing) {
      db.prepare(
        `UPDATE goal_workspace_readme
         SET path = ?, rev = ?, content_md = ?, content_sha256 = ?, bytes = ?, updated_at = ?
         WHERE goal_id = ?`,
      ).run(
        MANAGED_WORKSPACE_README_PATH,
        headRev,
        generated.content_md,
        generated.content_sha256,
        generated.bytes,
        timestamp,
        goalId,
      );
    } else {
      db.prepare(
        `INSERT INTO goal_workspace_readme
           (goal_id, path, rev, content_md, content_sha256, bytes, generated_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        goalId,
        MANAGED_WORKSPACE_README_PATH,
        headRev,
        generated.content_md,
        generated.content_sha256,
        generated.bytes,
        timestamp,
        timestamp,
      );
    }
    return getGoalWorkspaceManagedReadme(db, goalId);
  });
}

export function assertGoalWorkspaceReadmeRecord(row: Readonly<Record<string, unknown>>): {
  readonly goal_id: string;
  readonly path: string;
  readonly rev: number;
  readonly content_md: string;
  readonly content_sha256: string;
  readonly bytes: number;
} {
  const goalId = String(row.goal_id ?? '');
  try {
    validateOwnerId(goalId);
  } catch {
    throw new AiloraError('ERR_VALIDATION', 'Backup Goal README has an invalid goal_id');
  }
  if (row.path !== MANAGED_WORKSPACE_README_PATH) {
    throw new AiloraError('ERR_VALIDATION', 'Backup Goal README path is not the managed path');
  }
  const rev = Number(row.rev);
  if (!Number.isInteger(rev) || rev < 0) {
    throw new AiloraError('ERR_VALIDATION', 'Backup Goal README revision is invalid');
  }
  const contentMd = typeof row.content_md === 'string' ? row.content_md : '';
  const bytes = Buffer.byteLength(contentMd, 'utf8');
  if (
    !contentMd ||
    bytes > GOAL_WORKSPACE_README_MAX_BYTES ||
    Number(row.bytes) !== bytes ||
    typeof row.content_sha256 !== 'string' ||
    row.content_sha256 !== sha256Hex(contentMd)
  ) {
    throw new AiloraError('ERR_VALIDATION', 'Backup Goal README content failed validation');
  }
  return {
    goal_id: goalId,
    path: MANAGED_WORKSPACE_README_PATH,
    rev,
    content_md: contentMd,
    content_sha256: row.content_sha256,
    bytes,
  };
}
