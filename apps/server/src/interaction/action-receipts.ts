import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ToolSet } from 'ai';
import {
  ActionReceiptSchema,
  type ActionReceipt,
  type ActionReceiptEffectKind,
  type ActionReceiptStatus,
} from '@ailora/protocol';
import { withImmediateTx } from '../db/index.js';
import { redactRunLogText } from './run-log-recall.js';
import { toolMetadataFor } from './tool-metadata.js';

/**
 * ADR-0041 §7 — runtime-generated action receipts for direct turns.
 *
 * A receipt is created only after a real same-turn main-profile tool execution. The model
 * receives only the receipt id/status/effect metadata in the tool result and can never
 * manufacture or alter the persisted receipt row.
 */

export interface ActionReceiptLedgerOptions {
  readonly db: DatabaseSync;
  readonly turnId: string;
  readonly threadId: string;
}

const TOOL_EFFECT_KINDS: Readonly<Record<string, ActionReceiptEffectKind>> = {
  memory: 'preference_updated',
  manage_schedules: 'commitment_set',
  manage_goals: 'watch_updated',
  spawn_subagent: 'task_delegated',
  send_message: 'other',
  manage_subagents: 'other',
  manage_plugins: 'other',
  present: 'other',
  publish: 'other',
  // Legacy aliases retained for historical replay compatibility
  update_preference: 'preference_updated',
  update_companion_name: 'companion_renamed',
  tidy_memory: 'memory_tidied',
  propose_personality_edit: 'personality_proposed',
  manage_commitment: 'commitment_set',
  manage_watch: 'watch_updated',
  delegate_worker: 'task_delegated',
  manage_plugin: 'other',
};

const OK_SAFE_KEYS: Readonly<Record<string, string>> = {
  memory: 'memory_updated',
  manage_schedules: 'commitment_set',
  manage_goals: 'watch_updated',
  spawn_subagent: 'task_delegated',
  send_message: 'task_updated',
  manage_subagents: 'task_updated',
  manage_plugins: 'plugin_pending',
  present: 'media_presented',
  publish: 'deliverable_published',
  // Legacy aliases
  update_preference: 'preference_saved',
  update_companion_name: 'companion_renamed',
  tidy_memory: 'memory_tidied',
  propose_personality_edit: 'personality_updated',
  manage_commitment: 'commitment_set',
  manage_watch: 'watch_updated',
  delegate_worker: 'task_delegated',
  present_media: 'media_presented',
  present_question: 'question_asked',
  present_setup_card: 'setup_card_presented',
  manage_collection_trash: 'collection_updated',
  steer_worker: 'task_updated',
  manage_plugin: 'plugin_pending',
};

const AWAITING_SAFE_KEYS: Readonly<Record<string, string>> = {
  memory: 'personality_pending',
  manage_schedules: 'commitment_pending',
  propose_personality_edit: 'personality_pending',
  manage_commitment: 'commitment_pending',
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function classifyToolResult(result: unknown, error: unknown): ActionReceiptStatus {
  if (error !== undefined && error !== null) return 'failed';
  const obj = asRecord(result);
  if (!obj) return 'ok';
  if (
    obj['pending_authorization'] === true ||
    obj['requires_confirmation'] === true ||
    obj['awaiting_approval'] === true ||
    obj['requires_approval'] === true ||
    obj['status'] === 'pending_confirmation' ||
    obj['status'] === 'pending_approval'
  ) {
    return 'awaiting_approval';
  }
  if (obj['ok'] === false) return 'failed';
  return 'ok';
}

function deriveRunId(result: Record<string, unknown> | null): string | undefined {
  if (!result) return undefined;
  if (typeof result['run_id'] === 'string' && result['run_id'].trim()) {
    return result['run_id'].trim();
  }
  const runs = result['runs'];
  if (Array.isArray(runs)) {
    for (const entry of runs) {
      const row = asRecord(entry);
      if (row && typeof row['run_id'] === 'string' && row['run_id'].trim()) {
        return row['run_id'].trim();
      }
    }
  }
  return undefined;
}

function deriveTargetRef(
  toolName: string,
  result: Record<string, unknown> | null,
): string | undefined {
  if (!result) return undefined;
  const stringField = (key: string): string | undefined => {
    const value = result[key];
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  };
  switch (toolName) {
    case 'memory':
      return (
        stringField('proposal_id') ??
        stringField('doc_key') ??
        stringField('key') ??
        stringField('display_name')
      );
    case 'update_preference':
      return stringField('key');
    case 'update_companion_name':
      return stringField('display_name');
    case 'propose_personality_edit':
      return stringField('proposal_id') ?? stringField('doc_key');
    case 'manage_schedules':
    case 'manage_commitment':
      return stringField('routine_id') ?? stringField('title') ?? stringField('goal_id');
    case 'manage_goals':
    case 'manage_watch':
      return stringField('goal_id') ?? stringField('routine_id') ?? stringField('title');
    case 'manage_plugins':
    case 'manage_plugin':
      return stringField('plugin_name') ?? stringField('card_id');
    case 'spawn_subagent':
    case 'delegate_worker':
      return deriveRunId(result);
    case 'send_message':
    case 'manage_subagents':
    case 'steer_worker':
      return stringField('run_id');
    case 'publish':
      return stringField('board_id') ?? stringField('library_item_id') ?? stringField('path');
    case 'manage_collection_trash':
      return stringField('id') ?? stringField('item_id') ?? stringField('title');
    case 'present':
      return stringField('card_id') ?? stringField('title');
    case 'present_question':
    case 'present_setup_card':
      return stringField('card_id');
    case 'present_media': {
      const library = result['library_item_ids'];
      if (Array.isArray(library) && typeof library[0] === 'string' && library[0].trim()) {
        return library[0].trim();
      }
      return stringField('title');
    }
    default:
      return stringField('id') ?? stringField('key');
  }
}

function deriveSafeSummaryKey(toolName: string, status: ActionReceiptStatus): string {
  if (status === 'failed') return 'action_failed';
  if (status === 'awaiting_approval') {
    return AWAITING_SAFE_KEYS[toolName] ?? 'action_pending';
  }
  return OK_SAFE_KEYS[toolName] ?? 'action_done';
}

/**
 * Some main tools expose a read-only sub-action or dry-run mode inside an otherwise mutating
 * tool. Those calls must not create action receipts or render success confirmations.
 */
export function isNoEffectToolCall(toolName: string, input: unknown): boolean {
  const obj = asRecord(input);
  if (toolName === 'manage_collection_trash') {
    return obj?.['action'] !== 'restore';
  }
  if (toolName === 'memory') {
    return obj?.['action'] === 'tidy' && obj?.['dry_run'] === true;
  }
  if (toolName === 'tidy_memory') {
    return obj?.['dry_run'] === true;
  }
  if (toolName === 'manage_plugins' || toolName === 'manage_plugin') {
    return (
      obj?.['action'] === 'list' || obj?.['action'] === 'inspect' || obj?.['action'] === 'audit'
    );
  }
  if (toolName === 'manage_subagents') {
    return obj?.['action'] === 'list' || obj?.['action'] === 'inspect';
  }
  return false;
}

export class ActionReceiptLedger {
  private readonly receiptsById = new Map<string, ActionReceipt>();
  private readonly order: ActionReceipt[] = [];

  constructor(private readonly options: ActionReceiptLedgerOptions) {}

  list(): readonly ActionReceipt[] {
    return this.order;
  }

  get(receiptId: string): ActionReceipt | undefined {
    return this.receiptsById.get(receiptId);
  }

  recordToolExecution(params: {
    readonly toolName: string;
    readonly toolCallId?: string | undefined;
    readonly input?: unknown;
    readonly result?: unknown;
    readonly error?: unknown;
  }): ActionReceipt | null {
    const meta = toolMetadataFor(params.toolName);
    if (!meta || meta.read_only) return null;
    if (isNoEffectToolCall(params.toolName, params.input)) return null;
    const result = asRecord(params.result);
    const status = classifyToolResult(params.result, params.error);
    const effectKind: ActionReceiptEffectKind =
      params.toolName === 'memory' && asRecord(params.input)?.['action'] === 'rename'
        ? 'companion_renamed'
        : params.toolName === 'memory' && asRecord(params.input)?.['action'] === 'tidy'
          ? 'memory_tidied'
          : params.toolName === 'memory' && asRecord(params.input)?.['action'] === 'edit_doc'
            ? 'personality_proposed'
            : (TOOL_EFFECT_KINDS[params.toolName] ?? 'other');
    const targetRef = deriveTargetRef(params.toolName, result);
    const runId = deriveRunId(result);
    const receipt = ActionReceiptSchema.parse({
      receipt_id: `rcpt_${randomUUID()}`,
      turn_id: this.options.turnId,
      thread_id: this.options.threadId,
      tool_name: params.toolName,
      tool_call_id:
        params.toolCallId && params.toolCallId.trim()
          ? params.toolCallId.trim()
          : `tc_runtime_${randomUUID().slice(0, 8)}`,
      status,
      effect_kind: effectKind,
      ...(targetRef ? { target_ref: targetRef } : {}),
      safe_summary_key: deriveSafeSummaryKey(params.toolName, status),
      ...(runId ? { run_id: runId } : {}),
      created_at: new Date().toISOString(),
    });
    this.receiptsById.set(receipt.receipt_id, receipt);
    this.order.push(receipt);
    withImmediateTx(this.options.db, () => {
      this.options.db
        .prepare(
          `INSERT INTO action_receipts (
             receipt_id, turn_id, thread_id, tool_name, tool_call_id, status,
             effect_kind, target_ref, safe_summary_key, run_id, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          receipt.receipt_id,
          receipt.turn_id,
          receipt.thread_id,
          receipt.tool_name,
          receipt.tool_call_id,
          receipt.status,
          receipt.effect_kind,
          receipt.target_ref ?? null,
          receipt.safe_summary_key,
          receipt.run_id ?? null,
          receipt.created_at,
        );
    });
    return receipt;
  }
}

const MAX_TOOL_EXECUTION_ERROR_CHARS = 200;

const URL_BASIC_AUTH_RE = /([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+:[^/\s@]+)@/gi;
const SENSITIVE_HEADER_LINE_RE =
  /\b(cookie|set-cookie|x-api-key|x-auth-token|x-ailora-broker-token)\s*:\s*[^\r\n,;]+/gi;
const QUOTED_WINDOWS_PATH_RE = /(['"`])[A-Za-z]:[\\/][^'"`\r\n]+\1/g;
const QUOTED_POSIX_HOST_PATH_RE =
  /(['"`])\/(?:Users|home|root|var|etc|tmp|opt|srv|usr|private|Volumes|mnt|proc|sys|run|bin|sbin|lib|dev|boot|data|app)(?:\/[^'"`\r\n]*)?\1/gi;
const WINDOWS_DRIVE_PATH_RE = /(?<![A-Za-z0-9_:/\\])[A-Za-z]:[\\/][^\s"'`<>()[\]{},;]+/g;
const WINDOWS_UNC_PATH_RE =
  /(?<![A-Za-z0-9_:/\\])\\\\[^\s\\"'`<>()[\]{},;]+\\[^\s"'`<>()[\]{},;]+/g;
const TILDE_HOME_PATH_RE = /(?<![A-Za-z0-9_./:-])~[\\/][^\s"'`<>()[\]{},;]+/g;
const POSIX_HOST_PATH_RE =
  /(?<![A-Za-z0-9_.:/-])\/(?:Users|home|root|var|etc|tmp|opt|srv|usr|private|Volumes|mnt|proc|sys|run|bin|sbin|lib|dev|boot|data|app)(?:\/[^\s"'`<>()[\]{},;]*)?/gi;
const STACK_FRAME_TAIL_RE = /\s+at\s+(?:[^\s(]+\s+\([^)]*\)|[^\s(]+:\d+:\d+)[\s\S]*$/;

function stripControlChars(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? ' ' : input[i]!;
  }
  return out;
}

/**
 * Produces a concise, secret-redacted, host-path-stripped error summary for the model when a
 * tool throws unexpectedly, falling back to `tool_execution_failed` when no usable message exists.
 */
export function sanitizeToolExecutionError(
  error: unknown,
  maxChars = MAX_TOOL_EXECUTION_ERROR_CHARS,
): string {
  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : error &&
            typeof error === 'object' &&
            typeof (error as { message?: unknown }).message === 'string'
          ? (error as { message: string }).message
          : '';
  const firstMeaningfulLine =
    rawMessage
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !line.startsWith('at ')) ?? '';
  if (!firstMeaningfulLine) return 'tool_execution_failed';

  let sanitized = stripControlChars(firstMeaningfulLine.replace(STACK_FRAME_TAIL_RE, ''));
  sanitized = redactRunLogText(sanitized);
  sanitized = sanitized
    .replace(URL_BASIC_AUTH_RE, '$1[REDACTED]@')
    .replace(SENSITIVE_HEADER_LINE_RE, '$1: [REDACTED]')
    .replace(QUOTED_WINDOWS_PATH_RE, '$1[path]$1')
    .replace(QUOTED_POSIX_HOST_PATH_RE, '$1[path]$1')
    .replace(WINDOWS_UNC_PATH_RE, '[path]')
    .replace(WINDOWS_DRIVE_PATH_RE, '[path]')
    .replace(TILDE_HOME_PATH_RE, '[path]')
    .replace(POSIX_HOST_PATH_RE, '[path]')
    .replace(/\s+/g, ' ')
    .trim();

  if (!sanitized) return 'tool_execution_failed';
  const limit = Math.max(16, Math.floor(maxChars));
  if (sanitized.length <= limit) return sanitized;
  return `${sanitized.slice(0, limit - 1).trimEnd()}…`;
}

export interface ActionReceiptToolHooks {
  readonly onSideEffectToolStart?: ((info: { readonly toolName: string }) => void) | undefined;
  readonly onSideEffectTool?:
    ((info: { readonly toolName: string; readonly receipt: ActionReceipt }) => void) | undefined;
}

/**
 * Wraps main-profile tools so every actual side-effect execution produces a runtime receipt
 * and exposes the receipt facts in the tool result for the model's MainTurnResponse claims.
 */
export function wrapToolsWithActionReceipts(
  tools: ToolSet,
  ledger: ActionReceiptLedger,
  hooks?: ActionReceiptToolHooks,
): ToolSet {
  const wrapped: Record<string, unknown> = {};
  for (const [toolName, definition] of Object.entries(tools)) {
    const meta = toolMetadataFor(toolName);
    const original = definition as unknown as {
      readonly execute?: (
        input: unknown,
        options?: { readonly toolCallId?: string | undefined },
      ) => Promise<unknown> | unknown;
    };
    if (!meta || meta.read_only || typeof original.execute !== 'function') {
      wrapped[toolName] = definition;
      continue;
    }
    const originalExecute = original.execute.bind(definition);
    wrapped[toolName] = {
      ...(definition as Record<string, unknown>),
      execute: async (input: unknown, options?: { readonly toolCallId?: string | undefined }) => {
        const toolCallId = options?.toolCallId;
        const noEffect = isNoEffectToolCall(toolName, input);
        if (!noEffect) hooks?.onSideEffectToolStart?.({ toolName });
        let result: unknown;
        try {
          result = await originalExecute(input, options);
        } catch (error) {
          const receipt = ledger.recordToolExecution({
            toolName,
            toolCallId,
            input,
            error,
          });
          if (receipt) hooks?.onSideEffectTool?.({ toolName, receipt });
          // ADR-0061: surface the structured failure to the model instead of rethrowing, so
          // it can write an honest reply from real tool facts without runtime fallback prose.
          return {
            ok: false,
            error_code: 'ERR_TOOL_EXECUTION',
            error: sanitizeToolExecutionError(error),
            retryable: true,
            ...(receipt
              ? {
                  action_receipt: {
                    receipt_id: receipt.receipt_id,
                    status: receipt.status,
                    effect_kind: receipt.effect_kind,
                    safe_summary_key: receipt.safe_summary_key,
                  },
                }
              : {}),
          };
        }
        const receipt = ledger.recordToolExecution({
          toolName,
          toolCallId,
          input,
          result,
        });
        if (receipt) {
          hooks?.onSideEffectTool?.({ toolName, receipt });
          const obj = asRecord(result);
          if (obj) {
            return {
              ...obj,
              action_receipt: {
                receipt_id: receipt.receipt_id,
                status: receipt.status,
                effect_kind: receipt.effect_kind,
                safe_summary_key: receipt.safe_summary_key,
              },
            };
          }
        }
        return result;
      },
    };
  }
  return wrapped as ToolSet;
}
