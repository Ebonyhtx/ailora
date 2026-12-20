import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  workerToolContracts,
  workerToolDescriptions,
  workerToolInputSchemas,
} from '@ailora/protocol';
import { resolveSafeDataPath } from '../config/workspace-fs.js';

export interface ToolResultBudget {
  readonly maxLines: number;
  readonly maxBytes: number;
}

export interface ToolContractMeta {
  readonly name: string;
  readonly mutating: boolean;
  readonly requiresApproval: boolean;
  readonly idempotent: boolean;
  readonly resultBudget: ToolResultBudget;
}

export const DEFAULT_TOOL_RESULT_BUDGET: ToolResultBudget = {
  maxLines: 2000,
  maxBytes: 51_200,
};

/**
 * Worker tool contracts are generated from the unified `@ailora/protocol` registry
 * (ADR-0034) so approval requirements, idempotency and result budgets cannot drift from
 * the registered tool set.
 */
export const CORE_WORKER_TOOL_CONTRACTS: Readonly<Record<string, ToolContractMeta>> =
  Object.freeze(workerToolContracts());

export const WORKER_TOOL_DESCRIPTIONS: Readonly<Record<string, string>> =
  Object.freeze(workerToolDescriptions());

export const WORKER_TOOL_INPUT_SCHEMAS = Object.freeze(workerToolInputSchemas());

export interface SpillOutputResult {
  readonly spilled: boolean;
  readonly text: string;
  readonly spillRelPath?: string | undefined;
  /** Path relative to the worker's task workspace root, safe to pass back to read/shell tools. */
  readonly workspaceRelPath?: string | undefined;
  readonly totalBytes: number;
  readonly totalLines: number;
}

function utf8CodePointBytes(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

function sliceUtf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    const width = utf8CodePointBytes(char.codePointAt(0) ?? 0);
    if (bytes + width > maxBytes) break;
    bytes += width;
    end += char.length;
  }
  return text.slice(0, end);
}

function sliceUtf8Suffix(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let bytes = 0;
  let index = text.length;
  while (index > 0) {
    let start = index - 1;
    const trailing = text.charCodeAt(start);
    if (trailing >= 0xdc00 && trailing <= 0xdfff && start > 0) {
      const lead = text.charCodeAt(start - 1);
      if (lead >= 0xd800 && lead <= 0xdbff) start -= 1;
    }
    const width = utf8CodePointBytes(text.codePointAt(start) ?? 0);
    if (bytes + width > maxBytes) break;
    bytes += width;
    index = start;
  }
  return text.slice(index);
}

/**
 * Enforces the universal 2000-line / 50 KiB tool-output budget by spilling oversized output
 * onto disk inside `tasks/<run-id>/tool-outputs/` and returning a byte-bounded preview + path.
 */
export function spillLargeToolOutput(params: {
  readonly dataDir: string;
  readonly runId: string;
  readonly toolName: string;
  readonly content: string;
  readonly budget?: ToolResultBudget | undefined;
}): SpillOutputResult {
  const budget = params.budget ?? DEFAULT_TOOL_RESULT_BUDGET;
  const totalBytes = Buffer.byteLength(params.content, 'utf8');
  const lines = params.content.split(/\r?\n/);
  const totalLines = lines.length;

  if (totalBytes <= budget.maxBytes && totalLines <= budget.maxLines) {
    return {
      spilled: false,
      text: params.content,
      totalBytes,
      totalLines,
    };
  }

  const hash8 = createHash('sha256').update(params.content, 'utf8').digest('hex').slice(0, 8);
  const safeTool = params.toolName.replace(/[^a-z0-9_-]/gi, '_').slice(0, 32);
  const relPath = `tasks/${params.runId}/tool-outputs/${safeTool}-${hash8}.txt`;
  const workspaceRelPath = `tool-outputs/${safeTool}-${hash8}.txt`;
  const resolved = resolveSafeDataPath(params.dataDir, relPath);

  mkdirSync(dirname(resolved.absPath), { recursive: true });
  const tmpPath = `${resolved.absPath}.tmp-${randomUUID().slice(0, 6)}`;
  writeFileSync(tmpPath, params.content, 'utf8');
  renameSync(tmpPath, resolved.absPath);

  const headLines = lines.slice(0, 60).join('\n');
  const tailLines = lines.slice(-25).join('\n');
  const maxPreviewBytes = Math.max(0, Math.min(budget.maxBytes, 16_384));
  const notice = `\n... [output truncated (${totalLines} lines, ${totalBytes} bytes). Saved to ${workspaceRelPath}; inspect only to debug a failed check, not to verify a successful smoke run] ...\n`;
  const noticeBytes = Buffer.byteLength(notice, 'utf8');
  let preview: string;
  if (maxPreviewBytes <= noticeBytes + 80) {
    preview = sliceUtf8Prefix(notice, maxPreviewBytes);
  } else {
    const contentBudget = maxPreviewBytes - noticeBytes;
    const headBudget = Math.floor(contentBudget * 0.6);
    const tailBudget = contentBudget - headBudget;
    preview = `${sliceUtf8Prefix(headLines, headBudget)}${notice}${sliceUtf8Suffix(
      tailLines,
      tailBudget,
    )}`;
  }

  return {
    spilled: true,
    text: preview,
    spillRelPath: relPath,
    workspaceRelPath,
    totalBytes,
    totalLines,
  };
}
