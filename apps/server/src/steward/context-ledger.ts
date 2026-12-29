import type { DatabaseSync } from 'node:sqlite';
import {
  clipUntrustedText,
  defangUntrustedMarkup,
  escapeUntrustedAttribute,
  safeJsonParse,
} from '@ailora/protocol';
import { isExtractableOfficeDocument, isPlainTextMime } from '../config/office-preview.js';
import { projectModelText } from '../llm/index.js';
import {
  DEFAULT_MODEL_CONTEXT_WINDOW,
  MAX_CONTEXT_EPISODES,
  buildContextBudgetBreakdown,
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
  type BaselineMemoryDocs,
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
    readonly email_source_body_chars?: number | undefined;
  };
  readonly txt: string;
  /** Budget-only email source text (never injected directly into trusted prompts; ADR-0111). */
  readonly emailSourceBudgetText?: string | undefined;
  readonly refsList: readonly ComposerContextRef[] | undefined;
  readonly quoteLine: string;
}

const RESOLVED_CARD_STATUSES = new Set([
  'approved',
  'rejected',
  'denied',
  'submitted',
  'completed',
  'answered',
  'dismissed',
  'expired',
  'cancelled',
  'changes_requested',
]);

/**
 * Projects structured assistant media/delivery blocks (which often ship with empty `text`)
 * and resolved interaction cards into concise factual text so Main never forgets prior
 * deliveries, apps, or decisions across subsequent turns (ADR-0111).
 */
export function summarizeStructuredBlocksForHistory(blocks: unknown): string {
  if (!Array.isArray(blocks) || blocks.length === 0) return '';
  const parts: string[] = [];
  for (const rawBlock of blocks) {
    if (!rawBlock || typeof rawBlock !== 'object' || Array.isArray(rawBlock)) continue;
    const block = rawBlock as Record<string, unknown>;
    const type = typeof block['type'] === 'string' ? block['type'] : '';
    if (type === 'delivery_group') {
      const items = Array.isArray(block['items']) ? block['items'] : [];
      const itemLabels: string[] = [];
      for (const rawItem of items.slice(0, 8)) {
        if (!rawItem || typeof rawItem !== 'object') continue;
        const item = rawItem as Record<string, unknown>;
        const title = typeof item['title'] === 'string' ? item['title'].trim() : '';
        const boardId = typeof item['board_id'] === 'string' ? item['board_id'] : '';
        const libId = typeof item['library_item_id'] === 'string' ? item['library_item_id'] : '';
        const idTag = boardId ? `board_id=${boardId}` : libId ? `library_item_id=${libId}` : '';
        if (title || idTag) {
          itemLabels.push(
            [title || 'deliverable', idTag ? `(${idTag})` : ''].filter(Boolean).join(' '),
          );
        }
      }
      if (itemLabels.length > 0) {
        parts.push(`[已交付: ${itemLabels.join('; ')}]`);
      }
      continue;
    }
    if (type === 'board_preview') {
      const title = typeof block['title'] === 'string' ? block['title'].trim() : '';
      const boardId = typeof block['board_id'] === 'string' ? block['board_id'] : '';
      if (title || boardId) {
        parts.push(`[应用预览: ${title || 'App'}${boardId ? ` (board_id=${boardId})` : ''}]`);
      }
      continue;
    }
    if (
      type === 'file' ||
      type === 'image' ||
      type === 'video' ||
      type === 'audio' ||
      type === 'table' ||
      type === 'chart' ||
      type === 'comparison_table' ||
      type === 'slider' ||
      type === 'rating'
    ) {
      const title = typeof block['title'] === 'string' ? block['title'].trim() : '';
      const libId = typeof block['library_item_id'] === 'string' ? block['library_item_id'] : '';
      parts.push(`[${type}: ${title || type}${libId ? ` (library_item_id=${libId})` : ''}]`);
    }
  }
  return parts.join(' ');
}

export function summarizeCardRowForHistory(
  raw: Record<string, unknown> | null | undefined,
): string {
  if (!raw || typeof raw !== 'object') return '';
  const kind = typeof raw['kind'] === 'string' ? raw['kind'].trim() : '';
  if (kind === 'browser_session') return '';
  const status = typeof raw['status'] === 'string' ? raw['status'].trim().toLowerCase() : '';
  if (!status || !RESOLVED_CARD_STATUSES.has(status)) return '';
  // Project ONLY host-controlled structural fields — never inject untrusted remote MCP
  // elicitation messages, approval impact_summary prose, or external text into assistant
  // history or trusted episode summaries (ADR-0111 / AGENTS.md §3).
  const connector =
    typeof raw['connector'] === 'string' && /^[a-z0-9._:-]{1,64}$/i.test(raw['connector'].trim())
      ? raw['connector'].trim()
      : '';
  const useCase =
    typeof raw['use_case'] === 'string' && /^[a-z0-9._:-]{1,64}$/i.test(raw['use_case'].trim())
      ? raw['use_case'].trim()
      : '';
  const metaParts = [
    connector ? `connector=${connector}` : '',
    useCase ? `use_case=${useCase}` : '',
  ].filter(Boolean);
  return metaParts.length > 0
    ? `[卡片(${kind || 'card'} · ${status}): ${metaParts.join(' ')}]`
    : `[卡片(${kind || 'card'} · ${status})]`;
}

function extractEmailSourceTextForBudget(emailSource: unknown): string {
  if (!emailSource || typeof emailSource !== 'object' || Array.isArray(emailSource)) return '';
  const obj = emailSource as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof obj['subject'] === 'string' && obj['subject'].trim()) {
    parts.push(`Subject: ${obj['subject'].trim().slice(0, 400)}`);
  }
  if (typeof obj['body_text'] === 'string' && obj['body_text'].trim()) {
    parts.push(obj['body_text'].slice(0, 16_000));
  }
  if (typeof obj['forwarded_excerpt'] === 'string' && obj['forwarded_excerpt'].trim()) {
    parts.push(obj['forwarded_excerpt'].slice(0, 16_000));
  }
  return parts.join('\n');
}

export function estimateAttachmentTokens(
  attachments: readonly Pick<MessageAttachmentRef, 'mime_type' | 'bytes'>[],
): number {
  let total = 0;
  for (const att of attachments) {
    if (att.mime_type.startsWith('image/')) total += 1000;
    else if (att.mime_type === 'application/pdf') total += 1200;
    else if (isPlainTextMime(att.mime_type) || isExtractableOfficeDocument(att.mime_type)) {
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
    const raw = safeJsonParse<Record<string, unknown>>(row.content_json);
    if (row.role === 'card') {
      const cardSummary = summarizeCardRowForHistory(raw);
      if (!cardSummary) continue;
      parsedEntries.push({
        row,
        parsed: { text: cardSummary },
        txt: cardSummary,
        refsList: undefined,
        quoteLine: '',
      });
      continue;
    }
    const rawText = typeof raw?.['text'] === 'string' ? raw['text'].trim() : '';
    const blocksSummary =
      row.role === 'ailora' ? summarizeStructuredBlocksForHistory(raw?.['blocks']) : '';
    const txt =
      rawText && blocksSummary ? `${rawText}\n${blocksSummary}` : rawText || blocksSummary;
    const emailSourceText =
      row.role === 'user' ? extractEmailSourceTextForBudget(raw?.['email_source']) : '';
    const quote =
      raw?.['quote'] && typeof raw['quote'] === 'object'
        ? (raw['quote'] as MessageQuote)
        : undefined;
    const attachments = Array.isArray(raw?.['attachments'])
      ? (raw['attachments'] as MessageAttachmentRef[])
      : undefined;
    const refsList = Array.isArray(raw?.['refs'])
      ? (raw['refs'] as ComposerContextRef[])
      : undefined;
    if (
      !txt &&
      !emailSourceText &&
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
    const emailSourceBudgetText = emailSourceText
      ? [txt, emailSourceText].filter(Boolean).join('\n')
      : undefined;
    parsedEntries.push({
      row,
      parsed: {
        ...(typeof raw?.['text'] === 'string' ? { text: raw['text'] } : {}),
        ...(quote ? { quote } : {}),
        ...(attachments ? { attachments } : {}),
        ...(refsList ? { refs: refsList } : {}),
        ...(emailSourceText ? { email_source_body_chars: emailSourceText.length } : {}),
      },
      txt,
      ...(emailSourceBudgetText ? { emailSourceBudgetText } : {}),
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
  const safeAttr = (value: string, maxChars: number): string =>
    clipUntrustedText(escapeUntrustedAttribute(value), maxChars);
  return refs
    .map((ref) => {
      const attrs = [
        `trust="untrusted"`,
        `kind="${safeAttr(ref.kind, 40)}"`,
        `title="${safeAttr(ref.title, 120)}"`,
        ...(ref.subtitle ? [`meta="${safeAttr(ref.subtitle, 140)}"`] : []),
        ...(ref.url ? [`url="${safeAttr(ref.url, 300)}"`] : []),
        ...(ref.path ? [`path="${safeAttr(ref.path, 300)}"`] : []),
        ...(ref.library_item_id ? [`library_item_id="${safeAttr(ref.library_item_id, 80)}"`] : []),
        ...(ref.board_id ? [`board_id="${safeAttr(ref.board_id, 80)}"`] : []),
      ].join(' ');
      const body = ref.content
        ? `\n${clipUntrustedText(defangUntrustedMarkup(ref.content), 16_000)}\n`
        : '';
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
    role: entry.row.role === 'user' ? 'user' : 'ailora',
    text: entry.emailSourceBudgetText ?? entry.txt,
    attachments: entry.parsed.attachments as readonly ObservationAttachmentRef[] | undefined,
  }));
  const observations = projectHistoryForModel(observationEntries);
  let historyMessageTokens = 0;
  let historyAttachmentTokens = 0;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const projection = observations[index];
    if (!entry || !projection) continue;
    const displayText = projection.masked
      ? projection.text
      : (entry.emailSourceBudgetText ?? entry.txt);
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
  /** Explicit frozen baseline docs used to exclude already-covered claims from pinned facts. */
  readonly baselineMemoryDocs?: BaselineMemoryDocs | undefined;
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
  const pinnedFacts = loadPinnedFacts(db, threadId, nowIso, {
    excludeCoveredByBaseline: options.baselineMemoryDocs ?? true,
  });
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
    role: entry.row.role === 'user' ? 'user' : 'ailora',
    text: entry.emailSourceBudgetText ?? entry.txt,
    attachments: entry.parsed.attachments as readonly ObservationAttachmentRef[] | undefined,
  }));
  const observations = projectHistoryForModel(observationEntries);
  let historyMessageTokens = 0;
  let historyAttachmentTokens = 0;
  for (let index = 0; index < historyEntries.length; index += 1) {
    const entry = historyEntries[index];
    const projection = observations[index];
    if (!entry || !projection) continue;
    const displayText = projection.masked
      ? projection.text
      : (entry.emailSourceBudgetText ?? entry.txt);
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

/**
 * Non-thread base budget parts passed from prompt assembly to compaction and status.
 * `workspaceSnapshotTokens` and `declarativeAnswersTokens` are tracked separately from
 * `currentUserTokens` (ADR-0116 C2) so post-turn async soft compaction can zero out
 * `currentUserTokens` without dropping the ~2k-token live workspace snapshot budget.
 * When `frozenPinnedFactTokens` is provided, it overrides live `ledger.pinnedFactTokens`
 * so prompt assembly and `ThreadCompactor` share exact accounting for the frozen
 * `TurnPromptBaseline.pinned_facts_md` block while read-only status callers that omit it
 * continue reporting live pinned-fact usage.
 */
export interface ThreadBudgetBaseParts extends ContextBudgetParts {
  readonly workspaceSnapshotTokens?: number | undefined;
  readonly declarativeAnswersTokens?: number | undefined;
  readonly frozenPinnedFactTokens?: number | undefined;
}

export interface PartialThreadBudgetBaseParts extends Partial<ContextBudgetParts> {
  readonly workspaceSnapshotTokens?: number | undefined;
  readonly declarativeAnswersTokens?: number | undefined;
  readonly frozenPinnedFactTokens?: number | undefined;
}

export interface MergeThreadBudgetInput {
  readonly ledger: Pick<
    ThreadLedgerEvaluation,
    'episodeTokens' | 'pinnedFactTokens' | 'historyMessageTokens' | 'historyAttachmentTokens'
  >;
  readonly baseParts?: PartialThreadBudgetBaseParts | undefined;
  /** Legacy additive base token count folded into frozenPrefixTokens. */
  readonly baseTokens?: number | undefined;
}

export function buildThreadBudgetParts(input: MergeThreadBudgetInput): ContextBudgetParts {
  const base = input.baseParts ?? {};
  const baseTokens = Math.max(0, Math.floor(input.baseTokens ?? 0));
  const workspaceSnapshotTokens = Math.max(0, Math.floor(base.workspaceSnapshotTokens ?? 0));
  const declarativeAnswersTokens = Math.max(0, Math.floor(base.declarativeAnswersTokens ?? 0));
  const pinnedFactTokens =
    base.frozenPinnedFactTokens !== undefined
      ? Math.max(0, Math.floor(base.frozenPinnedFactTokens))
      : input.ledger.pinnedFactTokens;
  return {
    frozenPrefixTokens: Math.max(0, Math.floor(base.frozenPrefixTokens ?? 0)) + baseTokens,
    directContractTokens: Math.max(0, Math.floor(base.directContractTokens ?? 0)),
    toolSchemaTokens: Math.max(0, Math.floor(base.toolSchemaTokens ?? 0)),
    episodeTokens: input.ledger.episodeTokens,
    pinnedFactTokens,
    historyMessageTokens: input.ledger.historyMessageTokens,
    recalledClaimTokens: Math.max(0, Math.floor(base.recalledClaimTokens ?? 0)),
    memoryUpdateTokens: Math.max(0, Math.floor(base.memoryUpdateTokens ?? 0)),
    attachmentTokens:
      Math.max(0, Math.floor(base.attachmentTokens ?? 0)) + input.ledger.historyAttachmentTokens,
    currentUserTokens:
      Math.max(0, Math.floor(base.currentUserTokens ?? 0)) +
      workspaceSnapshotTokens +
      declarativeAnswersTokens,
  };
}

export function evaluateThreadBudget(
  db: DatabaseSync,
  threadId: string,
  input: {
    readonly contextWindow?: number | undefined;
    readonly baseParts?: PartialThreadBudgetBaseParts | undefined;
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
  readonly baseParts?: PartialThreadBudgetBaseParts | undefined;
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
