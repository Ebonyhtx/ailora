import { Hono } from 'hono';
import { z } from 'zod';
import { FocusModeSchema } from '@ailora/protocol';
import { appendEventLog, withImmediateTx } from '../../db/index.js';
import { getLatestLookCandidates, resolveEffectiveDailyLimit } from '../../steward/index.js';
import { parseJsonRequest, type HonoEnv, type InteractionRouteDeps } from './shared.js';

const FocusUpdateSchema = z
  .object({
    focus_mode: FocusModeSchema,
  })
  .strict();

export function registerAttentionRoutes(app: Hono<HonoEnv>, deps: InteractionRouteDeps): void {
  app.get('/api/attention/capsule', (c) => {
    const state = deps.db
      .prepare(
        'SELECT focus_mode, interruption_budget_daily, interrupts_today FROM user_state WHERE id = 1',
      )
      .get() as
      | {
          focus_mode: string;
          interruption_budget_daily: number;
          interrupts_today: number;
        }
      | undefined;
    const pendingApprovals = deps.db
      .prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at DESC LIMIT 20")
      .all();
    const sparksCount = deps.db
      .prepare("SELECT COUNT(*) AS cnt FROM sparks WHERE status = 'captured'")
      .get() as { cnt: number };
    const effectiveDailyLimit = resolveEffectiveDailyLimit(deps.db, {
      ...(deps.dataDir ? { dataDir: deps.dataDir } : {}),
    });

    // Rows tied to a request card/reminder are already rendered in the 请示 ledger; keep a
    // single surface instead of duplicating them as non-interactive capsule/digest bullets.
    const withoutCardBacked = (items: ReturnType<typeof deps.attentionGate.getCapsuleItems>) =>
      items.filter(
        (item) =>
          !(
            typeof item.dedupe_key === 'string' &&
            (item.dedupe_key.startsWith('worker_card:') ||
              item.dedupe_key.startsWith('trash_reminder:'))
          ),
      );
    return c.json({
      user_state: state ? { ...state, interruption_budget_daily: effectiveDailyLimit } : state,
      capsule_items: withoutCardBacked(deps.attentionGate.getCapsuleItems()),
      digest_items: withoutCardBacked(deps.attentionGate.getDigestItems()),
      look_candidates: getLatestLookCandidates(deps.db),
      pending_approvals: pendingApprovals,
      unreviewed_sparks_count: sparksCount.cnt,
    });
  });

  app.get('/api/attention/digest', (c) => {
    const items = deps.attentionGate
      .getDigestItems()
      .filter(
        (item) =>
          !(
            typeof item.dedupe_key === 'string' &&
            (item.dedupe_key.startsWith('worker_card:') ||
              item.dedupe_key.startsWith('trash_reminder:'))
          ),
      );
    return c.json({
      items,
      generated_at: new Date().toISOString(),
      delivery_note: 'Non-urgent updates wait here until you open the panel; they never push.',
    });
  });

  app.get('/api/attention/look-candidates', (c) => {
    return c.json({ latest: getLatestLookCandidates(deps.db) });
  });

  app.patch('/api/focus-mode', async (c) => {
    const body = await parseJsonRequest(c, FocusUpdateSchema);
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      deps.db
        .prepare('UPDATE user_state SET focus_mode = ?, updated_at = ? WHERE id = 1')
        .run(body.focus_mode, nowIso);
      appendEventLog(deps.db, {
        eventType: 'focus.updated',
        entityType: 'user_state',
        entityId: '1',
        payload: { focus_mode: body.focus_mode },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json({ focus_mode: body.focus_mode, updated_at: nowIso });
  });

  app.post('/api/attention/:id/feedback', async (c) => {
    const body = await parseJsonRequest(
      c,
      z.object({ feedback: z.enum(['accepted', 'ignored', 'snoozed']) }).strict(),
    );
    const updated = deps.attentionGate.recordFeedback(c.req.param('id'), body.feedback);
    return c.json(updated);
  });
}
