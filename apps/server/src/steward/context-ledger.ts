import type { DatabaseSync } from 'node:sqlite';
import { safeJsonParse } from '@ailora/protocol';
import { projectModelText } from '../llm/index.js';
import {
  DEFAULT_MODEL_CONTEXT_WINDOW,
  MAX_CONTEXT_EPISODES,
  buildContextBudgetBreakdown,
  emptyContextBudgetParts,
  estimateTextTokens,
  type ContextBudgetParts,
  type ContextLevel,
  type ThreadContextBudgetBreakdown,
} from './context-budget.js';
import {
  projectHistoryForModel,
  type ObservationAttachmentRef,
  type ObservationHistoryEntry,
  type ObservationProjection,
} from './context-masking.js';
import {
  getLatestEpisode,
  listThreadEpisodes,
  loadContextRawMessages,
  loadPinnedFacts,
  renderPinnedFactsForPrompt,
  type EpisodeSource,
  type HydratedPinnedFact,
  type RawMessageRow,
  type ThreadEpisodeRow,
} from './episodes.js';

export interface MessageAttachmentRef {
  readonly library_item_id: string;
  readonly title: string;
  readonly mime_type: string;
  readonly artifact_kind: string;
  readonly bytes: number;
}

export interface MessageQuote {
  readonly message_id?: string | undefined;
  readonly role: 'user' | 'ailora';
  readonly excerpt: string;
}

export interface ComposerContextRef {
  readonly id: string;
  readonly kind: 'library' | 'board' | 'goal' | 'commitment' | 'file' | 'snippet' | 'link';
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly content?: string | undefined;
  readonly url?: string | undefined;
  readonly library_item_id?: string | undefined;
  readonly board_id?: string | undefined;
  readonly path?: string | undefined;
}

export interface ParsedHistoryEntry {
  readonly row: RawMessageRow;
  readonly parsed: {
    readonly text?: string | undefined;
    readonly quote?: MessageQuote | undefined;
    readonly attachments?: readonly MessageAttachmentRef[] | undefined;
    readonly refs?: readonly ComposerContextRef[] | undefined;
  };
  readonly txt: string;
  readonly refsList: readonly ComposerContextRef[] | undefined;
  readonly quoteLine: string;
}

export function estimateAttachmentTokens(
  attachments: readonly Pick<MessageAttachmentRef, 'mime_type' | 'bytes'>[],
): number {
  let total = 0;
  for (const att of attachments) {
    if (att.mime_type.startsWith('image/')) total += 1000;
    else if (att.mime_type === 'application/pdf') total += 1200;
    else if (
      att.mime_type.startsWith('text/') ||
      att.mime_type.includes('json') ||
      att.mime_type.includes('markdown') ||
      att.mime_type.includes('xml')
    ) {
      total += Math.ceil(Math.min(24_000, Math.max(0, att.bytes)) / 3.8);
    } else {
      total += 200;
    }
  }
  return total;
}

/**
 * Shared parse/filter rules for raw thread history rows. Used by the full-ledger budget,
 * compactor, context status, and direct-turn prompt assembly so every surface agrees.
 */
export function parseHistoryRows(rows: readonly RawMessageRow[]): ParsedHistoryEntry[] {
  const parsedEntries: ParsedHistoryEntry[] = [];
  for (const row of rows) {
    const raw = safeJsonParse<{
      text?: unknown;
      quote?: unknown;
      attachments?: unknown;
      refs?: unknown;
    }>(row.content_json);
    const txt = typeof raw?.text === 'string' ? raw.text.trim() : '';
    const quote =
      raw?.quote && typeof raw.quote === 'object' ? (raw.quote as MessageQuote) : undefined;
    const attachments = Array.isArray(raw?.attachments)
      ? (raw.attachments as MessageAttachmentRef[])
      : undefined;
    const refsList = Array.isArray(raw?.refs) ? (raw.refs as ComposerContextRef[]) : undefined;
    if (
      !txt &&
      (!attachments || attachments.length === 0) &&
      (!refsList || refsList.length === 0)
    ) {
      continue;
    }
    let quoteLine = '';
    if (quote) {
      const roleLabel = quote.role === 'user' ? 'user' : 'Ailora';
      quoteLine = `[reply-to ${roleLabel}: ${String(quote.excerpt ?? '').slice(0, 160)}]`;
    }
    parsedEntries.push({
      row,
      parsed: {
        ...(typeof raw?.text === 'string' ? { text: raw.text } : {}),
        ...(quote ? { quote } : {}),
        ...(attachments ? { attachments } : {}),
        ...(refsList ? { refs: refsList } : {}),
      },
      txt,
      refsList,
      quoteLine,
    });
  }
  return parsedEntries;
}

export interface HistoryTokenEstimate {
  readonly parsedCount: number;
  readonly historyMessageTokens: number;
  readonly historyAttachmentTokens: number;
  readonly observations: readonly ObservationProjection[];
}

/** Renders composer context refs exactly as they are sent to the model. */
export function buildContextRefsTextBlock(refs: readonly ComposerContextRef[] | undefined): string {
  if (!refs || refs.length === 0) return '';
  return refs
    .map((ref) => {
      const attrs = [
        `kind="${ref.kind}"`,
        `title="${ref.title.replace(/["\r\n]/g, ' ').slice(0, 120)}"`,
        ...(ref.subtitle ? [`meta="${ref.subtitle.replace(/["\r\n]/g, ' ').slice(0, 140)}"`] : []),
        ...(ref.url ? [`url="${ref.url.replace(/["\r\n]/g, '')}"`] : []),
        ...(ref.path ? [`path="${ref.path.replace(/["\r\n]/g, '')}"`] : []),
        ...(ref.library_item_id ? [`library_item_id="${ref.library_item_id}"`] : []),
        ...(ref.board_id ? [`board_id="${ref.board_id}"`] : []),
      ].join(' ');
      const body = ref.content ? `\n${ref.content.slice(0, 16_000)}\n` : '';
      return `<attached_context_ref ${attrs}>${body}</attached_context_ref>`;
    })
    .join('\n');
}

/**
 * Text sent as a history message body for budgeting. User history rows include the same
 * quote line and context-ref block that `buildUserContentParts` sends to the provider;
 * assistant rows send only their display text.
 */
export function historyEntryModelText(entry: ParsedHistoryEntry, displayText: string): string {
  if (entry.row.role !== 'user') return displayText;
  const refsPrefix = buildContextRefsTextBlock(entry.refsList);
  const body = [entry.quoteLine, displayText].filter(Boolean).join('\n');
  return [refsPrefix, body].filter(Boolean).join('\n\n');
}

export function estimateHistoryTokensForRows(rows: readonly RawMessageRow[]): HistoryTokenEstimate {
  const entries = parseHistoryRows(rows);
  const observationEntries: ObservationHistoryEntry[] = entries.map((entry) => ({
    messageId: entry.row.id,
    role: entry.row.role,
    text: entry.txt,
    attachments: entry.parsed.attachments as readonly ObservationAttachmentRef[] | undefined,
  }));
  const observations = projectHistoryForModel(observationEntries);
  let historyMessageTokens = 0;
  let historyAttachmentTokens = 0;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const projection = observations[index];
    if (!entry || !projection) continue;
    const displayText = projection.masked ? projection.text : entry.txt;
    historyMessageTokens += estimateTextTokens(historyEntryModelText(entry, displayText)) + 6;
    if (projection.attachments.length > 0) {
      historyAttachmentTokens += estimateAttachmentTokens(projection.attachments);
    }
  }
  return {
    parsedCount: entries.length,
    historyMessageTokens,
    historyAttachmentTokens,
    observations,
  };
}

export interface ThreadLedgerEvaluation {
  readonly latestEpisode: ThreadEpisodeRow | null;
  readonly episodesChronological: readonly ThreadEpisodeRow[];
  readonly episodesText: string;
  readonly pinnedFacts: readonly HydratedPinnedFact[];
  readonly pinnedFactsText: string;
  readonly rawRows: readonly RawMessageRow[];
  readonly historyEntries: readonly ParsedHistoryEntry[];
  readonly observations: readonly ObservationProjection[];
  readonly episodeTokens: number;
  readonly pinnedFactTokens: number;
  readonly historyMessageTokens: number;
  readonly historyAttachmentTokens: number;
  readonly threadTokens: number;
}

export interface EvaluateThreadLedgerOptions {
  readonly nowIso?: string | undefined;
  /** `all` counts every recent row (status/compaction); `drop-last` matches a turn's history slice. */
  readonly historySelection?: 'all' | 'drop-last' | 'exclude-id' | undefined;
  readonly excludeMessageId?: string | undefined;
}

/**
 * Single deterministic evaluation of all thread-level ledger components (episodes, live
 * pinned facts, recent history with masking/attachments). Prefix/tool/contract/recall/
 * memory/current-turn parts are supplied by callers.
 */
export function evaluateThreadLedger(
  db: DatabaseSync,
  threadId: string,
  options: EvaluateThreadLedgerOptions = {},
): ThreadLedgerEvaluation {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const latestEpisode = getLatestEpisode(db, threadId);
  const episodeRows = listThreadEpisodes(db, threadId, MAX_CONTEXT_EPISODES);
  const episodesChronological = [...episodeRows].reverse();
  const episodesText = episodesChronological
    .map(
      (episode) =>
        `<episode seq="${episode.seq}" source="${episode.source}" created_at="${episode.created_at}">\n${projectModelText(episode.summary_md)}\n</episode>`,
    )
    .join('\n\n');
  const pinnedFacts = loadPinnedFacts(db, threadId, nowIso);
  const pinnedFactsText = renderPinnedFactsForPrompt(pinnedFacts);
  const chronologicalMsgs = loadContextRawMessages(db, threadId, latestEpisode);
  let rawRows: readonly RawMessageRow[];
  if (options.historySelection === 'all') {
    rawRows = chronologicalMsgs;
  } else if (options.historySelection === 'exclude-id' || options.excludeMessageId !== undefined) {
    rawRows = options.excludeMessageId
      ? chronologicalMsgs.filter((row) => row.id !== options.excludeMessageId)
      : chronologicalMsgs;
  } else {
    rawRows = chronologicalMsgs.slice(0, -1);
  }

  const historyEntries = parseHistoryRows(rawRows);
  const observationEntries: ObservationHistoryEntry[] = historyEntries.map((entry) => ({
    messageId: entry.row.id,
    role: entry.row.role,
    text: entry.txt,
    attachments: entry.parsed.attachments as readonly ObservationAttachmentRef[] | undefined,
  }));
  const observations = projectHistoryForModel(observationEntries);
  let historyMessageTokens = 0;
  let historyAttachmentTokens = 0;
  for (let index = 0; index < historyEntries.length; index += 1) {
    const entry = historyEntries[index];
    const projection = observations[index];
    if (!entry || !projection) continue;
    const displayText = projection.masked ? projection.text : entry.txt;
    historyMessageTokens += estimateTextTokens(historyEntryModelText(entry, displayText)) + 6;
    if (projection.attachments.length > 0) {
      historyAttachmentTokens += estimateAttachmentTokens(projection.attachments);
    }
  }
  const episodeTokens = estimateTextTokens(episodesText) + (episodesText ? 16 : 0);
  const pinnedFactTokens = estimateTextTokens(pinnedFactsText) + (pinnedFactsText ? 8 : 0);

  return {
    latestEpisode,
    episodesChronological,
    episodesText,
    pinnedFacts,
    pinnedFactsText,
    rawRows,
    historyEntries,
    observations,
    episodeTokens,
    pinnedFactTokens,
    historyMessageTokens,
    historyAttachmentTokens,
    threadTokens: episodeTokens + pinnedFactTokens + historyMessageTokens + historyAttachmentTokens,
  };
}

export interface MergeThreadBudgetInput {
  readonly ledger: Pick<
    ThreadLedgerEvaluation,
    'episodeTokens' | 'pinnedFactTokens' | 'historyMessageTokens' | 'historyAttachmentTokens'
  >;
  readonly baseParts?: Partial<ContextBudgetParts> | undefined;
  /** Legacy additive base token count folded into frozenPrefixTokens. */
  readonly baseTokens?: number | undefined;
}

export function buildThreadBudgetParts(input: MergeThreadBudgetInput): ContextBudgetParts {
  const base = input.baseParts ?? {};
  const baseTokens = Math.max(0, Math.floor(input.baseTokens ?? 0));
  return {
    ...emptyContextBudgetParts(),
    ...base,
    frozenPrefixTokens: Math.max(0, Math.floor(base.frozenPrefixTokens ?? 0)) + baseTokens,
    episodeTokens: input.ledger.episodeTokens,
    pinnedFactTokens: input.ledger.pinnedFactTokens,
    historyMessageTokens: input.ledger.historyMessageTokens,
    attachmentTokens:
      Math.max(0, Math.floor(base.attachmentTokens ?? 0)) + input.ledger.historyAttachmentTokens,
  };
}

export function evaluateThreadBudget(
  db: DatabaseSync,
  threadId: string,
  input: {
    readonly contextWindow?: number | undefined;
    readonly baseParts?: Partial<ContextBudgetParts> | undefined;
    readonly baseTokens?: number | undefined;
    readonly nowIso?: string | undefined;
  } = {},
): { readonly ledger: ThreadLedgerEvaluation; readonly breakdown: ThreadContextBudgetBreakdown } {
  const ledger = evaluateThreadLedger(db, threadId, {
    nowIso: input.nowIso,
    historySelection: 'all',
  });
  const parts = buildThreadBudgetParts({
    ledger,
    baseParts: input.baseParts,
    baseTokens: input.baseTokens,
  });
  return {
    ledger,
    breakdown: buildContextBudgetBreakdown(parts, input.contextWindow),
  };
}

export interface ThreadContextStatus {
  readonly thread_id: string;
  readonly last_compacted_at: string | null;
  readonly level: ContextLevel;
  readonly episode_count: number;
  readonly pinned_count: number;
  readonly latest_episode: {
    readonly id: string;
    readonly seq: number;
    readonly source: EpisodeSource;
    readonly created_at: string;
    readonly summary_preview: string;
  } | null;
  readonly recent_episodes: ReadonlyArray<{
    readonly id: string;
    readonly seq: number;
    readonly source: EpisodeSource;
    readonly created_at: string;
    readonly summary_md: string;
  }>;
  readonly budget: ThreadContextBudgetBreakdown;
}

function singleLineContextText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/**
 * Read-only context status over the same full ledger used by direct-turn prompt assembly and
 * the compactor. Non-thread baseline parts (prefix/tools/contract) are supplied by callers.
 */
export function buildThreadContextStatus(input: {
  readonly db: DatabaseSync;
  readonly threadId: string;
  readonly contextWindow?: number | undefined;
  readonly baseTokens?: number | undefined;
  readonly baseParts?: Partial<ContextBudgetParts> | undefined;
  readonly nowIso?: string | undefined;
}): ThreadContextStatus {
  const { db, threadId } = input;
  const nowIso = input.nowIso ?? new Date().toISOString();
  const ledger = evaluateThreadLedger(db, threadId, {
    nowIso,
    historySelection: 'all',
  });
  const latest = ledger.latestEpisode;
  const episodesAsc = ledger.episodesChronological;
  const count = (
    db.prepare('SELECT COUNT(*) AS cnt FROM thread_episodes WHERE thread_id = ?').get(threadId) as {
      cnt: number;
    }
  ).cnt;
  const parts = buildThreadBudgetParts({
    ledger,
    baseParts: input.baseParts,
    baseTokens: input.baseTokens,
  });
  const tunedBudget = buildContextBudgetBreakdown(
    parts,
    input.contextWindow ?? DEFAULT_MODEL_CONTEXT_WINDOW,
  );
  return {
    thread_id: threadId,
    last_compacted_at: latest?.created_at ?? null,
    level: tunedBudget.level,
    episode_count: Number(count),
    pinned_count: ledger.pinnedFacts.length,
    latest_episode: latest
      ? {
          id: latest.id,
          seq: latest.seq,
          source: latest.source,
          created_at: latest.created_at,
          summary_preview: singleLineContextText(projectModelText(latest.summary_md)).slice(0, 280),
        }
      : null,
    recent_episodes: episodesAsc.map((episode) => ({
      id: episode.id,
      seq: episode.seq,
      source: episode.source,
      created_at: episode.created_at,
      summary_md: projectModelText(episode.summary_md).slice(0, 4000),
    })),
    budget: tunedBudget,
  };
}
