import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { AiloraError, safeJsonParse } from '@ailora/protocol';
import { appendAuditLog, appendEventLog, withImmediateTx } from '../db/index.js';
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

export interface SparkRow {
  readonly id: string;
  readonly content: string;
  readonly source_thread_id: string | null;
  readonly source_message_id: string | null;
  readonly status: 'captured' | 'triaged' | 'promoted_goal' | 'archived';
  readonly linked_goal_id: string | null;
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

function sanitizeFtsQuery(raw: string): string {
  const tokens = raw
    .replace(/[^\p{L}\p{N}_]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0)
    .slice(0, 8);
  if (tokens.length === 0) return '';
  return tokens.map((t) => `"${t}"`).join(' OR ');
}

function isMemoryPaused(db: DatabaseSync): boolean {
  const row = db.prepare('SELECT memory_paused FROM user_state WHERE id = 1').get() as
    { memory_paused: number } | undefined;
  return row?.memory_paused === 1;
}

/**
 * Memory Steward managing bi-temporal claims, rollback versions, FTS5 recall,
 * Thought Spark capture, and async post-turn extraction (`docs/04` Section 2–4).
 */
export class MemorySteward {
  private readonly changeListeners = new Set<() => void>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly gateway?: ModelGateway | undefined,
  ) {}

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
      const supersedesId =
        input.supersedesClaimId !== undefined
          ? input.supersedesClaimId
          : (existing?.supersedes_claim_id ?? null);

      if (supersedesId) {
        this.db
          .prepare(
            `UPDATE claims
             SET status = 'superseded', invalid_at = COALESCE(invalid_at, ?), updated_at = ?
             WHERE id = ? AND status = 'active'`,
          )
          .run(nowIso, nowIso, supersedesId);
        this.db.prepare('DELETE FROM claims_fts WHERE claim_id = ?').run(supersedesId);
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

      this.db.prepare('DELETE FROM claims_fts WHERE claim_id = ?').run(id);
      this.db
        .prepare('INSERT INTO claims_fts (claim_id, topic, text) VALUES (?, ?, ?)')
        .run(id, input.topic, input.text.trim());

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

      this.db.prepare('DELETE FROM claims_fts WHERE claim_id = ?').run(claimId);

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

      this.db.prepare('DELETE FROM claims_fts WHERE claim_id = ?').run(claimId);
      if (snap.status === 'active') {
        this.db
          .prepare('INSERT INTO claims_fts (claim_id, topic, text) VALUES (?, ?, ?)')
          .run(claimId, snap.topic, snap.text);
      }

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
  }): readonly RecalledClaim[] {
    const atIso = options.activeAtIso ?? new Date().toISOString();
    const limit = Math.min(50, Math.max(1, options.limit ?? 12));
    const ftsQuery = sanitizeFtsQuery(options.query);
    const tierFilter = options.includePending ? '' : " AND c.tier != 'pending'";
    const tierFilterBare = options.includePending ? '' : " AND tier != 'pending'";

    const candidateMap = new Map<
      string,
      { readonly claim: ClaimRow; readonly bm25Score: number }
    >();

    if (ftsQuery) {
      const ftsRows = this.db
        .prepare(
          `SELECT c.*, (-bm25(claims_fts)) AS rank_score
           FROM claims_fts
           JOIN claims c ON c.id = claims_fts.claim_id
           WHERE claims_fts MATCH ?
             AND c.status = 'active'${tierFilter}
             AND (c.valid_at IS NULL OR c.valid_at <= ?)
             AND (c.invalid_at IS NULL OR c.invalid_at > ?)
           LIMIT 50`,
        )
        .all(ftsQuery, atIso, atIso) as unknown as Array<ClaimRow & { rank_score: number }>;

      for (const row of ftsRows) {
        if (options.topic && row.topic !== options.topic) continue;
        const normalizedBm25 = Math.min(1, Math.max(0, 1 / (1 + Math.exp(-row.rank_score))));
        candidateMap.set(row.id, { claim: row, bm25Score: normalizedBm25 });
      }
    }

    if (candidateMap.size === 0) {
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

    const scored: RecalledClaim[] = [];
    for (const entry of candidateMap.values()) {
      const vecSim = Math.max(0, Math.min(1, options.vectorSimilarityById?.[entry.claim.id] ?? 0));
      const hybridScore =
        0.7 * vecSim + 0.3 * entry.bm25Score + 0.1 * Math.max(0, Math.min(1, entry.claim.salience));
      scored.push({
        claim: entry.claim,
        score: Math.round(hybridScore * 10_000) / 10_000,
      });
    }

    return scored.sort((a, b) => b.score - a.score).slice(0, limit);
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
   * Ingests user-authored markdown notes from `memory/inbox/*.md` as `pending` candidates.
   * Nothing enters core/recall until the user explicitly confirms it (`confirmInboxClaim`).
   */
  ingestMemoryInbox(dataDir: string, nowIso = new Date().toISOString()): readonly ClaimRow[] {
    const inboxDir = join(dataDir, 'memory', 'inbox');
    if (!existsSync(inboxDir)) return [];
    const created: ClaimRow[] = [];
    let files: string[] = [];
    try {
      files = readdirSync(inboxDir)
        .filter((name) => name.toLowerCase().endsWith('.md'))
        .sort();
    } catch {
      return [];
    }
    for (const file of files) {
      const full = join(inboxDir, file);
      let raw = '';
      try {
        raw = readFileSync(full, 'utf8');
      } catch {
        continue;
      }
      const lines = raw.split(/\r?\n/);
      lines.forEach((line, idx) => {
        const trimmed = line.trim();
        if (
          !trimmed ||
          trimmed.startsWith('#') ||
          trimmed.startsWith('---') ||
          trimmed.startsWith('<!--')
        ) {
          return;
        }
        const text = trimmed.replace(/^[-*]\s+/, '').trim();
        if (text.length < 4 || text.startsWith('- （')) return;
        const digest = createHash('sha256')
          .update(`${file}:${text}`, 'utf8')
          .digest('hex')
          .slice(0, 24);
        const metaKey = `memory_inbox_seen:${digest}`;
        const seen = this.db.prepare('SELECT value FROM system_meta WHERE key = ?').get(metaKey) as
          { value: string } | undefined;
        if (seen) return;
        const claim = this.upsertClaim({
          topic: 'fact',
          tier: 'pending',
          text,
          sourceQuote: text,
          sourceUri: `memory/inbox/${file}#L${idx + 1}`,
          actor: 'steward',
          reason: 'memory_inbox_ingest',
          nowIso,
        });
        withImmediateTx(this.db, () => {
          this.db
            .prepare(
              `INSERT INTO system_meta (key, value, updated_at) VALUES (?, ?, ?)
               ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
            )
            .run(metaKey, claim.id, nowIso);
        });
        created.push(claim);
      });
    }
    return created;
  }

  /** Promotes a confirmed inbox candidate from `pending` into durable `archival` memory. */
  confirmInboxClaim(claimId: string, nowIso = new Date().toISOString()): ClaimRow {
    const confirmed = withImmediateTx(this.db, () => {
      const claim = this.db.prepare('SELECT * FROM claims WHERE id = ?').get(claimId) as
        ClaimRow | undefined;
      if (!claim) throw new AiloraError('ERR_NOT_FOUND', `Claim "${claimId}" not found`);
      if (claim.tier !== 'pending') {
        throw new AiloraError('ERR_CONFLICT', 'This claim is not an inbox candidate');
      }
      this.db
        .prepare("UPDATE claims SET tier = 'archival', updated_at = ? WHERE id = ?")
        .run(nowIso, claimId);
      appendEventLog(this.db, {
        eventType: 'claim.updated',
        entityType: 'claim',
        entityId: claimId,
        payload: { claim_id: claimId, tier: 'archival', status: claim.status },
        createdAt: nowIso,
      });
      appendAuditLog(this.db, {
        actor: 'user',
        plane: 'steward',
        action: 'claim.inbox_confirmed',
        targetRef: claimId,
        metadata: { from_tier: 'pending' },
        timestamp: nowIso,
      });
      const updated = this.db.prepare('SELECT * FROM claims WHERE id = ?').get(claimId) as
        ClaimRow | undefined;
      if (!updated) throw new AiloraError('ERR_TX_INVARIANT', 'Missing claim after confirmation');
      return updated;
    });
    this.notifyClaimsChanged();
    return confirmed;
  }

  captureSpark(input: {
    readonly content: string;
    readonly sourceThreadId?: string | null | undefined;
    readonly sourceMessageId?: string | null | undefined;
    readonly nowIso?: string | undefined;
  }): SparkRow {
    const clean = input.content.trim();
    if (!clean) {
      throw new AiloraError('ERR_VALIDATION', 'Spark content cannot be empty');
    }
    const nowIso = input.nowIso ?? new Date().toISOString();
    const id = `spk_${randomUUID()}`;

    return withImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO sparks (
             id, content, source_thread_id, source_message_id, status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'captured', ?, ?)`,
        )
        .run(
          id,
          clean,
          input.sourceThreadId ?? null,
          input.sourceMessageId ?? null,
          nowIso,
          nowIso,
        );

      appendEventLog(this.db, {
        eventType: 'spark.updated',
        entityType: 'spark',
        entityId: id,
        payload: {
          spark_id: id,
          content: clean,
          status: 'captured',
        },
        createdAt: nowIso,
      });

      const created = this.db.prepare('SELECT * FROM sparks WHERE id = ?').get(id) as
        SparkRow | undefined;
      if (!created) throw new AiloraError('ERR_TX_INVARIANT', 'Missing spark after insert');
      return created;
    });
  }

  /**
   * Post-turn async Spark detector + verified factual claim extraction using `steward` scenario.
   */
  async processTurnAsync(input: {
    readonly traceId: string;
    readonly threadId: string;
    readonly messageId: string;
    readonly userText: string;
    readonly recentContextText?: string | undefined;
    readonly nowIso?: string | undefined;
  }): Promise<{
    readonly capturedSpark: SparkRow | null;
    readonly extractedClaims: readonly ClaimRow[];
  }> {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const trimmed = input.userText.trim();
    const sparkMatch = /^(?:\/spark\s+|记一下[:：\s]*)(.+)$/i.exec(trimmed);
    let capturedSpark: SparkRow | null = null;
    if (sparkMatch?.[1]) {
      capturedSpark = this.captureSpark({
        content: sparkMatch[1],
        sourceThreadId: input.threadId,
        sourceMessageId: input.messageId,
        nowIso,
      });
    }

    const isLowSignalTurn =
      trimmed.length < 8 ||
      /^(?:\/[a-z]+|你好|哈喽|早上?好|午安|晚安|在吗|试试|测试|好|好的|行|可以|先不设提醒|先不用|不用了|嗯|了解|明白|知道了|收到|谢谢|多谢|按等号.*|你怎么没反应.*|按钮没反应.*|ok|yes|no)[。.!！?？\s]*$/i.test(
        trimmed,
      );
    if (!this.gateway || isMemoryPaused(this.db) || isLowSignalTurn) {
      return { capturedSpark, extractedClaims: [] };
    }

    const promptText = input.recentContextText?.trim()
      ? `Recent context (read-only disambiguation):\n${input.recentContextText.trim()}\n\nCurrent utterance:\n${input.userText}`
      : input.userText;

    const gen = await this.gateway.generateText({
      tier: 'fast_cheap',
      scenario: 'steward',
      plane: 'steward',
      layer: 'attention',
      traceId: input.traceId,
      maxOutputTokens: 256,
      disableReasoning: true,
      system: [
        'Extract ONLY durable, self-contained long-term facts, preferences, explicit rules, or ongoing projects worth remembering weeks later.',
        'Write each claim in the SAME language as Current utterance as a complete, clear sentence with explicit subject.',
        'Ignore transient UI confirmations, greetings, temporary bug reports ("button does not work"), or ambiguous short fragments like "先不设提醒".',
        'Return STRICT JSON array: [{"topic":"preference|fact|person|group|rule|project","tier":"core|archival","text":"complete self-contained sentence","source_quote":"exact verbatim substring from Current utterance"}]. Return [] if none.',
      ].join(' '),
      prompt: promptText,
    });

    const cleanedJson = gen.text
      .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '')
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
      if (!Array.isArray(parsed)) return { capturedSpark, extractedClaims: [] };
      candidates = parsed as typeof candidates;
    } catch {
      return { capturedSpark, extractedClaims: [] };
    }

    const SECRET_LEAK_RE =
      /(?:sk-[a-zA-Z0-9_-]{10,}|ghp_[a-zA-Z0-9]{16,}|AIza[a-zA-Z0-9_-]{16,}|Bearer\s+[a-zA-Z0-9._-]{10,}|-----BEGIN\s+[A-Z ]*PRIVATE KEY-----|cred:\/\/[a-z0-9_-]+)/i;
    const TRANSIENT_NOISE_RE =
      /^(?:先不设提醒|先不用|不用了|好|好的|收到|谢谢|测试|按等号.*|你怎么没反应.*|按钮没反应.*)$/i;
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

      // Gate 1: Semantic length threshold (>=8, or >=4 for named persons)
      const minLen = item.topic === 'person' ? 4 : 8;
      if (cleanText.replace(/[\s，。！？,.!?]/g, '').length < minLen) continue;

      // Gate 2: Reject transient acknowledgements & ephemeral bug reports
      if (TRANSIENT_NOISE_RE.test(cleanText) || TRANSIENT_NOISE_RE.test(normalizedQuote)) continue;

      // Gate 3: Secret-redaction guard (never persist raw keys/tokens/handles into memory)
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
      const isDuplicate = existingActive.some((row) => {
        const prev = row.text.trim().toLowerCase();
        return (
          prev === lowered ||
          (prev.length >= 12 && (prev.includes(lowered) || lowered.includes(prev)))
        );
      });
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

    return { capturedSpark, extractedClaims };
  }
}
