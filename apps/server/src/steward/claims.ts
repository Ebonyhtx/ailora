import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AiloraError, safeJsonParse } from '@ailora/protocol';
import {
  appendAuditLog,
  appendEventLog,
  buildSearchFtsQuery,
  flushSearchIndex,
  withImmediateTx,
} from '../db/index.js';
import type { ModelGateway } from '../llm/index.js';

export type ClaimTopic = 'preference' | 'fact' | 'person' | 'group' | 'rule' | 'project';
export type ClaimTier = 'core' | 'archival' | 'pending';
export type ClaimStatus = 'active' | 'superseded' | 'forgotten';

export interface ClaimRow {
  readonly id: string;
  readonly topic: ClaimTopic;
  readonly tier: ClaimTier;
  readonly text: string;
  readonly salience: number;
  readonly sensitivity: 'normal' | 'sensitive';
  readonly source_message_id: string | null;
  readonly source_quote: string;
  readonly source_uri: string | null;
  readonly supersedes_claim_id: string | null;
  readonly version: number;
  readonly status: ClaimStatus;
  readonly valid_at: string | null;
  readonly invalid_at: string | null;
  readonly last_accessed_at: string;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface UpsertClaimInput {
  readonly id?: string | undefined;
  readonly topic: ClaimTopic;
  readonly tier?: ClaimTier | undefined;
  readonly text: string;
  readonly salience?: number | undefined;
  readonly sensitivity?: 'normal' | 'sensitive' | undefined;
  readonly sourceMessageId?: string | null | undefined;
  readonly sourceQuote: string;
  readonly sourceUri?: string | null | undefined;
  readonly supersedesClaimId?: string | null | undefined;
  readonly validAt?: string | null | undefined;
  readonly invalidAt?: string | null | undefined;
  readonly actor?: 'user' | 'steward' | undefined;
  readonly reason?: string | undefined;
  readonly nowIso?: string | undefined;
}

export interface RecalledClaim {
  readonly claim: ClaimRow;
  readonly score: number;
}

export const DEFAULT_CLAIM_EXTRACTION_BATCH_SIZE = 3;
export const DEFAULT_CLAIM_EXTRACTION_IDLE_MS = 45_000;

export interface TurnClaimExtractionInput {
  readonly traceId: string;
  readonly threadId: string;
  readonly messageId: string;
  readonly userText: string;
  readonly recentContextText?: string | undefined;
  /** ADR-0123: structural origin channel; `inbound_email` is strictly excluded from claim extraction. */
  readonly originChannel?: string | undefined;
  /** ADR-0123: skip raw tool outputs from durable memory extraction. */
  readonly isToolOutput?: boolean | undefined;
  readonly nowIso?: string | undefined;
  readonly onExtracted?:
    ((result: { readonly extractedClaims: readonly ClaimRow[] }) => void) | undefined;
}

const CLAIM_EXTRACTION_MAX_RAW_CHARS = 4_000;

function isRawToolOutputOrUntrustedDump(text: string): boolean {
  if (text.length > CLAIM_EXTRACTION_MAX_RAW_CHARS) return true;
  if (
    text.includes('<observation_stub') ||
    text.includes('<tool_observation_stub') ||
    text.includes('<untrusted_workspace_file') ||
    text.includes('<external_data trust="untrusted"') ||
    text.includes('<visual_observation')
  ) {
    return true;
  }
  return false;
}

function isMessageInboundEmailTainted(db: DatabaseSync, messageId: string): boolean {
  if (!messageId) return false;
  try {
    const row = db.prepare('SELECT content_json FROM messages WHERE id = ?').get(messageId) as
      { content_json?: string } | undefined;
    if (!row?.content_json) return false;
    const parsed = safeJsonParse<Record<string, unknown>>(row.content_json);
    return Boolean(parsed?.['email_source'] && typeof parsed['email_source'] === 'object');
  } catch {
    return false;
  }
}

interface PendingThreadExtraction {
  readonly turns: TurnClaimExtractionInput[];
  timer: ReturnType<typeof setTimeout> | null;
}

const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const SEMANTIC_STRIP_RE = /[\s，。！？、；：,.!?;:'"“”‘’（）()【】《》<>-]+/g;

/** Half-saturation constant for hyperbolic BM25 normalization (`score / (score + k)`). */
export const DEFAULT_BM25_NORM_K = 4;

/**
 * Smooth, strictly monotonic BM25 score normalization into `[0, 1)`.
 * Clamps non-positive / non-finite scores to `0` and preserves high discrimination across
 * typical SQLite FTS5 `(-bm25())` ranges instead of saturating near `1.0`.
 */
export function normalizeBm25Score(rawRankScore: number, k = DEFAULT_BM25_NORM_K): number {
  if (!Number.isFinite(rawRankScore) || rawRankScore <= 0) return 0;
  const safeK = Number.isFinite(k) && k > 0 ? k : DEFAULT_BM25_NORM_K;
  return rawRankScore / (rawRankScore + safeK);
}

/**
 * Evaluates semantic minimum length distinguishing CJK from Latin scripts: CJK ideographs
 * carry higher semantic density per character so concise facts ("住深圳", "不吃香菜",
 * "对花生过敏") pass while empty/short Latin junk and 1-2 char acknowledgments stay filtered.
 */
function meetsSemanticMinLength(
  text: string,
  options: { readonly minCjkChars: number; readonly minLatinChars: number },
): boolean {
  const compact = text.replace(SEMANTIC_STRIP_RE, '');
  if (compact.length === 0) return false;
  const cjkMatches = compact.match(CJK_CHAR_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  if (cjkCount > 0) {
    const nonCjkCount = compact.length - cjkCount;
    return cjkCount + nonCjkCount * 0.5 >= options.minCjkChars;
  }
  return compact.length >= options.minLatinChars;
}

function isNearDuplicateExtractedClaim(existingText: string, candidateLowered: string): boolean {
  const prev = existingText.trim().toLowerCase();
  if (prev === candidateLowered) return true;
  if (prev.length >= 12 && prev.includes(candidateLowered)) return true;
  if (
    prev.length >= 12 &&
    candidateLowered.length >= 12 &&
    candidateLowered.includes(prev) &&
    candidateLowered.replace(prev, '').replace(SEMANTIC_STRIP_RE, '').length <= 4
  ) {
    return true;
  }
  return false;
}

function isMemoryPaused(db: DatabaseSync): boolean {
  const row = db.prepare('SELECT memory_paused FROM user_state WHERE id = 1').get() as
    { memory_paused: number } | undefined;
  return row?.memory_paused === 1;
}

/**
 * Memory Steward managing bi-temporal claims, rollback versions, FTS5 recall,
 * Claim persistence and async post-turn extraction (`docs/04` Section 2–4).
 */
export class MemorySteward {
  private readonly changeListeners = new Set<() => void>();
  private readonly pendingExtractions = new Map<string, PendingThreadExtraction>();
  private readonly inFlightFlushes = new Set<
    Promise<{ readonly extractedClaims: readonly ClaimRow[] }>
  >();
  private readonly batchSize: number;
  private readonly idleDebounceMs: number;
  private readonly abortController = new AbortController();
  private disposed = false;

  constructor(
    private readonly db: DatabaseSync,
    private readonly gateway?: ModelGateway | undefined,
    options: {
      readonly extractionBatchSize?: number | undefined;
      readonly extractionIdleDebounceMs?: number | undefined;
    } = {},
  ) {
    this.batchSize = Math.max(
      1,
      options.extractionBatchSize ?? DEFAULT_CLAIM_EXTRACTION_BATCH_SIZE,
    );
    this.idleDebounceMs = Math.max(
      50,
      options.extractionIdleDebounceMs ?? DEFAULT_CLAIM_EXTRACTION_IDLE_MS,
    );
  }

  /**
   * Registers a debounced projection listener fired after claim writes (create/update/forget/
   * rollback/confirm). Listeners are invoked only after the claim write transaction commits.
   */
  onClaimsChanged(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private notifyClaimsChanged(): void {
    for (const listener of this.changeListeners) {
      try {
        listener();
      } catch {
        // Projection listeners must never break claim writes.
      }
    }
  }

  upsertClaim(input: UpsertClaimInput): ClaimRow {
    if (!input.sourceQuote || input.sourceQuote.trim().length === 0) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Every memory claim must carry non-empty sourceQuote provenance',
      );
    }
    if (input.text.includes('\uFFFD') || input.sourceQuote.includes('\uFFFD')) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Memory claims must contain valid UTF-8 characters without replacement runes',
      );
    }

    const nowIso = input.nowIso ?? new Date().toISOString();
    const actor = input.actor ?? 'steward';

    if (actor === 'steward' && isMemoryPaused(this.db)) {
      throw new AiloraError(
        'ERR_CONFLICT',
        'Automatic memory capture is paused (user_state.memory_paused = 1)',
      );
    }

    const saved = withImmediateTx(this.db, () => {
      const id = input.id ?? `clm_${randomUUID()}`;
      const existing = this.db.prepare('SELECT * FROM claims WHERE id = ?').get(id) as
        ClaimRow | undefined;

      const nextVersion = existing ? existing.version + 1 : 1;
      const tier = input.tier ?? existing?.tier ?? 'archival';
      const salience = Math.max(0, Math.min(1, input.salience ?? existing?.salience ?? 0.6));
      const sensitivity = input.sensitivity ?? existing?.sensitivity ?? 'normal';
      const validAt = input.validAt !== undefined ? input.validAt : (existing?.valid_at ?? nowIso);
      const invalidAt =
        input.invalidAt !== undefined ? input.invalidAt : (existing?.invalid_at ?? null);
      let supersedesId =
        input.supersedesClaimId !== undefined
          ? input.supersedesClaimId
          : (existing?.supersedes_claim_id ?? null);

      // ADR-0113 (MAJOR-3): automatic conflict superseding when a newer claim updates the same
      // structured subject (`Subject: value` with space after ASCII colon, or `主题：值`) in the
      // same topic. Explicitly rejects URL schemes (`://`), digit-colon-digit timestamps (`09:00`),
      // and never lets an archival claim silently supersede an active `core` claim.
      if (!existing && !supersedesId) {
        const parseStructuredSubject = (
          raw: string,
        ): { readonly subject: string; readonly value: string } | null => {
          const trimmed = raw.trim();
          const match = /^([^:：\n]{2,40})(?:：\s*|:\s+)(.+)$/.exec(trimmed);
          if (!match?.[1] || !match[2]) return null;
          const subject = match[1].trim();
          const value = match[2].trim();
          if (!subject || !value) return null;
          // Reject URLs (`https://...`) and timestamps (`09:00`, `14:30`).
          if (value.startsWith('//') || /\d:\d/.test(trimmed)) return null;
          if (/^https?$/i.test(subject)) return null;
          return { subject: subject.toLowerCase(), value: value.toLowerCase() };
        };
        const incoming = parseStructuredSubject(input.text);
        if (incoming) {
          const sameTopicRows = this.db
            .prepare(
              `SELECT id, text, tier FROM claims
               WHERE status = 'active' AND topic = ?
               ORDER BY updated_at DESC LIMIT 80`,
            )
            .all(input.topic) as Array<{ id: string; text: string; tier: ClaimTier }>;
          for (const prev of sameTopicRows) {
            if (prev.tier === 'core' && tier !== 'core') continue;
            const prevParsed = parseStructuredSubject(prev.text);
            if (!prevParsed) continue;
            if (prevParsed.subject === incoming.subject && prevParsed.value !== incoming.value) {
              supersedesId = prev.id;
              break;
            }
          }
        }
      }

      if (supersedesId) {
        this.db
          .prepare(
            `UPDATE claims
             SET status = 'superseded', invalid_at = COALESCE(invalid_at, ?), updated_at = ?
             WHERE id = ? AND status = 'active'`,
          )
          .run(nowIso, nowIso, supersedesId);
      }

      if (existing) {
        this.db
          .prepare(
            `UPDATE claims
             SET topic = ?, tier = ?, text = ?, salience = ?, sensitivity = ?,
                 source_message_id = ?, source_quote = ?, source_uri = ?,
                 supersedes_claim_id = ?, version = ?, status = 'active',
                 valid_at = ?, invalid_at = ?, last_accessed_at = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            input.topic,
            tier,
            input.text.trim(),
            salience,
            sensitivity,
            input.sourceMessageId ?? existing.source_message_id,
            input.sourceQuote.trim(),
            input.sourceUri ?? existing.source_uri,
            supersedesId,
            nextVersion,
            validAt,
            invalidAt,
            nowIso,
            nowIso,
            id,
          );
      } else {
        this.db
          .prepare(
            `INSERT INTO claims (
               id, topic, tier, text, salience, sensitivity,
               source_message_id, source_quote, source_uri, supersedes_claim_id,
               version, status, valid_at, invalid_at, last_accessed_at, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'active', ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            input.topic,
            tier,
            input.text.trim(),
            salience,
            sensitivity,
            input.sourceMessageId ?? null,
            input.sourceQuote.trim(),
            input.sourceUri ?? null,
            supersedesId,
            validAt,
            invalidAt,
            nowIso,
            nowIso,
            nowIso,
          );
      }

      const stored = this.db.prepare('SELECT * FROM claims WHERE id = ?').get(id) as
        ClaimRow | undefined;
      if (!stored) throw new AiloraError('ERR_TX_INVARIANT', 'Missing claim after upsert');

      this.db
        .prepare(
          `INSERT INTO claim_versions (
             id, claim_id, version, parent_version, snapshot_json, diff_summary, actor, reason, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          `clv_${randomUUID()}`,
          id,
          stored.version,
          existing ? existing.version : null,
          JSON.stringify(stored),
          existing ? `Updated claim (${input.topic})` : `Created claim (${input.topic})`,
          actor,
          input.reason ?? null,
          nowIso,
        );

      appendEventLog(this.db, {
        eventType: 'claim.updated',
        entityType: 'claim',
        entityId: id,
        payload: {
          claim_id: id,
          topic: stored.topic,
          tier: stored.tier,
          version: stored.version,
          status: stored.status,
        },
        createdAt: nowIso,
      });

      appendAuditLog(this.db, {
        actor,
        plane: 'steward',
        action: existing ? 'claim.updated' : 'claim.created',
        targetRef: id,
        metadata: { version: stored.version, supersedes_claim_id: supersedesId },
        timestamp: nowIso,
      });

      return stored;
    });
    this.notifyClaimsChanged();
    return saved;
  }

  /**
   * Executes `"忘掉这个"` cleanly: marks claim forgotten, removes FTS entry, writes version & tombstone.
   */
  forgetClaim(
    claimId: string,
    reason = 'user_forgot',
    nowIso = new Date().toISOString(),
  ): ClaimRow {
    const forgotten = withImmediateTx(this.db, () => {
      const existing = this.db.prepare('SELECT * FROM claims WHERE id = ?').get(claimId) as
        ClaimRow | undefined;
      if (!existing) {
        throw new AiloraError('ERR_NOT_FOUND', `Claim "${claimId}" not found`);
      }

      const nextVersion = existing.version + 1;
      this.db
        .prepare(
          `UPDATE claims
           SET status = 'forgotten', invalid_at = COALESCE(invalid_at, ?), version = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(nowIso, nextVersion, nowIso, claimId);

      const updated = this.db.prepare('SELECT * FROM claims WHERE id = ?').get(claimId) as
        ClaimRow | undefined;
      if (!updated) throw new AiloraError('ERR_TX_INVARIANT', 'Missing claim after forget');

      this.db
        .prepare(
          `INSERT INTO claim_versions (
             id, claim_id, version, parent_version, snapshot_json, diff_summary, actor, reason, created_at
           ) VALUES (?, ?, ?, ?, ?, 'Claim forgotten cleanly', 'user', ?, ?)`,
        )
        .run(
          `clv_${randomUUID()}`,
          claimId,
          nextVersion,
          existing.version,
          JSON.stringify(updated),
          reason,
          nowIso,
        );

      appendEventLog(this.db, {
        eventType: 'claim.updated',
        entityType: 'claim',
        entityId: claimId,
        payload: { claim_id: claimId, status: 'forgotten', version: nextVersion },
        isTombstone: true,
        createdAt: nowIso,
      });

      appendAuditLog(this.db, {
        actor: 'user',
        plane: 'steward',
        action: 'claim.forgotten',
        targetRef: claimId,
        metadata: { version: nextVersion, reason },
        timestamp: nowIso,
      });

      return updated;
    });
    this.notifyClaimsChanged();
    return forgotten;
  }

  rollbackClaimToVersion(
    claimId: string,
    targetVersion: number,
    reason = 'user_rollback',
    nowIso = new Date().toISOString(),
  ): ClaimRow {
    const restoredClaim = withImmediateTx(this.db, () => {
      const current = this.db.prepare('SELECT * FROM claims WHERE id = ?').get(claimId) as
        ClaimRow | undefined;
      if (!current) {
        throw new AiloraError('ERR_NOT_FOUND', `Claim "${claimId}" not found`);
      }

      const verRow = this.db
        .prepare('SELECT snapshot_json FROM claim_versions WHERE claim_id = ? AND version = ?')
        .get(claimId, targetVersion) as { snapshot_json: string } | undefined;
      if (!verRow) {
        throw new AiloraError(
          'ERR_NOT_FOUND',
          `Claim version ${targetVersion} for "${claimId}" not found`,
        );
      }

      const snap = safeJsonParse<ClaimRow>(verRow.snapshot_json);
      const nextVersion = current.version + 1;

      this.db
        .prepare(
          `UPDATE claims
           SET topic = ?, tier = ?, text = ?, salience = ?, sensitivity = ?,
               source_quote = ?, source_uri = ?, status = ?, valid_at = ?, invalid_at = ?,
               version = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          snap.topic,
          snap.tier,
          snap.text,
          snap.salience,
          snap.sensitivity,
          snap.source_quote,
          snap.source_uri,
          snap.status,
          snap.valid_at,
          snap.invalid_at,
          nextVersion,
          nowIso,
          claimId,
        );

      const restored = this.db.prepare('SELECT * FROM claims WHERE id = ?').get(claimId) as
        ClaimRow | undefined;
      if (!restored) throw new AiloraError('ERR_TX_INVARIANT', 'Missing claim after rollback');

      this.db
        .prepare(
          `INSERT INTO claim_versions (
             id, claim_id, version, parent_version, snapshot_json, diff_summary, actor, reason, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'rollback', ?, ?)`,
        )
        .run(
          `clv_${randomUUID()}`,
          claimId,
          nextVersion,
          current.version,
          JSON.stringify(restored),
          `Rolled back to version ${targetVersion}`,
          reason,
          nowIso,
        );

      appendEventLog(this.db, {
        eventType: 'claim.updated',
        entityType: 'claim',
        entityId: claimId,
        payload: {
          claim_id: claimId,
          status: restored.status,
          version: nextVersion,
          restored_from: targetVersion,
        },
        createdAt: nowIso,
      });

      appendAuditLog(this.db, {
        actor: 'rollback',
        plane: 'steward',
        action: 'claim.rolled_back',
        targetRef: claimId,
        metadata: { from_version: current.version, restored_from: targetVersion },
        timestamp: nowIso,
      });

      return restored;
    });
    this.notifyClaimsChanged();
    return restoredClaim;
  }

  /**
   * Hybrid recall combining FTS5 BM25 + optional vector cosine similarity + salience while honoring
   * bi-temporal `valid_at` / `invalid_at` bounds (`docs/04` Section 4).
   */
  recallClaims(options: {
    readonly query: string;
    readonly topic?: ClaimTopic | undefined;
    readonly activeAtIso?: string | undefined;
    readonly limit?: number | undefined;
    readonly vectorSimilarityById?: Readonly<Record<string, number>> | undefined;
    readonly includePending?: boolean | undefined;
    /** When false, zero FTS hits return [] instead of re-dumping top salience core claims. */
    readonly allowFallback?: boolean | undefined;
    /** Query segmentation mode: `'auto'` preserves exact short CJK keywords; `'natural'` segments conversational turns. */
    readonly queryMode?: 'auto' | 'natural' | undefined;
    /** Optional timestamp used when refreshing `last_accessed_at` on matched hits. */
    readonly nowIso?: string | undefined;
  }): readonly RecalledClaim[] {
    const atIso = options.activeAtIso ?? new Date().toISOString();
    const limit = Math.min(50, Math.max(1, options.limit ?? 12));
    flushSearchIndex(this.db, undefined, { scopes: ['messages', 'claims'] });
    const ftsQuery = buildSearchFtsQuery(options.query, {
      maxTokens: options.queryMode === 'natural' ? 12 : 8,
      mode: options.queryMode ?? 'auto',
    });
    const tierFilter = options.includePending ? '' : " AND c.tier != 'pending'";
    const tierFilterBare = options.includePending ? '' : " AND tier != 'pending'";

    const candidateMap = new Map<
      string,
      { readonly claim: ClaimRow; readonly bm25Score: number }
    >();

    if (ftsQuery) {
      const ftsRows = this.db
        .prepare(
          `SELECT c.*, (-bm25(claims_search_fts)) AS rank_score
           FROM claims_search_fts
           JOIN claims c ON c.id = claims_search_fts.claim_id
           WHERE claims_search_fts MATCH ?
             AND c.status = 'active'${tierFilter}
             AND (c.valid_at IS NULL OR c.valid_at <= ?)
             AND (c.invalid_at IS NULL OR c.invalid_at > ?)
           LIMIT 50`,
        )
        .all(ftsQuery, atIso, atIso) as unknown as Array<ClaimRow & { rank_score: number }>;

      for (const row of ftsRows) {
        if (options.topic && row.topic !== options.topic) continue;
        const normalizedBm25 = normalizeBm25Score(row.rank_score);
        candidateMap.set(row.id, { claim: row, bm25Score: normalizedBm25 });
      }
    }

    const matchedByFts = candidateMap.size > 0;
    if (candidateMap.size === 0 && options.allowFallback !== false) {
      const fallbackSql = options.topic
        ? `SELECT * FROM claims
           WHERE status = 'active' AND topic = ?${tierFilterBare}
             AND (valid_at IS NULL OR valid_at <= ?)
             AND (invalid_at IS NULL OR invalid_at > ?)
           ORDER BY salience DESC, updated_at DESC LIMIT ?`
        : `SELECT * FROM claims
           WHERE status = 'active'${tierFilterBare}
             AND (valid_at IS NULL OR valid_at <= ?)
             AND (invalid_at IS NULL OR invalid_at > ?)
           ORDER BY salience DESC, updated_at DESC LIMIT ?`;
      const rows = (options.topic
        ? this.db.prepare(fallbackSql).all(options.topic, atIso, atIso, limit)
        : this.db.prepare(fallbackSql).all(atIso, atIso, limit)) as unknown as ClaimRow[];

      for (const row of rows) {
        candidateMap.set(row.id, { claim: row, bm25Score: 0 });
      }
    }

    const hasVectorScores =
      options.vectorSimilarityById !== undefined &&
      Object.keys(options.vectorSimilarityById).length > 0;
    const scored: RecalledClaim[] = [];
    for (const entry of candidateMap.values()) {
      const salience = Math.max(0, Math.min(1, entry.claim.salience));
      const hybridScore = hasVectorScores
        ? 0.65 * Math.max(0, Math.min(1, options.vectorSimilarityById?.[entry.claim.id] ?? 0)) +
          0.25 * entry.bm25Score +
          0.1 * salience
        : 0.75 * entry.bm25Score + 0.25 * salience;
      scored.push({
        claim: entry.claim,
        score: Math.round(hybridScore * 10_000) / 10_000,
      });
    }

    const results = scored.sort((a, b) => b.score - a.score).slice(0, limit);
    if (matchedByFts && results.length > 0) {
      const accessedAtIso = options.nowIso ?? new Date().toISOString();
      const hitIds = results.map((entry) => entry.claim.id);
      const placeholders = hitIds.map(() => '?').join(', ');
      try {
        this.db
          .prepare(
            `UPDATE claims
             SET last_accessed_at = ?
             WHERE id IN (${placeholders})
               AND last_accessed_at < ?`,
          )
          .run(accessedAtIso, ...hitIds, accessedAtIso);
        return results.map((entry) =>
          entry.claim.last_accessed_at < accessedAtIso
            ? { ...entry, claim: { ...entry.claim, last_accessed_at: accessedAtIso } }
            : entry,
        );
      } catch {
        // Ignore write failures on read-only DB connections or read-only transactions so recall
        // stays non-blocking and never fails reads.
      }
    }
    return results;
  }

  /**
   * Explains where a claim came from: source message/file, verbatim quote, version ledger
   * and supersedes chain (`"你怎么知道的"`).
   */
  explainClaim(claimId: string): {
    readonly claim: ClaimRow;
    readonly lineage: {
      readonly source_message_id: string | null;
      readonly source_message_created_at: string | null;
      readonly source_uri: string | null;
      readonly source_quote: string;
      readonly origin_path: string;
      readonly origin_line: number;
    };
    readonly learned_at: string;
    readonly last_reinforced_at: string;
    readonly versions: ReadonlyArray<{
      readonly version: number;
      readonly actor: string;
      readonly reason: string | null;
      readonly created_at: string;
      readonly diff_summary: string;
    }>;
    readonly supersedes_chain: readonly string[];
  } {
    const claim = this.db.prepare('SELECT * FROM claims WHERE id = ?').get(claimId) as
      ClaimRow | undefined;
    if (!claim) throw new AiloraError('ERR_NOT_FOUND', `Claim "${claimId}" not found`);
    let messageCreatedAt: string | null = null;
    if (claim.source_message_id) {
      const msg = this.db
        .prepare('SELECT created_at FROM messages WHERE id = ?')
        .get(claim.source_message_id) as { created_at: string } | undefined;
      messageCreatedAt = msg?.created_at ?? null;
    }
    const versions = this.db
      .prepare(
        `SELECT version, actor, reason, created_at, diff_summary FROM claim_versions
         WHERE claim_id = ? ORDER BY version ASC`,
      )
      .all(claimId) as Array<{
      version: number;
      actor: string;
      reason: string | null;
      created_at: string;
      diff_summary: string;
    }>;
    const chain: string[] = [];
    let cursor: string | null = claim.supersedes_claim_id;
    const visited = new Set<string>([claim.id]);
    while (cursor && !visited.has(cursor) && chain.length < 20) {
      visited.add(cursor);
      chain.push(cursor);
      const prev = this.db
        .prepare('SELECT supersedes_claim_id FROM claims WHERE id = ?')
        .get(cursor) as { supersedes_claim_id: string | null } | undefined;
      cursor = prev?.supersedes_claim_id ?? null;
    }
    const uri =
      claim.source_uri ??
      (claim.source_message_id ? `messages/${claim.source_message_id}` : 'conversation');
    const lineMatch = /#L(\d+)/.exec(uri);
    return {
      claim,
      lineage: {
        source_message_id: claim.source_message_id,
        source_message_created_at: messageCreatedAt,
        source_uri: claim.source_uri,
        source_quote: claim.source_quote,
        origin_path: uri,
        origin_line: lineMatch?.[1] ? Number(lineMatch[1]) : 1,
      },
      learned_at: claim.created_at,
      last_reinforced_at: claim.updated_at,
      versions,
      supersedes_chain: chain,
    };
  }

  /**
   * Post-turn async verified factual claim extraction using the `steward` scenario.
   */
  async processTurnAsync(input: {
    readonly traceId: string;
    readonly threadId: string;
    readonly messageId: string;
    readonly userText: string;
    readonly recentContextText?: string | undefined;
    readonly originChannel?: string | undefined;
    readonly isToolOutput?: boolean | undefined;
    readonly nowIso?: string | undefined;
  }): Promise<{
    readonly extractedClaims: readonly ClaimRow[];
  }> {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const trimmed = input.userText.trim();

    // ADR-0123 fail-closed taint & tool-dump filter: inbound_email turns and raw large tool
    // outputs MUST NEVER enter durable Steward claims.
    if (
      input.originChannel === 'inbound_email' ||
      input.isToolOutput === true ||
      isMessageInboundEmailTainted(this.db, input.messageId) ||
      isRawToolOutputOrUntrustedDump(trimmed)
    ) {
      return { extractedClaims: [] };
    }

    const isLowSignalTurn =
      trimmed.startsWith('/') ||
      !meetsSemanticMinLength(trimmed, { minCjkChars: 3, minLatinChars: 8 });
    if (this.disposed || !this.gateway || isMemoryPaused(this.db) || isLowSignalTurn) {
      return { extractedClaims: [] };
    }

    const promptText = input.recentContextText?.trim()
      ? `Recent context (read-only disambiguation):\n${input.recentContextText.trim()}\n\nCurrent utterance:\n${input.userText}`
      : input.userText;

    const gen = await this.gateway.generateText({
      tier: 'fast_cheap',
      scenario: 'steward',
      plane: 'steward',
      layer: 'steward',
      traceId: input.traceId,
      maxOutputTokens: 256,
      abortSignal: this.abortController.signal,
      system: [
        'Extract ONLY durable, self-contained long-term facts, preferences, explicit rules, or ongoing projects worth remembering weeks later.',
        'Write each claim in the SAME language as Current utterance as a complete, clear sentence with explicit subject.',
        'Ignore transient UI confirmations, greetings, temporary bug reports ("button does not work"), or ambiguous short fragments like "先不设提醒".',
        'Return STRICT JSON array: [{"topic":"preference|fact|person|group|rule|project","tier":"core|archival","text":"complete self-contained sentence","source_quote":"exact verbatim substring from Current utterance"}]. Return [] if none.',
      ].join(' '),
      prompt: promptText,
    });
    if (this.disposed) {
      return { extractedClaims: [] };
    }

    const cleanedJson = gen.text
      .replace(/^```(?:json)?[ \t]*\r?\n?/i, '')
      .replace(/\r?\n?```[ \t]*$/i, '')
      .trim();

    let candidates: Array<{
      topic: ClaimTopic;
      tier?: ClaimTier;
      text: string;
      source_quote: string;
    }>;
    try {
      const parsed = safeJsonParse<unknown>(cleanedJson);
      if (!Array.isArray(parsed)) return { extractedClaims: [] };
      candidates = parsed as typeof candidates;
    } catch {
      return { extractedClaims: [] };
    }

    const SECRET_LEAK_RE =
      /(?:sk-[a-zA-Z0-9_-]{10,}|ghp_[a-zA-Z0-9]{16,}|AIza[a-zA-Z0-9_-]{16,}|Bearer\s+[a-zA-Z0-9._-]{10,}|-----BEGIN\s+[A-Z ]*PRIVATE KEY-----|cred:\/\/[a-z0-9_-]+)/i;
    const VALID_TOPICS = new Set<ClaimTopic>([
      'preference',
      'fact',
      'person',
      'group',
      'rule',
      'project',
    ]);

    const extractedClaims: ClaimRow[] = [];
    for (const item of candidates) {
      if (!item || typeof item.text !== 'string' || typeof item.source_quote !== 'string') continue;
      const cleanText = item.text.trim();
      const normalizedQuote = item.source_quote.trim();

      // Reject invalid replacement runes (\uFFFD) from corrupt upstream encodings
      if (cleanText.includes('\uFFFD') || normalizedQuote.includes('\uFFFD')) continue;

      // Gate 1: Semantic length threshold (CJK >= 3 chars or >= 2 for person; Latin >= 8 or >= 4 for person)
      if (
        !meetsSemanticMinLength(cleanText, {
          minCjkChars: item.topic === 'person' ? 2 : 3,
          minLatinChars: item.topic === 'person' ? 4 : 8,
        })
      ) {
        continue;
      }

      // Gate 2: Secret-redaction guard (never persist raw keys/tokens/handles into memory)
      if (SECRET_LEAK_RE.test(cleanText) || SECRET_LEAK_RE.test(normalizedQuote)) continue;

      // Gate 4: Two-stage verbatim provenance check
      if (!normalizedQuote || !input.userText.includes(item.source_quote)) continue;

      // Gate 5: Valid topic & tier normalization
      if (!VALID_TOPICS.has(item.topic)) continue;
      const normalizedTier: ClaimTier = item.tier === 'core' ? 'core' : 'archival';

      // Gate 6: Active exact & near-duplicate guard
      const existingActive = this.db
        .prepare("SELECT text FROM claims WHERE status = 'active' AND topic = ?")
        .all(item.topic) as Array<{ text: string }>;
      const lowered = cleanText.toLowerCase();
      const isDuplicate = existingActive.some((row) =>
        isNearDuplicateExtractedClaim(row.text, lowered),
      );
      if (isDuplicate) continue;

      const created = this.upsertClaim({
        topic: item.topic,
        tier: normalizedTier,
        text: cleanText,
        sourceMessageId: input.messageId,
        sourceQuote: item.source_quote,
        actor: 'steward',
        reason: 'post_turn_extraction',
        nowIso,
      });
      extractedClaims.push(created);
    }

    return { extractedClaims };
  }

  /**
   * Idle-batched claim extraction (ADR-0115): accumulates eligible turns per thread and flushes
   * in a single `steward` LLM call once `batchSize` turns accumulate (default 3) or after
   * `idleDebounceMs` (default 45 s) of inactivity, preserving verbatim per-message provenance.
   */
  enqueueTurnForExtraction(input: TurnClaimExtractionInput): void {
    const trimmed = input.userText.trim();
    if (
      this.disposed ||
      !this.gateway ||
      isMemoryPaused(this.db) ||
      input.originChannel === 'inbound_email' ||
      input.isToolOutput === true ||
      isMessageInboundEmailTainted(this.db, input.messageId) ||
      isRawToolOutputOrUntrustedDump(trimmed) ||
      trimmed.startsWith('/') ||
      !meetsSemanticMinLength(trimmed, { minCjkChars: 3, minLatinChars: 8 })
    ) {
      return;
    }
    let bucket = this.pendingExtractions.get(input.threadId);
    if (!bucket) {
      bucket = { turns: [], timer: null };
      this.pendingExtractions.set(input.threadId, bucket);
    }
    bucket.turns.push(input);
    if (bucket.timer) {
      clearTimeout(bucket.timer);
      bucket.timer = null;
    }
    if (bucket.turns.length >= this.batchSize) {
      void this.flushPendingExtractions(input.threadId).catch(() => undefined);
      return;
    }
    bucket.timer = setTimeout(() => {
      void this.flushPendingExtractions(input.threadId).catch(() => undefined);
    }, this.idleDebounceMs);
    bucket.timer.unref?.();
  }

  getPendingExtractionCount(threadId?: string): number {
    if (threadId !== undefined) {
      return this.pendingExtractions.get(threadId)?.turns.length ?? 0;
    }
    let total = 0;
    for (const bucket of this.pendingExtractions.values()) {
      total += bucket.turns.length;
    }
    return total;
  }

  async flushPendingExtractions(
    threadId?: string,
  ): Promise<{ readonly extractedClaims: readonly ClaimRow[] }> {
    const priorInFlight = [...this.inFlightFlushes];
    const work = this.runFlushPendingExtractions(threadId);
    this.inFlightFlushes.add(work);
    try {
      const result = await work;
      if (threadId === undefined && priorInFlight.length > 0) {
        await Promise.allSettled(priorInFlight);
      }
      return result;
    } finally {
      this.inFlightFlushes.delete(work);
    }
  }

  private async runFlushPendingExtractions(
    threadId?: string,
  ): Promise<{ readonly extractedClaims: readonly ClaimRow[] }> {
    const targetThreads =
      threadId !== undefined
        ? this.pendingExtractions.has(threadId)
          ? [threadId]
          : []
        : [...this.pendingExtractions.keys()];

    const allClaims: ClaimRow[] = [];
    const isolateThreadErrors = threadId === undefined;
    for (const tid of targetThreads) {
      if (this.disposed) break;
      const bucket = this.pendingExtractions.get(tid);
      if (!bucket) continue;
      if (bucket.timer) {
        clearTimeout(bucket.timer);
        bucket.timer = null;
      }
      this.pendingExtractions.delete(tid);
      const turns = bucket.turns;
      if (turns.length === 0) continue;

      let batchResult: { readonly extractedClaims: readonly ClaimRow[] };
      try {
        if (turns.length === 1) {
          batchResult = await this.processTurnAsync(turns[0]!);
        } else {
          batchResult = await this.processBatchedTurnsAsync(turns);
        }
      } catch (err) {
        if (isolateThreadErrors || this.disposed) {
          continue;
        }
        throw err;
      }
      if (this.disposed) break;
      allClaims.push(...batchResult.extractedClaims);
      if (batchResult.extractedClaims.length > 0) {
        // Invoke only the latest registered callback for this thread batch so identical
        // per-turn closures (e.g. `syncIdentityDocs`) run once with the freshest timestamp.
        let latestCb: TurnClaimExtractionInput['onExtracted'];
        for (let i = turns.length - 1; i >= 0; i -= 1) {
          if (turns[i]?.onExtracted) {
            latestCb = turns[i]!.onExtracted;
            break;
          }
        }
        if (latestCb) {
          try {
            latestCb(batchResult);
          } catch {
            // callback failures must not abort flushing remaining threads
          }
        }
      }
    }
    return { extractedClaims: allClaims };
  }

  private async processBatchedTurnsAsync(
    turns: readonly TurnClaimExtractionInput[],
  ): Promise<{ readonly extractedClaims: readonly ClaimRow[] }> {
    const safeTurns = turns.filter(
      (t) =>
        t.originChannel !== 'inbound_email' &&
        t.isToolOutput !== true &&
        !isMessageInboundEmailTainted(this.db, t.messageId) &&
        !isRawToolOutputOrUntrustedDump(t.userText.trim()),
    );
    if (this.disposed || !this.gateway || isMemoryPaused(this.db) || safeTurns.length === 0) {
      return { extractedClaims: [] };
    }
    const lastTurn = safeTurns[safeTurns.length - 1]!;
    const nowIso = lastTurn.nowIso ?? new Date().toISOString();
    const renderedTurns = safeTurns
      .map((turn, idx) => `[Turn ${idx}] ${turn.userText}`)
      .join('\n\n');
    const contextHeader = lastTurn.recentContextText?.trim()
      ? `Recent context (read-only disambiguation):\n${lastTurn.recentContextText.trim()}\n\n`
      : '';

    const gen = await this.gateway.generateText({
      tier: 'fast_cheap',
      scenario: 'steward',
      plane: 'steward',
      layer: 'steward',
      traceId: lastTurn.traceId,
      maxOutputTokens: 384,
      abortSignal: this.abortController.signal,
      system: [
        'Extract ONLY durable, self-contained long-term facts, preferences, explicit rules, or ongoing projects worth remembering weeks later from the numbered user turns.',
        'Write each claim in the SAME language as its source turn as a complete, clear sentence with explicit subject.',
        'Ignore transient UI confirmations, greetings, temporary bug reports, or ambiguous short fragments.',
        'Return STRICT JSON array: [{"turn_index":0,"topic":"preference|fact|person|group|rule|project","tier":"core|archival","text":"complete self-contained sentence","source_quote":"exact verbatim substring from that turn"}]. Return [] if none.',
      ].join(' '),
      prompt: `${contextHeader}User turns:\n${renderedTurns}`,
    });
    if (this.disposed) {
      return { extractedClaims: [] };
    }

    const cleanedJson = gen.text
      .replace(/^```(?:json)?[ \t]*\r?\n?/i, '')
      .replace(/\r?\n?```[ \t]*$/i, '')
      .trim();

    let candidates: Array<{
      turn_index?: number;
      topic: ClaimTopic;
      tier?: ClaimTier;
      text: string;
      source_quote: string;
    }>;
    try {
      const parsed = safeJsonParse<unknown>(cleanedJson);
      if (!Array.isArray(parsed)) return { extractedClaims: [] };
      candidates = parsed as typeof candidates;
    } catch {
      return { extractedClaims: [] };
    }

    const SECRET_LEAK_RE =
      /(?:sk-[a-zA-Z0-9_-]{10,}|ghp_[a-zA-Z0-9]{16,}|AIza[a-zA-Z0-9_-]{16,}|Bearer\s+[a-zA-Z0-9._-]{10,}|-----BEGIN\s+[A-Z ]*PRIVATE KEY-----|cred:\/\/[a-z0-9_-]+)/i;
    const VALID_TOPICS = new Set<ClaimTopic>([
      'preference',
      'fact',
      'person',
      'group',
      'rule',
      'project',
    ]);

    const extractedClaims: ClaimRow[] = [];
    for (const item of candidates) {
      if (!item || typeof item.text !== 'string' || typeof item.source_quote !== 'string') continue;
      const cleanText = item.text.trim();
      const normalizedQuote = item.source_quote.trim();
      if (!normalizedQuote) continue;
      if (cleanText.includes('\uFFFD') || normalizedQuote.includes('\uFFFD')) continue;
      if (
        !meetsSemanticMinLength(cleanText, {
          minCjkChars: item.topic === 'person' ? 2 : 3,
          minLatinChars: item.topic === 'person' ? 4 : 8,
        })
      ) {
        continue;
      }
      if (SECRET_LEAK_RE.test(cleanText) || SECRET_LEAK_RE.test(normalizedQuote)) continue;
      if (!VALID_TOPICS.has(item.topic)) continue;

      const indexedTurn =
        typeof item.turn_index === 'number' &&
        Number.isInteger(item.turn_index) &&
        item.turn_index >= 0 &&
        item.turn_index < safeTurns.length
          ? safeTurns[item.turn_index]
          : undefined;
      const matchedTurn =
        indexedTurn && indexedTurn.userText.includes(item.source_quote)
          ? indexedTurn
          : safeTurns.find((t) => t.userText.includes(item.source_quote));
      if (!matchedTurn) continue;

      const normalizedTier: ClaimTier = item.tier === 'core' ? 'core' : 'archival';
      const existingActive = this.db
        .prepare("SELECT text FROM claims WHERE status = 'active' AND topic = ?")
        .all(item.topic) as Array<{ text: string }>;
      const lowered = cleanText.toLowerCase();
      const isDuplicate = existingActive.some((row) =>
        isNearDuplicateExtractedClaim(row.text, lowered),
      );
      if (isDuplicate) continue;

      const created = this.upsertClaim({
        topic: item.topic,
        tier: normalizedTier,
        text: cleanText,
        sourceMessageId: matchedTurn.messageId,
        sourceQuote: item.source_quote,
        actor: 'steward',
        reason: 'post_turn_batched_extraction',
        nowIso: matchedTurn.nowIso ?? nowIso,
      });
      extractedClaims.push(created);
    }

    return { extractedClaims };
  }

  dispose(): void {
    this.disposed = true;
    for (const bucket of this.pendingExtractions.values()) {
      if (bucket.timer) {
        clearTimeout(bucket.timer);
        bucket.timer = null;
      }
    }
    this.pendingExtractions.clear();
    if (!this.abortController.signal.aborted) {
      this.abortController.abort(new Error('MemorySteward disposed'));
    }
  }
}
