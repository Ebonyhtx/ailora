import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import type { EventLogEntry } from '@ailora/protocol';
import { App } from '../App.js';
import { AiloraWsMultiplexer, type WsConnectionStatus } from '../lib/ws-multiplexer.js';
import type {
  RequestDetailPayload,
  RequestEntry,
  RoutineDetailPayload,
  RoutineRecord,
  RunDetailPayload,
  RunRecord,
} from '../lib/types.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const NOW_ISO = '2026-12-30T09:00:00.000Z';

function makeRun(id: string, title: string, status: RunRecord['status'] = 'running'): RunRecord {
  return {
    id,
    thread_id: 'thread_main',
    title,
    mode: 'react',
    status,
    current_round: 1,
    max_rounds: 8,
    summary_md: null,
    active_step_name: '分析中',
    created_at: NOW_ISO,
    updated_at: NOW_ISO,
    completed_at: null,
  };
}

function makeRunDetail(run: RunRecord): RunDetailPayload {
  return {
    run,
    steps: [],
    latest_checkpoint: null,
  };
}

function makeRoutine(id: string, title: string): RoutineRecord {
  return {
    id,
    title,
    cron_expr: '0 9 * * *',
    sop_id: null,
    enabled: 1,
    next_run_at: '2026-12-31T01:00:00.000Z',
    last_run_at: null,
    last_status: null,
    kind: 'reminder',
    permission_mode: 'auto',
    intent: '每日巡检任务',
  };
}

function makeRoutineDetail(routine: RoutineRecord): RoutineDetailPayload {
  return {
    routine,
    config: {
      intent: routine.intent ?? '每日巡检任务',
      kind: 'reminder',
      permission_mode: routine.permission_mode ?? 'auto',
      one_shot: false,
      time_zone: 'Asia/Shanghai',
    },
    history: [],
  };
}

function makeProposalRequest(id: string, title: string): RequestEntry {
  return {
    id,
    source_kind: 'proposal',
    proposal_kind: 'soul_edit',
    title,
    subtitle: 'SOUL.md 更新建议',
    status: 'pending',
    thread_id: 'thread_main',
    message_id: 'msg_prop_1',
    expires_at: null,
    created_at: NOW_ISO,
    decided_at: null,
  };
}

function makeProposalDetail(id: string, title: string): RequestDetailPayload {
  return {
    id,
    source_kind: 'proposal',
    proposal_kind: 'soul_edit',
    doc_key: 'SOUL.md',
    title,
    subtitle: 'SOUL.md 更新建议',
    status: 'pending',
    thread_id: 'thread_main',
    message_id: 'msg_prop_1',
    expires_at: null,
    created_at: NOW_ISO,
    decided_at: null,
    questions: [],
    answers: null,
    approval: null,
    run: null,
    thread: null,
    proposal: {
      id,
      doc_key: 'SOUL.md',
      base_sha256: 'abc123',
      proposed_content_md: '保持回复简洁。',
      diff_md: '+ 保持回复简洁。',
      reason_md: '更简洁地回复',
      status: 'pending',
      decided_at: null,
    },
  };
}

function baseDeskFetch(
  url: string,
  extra?: {
    readonly runs?: readonly RunRecord[];
    readonly routines?: readonly RoutineRecord[];
    readonly requests?: readonly RequestEntry[];
  },
): Response | null {
  if (url === '/api/auth/session') {
    return jsonResponse({
      paired: true,
      can_bootstrap: false,
      device_id: 'dev_1',
      platform: 'web',
    });
  }
  if (url === '/api/settings') {
    return jsonResponse({
      user_state: { timezone: 'Asia/Shanghai', locale: 'zh-CN', memory_paused: 0 },
      theme_id: 'cotton-paper',
      runtime: { sandbox_ready: false },
      ui_prefs: {
        font_scale: 'comfortable',
        motion_intensity: 'off',
        quiet_hours_enabled: true,
        quiet_hours_start: '00:00',
        quiet_hours_end: '00:00',
        proactive_reminders_enabled: true,
        max_proactive_per_day: 3,
        heartbeat_enabled: true,
        heartbeat_checks_per_day: 3,
        auto_approve_personality_edits: true,
        show_receipt_entry: false,
      },
    });
  }
  if (url === '/api/character') {
    return jsonResponse({
      character: {
        display_name: '清和',
        avatar: { kind: 'preset', preset_id: 'companion', video_companion_enabled: false },
      },
      style_note: '',
    });
  }
  if (url.startsWith('/api/threads?')) {
    return jsonResponse({
      items: [
        {
          id: 'thread_main',
          kind: 'main',
          title: '主线',
          parent_thread_id: null,
          parent_message_id: null,
          pinned: 1,
          archived_at: null,
          created_at: NOW_ISO,
          updated_at: NOW_ISO,
        },
      ],
    });
  }
  if (url.includes('/messages')) return jsonResponse({ items: [], next_cursor: null });
  if (url === '/api/runs') return jsonResponse({ items: extra?.runs ?? [] });
  if (url === '/api/routines') {
    return jsonResponse({ built_in_sops: [], routines: extra?.routines ?? [] });
  }
  if (url === '/api/requests') return jsonResponse({ items: extra?.requests ?? [] });
  if (url === '/api/attention/capsule') {
    return jsonResponse({
      user_state: { timezone: 'Asia/Shanghai', locale: 'zh-CN', memory_paused: 0 },
      capsule_items: [],
      digest_items: [],
      pending_approvals: [],
    });
  }
  if (url === '/api/mailbox') {
    return jsonResponse({
      configured: false,
      inbox: [],
      sent: [],
      summary: { unhandled_count: 0, inbox_count: 0, sent_count: 0 },
    });
  }
  if (url === '/api/runners/devices') {
    return jsonResponse({ items: [], local_host: null, profiles: [] });
  }
  if (
    url === '/api/identity' ||
    url === '/api/boards' ||
    url === '/api/goals' ||
    url === '/api/library' ||
    url === '/api/browser/sessions' ||
    url.startsWith('/api/sync/events')
  ) {
    return jsonResponse({ items: [], next_seq: 1 });
  }
  return null;
}

async function openCompanionPanel(container: HTMLElement): Promise<HTMLElement> {
  await waitFor(() => {
    expect(document.getElementById('topCompanionTrigger')).toBeTruthy();
  });
  fireEvent.click(document.getElementById('topCompanionTrigger') as HTMLButtonElement);
  fireEvent.click(document.getElementById('topCompanionTrigger') as HTMLButtonElement);
  const panel = container.querySelector('aside.companion-panel') as HTMLElement;
  await waitFor(() => {
    expect(panel.getAttribute('data-open')).toBe('true');
  });
  return panel;
}

describe('Inspect detail modal resurrection races (Footprint / Commitment / Request)', () => {
  let capturedWsEvent: ((evt: EventLogEntry) => void) | null = null;

  beforeEach(() => {
    vi.restoreAllMocks();
    capturedWsEvent = null;
    vi.spyOn(AiloraWsMultiplexer.prototype, 'connect').mockImplementation(function (
      this: AiloraWsMultiplexer,
    ) {
      const cbs = (
        this as unknown as {
          callbacks: {
            onEvent: (evt: EventLogEntry) => void;
            onStatus: (st: WsConnectionStatus) => void;
          };
        }
      ).callbacks;
      capturedWsEvent = cbs.onEvent;
      cbs.onStatus('connected');
    });
    vi.spyOn(AiloraWsMultiplexer.prototype, 'disconnect').mockImplementation(() => undefined);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('ignores unrelated Run B WS step updates, cancels queued Run A coalesced refresh on Close, and never resurrects on delayed getRunDetails', async () => {
    const runA = makeRun('run_a', '调研任务甲', 'running');
    const runB = makeRun('run_b', '后台任务乙', 'running');
    let runADetailCalls = 0;
    const deferredRunADetail2 = createDeferred<Response>();

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/runs/run_a') {
          runADetailCalls += 1;
          if (runADetailCalls === 1) {
            return jsonResponse(makeRunDetail(runA));
          }
          if (runADetailCalls === 2) {
            return deferredRunADetail2.promise;
          }
          return jsonResponse(makeRunDetail(runA));
        }
        return baseDeskFetch(url, { runs: [runA, runB] }) ?? jsonResponse({});
      }),
    );

    const { container } = render(<App />);
    const panel = await openCompanionPanel(container);

    // Open Run A FootprintDetailDialog
    fireEvent.click(within(panel).getAllByText('调研任务甲')[0]!);
    await waitFor(() => {
      expect(container.querySelector('dialog[aria-label="调研任务甲"]')).toBeTruthy();
    });
    expect(runADetailCalls).toBe(1);
    expect(capturedWsEvent).toBeTypeOf('function');

    // Emit unrelated background Run B `run.step.updated` + `run.updated`
    act(() => {
      capturedWsEvent?.({
        seq: 2,
        event_type: 'run.step.updated',
        entity_type: 'run_step',
        entity_id: 'step_b_1',
        payload: { run_id: 'run_b' },
        is_tombstone: false,
        created_at: NOW_ISO,
      });
      capturedWsEvent?.({
        seq: 3,
        event_type: 'run.updated',
        entity_type: 'run',
        entity_id: 'run_b',
        payload: { status: 'running' },
        is_tombstone: false,
        created_at: NOW_ISO,
      });
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(runADetailCalls).toBe(1);

    // Emit Run A `run.step.updated` so `getRunDetails('run_a')` #2 starts and stays in-flight
    act(() => {
      capturedWsEvent?.({
        seq: 4,
        event_type: 'run.step.updated',
        entity_type: 'run_step',
        entity_id: 'step_a_2',
        payload: { run_id: 'run_a' },
        is_tombstone: false,
        created_at: NOW_ISO,
      });
    });
    await waitFor(() => {
      expect(runADetailCalls).toBe(2);
    });

    // Emit another Run A `run.updated` to queue a coalesced timer (`runDetail:run_a`)
    act(() => {
      capturedWsEvent?.({
        seq: 5,
        event_type: 'run.updated',
        entity_type: 'run',
        entity_id: 'run_a',
        payload: { status: 'running' },
        is_tombstone: false,
        created_at: NOW_ISO,
      });
    });

    // Immediately click Close while #2 is in-flight and coalesced timer is queued
    const dialog = container.querySelector('dialog[aria-label="调研任务甲"]') as HTMLElement;
    fireEvent.click(within(dialog).getAllByRole('button', { name: '收合' })[0]!);
    await waitFor(() => {
      expect(container.querySelector('dialog[aria-label="调研任务甲"]')).toBeNull();
    });

    // Queued coalesced timer must have been cancelled (no 3rd fetch after waiting past 80ms)
    await new Promise((r) => setTimeout(r, 150));
    expect(runADetailCalls).toBe(2);

    // Resolve delayed in-flight `getRunDetails('run_a')` #2 — modal must stay closed
    await act(async () => {
      deferredRunADetail2.resolve(jsonResponse(makeRunDetail({ ...runA, current_round: 2 })));
      await new Promise((r) => setTimeout(r, 40));
    });
    expect(container.querySelector('dialog[aria-label="调研任务甲"]')).toBeNull();
  });

  it('does not resurrect FootprintDetailDialog when closed while onStopRun follow-up getRunDetails is in-flight', async () => {
    const runA = makeRun('run_stop_a', '可停止任务', 'running');
    let detailCalls = 0;
    const deferredPostStopDetail = createDeferred<Response>();

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url === '/api/runs/run_stop_a' && method === 'GET') {
          detailCalls += 1;
          if (detailCalls === 1) return jsonResponse(makeRunDetail(runA));
          return deferredPostStopDetail.promise;
        }
        if (url === '/api/runs/run_stop_a/stop' && method === 'POST') {
          return jsonResponse({ ...runA, status: 'cancelled' });
        }
        return baseDeskFetch(url, { runs: [runA] }) ?? jsonResponse({});
      }),
    );

    const { container } = render(<App />);
    const panel = await openCompanionPanel(container);

    fireEvent.click(within(panel).getAllByText('可停止任务')[0]!);
    await waitFor(() => {
      expect(container.querySelector('dialog[aria-label="可停止任务"]')).toBeTruthy();
    });
    const dialog = container.querySelector('dialog[aria-label="可停止任务"]') as HTMLElement;
    fireEvent.click(within(dialog).getByTestId('footprint-stop-btn'));

    // Wait until post-stop follow-up getRunDetails is in-flight, then close dialog
    await waitFor(() => {
      expect(detailCalls).toBe(2);
    });
    fireEvent.click(within(dialog).getAllByRole('button', { name: '收合' })[0]!);
    await waitFor(() => {
      expect(container.querySelector('dialog[aria-label="可停止任务"]')).toBeNull();
    });

    // Resolve delayed post-stop getRunDetails — modal must stay closed
    await act(async () => {
      deferredPostStopDetail.resolve(jsonResponse(makeRunDetail({ ...runA, status: 'cancelled' })));
      await new Promise((r) => setTimeout(r, 40));
    });
    expect(container.querySelector('dialog[aria-label="可停止任务"]')).toBeNull();
  });

  it('filters unrelated routine.updated WS events and never resurrects CommitmentDetailDialog closed while onTriggerNow is in-flight', async () => {
    const routineA = makeRoutine('rt_a', '晨间新闻简报');
    const routineB = makeRoutine('rt_b', '晚间复盘汇总');
    let routineADetailCalls = 0;
    const deferredTriggerDetail = createDeferred<Response>();

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url === '/api/routines/rt_a/detail' && method === 'GET') {
          routineADetailCalls += 1;
          if (routineADetailCalls === 1) return jsonResponse(makeRoutineDetail(routineA));
          return deferredTriggerDetail.promise;
        }
        if (url === '/api/routines/rt_a/trigger' && method === 'POST') {
          return jsonResponse({ run: makeRun('run_from_rt_a', '晨间新闻简报', 'running') });
        }
        return baseDeskFetch(url, { routines: [routineA, routineB] }) ?? jsonResponse({});
      }),
    );

    const { container } = render(<App />);
    const panel = await openCompanionPanel(container);

    // Open CommitmentDetailDialog for routineA
    fireEvent.click(within(panel).getByText('晨间新闻简报'));
    await waitFor(() => {
      expect(container.querySelector('dialog[aria-label="晨间新闻简报"]')).toBeTruthy();
    });
    expect(routineADetailCalls).toBe(1);

    // Emit unrelated routine B `routine.updated` — must NOT refetch routine A detail
    act(() => {
      capturedWsEvent?.({
        seq: 10,
        event_type: 'routine.updated',
        entity_type: 'routine',
        entity_id: 'rt_b',
        payload: { routine_id: 'rt_b' },
        is_tombstone: false,
        created_at: NOW_ISO,
      });
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(routineADetailCalls).toBe(1);

    // Click "立即运行" so post-trigger `getRoutineDetail('rt_a')` is in-flight
    const dialog = container.querySelector('dialog[aria-label="晨间新闻简报"]') as HTMLElement;
    fireEvent.click(within(dialog).getByRole('button', { name: '立即运行' }));
    await waitFor(() => {
      expect(routineADetailCalls).toBe(2);
    });

    // Queue a coalesced `routine.updated` for rt_a and immediately close dialog
    act(() => {
      capturedWsEvent?.({
        seq: 11,
        event_type: 'routine.updated',
        entity_type: 'routine',
        entity_id: 'rt_a',
        payload: { routine_id: 'rt_a' },
        is_tombstone: false,
        created_at: NOW_ISO,
      });
    });
    fireEvent.click(within(dialog).getAllByRole('button', { name: '收合' })[0]!);
    await waitFor(() => {
      expect(container.querySelector('dialog[aria-label="晨间新闻简报"]')).toBeNull();
    });

    // Coalesced timer cancelled -> still 2 calls
    await new Promise((r) => setTimeout(r, 150));
    expect(routineADetailCalls).toBe(2);

    // Resolve delayed post-trigger getRoutineDetail -> modal stays closed
    await act(async () => {
      deferredTriggerDetail.resolve(
        jsonResponse(makeRoutineDetail({ ...routineA, last_status: 'running' })),
      );
      await new Promise((r) => setTimeout(r, 40));
    });
    expect(container.querySelector('dialog[aria-label="晨间新闻简报"]')).toBeNull();
  });

  it('never resurrects RequestDetailDialog when closed during initial load or in-flight onDecideProposal', async () => {
    const reqEntry = makeProposalRequest('prop_race_1', '调整回复语气');
    let detailCalls = 0;
    const deferredInitialDetail = createDeferred<Response>();
    const deferredPostDecideDetail = createDeferred<Response>();

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url === '/api/requests/prop_race_1' && method === 'GET') {
          detailCalls += 1;
          if (detailCalls === 1) return deferredInitialDetail.promise;
          if (detailCalls === 2)
            return jsonResponse(makeProposalDetail('prop_race_1', '调整回复语气'));
          return deferredPostDecideDetail.promise;
        }
        if (url === '/api/identity/proposals/prop_race_1/decision' && method === 'POST') {
          return jsonResponse({ status: 'approved' });
        }
        return baseDeskFetch(url, { requests: [reqEntry] }) ?? jsonResponse({});
      }),
    );

    const { container } = render(<App />);
    const panel = await openCompanionPanel(container);
    fireEvent.click(within(panel).getByRole('tab', { name: '请示' }));

    // 1. Open request while initial detail fetch is pending, then close immediately
    fireEvent.click(within(panel).getByText('调整回复语气'));
    await waitFor(() => {
      expect(detailCalls).toBe(1);
      expect(container.querySelector('dialog[aria-label="请示"]')).toBeTruthy();
    });
    const loadingDialog = container.querySelector('dialog[aria-label="请示"]') as HTMLElement;
    fireEvent.click(within(loadingDialog).getAllByRole('button', { name: '收合' })[0]!);
    await waitFor(() => {
      expect(container.querySelector('dialog[aria-label="请示"]')).toBeNull();
    });
    await act(async () => {
      deferredInitialDetail.resolve(
        jsonResponse(makeProposalDetail('prop_race_1', '调整回复语气')),
      );
      await new Promise((r) => setTimeout(r, 40));
    });
    expect(container.querySelector('dialog[aria-label="请示"]')).toBeNull();
    expect(container.querySelector('dialog[aria-label="调整回复语气"]')).toBeNull();

    // 2. Re-open request (resolves immediately), click Approve, close while follow-up detail is in-flight
    fireEvent.click(within(panel).getByText('调整回复语气'));
    await waitFor(() => {
      expect(container.querySelector('dialog[aria-label="调整回复语气"]')).toBeTruthy();
    });
    const loadedDialog = container.querySelector(
      'dialog[aria-label="调整回复语气"]',
    ) as HTMLElement;
    fireEvent.click(within(loadedDialog).getByRole('button', { name: '同意修改' }));
    await waitFor(() => {
      expect(detailCalls).toBe(3);
    });
    fireEvent.click(within(loadedDialog).getAllByRole('button', { name: '收合' })[0]!);
    await waitFor(() => {
      expect(container.querySelector('dialog[aria-label="调整回复语气"]')).toBeNull();
    });

    // Resolve delayed post-decision getRequestDetail -> modal stays closed
    await act(async () => {
      deferredPostDecideDetail.resolve(
        jsonResponse({
          ...makeProposalDetail('prop_race_1', '调整回复语气'),
          status: 'approved',
        }),
      );
      await new Promise((r) => setTimeout(r, 40));
    });
    expect(container.querySelector('dialog[aria-label="调整回复语气"]')).toBeNull();
  });
});
