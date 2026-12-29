import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import type { RunLiveActivity } from '@ailora/protocol';
import { CompanionPanel } from '../components/CompanionPanel.js';
import { FootprintDetailDialog } from '../components/FootprintDetailDialog.js';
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
    ).toBe('正在核验成品');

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
      '正在核验页面交互 · 0:08',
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
});
