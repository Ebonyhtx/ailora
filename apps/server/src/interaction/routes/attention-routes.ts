import { Hono } from 'hono';
import { z } from 'zod';
import { getLatestLookCandidates } from '../../steward/index.js';
import { parseJsonRequest, type HonoEnv, type InteractionRouteDeps } from './shared.js';

const DismissProgressSchema = z
  .object({
    thread_id: z.string().min(1).max(128).optional(),
  })
  .strict();

const DismissAttentionSchema = z.union([
  z.object({ id: z.string().min(1).max(128) }).strict(),
  z.object({ all: z.literal(true) }).strict(),
]);

export function readAttentionCapsulePayload(deps: InteractionRouteDeps) {
  const state = deps.db
    .prepare('SELECT timezone, locale, memory_paused FROM user_state WHERE id = 1')
    .get() as
    | {
        timezone: string;
        locale: string;
        memory_paused: number;
      }
    | undefined;
  const pendingApprovals = deps.db
    .prepare(
      `SELECT id, run_id, card_message_id, idempotency_key, connector, destination, use_case,
                impact_summary, script_preview, scope, risk_tier, status, expires_at, consumed_at,
                granted_by_device_id, decided_at, created_at, checkpoint_id, spend_fingerprint,
                dismissed_at, dismissed_by_device_id, reissued_from_approval_id
         FROM approvals WHERE status = 'pending' ORDER BY created_at DESC LIMIT 20`,
    )
    .all();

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
  return {
    user_state: state,
    capsule_items: withoutCardBacked(deps.attentionGate.getCapsuleItems()),
    digest_items: withoutCardBacked(deps.attentionGate.getDigestItems()),
    look_candidates: getLatestLookCandidates(deps.db),
    pending_approvals: pendingApprovals,
  };
}

export function registerAttentionRoutes(app: Hono<HonoEnv>, deps: InteractionRouteDeps): void {
  app.get('/api/attention/capsule', (c) => {
    return c.json(readAttentionCapsulePayload(deps));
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

  app.post('/api/attention/dismiss', async (c) => {
    const body = await parseJsonRequest(c, DismissAttentionSchema);
    const result = deps.attentionGate.dismissUnread('id' in body ? { id: body.id } : { all: true });
    if (result.dismissed > 0) deps.wsHub.flushPendingEvents();
    return c.json({ ok: true, dismissed: result.dismissed, dismissed_ids: result.dismissed_ids });
  });

  app.post('/api/progress/dismiss', async (c) => {
    const body = await parseJsonRequest(c, DismissProgressSchema);
    const snapshot = deps.progress?.dismissNeedsAttention(body.thread_id);
    return c.json({ ok: true, progress: snapshot ?? null });
  });
}
