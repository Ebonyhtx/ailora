import type { DatabaseSync } from 'node:sqlite';
import { safeJsonParse } from '@ailora/protocol';
import { appendAuditLog, withImmediateTx } from '../db/index.js';
import type { ModelGateway } from '../llm/index.js';
import {
  DEFAULT_KEEP_RECENT,
  DEFAULT_MODEL_CONTEXT_WINDOW,
  buildContextBudgetBreakdown,
  estimateTextTokens,
  type ContextLevel,
  type ThreadContextBudgetBreakdown,
} from './context-budget.js';
import {
  buildThreadBudgetParts,
  estimateHistoryTokensForRows,
  evaluateThreadLedger,
  summarizeCardRowForHistory,
  summarizeStructuredBlocksForHistory,
  type PartialThreadBudgetBaseParts,
} from './context-ledger.js';
import {
  buildEpisodeFromBlock,
  getLatestEpisode,
  insertEpisode,
  loadRawMessagesAfterBoundary,
  newEpisodeId,
  resolveEpisodeCutoff,
  syncPinnedFactsForThread,
  type EpisodeBlockMessage,
} from './episodes.js';

export { DEFAULT_KEEP_RECENT, estimateTextTokens } from './context-budget.js';

export interface CompactionMessageRow {
  readonly rowid: number;
  readonly id: string;
  readonly role: 'user' | 'ailora' | 'card';
  readonly content_json: string;
  readonly created_at: string;
}

export interface AssessThreadBudgetOptions {
  readonly contextWindow?: number | undefined;
  readonly baseTokens?: number | undefined;
  readonly baseParts?: PartialThreadBudgetBaseParts | undefined;
  /**
   * Already-persisted current user row that is counted in `baseParts.currentUserTokens` /
   * current attachment tokens; excluded from ledger history and compaction candidates so
   * router pressure assessment matches the real prompt ledger exactly once.
   */
  readonly excludeMessageId?: string | undefined;
  readonly nowIso?: string | undefined;
}

export interface ThreadBudgetAssessment {
  readonly uncompactedCount: number;
  readonly estimatedTokens: number;
  readonly threadTokens: number;
  readonly baseTokens: number;
  readonly softLimitTokens: number;
  readonly hardLimitTokens: number;
  readonly asyncSoftWaterTokens: number;
  readonly highWaterTokens: number;
  readonly lowWaterTokens: number;
  readonly contextWindowTokens: number;
  readonly pressureRatio: number;
  readonly level: ContextLevel;
  readonly shouldCompactAsyncSoft: boolean;
  readonly shouldCompactSoft: boolean;
  readonly shouldCompactHard: boolean;
  readonly breakdown: ThreadContextBudgetBreakdown;
}

export interface CompactionResult {
  readonly compacted: boolean;
  readonly episodeId?: string | undefined;
  readonly summaryId?: string | undefined;
  readonly seq?: number | undefined;
  readonly compactedMessageCount: number;
  readonly fromMessageId?: string | undefined;
  readonly upToMessageId?: string | undefined;
  readonly summaryTokenCount: number;
  readonly source?: 'model' | 'extractive' | 'legacy_import' | undefined;
  readonly assessmentAfter?: ThreadBudgetAssessment | undefined;
}

function extractReadableText(contentJson: string, role?: 'user' | 'ailora' | 'card'): string {
  const parsed = safeJsonParse<Record<string, unknown>>(contentJson);
  if (role === 'card') {
    return summarizeCardRowForHistory(parsed);
  }
  if (parsed?.['email_source'] && typeof parsed['email_source'] === 'object') {
    // Keep raw inbound email subjects and bodies out of trusted episode prose (ADR-0100).
    return '[Inbound email message]';
  }
  const text = typeof parsed?.['text'] === 'string' ? parsed['text'].trim() : '';
  const blocksSummary =
    role === 'ailora' ? summarizeStructuredBlocksForHistory(parsed?.['blocks']) : '';
  return text && blocksSummary ? `${text}\n${blocksSummary}` : text || blocksSummary;
}

/**
 * Thread compaction with ADR-0070 immutable episodes.
 *
 * - Triggered only by the full context ledger crossing the high-water mark (75% of the
 *   model's real context window), never by a fixed message count.
 * - Every compacted block is summarized once from its complete original text into an
 *   append-only `thread_episodes` row (chunked when long; never head/tail truncated).
 * - `thread_summaries` is no longer written; it remains a read-only legacy archive.
 */
export class ThreadCompactor {
  private readonly inFlightByThread = new Map<string, Promise<unknown>>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly gateway?: ModelGateway | undefined,
  ) {}

  /**
   * Serializes all sync (75%) and async (60%) compactions per `threadId` so concurrent
   * calls never race on `UNIQUE(thread_id, seq)` and a queued sync call re-checks the
   * freshly updated ledger after an in-flight soft compaction finishes (ADR-0116 C2).
   */
  private async withThreadMutex<T>(threadId: string, work: () => Promise<T>): Promise<T> {
    const prior = this.inFlightByThread.get(threadId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prior.then(() => gate);
    this.inFlightByThread.set(threadId, tail);
    try {
      await prior;
      return await work();
    } finally {
      release();
      if (this.inFlightByThread.get(threadId) === tail) {
        this.inFlightByThread.delete(threadId);
      }
    }
  }

  private loadUncompactedState(
    threadId: string,
    excludeMessageId?: string,
  ): {
    readonly latestEpisode: ReturnType<typeof getLatestEpisode>;
    readonly rows: readonly CompactionMessageRow[];
  } {
    const latestEpisode = getLatestEpisode(this.db, threadId);
    const boundary = latestEpisode
      ? resolveEpisodeCutoff(this.db, threadId, latestEpisode)
      : ({ kind: 'start' } as const);
    const rows = loadRawMessagesAfterBoundary(this.db, threadId, boundary)
      .map((row) => ({
        rowid: Number(row.rowid),
        id: row.id,
        role: row.role,
        content_json: row.content_json,
        created_at: row.created_at,
      }))
      .filter((row) => row.id !== excludeMessageId);
    return { latestEpisode, rows };
  }

  private ledgerForBudget(threadId: string, options: AssessThreadBudgetOptions) {
    return evaluateThreadLedger(this.db, threadId, {
      nowIso: options.nowIso,
      ...(options.excludeMessageId !== undefined
        ? { historySelection: 'exclude-id' as const, excludeMessageId: options.excludeMessageId }
        : { historySelection: 'all' as const }),
    });
  }

  assessThreadBudget(
    threadId: string,
    optionsOrWindow: number | AssessThreadBudgetOptions = DEFAULT_MODEL_CONTEXT_WINDOW,
  ): ThreadBudgetAssessment {
    const options: AssessThreadBudgetOptions =
      typeof optionsOrWindow === 'number' ? { contextWindow: optionsOrWindow } : optionsOrWindow;
    const { rows } = this.loadUncompactedState(threadId, options.excludeMessageId);
    const ledger = this.ledgerForBudget(threadId, options);
    const baseTokens = Math.max(0, Math.floor(options.baseTokens ?? 0));
    const parts = buildThreadBudgetParts({
      ledger,
      baseParts: options.baseParts,
      baseTokens,
    });
    const breakdown = buildContextBudgetBreakdown(
      parts,
      options.contextWindow ?? DEFAULT_MODEL_CONTEXT_WINDOW,
    );
    const uncompactedCount = rows.length;
    return {
      uncompactedCount,
      estimatedTokens: breakdown.totalTokens,
      threadTokens: ledger.threadTokens,
      baseTokens,
      softLimitTokens: breakdown.highWaterTokens,
      hardLimitTokens: breakdown.hardLimitTokens,
      asyncSoftWaterTokens: breakdown.asyncSoftWaterTokens,
      highWaterTokens: breakdown.highWaterTokens,
      lowWaterTokens: breakdown.lowWaterTokens,
      contextWindowTokens: breakdown.contextWindowTokens,
      pressureRatio: breakdown.pressureRatio,
      level: breakdown.level,
      shouldCompactAsyncSoft: breakdown.shouldCompactAsyncSoft,
      shouldCompactSoft: breakdown.shouldCompactSoft,
      shouldCompactHard: breakdown.shouldCompactHard,
      breakdown,
    };
  }

  async compactThread(input: {
    readonly threadId: string;
    readonly traceId: string;
    readonly contextWindow?: number | undefined;
    readonly baseTokens?: number | undefined;
    readonly baseParts?: PartialThreadBudgetBaseParts | undefined;
    readonly excludeMessageId?: string | undefined;
    /**
     * Upper boundary message id of the completed turn for post-turn async soft compaction.
     * Any messages inserted newer than this row are excluded from compaction candidates.
     */
    readonly completedUpToMessageId?: string | undefined;
    /**
     * In-flight/queued unreplied message ids that must not be compacted or skipped past by
     * a monotonic `to_rowid` cutoff.
     */
    readonly excludeMessageIds?: readonly string[] | undefined;
    readonly keepRecentCount?: number | undefined;
    readonly force?: boolean | undefined;
    /**
     * When true (between-turn async soft compaction, ADR-0115), triggers proactively at 60%
     * (`0.60` `shouldCompactAsyncSoft`) while prompt caches are warm instead of waiting for 75%.
     */
    readonly proactiveAsync?: boolean | undefined;
    readonly nowIso?: string | undefined;
  }): Promise<CompactionResult> {
    return this.withThreadMutex(input.threadId, () => this.compactThreadUnlocked(input));
  }

  private async compactThreadUnlocked(input: {
    readonly threadId: string;
    readonly traceId: string;
    readonly contextWindow?: number | undefined;
    readonly baseTokens?: number | undefined;
    readonly baseParts?: PartialThreadBudgetBaseParts | undefined;
    readonly excludeMessageId?: string | undefined;
    readonly completedUpToMessageId?: string | undefined;
    readonly excludeMessageIds?: readonly string[] | undefined;
    readonly keepRecentCount?: number | undefined;
    readonly force?: boolean | undefined;
    readonly proactiveAsync?: boolean | undefined;
    readonly nowIso?: string | undefined;
  }): Promise<CompactionResult> {
    const requestedKeep = Math.max(2, input.keepRecentCount ?? DEFAULT_KEEP_RECENT);
    const assessmentOptions: AssessThreadBudgetOptions = {
      contextWindow: input.contextWindow,
      baseTokens: input.baseTokens,
      baseParts: input.baseParts,
      excludeMessageId: input.excludeMessageId,
      nowIso: input.nowIso,
    };
    const assessment = this.assessThreadBudget(input.threadId, assessmentOptions);
    const meetsThreshold = input.proactiveAsync
      ? assessment.shouldCompactAsyncSoft
      : assessment.shouldCompactSoft;
    if (!input.force && !meetsThreshold) {
      return { compacted: false, compactedMessageCount: 0, summaryTokenCount: 0 };
    }

    const { latestEpisode, rows } = this.loadUncompactedState(
      input.threadId,
      input.excludeMessageId,
    );
    const minKeep = Math.min(2, rows.length);
    if (rows.length <= minKeep) {
      return { compacted: false, compactedMessageCount: 0, summaryTokenCount: 0 };
    }

    // ADR-0116 C2: cap the compactable prefix so post-turn async soft compaction never
    // sweeps in unreplied/queued user messages newer than the completed turn boundary.
    let maxCompactableLength = rows.length;
    let upperRowidLimit: number | undefined;
    if (input.completedUpToMessageId) {
      const boundaryRow = this.db
        .prepare('SELECT rowid FROM messages WHERE id = ? AND thread_id = ?')
        .get(input.completedUpToMessageId, input.threadId) as { rowid: number } | undefined;
      if (boundaryRow) {
        const boundaryRowid = Number(boundaryRow.rowid);
        upperRowidLimit =
          upperRowidLimit === undefined ? boundaryRowid : Math.min(upperRowidLimit, boundaryRowid);
      }
    }
    if (input.excludeMessageIds && input.excludeMessageIds.length > 0) {
      const excludeSet = new Set(input.excludeMessageIds);
      for (const row of rows) {
        if (excludeSet.has(row.id)) {
          const cap = row.rowid - 1;
          upperRowidLimit = upperRowidLimit === undefined ? cap : Math.min(upperRowidLimit, cap);
        }
      }
    }
    if (upperRowidLimit !== undefined) {
      while (maxCompactableLength > 0 && rows[maxCompactableLength - 1]!.rowid > upperRowidLimit) {
        maxCompactableLength -= 1;
      }
    }
    if (input.proactiveAsync) {
      while (maxCompactableLength > 0 && rows[maxCompactableLength - 1]?.role === 'user') {
        maxCompactableLength -= 1;
      }
    }
    if (maxCompactableLength < 1) {
      return { compacted: false, compactedMessageCount: 0, summaryTokenCount: 0 };
    }

    // Hysteresis cutoff: start from the requested recent window and compact older rows
    // until the projected ledger falls at/below the low-water target, aligning strictly
    // onto a `role === 'user'` boundary so `(user, ailora, card)` turn groups stay atomic
    // and never leave orphaned leading `ailora`/`card` messages (ADR-0116 C3).
    const ledgerBefore = this.ledgerForBudget(input.threadId, assessmentOptions);
    const gatewayReady = Boolean(
      this.gateway &&
        (typeof this.gateway.isScenarioReady === 'function'
          ? this.gateway.isScenarioReady('steward')
          : this.gateway.isTierReady('fast_cheap')),
    );
    const estimateEpisodeTokens = (span: readonly CompactionMessageRow[]): number => {
      if (gatewayReady) {
        let spanTokens = 0;
        for (const row of span) {
          spanTokens += estimateTextTokens(extractReadableText(row.content_json, row.role));
        }
        const chunks = Math.max(1, Math.ceil(spanTokens / 12_000));
        return 120 + chunks * 250;
      }
      // Deterministic extractive fallback emits head/mid/tail snippets per entry.
      return span.length * 1_100;
    };
    const startKeep = Math.min(requestedKeep, rows.length - 1);
    const maxPrimarySplit = Math.min(maxCompactableLength, rows.length - minKeep);
    const rawStartSplit = Math.max(1, rows.length - startKeep);
    let alignedStartSplit = rawStartSplit;
    if (alignedStartSplit <= maxPrimarySplit && rows[alignedStartSplit]?.role !== 'user') {
      for (let back = alignedStartSplit - 1; back >= 1; back -= 1) {
        if (rows[back]?.role === 'user') {
          alignedStartSplit = back;
          break;
        }
      }
    } else if (alignedStartSplit > maxPrimarySplit) {
      alignedStartSplit = Math.max(1, maxPrimarySplit);
      if (rows[alignedStartSplit]?.role !== 'user') {
        for (let back = alignedStartSplit - 1; back >= 1; back -= 1) {
          if (rows[back]?.role === 'user') {
            alignedStartSplit = back;
            break;
          }
        }
      }
    }

    let splitEnd = 0;
    const evaluateCandidateSplit = (candidateSplit: number): boolean => {
      const keptEstimate = estimateHistoryTokensForRows(rows.slice(candidateSplit));
      const projectedParts = buildThreadBudgetParts({
        ledger: {
          episodeTokens: ledgerBefore.episodeTokens,
          pinnedFactTokens: ledgerBefore.pinnedFactTokens,
          historyMessageTokens: keptEstimate.historyMessageTokens,
          historyAttachmentTokens: keptEstimate.historyAttachmentTokens,
        },
        baseParts: input.baseParts,
        baseTokens: input.baseTokens,
      });
      const projected = buildContextBudgetBreakdown(
        projectedParts,
        input.contextWindow ?? DEFAULT_MODEL_CONTEXT_WINDOW,
      );
      splitEnd = candidateSplit;
      return (
        projected.totalTokens + estimateEpisodeTokens(rows.slice(0, candidateSplit)) <=
        assessment.lowWaterTokens
      );
    };

    for (
      let candidateSplit = alignedStartSplit;
      candidateSplit <= maxPrimarySplit;
      candidateSplit += 1
    ) {
      if (candidateSplit < 1) continue;
      if (rows[candidateSplit]?.role !== 'user') continue;
      if (evaluateCandidateSplit(candidateSplit)) {
        break;
      }
    }
    if (splitEnd === 0 && maxCompactableLength > maxPrimarySplit) {
      const fallbackLimit = Math.min(maxCompactableLength, rows.length - 1);
      for (
        let candidateSplit = Math.max(1, maxPrimarySplit + 1);
        candidateSplit <= fallbackLimit;
        candidateSplit += 1
      ) {
        if (rows[candidateSplit]?.role !== 'user') continue;
        if (evaluateCandidateSplit(candidateSplit)) {
          break;
        }
      }
    }
    if (splitEnd < 1) {
      return { compacted: false, compactedMessageCount: 0, summaryTokenCount: 0 };
    }

    const spanToCompact = rows.slice(0, splitEnd);
    const firstRow = spanToCompact[0];
    const upToRow = spanToCompact[spanToCompact.length - 1];
    if (!firstRow || !upToRow) {
      return { compacted: false, compactedMessageCount: 0, summaryTokenCount: 0 };
    }

    const block: EpisodeBlockMessage[] = spanToCompact
      .map((row) => ({
        rowid: row.rowid,
        id: row.id,
        role: (row.role === 'user' ? 'user' : 'ailora') as 'user' | 'ailora',
        text: extractReadableText(row.content_json, row.role),
        createdAt: row.created_at,
      }))
      .filter((entry) => entry.text.length > 0);
    if (block.length === 0) {
      return { compacted: false, compactedMessageCount: 0, summaryTokenCount: 0 };
    }

    const seq = latestEpisode ? latestEpisode.seq + 1 : 0;
    const nowIso = input.nowIso ?? new Date().toISOString();
    const built = await buildEpisodeFromBlock({
      gateway: this.gateway,
      threadId: input.threadId,
      seq,
      block,
      traceId: input.traceId,
      nowIso,
    });
    const episodeId = newEpisodeId();

    withImmediateTx(this.db, () => {
      insertEpisode(this.db, {
        id: episodeId,
        thread_id: input.threadId,
        seq,
        from_message_id: firstRow.id,
        to_message_id: upToRow.id,
        from_rowid: firstRow.rowid,
        to_rowid: upToRow.rowid,
        summary_md: built.summary_md,
        summary_json: built.summary_json,
        entities_json: built.entities_json,
        source: built.source,
        created_at: nowIso,
      });
      syncPinnedFactsForThread(this.db, input.threadId, nowIso);
      appendAuditLog(this.db, {
        actor: 'system:compactor',
        plane: 'steward',
        action: 'steward.thread.compacted',
        targetRef: input.threadId,
        metadata: {
          episode_id: episodeId,
          summary_id: episodeId,
          seq,
          source: built.source,
          compacted_messages: spanToCompact.length,
          from_message_id: firstRow.id,
          to_message_id: upToRow.id,
          up_to_message_id: upToRow.id,
          token_count: built.token_count,
          low_water_target_tokens: assessment.lowWaterTokens,
        },
        timestamp: nowIso,
      });
    });

    const assessmentAfter = this.assessThreadBudget(input.threadId, assessmentOptions);
    return {
      compacted: true,
      episodeId,
      summaryId: episodeId,
      seq,
      compactedMessageCount: spanToCompact.length,
      fromMessageId: firstRow.id,
      upToMessageId: upToRow.id,
      summaryTokenCount: built.token_count,
      source: built.source,
      assessmentAfter,
    };
  }

  async maybeCompactThreadAsync(input: {
    readonly threadId: string;
    readonly traceId: string;
    readonly contextWindow?: number | undefined;
    readonly baseTokens?: number | undefined;
    readonly baseParts?: PartialThreadBudgetBaseParts | undefined;
    readonly excludeMessageId?: string | undefined;
    readonly completedUpToMessageId?: string | undefined;
    readonly excludeMessageIds?: readonly string[] | undefined;
  }): Promise<CompactionResult> {
    return this.withThreadMutex(input.threadId, () =>
      this.compactThreadUnlocked({
        threadId: input.threadId,
        traceId: input.traceId,
        contextWindow: input.contextWindow,
        baseTokens: input.baseTokens,
        baseParts: input.baseParts,
        excludeMessageId: input.excludeMessageId,
        completedUpToMessageId: input.completedUpToMessageId,
        excludeMessageIds: input.excludeMessageIds,
        proactiveAsync: true,
      }),
    );
  }
}
