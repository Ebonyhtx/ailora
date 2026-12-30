import { useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import type { EventLogEntry, PresenceState, RunLiveActivity } from '@ailora/protocol';
import type { ThemePreference } from '@ailora/design-tokens';
import { App } from '../App.js';
import { useThreadMessages } from '../hooks/useChatTurnActions.js';
import { useDeskBootstrap, type UseDeskBootstrapResult } from '../hooks/useDeskBootstrap.js';
import { useInspectDialogs, type UseInspectDialogsResult } from '../hooks/useInspectDialogs.js';
import { useWsSyncBridge } from '../hooks/useWsSyncBridge.js';
import { getCopy } from '../lib/i18n.js';
import { AILORA_DEFAULT_STALE_TIME_MS, createAiloraQueryClient } from '../lib/query-client.js';
import { AiloraWsMultiplexer, type WsConnectionStatus } from '../lib/ws-multiplexer.js';
import { createCoalescedInvalidator, queryKeys } from '../queries/index.js';
import type {
  RequestDetailPayload,
  RequestEntry,
  RoutineDetailPayload,
  RoutineRecord,
  RunDetailPayload,
  RunRecord,
  UiPrefs,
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

  it('force-refetches staleTime:Infinity plugin/mcp/auth caches on settings.updated bursts and runner devices on openInspectRoutine', async () => {
    const routine = makeRoutine('rt_refresh_1', '每日设备同步');
    let pluginCalls = 0;
    let mcpCalls = 0;
    let authCalls = 0;
    let runnerDeviceCalls = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/plugins') {
          pluginCalls += 1;
          return jsonResponse({ items: [] });
        }
        if (url === '/api/mcp-servers') {
          mcpCalls += 1;
          return jsonResponse({ items: [] });
        }
        if (url === '/api/authorizations') {
          authCalls += 1;
          return jsonResponse({ items: [] });
        }
        if (url === '/api/runner/devices' || url === '/api/runners/devices') {
          runnerDeviceCalls += 1;
          return jsonResponse({
            runner_enabled: false,
            protocol_version: '1',
            items: [],
            local_host: null,
            external_profiles: [],
          });
        }
        if (url === '/api/routines/rt_refresh_1/detail') {
          return jsonResponse(makeRoutineDetail(routine));
        }
        return baseDeskFetch(url, { routines: [routine] }) ?? jsonResponse({});
      }),
    );

    const { container } = render(<App />);
    const panel = await openCompanionPanel(container);

    // 1. Hydrate plugins/mcp/authorizations caches once via settings.updated (entity_type='plugin')
    act(() => {
      capturedWsCallbacks?.onEvent({
        seq: 201,
        event_type: 'settings.updated',
        entity_type: 'plugin',
        entity_id: 'pl_1',
        payload: {},
        is_tombstone: false,
        created_at: NOW_ISO,
      });
    });
    await waitFor(() => {
      expect(pluginCalls).toBe(1);
      expect(mcpCalls).toBe(1);
      expect(authCalls).toBe(1);
    });

    // 2. Emit a burst: mcp_server update immediately followed by a generic settings.updated.
    // Separate 'settings:plugins_auth' coalescing key + staleTime:0 must force a 2nd fetch for all 3.
    act(() => {
      capturedWsCallbacks?.onEvent({
        seq: 202,
        event_type: 'settings.updated',
        entity_type: 'mcp_server',
        entity_id: 'mcp_1',
        payload: {},
        is_tombstone: false,
        created_at: NOW_ISO,
      });
      capturedWsCallbacks?.onEvent({
        seq: 203,
        event_type: 'settings.updated',
        entity_type: 'ui_prefs',
        entity_id: 'ui_1',
        payload: {},
        is_tombstone: false,
        created_at: NOW_ISO,
      });
    });
    await waitFor(() => {
      expect(pluginCalls).toBe(2);
      expect(mcpCalls).toBe(2);
      expect(authCalls).toBe(2);
    });

    // 3. Opening a routine detail must force-refresh runner devices even after bootstrap cached them.
    const beforeOpenRunnerCalls = runnerDeviceCalls;
    expect(beforeOpenRunnerCalls).toBeGreaterThanOrEqual(1);
    fireEvent.click(within(panel).getByText('每日设备同步'));
    await waitFor(() => {
      expect(container.querySelector('dialog[aria-label="每日设备同步"]')).toBeTruthy();
      expect(runnerDeviceCalls).toBeGreaterThan(beforeOpenRunnerCalls);
    });
  });

  it('cancels pending coalesced timers, aborts in-flight mailbox fetches, and clears prior messages on device.revoked', async () => {
    const deferredMailbox = createDeferred<Response>();
    let mailboxSignal: AbortSignal | undefined;
    let mailboxCalls = 0;
    let pluginCalls = 0;
    let mcpCalls = 0;
    let authCalls = 0;
    let paired = true;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.startsWith('/api/mailbox')) {
          mailboxCalls += 1;
          mailboxSignal = init?.signal ?? undefined;
          return deferredMailbox.promise;
        }
        if (url === '/api/plugins') {
          pluginCalls += 1;
          return jsonResponse({ items: [] });
        }
        if (url === '/api/mcp-servers') {
          mcpCalls += 1;
          return jsonResponse({ items: [] });
        }
        if (url === '/api/authorizations') {
          authCalls += 1;
          return jsonResponse({ items: [] });
        }
        if (url.includes('/messages')) {
          return jsonResponse({
            items: [
              {
                id: 'msg_prior_1',
                thread_id: 'thread_main',
                role: 'user',
                content_json: JSON.stringify({ text: '上一会话敏感消息' }),
                created_at: NOW_ISO,
              },
            ],
            next_cursor: null,
          });
        }
        return baseDeskFetch(url, { paired }) ?? jsonResponse({});
      }),
    );

    const { container } = render(<App />);
    await waitFor(() => {
      expect(container.textContent).toContain('上一会话敏感消息');
    });

    // Kick off an in-flight mailbox fetch via WS email_account event and let its 80ms coalescer fire
    act(() => {
      capturedWsCallbacks?.onEvent({
        seq: 301,
        event_type: 'settings.updated',
        entity_type: 'email_account',
        entity_id: 'acc_1',
        payload: {},
        is_tombstone: false,
        created_at: NOW_ISO,
      });
    });
    await waitFor(() => {
      expect(mailboxCalls).toBe(1);
      expect(mailboxSignal).toBeInstanceOf(AbortSignal);
    });
    expect(mailboxSignal?.aborted).toBe(false);

    // Queue a fresh coalesced settings:plugins_auth timer right before revocation
    act(() => {
      capturedWsCallbacks?.onEvent({
        seq: 302,
        event_type: 'settings.updated',
        entity_type: 'plugin',
        entity_id: 'pl_stale',
        payload: {},
        is_tombstone: false,
        created_at: NOW_ISO,
      });
    });

    // Revoke session before the 80ms timer fires and while mailbox fetch is still in flight
    paired = false;
    act(() => {
      capturedWsCallbacks?.onEvent({
        seq: 303,
        event_type: 'device.revoked',
        entity_type: 'device',
        entity_id: 'dev_1',
        payload: {},
        is_tombstone: false,
        created_at: NOW_ISO,
      });
    });

    await waitFor(() => {
      expect(mailboxSignal?.aborted).toBe(true);
      expect(container.textContent).not.toContain('上一会话敏感消息');
    });

    // Even if the aborted prior-session mailbox fetch settles late and >150ms elapse,
    // neither the coalesced timers nor stale responses can fire or repopulate the UI.
    deferredMailbox.resolve(
      jsonResponse({
        configured: true,
        vault_unlocked: true,
        accounts: [{ id: 'acc_stale', email: 'stale@example.com' }],
        inbox: [],
        sent: [],
        summary: { unhandled_count: 1, inbox_count: 1, sent_count: 0 },
      }),
    );
    await new Promise((r) => setTimeout(r, 180));

    expect(pluginCalls).toBe(0);
    expect(mcpCalls).toBe(0);
    expect(authCalls).toBe(0);
    expect(mailboxCalls).toBe(1);
    expect(container.textContent).not.toContain('上一会话敏感消息');
  });

  it('re-opening an already-open inspect dialog ID invalidates and refetches the active query instead of detaching cache', async () => {
    const queryClient = createAiloraQueryClient();
    const invalidator = createCoalescedInvalidator(queryClient);
    const runV1 = makeRun('run_reopen', '重开任务 v1', 'completed');
    const runV2 = makeRun('run_reopen', '重开任务 v2', 'completed');
    const routineV1 = makeRoutine('rt_reopen', '重开约定 v1');
    const routineV2 = makeRoutine('rt_reopen', '重开约定 v2');
    const reqV1 = makeProposalDetail('req_reopen', '重开请求 v1');
    const reqV2 = makeProposalDetail('req_reopen', '重开请求 v2');
    let runCalls = 0;
    let routineCalls = 0;
    let reqCalls = 0;
    let sessionCalls = 0;
    let runnerCalls = 0;

    // Pre-hydrate runner devices cache to verify openInspectRoutine bypasses staleTime: Infinity
    queryClient.setQueryData(queryKeys.devices.runners(), {
      runner_enabled: false,
      protocol_version: '1',
      items: [],
      local_host: null,
      external_profiles: [],
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/runs/run_reopen') {
          runCalls += 1;
          return jsonResponse(makeRunDetail(runCalls === 1 ? runV1 : runV2));
        }
        if (url === '/api/routines/rt_reopen/detail') {
          routineCalls += 1;
          return jsonResponse(makeRoutineDetail(routineCalls === 1 ? routineV1 : routineV2));
        }
        if (url === '/api/requests/req_reopen') {
          reqCalls += 1;
          return jsonResponse(reqCalls === 1 ? reqV1 : reqV2);
        }
        if (url === '/api/browser/sessions/bs_reopen') {
          sessionCalls += 1;
          return jsonResponse({
            session: {
              id: 'bs_reopen',
              site_origin: 'https://example.com',
              title: sessionCalls === 1 ? '浏览器会话 v1' : '浏览器会话 v2',
              status: 'active',
              updated_at: NOW_ISO,
              created_at: NOW_ISO,
            },
            events: [],
          });
        }
        if (url === '/api/runner/devices' || url === '/api/runners/devices') {
          runnerCalls += 1;
          return jsonResponse({
            runner_enabled: true,
            protocol_version: '1',
            items: [],
            local_host: null,
            external_profiles: [],
          });
        }
        if (url === '/api/browser/sites') {
          return jsonResponse({ items: [] });
        }
        return jsonResponse({});
      }),
    );

    let apiRef: UseInspectDialogsResult | null = null;
    function Harness() {
      apiRef = useInspectDialogs({
        isPaired: true,
        copy: getCopy('zh-CN'),
        locale: 'zh-CN',
        invalidator,
        showTransientNote: vi.fn(),
        loadActiveThreadMessages: vi.fn(async () => undefined),
      });
      return null;
    }

    render(
      <QueryClientProvider client={queryClient}>
        <Harness />
      </QueryClientProvider>,
    );

    // Run detail re-open
    act(() => apiRef!.openInspectRun('run_reopen'));
    await waitFor(() => expect(apiRef!.inspectRunDetail?.run.title).toBe('重开任务 v1'));
    expect(runCalls).toBe(1);
    act(() => apiRef!.openInspectRun('run_reopen'));
    await waitFor(() => expect(apiRef!.inspectRunDetail?.run.title).toBe('重开任务 v2'));
    expect(runCalls).toBe(2);

    // Routine detail re-open + staleTime:0 runner devices refresh
    act(() => apiRef!.openInspectRoutine('rt_reopen'));
    await waitFor(() => expect(apiRef!.inspectRoutineDetail?.routine.title).toBe('重开约定 v1'));
    expect(routineCalls).toBe(1);
    expect(runnerCalls).toBe(1);
    act(() => apiRef!.openInspectRoutine('rt_reopen'));
    await waitFor(() => expect(apiRef!.inspectRoutineDetail?.routine.title).toBe('重开约定 v2'));
    expect(routineCalls).toBe(2);
    expect(runnerCalls).toBe(2);

    // Request detail re-open
    act(() => apiRef!.openInspectRequest('req_reopen'));
    await waitFor(() => expect(apiRef!.inspectRequestDetail?.title).toBe('重开请求 v1'));
    expect(reqCalls).toBe(1);
    act(() => apiRef!.openInspectRequest('req_reopen'));
    await waitFor(() => expect(apiRef!.inspectRequestDetail?.title).toBe('重开请求 v2'));
    expect(reqCalls).toBe(2);

    // Browser session detail re-open
    act(() => apiRef!.openInspectBrowserSession('bs_reopen'));
    await waitFor(() => expect(apiRef!.inspectBrowserSession?.title).toBe('浏览器会话 v1'));
    expect(sessionCalls).toBe(1);
    act(() => apiRef!.openInspectBrowserSession('bs_reopen'));
    await waitFor(() => expect(apiRef!.inspectBrowserSession?.title).toBe('浏览器会话 v2'));
    expect(sessionCalls).toBe(2);

    invalidator.cancelAll();
  });

  it('cancels coalesced timers, aborts in-flight getMailbox, resets session state, and clears React Query cache when hydrateDeskData receives { paired: false }', async () => {
    const queryClient = createAiloraQueryClient();
    const invalidator = createCoalescedInvalidator(queryClient);
    const deferredMailbox = createDeferred<Response>();
    const queuedTimerSpy = vi.fn();
    let mailboxSignal: AbortSignal | undefined;
    let mailboxCalls = 0;
    let bootstrapReturnsUnpaired = false;

    try {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input.toString();
          if (url.startsWith('/api/desk/bootstrap')) {
            if (bootstrapReturnsUnpaired) {
              return jsonResponse({ paired: false, can_bootstrap: true });
            }
            return jsonResponse({ error: 'Not found' }, 404);
          }
          if (url.startsWith('/api/mailbox')) {
            mailboxCalls += 1;
            mailboxSignal = init?.signal ?? undefined;
            return deferredMailbox.promise;
          }
          if (url === '/api/model-config') {
            return jsonResponse({
              active_profile: 'default',
              configured_handles: ['cred://openai'],
              providers_v2: {
                providers: [{ id: 'p1', credentialHandle: 'cred://openai', enabled: true }],
              },
            });
          }
          return baseDeskFetch(url, { paired: true }) ?? jsonResponse({});
        }),
      );

      let bootstrapRef: UseDeskBootstrapResult | null = null;
      let threadMsgsRef: ReturnType<typeof useThreadMessages> | null = null;

      function Harness() {
        const [, setPresence] = useState<PresenceState>('idle');
        const [, setThemePref] = useState<ThemePreference>('cotton-paper');
        const [, setUiPrefs] = useState<UiPrefs>({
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
        });
        const sinceSeqRef = useRef(0);
        const wsMuxRef = useRef<AiloraWsMultiplexer | null>(null);
        const threadMsgs = useThreadMessages(setPresence);
        const bootstrap = useDeskBootstrap({
          activeThreadIdRef: threadMsgs.activeThreadIdRef,
          setActiveThreadId: threadMsgs.setActiveThreadId,
          sinceSeqRef,
          wsMuxRef,
          invalidator,
          onResetSessionMessages: threadMsgs.resetMessagesOnDay0,
          setThemePref,
          setUiPrefs,
          showTransientNote: vi.fn(),
          loadMessagesForThread: threadMsgs.loadMessagesForThread,
        });
        threadMsgsRef = threadMsgs;
        bootstrapRef = bootstrap;
        return null;
      }

      render(
        <QueryClientProvider client={queryClient}>
          <Harness />
        </QueryClientProvider>,
      );

      const getPopulatedQueries = () =>
        queryClient
          .getQueryCache()
          .findAll({ queryKey: queryKeys.all })
          .filter((q) => q.state.data !== undefined || q.state.dataUpdatedAt > 0);

      await waitFor(() => {
        expect(bootstrapRef?.authStatus).toBe('paired');
        expect(bootstrapRef?.deskHydrated).toBe(true);
        expect(bootstrapRef?.currentDeviceId).toBe('dev_1');
        expect(bootstrapRef?.modelConfig).not.toBeNull();
        expect(getPopulatedQueries().length).toBeGreaterThan(0);
      });

      // Simulate non-main active thread + live activity before unpair
      act(() => {
        threadMsgsRef!.activeThreadIdRef.current = 'thread_branch_1';
        threadMsgsRef!.setActiveThreadId('thread_branch_1');
        bootstrapRef!.setLiveActivityByRunId({
          run_live_1: {
            thread_id: 'thread_main',
            run_id: 'run_live_1',
            phase: 'executing_tool',
            tool_name: 'search',
            streamed_bytes: 0,
            elapsed_ms: 100,
            updated_at: NOW_ISO,
          },
        });
      });
      expect(threadMsgsRef!.activeThreadIdRef.current).toBe('thread_branch_1');
      expect(Object.keys(bootstrapRef!.liveActivityByRunId)).toEqual(['run_live_1']);

      // Start an in-flight getMailbox fetch and queue a coalesced timer right before hydrateDeskData returns { paired: false }
      let refreshPromise: Promise<void> | null = null;
      act(() => {
        refreshPromise = bootstrapRef!.refreshMailbox();
      });
      await waitFor(() => {
        expect(mailboxCalls).toBe(1);
        expect(mailboxSignal).toBeInstanceOf(AbortSignal);
      });
      expect(mailboxSignal?.aborted).toBe(false);

      invalidator.schedule('settings:plugins_auth', queuedTimerSpy);
      bootstrapReturnsUnpaired = true;

      // Capture activeThreadIdRef synchronously inside act before React flushes useEffect
      let syncThreadIdAfterRevoke = '';
      await act(async () => {
        await bootstrapRef!.hydrateDeskData();
        syncThreadIdAfterRevoke = threadMsgsRef!.activeThreadIdRef.current;
      });

      // Synchronous + immediate post-revocation invariants
      expect(syncThreadIdAfterRevoke).toBe('thread_main');
      expect(threadMsgsRef!.activeThreadIdRef.current).toBe('thread_main');
      expect(bootstrapRef!.authStatus).toBe('unpaired');
      expect(bootstrapRef!.deskHydrated).toBe(false);
      expect(bootstrapRef!.canBootstrap).toBe(true);
      expect(bootstrapRef!.currentDeviceId).toBeNull();
      expect(bootstrapRef!.modelConfig).toBeNull();
      expect(bootstrapRef!.liveActivityByRunId).toEqual({});
      expect(mailboxSignal?.aborted).toBe(true);
      expect(getPopulatedQueries()).toHaveLength(0);

      // Late resolution of the aborted mailbox fetch + elapsed >80ms coalescer window must not fire or repopulate cache
      deferredMailbox.resolve(
        jsonResponse({
          configured: true,
          vault_unlocked: true,
          accounts: [{ id: 'acc_stale', email: 'stale@example.com' }],
          inbox: [],
          sent: [],
          summary: { unhandled_count: 2, inbox_count: 2, sent_count: 0 },
        }),
      );
      await refreshPromise;
      await new Promise((r) => setTimeout(r, 180));

      expect(queuedTimerSpy).not.toHaveBeenCalled();
      expect(bootstrapRef!.mailboxLoading).toBe(false);
      expect(bootstrapRef!.mailboxError).toBe(false);
      expect(queryClient.getQueryData(queryKeys.mailbox.summary(40))).toBeUndefined();
      expect(queryClient.getQueryData(queryKeys.security.emailAccounts())).toBeUndefined();
      expect(getPopulatedQueries()).toHaveLength(0);
    } finally {
      invalidator.cancelAll();
    }
  });

  it('isolates capsule.updated invalidation from message.created requests bursts and keeps fallback-poller sinceSeqRef monotonic', async () => {
    // Part 1: capsule.updated followed within 80ms by message.created must still invalidate attention.capsule()
    let requestsCalls = 0;
    let capsuleCalls = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/requests') {
          requestsCalls += 1;
          return jsonResponse({ items: [] });
        }
        if (url === '/api/attention/capsule') {
          capsuleCalls += 1;
          return jsonResponse({
            user_state: { timezone: 'Asia/Shanghai', locale: 'zh-CN', memory_paused: 0 },
            capsule_items: [],
            digest_items: [],
            pending_approvals: [],
          });
        }
        return baseDeskFetch(url) ?? jsonResponse({});
      }),
    );

    render(<App />);
    await waitFor(() => {
      expect(requestsCalls).toBe(1);
      expect(capsuleCalls).toBe(1);
      expect(capturedWsCallbacks).not.toBeNull();
    });

    act(() => {
      capturedWsCallbacks!.onEvent({
        seq: 401,
        event_type: 'capsule.updated',
        entity_type: 'capsule',
        entity_id: 'cap_1',
        payload: {},
        is_tombstone: false,
        created_at: NOW_ISO,
      });
      capturedWsCallbacks!.onEvent({
        seq: 402,
        event_type: 'message.created',
        entity_type: 'message',
        entity_id: 'msg_burst',
        payload: { thread_id: 'thread_main', role: 'user', content: { text: 'hi' } },
        is_tombstone: false,
        created_at: NOW_ISO,
      });
    });

    await waitFor(() => {
      expect(requestsCalls).toBe(2);
      expect(capsuleCalls).toBe(2);
    });

    cleanup();

    // Part 2: 2s fallback poller never regresses sinceSeqRef when a concurrent WS frame already advanced it
    const queryClient = createAiloraQueryClient();
    const invalidator = createCoalescedInvalidator(queryClient);
    vi.useFakeTimers();
    try {
      const sinceSeqRef = { current: 10 };
      const deferredPoll = createDeferred<Response>();
      const syncUrls: string[] = [];

      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input.toString();
          if (url.startsWith('/api/sync/events')) {
            syncUrls.push(url);
            if (syncUrls.length === 1) {
              return deferredPoll.promise;
            }
            return jsonResponse({ items: [], next_seq: 55 });
          }
          return jsonResponse({});
        }),
      );

      const stableCopy = getCopy('zh-CN');
      const stableNoop = vi.fn();
      const stableNoopAsync = vi.fn(async () => undefined);

      function WsHarness() {
        const wsMuxRef = useRef<AiloraWsMultiplexer | null>(null);
        const activeThreadIdRef = useRef('thread_main');
        const showDialoguePaneRef = useRef(true);
        useWsSyncBridge({
          authStatus: 'paired',
          deskHydrated: true,
          copy: stableCopy,
          invalidator,
          sinceSeqRef,
          wsMuxRef,
          activeThreadIdRef,
          showDialoguePaneRef,
          hasActiveRun: false,
          isStreamingActiveThread: false,
          inspectingActiveRun: false,
          setActiveThreadId: stableNoop,
          setTurnErrorByThread: stableNoop,
          setLiveActivityByRunId: stableNoop,
          setPresence: stableNoop,
          setProgress: stableNoop,
          setUserState: stableNoop,
          setUiPrefs: stableNoop,
          setDisplayName: stableNoop,
          setAvatarConfig: stableNoop,
          setLiveVideoEnabled: stableNoop,
          setPresetId: stableNoop,
          onAuthRevoked: stableNoop,
          loadMessagesForThread: stableNoopAsync,
          flushOutbox: stableNoopAsync,
          hydrateDeskData: stableNoopAsync,
          refreshMailbox: stableNoopAsync,
          refreshBrowserBridgeStatus: stableNoopAsync,
          showTransientNote: stableNoop,
        });
        return null;
      }

      render(
        <QueryClientProvider client={queryClient}>
          <WsHarness />
        </QueryClientProvider>,
      );

      act(() => {
        capturedWsCallbacks!.onStatus('disconnected');
      });

      // Trigger first 2s fallback poll with since_seq=10
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(syncUrls).toEqual(['/api/sync/events?since_seq=10']);

      // Concurrent WS event advances cursor to 50 before the in-flight poll resolves with stale next_seq=12
      act(() => {
        capturedWsCallbacks!.onEvent({
          seq: 50,
          event_type: 'goal.updated',
          entity_type: 'goal',
          entity_id: 'g_1',
          payload: {},
          is_tombstone: false,
          created_at: NOW_ISO,
        });
      });
      expect(sinceSeqRef.current).toBe(50);

      await act(async () => {
        deferredPoll.resolve(jsonResponse({ items: [], next_seq: 12 }));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(sinceSeqRef.current).toBe(50);

      // Next 2s poll must start from since_seq=50, not regressed 12
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(syncUrls[1]).toBe('/api/sync/events?since_seq=50');
      expect(sinceSeqRef.current).toBe(55);
    } finally {
      invalidator.cancelAll();
      vi.useRealTimers();
    }
  });
});
