import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { appendAuditLog, withImmediateTx } from '../db/index.js';
import type { ModelGateway } from '../llm/index.js';
import type { ClaimRow } from './claims.js';

export type DreamStage = 'light' | 'deep' | 'rem';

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

/**
 * Sleep-time memory dreaming:
 * - `light` runs hourly/daily dedupe only (salience decay is owned solely by housekeeping).
 * - `rem` runs once per local night window: includes the promotion phase and writes inferred
 *   reflections/alignment.
 * - `deep` is an internal/manual promotion-only stage (aliased by REM's promotion phase).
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
    const activeClaims = input.db
      .prepare(
        "SELECT * FROM claims WHERE status = 'active' ORDER BY salience DESC, updated_at DESC",
      )
      .all() as unknown as ClaimRow[];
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
          input.db.prepare('DELETE FROM claims_fts WHERE claim_id = ?').run(c.id);
          localPruned += 1;
        } else {
          seen.add(key);
        }
      }

      // Deep / REM stage: promote strong archival claims and cap core claims cleanly
      if (mode === 'deep' || mode === 'rem') {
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
            layer: 'attention',
            cacheKey: 'ailora:attention:dream:v1',
            traceId: input.traceId ?? `tr_dream_${runId}`,
            disableReasoning: true,
            maxOutputTokens: 480,
            system: [
              'Synthesize 2-4 quiet, tentative observations across these user memory claims.',
              'Mark insights gently as observations, never fabricate new concrete facts or preferences.',
              'Write clean Markdown bullet points matching the primary language of the claims.',
            ].join(' '),
            prompt: sourceBullets,
          });
          const cleaned = gen.text.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '').trim();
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
            layer: 'attention',
            cacheKey: 'ailora:attention:alignment:v1',
            traceId: input.traceId ?? `tr_align_${runId}`,
            disableReasoning: true,
            maxOutputTokens: 280,
            system: [
              'Write a concise private relational alignment note (<= 380 chars) in Markdown bullets describing how to converse warmly and helpfully with this user:',
              'style, pacing, boundaries, and current focus.',
              'Base ONLY on provided verified claims. Never address the user directly or fabricate facts.',
            ].join(' '),
            prompt: sourceBullets,
          });
          const alignClean = alignGen.text
            .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '')
            .trim()
            .slice(0, 600);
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

        // Versioned ALIGNMENT.md: only write/snapshot when content actually changed so
        // prompt prefix and diff history stay stable.
        const rootTarget = join(input.dataDir, 'memory', 'ALIGNMENT.md');
        const previousBody = existsSync(rootTarget)
          ? readFileSync(rootTarget, 'utf8').trimEnd()
          : '';
        const nextBody = [
          '<!-- provenance: inferred; 可以查看和修正，不会变成刻板印象 -->',
          '---',
          'inferred: true',
          `version: __VERSION__`,
          `updated_at: ${nowIso}`,
          '---',
          '',
          alignmentSummary.trim(),
          '',
        ].join('\n');
        let version = 1;
        try {
          const vRow = input.db
            .prepare("SELECT value FROM system_meta WHERE key = 'alignment_version'")
            .get() as { value: string } | undefined;
          if (vRow) version = Math.max(1, Number(vRow.value) || 1);
        } catch {
          version = 1;
        }
        const changed =
          previousBody !== '' && !previousBody.includes(alignmentSummary.trim())
            ? true
            : previousBody === '';
        if (changed) {
          if (previousBody) {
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
          const versioned = nextBody.replace('__VERSION__', String(version));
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
        withImmediateTx(input.db, () => {
          input.db
            .prepare(
              `INSERT INTO system_meta (key, value, updated_at)
               VALUES ('alignment_synthesis_v1', ?, ?)
               ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
            )
            .run(alignmentSummary.trim(), nowIso);
          input.db
            .prepare(
              `INSERT INTO system_meta (key, value, updated_at)
               VALUES ('alignment_version', ?, ?)
               ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
            )
            .run(String(version), nowIso);
        });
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
          JSON.stringify({ mode }),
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
