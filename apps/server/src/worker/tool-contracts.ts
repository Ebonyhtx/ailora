import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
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

export const CORE_WORKER_TOOL_CONTRACTS: Readonly<Record<string, ToolContractMeta>> = {
  read: {
    name: 'read',
    mutating: false,
    requiresApproval: false,
    idempotent: true,
    resultBudget: DEFAULT_TOOL_RESULT_BUDGET,
  },
  write: {
    name: 'write',
    mutating: true,
    requiresApproval: false,
    idempotent: false,
    resultBudget: DEFAULT_TOOL_RESULT_BUDGET,
  },
  edit: {
    name: 'edit',
    mutating: true,
    requiresApproval: false,
    idempotent: false,
    resultBudget: DEFAULT_TOOL_RESULT_BUDGET,
  },
  glob: {
    name: 'glob',
    mutating: false,
    requiresApproval: false,
    idempotent: true,
    resultBudget: DEFAULT_TOOL_RESULT_BUDGET,
  },
  grep: {
    name: 'grep',
    mutating: false,
    requiresApproval: false,
    idempotent: true,
    resultBudget: DEFAULT_TOOL_RESULT_BUDGET,
  },
  shell: {
    name: 'shell',
    mutating: true,
    requiresApproval: true,
    idempotent: false,
    resultBudget: DEFAULT_TOOL_RESULT_BUDGET,
  },
  web_fetch: {
    name: 'web_fetch',
    mutating: false,
    requiresApproval: false,
    idempotent: true,
    resultBudget: DEFAULT_TOOL_RESULT_BUDGET,
  },
  web_search: {
    name: 'web_search',
    mutating: false,
    requiresApproval: false,
    idempotent: true,
    resultBudget: DEFAULT_TOOL_RESULT_BUDGET,
  },
  browser: {
    name: 'browser',
    mutating: false,
    requiresApproval: false,
    idempotent: false,
    resultBudget: DEFAULT_TOOL_RESULT_BUDGET,
  },
  mcp_call: {
    name: 'mcp_call',
    mutating: true,
    requiresApproval: true,
    idempotent: false,
    resultBudget: DEFAULT_TOOL_RESULT_BUDGET,
  },
  spawn_subagent: {
    name: 'spawn_subagent',
    mutating: true,
    requiresApproval: false,
    idempotent: false,
    resultBudget: DEFAULT_TOOL_RESULT_BUDGET,
  },
  ask_user: {
    name: 'ask_user',
    mutating: true,
    requiresApproval: false,
    idempotent: false,
    resultBudget: DEFAULT_TOOL_RESULT_BUDGET,
  },
  git_status: {
    name: 'git_status',
    mutating: false,
    requiresApproval: false,
    idempotent: true,
    resultBudget: DEFAULT_TOOL_RESULT_BUDGET,
  },
  git_diff: {
    name: 'git_diff',
    mutating: false,
    requiresApproval: false,
    idempotent: true,
    resultBudget: DEFAULT_TOOL_RESULT_BUDGET,
  },
  apply_patch: {
    name: 'apply_patch',
    mutating: true,
    requiresApproval: false,
    idempotent: false,
    resultBudget: DEFAULT_TOOL_RESULT_BUDGET,
  },
  update_plan: {
    name: 'update_plan',
    mutating: true,
    requiresApproval: false,
    idempotent: false,
    resultBudget: DEFAULT_TOOL_RESULT_BUDGET,
  },
  finish: {
    name: 'finish',
    mutating: true,
    requiresApproval: false,
    idempotent: true,
    resultBudget: DEFAULT_TOOL_RESULT_BUDGET,
  },
};

export interface SpillOutputResult {
  readonly spilled: boolean;
  readonly text: string;
  readonly spillRelPath?: string | undefined;
  readonly totalBytes: number;
  readonly totalLines: number;
}

/**
 * Enforces the universal 2000-line / 50 KiB tool-output budget by spilling oversized output
 * onto disk inside `tasks/<run-id>/tool-outputs/` and returning a bounded preview + path.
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
  const resolved = resolveSafeDataPath(params.dataDir, relPath);

  mkdirSync(dirname(resolved.absPath), { recursive: true });
  const tmpPath = `${resolved.absPath}.tmp-${randomUUID().slice(0, 6)}`;
  writeFileSync(tmpPath, params.content, 'utf8');
  renameSync(tmpPath, resolved.absPath);

  const headLines = lines.slice(0, 60).join('\n');
  const tailLines = lines.slice(-25).join('\n');
  const preview = [
    headLines,
    `\n... [output truncated (${totalLines} lines, ${totalBytes} bytes). Full output saved to ${relPath}; use read tool with line ranges to inspect] ...\n`,
    tailLines,
  ]
    .join('\n')
    .slice(0, Math.min(budget.maxBytes, 16_384));

  return {
    spilled: true,
    text: preview,
    spillRelPath: relPath,
    totalBytes,
    totalLines,
  };
}
