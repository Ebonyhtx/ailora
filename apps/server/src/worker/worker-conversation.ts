import type { DatabaseSync } from 'node:sqlite';
import type { ModelMessage } from 'ai';
import { AiloraError, type SubagentRole } from '@ailora/protocol';
import { maskOldVisualObservations, type MaskableModelMessage } from '../config/context-masking.js';
import { withImmediateTx } from '../db/index.js';
import { completeMissingToolResults } from '../llm/index.js';
import type { WorkerTaskSpec } from './adapter.js';
import {
  buildResumeContextSection,
  DEFAULT_WORKER_CONTEXT_WINDOW,
  estimateMessagesTokens,
  estimateModelMessageTokens,
  resolveWorkerCompactionThresholds,
} from './context-compaction.js';
import {
  buildUnpersistedStepTranscript,
  getMaxStepIndex,
  type AcceptanceFeedback,
} from './run-state.js';
import {
  buildAcceptanceFeedbackLines,
  formatExistingAppHtmlBlock,
  prependTextToUserMessage,
} from './worker-prompts.js';

const DEFAULT_WORKER_THRESHOLDS = resolveWorkerCompactionThresholds(DEFAULT_WORKER_CONTEXT_WINDOW);
const MAX_PERSISTED_CONVERSATION_CHARS = 900_000;
const WORKER_COMPACTION_ACK =
  '[Earlier tool steps compacted into the following durable progress summary.]';
const WORKER_CONVERSATION_CONTEXT_KEY = 'worker_conversation_v1';

export function sleepForTransientRecovery(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : new AiloraError('ERR_CANCELLED', 'Aborted before transient recovery backoff'),
    );
  }
  if (delayMs <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new AiloraError('ERR_CANCELLED', 'Aborted during transient recovery backoff'),
      );
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface CompactPersistentMessagesOptions {
  readonly contextWindow?: number | undefined;
  readonly triggerTokens?: number | undefined;
  readonly targetTokens?: number | undefined;
  readonly systemTokens?: number | undefined;
}

/**
 * Keeps the carried tool conversation bounded on long-horizon runs using the bound model's
 * `contextWindow` (70% trigger -> 45% target by default via `estimateTextTokens`). Only
 * complete assistant/tool groups after the initial task brief are folded, and a structural
 * assistant ack precedes the compaction note so illegal adjacent `[user, user]` sequences
 * are never produced.
 */
export function compactPersistentMessages(
  messages: ModelMessage[],
  summaryText: string,
  maxTokensOrOptions:
    number | CompactPersistentMessagesOptions = DEFAULT_WORKER_THRESHOLDS.triggerTokens,
  targetTokensArg?: number | undefined,
): void {
  const opts: CompactPersistentMessagesOptions =
    typeof maxTokensOrOptions === 'number'
      ? {
          triggerTokens: maxTokensOrOptions,
          targetTokens:
            targetTokensArg ?? Math.max(1, Math.floor((maxTokensOrOptions * 0.45) / 0.7)),
        }
      : maxTokensOrOptions;
  const resolved = resolveWorkerCompactionThresholds(opts.contextWindow);
  const triggerTokens = opts.triggerTokens ?? resolved.triggerTokens;
  const targetTokens = opts.targetTokens ?? resolved.targetTokens;
  const systemTokens = opts.systemTokens ?? 0;

  const total = systemTokens + estimateMessagesTokens(messages);
  if (total <= triggerTokens || messages.length <= 2) return;
  // ADR-0123: strip raw pixels from old temporary visual observations before folding turns.
  const visualClean = maskOldVisualObservations(
    messages as unknown as readonly MaskableModelMessage[],
    { keepTrailingCount: 0 },
  ) as unknown as ModelMessage[];
  messages.splice(0, messages.length, ...visualClean);
  // Group each assistant message with all immediately following tool-result messages so a
  // fold boundary can never leave an orphan `tool` message after the compaction note.
  const units: Array<{ readonly start: number; readonly end: number; readonly tokens: number }> =
    [];
  let cursor = 1;
  while (cursor < messages.length) {
    const start = cursor;
    const role = messages[cursor]!.role;
    cursor += 1;
    if (role === 'assistant') {
      while (cursor < messages.length && messages[cursor]!.role === 'tool') cursor += 1;
    }
    let tokens = 0;
    for (let j = start; j < cursor; j += 1) {
      tokens += estimateModelMessageTokens(messages[j]!);
    }
    units.push({ start, end: cursor, tokens });
  }
  let cutEnd = 1;
  let removedTokens = 0;
  for (let u = 0; u < units.length; u += 1) {
    const unit = units[u]!;
    const isLast = u === units.length - 1;
    if (isLast) break;
    if (total - removedTokens <= targetTokens) break;
    removedTokens += unit.tokens;
    cutEnd = unit.end;
  }
  if (total - removedTokens > triggerTokens && units.length > 0) {
    // Even the final group is oversized; fold it too rather than growing without bound.
    const last = units[units.length - 1]!;
    removedTokens += last.tokens;
    cutEnd = last.end;
  }
  if (cutEnd <= 1) return;
  const clippedSummary = summaryText.trim().slice(0, 8_000);
  const note = [
    '<conversation_compaction note="Earlier tool calls and results were folded to keep context bounded. Durable progress remains in the task ledger; continue from the remaining messages.">',
    clippedSummary ||
      '- Continue from the current workspace, plan and remaining messages; re-read a file only if you need its exact text now.',
    '</conversation_compaction>',
  ].join('\n');
  const assistantAck: ModelMessage = { role: 'assistant', content: WORKER_COMPACTION_ACK };
  const nextAfterCut = messages[cutEnd];
  if (nextAfterCut && nextAfterCut.role === 'user') {
    const mergedUser = prependTextToUserMessage(nextAfterCut, note);
    messages.splice(1, cutEnd, assistantAck, mergedUser);
  } else {
    messages.splice(1, cutEnd - 1, assistantAck, { role: 'user', content: note });
  }
}

export function isResumableModelMessage(value: unknown): value is ModelMessage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const role = record['role'];
  if (role !== 'system' && role !== 'user' && role !== 'assistant' && role !== 'tool') {
    return false;
  }
  const content = record['content'];
  if (typeof content === 'string') return true;
  return Array.isArray(content) && content.every((part) => part !== undefined);
}

export interface PersistedWorkerConversation {
  readonly messages: ModelMessage[];
  readonly persistedStepIndex: number | null;
}

export function loadPersistedWorkerConversation(
  db: DatabaseSync,
  spec: WorkerTaskSpec,
  role: SubagentRole,
): PersistedWorkerConversation | null {
  if (role === 'verifier') return null;
  try {
    const row = db
      .prepare('SELECT value_json FROM run_context WHERE run_id = ? AND key = ?')
      .get(spec.runId, WORKER_CONVERSATION_CONTEXT_KEY) as { value_json: string } | undefined;
    if (!row || row.value_json.length > MAX_PERSISTED_CONVERSATION_CHARS) return null;
    const parsed = JSON.parse(row.value_json) as Record<string, unknown>;
    if (
      parsed['version'] !== 1 ||
      parsed['title'] !== spec.title ||
      parsed['intent'] !== spec.intent ||
      parsed['role'] !== role ||
      parsed['workspace_subdir'] !== spec.workspaceSubdir
    ) {
      return null;
    }
    const rawMessages = parsed['messages'];
    if (!Array.isArray(rawMessages) || rawMessages.length === 0) return null;
    if (!rawMessages.every(isResumableModelMessage)) return null;
    if (rawMessages[0]?.role !== 'user') return null;
    const rawStepIndex = parsed['persisted_step_index'];
    const persistedStepIndex =
      typeof rawStepIndex === 'number' && Number.isFinite(rawStepIndex)
        ? Math.trunc(rawStepIndex)
        : null;
    // Patch any interrupted assistant tool-call gaps left by a crash/restart so the resumed
    // run never fails with AI_MissingToolResultsError.
    return {
      messages: completeMissingToolResults(rawMessages as ModelMessage[]),
      persistedStepIndex,
    };
  } catch {
    return null;
  }
}

export function clipOversizedMessageForStorage(
  message: ModelMessage,
  maxChars: number,
): ModelMessage {
  if (typeof message.content === 'string') {
    if (message.content.length <= maxChars) return message;
    return {
      ...message,
      content: `${message.content.slice(0, Math.max(256, maxChars - 48))}\n…[persisted message clipped for storage cap]`,
    } as ModelMessage;
  }
  if (!Array.isArray(message.content)) return message;
  const serialized = JSON.stringify(message.content);
  if (serialized.length <= maxChars) return message;
  const clippedParts = (message.content as readonly unknown[]).map((part) => {
    if (!part || typeof part !== 'object') return part;
    const record = part as Record<string, unknown>;
    if (typeof record['text'] === 'string' && record['text'].length > 8_000) {
      return { ...record, text: `${record['text'].slice(0, 8_000)}…[clipped]` };
    }
    return part;
  });
  return { ...message, content: clippedParts } as ModelMessage;
}

export function savePersistedWorkerConversation(
  db: DatabaseSync,
  spec: WorkerTaskSpec,
  role: SubagentRole,
  messages: readonly ModelMessage[],
): void {
  if (role === 'verifier' || messages.length === 0) return;
  try {
    const persistedStepIndex = getMaxStepIndex(db, spec.runId);
    let toPersist: ModelMessage[] = [...messages];
    const serialize = (msgs: readonly ModelMessage[]): string =>
      JSON.stringify({
        version: 1,
        title: spec.title,
        intent: spec.intent,
        role,
        workspace_subdir: spec.workspaceSubdir,
        persisted_step_index: persistedStepIndex,
        messages: msgs,
      });
    let payload = serialize(toPersist);
    if (payload.length > MAX_PERSISTED_CONVERSATION_CHARS) {
      const resumeSummary = buildResumeContextSection(db, spec.runId);
      // Iteratively compact older turns down to progressively tighter token targets instead of
      // deleting the persisted conversation state outright.
      for (const [triggerTok, targetTok] of [
        [140_000, 80_000],
        [80_000, 40_000],
        [32_000, 12_000],
        [8_000, 2_000],
        [1, 1],
      ] as const) {
        if (payload.length <= MAX_PERSISTED_CONVERSATION_CHARS) break;
        compactPersistentMessages(toPersist, resumeSummary, triggerTok, targetTok);
        payload = serialize(toPersist);
      }
    }
    if (payload.length > MAX_PERSISTED_CONVERSATION_CHARS) {
      // Even a single oversized message (for example an enormous initial brief or tool result)
      // must be clipped cleanly rather than wiping the durable conversation row.
      const perMessageCap = Math.max(
        4_000,
        Math.floor((MAX_PERSISTED_CONVERSATION_CHARS - 8_000) / Math.max(1, toPersist.length)),
      );
      toPersist = toPersist.map((msg) => clipOversizedMessageForStorage(msg, perMessageCap));
      payload = serialize(toPersist);
      if (payload.length > MAX_PERSISTED_CONVERSATION_CHARS) {
        const firstClipped = clipOversizedMessageForStorage(
          toPersist[0]!,
          MAX_PERSISTED_CONVERSATION_CHARS - 16_000,
        );
        const resumeSummary = buildResumeContextSection(db, spec.runId).slice(0, 6_000);
        toPersist = [
          firstClipped,
          { role: 'assistant', content: WORKER_COMPACTION_ACK },
          {
            role: 'user',
            content:
              '<conversation_compaction note="Older turns were compacted for storage limits.">\n' +
              (resumeSummary || '- Continue from the current workspace and durable task ledger.') +
              '\n</conversation_compaction>',
          },
        ];
        payload = serialize(toPersist);
      }
    }
    if (payload.length > MAX_PERSISTED_CONVERSATION_CHARS) return;
    withImmediateTx(db, () => {
      db.prepare(
        `INSERT INTO run_context (run_id, key, value_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(run_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      ).run(spec.runId, WORKER_CONVERSATION_CONTEXT_KEY, payload, new Date().toISOString());
    });
  } catch {
    // Conversation persistence is a prompt-cache/continuation hint; never fail a run for it.
  }
}

export interface InitializedWorkerMessages {
  readonly messages: ModelMessage[];
  readonly persistedConversation: readonly ModelMessage[] | null;
  readonly sentMessageCount: number;
  readonly carryToolMessages: boolean;
}

export function initializeWorkerMessages(params: {
  readonly db: DatabaseSync;
  readonly spec: WorkerTaskSpec;
  readonly role: SubagentRole;
  readonly lastProjectedStepIndex: number;
  readonly introLines: readonly string[];
  readonly preloadedExistingHtml: string;
  readonly existingHtmlRel: string | undefined;
  readonly feedback: AcceptanceFeedback | null;
  readonly approvalNoteLines: readonly string[];
  readonly checkpointDecisionBlock: readonly string[];
}): InitializedWorkerMessages {
  const {
    db,
    spec,
    role,
    lastProjectedStepIndex,
    introLines,
    preloadedExistingHtml,
    existingHtmlRel,
    feedback,
    approvalNoteLines,
    checkpointDecisionBlock,
  } = params;

  // ADR-0089/ADR-0116: always preserve prior worker_conversation_v1 on resume (restart,
  // pause/resume, approval resume, repair, or infra retry) and reconcile any unpersisted
  // mid-round run_steps against persistedStepIndex so no completed step is lost.
  const persistedRecord =
    role === 'worker' ? loadPersistedWorkerConversation(db, spec, role) : null;
  const persistedConversation = persistedRecord?.messages ?? null;
  const unpersistedStepTranscript = persistedRecord
    ? buildUnpersistedStepTranscript(
        db,
        spec.runId,
        persistedRecord.persistedStepIndex,
        lastProjectedStepIndex,
      )
    : null;
  const resumeSuffixSections: string[] = [];
  if (preloadedExistingHtml) {
    const alreadyHasExistingHtml = persistedConversation?.some((msg) =>
      typeof msg.content === 'string'
        ? msg.content.includes('<existing_app_html')
        : Array.isArray(msg.content) &&
          msg.content.some(
            (part) =>
              part &&
              typeof part === 'object' &&
              'text' in part &&
              typeof part.text === 'string' &&
              part.text.includes('<existing_app_html'),
          ),
    );
    if (!alreadyHasExistingHtml) {
      resumeSuffixSections.push(formatExistingAppHtmlBlock(preloadedExistingHtml, existingHtmlRel));
    }
  }
  if (unpersistedStepTranscript?.text) {
    resumeSuffixSections.push(unpersistedStepTranscript.text);
  }
  if (feedback) resumeSuffixSections.push(buildAcceptanceFeedbackLines(feedback, true).join('\n'));
  if (approvalNoteLines.length > 0) resumeSuffixSections.push(approvalNoteLines.join('\n'));
  if (checkpointDecisionBlock.length > 0) {
    resumeSuffixSections.push(checkpointDecisionBlock.join('\n'));
  }
  const resumeSuffixText = resumeSuffixSections.join('\n\n');
  const sentMessageCount = persistedConversation ? persistedConversation.length : 0;
  const messages: ModelMessage[] = persistedConversation
    ? (() => {
        const restored = [...persistedConversation];
        const lastMsg = restored[restored.length - 1];
        if (resumeSuffixText) {
          // Never mutate persisted messages[last] in place and never produce adjacent [user, user].
          if (lastMsg && lastMsg.role === 'user') {
            restored.push(
              { role: 'assistant', content: 'Understood.' },
              { role: 'user', content: resumeSuffixText },
            );
          } else {
            restored.push({ role: 'user', content: resumeSuffixText });
          }
        } else if (lastMsg && lastMsg.role === 'assistant') {
          restored.push({
            role: 'user',
            content:
              '<resume_note>\nThe run has resumed after a pause or interruption. Continue from your prior tool history and current workspace without redoing already-completed work.\n</resume_note>',
          });
        }
        return restored;
      })()
    : [{ role: 'user', content: introLines.join('\n') }];

  return {
    messages,
    persistedConversation,
    sentMessageCount,
    carryToolMessages: persistedConversation !== null,
  };
}

export function appendRoundPrefacesToMessages(
  messages: ModelMessage[],
  prefaces: readonly string[],
  sentMessageCount: number,
): void {
  if (prefaces.length > 0) {
    const prefaceText = prefaces.join('\n\n');
    const tailMsg = messages[messages.length - 1];
    if (tailMsg && tailMsg.role === 'user') {
      if (messages.length - 1 < sentMessageCount) {
        // Never mutate an already-sent/persisted tail message in place and never emit [user, user].
        messages.push(
          { role: 'assistant', content: 'Understood.' },
          { role: 'user', content: prefaceText },
        );
      } else if (Array.isArray(tailMsg.content)) {
        messages[messages.length - 1] = {
          role: 'user',
          content: [...tailMsg.content, { type: 'text', text: prefaceText }],
        };
      } else {
        const prevText = typeof tailMsg.content === 'string' ? tailMsg.content : '';
        messages[messages.length - 1] = {
          role: 'user',
          content: prevText ? `${prevText}\n\n${prefaceText}` : prefaceText,
        };
      }
    } else {
      messages.push({ role: 'user', content: prefaceText });
    }
  } else if (messages[messages.length - 1]?.role === 'assistant') {
    // Only prompt when the previous round ended on assistant prose with no trailing tool
    // result; continuing directly after a `tool` result preserves KV cache and active-turn
    // reasoning continuity across rounds.
    messages.push({
      role: 'user',
      content:
        'Continue remaining steps or report your final findings to `main` via `send_message(to="main", kind="done", content=...)`.',
    });
  }
}

export function mergePartialResponseMessagesOnError(params: {
  readonly rawGenErr: unknown;
  readonly db: DatabaseSync;
  readonly spec: WorkerTaskSpec;
  readonly role: SubagentRole;
  readonly messages: ModelMessage[];
  readonly workerSystemTokens: number;
  readonly triggerTokens: number;
  readonly targetTokens: number;
}): boolean {
  const { rawGenErr, db, spec, role, messages, workerSystemTokens, triggerTokens, targetTokens } =
    params;
  if (
    !(rawGenErr instanceof AiloraError) ||
    !Array.isArray(rawGenErr.details?.['partial_response_messages']) ||
    rawGenErr.details['partial_response_messages'].length === 0
  ) {
    return false;
  }
  const normalizedPartial = completeMissingToolResults(
    rawGenErr.details['partial_response_messages'] as readonly ModelMessage[],
  );
  if (normalizedPartial.length === 0) return false;
  for (const message of normalizedPartial) {
    messages.push(message);
  }
  if (workerSystemTokens + estimateMessagesTokens(messages) > triggerTokens) {
    compactPersistentMessages(messages, buildResumeContextSection(db, spec.runId), {
      triggerTokens,
      targetTokens,
      systemTokens: workerSystemTokens,
    });
  }
  savePersistedWorkerConversation(db, spec, role, messages);
  return true;
}

const MAX_TRANSIENT_ROUND_RECOVERIES = 2;
const DEFAULT_TRANSIENT_RECOVERY_BACKOFF_MS = [2_000, 5_000] as const;

export function resolveTransientRoundRecoveryDelayMs(params: {
  readonly rawGenErr: unknown;
  readonly db: DatabaseSync;
  readonly runId: string;
  readonly roundStartStepIndex: number;
  readonly mergedPartialMessages: boolean;
  readonly abortSignal: AbortSignal | undefined;
  readonly hasPendingHumanInterruption: boolean;
  readonly finishAccepted: boolean;
  readonly transientRoundRecoveries: number;
  readonly transientRecoveryBackoffMs?: readonly number[] | undefined;
}): number | null {
  const {
    rawGenErr,
    db,
    runId,
    roundStartStepIndex,
    mergedPartialMessages,
    abortSignal,
    hasPendingHumanInterruption,
    finishAccepted,
    transientRoundRecoveries,
    transientRecoveryBackoffMs,
  } = params;
  const timeoutPhase =
    rawGenErr instanceof AiloraError ? rawGenErr.details?.['timeout_phase'] : undefined;
  const isTransientCode =
    rawGenErr instanceof AiloraError &&
    (rawGenErr.code === 'ERR_LLM_TIMEOUT' || rawGenErr.code === 'ERR_LLM_RATE_LIMIT');
  const isNonRecoverablePhase =
    timeoutPhase === 'stream_max_duration' ||
    timeoutPhase === 'stream_max_bytes' ||
    timeoutPhase === 'degenerate_stream' ||
    timeoutPhase === 'caller_abort';
  const hasUncapturedRoundSteps =
    !mergedPartialMessages && getMaxStepIndex(db, runId) > roundStartStepIndex;
  const canAutoResume =
    !abortSignal?.aborted &&
    rawGenErr instanceof AiloraError &&
    rawGenErr.retryable &&
    isTransientCode &&
    !isNonRecoverablePhase &&
    !hasPendingHumanInterruption &&
    !hasUncapturedRoundSteps &&
    !finishAccepted &&
    transientRoundRecoveries < MAX_TRANSIENT_ROUND_RECOVERIES;
  if (!canAutoResume) return null;
  const backoffSchedule = transientRecoveryBackoffMs ?? DEFAULT_TRANSIENT_RECOVERY_BACKOFF_MS;
  return backoffSchedule[transientRoundRecoveries] ?? 5_000;
}

// =============================================================================
// ADR-0123 Seamless Subagent Resume (`worker_conversation_v1`)
// =============================================================================

export interface PersistedSubagentConversationV1 {
  readonly template: string;
  readonly workspaceCwd: string;
  readonly messages: ModelMessage[];
  readonly stepIndex: number;
  readonly updatedAt: string;
}

/**
 * Persists a subagent's `AgentLoop` trajectory under `run_context.worker_conversation_v1`
 * after masking old temporary visual pixels so paused/awaiting_user/interrupted/failed/completed
 * subagents resume seamlessly with full prior context and workspace cwd.
 */
export function saveSubagentConversationV1(
  db: DatabaseSync,
  input: {
    readonly runId: string;
    readonly template: string;
    readonly workspaceCwd: string;
    readonly messages: readonly ModelMessage[];
    readonly stepIndex: number;
    readonly nowIso?: string | undefined;
  },
): void {
  if (input.messages.length === 0) return;
  const nowIso = input.nowIso ?? new Date().toISOString();
  let toPersist = maskOldVisualObservations(
    input.messages as unknown as readonly MaskableModelMessage[],
    { keepTrailingCount: 0 },
  ) as unknown as ModelMessage[];

  const serialize = (msgs: readonly ModelMessage[]): string =>
    JSON.stringify({
      version: 1,
      mode: 'subagent_v1',
      template: input.template,
      workspace_cwd: input.workspaceCwd,
      persisted_step_index: input.stepIndex,
      updated_at: nowIso,
      messages: msgs,
    });

  let payload = serialize(toPersist);
  if (payload.length > MAX_PERSISTED_CONVERSATION_CHARS) {
    for (const [triggerTok, targetTok] of [
      [120_000, 60_000],
      [60_000, 24_000],
      [20_000, 8_000],
      [1, 1],
    ] as const) {
      if (payload.length <= MAX_PERSISTED_CONVERSATION_CHARS) break;
      compactPersistentMessages(toPersist, '', triggerTok, targetTok);
      payload = serialize(toPersist);
    }
  }
  if (payload.length > MAX_PERSISTED_CONVERSATION_CHARS) {
    const perMessageCap = Math.max(
      4_000,
      Math.floor((MAX_PERSISTED_CONVERSATION_CHARS - 8_000) / Math.max(1, toPersist.length)),
    );
    toPersist = toPersist.map((m) => clipOversizedMessageForStorage(m, perMessageCap));
    payload = serialize(toPersist);
  }
  if (payload.length > MAX_PERSISTED_CONVERSATION_CHARS) return;

  withImmediateTx(db, () => {
    db.prepare(
      `INSERT INTO run_context (run_id, key, value_json, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(run_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    ).run(input.runId, WORKER_CONVERSATION_CONTEXT_KEY, payload, nowIso);
  });
}

/**
 * Loads a persisted subagent `worker_conversation_v1` trajectory for seamless resume, repairing
 * any interrupted assistant tool-call gaps via `completeMissingToolResults`.
 */
export function loadSubagentConversationV1(
  db: DatabaseSync,
  runId: string,
): PersistedSubagentConversationV1 | null {
  try {
    const row = db
      .prepare('SELECT value_json, updated_at FROM run_context WHERE run_id = ? AND key = ?')
      .get(runId, WORKER_CONVERSATION_CONTEXT_KEY) as
      { value_json: string; updated_at: string } | undefined;
    if (!row || row.value_json.length > MAX_PERSISTED_CONVERSATION_CHARS) return null;
    const parsed = JSON.parse(row.value_json) as Record<string, unknown>;
    if (parsed['version'] !== 1) return null;
    const rawMessages = parsed['messages'];
    if (!Array.isArray(rawMessages) || rawMessages.length === 0) return null;
    if (!rawMessages.every(isResumableModelMessage)) return null;
    const template = typeof parsed['template'] === 'string' ? parsed['template'] : 'worker';
    const workspaceCwd =
      typeof parsed['workspace_cwd'] === 'string'
        ? parsed['workspace_cwd']
        : typeof parsed['workspace_subdir'] === 'string'
          ? parsed['workspace_subdir']
          : '';
    const stepIndex =
      typeof parsed['persisted_step_index'] === 'number' &&
      Number.isFinite(parsed['persisted_step_index'])
        ? Math.trunc(parsed['persisted_step_index'])
        : 0;
    return {
      template,
      workspaceCwd,
      messages: completeMissingToolResults(rawMessages as ModelMessage[]),
      stepIndex,
      updatedAt: typeof parsed['updated_at'] === 'string' ? parsed['updated_at'] : row.updated_at,
    };
  } catch {
    return null;
  }
}
