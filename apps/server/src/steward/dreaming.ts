import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { appendAuditLog, withImmediateTx } from '../db/index.js';
import type { ModelGateway } from '../llm/index.js';
import { readAlignmentDocument, renderAlignmentDocument } from './alignment.js';
import type { ClaimRow } from './claims.js';

export type DreamStage = 'light' | 'rem';

export interface DreamRunResult {
  readonly runId: string;
  readonly stage: DreamStage;
  readonly status: 'completed' | 'skipped' | 'failed';
  readonly scannedCount: number;
  readonly promotedCount: number;
  readonly prunedCount: number;
  readonly reflectionsWritten: number;
  readonly reflectionPath?: string | undefined;
  readonly alignmentWritten?: boolean | undefined;
}

function writeAtomicReflection(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, content, 'utf8');
  renameSync(tmpPath, filePath);
}

function zonedParts(
  nowIso: string,
  timeZone: string | undefined,
): { readonly hour: number; readonly dateKey: string } {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone || 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hour12: false,
    }).formatToParts(new Date(nowIso));
    const get = (type: Intl.DateTimeFormatPartTypes) =>
      parts.find((p) => p.type === type)?.value ?? '';
    const hourRaw = Number.parseInt(get('hour'), 10);
    return {
      hour: hourRaw === 24 ? 0 : Number.isFinite(hourRaw) ? hourRaw : 0,
      dateKey: `${get('year')}-${get('month')}-${get('day')}`,
    };
  } catch {
    const d = new Date(nowIso);
    return {
      hour: d.getUTCHours(),
      dateKey: d.toISOString().slice(0, 10),
    };
  }
}

/** True during the local night window (23:00–07:00) when REM dreaming may run. */
export function isLocalNightWindow(nowIso: string, timeZone?: string): boolean {
  const hour = zonedParts(nowIso, timeZone).hour;
  return hour >= 23 || hour < 7;
}

/**
 * Night-of key (YYYY-MM-DD) used for once-per-night dreaming idempotency and reflection
 * filenames. Local hours before 07:00 belong to the previous calendar day's night, so a
 * REM run at 23:30 and a retry at 00:30 map to the same key and never double-run or
 * overwrite each other's reflection file.
 */
export function localDreamDateKey(nowIso: string, timeZone?: string): string {
  const { hour, dateKey } = zonedParts(nowIso, timeZone);
  if (hour < 7) {
    const d = new Date(`${dateKey}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 1);
    return d.toISOString().slice(0, 10);
  }
  return dateKey;
}

/** Deterministic SHA-256 of all inputs that affect dreaming generation (ADR-0070). */
function computeDreamingInputHash(input: {
  readonly mode: DreamStage;
  readonly activeClaims: readonly ClaimRow[];
  readonly alignmentBody: string;
}): string {
  const canonicalClaims = [...input.activeClaims]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((c) => ({
      id: c.id,
      topic: c.topic,
      tier: c.tier,
      text: c.text,
      // Hash promotion eligibility rather than raw salience so pure archival decay does not
      // invalidate Dreaming's differential cache unless promotion or top-N sample order changes.
      promotion_eligible: c.tier === 'archival' && c.salience >= 0.85,
      sensitivity: c.sensitivity,
      updated_at: c.updated_at,
    }));
  const sample = input.activeClaims.slice(0, 12);
  const alignmentSource = sample.filter((c) => c.topic === 'preference' || c.topic === 'rule');
  const alignmentInput = (alignmentSource.length > 0 ? alignmentSource : sample)
    .slice(0, 4)
    .map((c) => c.id);
  return createHash('sha256')
    .update(
      JSON.stringify({
        schema: 'ailora.dream-input.v2',
        mode: input.mode,
        claims: canonicalClaims,
        reflection_sample_ids: sample.map((c) => c.id),
        alignment_input_ids: alignmentInput,
        alignment_body: input.alignmentBody,
      }),
      'utf8',
    )
    .digest('hex');
}

/**
 * Sleep-time memory dreaming:
 * - `light` runs hourly/daily dedupe only (salience decay is owned solely by housekeeping).
 * - `rem` runs once per local night window: includes the archival→core promotion phase and
 *   writes inferred reflections/alignment.
 * - Input-hash differential skip (ADR-0070): when the same stage already completed/skipped
 *   with identical input, record status='skipped' without calling any LLM.
 * Legacy recorded `deep` rows remain readable in history; no separate dead stage is exposed.
 * Speculative cross-claim reflections are written strictly to `memory/reflections/*.md`
 * tagged `inferred`.
 */
export async function runMemoryDreaming(input: {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly gateway?: ModelGateway | undefined;
  readonly mode?: DreamStage | undefined;
  readonly nowIso?: string | undefined;
  readonly timeZone?: string | undefined;
  readonly traceId?: string | undefined;
}): Promise<DreamRunResult> {
  const mode: DreamStage = input.mode ?? 'light';
  const nowIso = input.nowIso ?? new Date().toISOString();
  const runId = `drm_${randomUUID().slice(0, 12)}`;

  const activeClaims = input.db
    .prepare("SELECT * FROM claims WHERE status = 'active' ORDER BY salience DESC, updated_at DESC")
    .all() as unknown as ClaimRow[];
  const alignmentBody = readAlignmentDocument(input.dataDir).body;
  const inputHash = computeDreamingInputHash({ mode, activeClaims, alignmentBody });

  const previousRun = input.db
    .prepare(
      `SELECT summary_json FROM memory_dream_runs
       WHERE stage = ? AND status IN ('completed', 'skipped')
       ORDER BY rowid DESC LIMIT 1`,
    )
    .get(mode) as { summary_json: string } | undefined;
  let previousHash: string | null = null;
  if (previousRun?.summary_json) {
    try {
      const parsed = JSON.parse(previousRun.summary_json) as { input_hash?: unknown };
      previousHash = typeof parsed.input_hash === 'string' ? parsed.input_hash : null;
    } catch {
      previousHash = null;
    }
  }

  if (previousHash === inputHash) {
    const skippedIso = nowIso;
    withImmediateTx(input.db, () => {
      input.db
        .prepare(
          `INSERT INTO memory_dream_runs (
             id, stage, status, scanned_count, promoted_count, pruned_count,
             reflections_written, summary_json, started_at, finished_at
           ) VALUES (?, ?, 'skipped', ?, 0, 0, 0, ?, ?, ?)`,
        )
        .run(
          runId,
          mode,
          activeClaims.length,
          JSON.stringify({
            mode,
            input_hash: inputHash,
            skipped_reason: 'input_unchanged',
          }),
          skippedIso,
          skippedIso,
        );
      appendAuditLog(input.db, {
        actor: 'system:dreaming',
        plane: 'steward',
        action: 'steward.memory.dreaming',
        targetRef: runId,
        metadata: {
          mode,
          status: 'skipped',
          skipped_reason: 'input_unchanged',
          scanned_count: activeClaims.length,
        },
        timestamp: skippedIso,
      });
    });
    return {
      runId,
      stage: mode,
      status: 'skipped',
      scannedCount: activeClaims.length,
      promotedCount: 0,
      prunedCount: 0,
      reflectionsWritten: 0,
    };
  }

  withImmediateTx(input.db, () => {
    input.db
      .prepare(
        `INSERT INTO memory_dream_runs (
           id, stage, status, scanned_count, promoted_count, pruned_count,
           reflections_written, summary_json, started_at
         ) VALUES (?, ?, 'running', 0, 0, 0, 0, '{}', ?)`,
      )
      .run(runId, mode, nowIso);
  });

  let scannedCount = 0;
  let promotedCount = 0;
  let prunedCount = 0;
  let reflectionsWritten = 0;
  let reflectionPath: string | undefined;
  let alignmentWritten = false;

  try {
    scannedCount = activeClaims.length;

    const counts = withImmediateTx(input.db, () => {
      let localPruned = 0;
      let localPromoted = 0;

      // Deduplicate exact lowered duplicates. Salience decay is intentionally NOT done here:
      // `runNightlyHousekeeping` is the single owner of archival salience decay.
      const seen = new Set<string>();
      for (const c of activeClaims) {
        const key = `${c.topic}:${c.text.trim().toLowerCase()}`;
        if (seen.has(key)) {
          input.db
            .prepare(
              "UPDATE claims SET status = 'superseded', invalid_at = ?, updated_at = ? WHERE id = ?",
            )
            .run(nowIso, nowIso, c.id);
          localPruned += 1;
        } else {
          seen.add(key);
        }
      }

      // REM stage: promote strong archival claims and cap core claims cleanly
      if (mode === 'rem') {
        const currentCoreCount = (
          input.db
            .prepare("SELECT COUNT(*) AS cnt FROM claims WHERE status = 'active' AND tier = 'core'")
            .get() as { cnt: number }
        ).cnt;

        if (currentCoreCount < 35) {
          const room = 35 - currentCoreCount;
          const promoCandidates = input.db
            .prepare(
              `SELECT id FROM claims
               WHERE status = 'active' AND tier = 'archival'
                 AND salience >= 0.85
                 AND topic IN ('fact', 'preference', 'rule', 'project')
               ORDER BY salience DESC, updated_at DESC
               LIMIT ?`,
            )
            .all(room) as Array<{ id: string }>;
          for (const row of promoCandidates) {
            input.db
              .prepare("UPDATE claims SET tier = 'core', updated_at = ? WHERE id = ?")
              .run(nowIso, row.id);
            localPromoted += 1;
          }
        }
      }

      return { localPruned, localPromoted };
    });

    prunedCount = counts.localPruned;
    promotedCount = counts.localPromoted;

    // REM stage: write inferred reflections isolated to memory/reflections/
    if (mode === 'rem' && activeClaims.length > 0) {
      const sample = activeClaims.slice(0, 12);
      const sourceBullets = sample.map((c) => `- [${c.topic}] ${c.text}`).join('\n');
      let reflectionBody = [
        '## 近期相处观察（推论）',
        '',
        ...sample.slice(0, 5).map((c) => `- 围绕「${c.topic}」留意的线索：${c.text}`),
      ].join('\n');

      if (input.gateway && input.gateway.isScenarioReady('steward')) {
        try {
          const gen = await input.gateway.generateText({
            tier: 'fast_cheap',
            scenario: 'steward',
            plane: 'steward',
            layer: 'steward',
            cacheKey: 'ailora:attention:dream:v1',
            traceId: input.traceId ?? `tr_dream_${runId}`,
            maxOutputTokens: 480,
            system: [
              'Synthesize 2-4 quiet, tentative observations across these user memory claims.',
              'Mark insights gently as observations, never fabricate new concrete facts or preferences.',
              'Write clean Markdown bullet points matching the primary language of the claims.',
            ].join(' '),
            prompt: sourceBullets,
          });
          const cleaned = gen.text.trim();
          if (cleaned.length >= 16) {
            reflectionBody = cleaned;
          }
        } catch {
          // Keep deterministic synthesis on LLM error
        }
      }

      const day = localDreamDateKey(nowIso, input.timeZone);
      const target = join(input.dataDir, 'memory', 'reflections', `${day}-dream.md`);
      const content = [
        '<!-- provenance: inferred -->',
        '---',
        'inferred: true',
        `dream_run_id: ${runId}`,
        `created_at: ${nowIso}`,
        '---',
        '',
        reflectionBody.trim(),
        '',
      ].join('\n');
      writeAtomicReflection(target, content);
      reflectionPath = target;
      reflectionsWritten = 1;

      // Alignment synthesis (`alignment.md` + bounded system_meta cache) guiding companion conduct cleanly
      const alignmentSource = sample.filter((c) => c.topic === 'preference' || c.topic === 'rule');
      let alignmentSummary = (alignmentSource.length > 0 ? alignmentSource : sample)
        .slice(0, 4)
        .map((c) => `- ${c.text}`)
        .join('\n');
      if (input.gateway && input.gateway.isScenarioReady('steward')) {
        try {
          const alignGen = await input.gateway.generateText({
            tier: 'fast_cheap',
            scenario: 'steward',
            plane: 'steward',
            layer: 'steward',
            cacheKey: 'ailora:attention:alignment:v1',
            traceId: input.traceId ?? `tr_align_${runId}`,
            maxOutputTokens: 280,
            system: [
              'Write a concise private relational alignment note (<= 380 chars) in Markdown bullets describing how to converse warmly and helpfully with this user:',
              'style, pacing, boundaries, and current focus.',
              'Base ONLY on provided verified claims. Never address the user directly or fabricate facts.',
            ].join(' '),
            prompt: sourceBullets,
          });
          const alignClean = alignGen.text.trim().slice(0, 600);
          if (alignClean.length >= 16) {
            alignmentSummary = alignClean;
          }
        } catch {
          // Keep deterministic preference bullets on gateway error
        }
      }
      if (alignmentSummary.trim()) {
        const alignTarget = join(input.dataDir, 'memory', 'reflections', 'alignment.md');
        const alignDoc = [
          '<!-- provenance: inferred -->',
          '---',
          'inferred: true',
          `updated_at: ${nowIso}`,
          '---',
          '',
          alignmentSummary.trim(),
          '',
        ].join('\n');
        writeAtomicReflection(alignTarget, alignDoc);

        // Versioned ALIGNMENT.md is the single source of truth (content + version). Only
        // write/snapshot when the inferred body actually changed so prompt prefix and diff
        // history stay stable.
        const rootTarget = join(input.dataDir, 'memory', 'ALIGNMENT.md');
        const existingAlignment = readAlignmentDocument(input.dataDir);
        let version = existingAlignment.exists ? existingAlignment.version : 1;
        const changed =
          !existingAlignment.exists || existingAlignment.body !== alignmentSummary.trim();
        if (changed) {
          if (existingAlignment.exists) {
            const previousBody = existingAlignment.content_md.trimEnd();
            withImmediateTx(input.db, () => {
              input.db
                .prepare(
                  `INSERT INTO config_snapshots (id, target_path, sha256, content_json, actor, reason, created_at)
                   VALUES (?, 'memory/ALIGNMENT.md', ?, ?, 'agent', 'dreaming_alignment', ?)`,
                )
                .run(
                  `snp_${randomUUID()}`,
                  createHash('sha256').update(previousBody, 'utf8').digest('hex'),
                  JSON.stringify({ content_md: previousBody }),
                  nowIso,
                );
            });
            version += 1;
          }
          const versioned = renderAlignmentDocument(alignmentSummary.trim(), version, nowIso);
          writeAtomicReflection(rootTarget, versioned);
          const dreamDir = join(input.dataDir, 'memory', 'dreams');
          mkdirSync(dreamDir, { recursive: true });
          const dreamFile = join(dreamDir, `${day}.md`);
          writeAtomicReflection(
            dreamFile,
            [
              `# Dream ${day}`,
              '',
              `_inferred · run ${runId}_`,
              '',
              alignmentSummary.trim(),
              '',
            ].join('\n'),
          );
        }
        alignmentWritten = true;
      }
    }

    const finishedIso = new Date().toISOString();
    withImmediateTx(input.db, () => {
      input.db
        .prepare(
          `UPDATE memory_dream_runs
           SET status = 'completed',
               scanned_count = ?,
               promoted_count = ?,
               pruned_count = ?,
               reflections_written = ?,
               summary_json = ?,
               finished_at = ?
           WHERE id = ?`,
        )
        .run(
          scannedCount,
          promotedCount,
          prunedCount,
          reflectionsWritten,
          JSON.stringify({ mode, input_hash: inputHash }),
          finishedIso,
          runId,
        );

      appendAuditLog(input.db, {
        actor: 'system:dreaming',
        plane: 'steward',
        action: 'steward.memory.dreaming',
        targetRef: runId,
        metadata: {
          mode,
          scanned_count: scannedCount,
          promoted_count: promotedCount,
          pruned_count: prunedCount,
          reflections_written: reflectionsWritten,
        },
        timestamp: finishedIso,
      });
    });

    return {
      runId,
      stage: mode,
      status: 'completed',
      scannedCount,
      promotedCount,
      prunedCount,
      reflectionsWritten,
      ...(reflectionPath ? { reflectionPath } : {}),
      ...(alignmentWritten ? { alignmentWritten } : {}),
    };
  } catch (err) {
    const finishedIso = new Date().toISOString();
    withImmediateTx(input.db, () => {
      input.db
        .prepare(
          `UPDATE memory_dream_runs
           SET status = 'failed', summary_json = ?, finished_at = ?
           WHERE id = ?`,
        )
        .run(
          JSON.stringify({
            error: err instanceof Error ? err.message.slice(0, 300) : 'dream failed',
          }),
          finishedIso,
          runId,
        );
    });
    throw err;
  }
}
