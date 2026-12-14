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

/**
 * Sleep-time memory dreaming (`light` -> `deep` -> `rem`):
 * silently maintains salience balance, promotes/demotes archival/core claims, and writes
 * speculative cross-claim reflections strictly to `memory/reflections/*.md` tagged `inferred`.
 */
export async function runMemoryDreaming(input: {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly gateway?: ModelGateway | undefined;
  readonly mode?: DreamStage | undefined;
  readonly nowIso?: string | undefined;
  readonly traceId?: string | undefined;
}): Promise<DreamRunResult> {
  const mode: DreamStage = input.mode ?? 'light';
  const nowIso = input.nowIso ?? new Date().toISOString();
  const nowMs = Date.parse(nowIso) || Date.now();
  const staleArchivalCutoff = new Date(nowMs - 14 * 24 * 60 * 60 * 1000).toISOString();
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

      // Light stage: decay stale low-touch archival claims & deduplicate exact lowered duplicates
      const decayRes = input.db
        .prepare(
          `UPDATE claims
           SET salience = MAX(0.05, ROUND(salience * 0.94, 4)), updated_at = ?
           WHERE status = 'active' AND tier = 'archival' AND last_accessed_at < ?`,
        )
        .run(nowIso, staleArchivalCutoff);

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

      return { localPruned, localPromoted, decayed: Number(decayRes.changes) };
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

      const day = nowIso.slice(0, 10);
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
          JSON.stringify({ decayed: counts.decayed, mode }),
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
