import { describe, expect, it } from 'vitest';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import type { ModelGateway } from '../llm/index.js';
import {
  MAX_CONTEXT_EPISODES,
  ThreadCompactor,
  computeEpisodeHash,
  getLatestEpisode,
  listThreadEpisodes,
  loadContextRawMessages,
  loadPinnedFacts,
  loadRawMessagesAfterBoundary,
  parseEpisodeSummaryJson,
  renderPinnedFactsForPrompt,
  syncPinnedFactsForThread,
} from '../steward/index.js';
import { projectHistoryForModel } from '../interaction/context-masking.js';
import { recallMessages } from '../interaction/message-recall.js';

const THREAD_ID = 'thread_main';
const EARLY_MSG_ID = 'msg_000';
const HUGE_MSG_ID = 'msg_000';
const HUGETAIL = 'HUGETAIL_END_SENTINEL';
const FINAL_SENTINEL = 'CONTINUITY_END_SENTINEL';
const EARLY_CONSTRAINT =
  '记住：所有报告不要使用红色，必须保留原始引用，并且每条结论标注来源；参考《灯下三篇》，日期 2026-01-15，收藏 lib_early001，目标 gol_early001，应用 brd_early001。';

function isoAtTurn(turn: number): string {
  const base = Date.parse('2026-01-15T08:00:00.000Z');
  return new Date(base + turn * 60_000).toISOString();
}

function insertMessage(
  db: ReturnType<typeof openAiloraDatabase>,
  input: {
    readonly id: string;
    readonly role: 'user' | 'ailora';
    readonly text: string;
    readonly turn: number;
  },
): void {
  db.prepare(
    'INSERT INTO messages (id, thread_id, role, content_json, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(
    input.id,
    THREAD_ID,
    input.role,
    JSON.stringify({ text: input.text }),
    isoAtTurn(input.turn),
  );
}

describe('ADR-0070 200-turn long-session context harness', () => {
  it('compacts by high-water pressure without losing tail/constraints or mutating immutable episodes', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const nowIso = isoAtTurn(0);
      db.prepare(
        `INSERT INTO claims (
           id, topic, tier, text, salience, sensitivity, source_message_id, source_quote,
           source_uri, supersedes_claim_id, version, status, valid_at, invalid_at,
           last_accessed_at, created_at, updated_at
         ) VALUES ('clm_early_constraint', 'rule', 'core', ?, 0.99, 'normal', NULL, ?, NULL, NULL, 1, 'active', ?, NULL, ?, ?, ?)`,
      ).run(
        '用户要求所有报告不要使用红色，必须保留原始引用，并且每条结论标注来源',
        EARLY_CONSTRAINT,
        nowIso,
        nowIso,
        nowIso,
        nowIso,
      );
      db.prepare(
        `INSERT INTO routines (
           id, title, cron_expr, sop_id, config_json, misfire_policy, enabled,
           next_run_at, last_run_at, last_status, created_at, thread_id, goal_id,
           paused_by, resume_enabled, source_text, source_message_id
         ) VALUES ('rtn_early_rule', '保留原始引用', '0 8 * * *', NULL, ?, 'run_once', 1,
           ?, NULL, NULL, ?, ?, NULL, NULL, NULL, ?, NULL)`,
      ).run(
        JSON.stringify({ kind: 'agent', intent: '整理报告时保留原始引用' }),
        nowIso,
        nowIso,
        THREAD_ID,
        '整理报告时保留原始引用，不要使用红色。',
      );

      const compactor = new ThreadCompactor(db, {
        isTierReady: () => false,
      } as unknown as ModelGateway);
      const contextWindow = 65_536;
      let compactionCount = 0;
      const prematureCompactions: string[] = [];
      const finalHashes = new Map<string, string>();

      for (let turn = 0; turn < 220; turn += 1) {
        const id = `msg_${String(turn).padStart(3, '0')}`;
        let text: string;
        if (turn === 0) {
          text = `${EARLY_CONSTRAINT}\n${'报告细节内容。'.repeat(5200)}\n最终结论尾标记：${HUGETAIL}`;
        } else if (turn === 219) {
          text = `最后一条消息，保持连续性：${FINAL_SENTINEL}`;
        } else {
          const roleHints = turn % 4 === 0 ? '决定采用青瓷方案' : '继续讨论日常细节';
          text = `第 ${turn} 轮对话：${roleHints}，记录编号 ${String(turn).padStart(3, '0')}，补充说明${'细'.repeat(800)}。`;
        }
        insertMessage(db, {
          id,
          role: turn % 2 === 0 ? 'user' : 'ailora',
          text,
          turn,
        });
        if (turn === 0) {
          // Bind the thread-local constraint claim to its originating message in this thread (ADR-0116 C7).
          db.prepare(
            "UPDATE claims SET source_message_id = ? WHERE id = 'clm_early_constraint'",
          ).run(id);
        }

        const assessment = compactor.assessThreadBudget(THREAD_ID, {
          contextWindow,
          baseTokens: 0,
        });
        if (assessment.pressureRatio < 0.7 && assessment.shouldCompactSoft) {
          prematureCompactions.push(`turn=${turn} ratio=${assessment.pressureRatio}`);
        }
        if (assessment.shouldCompactSoft) {
          const beforeCount = (
            db
              .prepare('SELECT COUNT(*) AS cnt FROM thread_episodes WHERE thread_id = ?')
              .get(THREAD_ID) as { cnt: number }
          ).cnt;
          const result = await compactor.compactThread({
            threadId: THREAD_ID,
            traceId: `tr_longrun_${turn}`,
            contextWindow,
            baseTokens: 0,
            nowIso: isoAtTurn(turn + 1),
          });
          if (!result.compacted) {
            const rawCount = Number(
              (
                db
                  .prepare('SELECT COUNT(*) AS cnt FROM messages WHERE thread_id = ?')
                  .get(THREAD_ID) as { cnt: number }
              ).cnt,
            );
            expect(rawCount).toBeLessThan(10);
            continue;
          }
          compactionCount += 1;
          const after = compactor.assessThreadBudget(THREAD_ID, {
            contextWindow,
            baseTokens: 0,
          });
          expect(after.shouldCompactHard).toBe(false);
          expect(after.pressureRatio).toBeLessThan(0.75);

          const episodesAfter = listThreadEpisodes(db, THREAD_ID, 500);
          expect(episodesAfter.length).toBe(beforeCount + 1);
          const newest = episodesAfter[0];
          expect(newest).toBeDefined();
          if (newest) {
            const created = {
              id: newest.id,
              thread_id: newest.thread_id,
              seq: newest.seq,
              from_message_id: newest.from_message_id,
              to_message_id: newest.to_message_id,
              from_rowid: newest.from_rowid,
              to_rowid: newest.to_rowid,
              summary_md: newest.summary_md,
              summary_json: newest.summary_json,
              entities_json: newest.entities_json,
              source: newest.source,
              created_at: newest.created_at,
            };
            expect(newest.episode_hash).toBe(computeEpisodeHash(created));
            // The newest message is never the compacted boundary; the recent window stays raw.
            expect(newest.to_rowid).toBeLessThan(
              Number(
                (
                  db
                    .prepare('SELECT MAX(rowid) AS max_rowid FROM messages WHERE thread_id = ?')
                    .get(THREAD_ID) as { max_rowid: number }
                ).max_rowid,
              ),
            );
            finalHashes.set(newest.id, newest.episode_hash);
          }
        }
      }

      expect(prematureCompactions).toEqual([]);
      expect(compactionCount).toBeGreaterThanOrEqual(2);
      expect(
        (
          db.prepare('SELECT COUNT(*) AS cnt FROM messages WHERE thread_id = ?').get(THREAD_ID) as {
            cnt: number;
          }
        ).cnt,
      ).toBe(220);
      expect(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'thread_summaries'",
          )
          .get(),
      ).toBeUndefined();

      // Every persisted episode is immutable and its hash still matches its canonical content.
      const allEpisodes = listThreadEpisodes(db, THREAD_ID, 500);
      expect(allEpisodes.length).toBe(compactionCount);
      for (const episode of allEpisodes) {
        expect(computeEpisodeHash(episode)).toBe(episode.episode_hash);
        if (finalHashes.has(episode.id)) {
          expect(finalHashes.get(episode.id)).toBe(episode.episode_hash);
        }
        expect(() =>
          db.prepare("UPDATE thread_episodes SET summary_md = 'x' WHERE id = ?").run(episode.id),
        ).toThrow(/append-only/i);
      }

      // Latest episode coverage reaches the last compacted row, and every coverage is non-empty.
      const latest = getLatestEpisode(db, THREAD_ID);
      expect(latest).not.toBeNull();
      if (latest) {
        const coverage = parseEpisodeSummaryJson(latest.summary_json)?.coverage;
        expect(coverage?.to_rowid).toBe(latest.to_rowid);
        expect(latest.to_rowid).toBeGreaterThan(0);
      }

      // Early message is outside the projected raw window (not resent verbatim) yet survives
      // in both the authoritative pinned reference and the immutable episode summaries.
      const rawProjected = loadContextRawMessages(db, THREAD_ID, latest);
      expect(rawProjected.map((row) => row.id)).not.toContain(EARLY_MSG_ID);
      expect(rawProjected.map((row) => row.id)).not.toContain(HUGE_MSG_ID);
      expect(rawProjected.map((row) => row.id)).toContain('msg_219');

      const pinnedText = renderPinnedFactsForPrompt(loadPinnedFacts(db, THREAD_ID, isoAtTurn(221)));
      expect(pinnedText).toContain('不要使用红色');
      expect(pinnedText).toContain('保留原始引用');

      // Huge >28k-char message is chunked rather than head-truncated; early constraints and
      // entities remain in the immutable episode archive even after later compactions.
      const allEpisodeText = allEpisodes.map((episode) => episode.summary_md).join('\n');
      expect(allEpisodeText).toContain('不要使用红色');
      expect(allEpisodeText).toContain('《灯下三篇》');
      expect(allEpisodeText).toContain(HUGETAIL);
      const recentEpisodeText = allEpisodes
        .slice(0, MAX_CONTEXT_EPISODES)
        .map((episode) => episode.summary_md)
        .join('\n');
      expect(recentEpisodeText.length).toBeGreaterThan(0);

      const finalRawText = rawProjected
        .map((row) => (JSON.parse(row.content_json) as { text?: string }).text ?? '')
        .join('\n');
      expect(finalRawText).toContain(FINAL_SENTINEL);

      const projection = `${pinnedText}\n${allEpisodeText}\n${finalRawText}`;
      const checks = [
        '不要使用红色',
        '必须保留原始引用',
        '每条结论标注来源',
        '《灯下三篇》',
        '2026-01-15',
        'lib_early001',
        'gol_early001',
        'brd_early001',
        HUGETAIL,
        FINAL_SENTINEL,
      ];
      const passed = checks.filter((needle) => projection.includes(needle));
      expect(passed).toHaveLength(10);

      // Pinned refs are hydrated live from the authoritative rows only (no copies).
      syncPinnedFactsForThread(db, THREAD_ID, isoAtTurn(221));
      db.prepare(
        "UPDATE claims SET text = '用户改口：可以使用红色，但仍须保留原始引用' WHERE id = 'clm_early_constraint'",
      ).run();
      const updatedPinned = renderPinnedFactsForPrompt(
        loadPinnedFacts(db, THREAD_ID, isoAtTurn(221)),
      );
      expect(updatedPinned).toContain('用户改口：可以使用红色');

      // Observation masking projects historical large content without mutating the DB row.
      const hugeRow = db
        .prepare('SELECT content_json FROM messages WHERE id = ?')
        .get(HUGE_MSG_ID) as { content_json: string };
      const hugeText = (JSON.parse(hugeRow.content_json) as { text: string }).text;
      const history = Array.from({ length: 10 }, (_, idx) => ({
        messageId: idx === 0 ? HUGE_MSG_ID : `m_${idx}`,
        role: 'user' as const,
        text: idx === 0 ? hugeText : `短消息 ${idx}`,
      }));
      const projected = projectHistoryForModel(history, { keepRecent: 3 });
      expect(projected[0]?.masked).toBe(true);
      expect(projected[0]?.text).toContain(`message_id="${HUGE_MSG_ID}"`);
      const afterMaskRow = db
        .prepare('SELECT content_json FROM messages WHERE id = ?')
        .get(HUGE_MSG_ID) as { content_json: string };
      expect(afterMaskRow.content_json).toBe(hugeRow.content_json);
      const normalizedHuge = hugeText.replace(/\s+/g, ' ').trim();
      const recalled = recallMessages({
        db,
        threadId: THREAD_ID,
        timeZone: 'UTC',
        messageId: HUGE_MSG_ID,
        limit: 1,
        maxTextChars: 100_000,
      });
      expect(recalled[0]?.text).toBe(`${normalizedHuge.slice(0, 32_000)}…`);
      expect(recalled[0]?.text.length).toBe(32_001);

      // Boundary helper still covers all rows when explicitly starting from origin.
      expect(
        loadRawMessagesAfterBoundary(db, THREAD_ID, { kind: 'start' }).some(
          (row) => row.id === EARLY_MSG_ID,
        ),
      ).toBe(true);
    } finally {
      db.close();
    }
  });
});
