import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import type { EventLogEntry, RunLiveActivity } from '@ailora/protocol';
import { App } from '../App.js';
import { AILORA_DEFAULT_STALE_TIME_MS, createAiloraQueryClient } from '../lib/query-client.js';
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

const NOW_ISO = '2026-12-30T10:00:00.000Z';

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
    active_step_name: status === 'running' ? '分析中' : null,
    created_at: NOW_ISO,
    updated_at: NOW_ISO,
    completed_at: status === 'completed' ? NOW_ISO : null,
  };
}

function makeRunDetail(
  run: RunRecord,
  extra?: Partial<Pick<RunDetailPayload, 'child_runs' | 'live_activity'>>,
): RunDetailPayload {
  return {
    run,
    steps: [],
    latest_checkpoint: null,
    ...extra,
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
    intent: '定时检查任务',
  };
}

function makeRoutineDetail(routine: RoutineRecord): RoutineDetailPayload {
  return {
    routine,
    config: {
      intent: routine.intent ?? '定时检查任务',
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
    message_id: 'msg_req_1',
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
    message_id: 'msg_req_1',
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
      proposed_content_md: '保持简洁。',
      diff_md: '+ 保持简洁。',
      reason_md: '更简洁',
      status: 'pending',
      decided_at: null,
    },
  };
}

function baseDeskFetch(
  url: string,
  extra?: {
    readonly paired?: boolean;
    readonly runs?: readonly RunRecord[];
    readonly routines?: readonly RoutineRecord[];
    readonly requests?: readonly RequestEntry[];
  },
): Response | null {
  if (url === '/api/auth/session') {
    const paired = extra?.paired ?? true;
    return jsonResponse({
      paired,
      can_bootstrap: !paired,
      ...(paired ? { device_id: 'dev_1', platform: 'web' } : {}),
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
  if (url === '/api/runner/devices' || url === '/api/runners/devices') {
    return jsonResponse({
      runner_enabled: false,
      protocol_version: '1',
      items: [],
      local_host: null,
      external_profiles: [],
    });
  }
  if (
    url === '/api/identity/files' ||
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

describe('ADR-0118 React Query detail sync, AbortSignal cancellation & conditional polling', () => {
  let capturedWsCallbacks: {
    onEvent: (evt: EventLogEntry) => void;
    onStatus: (st: WsConnectionStatus) => void;
    onRunActivity: (activity: RunLiveActivity) => void;
  } | null = null;

  beforeEach(() => {
    vi.restoreAllMocks();
    capturedWsCallbacks = null;
    vi.spyOn(AiloraWsMultiplexer.prototype, 'connect').mockImplementation(function (
      this: AiloraWsMultiplexer,
    ) {
      const cbs = (
        this as unknown as {
          callbacks: {
            onEvent: (evt: EventLogEntry) => void;
            onStatus: (st: WsConnectionStatus) => void;
            onRunActivity: (activity: RunLiveActivity) => void;
          };
        }
      ).callbacks;
      capturedWsCallbacks = cbs;
      cbs.onStatus('connected');
    });
    vi.spyOn(AiloraWsMultiplexer.prototype, 'disconnect').mockImplementation(() => undefined);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('configures createAiloraQueryClient with retry: false, refetchOnWindowFocus: false, and explicit staleTime', () => {
    const client = createAiloraQueryClient();
    const defaults = client.getDefaultOptions().queries;
    expect(defaults?.retry).toBe(false);
    expect(defaults?.refetchOnWindowFocus).toBe(false);
    expect(defaults?.staleTime).toBe(AILORA_DEFAULT_STALE_TIME_MS);
  });

  it('forwards AbortSignal to detail fetches and aborts in-flight Footprint / Commitment / Request queries on close and switch', async () => {
    const runA = makeRun('run_sig_a', '信号任务甲', 'running');
    const runB = makeRun('run_sig_b', '信号任务乙', 'completed');
    const routineA = makeRoutine('rt_sig_a', '信号约定甲');
    const reqA = makeProposalRequest('req_sig_a', '信号请示甲');

    const deferredRunA = createDeferred<Response>();
    const deferredRunB = createDeferred<Response>();
    const deferredRoutineA = createDeferred<Response>();
    const deferredReqA = createDeferred<Response>();

    let runASignal: AbortSignal | undefined;
    let runBSignal: AbortSignal | undefined;
    let routineASignal: AbortSignal | undefined;
    let reqASignal: AbortSignal | undefined;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/runs/run_sig_a') {
          runASignal = init?.signal ?? undefined;
          return deferredRunA.promise;
        }
        if (url === '/api/runs/run_sig_b') {
          runBSignal = init?.signal ?? undefined;
          return deferredRunB.promise;
        }
        if (url === '/api/routines/rt_sig_a/detail') {
          routineASignal = init?.signal ?? undefined;
          return deferredRoutineA.promise;
        }
        if (url === '/api/requests/req_sig_a') {
          reqASignal = init?.signal ?? undefined;
          return deferredReqA.promise;
        }
        return (
          baseDeskFetch(url, {
            runs: [runA, runB],
            routines: [routineA],
            requests: [reqA],
          }) ?? jsonResponse({})
        );
      }),
    );

    const { container } = render(<App />);
    const panel = await openCompanionPanel(container);

    // 1. Open Run A, then rapidly switch to Run B -> Run A's AbortSignal must be aborted immediately
    fireEvent.click(within(panel).getAllByText('信号任务甲')[0]!);
    await waitFor(() => {
      expect(runASignal).toBeInstanceOf(AbortSignal);
    });
    expect(runASignal?.aborted).toBe(false);

    fireEvent.click(within(panel).getAllByText('信号任务乙')[0]!);
    await waitFor(() => {
      expect(runBSignal).toBeInstanceOf(AbortSignal);
    });
    expect(runASignal?.aborted).toBe(true);
    expect(runBSignal?.aborted).toBe(false);

    // Resolve Run B -> close Footprint dialog
    await act(async () => {
      deferredRunB.resolve(jsonResponse(makeRunDetail(runB)));
    });
    await waitFor(() => {
      expect(container.querySelector('dialog[aria-label="信号任务乙"]')).toBeTruthy();
    });
    const runDialog = container.querySelector('dialog[aria-label="信号任务乙"]') as HTMLElement;
    fireEvent.click(within(runDialog).getAllByRole('button', { name: '收合' })[0]!);
    await waitFor(() => {
      expect(container.querySelector('dialog[aria-label="信号任务乙"]')).toBeNull();
    });

    // 2. Open Commitment A while pending, then close -> AbortSignal must be aborted immediately
    fireEvent.click(within(panel).getByText('信号约定甲'));
    await waitFor(() => {
      expect(routineASignal).toBeInstanceOf(AbortSignal);
      expect(container.querySelector('dialog[open]')).toBeTruthy();
    });
    expect(routineASignal?.aborted).toBe(false);
    const routineDialog = container.querySelector('dialog[open]') as HTMLElement;
    fireEvent.click(within(routineDialog).getAllByRole('button', { name: '收合' })[0]!);
    await waitFor(() => {
      expect(routineASignal?.aborted).toBe(true);
      expect(container.querySelector('dialog[open]')).toBeNull();
    });

    // 3. Open Request A while pending, then close -> AbortSignal must be aborted immediately
    fireEvent.click(within(panel).getByRole('tab', { name: '请示' }));
    fireEvent.click(within(panel).getByText('信号请示甲'));
    await waitFor(() => {
      expect(reqASignal).toBeInstanceOf(AbortSignal);
      expect(container.querySelector('dialog[aria-label="请示"]')).toBeTruthy();
    });
    expect(reqASignal?.aborted).toBe(false);
    const reqDialog = container.querySelector('dialog[aria-label="请示"]') as HTMLElement;
    fireEvent.click(within(reqDialog).getAllByRole('button', { name: '收合' })[0]!);
    await waitFor(() => {
      expect(reqASignal?.aborted).toBe(true);
      expect(container.querySelector('dialog[aria-label="请示"]')).toBeNull();
    });

    // Late resolution of aborted deferreds must never resurrect any dialog
    await act(async () => {
      deferredRunA.resolve(jsonResponse(makeRunDetail(runA)));
      deferredRoutineA.resolve(jsonResponse(makeRoutineDetail(routineA)));
      deferredReqA.resolve(jsonResponse(makeProposalDetail('req_sig_a', '信号请示甲')));
      await new Promise((r) => setTimeout(r, 40));
    });
    expect(container.querySelector('dialog[open]')).toBeNull();
  });

  it('fails fast with retry: false on Footprint & Commitment errors and recovers cleanly on explicit Retry', async () => {
    const runErr = makeRun('run_err_1', '重试任务', 'completed');
    const routineErr = makeRoutine('rt_err_1', '重试约定');
    let runCalls = 0;
    let routineCalls = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/runs/run_err_1') {
          runCalls += 1;
          if (runCalls === 1) {
            return jsonResponse({ error: { code: 'ERR_INTERNAL', message: 'boom' } }, 500);
          }
          return jsonResponse(makeRunDetail(runErr));
        }
        if (url === '/api/routines/rt_err_1/detail') {
          routineCalls += 1;
          if (routineCalls === 1) {
            return jsonResponse({ error: { code: 'ERR_INTERNAL', message: 'boom' } }, 500);
          }
          return jsonResponse(makeRoutineDetail(routineErr));
        }
        return baseDeskFetch(url, { runs: [runErr], routines: [routineErr] }) ?? jsonResponse({});
      }),
    );

    const { container } = render(<App />);
    const panel = await openCompanionPanel(container);

    // Footprint error -> retry: false means exactly 1 fetch, Retry button recovers on call 2
    fireEvent.click(within(panel).getAllByText('重试任务')[0]!);
    await waitFor(() => {
      const dialog = container.querySelector('dialog[open]') as HTMLElement | null;
      expect(dialog).toBeTruthy();
      expect(within(dialog!).getByRole('button', { name: '重试' })).toBeTruthy();
    });
    expect(runCalls).toBe(1);

    const runErrDialog = container.querySelector('dialog[open]') as HTMLElement;
    fireEvent.click(within(runErrDialog).getByRole('button', { name: '重试' }));
    await waitFor(() => {
      expect(runCalls).toBe(2);
      expect(container.querySelector('dialog[aria-label="重试任务"]')).toBeTruthy();
    });
    fireEvent.click(
      within(container.querySelector('dialog[aria-label="重试任务"]') as HTMLElement).getAllByRole(
        'button',
        { name: '收合' },
      )[0]!,
    );
    await waitFor(() => {
      expect(container.querySelector('dialog[open]')).toBeNull();
    });

    // Commitment error -> retry: false means exactly 1 fetch, Retry button recovers on call 2
    fireEvent.click(within(panel).getByText('重试约定'));
    await waitFor(() => {
      const dialog = container.querySelector('dialog[open]') as HTMLElement | null;
      expect(dialog).toBeTruthy();
      expect(within(dialog!).getByRole('button', { name: '重试' })).toBeTruthy();
    });
    expect(routineCalls).toBe(1);

    const routineErrDialog = container.querySelector('dialog[open]') as HTMLElement;
    fireEvent.click(within(routineErrDialog).getByRole('button', { name: '重试' }));
    await waitFor(() => {
      expect(routineCalls).toBe(2);
      expect(container.querySelector('dialog[aria-label="重试约定"]')).toBeTruthy();
    });
  });

  it('stops React Query conditional refetchInterval immediately once an active viewed run reaches terminal status', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const activeRun = makeRun('run_poll_stop', '即将完成任务', 'running');
      const terminalRun = makeRun('run_poll_stop', '即将完成任务', 'completed');
      let detailCalls = 0;

      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input.toString();
          if (url === '/api/runs/run_poll_stop') {
            detailCalls += 1;
            // Poll #1 returns running (enables 2s refetchInterval); poll #2 returns completed (disables it)
            return jsonResponse(makeRunDetail(detailCalls === 1 ? activeRun : terminalRun));
          }
          return baseDeskFetch(url, { runs: [activeRun] }) ?? jsonResponse({});
        }),
      );

      const { container } = render(<App />);
      const panel = await openCompanionPanel(container);

      fireEvent.click(within(panel).getAllByText('即将完成任务')[0]!);
      await waitFor(() => {
        expect(container.querySelector('dialog[aria-label="即将完成任务"]')).toBeTruthy();
      });
      expect(detailCalls).toBe(1);

      // Advance 2.1s -> poll #2 fires and transitions the viewed run to terminal 'completed'
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2100);
      });
      expect(detailCalls).toBe(2);

      // Advance another 6.5s -> conditional refetchInterval is now false, so ZERO further polls occur
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6500);
      });
      expect(detailCalls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('coalesces bursty run.step.updated WS events into one entity-keyed detail refetch and patches live_activity via setQueryData without refetching', async () => {
    const runA = makeRun('run_ws_a', '聚合刷新任务', 'running');
    let detailCalls = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/runs/run_ws_a') {
          detailCalls += 1;
          return jsonResponse(makeRunDetail({ ...runA, current_round: detailCalls }));
        }
        return baseDeskFetch(url, { runs: [runA] }) ?? jsonResponse({});
      }),
    );

    const { container } = render(<App />);
    const panel = await openCompanionPanel(container);

    fireEvent.click(within(panel).getAllByText('聚合刷新任务')[0]!);
    await waitFor(() => {
      expect(container.querySelector('dialog[aria-label="聚合刷新任务"]')).toBeTruthy();
    });
    expect(detailCalls).toBe(1);

    // Emit 5 rapid step events within the 80ms coalescing window -> must trigger only 1 refetch
    act(() => {
      for (let i = 1; i <= 5; i += 1) {
        capturedWsCallbacks?.onEvent({
          seq: 10 + i,
          event_type: 'run.step.updated',
          entity_type: 'run_step',
          entity_id: `step_${i}`,
          payload: { run_id: 'run_ws_a' },
          is_tombstone: false,
          created_at: NOW_ISO,
        });
      }
    });
    await waitFor(() => {
      expect(detailCalls).toBe(2);
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(detailCalls).toBe(2);

    // Live activity WS patch uses setQueryData and must trigger ZERO extra detail fetches
    act(() => {
      capturedWsCallbacks?.onRunActivity({
        thread_id: 'thread_main',
        run_id: 'run_ws_a',
        phase: 'executing_tool',
        tool_name: 'web_search',
        streamed_bytes: 128,
        elapsed_ms: 5000,
        updated_at: '2026-12-30T10:00:05.000Z',
      });
    });
    await new Promise((r) => setTimeout(r, 120));
    expect(detailCalls).toBe(2);
  });

  it('aborts in-flight detail query AbortSignal and closes dialogs when device.revoked triggers unpair', async () => {
    const runA = makeRun('run_unpair_a', '解绑中断任务', 'running');
    const deferredDetail = createDeferred<Response>();
    let detailSignal: AbortSignal | undefined;
    let paired = true;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/runs/run_unpair_a') {
          detailSignal = init?.signal ?? undefined;
          return deferredDetail.promise;
        }
        return baseDeskFetch(url, { paired, runs: [runA] }) ?? jsonResponse({});
      }),
    );

    const { container } = render(<App />);
    const panel = await openCompanionPanel(container);

    fireEvent.click(within(panel).getAllByText('解绑中断任务')[0]!);
    await waitFor(() => {
      expect(detailSignal).toBeInstanceOf(AbortSignal);
    });
    expect(detailSignal?.aborted).toBe(false);

    // Simulate device revocation -> server now reports paired: false
    paired = false;
    act(() => {
      capturedWsCallbacks?.onEvent({
        seq: 99,
        event_type: 'device.revoked',
        entity_type: 'device',
        entity_id: 'dev_1',
        payload: {},
        is_tombstone: false,
        created_at: NOW_ISO,
      });
    });

    await waitFor(() => {
      expect(detailSignal?.aborted).toBe(true);
      expect(container.querySelector('dialog[open]')).toBeNull();
    });
  });
});
