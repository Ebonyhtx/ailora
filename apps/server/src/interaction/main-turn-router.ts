import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ModelMessage, ToolSet } from 'ai';
import type { Logger } from 'pino';
import {
  AiloraError,
  stripInlineMarkdownForPlainTitle,
  wrapUntrustedExternalContent,
  type AgentProfileCard,
  type BrowserRuntimeStatus,
  type ChatStreamCloseReason,
  type ContentBlock,
  type DeliveryIntent,
  type SandboxRuntimeStatus,
  type SystemNotice,
  type ThreadInboxItem,
  type TurnErrorState,
} from '@ailora/protocol';
import { appendAuditLog, appendEventLog, withImmediateTx } from '../db/index.js';
import {
  buildProviderOptionsForRoute,
  resolveApiProtocol,
  type ApiProtocol,
  type ModelCapabilities,
  type ModelGateway,
} from '../llm/index.js';
import { projectModelText, requestMentionsReplacementChar } from '../llm/projection.js';
import {
  MainAgentLoopFacade,
  enqueueSteer,
  type QuiesceRunSandboxJobsFn,
  type RunRow,
  type RunStore,
  type SubagentRuntimePort,
} from '../orchestrator/index.js';
import {
  ThreadCompactor,
  isHeartbeatNoReply,
  loadCharacterState,
  resolveHeartbeatAttentionRowsInTx,
  type IdentityAndMarkdownProjector,
  type MemorySteward,
} from '../steward/index.js';
import { ActionReceiptLedger, wrapToolsWithActionReceipts } from './action-receipts.js';
import {
  buildInboundEmailPromptBlock,
  buildQuotedMessageBlock,
  buildUserContentParts,
  loadTurnAgentContext,
  parseInboundEmailTurnSource,
  sanitizePersistedToolCallProviderOptions,
  type ComposerContextRef,
  type InboundEmailTurnSource,
  type MessageAttachmentRef,
  type MessageQuote,
} from './agent-core.js';
import type { ThreadProgressCoordinator } from './progress.js';
import {
  createReplyTextProjector,
  normalizeReplyWhitespace,
  projectReplyText,
} from './reply-projection.js';
import type { InboxTurnExecutionContext } from './thread-inbox-coordinator.js';
import { serializeToolDefinitionsForBudget } from './tool-budget.js';
import { toolRequiresRecordedRun, toolsForProfile } from './tool-metadata.js';
import { createInteractionAgentTools, type DeferredTurnCard, type RunControlFn } from './tools.js';
import { resolveTurnControl } from './turn-control.js';
import type { CapabilityBridge } from './workspace-tools.js';
import type { RealtimeWsHub } from './ws-hub.js';

export type { ComposerContextRef, MessageAttachmentRef, MessageQuote } from './agent-core.js';

export interface MessageRow {
  readonly id: string;
  readonly thread_id: string;
  readonly role: 'user' | 'ailora' | 'card';
  readonly content_json: string;
  readonly client_mutation_id: string | null;
  readonly run_id: string | null;
  readonly unread: number;
  readonly created_at: string;
}

export interface HandleTurnInput {
  readonly threadId: string;
  readonly text: string;
  readonly attachments?: readonly { readonly library_item_id: string }[] | undefined;
  readonly refs?: readonly ComposerContextRef[] | undefined;
  readonly quote?: MessageQuote | undefined;
  readonly emailSource?: InboundEmailTurnSource | undefined;
  readonly clientMutationId?: string | undefined;
  readonly traceId?: string | undefined;
  readonly forceDurableRun?: boolean | undefined;
  readonly deliveryIntent?: DeliveryIntent | undefined;
}

export interface HandleTurnOutcome {
  readonly deduplicated: boolean;
  readonly kind: 'durable_run' | 'direct_reply' | 'system_notice' | 'turn_error';
  readonly userMessage: MessageRow;
  readonly replyMessage?: MessageRow | undefined;
  readonly run?: RunRow | undefined;
  readonly streamId?: string | undefined;
  /** ADR-0061 structured control-status notice (never an assistant prose bubble). */
  readonly notice?: SystemNotice | undefined;
  /** ADR-0061 structured turn failure state; no assistant message row is written. */
  readonly error?: TurnErrorState | undefined;
  /** True when this turn was explicitly stopped by the user mid-stream. */
  readonly stopped?: boolean | undefined;
}

function dismissPendingNonBlockingCards(
  db: DatabaseSync,
  threadId: string,
  nowIso: string,
): number {
  const pendingCards = db
    .prepare(
      `SELECT id, message_id FROM interaction_cards
       WHERE thread_id = ? AND status = 'pending' AND blocks_presence = 0`,
    )
    .all(threadId) as Array<{ id: string; message_id: string }>;

  const legacyPendingMsgs = db
    .prepare(
      `SELECT m.id, m.content_json
       FROM messages m
       LEFT JOIN approvals a ON a.card_message_id = m.id
       LEFT JOIN interaction_cards c ON c.message_id = m.id
       WHERE m.thread_id = ? AND m.role = 'card' AND a.id IS NULL AND c.id IS NULL`,
    )
    .all(threadId) as Array<{ id: string; content_json: string }>;

  const toDismissLegacy: Array<{ id: string; content: Record<string, unknown> }> = [];
  for (const row of legacyPendingMsgs) {
    try {
      const parsed = JSON.parse(row.content_json) as Record<string, unknown>;
      const status = typeof parsed['status'] === 'string' ? parsed['status'] : 'pending';
      if (status === 'pending' && parsed['kind'] !== 'approval') {
        toDismissLegacy.push({ id: row.id, content: parsed });
      }
    } catch {
      // ignore malformed
    }
  }

  if (pendingCards.length === 0 && toDismissLegacy.length === 0) return 0;

  withImmediateTx(db, () => {
    for (const card of pendingCards) {
      db.prepare(
        `UPDATE interaction_cards
         SET status = 'dismissed', resolved_at = COALESCE(resolved_at, ?), updated_at = ?
         WHERE id = ?`,
      ).run(nowIso, nowIso, card.id);
      const msgRow = db
        .prepare('SELECT content_json FROM messages WHERE id = ?')
        .get(card.message_id) as { content_json: string } | undefined;
      if (msgRow) {
        try {
          const obj = JSON.parse(msgRow.content_json) as Record<string, unknown>;
          obj['status'] = 'dismissed';
          obj['resolved_at'] = nowIso;
          db.prepare('UPDATE messages SET content_json = ? WHERE id = ?').run(
            JSON.stringify(obj),
            card.message_id,
          );
        } catch {
          // ignore
        }
      }
      appendEventLog(db, {
        eventType: 'card.updated',
        entityType: 'card',
        entityId: card.id,
        payload: {
          card_id: card.id,
          message_id: card.message_id,
          thread_id: threadId,
          status: 'dismissed',
        },
        createdAt: nowIso,
      });
    }

    for (const leg of toDismissLegacy) {
      leg.content['status'] = 'dismissed';
      leg.content['resolved_at'] = nowIso;
      db.prepare('UPDATE messages SET content_json = ? WHERE id = ?').run(
        JSON.stringify(leg.content),
        leg.id,
      );
      appendEventLog(db, {
        eventType: 'card.updated',
        entityType: 'message',
        entityId: leg.id,
        payload: { card_id: leg.id, thread_id: threadId, status: 'dismissed' },
        createdAt: nowIso,
      });
    }
  });
  return pendingCards.length + toDismissLegacy.length;
}

function nextCausalIso(afterIso: string): string {
  const afterMs = Date.parse(afterIso);
  const nowMs = Date.now();
  const safeMs = Number.isFinite(afterMs) ? Math.max(nowMs, afterMs + 2) : nowMs;
  return new Date(safeMs).toISOString();
}

function deriveConciseBranchTitle(seedText: string): string {
  const clean = stripInlineMarkdownForPlainTitle(
    seedText
      .replace(/^(?:我想让你帮我关注[:：\s]*|请帮我|帮我|Ailora[，,\s]*)/i, '')
      .replace(/[\r\n]+/g, ' '),
  );
  if (!clean) return '新对话';
  return clean.length > 14 ? `${clean.slice(0, 14)}…` : clean;
}

function isPlaceholderBranchTitle(title: string): boolean {
  const t = title.trim();
  return (
    t.length === 0 || t === '新支线' || t === '新对话' || t === 'New Branch' || t === 'Untitled'
  );
}

function resolveAttachmentMetaList(
  db: DatabaseSync,
  attachments: readonly { readonly library_item_id: string }[] | undefined,
): MessageAttachmentRef[] {
  if (!attachments || attachments.length === 0) return [];
  const results: MessageAttachmentRef[] = [];
  for (const ref of attachments) {
    const row = db
      .prepare(
        'SELECT id, title, mime_type, artifact_kind, bytes FROM library_items WHERE id = ? AND deleted_at IS NULL',
      )
      .get(ref.library_item_id) as
      | { id: string; title: string; mime_type: string; artifact_kind: string; bytes: number }
      | undefined;
    if (!row) continue;
    results.push({
      library_item_id: row.id,
      title: row.title,
      mime_type: row.mime_type,
      artifact_kind: row.artifact_kind,
      bytes: row.bytes,
    });
  }
  return results;
}

function stripToolExecutorsForRescue(tools: ToolSet): ToolSet {
  const out: Record<string, unknown> = {};
  for (const [name, def] of Object.entries(tools)) {
    if (def && typeof def === 'object') {
      const rest = { ...(def as Record<string, unknown>) };
      delete rest['execute'];
      out[name] = rest;
    }
  }
  return out as ToolSet;
}

function isAnthropicThinkingPossiblyActive(
  apiProtocol: ApiProtocol | undefined,
  routeMeta: ReturnType<ModelGateway['getPrimaryRouteMeta']>,
): boolean {
  if (apiProtocol !== 'anthropic_messages') return false;
  const route = routeMeta.route;
  if (!route) return false;
  const providerOpts = buildProviderOptionsForRoute(route);
  const anthropicOpts =
    providerOpts && typeof providerOpts === 'object'
      ? (providerOpts['anthropic'] as Record<string, unknown> | undefined)
      : undefined;
  const thinking = anthropicOpts?.['thinking'];
  if (thinking && typeof thinking === 'object') {
    const typeVal = (thinking as Record<string, unknown>)['type'];
    if (typeVal === 'disabled') return false;
    if (typeVal === 'enabled' || typeVal === 'adaptive') return true;
  }
  const effort = route.reasoningEffort;
  if (effort === 'off' || effort === 'disabled' || effort === 'none') return false;
  return routeMeta.inferred.reasoningLevels.some(
    (level) => level !== 'off' && level !== 'disabled' && level !== 'none',
  );
}

function turnErrorForCode(errorCode: string, error?: unknown): TurnErrorState {
  const detailReason =
    error instanceof AiloraError && error.details && typeof error.details['reason'] === 'string'
      ? error.details['reason']
      : undefined;
  const message = error instanceof Error ? error.message : '';

  if (errorCode === 'ERR_TURN_RESPONSE_INVALID') {
    return { code: 'turn_response_invalid', retryable: true };
  }
  if (errorCode === 'ERR_LLM_AUTH') {
    return { code: 'model_auth_failed', retryable: false };
  }
  if (
    errorCode === 'ERR_LLM_UNCONFIGURED' ||
    errorCode === 'ERR_VAULT_HANDLE_MISSING' ||
    errorCode === 'ERR_VAULT_LOCKED' ||
    detailReason === 'unconfigured' ||
    (errorCode === 'ERR_LLM_INVALID' && /No model configured/i.test(message))
  ) {
    return { code: 'model_unconfigured', retryable: false };
  }
  if (errorCode === 'ERR_LLM_RATE_LIMIT') {
    return { code: 'model_rate_limited', retryable: true };
  }
  if (errorCode === 'ERR_LLM_TIMEOUT') {
    return { code: 'model_timeout', retryable: true };
  }
  if (
    detailReason === 'context_overflow' ||
    (errorCode === 'ERR_LLM_INVALID' &&
      /context[_\s]?(?:length|window|hard limit)|maximum context|too many tokens|prompt is too long/i.test(
        message,
      ))
  ) {
    return { code: 'model_context_overflow', retryable: false };
  }
  if (errorCode.startsWith('ERR_LLM_')) {
    return { code: 'model_unavailable', retryable: true };
  }
  return { code: 'internal_error', retryable: true };
}

const TOOL_HISTORY_SENSITIVE_KEY_RE =
  /(?:password|passwd|passphrase|secret|token|api[_-]?key|authorization|cookie|private[_-]?key|credential|bearer|access[_-]?key|refresh[_-]?token|session[_-]?key|master[_-]?key|client[_-]?secret|signing[_-]?key)/i;

const TOOL_HISTORY_SECRET_PATTERNS: readonly RegExp[] = [
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/g,
  /\bAIza[0-9A-Za-z_-]{16,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[0-9A-Za-z-]{12,}/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
];

const TOOL_HISTORY_JSON_SECRET_RE =
  /(\\?["'][A-Za-z0-9_.-]*(?:password|passwd|passphrase|secret|token|api[_-]?key|authorization|cookie|private[_-]?key|credential|bearer|access[_-]?key|refresh[_-]?token|session[_-]?key|master[_-]?key|client[_-]?secret|signing[_-]?key)[A-Za-z0-9_.-]*\\?["']\s*:\s*)(?:\\?"(?:\\.|[^"\\])*\\?"|\\?'(?:\\.|[^'\\])*\\?')/gi;

const TOOL_HISTORY_ASSIGN_SECRET_RE =
  /(\b[A-Za-z0-9_.-]*(?:password|passwd|passphrase|secret|token|api[_-]?key|authorization|cookie|private[_-]?key|credential|bearer|access[_-]?key|refresh[_-]?token|session[_-]?key|master[_-]?key|client[_-]?secret|signing[_-]?key)[A-Za-z0-9_.-]*\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s,;}"']+)/gi;

const TOOL_HISTORY_HEADER_SECRET_RE =
  /(\b(?:proxy-)?authorization|set-cookie|cookie|x-api-key|x-auth-token|x-ailora-broker-token)(\s*:\s*)([^\r\n]+)/gi;

const UNTRUSTED_DELIMITER_DETECT_RE =
  /<\s*\/?\s*(?:external_data|untrusted_workspace_file|untrusted_workspace_search|untrusted_artifact)\b/i;

const UNTRUSTED_DELIMITER_STRIP_RE =
  /<\s*\/?\s*(?:external_data|untrusted_workspace_file|untrusted_workspace_search|untrusted_artifact)\b[^>]*>?/gi;

function scrubToolHistorySecretText(raw: string): string {
  let out = raw;
  for (const pattern of TOOL_HISTORY_SECRET_PATTERNS) {
    out = out.replace(pattern, '[REDACTED]');
  }
  out = out.replace(TOOL_HISTORY_JSON_SECRET_RE, '$1"[REDACTED]"');
  out = out.replace(TOOL_HISTORY_ASSIGN_SECRET_RE, '$1[REDACTED]');
  out = out.replace(TOOL_HISTORY_HEADER_SECRET_RE, '$1$2[REDACTED]');
  return out;
}

function redactStructuredToolValue(val: unknown, depth = 0): unknown {
  if (typeof val === 'string') return scrubToolHistorySecretText(val);
  if (val === null || typeof val !== 'object') return val;
  if (depth >= 4) return '[…]';
  if (Array.isArray(val)) {
    return val.slice(0, 16).map((item) => redactStructuredToolValue(item, depth + 1));
  }
  const obj: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>).slice(0, 24)) {
    if (TOOL_HISTORY_SENSITIVE_KEY_RE.test(k)) {
      obj[k] = '[REDACTED]';
    } else {
      obj[k] = redactStructuredToolValue(v, depth + 1);
    }
  }
  return obj;
}

export function extractCompactTurnToolMessages(
  generatedMessages: readonly ModelMessage[],
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const compactValue = (val: unknown, depth = 0): unknown => {
    if (typeof val === 'string') {
      const scrubbed = scrubToolHistorySecretText(val);
      if (UNTRUSTED_DELIMITER_DETECT_RE.test(scrubbed)) {
        const inner = scrubbed.replace(UNTRUSTED_DELIMITER_STRIP_RE, '').trim();
        const snippet = inner.length > 319 ? `${inner.slice(0, 319)}…` : inner;
        return wrapUntrustedExternalContent('tool://history-replay', snippet, {
          maxContentChars: 320,
        });
      }
      return scrubbed.length > 320 ? `${scrubbed.slice(0, 320)}…` : scrubbed;
    }
    if (val === null || typeof val !== 'object') return val;
    if (depth >= 2) return '[…]';
    if (Array.isArray(val)) {
      return val.slice(0, 8).map((item) => compactValue(item, depth + 1));
    }
    const obj: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>).slice(0, 12)) {
      if (TOOL_HISTORY_SENSITIVE_KEY_RE.test(k)) {
        obj[k] = '[REDACTED]';
      } else {
        obj[k] = compactValue(v, depth + 1);
      }
    }
    return obj;
  };
  const finalizeToolOutputText = (rawText: string): string => {
    const scrubbed = scrubToolHistorySecretText(rawText);
    if (UNTRUSTED_DELIMITER_DETECT_RE.test(scrubbed)) {
      const inner = scrubbed.replace(UNTRUSTED_DELIMITER_STRIP_RE, '').trim();
      const snippet = inner.length > 319 ? `${inner.slice(0, 319)}…` : inner;
      return wrapUntrustedExternalContent('tool://history-replay', snippet, {
        maxContentChars: 320,
      });
    }
    return scrubbed.length > 360 ? `${scrubbed.slice(0, 360)}…` : scrubbed;
  };
  const compactToolOutputText = (output: unknown): string => {
    if (typeof output === 'string') {
      return finalizeToolOutputText(output);
    }
    if (output && typeof output === 'object') {
      const rec = output as Record<string, unknown>;
      if (rec['type'] === 'text' && typeof rec['value'] === 'string') {
        return finalizeToolOutputText(rec['value']);
      }
      if (rec['type'] === 'json') {
        const s = JSON.stringify(redactStructuredToolValue(rec['value'] ?? null));
        return finalizeToolOutputText(s);
      }
      if (rec['type'] === 'content' && Array.isArray(rec['value'])) {
        const parts = rec['value']
          .map((p) => {
            if (p && typeof p === 'object') {
              const pr = p as Record<string, unknown>;
              if (pr['type'] === 'text' && typeof pr['text'] === 'string') return pr['text'];
              if (pr['type'] === 'media' || pr['type'] === 'image' || pr['type'] === 'file') {
                return '[media omitted]';
              }
            }
            return '';
          })
          .filter(Boolean)
          .join(' ');
        return finalizeToolOutputText(parts || '{"ok":true}');
      }
    }
    const raw = JSON.stringify(redactStructuredToolValue(output ?? null));
    return finalizeToolOutputText(raw);
  };

  for (let i = 0; i < generatedMessages.length - 1; i += 1) {
    const msg = generatedMessages[i];
    const next = generatedMessages[i + 1];
    if (!msg || !next || msg.role !== 'assistant' || next.role !== 'tool') continue;
    if (!Array.isArray(msg.content) || !Array.isArray(next.content)) continue;

    const toolCalls = msg.content.filter(
      (part): part is Extract<(typeof msg.content)[number], { type: 'tool-call' }> =>
        Boolean(part) &&
        typeof part === 'object' &&
        (part as { type?: unknown }).type === 'tool-call' &&
        typeof (part as { toolCallId?: unknown }).toolCallId === 'string' &&
        typeof (part as { toolName?: unknown }).toolName === 'string',
    );
    const toolResults = next.content.filter(
      (part): part is Extract<(typeof next.content)[number], { type: 'tool-result' }> =>
        Boolean(part) &&
        typeof part === 'object' &&
        (part as { type?: unknown }).type === 'tool-result' &&
        typeof (part as { toolCallId?: unknown }).toolCallId === 'string' &&
        typeof (part as { toolName?: unknown }).toolName === 'string',
    );
    if (toolCalls.length === 0 || toolResults.length === 0) continue;

    const resultById = new Map<string, (typeof toolResults)[number]>();
    for (const tr of toolResults) {
      resultById.set(tr.toolCallId, tr);
    }
    const matchedCalls = toolCalls.filter((tc) => resultById.has(tc.toolCallId));
    if (matchedCalls.length === 0) continue;

    out.push({
      role: 'assistant',
      content: matchedCalls.map((tc) => {
        let rawInputObj: Record<string, unknown> = {};
        if (tc.input && typeof tc.input === 'object' && !Array.isArray(tc.input)) {
          rawInputObj = tc.input as Record<string, unknown>;
        } else if (typeof tc.input === 'string') {
          try {
            const parsed = JSON.parse(tc.input) as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              rawInputObj = parsed as Record<string, unknown>;
            }
          } catch {
            // Fall back to empty object for non-JSON string tool input.
          }
        }
        const safeProviderOptions = sanitizePersistedToolCallProviderOptions(
          (tc as { providerOptions?: unknown }).providerOptions,
        );
        return {
          type: 'tool-call',
          toolCallId: tc.toolCallId,
          toolName: tc.toolName,
          input: compactValue(rawInputObj),
          ...(safeProviderOptions ? { providerOptions: safeProviderOptions } : {}),
        };
      }),
    });
    out.push({
      role: 'tool',
      content: matchedCalls.map((tc) => {
        const tr = resultById.get(tc.toolCallId)!;
        return {
          type: 'tool-result',
          toolCallId: tc.toolCallId,
          toolName: tc.toolName,
          output: { type: 'text', value: compactToolOutputText(tr.output) },
        };
      }),
    });
    i += 1;
  }
  // Cap at last 6 paired tool exchanges (12 messages) per turn so history stays compact.
  return out.length > 12 ? out.slice(-12) : out;
}

export function formatInboxItemForPrompt(item: ThreadInboxItem): string {
  const payload = item.payload;
  if (item.kind === 'subagent_message') {
    const name =
      typeof payload['subagent_name'] === 'string'
        ? payload['subagent_name']
        : (item.sender_id ?? item.source_run_id ?? 'subagent');
    const kind = typeof payload['kind'] === 'string' ? payload['kind'] : 'progress';
    const runId =
      typeof payload['run_id'] === 'string' ? payload['run_id'] : (item.source_run_id ?? '');
    const content =
      typeof payload['content'] === 'string' ? payload['content'] : JSON.stringify(payload);
    const deliverables = Array.isArray(payload['deliverables']) ? payload['deliverables'] : [];
    const delivLine =
      deliverables.length > 0 ? `\nDeliverables: ${JSON.stringify(deliverables)}` : '';
    return `<subagent_message from="${name}" run_id="${runId}" kind="${kind}">\n${content}${delivLine}\n</subagent_message>`;
  }
  if (item.kind === 'routine_event') {
    const routineKind =
      typeof payload['routine_kind'] === 'string' ? payload['routine_kind'] : 'cron';
    const title = typeof payload['title'] === 'string' ? payload['title'] : '定时事项';
    const detail =
      typeof payload['detail'] === 'string'
        ? payload['detail']
        : typeof payload['summary'] === 'string'
          ? payload['summary']
          : JSON.stringify(payload);
    if (routineKind === 'approval_decision') {
      const approvalId =
        typeof payload['approval_id'] === 'string'
          ? payload['approval_id'].replace(/[^a-zA-Z0-9_:-]/g, '')
          : '';
      const decision =
        typeof payload['decision'] === 'string'
          ? payload['decision'].replace(/[^a-zA-Z0-9_-]/g, '')
          : 'approved';
      const safeDetail = detail.replace(/<\s*\/?\s*approval_decision\b/gi, '&lt;approval_decision');
      return `<approval_decision approval_id="${approvalId}" status="${decision}">\n${safeDetail}\n</approval_decision>`;
    }
    return `<routine_event kind="${routineKind}" priority="${item.priority}" title="${title.replace(/"/g, "'")}">\n${detail}\n</routine_event>`;
  }
  if (typeof payload['text'] === 'string') return payload['text'];
  if (typeof payload['content'] === 'string') return payload['content'];
  return JSON.stringify(payload);
}

/**
 * ADR-0123 Main Conversation Turn Router (`server-interaction`):
 * - Slim facade delegating 100% of Main Agent turn execution to `MainAgentLoopFacade`
 *   (imported strictly from `server-orchestrator`, preserving 19-element import boundaries).
 * - Consumes `ThreadInboxCoordinator` batches & step-boundary `drainStepInbox` injections
 *   without ever aborting/superseding an active turn on incoming messages.
 * - Aborts ONLY on explicit user Stop / `/stop` / `stopThreadGeneration`.
 */
export class MainTurnRouter {
  private readonly activeThreadAbort = new Map<
    string,
    {
      readonly streamId: string;
      readonly abortController: AbortController;
    }
  >();
  private readonly activeStreamBuffers = new Map<
    string,
    { readonly streamId: string; text: string; readonly startedAt: string }
  >();
  private readonly threadTurnLocks = new Map<string, Promise<void>>();
  private runtimeDataDir: string;
  private runtimeProjector?: IdentityAndMarkdownProjector | undefined;
  private capabilityBridge?: CapabilityBridge | undefined;
  private mainLoopFacade?: MainAgentLoopFacade | undefined;
  private subagentRuntime?: SubagentRuntimePort | undefined;
  private readonly pluginFetchArchive?:
    ((input: { readonly url: string; readonly sha256: string }) => Promise<Buffer>) | undefined;
  private readonly runControl?: RunControlFn | undefined;
  private readonly quiesceRunSandboxJobs?: QuiesceRunSandboxJobsFn | undefined;
  private readonly progress?: ThreadProgressCoordinator | undefined;
  private readonly runtimeProfiles?:
    (() => Promise<readonly AgentProfileCard[]> | readonly AgentProfileCard[]) | undefined;
  private readonly sandboxStatus?:
    | (() =>
        SandboxRuntimeStatus | null | undefined | Promise<SandboxRuntimeStatus | null | undefined>)
    | undefined;
  private readonly browserStatus?:
    | (() =>
        BrowserRuntimeStatus | null | undefined | Promise<BrowserRuntimeStatus | null | undefined>)
    | undefined;
  private readonly logger?: Logger | undefined;
  private readonly compactor: ThreadCompactor;
  private donePresenceTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly probeCacheTtlMs = 15_000;
  private readonly pendingTurnUserMsgIds = new Map<string, Set<string>>();
  private cachedSandboxProbe: {
    readonly value: SandboxRuntimeStatus | null | undefined;
    readonly updatedAt: number;
    readonly isAsync: boolean;
  } | null = null;
  private sandboxProbeInFlight: Promise<SandboxRuntimeStatus | null | undefined> | null = null;
  private cachedBrowserProbe: {
    readonly value: BrowserRuntimeStatus | null | undefined;
    readonly updatedAt: number;
    readonly isAsync: boolean;
  } | null = null;
  private browserProbeInFlight: Promise<BrowserRuntimeStatus | null | undefined> | null = null;
  private cachedExternalProfilesProbe: {
    readonly value: readonly AgentProfileCard[] | undefined;
    readonly updatedAt: number;
    readonly isAsync: boolean;
  } | null = null;
  private externalProfilesProbeInFlight: Promise<readonly AgentProfileCard[] | undefined> | null =
    null;

  constructor(
    private readonly db: DatabaseSync,
    private readonly runStore: RunStore,
    private readonly steward: MemorySteward,
    private readonly gateway: ModelGateway,
    private readonly wsHub?: RealtimeWsHub | undefined,
    private readonly onRunSpawned?: (() => void) | undefined,
    options?: {
      readonly dataDir?: string | undefined;
      readonly projector?: IdentityAndMarkdownProjector | undefined;
      readonly capabilityBridge?: CapabilityBridge | undefined;
      readonly mainLoopFacade?: MainAgentLoopFacade | undefined;
      readonly subagentRuntime?: SubagentRuntimePort | undefined;
      readonly compactor?: ThreadCompactor | undefined;
      readonly runControl?: RunControlFn | undefined;
      readonly quiesceRunSandboxJobs?: QuiesceRunSandboxJobsFn | undefined;
      readonly progress?: ThreadProgressCoordinator | undefined;
      readonly pluginFetchArchive?:
        ((input: { readonly url: string; readonly sha256: string }) => Promise<Buffer>) | undefined;
      readonly runtimeProfiles?:
        (() => Promise<readonly AgentProfileCard[]> | readonly AgentProfileCard[]) | undefined;
      readonly sandboxStatus?:
        | (() =>
            | SandboxRuntimeStatus
            | null
            | undefined
            | Promise<SandboxRuntimeStatus | null | undefined>)
        | undefined;
      readonly browserStatus?:
        | (() =>
            | BrowserRuntimeStatus
            | null
            | undefined
            | Promise<BrowserRuntimeStatus | null | undefined>)
        | undefined;
      readonly logger?: Logger | undefined;
    },
  ) {
    this.runtimeDataDir = options?.dataDir ?? mkdtempSync(join(tmpdir(), 'ailora-router-data-'));
    this.runtimeProjector = options?.projector;
    this.capabilityBridge = options?.capabilityBridge;
    this.mainLoopFacade = options?.mainLoopFacade;
    this.subagentRuntime = options?.subagentRuntime ?? options?.mainLoopFacade?.subagentRuntime;
    this.runControl = options?.runControl;
    this.quiesceRunSandboxJobs = options?.quiesceRunSandboxJobs;
    this.progress = options?.progress;
    this.pluginFetchArchive = options?.pluginFetchArchive;
    this.runtimeProfiles = options?.runtimeProfiles;
    this.sandboxStatus = options?.sandboxStatus;
    this.browserStatus = options?.browserStatus;
    this.logger = options?.logger;
    this.compactor = options?.compactor ?? new ThreadCompactor(db, gateway);
  }

  private resolveMainLoopFacade(): MainAgentLoopFacade {
    if (!this.mainLoopFacade) {
      this.mainLoopFacade = new MainAgentLoopFacade({
        db: this.db,
        runStore: this.runStore,
        gateway: this.gateway,
        dataDir: this.runtimeDataDir,
        workspaceRoot: join(this.runtimeDataDir, 'workspace'),
        sandboxAvailable: Boolean(this.capabilityBridge?.runSandboxCommand),
      });
      if (!this.subagentRuntime) {
        this.subagentRuntime = this.mainLoopFacade.subagentRuntime;
      }
    }
    return this.mainLoopFacade;
  }

  setRuntimeContext(ctx: {
    readonly dataDir?: string | undefined;
    readonly projector?: IdentityAndMarkdownProjector | undefined;
    readonly capabilityBridge?: CapabilityBridge | undefined;
    readonly mainLoopFacade?: MainAgentLoopFacade | undefined;
    readonly subagentRuntime?: SubagentRuntimePort | undefined;
  }): void {
    if (ctx.dataDir) this.runtimeDataDir = ctx.dataDir;
    if (ctx.projector) this.runtimeProjector = ctx.projector;
    if (ctx.capabilityBridge) this.capabilityBridge = ctx.capabilityBridge;
    if (ctx.mainLoopFacade) {
      this.mainLoopFacade = ctx.mainLoopFacade;
      if (!ctx.subagentRuntime) {
        this.subagentRuntime = ctx.mainLoopFacade.subagentRuntime;
      }
    }
    if (ctx.subagentRuntime) this.subagentRuntime = ctx.subagentRuntime;
  }

  getActiveStreamSnapshot(threadId: string): {
    readonly stream_id: string;
    readonly text: string;
    readonly started_at: string;
  } | null {
    const active = this.activeStreamBuffers.get(threadId);
    if (!active) return null;
    return {
      stream_id: active.streamId,
      text: active.text,
      started_at: active.startedAt,
    };
  }

  /**
   * Explicitly stops the active Main Agent turn on `threadId` (invoked strictly by user Stop
   * button, `/stop`, or thread deletion — NEVER by newly incoming messages).
   */
  stopThreadGeneration(
    threadId: string,
    nowIso = new Date().toISOString(),
  ): {
    readonly stopped: boolean;
    readonly streamId: string | null;
  } {
    const active = this.activeThreadAbort.get(threadId);
    if (!active) {
      return { stopped: false, streamId: null };
    }
    active.abortController.abort();
    if (this.activeThreadAbort.get(threadId) === active) {
      this.activeThreadAbort.delete(threadId);
    }

    withImmediateTx(this.db, () => {
      this.db
        .prepare(
          `UPDATE active_streams
           SET status = 'stopped', abort_requested_at = ?, updated_at = ?
           WHERE stream_id = ? AND status = 'streaming'`,
        )
        .run(nowIso, nowIso, active.streamId);
    });
    this.wsHub?.emitPresence('idle', nowIso);
    return { stopped: true, streamId: active.streamId };
  }

  private systemNoticeOutcome(
    userMessage: MessageRow,
    threadId: string,
    notice: SystemNotice,
  ): HandleTurnOutcome {
    this.wsHub?.broadcastFrame({
      kind: 'system.notice',
      thread_id: threadId,
      ...notice,
    });
    this.wsHub?.flushPendingEvents();
    return {
      deduplicated: false,
      kind: 'system_notice',
      userMessage,
      notice,
    };
  }

  private chatErrorOutcome(
    userMessage: MessageRow,
    threadId: string,
    streamId: string,
    error: TurnErrorState,
  ): HandleTurnOutcome {
    this.wsHub?.broadcastFrame({
      kind: 'chat.error',
      thread_id: threadId,
      stream_id: streamId,
      error,
    });
    this.wsHub?.flushPendingEvents();
    return {
      deduplicated: false,
      kind: 'turn_error',
      userMessage,
      streamId,
      error,
    };
  }

  private isThreadEmailTainted(threadId: string, emailSource?: InboundEmailTurnSource): boolean {
    if (emailSource) return true;
    if (threadId === 'thread_main') return false;
    const tRow = this.db.prepare('SELECT kind FROM threads WHERE id = ?').get(threadId) as
      { kind?: string } | undefined;
    if (tRow?.kind !== 'branch') return false;
    try {
      const linkedInbound = this.db
        .prepare('SELECT 1 FROM inbound_emails WHERE routed_thread_id = ? LIMIT 1')
        .get(threadId);
      if (linkedInbound) return true;
    } catch {
      // Minimal test DB harnesses without inbound_emails table.
    }
    const hasEmailMsg = this.db
      .prepare(
        `SELECT 1 FROM messages
         WHERE thread_id = ? AND json_extract(content_json, '$.email_source') IS NOT NULL
         LIMIT 1`,
      )
      .get(threadId);
    return Boolean(hasEmailMsg);
  }

  /**
   * ADR-0123 Lane 1 consumer entrypoint invoked by `ThreadInboxCoordinator`:
   * Executes an atomically claimed `thread_inbox` batch (`user_message`, `subagent_message`,
   * `routine_event`) on the unified `MainAgentLoopFacade` with live step-boundary
   * `drainStepInbox` injection and zero mid-turn superseding aborts.
   */
  async executeInboxTurn(
    threadId: string,
    initialBatch: readonly ThreadInboxItem[],
    inboxCtx: InboxTurnExecutionContext,
  ): Promise<void> {
    if (initialBatch.length === 0) return;

    const userItems = initialBatch.filter((item) => item.kind === 'user_message');
    const nonUserItems = initialBatch.filter((item) => item.kind !== 'user_message');
    const primaryUserItem = userItems[userItems.length - 1];

    let persistedUserMsg: MessageRow | undefined;
    if (primaryUserItem?.source_message_id) {
      persistedUserMsg = this.db
        .prepare('SELECT * FROM messages WHERE id = ?')
        .get(primaryUserItem.source_message_id) as MessageRow | undefined;
    }

    const parsedPayload = primaryUserItem?.payload ?? initialBatch[0]!.payload;
    const rawUserTexts = userItems
      .map((item) => (typeof item.payload['text'] === 'string' ? item.payload['text'].trim() : ''))
      .filter(Boolean);
    const nonUserBlocks = nonUserItems.map(formatInboxItemForPrompt);
    const combinedPromptText = [...rawUserTexts, ...nonUserBlocks].filter(Boolean).join('\n\n');

    const traceId =
      typeof parsedPayload['trace_id'] === 'string' && parsedPayload['trace_id']
        ? parsedPayload['trace_id']
        : `tr_${randomUUID()}`;
    const attachments = Array.isArray(parsedPayload['attachments'])
      ? (parsedPayload['attachments'] as MessageAttachmentRef[])
      : [];
    const refs = Array.isArray(parsedPayload['refs'])
      ? (parsedPayload['refs'] as ComposerContextRef[]).slice(0, 12)
      : [];
    const quote =
      parsedPayload['quote'] && typeof parsedPayload['quote'] === 'object'
        ? (parsedPayload['quote'] as MessageQuote)
        : undefined;
    // Fail-closed taint preservation across coalesced inbox batches: inspect EVERY item in
    // `userItems` (and fallback `initialBatch`) so a follow-up web user message coalesced
    // after an `inbound_email` item can never clear email taint or provenance.
    const emailSources = (userItems.length > 0 ? userItems : initialBatch)
      .map((item) => parseInboundEmailTurnSource(item.payload['email_source']))
      .filter((src): src is InboundEmailTurnSource => Boolean(src));
    const emailSource =
      emailSources[0] ??
      initialBatch
        .map((item) => parseInboundEmailTurnSource(item.payload['email_source']))
        .find((src): src is InboundEmailTurnSource => Boolean(src));
    const extraEmailBlocks = emailSources.slice(1).map((src) => buildInboundEmailPromptBlock(src));
    const nonEmailUserTexts = userItems
      .filter((item) => !parseInboundEmailTurnSource(item.payload['email_source']))
      .map((item) => (typeof item.payload['text'] === 'string' ? item.payload['text'].trim() : ''))
      .filter(Boolean);
    const coalescedSupplementalText = emailSource
      ? [...extraEmailBlocks, ...nonEmailUserTexts, ...nonUserBlocks].filter(Boolean).join('\n\n')
      : undefined;

    const syntheticMessage: MessageRow = persistedUserMsg ?? {
      id: `inbox_${initialBatch[0]!.id}`,
      thread_id: threadId,
      role: 'user',
      content_json: JSON.stringify({ text: combinedPromptText }),
      client_mutation_id: null,
      run_id: initialBatch[0]!.source_run_id ?? null,
      unread: 0,
      created_at: initialBatch[0]!.created_at,
    };

    const rawUserTextForControls = rawUserTexts.join('\n').trim();
    if (primaryUserItem && !emailSource && rawUserTextForControls) {
      const deliveryIntent = parsedPayload['delivery_intent'];
      if (deliveryIntent === 'steer') {
        const activeRun = this.db
          .prepare(
            `SELECT id FROM runs
             WHERE thread_id = ? AND agent_role <> 'verifier'
               AND status IN ('queued', 'running', 'awaiting_approval', 'awaiting_user', 'paused')
             ORDER BY updated_at DESC LIMIT 1`,
          )
          .get(threadId) as { id: string } | undefined;
        if (activeRun) {
          enqueueSteer(this.db, {
            runId: activeRun.id,
            threadId,
            instruction: rawUserTextForControls,
            nowIso: nextCausalIso(syntheticMessage.created_at),
          });
        }
      }
      const threadRow = this.db
        .prepare('SELECT kind, title FROM threads WHERE id = ?')
        .get(threadId) as { kind: string; title: string } | undefined;
      if (
        threadRow?.kind === 'branch' &&
        (this.gateway.isTierReady('fast_cheap') || this.gateway.isTierReady('balanced'))
      ) {
        void this.refineBranchTitleAsync(threadId, rawUserTextForControls, traceId);
      }
    }

    const turnSource: 'subagent_wakeup' | 'routine_event' | undefined =
      userItems.length === 0 && nonUserItems.length > 0
        ? nonUserItems.some((item) => item.kind === 'subagent_message')
          ? 'subagent_wakeup'
          : 'routine_event'
        : undefined;
    const allowNoReply =
      userItems.length === 0 &&
      nonUserItems.length > 0 &&
      nonUserItems.every(
        (item) => item.kind === 'routine_event' && item.payload['allow_no_reply'] === true,
      );
    const heartbeatAttentionIds: string[] = nonUserItems
      .filter((item) => item.kind === 'routine_event' && item.payload['allow_no_reply'] === true)
      .map((item) => item.payload['attention_id'])
      .filter((id): id is string => typeof id === 'string' && id.length > 0);

    await this.executeUnifiedMainTurn({
      threadId,
      traceId,
      userMsg: syntheticMessage,
      isPersistedUserMessage: Boolean(persistedUserMsg),
      ...(turnSource ? { turnSource } : {}),
      ...(allowNoReply ? { allowNoReply: true } : {}),
      heartbeatAttentionIds,
      cleanText: combinedPromptText,
      displayFallbackText:
        combinedPromptText ||
        [...refs.map((r) => `[${r.title}]`), ...attachments.map((a) => `[${a.title}]`)].join(' '),
      resolvedAttachments: attachments,
      resolvedRefs: refs,
      quote,
      emailSource,
      ...(coalescedSupplementalText ? { coalescedSupplementalText } : {}),
      claimerId: inboxCtx.claimerId,
      externalSignal: inboxCtx.signal,
      pollInbox: () => {
        const drained = inboxCtx.drainStepInbox();
        for (const item of drained) {
          if (item.kind === 'routine_event' && item.payload['allow_no_reply'] === true) {
            const attId = item.payload['attention_id'];
            if (
              typeof attId === 'string' &&
              attId.length > 0 &&
              !heartbeatAttentionIds.includes(attId)
            ) {
              heartbeatAttentionIds.push(attId);
            }
          }
        }
        return drained.map((item) => ({
          id: item.id,
          kind: item.kind,
          senderLabel: item.sender_id ?? item.sender_role,
          text: formatInboxItemForPrompt(item),
        }));
      },
    });
  }

  async handleUserTurn(input: HandleTurnInput): Promise<HandleTurnOutcome> {
    const cleanText = input.text.trim();
    const resolvedAttachments = resolveAttachmentMetaList(this.db, input.attachments);
    const resolvedRefs = Array.isArray(input.refs) ? input.refs.slice(0, 12) : [];
    if (!cleanText && resolvedAttachments.length === 0 && resolvedRefs.length === 0) {
      throw new AiloraError('ERR_VALIDATION', 'Message text, reference, or attachment is required');
    }

    const threadRow = this.db
      .prepare('SELECT id, kind, title FROM threads WHERE id = ?')
      .get(input.threadId) as { id: string; kind: 'main' | 'branch'; title: string } | undefined;
    if (!threadRow) {
      throw new AiloraError('ERR_NOT_FOUND', `Thread "${input.threadId}" not found`);
    }

    if (input.clientMutationId) {
      const duplicate = this.db
        .prepare('SELECT * FROM messages WHERE client_mutation_id = ?')
        .get(input.clientMutationId) as MessageRow | undefined;
      if (duplicate) {
        return {
          deduplicated: true,
          kind: 'direct_reply',
          userMessage: duplicate,
        };
      }
    }

    const userCreatedAt = new Date().toISOString();
    const traceId = input.traceId ?? `tr_${randomUUID()}`;
    const displayFallbackText =
      cleanText ||
      [
        ...resolvedRefs.map((r) => `[${r.title}]`),
        ...resolvedAttachments.map((a) => `[${a.title}]`),
      ].join(' ');

    const userMsg = this.insertMessage(
      input.threadId,
      'user',
      {
        text: cleanText,
        ...(input.quote ? { quote: input.quote } : {}),
        ...(input.emailSource ? { email_source: input.emailSource } : {}),
        ...(resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
        ...(resolvedRefs.length > 0 ? { refs: resolvedRefs } : {}),
      },
      {
        clientMutationId: input.clientMutationId,
        nowIso: userCreatedAt,
      },
    );

    if (!input.emailSource) {
      dismissPendingNonBlockingCards(this.db, input.threadId, userCreatedAt);
    }

    const activeRuns = this.db
      .prepare(
        `SELECT id, title, status FROM runs
         WHERE thread_id = ? AND parent_run_id IS NULL
           AND agent_role <> 'verifier'
           AND status IN ('queued', 'running', 'awaiting_approval', 'awaiting_user', 'paused')
         ORDER BY updated_at DESC LIMIT 6`,
      )
      .all(input.threadId) as Array<{ id: string; title: string; status: string }>;

    const control = input.emailSource
      ? { kind: 'normal' as const, text: cleanText || displayFallbackText }
      : resolveTurnControl(cleanText || displayFallbackText, input.forceDurableRun === true);

    if (
      !input.emailSource &&
      control.kind === 'stop' &&
      activeRuns.length === 0 &&
      this.activeThreadAbort.has(input.threadId)
    ) {
      this.stopThreadGeneration(input.threadId, userCreatedAt);
      const stopIso = nextCausalIso(userCreatedAt);
      this.wsHub?.emitPresence('idle', stopIso);
      return this.systemNoticeOutcome(userMsg, input.threadId, { notice: 'turn_stopped' });
    }

    const wantsPause = !input.emailSource && control.kind === 'pause';
    if (!input.emailSource && (wantsPause || control.kind === 'stop') && activeRuns.length > 0) {
      const isExplicitSlashStop = control.kind === 'stop';
      if (wantsPause) {
        const pauseIso = nextCausalIso(userCreatedAt);
        if (activeRuns.length > 1) {
          this.wsHub?.emitPresence('idle', pauseIso);
          return this.systemNoticeOutcome(userMsg, input.threadId, {
            notice: 'need_run_choice',
            run_titles: activeRuns.map((r) => r.title),
          });
        }
        const target = activeRuns[0]!;
        if (target.status === 'paused') {
          this.wsHub?.emitPresence('idle', pauseIso);
          return this.systemNoticeOutcome(userMsg, input.threadId, {
            notice: 'run_already_paused',
          });
        }
        let pausedOk = false;
        if (this.runControl) {
          const res = await this.runControl({ runId: target.id, action: 'pause' });
          pausedOk = res.ok;
        } else if (target.status === 'queued') {
          try {
            this.runStore.transitionRun(target.id, 'paused', {
              reason: 'user_paused',
              nextStep: 'resume_worker',
              checkpointState: { paused_reason: 'user_paused', paused_at: pauseIso },
              nowIso: pauseIso,
            });
            pausedOk = true;
          } catch {
            pausedOk = false;
          }
        }
        this.wsHub?.emitPresence('idle', pauseIso);
        return this.systemNoticeOutcome(userMsg, input.threadId, {
          notice: pausedOk ? 'run_paused' : 'run_pause_blocked',
        });
      }

      if (!isExplicitSlashStop && activeRuns.length > 1) {
        if (this.activeThreadAbort.has(input.threadId)) {
          this.stopThreadGeneration(input.threadId, userCreatedAt);
        }
        const stopIso = nextCausalIso(userCreatedAt);
        this.wsHub?.emitPresence('idle', stopIso);
        return this.systemNoticeOutcome(userMsg, input.threadId, {
          notice: 'need_run_choice',
          run_titles: activeRuns.map((r) => r.title),
        });
      }
      if (this.activeThreadAbort.has(input.threadId)) {
        this.stopThreadGeneration(input.threadId, userCreatedAt);
      }
      const stopRunExplicitly = async (runIdToStop: string): Promise<void> => {
        if (this.runControl) {
          try {
            const result = await this.runControl({ runId: runIdToStop, action: 'cancel' });
            if (result.ok) return;
          } catch {
            // Fall back to store-level stop below.
          }
        }
        this.runStore.requestExplicitStop(runIdToStop);
        await this.quiesceRunSandboxJobs?.([runIdToStop]);
      };
      for (const ar of activeRuns) {
        try {
          await stopRunExplicitly(ar.id);
        } catch {
          // Run may have finished concurrently
        }
        const descendantRuns = this.db
          .prepare(
            `WITH RECURSIVE run_tree(id) AS (
               SELECT id FROM runs WHERE parent_run_id = ?
               UNION ALL
               SELECT r.id FROM runs r JOIN run_tree t ON r.parent_run_id = t.id
             )
             SELECT id FROM run_tree`,
          )
          .all(ar.id) as Array<{ id: string }>;
        for (const cr of descendantRuns) {
          try {
            await stopRunExplicitly(cr.id);
          } catch {
            // ignore already-terminal descendants
          }
        }
      }
      const stopIso = nextCausalIso(userCreatedAt);
      this.wsHub?.emitPresence('idle', stopIso);
      return this.systemNoticeOutcome(userMsg, input.threadId, { notice: 'run_stopped' });
    }

    // ADR-0123: Incoming user messages NEVER abort or supersede an active in-flight turn;
    // they serialize cleanly behind the per-thread turn lock or drain via `thread_inbox`.
    if (!input.emailSource && input.deliveryIntent === 'steer') {
      const activeRun = activeRuns[0];
      if (activeRun && cleanText) {
        enqueueSteer(this.db, {
          runId: activeRun.id,
          threadId: input.threadId,
          instruction: cleanText,
          nowIso: nextCausalIso(userCreatedAt),
        });
      }
    }

    if (
      !input.emailSource &&
      threadRow.kind === 'branch' &&
      isPlaceholderBranchTitle(threadRow.title)
    ) {
      const quickTitle = deriveConciseBranchTitle(displayFallbackText);
      const titleIso = nextCausalIso(userCreatedAt);
      withImmediateTx(this.db, () => {
        this.db
          .prepare('UPDATE threads SET title = ?, updated_at = ? WHERE id = ?')
          .run(quickTitle, titleIso, input.threadId);
        appendEventLog(this.db, {
          eventType: 'settings.updated',
          entityType: 'thread',
          entityId: input.threadId,
          payload: { thread_id: input.threadId, title: quickTitle },
          createdAt: titleIso,
        });
      });
      this.wsHub?.flushPendingEvents();

      if (this.gateway.isTierReady('fast_cheap') || this.gateway.isTierReady('balanced')) {
        void this.refineBranchTitleAsync(input.threadId, displayFallbackText, traceId);
      }
    }

    if (control.kind === 'stop' || control.kind === 'pause') {
      return this.systemNoticeOutcome(userMsg, input.threadId, { notice: 'no_active_turn' });
    }

    return this.executeUnifiedMainTurn({
      threadId: input.threadId,
      traceId,
      userMsg,
      isPersistedUserMessage: true,
      cleanText,
      displayFallbackText,
      resolvedAttachments,
      resolvedRefs,
      quote: input.quote,
      emailSource: input.emailSource,
    });
  }

  private async executeUnifiedMainTurn(params: {
    readonly threadId: string;
    readonly traceId: string;
    readonly userMsg: MessageRow;
    readonly isPersistedUserMessage: boolean;
    readonly cleanText: string;
    readonly displayFallbackText: string;
    readonly resolvedAttachments: readonly MessageAttachmentRef[];
    readonly resolvedRefs: readonly ComposerContextRef[];
    readonly quote?: MessageQuote | undefined;
    readonly emailSource?: InboundEmailTurnSource | undefined;
    readonly coalescedSupplementalText?: string | undefined;
    readonly turnSource?: 'subagent_wakeup' | 'routine_event' | undefined;
    readonly allowNoReply?: boolean | undefined;
    readonly heartbeatAttentionIds?: readonly string[] | undefined;
    readonly claimerId?: string | undefined;
    readonly externalSignal?: AbortSignal | undefined;
    readonly pollInbox?:
      | (() =>
          | Promise<
              readonly {
                readonly id?: string | undefined;
                readonly kind:
                  'user_message' | 'subagent_message' | 'routine_event' | 'main_instruction';
                readonly senderLabel?: string | undefined;
                readonly text: string;
              }[]
            >
          | readonly {
              readonly id?: string | undefined;
              readonly kind:
                'user_message' | 'subagent_message' | 'routine_event' | 'main_instruction';
              readonly senderLabel?: string | undefined;
              readonly text: string;
            }[])
      | undefined;
  }): Promise<HandleTurnOutcome> {
    const {
      threadId,
      traceId,
      userMsg,
      isPersistedUserMessage,
      cleanText,
      displayFallbackText,
      resolvedAttachments,
      resolvedRefs,
      quote,
      emailSource,
    } = params;
    const isEmailTaintedTurn = this.isThreadEmailTainted(threadId, emailSource);
    const userCreatedAt = userMsg.created_at;
    const resolvePendingHeartbeatTerminalInTx = (
      outcome: 'main_turn_failed' | 'main_turn_aborted',
      nowIso: string,
    ): void => {
      const linkedAttentionIds = params.heartbeatAttentionIds ?? [];
      if (linkedAttentionIds.length === 0) return;
      const resolved = resolveHeartbeatAttentionRowsInTx(this.db, {
        attentionIds: linkedAttentionIds,
        outcome,
        nowIso,
      });
      if (resolved > 0) {
        appendAuditLog(this.db, {
          actor: 'system:steward',
          plane: 'interaction',
          action: `steward.heartbeat.${outcome}`,
          targetRef: threadId,
          metadata: {
            trace_id: traceId,
            attention_ids: linkedAttentionIds,
            resolved,
          },
          timestamp: nowIso,
        });
      }
    };

    if (!this.gateway.isTierReady('balanced')) {
      withImmediateTx(this.db, () => {
        resolvePendingHeartbeatTerminalInTx('main_turn_failed', nextCausalIso(userCreatedAt));
      });
      return this.chatErrorOutcome(userMsg, threadId, `stream_${randomUUID()}`, {
        code: 'model_unconfigured',
        retryable: false,
      });
    }

    this.wsHub?.flushPendingEvents();

    let pendingSet = this.pendingTurnUserMsgIds.get(threadId);
    if (!pendingSet) {
      pendingSet = new Set<string>();
      this.pendingTurnUserMsgIds.set(threadId, pendingSet);
    }
    if (isPersistedUserMessage) {
      pendingSet.add(userMsg.id);
    }
    const untrackPendingUserMsg = (): void => {
      if (!isPersistedUserMessage) return;
      const set = this.pendingTurnUserMsgIds.get(threadId);
      if (!set) return;
      set.delete(userMsg.id);
      if (set.size === 0) this.pendingTurnUserMsgIds.delete(threadId);
    };

    const priorLock = this.threadTurnLocks.get(threadId) ?? Promise.resolve();
    let releaseTurnLock!: () => void;
    const currentTurnGate = new Promise<void>((resolve) => {
      releaseTurnLock = resolve;
    });
    const chainedTail = priorLock.then(() => currentTurnGate);
    this.threadTurnLocks.set(threadId, chainedTail);
    await priorLock;

    const streamId = `str_${randomUUID()}`;
    const abortController = new AbortController();
    const onExternalAbort = () => abortController.abort();
    if (params.externalSignal) {
      if (params.externalSignal.aborted) abortController.abort();
      else params.externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const abortEntry = { streamId, abortController };
    const streamStartIso = nextCausalIso(userCreatedAt);
    this.activeThreadAbort.set(threadId, abortEntry);
    this.activeStreamBuffers.set(threadId, {
      streamId,
      text: '',
      startedAt: streamStartIso,
    });

    withImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO active_streams (
             stream_id, thread_id, run_id, status, last_seq, created_at, updated_at
           ) VALUES (?, ?, NULL, 'streaming', 0, ?, ?)`,
        )
        .run(streamId, threadId, streamStartIso, streamStartIso);
    });

    if (this.donePresenceTimer) {
      clearTimeout(this.donePresenceTimer);
      this.donePresenceTimer = null;
    }
    this.wsHub?.emitPresence('thinking', streamStartIso);
    this.wsHub?.flushPendingEvents();

    const emittedBlocks: ContentBlock[] = [];
    const emittedDeclarativeBlockIds = new Set<string>();
    const executedTools: string[] = [];
    const pendingTurnCards: DeferredTurnCard[] = [];
    let deskStateChanged = false;
    const executedToolDetails: Array<{
      readonly name: string;
      readonly summary: string;
      readonly ok: boolean;
      readonly meta?: Readonly<Record<string, unknown>> | undefined;
    }> = [];
    const receiptLedger = new ActionReceiptLedger({
      db: this.db,
      turnId: streamId,
      threadId,
    });

    let replyText = '';
    let chunkSeq = 0;
    let turnError: TurnErrorState | undefined;
    let needsStepParagraphBreak = false;
    let currentStepReplyStartLen = 0;
    let emittedVisibleTextBeforeTool = false;
    const hasCurrentStepVisibleText = (): boolean =>
      replyText.slice(currentStepReplyStartLen).trim().length > 0;

    const facade = this.resolveMainLoopFacade();
    let latestMainMessagesSnapshot: readonly ModelMessage[] = [];
    const companionTools = wrapToolsWithActionReceipts(
      toolsForProfile(
        createInteractionAgentTools({
          db: this.db,
          runStore: this.runStore,
          threadId,
          traceId,
          sourceText: cleanText || displayFallbackText,
          sourceMessageId: isPersistedUserMessage ? userMsg.id : undefined,
          ...(isEmailTaintedTurn ? { originChannel: 'inbound_email' as const } : {}),
          dataDir: this.runtimeDataDir,
          flushEvents: () => this.wsHub?.flushPendingEvents(),
          capabilityBridge: this.capabilityBridge,
          pluginFetchArchive: this.pluginFetchArchive,
          runtimeProfiles: this.runtimeProfiles,
          projector: this.runtimeProjector,
          onRunSpawned: this.onRunSpawned,
          runControl: this.runControl,
          ...(this.quiesceRunSandboxJobs
            ? { quiesceRunSandboxJobs: this.quiesceRunSandboxJobs }
            : {}),
          subagentRuntime: this.subagentRuntime ?? facade.subagentRuntime,
          getMainMessages: () => latestMainMessagesSnapshot,
          onProgress: (event) => this.progress?.note(event),
          deferCardPersistence: true,
          onDeferredCard: (card) => {
            pendingTurnCards.push(card);
          },
          onDeskStateChanged: () => {
            deskStateChanged = true;
          },
          onBlocksEmitted: (blocks) => {
            for (const b of blocks) emittedBlocks.push(b);
          },
          emittedDeclarativeBlockIds,
          hasEmittedVisibleTextBeforeTool: () =>
            emittedVisibleTextBeforeTool || hasCurrentStepVisibleText(),
          onToolExecuted: (info) => {
            executedToolDetails.push(info);
          },
        }),
        'main',
      ),
      receiptLedger,
    );

    const routeMeta = this.gateway.getPrimaryRouteMeta('dialogue', 'balanced');
    const activeApiProtocol: ApiProtocol | undefined =
      routeMeta.route?.apiProtocol ??
      routeMeta.inferred?.protocol ??
      (routeMeta.route ? resolveApiProtocol(routeMeta.route.provider) : undefined);
    const modalCaps =
      typeof this.gateway.getModelModalCapabilities === 'function'
        ? this.gateway.getModelModalCapabilities('dialogue', 'balanced')
        : {
            vision: routeMeta.inferred.capabilities.vision === true,
            pdf: routeMeta.inferred.capabilities.pdf === true,
            audio: routeMeta.inferred.capabilities.audio === true,
            video: routeMeta.inferred.capabilities.video === true,
          };
    const effectiveCapabilities: Required<ModelCapabilities> = {
      ...routeMeta.inferred.capabilities,
      vision: modalCaps.vision,
      pdf: modalCaps.pdf,
      audio: modalCaps.audio,
      video: modalCaps.video,
      midConversationSystem:
        routeMeta.inferred.capabilities.midConversationSystem === true &&
        activeApiProtocol === 'openai_responses',
    };

    const quoteBlock = buildQuotedMessageBlock(this.db, threadId, quote);
    const emailSourceBlock = buildInboundEmailPromptBlock(emailSource);
    const currentUserContent = buildUserContentParts(
      this.db,
      this.runtimeDataDir,
      emailSource
        ? [quoteBlock, emailSourceBlock, params.coalescedSupplementalText]
            .filter(Boolean)
            .join('\n\n')
        : [quoteBlock, cleanText].filter(Boolean).join('\n\n'),
      resolvedAttachments,
      effectiveCapabilities,
      resolvedRefs,
    );

    try {
      const resolveCachedProbe = async <T>(
        getter: (() => T | Promise<T>) | undefined,
        getCache: () => {
          readonly value: T;
          readonly updatedAt: number;
          readonly isAsync: boolean;
        } | null,
        setCache: (entry: {
          readonly value: T;
          readonly updatedAt: number;
          readonly isAsync: boolean;
        }) => void,
        getInFlight: () => Promise<T> | null,
        setInFlight: (p: Promise<T> | null) => void,
        transform: (raw: T) => T,
        fallback: T,
      ): Promise<T> => {
        if (!getter) return fallback;
        const now = Date.now();
        const cached = getCache();
        if (cached && cached.isAsync && now - cached.updatedAt < this.probeCacheTtlMs) {
          return cached.value;
        }
        let raw: T | Promise<T>;
        try {
          raw = getter();
        } catch {
          return cached ? cached.value : fallback;
        }
        if (
          raw === null ||
          raw === undefined ||
          typeof (raw as PromiseLike<T>).then !== 'function'
        ) {
          const val = transform(raw as T);
          setCache({ value: val, updatedAt: now, isAsync: false });
          return val;
        }
        let pending = getInFlight();
        if (!pending) {
          pending = Promise.resolve(raw)
            .then((resolved) => {
              const val = transform(resolved);
              setCache({ value: val, updatedAt: Date.now(), isAsync: true });
              return val;
            })
            .catch(() => getCache()?.value ?? fallback)
            .finally(() => {
              setInFlight(null);
            });
          setInFlight(pending);
        }
        if (cached) return cached.value;
        let timer: NodeJS.Timeout | undefined;
        try {
          return await Promise.race([
            pending,
            new Promise<T>((resolveTimeout) => {
              timer = setTimeout(() => resolveTimeout(fallback), 250);
              timer.unref?.();
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      };

      const runtimeSandboxStatus = await resolveCachedProbe<
        SandboxRuntimeStatus | null | undefined
      >(
        this.sandboxStatus,
        () => this.cachedSandboxProbe,
        (entry) => {
          this.cachedSandboxProbe = entry;
        },
        () => this.sandboxProbeInFlight,
        (p) => {
          this.sandboxProbeInFlight = p;
        },
        (v) => v,
        undefined,
      );
      const runtimeBrowserStatus = await resolveCachedProbe<
        BrowserRuntimeStatus | null | undefined
      >(
        this.browserStatus,
        () => this.cachedBrowserProbe,
        (entry) => {
          this.cachedBrowserProbe = entry;
        },
        () => this.browserProbeInFlight,
        (p) => {
          this.browserProbeInFlight = p;
        },
        (v) => v,
        undefined,
      );
      const externalProfiles = await resolveCachedProbe<readonly AgentProfileCard[] | undefined>(
        this.runtimeProfiles,
        () => this.cachedExternalProfilesProbe,
        (entry) => {
          this.cachedExternalProfilesProbe = entry;
        },
        () => this.externalProfilesProbeInFlight,
        (p) => {
          this.externalProfilesProbeInFlight = p;
        },
        (all) => (all ? all.filter((profile) => profile.runtime_kind !== 'builtin') : undefined),
        undefined,
      );

      const sandboxAvailable =
        runtimeSandboxStatus !== undefined && runtimeSandboxStatus !== null
          ? runtimeSandboxStatus.sandbox_ready
          : undefined;
      const previewTools = facade.assembleMainToolSet({
        threadId,
        traceId,
        companionTools,
        originChannel: isEmailTaintedTurn ? 'inbound_email' : undefined,
        sandboxAvailable,
        apiProtocol: activeApiProtocol,
        modelCapabilities: modalCaps,
      });
      const toolSchemasJson = JSON.stringify(Object.keys(previewTools));
      const toolDefinitionsText = serializeToolDefinitionsForBudget(previewTools);

      const loadCurrentContext = () =>
        loadTurnAgentContext(
          this.db,
          this.steward,
          this.runtimeDataDir,
          displayFallbackText,
          threadId,
          currentUserContent,
          toolSchemasJson,
          effectiveCapabilities,
          isPersistedUserMessage ? userMsg.id : undefined,
          routeMeta.inferred.contextWindow,
          toolDefinitionsText,
          runtimeSandboxStatus,
          externalProfiles,
          runtimeBrowserStatus,
          isEmailTaintedTurn,
          activeApiProtocol,
        );

      let context = loadCurrentContext();
      let compactionAttempts = 0;
      while (
        (context.contextBudget.shouldCompactSoft || context.contextBudget.shouldCompactHard) &&
        compactionAttempts < 4
      ) {
        const compacted = await this.compactor.compactThread({
          threadId,
          traceId,
          contextWindow: routeMeta.inferred.contextWindow,
          baseParts: context.baseBudgetParts,
          excludeMessageId: isPersistedUserMessage ? userMsg.id : undefined,
        });
        if (!compacted.compacted) break;
        compactionAttempts += 1;
        context = loadCurrentContext();
      }
      if (context.contextBudget.shouldCompactHard) {
        throw new AiloraError(
          'ERR_LLM_INVALID',
          'Context hard limit remains exceeded after compaction',
          { details: { reason: 'context_overflow' } },
        );
      }
      latestMainMessagesSnapshot = context.modelMessages;

      const systemBlocks = [
        { text: context.promptParts.immutablePrefix, cacheControl: true },
        ...(context.promptParts.semiStaticAnchor.trim()
          ? [{ text: context.promptParts.semiStaticAnchor, cacheControl: true }]
          : []),
      ];
      const systemPrompt = systemBlocks.map((b) => b.text).join('\n\n');
      const allowReplacementChar = requestMentionsReplacementChar(
        context.modelMessages,
        cleanText || displayFallbackText,
      );

      if (abortController.signal.aborted) {
        throw new AiloraError('ERR_CANCELLED', 'Turn aborted before model invocation');
      }

      const turnCacheKey = isEmailTaintedTurn ? `ailora:${threadId}:email` : `ailora:${threadId}`;

      const emitVisibleDelta = (delta: string) => {
        if (!delta || abortController.signal.aborted) return;
        if (chunkSeq === 0) {
          this.wsHub?.emitPresence('working', new Date().toISOString());
        }
        replyText += delta;
        const buf = this.activeStreamBuffers.get(threadId);
        if (buf && buf.streamId === streamId) {
          buf.text = replyText;
        }
        this.wsHub?.broadcastFrame({
          kind: 'chat.delta',
          stream_id: streamId,
          thread_id: threadId,
          chunk_seq: chunkSeq,
          text: delta,
          done: false,
        });
        this.db
          .prepare('UPDATE active_streams SET last_seq = ?, updated_at = ? WHERE stream_id = ?')
          .run(chunkSeq + 1, new Date().toISOString(), streamId);
        chunkSeq += 1;
      };

      const sanitizer = createReplyTextProjector({ allowReplacementChar });
      const NO_REPLY_SENTINEL_VARIANTS = [
        '[no_reply]',
        '[no_reply].',
        '[no_reply]。',
        '[no_reply]!',
        '[no_reply]！',
        'no_reply',
        'no_reply.',
        'no_reply。',
        'no_reply!',
        'no_reply！',
      ] as const;
      let noReplyHoldActive = params.allowNoReply === true;
      let noReplyHoldBuffer = '';
      let suppressedNoReply = false;
      const releaseNoReplyHold = (): void => {
        if (!noReplyHoldActive) return;
        noReplyHoldActive = false;
        const buffered = noReplyHoldBuffer;
        noReplyHoldBuffer = '';
        if (buffered) emitVisibleDelta(buffered);
      };
      const emitVisibleOrHold = (chunk: string): void => {
        if (!chunk) return;
        if (!noReplyHoldActive) {
          emitVisibleDelta(chunk);
          return;
        }
        noReplyHoldBuffer += chunk;
        const trimmedLower = noReplyHoldBuffer.trim().toLowerCase();
        if (!trimmedLower) return;
        if (NO_REPLY_SENTINEL_VARIANTS.some((variant) => variant.startsWith(trimmedLower))) {
          return;
        }
        releaseNoReplyHold();
      };
      let pendingWhitespace = '';
      const emitProjectedChunk = (chunk: string) => {
        if (!chunk) return;
        let combined = pendingWhitespace + chunk;
        pendingWhitespace = '';
        const trailing = /\s+$/.exec(combined);
        if (trailing) {
          pendingWhitespace = trailing[0];
          combined = combined.slice(0, trailing.index);
        }
        if (!combined) return;
        combined = normalizeReplyWhitespace(combined);
        if (!replyText && !noReplyHoldBuffer) {
          combined = combined.replace(/^\s+/, '');
        } else if (needsStepParagraphBreak) {
          combined = combined.replace(/^\s+/, '');
          if (combined) {
            const existingText = replyText || noReplyHoldBuffer;
            const separator = existingText.endsWith('\n\n')
              ? ''
              : existingText.endsWith('\n')
                ? '\n'
                : '\n\n';
            combined = `${separator}${combined}`;
            needsStepParagraphBreak = false;
          }
        }
        if (combined) emitVisibleOrHold(combined);
      };

      const currentTurnStepMessages: ModelMessage[] = [];
      const loopResult = await facade.executeMainTurn({
        threadId,
        traceId,
        systemPrompt,
        systemBlocks,
        initialMessages: context.modelMessages,
        companionTools,
        originChannel: isEmailTaintedTurn ? 'inbound_email' : undefined,
        sandboxAvailable,
        claimerId: params.claimerId,
        abortSignal: abortController.signal,
        maxSteps: 16,
        streaming: true,
        cacheKey: turnCacheKey,
        prefixSha256: context.promptParts.prefixSha256,
        pollInbox: params.pollInbox,
        onTextDelta: (delta) => {
          if (abortController.signal.aborted) return;
          emitProjectedChunk(sanitizer.push(delta));
        },
        onStepComplete: (step) => {
          if (step.stepResponseMessages.length > 0) {
            currentTurnStepMessages.push(...step.stepResponseMessages);
          }
          if (step.messages && step.messages.length > 0) {
            latestMainMessagesSnapshot = step.messages;
          } else if (step.stepResponseMessages.length > 0) {
            latestMainMessagesSnapshot = [
              ...latestMainMessagesSnapshot,
              ...step.stepResponseMessages,
            ];
          }
          if (step.toolNames.length > 0) {
            for (const tn of step.toolNames) executedTools.push(tn);
            if (hasCurrentStepVisibleText()) {
              emittedVisibleTextBeforeTool = true;
            }
            if (replyText.trim().length > 0) {
              needsStepParagraphBreak = true;
            }
            this.wsHub?.emitPresence('working', new Date().toISOString());
          }
          currentStepReplyStartLen = replyText.length;
        },
        onToolExecuted: (info) => {
          executedToolDetails.push(info);
        },
      });

      if (!abortController.signal.aborted) {
        emitProjectedChunk(sanitizer.flush());
        if (noReplyHoldActive) {
          const candidateFinal = noReplyHoldBuffer.trim() ? noReplyHoldBuffer : loopResult.text;
          if (isHeartbeatNoReply(candidateFinal)) {
            suppressedNoReply = true;
            noReplyHoldActive = false;
            noReplyHoldBuffer = '';
          } else {
            releaseNoReplyHold();
          }
        }
        if (!suppressedNoReply && !replyText.trim() && loopResult.text.trim()) {
          const projected = projectReplyText(loopResult.text, { allowReplacementChar });
          if (params.allowNoReply && isHeartbeatNoReply(projected)) {
            suppressedNoReply = true;
          } else if (projected.trim()) {
            emitVisibleDelta(projected);
          }
        }
      }

      const needsToolLessRescue =
        !abortController.signal.aborted &&
        !suppressedNoReply &&
        ((loopResult.status === 'failed' && loopResult.errorCode === 'ERR_FUSE_REPEAT_CALL') ||
          (loopResult.status !== 'failed' &&
            !replyText.trim() &&
            emittedBlocks.length === 0 &&
            pendingTurnCards.length === 0));

      if (needsToolLessRescue) {
        const receipts = receiptLedger.list();
        const followUpSections: string[] = [];
        if (receipts.length > 0) {
          followUpSections.push(
            'Runtime-verified action receipts from this turn (state ONLY these verified facts):',
            ...receipts.map(
              (r) =>
                `- tool=${r.tool_name} status=${r.status} effect=${r.effect_kind}${r.target_ref ? ` target=${r.target_ref}` : ''}`,
            ),
          );
        }
        if (loopResult.errorCode === 'ERR_FUSE_REPEAT_CALL') {
          followUpSections.push(
            'Tool loop stopped to prevent repeated identical calls. Synthesize your direct answer from the tool outputs already gathered above without calling any tools.',
          );
        }
        const followUpNote =
          followUpSections.length > 0
            ? `<turn_followup>\n${followUpSections.join('\n')}\n</turn_followup>`
            : '<turn_followup>Your previous reply was empty. Answer the user naturally and briefly from the tool results above without calling any tools.</turn_followup>';

        const followUpMessages: ModelMessage[] = [...loopResult.messages];
        const lastIdx = followUpMessages.length - 1;
        const trailing = lastIdx >= 0 ? followUpMessages[lastIdx] : undefined;
        if (trailing && trailing.role === 'user') {
          if (Array.isArray(trailing.content)) {
            followUpMessages[lastIdx] = {
              role: 'user',
              content: [...trailing.content, { type: 'text', text: followUpNote }],
            };
          } else {
            const prevText = typeof trailing.content === 'string' ? trailing.content : '';
            followUpMessages[lastIdx] = {
              role: 'user',
              content: prevText ? `${prevText}\n\n${followUpNote}` : followUpNote,
            };
          }
        } else {
          followUpMessages.push({ role: 'user', content: followUpNote });
        }

        try {
          // ADR-0122 Deletion Ledger #5: on non-Anthropic protocols, execute pure tool-less
          // text synthesis with ZERO ghost tools and ZERO toolChoice='none'. Only Anthropic
          // retains stripped non-executable tool definitions for thinking/prefix compatibility.
          const preserveAnthropicToolPrefix = activeApiProtocol === 'anthropic_messages';
          const anthropicThinkingActive = preserveAnthropicToolPrefix
            ? isAnthropicThinkingPossiblyActive(activeApiProtocol, routeMeta)
            : false;
          const rescueSanitizer = createReplyTextProjector({ allowReplacementChar });
          const rescueHandle = await this.gateway.streamText({
            tier: 'balanced',
            scenario: 'dialogue',
            plane: 'interaction',
            usageScope: 'main_turn',
            traceId,
            cacheKey: turnCacheKey,
            prefixSha256: context.promptParts.prefixSha256,
            system: systemPrompt,
            systemBlocks,
            messages: followUpMessages,
            ...(preserveAnthropicToolPrefix
              ? {
                  tools: stripToolExecutorsForRescue(previewTools),
                  ...(!anthropicThinkingActive ? { toolChoice: 'none' as const } : {}),
                }
              : {}),
            maxSteps: 1,
            abortSignal: abortController.signal,
          });
          for await (const delta of rescueHandle.textStream) {
            if (abortController.signal.aborted) break;
            emitProjectedChunk(rescueSanitizer.push(delta));
          }
          if (!abortController.signal.aborted) {
            emitProjectedChunk(rescueSanitizer.flush());
            const rescueFinal = await rescueHandle.finalize();
            if (!replyText.trim() && rescueFinal.text.trim()) {
              const projected = projectReplyText(rescueFinal.text, { allowReplacementChar });
              if (projected.trim()) emitVisibleDelta(projected);
            }
          }
        } catch (followUpErr) {
          if (abortController.signal.aborted) throw followUpErr;
          const followUpCode =
            followUpErr instanceof AiloraError ? followUpErr.code : 'ERR_INTERNAL';
          turnError = turnErrorForCode(followUpCode, followUpErr);
          this.logger?.error(
            {
              event: 'main_turn.followup_failed',
              trace_id: traceId,
              thread_id: threadId,
              stream_id: streamId,
              error_code: followUpCode,
              turn_error_code: turnError.code,
              retryable: turnError.retryable,
              err_message:
                followUpErr instanceof Error
                  ? followUpErr.message.slice(0, 300)
                  : String(followUpErr).slice(0, 300),
            },
            'Direct turn empty-reply follow-up failed',
          );
        }
      }

      if (loopResult.status === 'failed' && !needsToolLessRescue) {
        const loopErr =
          loopResult.error ?? new Error(loopResult.errorMessage ?? 'Main turn failed');
        const loopErrCode = loopResult.errorCode ?? 'ERR_INTERNAL';
        turnError = turnErrorForCode(loopErrCode, loopErr);
        this.logger?.error(
          {
            event: 'main_turn.failed',
            trace_id: traceId,
            thread_id: threadId,
            stream_id: streamId,
            error_code: loopErrCode,
            turn_error_code: turnError.code,
            retryable: turnError.retryable,
            err_message:
              loopErr instanceof Error
                ? loopErr.message.slice(0, 300)
                : String(loopErr).slice(0, 300),
          },
          'Direct conversation turn failed',
        );
      } else if (
        !abortController.signal.aborted &&
        !turnError &&
        !suppressedNoReply &&
        !replyText.trim() &&
        emittedBlocks.length === 0 &&
        pendingTurnCards.length === 0
      ) {
        turnError = { code: 'turn_response_invalid', retryable: true };
      }

      const doneIso = nextCausalIso(userCreatedAt);
      const wasAborted = abortController.signal.aborted || loopResult.status === 'aborted';
      const closeReason: ChatStreamCloseReason = wasAborted
        ? 'stopped'
        : turnError
          ? 'error'
          : 'completed';

      if (suppressedNoReply && !wasAborted && !turnError) {
        const linkedAttentionIds = params.heartbeatAttentionIds ?? [];
        withImmediateTx(this.db, () => {
          appendAuditLog(this.db, {
            actor: 'system:steward',
            plane: 'interaction',
            action: 'steward.heartbeat.main_no_reply',
            targetRef: threadId,
            metadata: {
              trace_id: traceId,
              attention_ids: linkedAttentionIds,
            },
            timestamp: doneIso,
          });
          resolveHeartbeatAttentionRowsInTx(this.db, {
            attentionIds: linkedAttentionIds,
            outcome: 'main_no_reply',
            nowIso: doneIso,
          });
        });
      }

      if (turnError) {
        this.chatErrorOutcome(userMsg, threadId, streamId, turnError);
      } else if (!(suppressedNoReply && chunkSeq === 0)) {
        this.wsHub?.broadcastFrame({
          kind: 'chat.delta',
          stream_id: streamId,
          thread_id: threadId,
          chunk_seq: chunkSeq,
          text: '',
          done: true,
          reason: closeReason,
        });
      }

      const hasNonChatExecution = executedToolDetails.some((entry) =>
        toolRequiresRecordedRun(entry.name),
      );
      let recordedRunId: string | undefined;
      withImmediateTx(this.db, () => {
        this.db
          .prepare(
            'UPDATE active_streams SET status = ?, error_code = ?, updated_at = ? WHERE stream_id = ?',
          )
          .run(
            wasAborted ? 'stopped' : turnError ? 'failed' : 'completed',
            turnError ? `ERR_${turnError.code.toUpperCase()}` : null,
            doneIso,
            streamId,
          );

        if (wasAborted || turnError) {
          resolvePendingHeartbeatTerminalInTx(
            wasAborted ? 'main_turn_aborted' : 'main_turn_failed',
            doneIso,
          );
        }

        if (!wasAborted && hasNonChatExecution) {
          const createdRunId = `run_${randomUUID()}`;
          recordedRunId = createdRunId;
          const runTitle = projectModelText(
            executedToolDetails[0]?.summary || displayFallbackText || '案头随手办理',
            { stripXmlTags: true },
          ).slice(0, 64);

          this.db
            .prepare(
              `INSERT INTO runs (
                 id, thread_id, idempotency_key, trace_id, title, mode, sop_id,
                 status, current_round, max_rounds, created_at, updated_at, completed_at
               ) VALUES (?, ?, ?, ?, ?, 'react', NULL, 'completed', 1, 6, ?, ?, ?)`,
            )
            .run(
              createdRunId,
              threadId,
              `turn_${traceId}`,
              traceId,
              runTitle,
              streamStartIso,
              doneIso,
              doneIso,
            );

          executedToolDetails.forEach((entry, idx) => {
            this.db
              .prepare(
                `INSERT INTO run_steps (
                   id, run_id, step_index, name, capability, status, idempotency_key, started_at, finished_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              )
              .run(
                `step_${randomUUID()}`,
                createdRunId,
                idx,
                projectModelText(entry.summary, { stripXmlTags: true }).slice(0, 120),
                `desk.${entry.name}`,
                entry.ok ? 'succeeded' : 'failed',
                `turn_${traceId}_${idx}`,
                streamStartIso,
                doneIso,
              );
          });

          appendEventLog(this.db, {
            eventType: 'run.updated',
            entityType: 'run',
            entityId: createdRunId,
            payload: {
              run_id: recordedRunId,
              status: 'completed',
              thread_id: threadId,
              title: runTitle,
            },
            createdAt: doneIso,
          });
        }
      });

      let replyMsg: MessageRow | undefined;
      const hasVisibleReply = replyText.trim().length > 0 || emittedBlocks.length > 0;
      const compactToolTrace = Array.from(new Set(executedTools)).slice(0, 12);
      const compactToolMessages =
        compactToolTrace.length > 0
          ? extractCompactTurnToolMessages(
              currentTurnStepMessages.length > 0
                ? currentTurnStepMessages
                : loopResult.messages.slice(context.modelMessages.length),
            )
          : [];
      const resolveDeliveredHeartbeatInTx = (): void => {
        const linkedAttentionIds = params.heartbeatAttentionIds ?? [];
        if (linkedAttentionIds.length === 0) return;
        const resolved = resolveHeartbeatAttentionRowsInTx(this.db, {
          attentionIds: linkedAttentionIds,
          outcome: 'delivered_in_chat',
          nowIso: doneIso,
        });
        if (resolved > 0) {
          appendAuditLog(this.db, {
            actor: 'system:steward',
            plane: 'interaction',
            action: 'steward.heartbeat.delivered_in_chat',
            targetRef: threadId,
            metadata: {
              trace_id: traceId,
              attention_ids: linkedAttentionIds,
              resolved,
            },
            timestamp: doneIso,
          });
        }
      };
      if (!turnError && !wasAborted && hasVisibleReply) {
        replyMsg = this.insertMessage(
          threadId,
          'ailora',
          {
            text: replyText,
            ...(emittedBlocks.length > 0 ? { blocks: emittedBlocks } : {}),
            ...(params.turnSource ? { turn_source: params.turnSource } : {}),
            ...(compactToolTrace.length > 0 ? { tool_trace: compactToolTrace } : {}),
            ...(compactToolMessages.length > 0 ? { tool_messages: compactToolMessages } : {}),
          },
          {
            nowIso: doneIso,
            runId: recordedRunId,
            citedClaimIds: context.recalledClaimIds,
            allowReplacementChar,
            afterInsertInTx: resolveDeliveredHeartbeatInTx,
          },
        );
      } else if (turnError && emittedBlocks.length > 0) {
        replyMsg = this.insertMessage(
          threadId,
          'ailora',
          {
            text: '',
            blocks: emittedBlocks,
            ...(params.turnSource ? { turn_source: params.turnSource } : {}),
            ...(compactToolTrace.length > 0 ? { tool_trace: compactToolTrace } : {}),
            ...(compactToolMessages.length > 0 ? { tool_messages: compactToolMessages } : {}),
          },
          {
            nowIso: doneIso,
            runId: recordedRunId,
            citedClaimIds: context.recalledClaimIds,
            allowReplacementChar,
          },
        );
      }

      if (!wasAborted && pendingTurnCards.length > 0) {
        let lastCardIso = doneIso;
        withImmediateTx(this.db, () => {
          for (const card of pendingTurnCards) {
            const cardIso = nextCausalIso(lastCardIso);
            lastCardIso = cardIso;
            this.db
              .prepare(
                `INSERT INTO interaction_cards (
                   id, thread_id, message_id, run_id, approval_id, card_kind, title,
                   questions_json, status, blocks_presence, expires_at, created_at, updated_at
                 ) VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
              )
              .run(
                card.cardId,
                threadId,
                card.msgId,
                card.cardKind,
                card.displayTitle,
                JSON.stringify(card.normalizedQuestions),
                card.expiresAt,
                cardIso,
                cardIso,
              );
            this.db
              .prepare(
                `INSERT INTO messages (
                   id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at
                 ) VALUES (?, ?, 'card', ?, NULL, NULL, 1, ?)`,
              )
              .run(card.msgId, threadId, JSON.stringify(card.contentPayload), cardIso);
            appendEventLog(this.db, {
              eventType: 'card.updated',
              entityType: 'card',
              entityId: card.cardId,
              payload: {
                card_id: card.cardId,
                message_id: card.msgId,
                thread_id: threadId,
                status: 'pending',
              },
              createdAt: cardIso,
            });
            appendEventLog(this.db, {
              eventType: 'message.created',
              entityType: 'message',
              entityId: card.msgId,
              payload: {
                message_id: card.msgId,
                thread_id: threadId,
                role: 'card',
                content: card.contentPayload,
              },
              createdAt: cardIso,
            });
          }
          if (!turnError) {
            resolveDeliveredHeartbeatInTx();
          }
        });
      }

      if (deskStateChanged && this.runtimeProjector) {
        this.runtimeProjector.syncIdentityDocs(
          { displayName: loadCharacterState(this.db).character.display_name },
          doneIso,
        );
      }

      if (this.activeStreamBuffers.get(threadId)?.streamId === streamId) {
        this.activeStreamBuffers.delete(threadId);
      }
      const hasBlockingApproval =
        Number(
          (
            this.db
              .prepare("SELECT COUNT(*) AS cnt FROM approvals WHERE status = 'pending'")
              .get() as { cnt: number }
          )?.cnt ?? 0,
        ) > 0;
      if (hasBlockingApproval) {
        this.wsHub?.emitPresence('wait', doneIso);
      } else if (!wasAborted && executedTools.length > 0) {
        this.wsHub?.emitPresence('done', doneIso);
        this.donePresenceTimer = setTimeout(() => {
          this.donePresenceTimer = null;
          this.wsHub?.emitPresence('idle', new Date().toISOString());
        }, 3200);
        this.donePresenceTimer.unref?.();
      } else {
        this.wsHub?.emitPresence('idle', doneIso);
      }
      this.wsHub?.flushPendingEvents();

      const createdOneShotSchedule = executedToolDetails.some(
        (t) => t.name === 'manage_schedules' && t.ok && t.meta?.['one_shot'] === true,
      );
      if (!wasAborted && isPersistedUserMessage && !createdOneShotSchedule && !isEmailTaintedTurn) {
        this.steward.enqueueTurnForExtraction({
          traceId,
          threadId,
          messageId: userMsg.id,
          userText: displayFallbackText,
          recentContextText: context.historyTextLines.slice(-4).join('\n'),
          nowIso: doneIso,
          onExtracted: (res) => {
            if (res.extractedClaims.length > 0) {
              this.runtimeProjector?.syncIdentityDocs(
                { displayName: loadCharacterState(this.db).character.display_name },
                doneIso,
              );
            }
            this.wsHub?.flushPendingEvents();
          },
        });
      }

      untrackPendingUserMsg();
      if (!wasAborted && !createdOneShotSchedule) {
        const queuedUserMsgIds = [...(this.pendingTurnUserMsgIds.get(threadId) ?? [])];
        const lastTurnMessageId =
          pendingTurnCards.length > 0
            ? pendingTurnCards[pendingTurnCards.length - 1]!.msgId
            : (replyMsg?.id ?? (isPersistedUserMessage ? userMsg.id : undefined));
        void this.compactor
          .maybeCompactThreadAsync({
            threadId,
            traceId,
            contextWindow: routeMeta.inferred.contextWindow,
            ...(lastTurnMessageId ? { completedUpToMessageId: lastTurnMessageId } : {}),
            ...(queuedUserMsgIds.length > 0 ? { excludeMessageIds: queuedUserMsgIds } : {}),
            baseParts: {
              ...context.baseBudgetParts,
              currentUserTokens: 0,
              attachmentTokens: 0,
            },
          })
          .catch(() => undefined);
      }

      return {
        deduplicated: false,
        kind: turnError ? 'turn_error' : 'direct_reply',
        userMessage: userMsg,
        ...(replyMsg ? { replyMessage: replyMsg } : {}),
        streamId,
        ...(turnError ? { error: turnError } : {}),
        ...(wasAborted ? { stopped: true as const } : {}),
      };
    } catch (error) {
      const failIso = new Date().toISOString();
      const wasAborted = abortController.signal.aborted;
      const errorCode = error instanceof AiloraError ? error.code : 'ERR_INTERNAL';
      withImmediateTx(this.db, () => {
        this.db
          .prepare(
            'UPDATE active_streams SET status = ?, error_code = ?, updated_at = ? WHERE stream_id = ?',
          )
          .run(wasAborted ? 'stopped' : 'failed', wasAborted ? null : errorCode, failIso, streamId);
        resolvePendingHeartbeatTerminalInTx(
          wasAborted ? 'main_turn_aborted' : 'main_turn_failed',
          failIso,
        );
      });
      if (wasAborted) {
        this.wsHub?.broadcastFrame({
          kind: 'chat.delta',
          stream_id: streamId,
          thread_id: threadId,
          chunk_seq: chunkSeq,
          text: '',
          done: true,
          reason: 'stopped',
        });
        this.wsHub?.emitPresence('idle', failIso);
        this.wsHub?.flushPendingEvents();
        return {
          deduplicated: false,
          kind: 'direct_reply',
          userMessage: userMsg,
          streamId,
          stopped: true,
        };
      }
      this.wsHub?.emitPresence('idle', failIso);
      const errState = turnErrorForCode(errorCode, error);
      this.logger?.error(
        {
          event: 'main_turn.failed',
          trace_id: traceId,
          thread_id: threadId,
          stream_id: streamId,
          error_code: errorCode,
          turn_error_code: errState.code,
          retryable: errState.retryable,
          err_message:
            error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300),
        },
        'Direct conversation turn failed',
      );
      return this.chatErrorOutcome(userMsg, threadId, streamId, errState);
    } finally {
      params.externalSignal?.removeEventListener('abort', onExternalAbort);
      untrackPendingUserMsg();
      if (this.activeThreadAbort.get(threadId)?.streamId === streamId) {
        this.activeThreadAbort.delete(threadId);
      }
      if (this.activeStreamBuffers.get(threadId)?.streamId === streamId) {
        this.activeStreamBuffers.delete(threadId);
      }
      releaseTurnLock();
      if (this.threadTurnLocks.get(threadId) === chainedTail) {
        this.threadTurnLocks.delete(threadId);
      }
    }
  }

  private async refineBranchTitleAsync(
    threadId: string,
    seedText: string,
    traceId: string,
  ): Promise<void> {
    try {
      const res = await this.gateway.generateText({
        tier: 'fast_cheap',
        scenario: 'quick',
        plane: 'interaction',
        usageScope: 'sidecar',
        traceId,
        maxOutputTokens: 32,
        system:
          'Summarize the user opening message into a concise 4 to 12 character thread title in the same language. Output ONLY the plain title with zero quotes or punctuation.',
        prompt: seedText.slice(0, 400),
      });
      const refined = res.text
        .replace(/^["'「『【]+|["'」』】.。!！?？\n]+$/g, '')
        .trim()
        .slice(0, 24);
      if (refined.length >= 2) {
        const nowIso = new Date().toISOString();
        withImmediateTx(this.db, () => {
          this.db
            .prepare('UPDATE threads SET title = ?, updated_at = ? WHERE id = ?')
            .run(refined, nowIso, threadId);
          appendEventLog(this.db, {
            eventType: 'settings.updated',
            entityType: 'thread',
            entityId: threadId,
            payload: { thread_id: threadId, title: refined },
            createdAt: nowIso,
          });
        });
        this.wsHub?.flushPendingEvents();
      }
    } catch {
      // Deterministic quick title remains in place safely
    }
  }

  private insertMessage(
    threadId: string,
    role: 'user' | 'ailora' | 'card',
    content: Record<string, unknown>,
    options: {
      readonly clientMutationId?: string | undefined;
      readonly runId?: string | undefined;
      readonly nowIso?: string | undefined;
      readonly citedClaimIds?: readonly string[] | undefined;
      readonly allowReplacementChar?: boolean | undefined;
      readonly afterInsertInTx?: (() => void) | undefined;
    } = {},
  ): MessageRow {
    const id = `msg_${randomUUID()}`;
    const nowIso = options.nowIso ?? new Date().toISOString();
    const rawText = content['text'];
    const projectedContent =
      role === 'ailora' && typeof rawText === 'string'
        ? (() => {
            const cleaned = projectReplyText(rawText, {
              allowReplacementChar: options.allowReplacementChar === true,
            });
            return cleaned === rawText ? content : { ...content, text: cleaned };
          })()
        : content;

    return withImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO messages (
             id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at,
             cited_claim_ids_json
           ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        )
        .run(
          id,
          threadId,
          role,
          JSON.stringify(projectedContent),
          options.clientMutationId ?? null,
          options.runId ?? null,
          nowIso,
          JSON.stringify(options.citedClaimIds ?? []),
        );

      this.db.prepare('UPDATE threads SET updated_at = ? WHERE id = ?').run(nowIso, threadId);

      appendEventLog(this.db, {
        eventType: 'message.created',
        entityType: 'message',
        entityId: id,
        payload: {
          message_id: id,
          thread_id: threadId,
          role,
          content: projectedContent,
          ...(options.runId ? { run_id: options.runId } : {}),
        },
        createdAt: nowIso,
      });

      options.afterInsertInTx?.();

      const created = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as
        MessageRow | undefined;
      if (!created) throw new AiloraError('ERR_TX_INVARIANT', 'Missing message after insert');
      return created;
    });
  }
}
