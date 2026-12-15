import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { relaxSandboxWorkspacePath } from '../config/workspace-fs.js';

/**
 * Shared file-mutation kernel for `write`, `edit` and `apply_patch` (ADR-0034).
 * Keeps the read-hash safety rules, atomic temp-file writes and multi-file rollback in
 * one place so the three tools cannot drift apart.
 */
export type FileMutationMode = 'overwrite' | 'edit' | 'apply';

export function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export interface ReadHashCheckInput {
  readonly relPath: string;
  readonly displayPath?: string | undefined;
  readonly actualHash: string;
  readonly priorHash: string | undefined;
  readonly expectedHash: string | undefined;
  readonly mode: FileMutationMode;
  readonly allowOverwrite?: boolean | undefined;
}

export type ReadHashCheckResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly kind: 'stale' | 'unread';
      readonly error: string;
      readonly detailMd: string;
    };

/**
 * Enforces read-before-modify and stale-read safety:
 * - an explicit expected hash must match the disk content;
 * - if the file was read before, it must still match that read hash;
 * - existing files require either a fresh read hash, a matching expected hash, or an
 *   explicit overwrite (only `write` supports overwrite).
 */
export function verifyReadHash(input: ReadHashCheckInput): ReadHashCheckResult {
  const display = input.displayPath ?? input.relPath;
  const expectedMatches = Boolean(input.expectedHash && input.expectedHash === input.actualHash);
  if (input.expectedHash && !expectedMatches) {
    return {
      ok: false,
      kind: 'stale',
      error: `Content hash mismatch on "${display}". Re-read the latest file before modifying.`,
      detailMd: `文件内容已发生变化，已中止覆写 \`${display}\` 以确保安全。`,
    };
  }
  if (input.priorHash !== undefined && input.priorHash !== input.actualHash && !expectedMatches) {
    return {
      ok: false,
      kind: 'stale',
      error: `Stale-read guard: "${display}" changed on disk since you last read it. Re-read the latest file before modifying.`,
      detailMd: `文件内容已更新（与上次读取不一致），请先重新 \`read\` 最新版再继续。`,
    };
  }
  const hasFreshRead = input.priorHash !== undefined && input.priorHash === input.actualHash;
  if (hasFreshRead || expectedMatches) return { ok: true };
  if (input.mode === 'overwrite' && input.allowOverwrite === true) return { ok: true };

  switch (input.mode) {
    case 'overwrite':
      return {
        ok: false,
        kind: 'unread',
        error: `Read-before-overwrite guard: "${display}" already exists. Read it with \`read\` first before overwriting.`,
        detailMd: `安全防误写：请先用 \`read\` 读取 \`${display}\` 最新内容，再决定覆写（或提供匹配的 expected_hash / explicit overwrite）。`,
      };
    case 'edit':
      return {
        ok: false,
        kind: 'unread',
        error: `Read-before-edit guard: "${display}" has not been read in this task yet. Read the latest file first.`,
        detailMd: `安全防误写：请先用 \`read\` 查看 \`${display}\` 最新内容，再执行局部修订。`,
      };
    case 'apply':
      return {
        ok: false,
        kind: 'unread',
        error: `Read-before-apply guard: read "${display}" first or pass expected_hashes.`,
        detailMd: `安全防误写：请先 \`read\` \`${display}\` 或提供匹配的 expected_hashes。`,
      };
  }
}

export function atomicWriteUtf8(
  absPath: string,
  content: string,
  sharedWorkspaceRoot?: string,
): void {
  mkdirSync(dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.tmp-${randomUUID().slice(0, 6)}`;
  writeFileSync(tmpPath, content, 'utf8');
  if (sharedWorkspaceRoot) {
    try {
      chmodSync(tmpPath, 0o666);
    } catch {
      // Non-POSIX platforms ignore mode bits.
    }
  }
  renameSync(tmpPath, absPath);
  if (sharedWorkspaceRoot) {
    relaxSandboxWorkspacePath(dirname(absPath), sharedWorkspaceRoot);
  }
}

export interface AtomicFilePlanEntry {
  readonly absPath: string;
  readonly nextText: string;
  readonly originalText: string;
}

export type AtomicFilePlanResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string; readonly rolledBack: boolean };

/**
 * Writes multiple files sequentially and rolls every already-written file back to its
 * original content if any write fails. Individual writes use temp-file + rename.
 */
export function writeFilesAtomically(
  entries: readonly AtomicFilePlanEntry[],
  sharedWorkspaceRoot?: string,
): AtomicFilePlanResult {
  const written: AtomicFilePlanEntry[] = [];
  try {
    for (const entry of entries) {
      atomicWriteUtf8(entry.absPath, entry.nextText, sharedWorkspaceRoot);
      written.push(entry);
    }
    return { ok: true };
  } catch (err) {
    let rolledBack = true;
    for (const entry of [...written].reverse()) {
      try {
        atomicWriteUtf8(entry.absPath, entry.originalText, sharedWorkspaceRoot);
      } catch {
        rolledBack = false;
      }
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Atomic write failed; rolled back.',
      rolledBack,
    };
  }
}
