import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Script, createContext } from 'node:vm';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import {
  BrowserBridgeServerFrameSchema,
  PostThreadMessageAcceptedSchema,
  REMINDER_INBOX_PRIORITY,
  WsServerFrameSchema,
  type BrowserBridgeServerFrame,
  type ThreadInboxItem,
  type WsServerFrame,
} from '@ailora/protocol';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import {
  claimNextPendingBatch,
  countPendingByThread,
  drainPendingForStep,
  enqueueInboxItem,
  listThreadInbox,
  markInboxItemFailed,
  markInboxItemsProcessed,
  recoverStaleProcessingItems,
} from '../db/thread-inbox-store.js';
import { ThreadInboxCoordinator } from '../interaction/thread-inbox-coordinator.js';
import { registerThreadsRoutes } from '../interaction/routes/threads-routes.js';
import type { HonoEnv, InteractionRouteDeps } from '../interaction/routes/shared.js';
import { resolveTurnControl } from '../interaction/turn-control.js';
import { RealtimeWsHub, type WsSendSink } from '../interaction/ws-hub.js';
import { BrowserExtensionBridge } from '../orchestrator/browser-extension-bridge.js';

function createMigratedDb() {
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  return db;
}

function createWsCapture(wsHub: RealtimeWsHub) {
  const frames: WsServerFrame[] = [];
  const sink: WsSendSink = {
    readyState: 1,
    send(raw: string) {
      const parsed = WsServerFrameSchema.parse(JSON.parse(raw));
      frames.push(parsed);
    },
  };
  wsHub.addClient(sink);
  return { frames, sink };
}

describe('ADR-0123 WS-D: thread_inbox store, ThreadInboxCoordinator, HTTP 202, WS frames & sidepanel 202', () => {
  it('enforces priority DESC ordering (REMINDER_INBOX_PRIORITY=100 jumps ahead), idempotent dedupe, step-boundary drain, and stale recovery', () => {
    const db = createMigratedDb();
    try {
      const u1 = enqueueInboxItem(db, {
        threadId: 'thread_main',
        kind: 'user_message',
        senderRole: 'user',
        clientMessageId: 'mut_u1_0001',
        payload: { text: 'first user message' },
        priority: 0,
        nowIso: '2026-12-31T10:00:00.000Z',
      });
      expect(u1.deduplicated).toBe(false);
      expect(u1.item.priority).toBe(0);

      // Idempotent client_message_id replay returns the exact existing row without duplicating.
      const u1Dup = enqueueInboxItem(db, {
        threadId: 'thread_main',
        kind: 'user_message',
        senderRole: 'user',
        clientMessageId: 'mut_u1_0001',
        payload: { text: 'first user message' },
        priority: 0,
        nowIso: '2026-12-31T10:00:00.500Z',
      });
      expect(u1Dup.deduplicated).toBe(true);
      expect(u1Dup.item.id).toBe(u1.item.id);

      const u2 = enqueueInboxItem(db, {
        threadId: 'thread_main',
        kind: 'subagent_message',
        senderRole: 'subagent',
        senderId: 'research-1',
        dedupeKey: 'submsg:1',
        payload: { text: 'subagent report' },
        priority: 0,
        nowIso: '2026-12-31T10:00:01.000Z',
      });
      expect(u2.deduplicated).toBe(false);

      // Dedupe by dedupe_key.
      const u2Dup = enqueueInboxItem(db, {
        threadId: 'thread_main',
        kind: 'subagent_message',
        senderRole: 'subagent',
        dedupeKey: 'submsg:1',
        payload: { text: 'subagent report' },
        priority: 0,
        nowIso: '2026-12-31T10:00:01.200Z',
      });
      expect(u2Dup.deduplicated).toBe(true);
      expect(u2Dup.item.id).toBe(u2.item.id);

      // Explicit reminder enqueued LAST with REMINDER_INBOX_PRIORITY (100) MUST jump to front!
      const reminder = enqueueInboxItem(db, {
        threadId: 'thread_main',
        kind: 'routine_event',
        senderRole: 'routine',
        dedupeKey: 'reminder:noon',
        payload: { title: '吃药提醒' },
        priority: REMINDER_INBOX_PRIORITY,
        nowIso: '2026-12-31T10:00:02.000Z',
      });
      expect(reminder.deduplicated).toBe(false);
      expect(reminder.item.priority).toBe(100);
      expect(countPendingByThread(db, 'thread_main')).toBe(3);

      const claimed = claimNextPendingBatch(db, 'thread_main', 'claimer_a', 10);
      expect(claimed.map((item) => item.id)).toEqual([reminder.item.id, u1.item.id, u2.item.id]);
      expect(claimed.every((item) => item.status === 'processing')).toBe(true);
      expect(countPendingByThread(db, 'thread_main')).toBe(0);

      // Newly arrived items during active turn: high-priority reminder jumps ahead in drainPendingForStep!
      const u3 = enqueueInboxItem(db, {
        threadId: 'thread_main',
        kind: 'user_message',
        senderRole: 'user',
        clientMessageId: 'mut_u3_0003',
        payload: { text: 'follow-up question' },
        priority: 0,
        nowIso: '2026-12-31T10:00:03.000Z',
      });
      const urgentReminder = enqueueInboxItem(db, {
        threadId: 'thread_main',
        kind: 'routine_event',
        senderRole: 'routine',
        dedupeKey: 'reminder:meeting',
        payload: { title: '开会提醒' },
        priority: REMINDER_INBOX_PRIORITY,
        nowIso: '2026-12-31T10:00:04.000Z',
      });

      const drained = drainPendingForStep(db, 'thread_main', 'claimer_a');
      expect(drained.map((item) => item.id)).toEqual([urgentReminder.item.id, u3.item.id]);

      // Mark first batch processed, one item failed, and recover stale processing items.
      expect(markInboxItemsProcessed(db, [reminder.item.id, u1.item.id])).toBe(2);
      expect(markInboxItemFailed(db, u2.item.id, 'transient upstream timeout')).toBe(true);

      // `urgentReminder` and `u3` remain in `processing` held by `claimer_a`.
      const recovered = recoverStaleProcessingItems(db, 'claimer_a');
      expect(recovered.recoveredCount).toBe(2);
      expect(recovered.items.every((item) => item.status === 'pending')).toBe(true);
      expect(countPendingByThread(db, 'thread_main')).toBe(2);

      const allItems = listThreadInbox(db, 'thread_main');
      expect(allItems.length).toBe(5);
    } finally {
      db.close();
    }
  });

  it('runs single-active ThreadInboxCoordinator turns without aborting rapid bursts, injects priority-100 reminders at step boundary, and supports explicit Stop + cascade hook', async () => {
    const db = createMigratedDb();
    try {
      const wsHub = new RealtimeWsHub(db);
      const { frames } = createWsCapture(wsHub);

      let releaseStep1!: () => void;
      const step1Gate = new Promise<void>((resolvePromise) => {
        releaseStep1 = resolvePromise;
      });
      let turnStartedResolve!: () => void;
      const turnStarted = new Promise<void>((resolvePromise) => {
        turnStartedResolve = resolvePromise;
      });

      let turnExecutions = 0;
      const initialBatches: Array<readonly ThreadInboxItem[]> = [];
      const stepDrainedBatches: Array<readonly ThreadInboxItem[]> = [];
      const abortObserved: boolean[] = [];

      const coordinator = new ThreadInboxCoordinator({
        db,
        wsHub,
        onExecuteTurn: async (_threadId, initialBatch, ctx) => {
          turnExecutions += 1;
          initialBatches.push(initialBatch);
          turnStartedResolve();
          await step1Gate;
          abortObserved.push(ctx.signal.aborted);
          const drained = ctx.drainStepInbox();
          stepDrainedBatches.push(drained);
        },
      });

      const first = coordinator.enqueue({
        threadId: 'thread_main',
        kind: 'user_message',
        senderRole: 'user',
        clientMessageId: 'mut_burst_1',
        payload: { text: 'msg 1' },
      });
      expect(first.activeTurn).toBe(false);
      await turnStarted;
      expect(coordinator.isThreadActive('thread_main')).toBe(true);

      // Rapid burst + high-priority reminder while turn 1 is mid-step: NEVER aborts turn 1!
      const second = coordinator.enqueue({
        threadId: 'thread_main',
        kind: 'user_message',
        senderRole: 'user',
        clientMessageId: 'mut_burst_2',
        payload: { text: 'msg 2' },
        nowIso: '2026-12-31T10:01:00.000Z',
      });
      const urgentReminder = coordinator.enqueue({
        threadId: 'thread_main',
        kind: 'routine_event',
        senderRole: 'routine',
        dedupeKey: 'reminder:burst_priority',
        priority: REMINDER_INBOX_PRIORITY,
        payload: { title: '急事提醒' },
        nowIso: '2026-12-31T10:01:01.000Z',
      });
      expect(second.activeTurn).toBe(true);
      expect(urgentReminder.activeTurn).toBe(true);

      releaseStep1();
      await coordinator.waitForThreadIdle('thread_main');

      expect(turnExecutions).toBe(1);
      expect(abortObserved).toEqual([false]);
      expect(initialBatches[0]?.map((i) => i.id)).toEqual([first.item.id]);
      // Priority 100 reminder MUST jump ahead of msg 2 in step-boundary drain!
      expect(stepDrainedBatches[0]?.map((i) => i.id)).toEqual([
        urgentReminder.item.id,
        second.item.id,
      ]);
      expect(countPendingByThread(db, 'thread_main')).toBe(0);
      expect(listThreadInbox(db, 'thread_main').every((item) => item.status === 'processed')).toBe(
        true,
      );

      // WS hub emitted inbox.updated frames and event_log captured inbox.enqueued/inbox.updated.
      expect(frames.some((f) => f.kind === 'inbox.updated')).toBe(true);
      expect(
        frames.some((f) => f.kind === 'event' && f.event.event_type === 'inbox.enqueued'),
      ).toBe(true);

      // Test explicit stopThread aborting AbortController + invoking cascade hook.
      let stopTurnStartedResolve!: () => void;
      const stopTurnStarted = new Promise<void>((resolvePromise) => {
        stopTurnStartedResolve = resolvePromise;
      });
      const cascadeCalls: Array<{ threadId: string; reason?: string | undefined }> = [];
      let abortedInsideTurn = false;

      const stopCoordinator = new ThreadInboxCoordinator({
        db,
        wsHub,
        onCascadeStopThread: async (threadId, reason) => {
          cascadeCalls.push({ threadId, reason });
        },
        onExecuteTurn: async (_threadId, _batch, ctx) => {
          stopTurnStartedResolve();
          await new Promise<void>((resolvePromise) => {
            if (ctx.signal.aborted) {
              abortedInsideTurn = true;
              resolvePromise();
              return;
            }
            ctx.signal.addEventListener(
              'abort',
              () => {
                abortedInsideTurn = true;
                resolvePromise();
              },
              { once: true },
            );
          });
        },
      });

      stopCoordinator.enqueue({
        threadId: 'thread_main',
        kind: 'user_message',
        senderRole: 'user',
        clientMessageId: 'mut_stop_test_1',
        payload: { text: 'long running turn' },
      });
      await stopTurnStarted;

      const stopRes = await stopCoordinator.stopThread('thread_main', {
        cascade: true,
        reason: 'user_stopped',
      });
      await stopCoordinator.waitForThreadIdle('thread_main');

      expect(stopRes).toEqual({ stopped: true, cascaded: true });
      expect(abortedInsideTurn).toBe(true);
      expect(cascadeCalls).toEqual([{ threadId: 'thread_main', reason: 'user_stopped' }]);
    } finally {
      db.close();
    }
  });

  it('returns HTTP 202 Accepted & 200 dedupe from POST /api/threads/:id/messages, stops on /stop & POST /stop, cascades on DELETE /api/threads/:id, removes /run shortcut, and emits WS subagent frames', async () => {
    const db = createMigratedDb();
    try {
      const wsHub = new RealtimeWsHub(db);
      const { frames } = createWsCapture(wsHub);
      const cascadeStops: Array<{ threadId: string; reason?: string | undefined }> = [];

      let releaseTurn!: () => void;
      const turnGate = new Promise<void>((resolvePromise) => {
        releaseTurn = resolvePromise;
      });
      let turnStartedResolve!: () => void;
      const turnStarted = new Promise<void>((resolvePromise) => {
        turnStartedResolve = resolvePromise;
      });
      let turnCount = 0;
      let drainedIds: string[] = [];
      let turnAborted = false;

      const coordinator = new ThreadInboxCoordinator({
        db,
        wsHub,
        onCascadeStopThread: (threadId, reason) => {
          cascadeStops.push({ threadId, reason });
        },
        onExecuteTurn: async (_threadId, _batch, ctx) => {
          turnCount += 1;
          turnStartedResolve();
          await Promise.race([
            turnGate,
            new Promise<void>((resolvePromise) => {
              ctx.signal.addEventListener(
                'abort',
                () => {
                  turnAborted = true;
                  resolvePromise();
                },
                { once: true },
              );
            }),
          ]);
          if (!ctx.signal.aborted) {
            drainedIds = ctx.drainStepInbox().map((item) => item.id);
          }
        },
      });

      const app = new Hono<HonoEnv>();
      app.use('*', async (c, next) => {
        c.set('traceId', 'tr_test_async');
        c.set('session', {
          deviceId: 'dev_test',
          platform: 'web',
          role: 'owner',
        } as unknown as HonoEnv['Variables']['session']);
        await next();
      });

      const routerStopSpy = vi.fn(() => ({ stopped: false, streamId: null }));
      const mockDeps = {
        db,
        wsHub,
        inboxCoordinator: coordinator,
        router: {
          getActiveStreamSnapshot: () => null,
          stopThreadGeneration: routerStopSpy,
          handleUserTurn: vi.fn(),
        },
      } as unknown as InteractionRouteDeps;

      registerThreadsRoutes(app, mockDeps);

      // 1. First POST returns 202 Accepted IMMEDIATELY (before slow LLM turn resolves!).
      const res1 = await app.request('http://localhost/api/threads/thread_main/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          text: '你好，先帮我查一份资料',
          client_mutation_id: 'mut_http_202_0001',
        }),
      });
      expect(res1.status).toBe(202);
      const body1 = PostThreadMessageAcceptedSchema.parse(await res1.json());
      expect(body1.accepted).toBe(true);
      expect(body1.deduplicated).toBe(false);
      expect(body1.thread_id).toBe('thread_main');
      await turnStarted;

      // 2. Replaying same client_mutation_id returns HTTP 200 dedupe with identical IDs!
      const res1Dup = await app.request('http://localhost/api/threads/thread_main/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          text: '你好，先帮我查一份资料',
          client_mutation_id: 'mut_http_202_0001',
        }),
      });
      expect(res1Dup.status).toBe(200);
      const body1Dup = PostThreadMessageAcceptedSchema.parse(await res1Dup.json());
      expect(body1Dup.deduplicated).toBe(true);
      expect(body1Dup.message_id).toBe(body1.message_id);
      expect(body1Dup.inbox_item_id).toBe(body1.inbox_item_id);

      // 3. Follow-up message while turn 1 is active returns 202 with active_turn: true, NO abort!
      const res2 = await app.request('http://localhost/api/threads/thread_main/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          text: '顺便把去年数据也带上',
          client_mutation_id: 'mut_http_202_0002',
        }),
      });
      expect(res2.status).toBe(202);
      const body2 = PostThreadMessageAcceptedSchema.parse(await res2.json());
      expect(body2.active_turn).toBe(true);
      expect(turnAborted).toBe(false);

      releaseTurn();
      await coordinator.waitForThreadIdle('thread_main');
      expect(turnCount).toBe(1);
      expect(drainedIds).toEqual([body2.inbox_item_id]);

      // 4. Explicit /stop via POST /messages aborts active turn + invokes cascade hook.
      let secondTurnReadyResolve!: () => void;
      const secondTurnReady = new Promise<void>((resolvePromise) => {
        secondTurnReadyResolve = resolvePromise;
      });
      let secondAborted = false;
      const stopApp = new Hono<HonoEnv>();
      stopApp.use('*', async (c, next) => {
        c.set('traceId', 'tr_test_stop');
        c.set('session', { deviceId: 'dev_test' } as unknown as HonoEnv['Variables']['session']);
        await next();
      });
      const coordinator2 = new ThreadInboxCoordinator({
        db,
        wsHub,
        onCascadeStopThread: (threadId, reason) => {
          cascadeStops.push({ threadId, reason });
        },
        onExecuteTurn: async (_threadId, _batch, ctx) => {
          secondTurnReadyResolve();
          await new Promise<void>((resolvePromise) => {
            ctx.signal.addEventListener(
              'abort',
              () => {
                secondAborted = true;
                resolvePromise();
              },
              { once: true },
            );
          });
        },
      });
      registerThreadsRoutes(stopApp, {
        ...mockDeps,
        inboxCoordinator: coordinator2,
      } as unknown as InteractionRouteDeps);

      const startRes = await stopApp.request('http://localhost/api/threads/thread_main/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '开始长任务', client_mutation_id: 'mut_http_stop_001' }),
      });
      expect(startRes.status).toBe(202);
      await secondTurnReady;

      const slashStopRes = await stopApp.request(
        'http://localhost/api/threads/thread_main/messages',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: '/stop', client_mutation_id: 'mut_http_stop_002' }),
        },
      );
      expect(slashStopRes.status).toBe(200);
      await coordinator2.waitForThreadIdle('thread_main');
      expect(secondAborted).toBe(true);
      expect(cascadeStops).toContainEqual({ threadId: 'thread_main', reason: 'user_stopped' });

      // 5. DELETE /api/threads/:id triggers cascade stop before deleting the branch thread.
      const createBranchRes = await stopApp.request('http://localhost/api/threads', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: '临时支线' }),
      });
      expect(createBranchRes.status).toBe(201);
      const branch = (await createBranchRes.json()) as { id: string };

      const delRes = await stopApp.request(`http://localhost/api/threads/${branch.id}`, {
        method: 'DELETE',
      });
      expect(delRes.status).toBe(200);
      expect(cascadeStops).toContainEqual({ threadId: branch.id, reason: 'thread_deleted' });

      // 6. Legacy `/run` shortcut is removed from resolveTurnControl.
      expect(resolveTurnControl('/run build dashboard')).toEqual({ kind: 'direct' });
      expect(resolveTurnControl('normal prompt', true)).toEqual({ kind: 'direct' });
      expect(resolveTurnControl('/stop')).toEqual({ kind: 'stop' });
      expect(resolveTurnControl('/cancel')).toEqual({ kind: 'stop' });
      expect(resolveTurnControl('/pause')).toEqual({ kind: 'pause' });

      // 7. RealtimeWsHub emits schema-valid subagent.status (with lane & error_summary) & subagent.message frames.
      wsHub.emitSubagentStatus({
        threadId: 'thread_main',
        runId: 'run_sub_cron_1',
        subagentName: 'digest-bot',
        template: 'research',
        lane: 'cron',
        status: 'failed',
        activeCount: 0,
        errorSummary: 'Upstream rate limit exceeded',
      });
      wsHub.emitSubagentMessage({
        threadId: 'thread_main',
        runId: 'run_sub_cron_1',
        messageId: 'amsg_1',
        subagentName: 'digest-bot',
        fromRole: 'subagent',
        toRole: 'main',
        messageKind: 'error',
        summaryPreview: 'Could not reach source endpoint',
      });

      const statusFrame = frames.find((f) => f.kind === 'subagent.status');
      expect(statusFrame).toMatchObject({
        kind: 'subagent.status',
        run_id: 'run_sub_cron_1',
        template: 'research',
        lane: 'cron',
        status: 'failed',
        error_summary: 'Upstream rate limit exceeded',
      });
      const msgFrame = frames.find((f) => f.kind === 'subagent.message');
      expect(msgFrame).toMatchObject({
        kind: 'subagent.message',
        run_id: 'run_sub_cron_1',
        message_id: 'amsg_1',
        from_role: 'subagent',
        to_role: 'main',
        message_kind: 'error',
      });
    } finally {
      db.close();
    }
  });

  it('keeps Chrome extension sidepanel streaming open after async 202 bridge_chat_ack until chat.delta(done: true)', async () => {
    // 1. Server BrowserExtensionBridge sends schema-valid async chat_ack + chat_event frames.
    const db = createMigratedDb();
    try {
      const bridge = new BrowserExtensionBridge(db);
      const paired = bridge.createPairingToken('Sidepanel Async Test');
      const sentBridgeFrames: BrowserBridgeServerFrame[] = [];
      const conn = bridge.attachConnection(paired.id, (frame) => {
        sentBridgeFrames.push(BrowserBridgeServerFrameSchema.parse(frame));
      });
      expect(conn).toBeTruthy();

      expect(
        bridge.sendChatAcceptedAck(
          paired.id,
          {
            threadId: 'thread_main',
            requestId: 'req_async_sp_1',
            userMessageId: 'msg_srv_u1',
          },
          conn,
        ),
      ).toBe(true);
      expect(
        bridge.sendChatEvent(
          paired.id,
          {
            kind: 'chat.delta',
            stream_id: 'str_sp_1',
            thread_id: 'thread_main',
            chunk_seq: 0,
            text: '正在整理要点…',
            done: false,
          },
          conn,
        ),
      ).toBe(true);

      expect(sentBridgeFrames.some((f) => f.type === 'chat_ack')).toBe(true);
      expect(sentBridgeFrames.some((f) => f.type === 'chat_event')).toBe(true);
    } finally {
      db.close();
    }

    // 2. Execute real `extensions/ailora-browser/sidepanel.js` in an isolated VM harness to prove
    //    `bridge_chat_ack` NEVER sets `state.streaming.done = true` or cuts off streaming replies!
    const sidepanelSrc = readFileSync(
      resolve(process.cwd(), '../../extensions/ailora-browser/sidepanel.js'),
      'utf8',
    );

    class FakeElement {
      id = '';
      className = '';
      hidden = false;
      disabled = false;
      value = '';
      placeholder = '';
      scrollHeight = 100;
      scrollTop = 0;
      clientHeight = 100;
      parentNode: FakeElement | null = null;
      children: FakeElement[] = [];
      dataset: Record<string, string> = {};
      style: Record<string, string> = {};
      attrs: Record<string, string> = {};
      listeners = new Map<string, Array<(evt?: unknown) => void>>();
      classList = {
        add: (...cls: string[]) => {
          const next = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const c of cls) next.add(c);
          this.className = [...next].join(' ');
        },
      };
      private _text = '';

      constructor(public readonly tagName: string) {}

      get textContent(): string {
        if (this.children.length === 0) return this._text;
        return this._text + this.children.map((c) => c.textContent).join('');
      }
      set textContent(val: string) {
        this._text = String(val ?? '');
        this.children = [];
      }
      appendChild(child: FakeElement): FakeElement {
        child.parentNode = this;
        this.children.push(child);
        return child;
      }
      remove(): void {
        if (!this.parentNode) return;
        this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
        this.parentNode = null;
      }
      setAttribute(name: string, val: string): void {
        this.attrs[name] = String(val);
      }
      getAttribute(name: string): string | null {
        return this.attrs[name] ?? null;
      }
      addEventListener(type: string, fn: (evt?: unknown) => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      focus(): void {}
      requestSubmit(): void {
        for (const fn of this.listeners.get('submit') ?? []) {
          fn({ preventDefault() {} });
        }
      }
    }

    const elementsById = new Map<string, FakeElement>();
    const getById = (id: string): FakeElement => {
      let el = elementsById.get(id);
      if (!el) {
        el = new FakeElement(id === 'chatInput' ? 'textarea' : 'div');
        el.id = id;
        elementsById.set(id, el);
      }
      return el;
    };

    const runtimeListeners: Array<(msg: unknown) => void> = [];
    const sentRuntimeMessages: Array<Record<string, unknown>> = [];

    const sandbox = {
      console,
      URL,
      Date,
      Math,
      setTimeout: (fn: () => void) => {
        // Keep timers controllable via manual flush instead of running uncontrollably.
        pendingTimers.push(fn);
        return pendingTimers.length;
      },
      clearTimeout: () => {},
      window: { confirm: () => true },
      document: {
        documentElement: { dataset: {}, lang: 'zh-CN' },
        getElementById: getById,
        querySelectorAll: () => [],
        createElement: (tag: string) => new FakeElement(tag),
        createTextNode: (text: string) => {
          const n = new FakeElement('#text');
          n.textContent = text;
          return n;
        },
      },
      chrome: {
        storage: {
          local: {
            get: async () => ({ pairingToken: 'brg_test_token', activeThreadId: 'thread_main' }),
            set: async () => undefined,
          },
        },
        tabs: {
          query: async () => [],
          onActivated: { addListener: () => {} },
          onUpdated: { addListener: () => {} },
        },
        runtime: {
          onMessage: {
            addListener: (fn: (msg: unknown) => void) => runtimeListeners.push(fn),
          },
          sendMessage: async (msg: Record<string, unknown>) => {
            sentRuntimeMessages.push(msg);
            if (msg['type'] === 'status') {
              return {
                ok: true,
                connected: true,
                hasToken: true,
                autoConnect: true,
                companionEnabled: true,
                appOrigin: 'http://127.0.0.1:8080',
                bridgeUrl: 'ws://127.0.0.1:8080/browser-bridge',
                grantedOrigins: {},
                neverShareHosts: [],
              };
            }
            return { ok: true };
          },
        },
      },
    };

    const pendingTimers: Array<() => void> = [];
    const ctx = createContext(sandbox);
    // Expose `state` cleanly for direct assertions by appending an internal hook to the VM script.
    const script = new Script(
      `${sidepanelSrc}\nglobalThis.__TEST_EXPORTS__ = { state, sendChatText, handleRuntimeBroadcast };`,
      { filename: 'sidepanel.js' },
    );
    script.runInContext(ctx);
    await new Promise((r) => setTimeout(r, 10));

    const exportsObj = (
      ctx as unknown as {
        __TEST_EXPORTS__: {
          state: {
            streaming: { streamId: string | null; text: string; done?: boolean } | null;
            messages: Array<{ id: string; role: string; text: string }>;
            pendingSendsByRequestId: Record<string, unknown>;
          };
          sendChatText: (text: string) => Promise<boolean>;
          handleRuntimeBroadcast: (msg: Record<string, unknown>) => void;
        };
      }
    ).__TEST_EXPORTS__;

    // Step 1: User sends message from sidepanel.
    const sentOk = await exportsObj.sendChatText('请分点总结这个页面');
    expect(sentOk).toBe(true);
    const chatSendMsg = sentRuntimeMessages.find((m) => m['type'] === 'chat_send');
    expect(chatSendMsg).toBeTruthy();
    const reqId = String(chatSendMsg?.['requestId']);
    expect(exportsObj.state.streaming).toEqual({ streamId: null, text: '', done: false });

    // Step 2: Server immediately emits async 202 `bridge_chat_ack` (BEFORE streaming finishes!).
    exportsObj.handleRuntimeBroadcast({
      type: 'bridge_chat_ack',
      request_id: reqId,
      thread_id: 'thread_main',
      user_message_id: 'msg_persisted_u1',
    });

    // CRITICAL INVARIANT: `bridge_chat_ack` MUST NOT set `state.streaming.done = true`!
    expect(exportsObj.state.streaming).not.toBeNull();
    expect(exportsObj.state.streaming?.done).not.toBe(true);
    expect(exportsObj.state.pendingSendsByRequestId[reqId]).toBeUndefined();
    expect(exportsObj.state.messages.some((m) => m.id === 'msg_persisted_u1')).toBe(true);
    // Both Stop and Send remain accessible during streaming.
    expect(getById('chatStop').hidden).toBe(false);
    expect(getById('chatSend').hidden).toBe(false);

    // Step 3: Even if `bridge_chat_history` arrives mid-stream, `state.streaming` stays intact!
    exportsObj.handleRuntimeBroadcast({
      type: 'bridge_chat_history',
      thread_id: 'thread_main',
      messages: [
        {
          id: 'msg_persisted_u1',
          role: 'user',
          text: '请分点总结这个页面',
          created_at: '2026-12-31T10:00:00.000Z',
        },
      ],
      pending_approvals: [],
    });
    expect(exportsObj.state.streaming).not.toBeNull();
    expect(exportsObj.state.streaming?.done).toBe(false);

    // Step 4: Streaming deltas arrive smoothly without cutoff.
    exportsObj.handleRuntimeBroadcast({
      type: 'bridge_chat_event',
      frame: {
        kind: 'chat.delta',
        stream_id: 'str_sp_live_1',
        thread_id: 'thread_main',
        chunk_seq: 0,
        text: '要点一：异步队列已生效。',
        done: false,
      },
    });
    exportsObj.handleRuntimeBroadcast({
      type: 'bridge_chat_event',
      frame: {
        kind: 'chat.delta',
        stream_id: 'str_sp_live_1',
        thread_id: 'thread_main',
        chunk_seq: 1,
        text: '要点二：回复不会提前截断。',
        done: false,
      },
    });
    expect(exportsObj.state.streaming).toEqual({
      streamId: 'str_sp_live_1',
      text: '要点一：异步队列已生效。要点二：回复不会提前截断。',
      done: false,
    });

    // Step 5: ONLY `chat.delta(done: true)` transitions `state.streaming.done = true`.
    exportsObj.handleRuntimeBroadcast({
      type: 'bridge_chat_event',
      frame: {
        kind: 'chat.delta',
        stream_id: 'str_sp_live_1',
        thread_id: 'thread_main',
        chunk_seq: 2,
        text: '',
        done: true,
      },
    });
    expect(exportsObj.state.streaming?.done).toBe(true);

    // Subsequent `bridge_chat_history` commits final assistant reply and clears streaming bubble.
    exportsObj.handleRuntimeBroadcast({
      type: 'bridge_chat_history',
      thread_id: 'thread_main',
      messages: [
        {
          id: 'msg_persisted_u1',
          role: 'user',
          text: '请分点总结这个页面',
          created_at: '2026-12-31T10:00:00.000Z',
        },
        {
          id: 'msg_persisted_a1',
          role: 'ailora',
          text: '要点一：异步队列已生效。要点二：回复不会提前截断。',
          created_at: '2026-12-31T10:00:02.000Z',
        },
      ],
      pending_approvals: [],
    });
    expect(exportsObj.state.streaming).toBeNull();
    expect(exportsObj.state.messages).toHaveLength(2);
  });
});
