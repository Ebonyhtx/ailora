import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import type { RunLiveActivity } from '@ailora/protocol';
import { CompanionPanel } from '../components/CompanionPanel.js';
import { FootprintDetailDialog } from '../components/FootprintDetailDialog.js';
import { AgentRelay } from '../components/reactbits/AgentRelay.js';
import { FOOTPRINT_EN, FOOTPRINT_ZH, formatRunLiveActivity } from '../lib/copy/footprint.js';
import { getCopy } from '../lib/i18n.js';
import { AiloraWsMultiplexer } from '../lib/ws-multiplexer.js';
import type { RunDetailPayload, RunRecord } from '../lib/types.js';

function makeRun(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: 'run_e4_ui_1',
    thread_id: 'thread_main',
    title: '制作离线专注计时器',
    mode: 'react',
    status: 'running',
    current_round: 1,
    max_rounds: 12,
    created_at: '2026-12-30T10:00:00.000Z',
    updated_at: '2026-12-30T10:01:00.000Z',
    completed_at: null,
    ...overrides,
  };
}

function makeActivity(overrides: Partial<RunLiveActivity> = {}): RunLiveActivity {
  return {
    run_id: 'run_e4_ui_1',
    thread_id: 'thread_main',
    phase: 'thinking',
    streamed_bytes: 0,
    elapsed_ms: 42_000,
    updated_at: '2026-12-30T10:01:42.000Z',
    ...overrides,
  };
}

describe('ADR-0116 E4: Live run activity UI & resolved liveness handling', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('formats live activity phases into calm Cotton Paper ZH/EN copy without ever leaking raw tool IDs', () => {
    expect(
      formatRunLiveActivity(makeActivity({ phase: 'thinking', elapsed_ms: 42_000 }), FOOTPRINT_ZH),
    ).toBe('正在构思 · 0:42');

    expect(
      formatRunLiveActivity(makeActivity({ phase: 'thinking', elapsed_ms: 42_000 }), FOOTPRINT_EN),
    ).toBe('Thinking · 0:42');

    expect(
      formatRunLiveActivity(
        makeActivity({
          phase: 'writing_tool',
          tool_name: 'write',
          streamed_bytes: 18_842,
          elapsed_ms: 15_000,
        }),
        FOOTPRINT_ZH,
      ),
    ).toBe('正在写入文件 · 18.4 KB');

    expect(
      formatRunLiveActivity(
        makeActivity({
          phase: 'executing_tool',
          tool_name: 'browser',
          streamed_bytes: 0,
          elapsed_ms: 0,
        }),
        FOOTPRINT_ZH,
      ),
    ).toBe('正在执行浏览器自检');

    expect(
      formatRunLiveActivity(
        makeActivity({
          phase: 'executing_tool',
          tool_name: 'run_build',
          streamed_bytes: 0,
          elapsed_ms: 0,
        }),
        FOOTPRINT_ZH,
      ),
    ).toBe('正在运行构建与检查');

    expect(
      formatRunLiveActivity(
        makeActivity({
          phase: 'verifying',
          streamed_bytes: 0,
          elapsed_ms: 0,
        }),
        FOOTPRINT_ZH,
      ),
    ).toBe('正在检查成品');

    expect(
      formatRunLiveActivity(
        makeActivity({
          phase: 'executing_tool',
          tool_name: 'spawn_subagent',
          streamed_bytes: 0,
          elapsed_ms: 0,
        }),
        FOOTPRINT_ZH,
      ),
    ).toBe('正在与子代理协作');

    expect(
      formatRunLiveActivity(
        makeActivity({
          phase: 'executing_tool',
          tool_name: 'shell_job',
          streamed_bytes: 0,
          elapsed_ms: 0,
        }),
        FOOTPRINT_ZH,
      ),
    ).toBe('正在运行构建与检查');

    const unknownToolLabel = formatRunLiveActivity(
      makeActivity({
        phase: 'executing_tool',
        tool_name: 'internal_secret_worker_tool',
        elapsed_ms: 5_000,
      }),
      FOOTPRINT_ZH,
    );
    expect(unknownToolLabel).toBe('正在执行步骤 · 0:05');
    expect(unknownToolLabel).not.toContain('internal_secret_worker_tool');
  });

  it('dispatches valid run.activity WS frames in AiloraWsMultiplexer and rejects leaked extra prose fields', () => {
    const received: RunLiveActivity[] = [];
    const mux = new AiloraWsMultiplexer({
      onStatus: vi.fn(),
      onEvent: vi.fn(),
      onPresence: vi.fn(),
      onStreamUpdate: vi.fn(),
      onCursorExpired: vi.fn(),
      onAuthRequired: vi.fn(),
      onRunActivity: (activity) => received.push(activity),
    });

    const handleFrame = (
      mux as unknown as { handleWsFrame(frame: unknown): void }
    ).handleWsFrame.bind(mux);

    handleFrame({
      kind: 'run.activity',
      activity: makeActivity({
        phase: 'writing_tool',
        tool_name: 'edit',
        streamed_bytes: 4096,
        elapsed_ms: 9_000,
      }),
    });
    expect(received).toHaveLength(1);
    expect(received[0]?.phase).toBe('writing_tool');
    expect(received[0]?.streamed_bytes).toBe(4096);

    // Extra subagent prose/thinking field violates strict RunLiveActivitySchema and is rejected.
    handleFrame({
      kind: 'run.activity',
      activity: {
        ...makeActivity({ phase: 'thinking' }),
        thinking_text: 'private chain of thought must never reach UI',
      },
    });
    expect(received).toHaveLength(1);
  });

  it('renders live activity in FootprintDetailDialog and suppresses resolved liveness findings on running and completed runs', () => {
    const copy = getCopy('zh-CN');
    const detail: RunDetailPayload = {
      run: makeRun({ status: 'running' }),
      steps: [],
      deliverables: [],
      latest_checkpoint: null,
      checkpoints: [],
      pending_checkpoint: null,
      approvals: [],
      live_activity: makeActivity({
        phase: 'writing_tool',
        tool_name: 'write',
        streamed_bytes: 18_842,
        elapsed_ms: 21_000,
      }),
      watch_findings: [
        {
          id: 'wf_resolved_1',
          run_id: 'run_e4_ui_1',
          concern: 'liveness',
          severity: 'warn',
          summary: 'Stalled earlier',
          status: 'resolved',
          created_at: '2026-12-30T10:00:30.000Z',
          resolved_at: '2026-12-30T10:01:00.000Z',
        },
      ],
    };

    const { rerender } = render(
      <FootprintDetailDialog
        open
        detail={detail}
        displayName="Ailora"
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        onClose={vi.fn()}
        onStopRun={vi.fn()}
      />,
    );

    const liveBanner = screen.getByTestId('footprint-live-activity');
    expect(liveBanner.textContent).toContain('正在写入文件 · 18.4 KB');
    expect(liveBanner.textContent).not.toContain('write');
    // Resolved liveness finding is NOT rendered as an active stall alarm.
    expect(screen.queryByText(copy.footprint.findingLiveness)).toBeNull();
    expect(screen.queryByText(copy.footprint.stallGentleHint)).toBeNull();

    // Real-time liveActivity prop overrides HTTP snapshot with newer verifying phase.
    rerender(
      <FootprintDetailDialog
        open
        detail={{
          ...detail,
          watch_findings: [
            {
              id: 'wf_open_1',
              run_id: 'run_e4_ui_1',
              concern: 'liveness',
              severity: 'warn',
              summary: 'Genuinely stalled',
              status: 'open',
              created_at: '2026-12-30T10:05:00.000Z',
              resolved_at: null,
            },
          ],
        }}
        liveActivity={makeActivity({
          phase: 'verifying',
          tool_name: 'verify_browser',
          streamed_bytes: 0,
          elapsed_ms: 8_000,
        })}
        displayName="Ailora"
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        onClose={vi.fn()}
        onStopRun={vi.fn()}
      />,
    );
    expect(screen.getByTestId('footprint-live-activity').textContent).toContain(
      '正在检查页面交互 · 0:08',
    );
    expect(screen.getByTestId('footprint-live-activity').textContent).not.toContain(
      'verify_browser',
    );
    // Genuine open liveness finding IS visible while stalled.
    expect(screen.getByText(copy.footprint.findingLiveness)).toBeTruthy();

    // Completed run hides live activity line and hides resolved liveness findings.
    rerender(
      <FootprintDetailDialog
        open
        detail={{
          ...detail,
          run: makeRun({ status: 'completed', completed_at: '2026-12-30T10:02:00.000Z' }),
        }}
        liveActivity={makeActivity({ phase: 'thinking', elapsed_ms: 10_000 })}
        displayName="Ailora"
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        onClose={vi.fn()}
        onStopRun={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('footprint-live-activity')).toBeNull();
    expect(screen.queryByText(copy.footprint.findingLiveness)).toBeNull();
  });

  it('displays live activity in CompanionPanel for running runs and clears it once completed', () => {
    const copy = getCopy('zh-CN');
    const runningRun = makeRun({
      status: 'running',
      live_activity: makeActivity({
        phase: 'thinking',
        elapsed_ms: 42_000,
      }),
    });

    const { rerender } = render(
      <CompanionPanel
        open
        activeTab="tracks"
        displayName="Ailora"
        presence="working"
        progress="working"
        liveVideoEnabled={false}
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        routines={[]}
        runs={[runningRun]}
        requests={[]}
        identityDocs={[]}
        onChangeTab={vi.fn()}
        onClose={vi.fn()}
        onWhisperEditPortrait={vi.fn()}
        onInspectRun={vi.fn()}
        onInspectRequest={vi.fn()}
        onOpenIdentityDoc={vi.fn()}
      />,
    );

    const liveRow = screen.getByTestId('companion-run-live-activity');
    expect(liveRow.textContent).toContain('正在构思 · 0:42');

    // Live WS update via liveActivityByRunId updates CompanionPanel immediately.
    rerender(
      <CompanionPanel
        open
        activeTab="tracks"
        displayName="Ailora"
        presence="working"
        progress="working"
        liveVideoEnabled={false}
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        routines={[]}
        runs={[runningRun]}
        liveActivityByRunId={{
          [runningRun.id]: makeActivity({
            phase: 'executing_tool',
            tool_name: 'browser',
            elapsed_ms: 0,
          }),
        }}
        requests={[]}
        identityDocs={[]}
        onChangeTab={vi.fn()}
        onClose={vi.fn()}
        onWhisperEditPortrait={vi.fn()}
        onInspectRun={vi.fn()}
        onInspectRequest={vi.fn()}
        onOpenIdentityDoc={vi.fn()}
      />,
    );
    expect(screen.getByTestId('companion-run-live-activity').textContent).toContain(
      '正在执行浏览器自检',
    );
    expect(screen.getByTestId('companion-run-live-activity').textContent).not.toContain('browser');

    // Once completed, live activity disappears.
    rerender(
      <CompanionPanel
        open
        activeTab="tracks"
        displayName="Ailora"
        presence="idle"
        progress="idle"
        liveVideoEnabled={false}
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        routines={[]}
        runs={[makeRun({ status: 'completed', summary_md: '已做好并保存。' })]}
        liveActivityByRunId={{
          [runningRun.id]: makeActivity({ phase: 'thinking', elapsed_ms: 10_000 }),
        }}
        requests={[]}
        identityDocs={[]}
        onChangeTab={vi.fn()}
        onClose={vi.fn()}
        onWhisperEditPortrait={vi.fn()}
        onInspectRun={vi.fn()}
        onInspectRequest={vi.fn()}
        onOpenIdentityDoc={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('companion-run-live-activity')).toBeNull();
  });

  it('renders AgentRelay live byte-unit subtitles intact with 2-line wrapping and atomic unit protection', async () => {
    const onClick = vi.fn();
    render(
      <AgentRelay
        hubLabel="Ailora"
        items={[
          {
            id: 'run_relay_bytes_1',
            title: '制作离线专注计时器',
            subtitle: '2/4 · 正在写入文件 · 18.4 KB',
            status: 'running',
            dataRunId: 'run_relay_bytes_1',
            dataStatus: 'running',
            dataProgress: 'working',
            onClick,
          },
          {
            id: 'run_relay_bytes_2',
            title: 'Offline Focus Timer',
            subtitle: '2/4 · Preparing build & checks · 1.2 MB',
            status: 'running',
            dataRunId: 'run_relay_bytes_2',
            dataStatus: 'running',
            dataProgress: 'working',
            onClick,
          },
        ]}
      />,
    );

    const subtitles = Array.from(
      document.querySelectorAll<HTMLElement>('[data-slot="agent-relay-subtitle"]'),
    );
    expect(subtitles).toHaveLength(2);

    const zhSubtitle = subtitles[0]!;
    expect(zhSubtitle.textContent).toBe('2/4 · 正在写入文件 · 18.4 KB');
    expect(zhSubtitle.classList.contains('truncate')).toBe(false);
    expect(zhSubtitle.classList.contains('line-clamp-2')).toBe(true);
    expect(zhSubtitle.classList.contains('break-words')).toBe(true);
    expect(zhSubtitle.classList.contains('tabular-nums')).toBe(true);
    expect(zhSubtitle.classList.contains('leading-snug')).toBe(true);

    const zhAtomicTokens = Array.from(
      zhSubtitle.querySelectorAll<HTMLElement>('span.whitespace-nowrap'),
    ).map((el) => el.textContent);
    expect(zhAtomicTokens).toContain('2/4');
    expect(zhAtomicTokens).toContain('18.4 KB');

    const enSubtitle = subtitles[1]!;
    expect(enSubtitle.textContent).toBe('2/4 · Preparing build & checks · 1.2 MB');
    expect(enSubtitle.classList.contains('truncate')).toBe(false);
    expect(enSubtitle.classList.contains('line-clamp-2')).toBe(true);
    const enAtomicTokens = Array.from(
      enSubtitle.querySelectorAll<HTMLElement>('span.whitespace-nowrap'),
    ).map((el) => el.textContent);
    expect(enAtomicTokens).toContain('1.2 MB');

    const firstCard = zhSubtitle.closest('button');
    expect(firstCard?.classList.contains('items-start')).toBe(true);
    const statusIcon = firstCard?.querySelector<HTMLElement>('[data-kind="running"]');
    expect(statusIcon?.classList.contains('mt-0.5')).toBe(true);

    cleanup();

    // End-to-end CompanionPanel -> ActiveRunsBoard -> AgentRelay live byte-unit subtitle check
    const copy = getCopy('zh-CN');
    const plannedRunningRun = makeRun({
      id: 'run_e4_planned_bytes',
      title: '制作离线专注计时器',
      status: 'running',
      has_plan: true,
      plan: {
        total: 4,
        done: 2,
        running: 1,
        blocked: 0,
        failed: 0,
        skipped: 0,
        pending: 1,
        current_step_id: 'step_3',
        current_step_title: '编写计时器核心界面',
        percent: 50,
      },
      live_activity: makeActivity({
        run_id: 'run_e4_planned_bytes',
        phase: 'writing_tool',
        tool_name: 'write',
        streamed_bytes: 18_842,
        elapsed_ms: 15_000,
      }),
    });

    render(
      <CompanionPanel
        open
        activeTab="tracks"
        displayName="Ailora"
        presence="working"
        progress="working"
        liveVideoEnabled={false}
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        routines={[]}
        runs={[plannedRunningRun]}
        requests={[]}
        identityDocs={[]}
        onChangeTab={vi.fn()}
        onClose={vi.fn()}
        onWhisperEditPortrait={vi.fn()}
        onInspectRun={vi.fn()}
        onInspectRequest={vi.fn()}
        onOpenIdentityDoc={vi.fn()}
      />,
    );

    const relaySubtitle = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-section="active"] [data-slot="agent-relay-subtitle"]',
      );
      expect(el).toBeTruthy();
      return el!;
    });
    expect(relaySubtitle.textContent).toBe('2/4 · 正在写入文件 · 18.4 KB');
    expect(relaySubtitle.classList.contains('truncate')).toBe(false);
    expect(relaySubtitle.classList.contains('line-clamp-2')).toBe(true);
    expect(
      Array.from(relaySubtitle.querySelectorAll('span.whitespace-nowrap')).map(
        (el) => el.textContent,
      ),
    ).toContain('18.4 KB');

    const historyLiveRow = screen.getByTestId('companion-run-live-activity');
    expect(historyLiveRow.textContent).toBe('2/4 · 正在写入文件 · 18.4 KB');
    expect(historyLiveRow.classList.contains('truncate')).toBe(false);
    expect(historyLiveRow.classList.contains('line-clamp-2')).toBe(true);
  });
});
