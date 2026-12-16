import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { safeJsonParse } from '@ailora/protocol';
import { appendAuditLog, withImmediateTx } from '../db/index.js';
import { projectModelText, type ModelGateway } from '../llm/index.js';

export interface CompactionMessageRow {
  readonly rowid: number;
  readonly id: string;
  readonly role: 'user' | 'ailora';
  readonly content_json: string;
  readonly created_at: string;
}

export interface ThreadBudgetAssessment {
  readonly uncompactedCount: number;
  readonly estimatedTokens: number;
  readonly softLimitTokens: number;
  readonly hardLimitTokens: number;
  readonly shouldCompactSoft: boolean;
  readonly shouldCompactHard: boolean;
}

export interface CompactionResult {
  readonly compacted: boolean;
  readonly summaryId?: string | undefined;
  readonly compactedMessageCount: number;
  readonly upToMessageId?: string | undefined;
  readonly summaryTokenCount: number;
}

const DEFAULT_KEEP_RECENT = 8;

/**
 * CJK/Latin-aware deterministic token estimator for thread budgeting without heavy tokenizer deps.
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let nonAscii = 0;
  let ascii = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 0x7f) {
      nonAscii += 1;
    } else {
      ascii += 1;
    }
  }
  return Math.ceil(nonAscii * 1.15 + ascii / 3.8);
}

function extractReadableText(contentJson: string, role: string): string {
  const parsed = safeJsonParse<{ text?: string; preserve_replacement_char?: boolean }>(contentJson);
  const rawText = parsed.text ?? '';
  // Legacy stored Ailora rows are projected on read through the canonical boundary while
  // explicit U+FFFD mentions marked at write time keep their literal replacement character.
  const text =
    role === 'ailora'
      ? projectModelText(rawText, {
          allowReplacementChar: parsed.preserve_replacement_char === true,
        })
      : rawText;
  return text.replace(/\s+/g, ' ').trim();
}

function buildExtractiveFallbackSummary(
  priorSummary: string,
  entries: readonly {
    readonly role: 'user' | 'ailora';
    readonly text: string;
    readonly createdAt: string;
  }[],
): string {
  const lines: string[] = [];
  if (priorSummary.trim()) {
    lines.push(priorSummary.trim().slice(0, 2200));
    lines.push('');
    lines.push('### 后续对话要点');
  } else {
    lines.push('### 对话前情提要');
  }
  const sampled = entries.slice(-16);
  const first = sampled[0];
  const last = sampled.at(-1);
  if (first && last) {
    const fmt = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
    lines.push(`覆盖时间：${fmt(first.createdAt)} ~ ${fmt(last.createdAt)}`);
    lines.push('');
  }
  for (const item of sampled) {
    const label = item.role === 'user' ? '用户' : 'Ailora';
    const snippet = item.text.length > 180 ? `${item.text.slice(0, 180)}…` : item.text;
    const when = `${item.createdAt.slice(0, 10)} ${item.createdAt.slice(11, 16)} UTC`;
    if (snippet) {
      lines.push(`- [${when}] ${label}：${snippet}`);
    }
  }
  return lines.join('\n').trim().slice(0, 3600);
}

/**
 * Append-only automatic thread compaction (`ADR-0016`):
 * keeps the newest turns verbatim, merges earlier turns into `thread_summaries`
 * without ever deleting historical rows from `messages`, preserving KV prefix stability.
 */
export class ThreadCompactor {
  private readonly inFlightThreads = new Set<string>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly gateway?: ModelGateway | undefined,
  ) {}

  private loadUncompactedState(threadId: string): {
    readonly priorSummary:
      | { readonly id: string; readonly up_to_message_id: string; readonly summary_md: string }
      | undefined;
    readonly rows: readonly CompactionMessageRow[];
  } {
    const priorSummary = this.db
      .prepare(
        `SELECT id, up_to_message_id, summary_md
         FROM thread_summaries
         WHERE thread_id = ?
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(threadId) as { id: string; up_to_message_id: string; summary_md: string } | undefined;

    const cutoffRow = priorSummary
      ? (this.db
          .prepare('SELECT rowid FROM messages WHERE id = ?')
          .get(priorSummary.up_to_message_id) as { rowid: number } | undefined)
      : undefined;

    const rows = (cutoffRow
      ? this.db
          .prepare(
            `SELECT rowid, id, role, content_json, created_at
               FROM messages
               WHERE thread_id = ? AND role IN ('user', 'ailora') AND rowid > ?
               ORDER BY rowid ASC`,
          )
          .all(threadId, cutoffRow.rowid)
      : this.db
          .prepare(
            `SELECT rowid, id, role, content_json, created_at
               FROM messages
               WHERE thread_id = ? AND role IN ('user', 'ailora')
               ORDER BY rowid ASC`,
          )
          .all(threadId)) as unknown as CompactionMessageRow[];

    return { priorSummary, rows };
  }

  assessThreadBudget(threadId: string, contextWindow = 128_000): ThreadBudgetAssessment {
    const { priorSummary, rows } = this.loadUncompactedState(threadId);
    let estimatedTokens = priorSummary?.summary_md
      ? estimateTextTokens(projectModelText(priorSummary.summary_md)) + 12
      : 0;
    for (const row of rows) {
      estimatedTokens += estimateTextTokens(extractReadableText(row.content_json, row.role)) + 6;
    }

    const safeWindow = Math.max(8_192, contextWindow);
    const softLimitTokens = Math.min(Math.floor(safeWindow * 0.65), 64_000);
    const hardLimitTokens = Math.min(Math.floor(safeWindow * 0.9), 96_000);
    const uncompactedCount = rows.length;

    return {
      uncompactedCount,
      estimatedTokens,
      softLimitTokens,
      hardLimitTokens,
      shouldCompactSoft:
        uncompactedCount >= 28 || (uncompactedCount >= 14 && estimatedTokens >= softLimitTokens),
      shouldCompactHard: uncompactedCount >= 14 && estimatedTokens >= hardLimitTokens,
    };
  }

  async compactThread(input: {
    readonly threadId: string;
    readonly traceId: string;
    readonly contextWindow?: number | undefined;
    readonly keepRecentCount?: number | undefined;
    readonly force?: boolean | undefined;
    readonly nowIso?: string | undefined;
  }): Promise<CompactionResult> {
    const keepRecent = Math.max(2, input.keepRecentCount ?? DEFAULT_KEEP_RECENT);
    const assessment = this.assessThreadBudget(input.threadId, input.contextWindow);
    if (!input.force && !assessment.shouldCompactSoft) {
      return { compacted: false, compactedMessageCount: 0, summaryTokenCount: 0 };
    }

    const { priorSummary, rows } = this.loadUncompactedState(input.threadId);
    const splitEnd = rows.length - keepRecent;
    if (splitEnd < 2) {
      return { compacted: false, compactedMessageCount: 0, summaryTokenCount: 0 };
    }

    const spanToCompact = rows.slice(0, splitEnd);
    const upToRow = spanToCompact.at(-1);
    if (!upToRow) {
      return { compacted: false, compactedMessageCount: 0, summaryTokenCount: 0 };
    }

    const normalizedSpan = spanToCompact
      .map((r) => ({
        role: r.role,
        text: extractReadableText(r.content_json, r.role),
        createdAt: r.created_at,
      }))
      .filter((r) => r.text.length > 0);

    const fullTranscript = normalizedSpan
      .map(
        (item) =>
          `[${item.createdAt.slice(0, 10)} ${item.createdAt.slice(11, 16)} UTC] ${item.role === 'user' ? 'User' : 'Ailora'}: ${item.text.slice(0, 1200)}`,
      )
      .join('\n')
      .slice(0, 28_000);

    const priorMd = priorSummary?.summary_md
      ? projectModelText(priorSummary.summary_md).trim()
      : '';
    let mergedSummary = buildExtractiveFallbackSummary(priorMd, normalizedSpan);

    if (this.gateway && this.gateway.isTierReady('fast_cheap') && fullTranscript.length > 0) {
      const shrinkFactors = [1.0, 0.85, 0.7, 0.5, 0.35];
      for (const factor of shrinkFactors) {
        const slicedTranscript =
          factor >= 1
            ? fullTranscript
            : fullTranscript.slice(-Math.max(400, Math.floor(fullTranscript.length * factor)));
        try {
          const gen = await this.gateway.generateText({
            tier: 'fast_cheap',
            scenario: 'steward',
            plane: 'steward',
            layer: 'attention',
            cacheKey: 'ailora:attention:compact:v1',
            traceId: input.traceId,
            disableReasoning: true,
            maxOutputTokens: 1200,
            system: [
              'You are consolidating earlier turns of a personal dialogue into a concise, accurate continuity note in Markdown.',
              'Preserve decisions, user preferences, active watch items, named documents/apps, constraints, and unresolved questions.',
              'Keep concrete dates and times for events, commitments, and decisions; state the covered time range (UTC) when known.',
              'Merge with any prior summary smoothly without inventing facts or repeating pleasantries.',
            ].join(' '),
            prompt: `${priorMd ? `Prior summary:\n${priorMd}\n\n` : ''}Newer turns to fold in:\n${slicedTranscript}`,
          });
          const cleaned = gen.text.trim();
          if (cleaned.length >= 24) {
            mergedSummary = cleaned.slice(0, 4800);
          }
          break;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const isOverflow = /(?:context|token|length|too long|maximum|limit)/i.test(msg);
          if (!isOverflow || factor === shrinkFactors.at(-1)) {
            // Extractive fallback remains in place safely
            break;
          }
        }
      }
    }

    const finalSummary = projectModelText(mergedSummary).trim();
    const summaryId = `sum_${randomUUID()}`;
    const summaryTokenCount = estimateTextTokens(finalSummary);
    const nowIso = input.nowIso ?? new Date().toISOString();

    withImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO thread_summaries (id, thread_id, up_to_message_id, summary_md, token_count, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(summaryId, input.threadId, upToRow.id, finalSummary, summaryTokenCount, nowIso);

      appendAuditLog(this.db, {
        actor: 'system:compactor',
        plane: 'steward',
        action: 'steward.thread.compacted',
        targetRef: input.threadId,
        metadata: {
          summary_id: summaryId,
          compacted_messages: spanToCompact.length,
          up_to_message_id: upToRow.id,
          token_count: summaryTokenCount,
        },
        timestamp: nowIso,
      });
    });

    return {
      compacted: true,
      summaryId,
      compactedMessageCount: spanToCompact.length,
      upToMessageId: upToRow.id,
      summaryTokenCount,
    };
  }

  async maybeCompactThreadAsync(input: {
    readonly threadId: string;
    readonly traceId: string;
    readonly contextWindow?: number | undefined;
  }): Promise<CompactionResult> {
    if (this.inFlightThreads.has(input.threadId)) {
      return { compacted: false, compactedMessageCount: 0, summaryTokenCount: 0 };
    }
    this.inFlightThreads.add(input.threadId);
    try {
      return await this.compactThread({
        threadId: input.threadId,
        traceId: input.traceId,
        contextWindow: input.contextWindow,
      });
    } finally {
      this.inFlightThreads.delete(input.threadId);
    }
  }
}
