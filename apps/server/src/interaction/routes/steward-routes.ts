import { Hono } from 'hono';
import { z } from 'zod';
import { summarizeRouteMetrics } from '../../orchestrator/index.js';
import {
  createTrashExpiryReminders,
  getEntropyMetrics,
  HandoffStore,
  loadCharacterState,
  resolveUserTimeZone,
  runNightlyHousekeeping,
  SkillSteward,
  listStewardJobs,
  withStewardJob,
} from '../../steward/index.js';
import { type HonoEnv, type InteractionRouteDeps } from './shared.js';

export function registerStewardRoutes(app: Hono<HonoEnv>, deps: InteractionRouteDeps): void {
  const workspaceDataDir = deps.workspaceDataDir;
  app.get('/api/steward/jobs', (c) => {
    const rawLimit = Number.parseInt(c.req.query('limit') ?? '50', 10);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, rawLimit)) : 50;
    const items = listStewardJobs(deps.db, { limit });
    return c.json({ items });
  });

  app.post('/api/steward/housekeeping', async (c) => {
    let rawBody: Record<string, unknown> = {};
    try {
      rawBody = (await c.req.json()) as Record<string, unknown>;
    } catch {
      rawBody = {};
    }
    const opts = z.object({ dry_run: z.boolean().optional() }).strict().parse(rawBody);
    const nowIso = new Date().toISOString();
    const housekeepingJob = await withStewardJob(
      deps.db,
      {
        jobType: 'housekeeping',
        dryRun: opts.dry_run === true,
        leaseMs: 15 * 60 * 1000,
        nowMs: Date.parse(nowIso),
      },
      () =>
        runNightlyHousekeeping({
          db: deps.db,
          dataDir: workspaceDataDir,
          dryRun: opts.dry_run === true,
        }),
    );
    const report = housekeepingJob.result;
    if (!report) {
      return c.json(
        { ok: false, skipped_reason: housekeepingJob.skippedReason ?? 'lease_held' },
        409,
      );
    }
    if (!report.dryRun) {
      deps.projector.syncIdentityDocs({
        displayName: loadCharacterState(deps.db).character.display_name,
      });
      const reminderJob = await withStewardJob(
        deps.db,
        {
          jobType: 'trash_reminders',
          leaseMs: 10 * 60 * 1000,
          nowMs: Date.parse(nowIso),
        },
        () =>
          createTrashExpiryReminders({
            db: deps.db,
            gate: deps.attentionGate,
            threadId: 'thread_main',
          }),
      );
      try {
        deps.projector.exportMarkdownFiles(
          workspaceDataDir,
          new Date().toISOString(),
          resolveUserTimeZone(deps.db),
        );
      } catch {
        // Hourly safety-net export will retry.
      }
      void reminderJob;
      deps.wsHub.flushPendingEvents();
    }
    return c.json({ ok: true, report });
  });

  app.get('/api/steward/route-metrics', (c) => {
    return c.json(summarizeRouteMetrics(deps.db));
  });

  app.get('/api/steward/entropy', (c) => {
    return c.json(getEntropyMetrics(deps.db, workspaceDataDir));
  });

  app.get('/api/steward/handoffs', (c) => {
    const threadId = c.req.query('thread_id') ?? 'thread_main';
    const items = new HandoffStore(deps.db).listForThread(threadId).map((item) => ({
      id: item.id,
      run_id: item.run_id,
      parent_run_id: item.parent_run_id,
      thread_id: item.thread_id,
      title: item.title,
      status: item.status,
      presentation_text: item.presentation_text,
      content_hash: item.content_hash,
      acceptance: item.acceptance,
      freshness_json: item.freshness_json,
      suggested_delivery: item.suggested_delivery,
      decision: item.decision,
      delivery_status: item.delivery_status,
      decided_at: item.decided_at,
      delivered_at: item.delivered_at,
      created_at: item.created_at,
      updated_at: item.updated_at,
    }));
    return c.json({ items });
  });

  app.get('/api/skills', (c) => {
    // Compatibility shim over plugin components; GET never writes registry state.
    const steward = new SkillSteward(deps.db, undefined);
    return c.json({ items: steward.list() });
  });

  app.post('/api/skills/audit', async (c) => {
    const nowIso = new Date().toISOString();
    const steward = new SkillSteward(deps.db);
    const job = await withStewardJob(
      deps.db,
      {
        jobType: 'skill_audit',
        leaseMs: 10 * 60 * 1000,
        nowMs: Date.parse(nowIso),
      },
      () => steward.audit(workspaceDataDir, nowIso),
    );
    if (!job.result) {
      return c.json({ ok: false, skipped_reason: job.skippedReason ?? 'lease_held' }, 409);
    }
    return c.json(job.result);
  });
}
