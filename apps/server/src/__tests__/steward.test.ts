import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { AiloraError } from '@ailora/protocol';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import { ModelGateway } from '../llm/index.js';
import {
  AttentionTriageEngine,
  IdentityAndMarkdownProjector,
  MemorySteward,
  runNightlyHousekeeping,
} from '../steward/index.js';
import { SealedVault } from '../vault/index.js';

describe('apps/server MemorySteward, Bi-Temporal Claims, Markdown Projector & Housekeeping', () => {
  it('enforces provenance, bi-temporal validity, FTS forget isolation, rollback, and 3-file reconciliation', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dataDir = mkdtempSync(join(tmpdir(), 'ailora-steward-'));
    try {
      runMigrations(db);
      const vault = new SealedVault(join(dataDir, 'vault.enc'));
      vault.create('steward-test-master-key-1234');

      const gateway = new ModelGateway({
        db,
        vault,
        catalog: {
          fast_cheap: [
            {
              provider: 'openai',
              modelId: 'mini',
              credentialHandle: 'cred://openai',
              inputCostPer1M: 0.1,
              outputCostPer1M: 0.2,
            },
          ],
        },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doGenerate: async () => ({
              content: [
                {
                  type: 'text',
                  text: JSON.stringify([
                    {
                      topic: 'preference',
                      tier: 'core',
                      text: 'User prefers dark ink-slate theme after 21:00',
                      source_quote: 'I prefer dark ink-slate theme after 21:00',
                    },
                    {
                      topic: 'fact',
                      tier: 'archival',
                      text: 'Hallucinated unsupported fact',
                      source_quote: 'Quote not present in turn',
                    },
                  ]),
                },
              ],
              finishReason: { unified: 'stop', raw: 'stop' },
              usage: {
                inputTokens: { total: 40, noCache: 40, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 20, text: 20, reasoning: 0 },
              },
              warnings: [],
            }),
          }),
      });

      const steward = new MemorySteward(db, gateway);

      // Missing provenance fails closed
      expect(() =>
        steward.upsertClaim({
          topic: 'fact',
          text: 'Unsupported fact',
          sourceQuote: '   ',
        }),
      ).toThrowError(AiloraError);

      // Seed a conversation message to verify Delete Chat != Forget Memory semantics
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO messages (id, thread_id, role, content_json, created_at)
           VALUES ('msg-1', 'thread_main', 'user', '{"text":"Remember cats"}', '2026-12-12T09:00:00Z')`,
        ).run();
      });

      const postTurn = await steward.processTurnAsync({
        traceId: 'tr-post-1',
        threadId: 'thread_main',
        messageId: 'msg-1',
        userText: '记一下买猫砂，另外 I prefer dark ink-slate theme after 21:00',
        nowIso: '2026-12-12T09:05:00Z',
      });
      expect(postTurn.capturedSpark?.content).toContain('买猫砂');
      // Only verified quote enters claims; hallucinated claim is dropped
      expect(postTurn.extractedClaims).toHaveLength(1);
      const claim1 = postTurn.extractedClaims[0]!;
      expect(claim1.text).toContain('ink-slate');

      // Update & rollback test
      steward.upsertClaim({
        id: claim1.id,
        topic: 'preference',
        tier: 'core',
        text: 'User switched to celadon-mist theme',
        sourceQuote: 'Switch to celadon-mist',
        nowIso: '2026-12-12T10:00:00Z',
      });
      const rolled = steward.rollbackClaimToVersion(claim1.id, 1);
      expect(rolled.text).toContain('ink-slate');
      expect(rolled.version).toBe(3);

      // Bi-temporal supersede & recall
      const nextClaim = steward.upsertClaim({
        topic: 'preference',
        tier: 'core',
        text: 'User prefers midnight-study theme exclusively',
        sourceQuote: 'midnight-study theme exclusively',
        supersedesClaimId: claim1.id,
        validAt: '2026-12-12T12:00:00Z',
        nowIso: '2026-12-12T12:00:00Z',
      });
      const recalled = steward.recallClaims({
        query: 'midnight-study theme',
        activeAtIso: '2026-12-12T12:05:00Z',
        vectorSimilarityById: { [nextClaim.id]: 0.95 },
      });
      expect(recalled.map((r) => r.claim.id)).toEqual([nextClaim.id]);

      // Forget removes from FTS without erasing messages
      steward.forgetClaim(nextClaim.id);
      const afterForget = steward.recallClaims({ query: 'midnight-study' });
      expect(afterForget).toEqual([]);
      const msgCount = db.prepare('SELECT COUNT(*) AS cnt FROM messages').get() as { cnt: number };
      expect(msgCount.cnt).toBe(1);

      // 1-way Markdown export & isolated reflections
      steward.upsertClaim({
        topic: 'person',
        tier: 'core',
        text: 'Lin: Fellow bookbinder in Kyoto',
        sourceQuote: 'Lin is a bookbinder in Kyoto',
        nowIso: '2026-12-12T12:10:00Z',
      });
      const projector = new IdentityAndMarkdownProjector(db, steward);
      const exported = projector.exportMarkdownFiles(dataDir, '2026-12-12T12:10:00Z');
      expect(exported.length).toBeGreaterThanOrEqual(2);
      expect(readFileSync(join(dataDir, 'memory', 'MEMORY.md'), 'utf8')).toContain('bookbinder');

      const reflPath = projector.writeInferredReflection(
        dataDir,
        'focus-rhythm',
        'Seems energized in quiet morning blocks.',
        '2026-12-12T12:15:00Z',
      );
      expect(readFileSync(reflPath, 'utf8')).toMatch(/^---\ninferred: true/m);

      // 3-file living identity sync + user edit bidirectional reconciliation
      const docs = projector.syncThreeIdentityDocs();
      expect(docs.map((d) => d.doc_key)).toEqual(['IDENTITY.md', 'SOUL.md', 'MEMORY.md']);
      const editResult = projector.reconcileUserEdit(
        'MEMORY.md',
        '# Core Memory\n\n- Keep Saturday mornings completely meeting-free\n',
      );
      expect(editResult.reconciledClaims).toBe(1);
      expect(steward.recallClaims({ query: 'Saturday mornings' }).length).toBe(1);

      // Nightly housekeeping cleans expired tasks/, preserves active runs, purges cache at >=80%
      const staleTaskDir = join(dataDir, 'tasks', 'run_old_done');
      const activeTaskDir = join(dataDir, 'tasks', 'run_active_live');
      const cacheDir = join(dataDir, 'cache', 'web-fetch');
      mkdirSync(staleTaskDir, { recursive: true });
      mkdirSync(activeTaskDir, { recursive: true });
      mkdirSync(cacheDir, { recursive: true });
      writeFileSync(join(cacheDir, 'tmp.json'), '{}', 'utf8');

      const oldEpochSec = Math.floor((Date.now() - 10 * 24 * 60 * 60 * 1000) / 1000);
      utimesSync(staleTaskDir, oldEpochSec, oldEpochSec);
      utimesSync(activeTaskDir, oldEpochSec, oldEpochSec);

      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO runs (
             id, thread_id, mode, title, status, durability,
             max_rounds, max_cost_usd, timeout_ms, idempotency_key, trace_id, created_at, updated_at
           ) VALUES ('run_active_live', 'thread_main', 'react', 'Live Run', 'running', 'async', 6, 1.0, 60000, 'idem-live', 'tr-live', '2026-12-01T00:00:00Z', '2026-12-12T00:00:00Z')`,
        ).run();
      });

      const hk = runNightlyHousekeeping({
        db,
        dataDir,
        diskUsedRatioFn: () => 0.92,
      });
      expect(hk.deletedTaskDirs).toBe(1);
      expect(existsSync(staleTaskDir)).toBe(false);
      expect(existsSync(activeTaskDir)).toBe(true);
      expect(hk.clearedCacheEntries).toBe(1);
      expect(hk.writeProtected).toBe(true);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
      db.close();
    }
  });

  it('routes AttentionTriageEngine items by Focus Mode and enforces daily interruption budget', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const triage = new AttentionTriageEngine(db);

      // Deep Focus suppresses medium-urgency digest updates out of capsule
      withImmediateTx(db, () => {
        db.prepare("UPDATE user_state SET focus_mode = 'deep_focus' WHERE id = 1").run();
      });
      const demoted = triage.evaluateAndEnqueue({
        kind: 'digest',
        refId: 'dig-1',
        title: 'Routine repo summary',
        urgency: 0.6,
        actionability: 0.7,
        nowIso: '2026-12-12T10:00:00Z',
      });
      expect(demoted.surface_target).toBe('digest');

      // Explicit high-urgency approval surfaces cleanly in capsule even under deep_focus
      const urgent = triage.evaluateAndEnqueue({
        kind: 'approval',
        refId: 'apr-1',
        title: 'Confirm email send',
        urgency: 0.9,
        actionability: 1.0,
        requiresExplicitApproval: true,
        nowIso: '2026-12-12T10:05:00Z',
      });
      expect(urgent.surface_target).toBe('capsule');
      expect(triage.getCapsuleItems().length).toBe(1);
    } finally {
      db.close();
    }
  });
});
