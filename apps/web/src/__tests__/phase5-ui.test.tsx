import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { DeviceDataSection } from '../components/settings/DeviceDataSection.js';
import { CommitmentDetailDialog } from '../components/CommitmentDetailDialog.js';
import { RoutineSetupSlipCard } from '../components/chat/slips/SlipCards.js';
import { getSettingsCopy } from '../lib/copy/settings-bundle.js';
import { getCopy } from '../lib/i18n.js';
import type {
  DetectedExternalAgentRecord,
  RoutineDetailPayload,
  RunnerDeviceRecord,
  RunnerPairingCodePayload,
  RunnerProfileCardRecord,
} from '../lib/types.js';

afterEach(() => cleanup());

function runnerProps(
  overrides: Partial<React.ComponentProps<typeof DeviceDataSection>> = {},
): React.ComponentProps<typeof DeviceDataSection> {
  const copy = getSettingsCopy('zh-CN');
  return {
    copy,
    locale: 'zh-CN',
    devices: [],
    latestInvite: null,
    onCreateInvite: async () => undefined,
    onRevokeDevice: async () => undefined,
    onExportBackup: async () => undefined,
    onRestoreBackup: async () => undefined,
    onNotify: vi.fn(),
    ...overrides,
  };
}

function makeRunnerDevice(overrides: Partial<RunnerDeviceRecord> = {}): RunnerDeviceRecord {
  return {
    id: 'rnr_1',
    display_name: '我的工作电脑',
    profiles: [
      {
        id: 'fake-coder',
        display_name: 'Fake Coder',
        runtime_kind: 'acp',
        capabilities: ['documents'],
        tool_families: ['files'],
        workspace_requirements: [],
        online: true,
        local_only: true,
        allowed_workspaces: ['D:\\work'],
      },
    ],
    allowed_workspaces: ['D:\\work', 'D:\\notes'],
    capabilities: {},
    paired_at: '2026-12-21T01:00:00.000Z',
    last_seen_at: '2026-12-21T02:00:00.000Z',
    revoked_at: null,
    created_at: '2026-12-21T01:00:00.000Z',
    online: true,
    ...overrides,
  };
}

describe('ADR-0071 Settings → 设备与备份 external runner UI', () => {
  it('shows honest local-unavailable copy when the runner feature is disabled and skips host CLI probing', () => {
    const onRefreshHostAgents = vi.fn(async () => undefined);
    render(<DeviceDataSection {...runnerProps({ runnerEnabled: false, onRefreshHostAgents })} />);
    const section = screen.getByTestId('runner-devices-section');
    expect(within(section).getByText('外部代理（本地运行器）')).toBeTruthy();
    expect(within(section).getByText(/当前未启用外部运行器/)).toBeTruthy();
    expect(within(section).queryByRole('button', { name: /生成配对码/ })).toBeNull();
    expect(onRefreshHostAgents).not.toHaveBeenCalled();
  });

  it('generates a pairing code, shows the one-time code and copies it', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const onCreateRunnerPairing = vi.fn(async () => undefined);
    const props = runnerProps({
      runnerEnabled: true,
      runnerDevices: [],
      latestRunnerPairing: null,
      onCreateRunnerPairing,
    });
    const { rerender } = render(<DeviceDataSection {...props} />);
    const section = screen.getByTestId('runner-devices-section');
    expect(within(section).getByText(/还没有接入的本地运行器/)).toBeTruthy();
    fireEvent.click(within(section).getByRole('button', { name: /生成配对码/ }));
    await vi.waitFor(() => expect(onCreateRunnerPairing).toHaveBeenCalledTimes(1));

    const pairing: RunnerPairingCodePayload = {
      pairing_code: 'pairing_code_value_abcdefghijklmnopqrstuvwxyz0123456789',
      expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      created_at: new Date().toISOString(),
    };
    rerender(
      <DeviceDataSection
        {...props}
        runnerPublicOrigin="https://ailora.example"
        latestRunnerPairing={pairing}
      />,
    );
    const codeBox = screen.getByTestId('runner-pairing-code');
    expect(within(codeBox).getByText(pairing.pairing_code)).toBeTruthy();
    expect(within(codeBox).getByText(/ailora-runner --config/)).toBeTruthy();
    const pairCmdBox = screen.getByTestId('runner-pair-command');
    expect(
      within(pairCmdBox).getByText(
        new RegExp(
          `ailora-runner pair --server "wss://ailora\\.example" --code "${pairing.pairing_code}"`,
        ),
      ),
    ).toBeTruthy();
    fireEvent.click(within(pairCmdBox).getByRole('button', { name: '复制配对命令' }));
    expect(writeText).toHaveBeenCalledWith(
      expect.stringContaining(
        `ailora-runner pair --server "wss://ailora.example" --code "${pairing.pairing_code}"`,
      ),
    );
    expect(within(codeBox).getByText('复制配对码')).toBeTruthy();
    fireEvent.click(within(codeBox).getByRole('button', { name: '复制配对码' }));
    expect(writeText).toHaveBeenCalledWith(pairing.pairing_code);
    expect(within(codeBox).getByText('已复制')).toBeTruthy();
  });

  it('renders detected host CLIs with install/bridge/login guidance and refresh action', async () => {
    const onRefreshHostAgents = vi.fn(async () => undefined);
    const hostAgents: DetectedExternalAgentRecord[] = [
      {
        id: 'claude-code',
        display_name: 'Claude Code',
        status: 'needs_bridge',
        acp_command: null,
        acp_args: [],
        base_command: 'claude',
        base_installed: true,
        version: '1.0.40',
        install_command: 'npm install -g @anthropic-ai/claude-code',
        bridge_install_command: 'npm install -g @agentclientprotocol/claude-agent-acp',
        login_command: 'claude',
        capabilities: ['code'],
        tool_families: ['files'],
      },
      {
        id: 'gemini',
        display_name: 'Gemini CLI',
        status: 'ready',
        acp_command: 'gemini',
        acp_args: ['--acp'],
        base_command: 'gemini',
        base_installed: true,
        version: '0.5.0',
        install_command: 'npm install -g @google/gemini-cli',
        bridge_install_command: null,
        login_command: 'gemini',
        capabilities: ['code'],
        tool_families: ['files'],
      },
    ];
    render(
      <DeviceDataSection
        {...runnerProps({
          runnerEnabled: true,
          hostAgents,
          hostAgentsError: true,
          onRefreshHostAgents,
        })}
      />,
    );
    const hostPanel = screen.getByTestId('host-agents-panel');
    expect(within(hostPanel).getByRole('alert')).toBeTruthy();
    expect(within(hostPanel).getByText('Claude Code')).toBeTruthy();
    expect(within(hostPanel).getByText('需装桥接')).toBeTruthy();
    expect(
      within(hostPanel).getByText('npm install -g @agentclientprotocol/claude-agent-acp'),
    ).toBeTruthy();
    expect(
      within(hostPanel).getByRole('button', { name: '复制 Claude Code 安装命令' }),
    ).toBeTruthy();
    expect(within(hostPanel).getByText('Gemini CLI')).toBeTruthy();
    expect(within(hostPanel).getByText('已就绪')).toBeTruthy();
    fireEvent.click(within(hostPanel).getByRole('button', { name: '重新检测' }));
    await vi.waitFor(() => expect(onRefreshHostAgents).toHaveBeenCalledWith(true));
  });

  it('displays external execution backend on RoutineSetupSlipCard before approval', () => {
    render(
      <RoutineSetupSlipCard
        msgId="msg_slip_1"
        slip={{
          id: 'slip_1',
          kind: 'routine_setup',
          title: '每日仓库巡检',
          prompt: '按「每天 09:00」由外部代理「claude-code」自动办理「每日仓库巡检」吗？',
          worker_adapter: 'acp',
          target_agent: 'claude-code',
        }}
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        offerFoldRefs={{ current: new Map() }}
        onRevealOfferFold={() => undefined}
        onDecide={() => undefined}
      />,
    );
    const execLine = screen.getByTestId('routine-setup-executor');
    expect(execLine.textContent).toContain('执行方式：');
    expect(execLine.textContent).toContain('claude-code');
  });

  it('lets users choose execution backend on agent routines in CommitmentDetailDialog', async () => {
    const onChangeExecutionBackend = vi.fn(async () => undefined);
    const externalProfiles: RunnerProfileCardRecord[] = [
      {
        id: 'claude-code',
        display_name: 'Claude Code',
        runtime_kind: 'acp',
        capabilities: ['code'],
        tool_families: ['files'],
        workspace_requirements: [],
        online: true,
        local_only: true,
        allowed_workspaces: ['/work/repo'],
        runner_device_id: 'rnr_1',
        runner_device_name: 'Studio Mac',
      },
      {
        id: 'a2a:research-bot',
        display_name: 'Research Bot',
        runtime_kind: 'a2a',
        capabilities: ['research'],
        tool_families: ['a2a'],
        workspace_requirements: [],
        online: true,
        local_only: false,
        allowed_workspaces: [],
      },
    ];
    const detail: RoutineDetailPayload = {
      routine: {
        id: 'rtn_1',
        title: '每日代码巡检',
        cron_expr: '0 9 * * *',
        sop_id: null,
        enabled: 1,
        next_run_at: '2026-12-28T01:00:00.000Z',
        kind: 'agent',
        permission_mode: 'auto',
        worker_adapter: 'builtin',
        target_agent: null,
        runner_device_id: null,
      },
      config: {
        intent: 'Run repository tests',
        kind: 'agent',
        permission_mode: 'auto',
        worker_adapter: 'builtin',
        one_shot: false,
      },
      history: [],
    };
    render(
      <CommitmentDetailDialog
        open
        detail={detail}
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        externalProfiles={externalProfiles}
        onClose={() => undefined}
        onToggleEnabled={async () => undefined}
        onChangePermission={async () => undefined}
        onChangeExecutionBackend={onChangeExecutionBackend}
        onEditInChat={() => undefined}
        onTriggerNow={async () => undefined}
        onDelete={async () => undefined}
        onInspectRun={() => undefined}
      />,
    );
    const row = screen.getByTestId('commitment-execution-backend-row');
    const select = within(row).getByRole('combobox', { name: '执行方式' }) as HTMLSelectElement;
    expect(select.value).toBe('builtin');
    fireEvent.change(select, {
      target: { value: JSON.stringify(['acp', 'rnr_1', 'claude-code']) },
    });
    await vi.waitFor(() =>
      expect(onChangeExecutionBackend).toHaveBeenCalledWith('rtn_1', {
        worker_adapter: 'acp',
        target_agent: 'claude-code',
        runner_device_id: 'rnr_1',
      }),
    );

    // Historical read-only adapter renders honestly as unavailable and can be migrated back to builtin.
    cleanup();
    const onMigrate = vi.fn(async () => undefined);
    render(
      <CommitmentDetailDialog
        open
        detail={{
          ...detail,
          routine: { ...detail.routine, worker_adapter: 'claude_code' },
          config: { ...detail.config, worker_adapter: 'claude_code' },
        }}
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        externalProfiles={externalProfiles}
        onClose={() => undefined}
        onToggleEnabled={async () => undefined}
        onChangePermission={async () => undefined}
        onChangeExecutionBackend={onMigrate}
        onEditInChat={() => undefined}
        onTriggerNow={async () => undefined}
        onDelete={async () => undefined}
        onInspectRun={() => undefined}
      />,
    );
    const histRow = screen.getByTestId('commitment-execution-backend-row');
    expect(within(histRow).getByTestId('commitment-execution-status').textContent).toBe('未连接');
    const histSelect = within(histRow).getByRole('combobox', {
      name: '执行方式',
    }) as HTMLSelectElement;
    expect(histSelect.value).not.toBe('builtin');
    fireEvent.change(histSelect, { target: { value: 'builtin' } });
    await vi.waitFor(() =>
      expect(onMigrate).toHaveBeenCalledWith('rtn_1', {
        worker_adapter: 'builtin',
        target_agent: null,
        runner_device_id: null,
      }),
    );
  });

  it('lists runner devices with status, profiles/workspaces and two-step revocation', async () => {
    const onRevokeRunnerDevice = vi.fn(async () => undefined);
    const onNotify = vi.fn();
    const onlineDevice = makeRunnerDevice();
    const offlineDevice = makeRunnerDevice({
      id: 'rnr_2',
      display_name: '备用电脑',
      online: false,
      profiles: [],
      allowed_workspaces: [],
    });
    const revokedDevice = makeRunnerDevice({
      id: 'rnr_revoked',
      display_name: '已移除电脑',
      revoked_at: '2026-12-21T03:00:00.000Z',
    });
    render(
      <DeviceDataSection
        {...runnerProps({
          runnerEnabled: true,
          runnerDevices: [onlineDevice, offlineDevice, revokedDevice],
          onRevokeRunnerDevice,
          onNotify,
        })}
      />,
    );
    const section = screen.getByTestId('runner-devices-section');
    expect(within(section).getByText('我的工作电脑')).toBeTruthy();
    expect(within(section).getByText('在线')).toBeTruthy();
    expect(within(section).getByText('备用电脑')).toBeTruthy();
    expect(within(section).getByText('离线')).toBeTruthy();
    expect(within(section).queryByText('已移除电脑')).toBeNull();
    expect(within(section).getAllByText('1 个代理配置')).toHaveLength(1);
    expect(within(section).getByText('2 个工作区可授权')).toBeTruthy();

    const row = within(section).getByText('我的工作电脑').closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: '移除' }));
    expect(within(row).getByText('移除这台运行器？')).toBeTruthy();
    fireEvent.click(within(row).getByRole('button', { name: '确认移除' }));
    await vi.waitFor(() => expect(onRevokeRunnerDevice).toHaveBeenCalledWith('rnr_1'));
    await vi.waitFor(() =>
      expect(onNotify).toHaveBeenCalledWith('已移除该运行器，正在运行的任务会立即停止。', 'info'),
    );
  });

  it('keeps English runner copy ASCII and localized', () => {
    const en = getSettingsCopy('en-US');
    const bundle = [
      en.settings.devices.runnerEyebrow,
      en.settings.devices.runnerTitle,
      en.settings.devices.runnerDesc,
      en.settings.devices.runnerDisabled,
      en.settings.devices.runnerEmpty,
      en.settings.devices.runnerGenerateBtn,
      en.settings.devices.runnerGeneratingBtn,
      en.settings.devices.runnerPairingCodeLabel,
      en.settings.devices.runnerCopyCodeAria,
      en.settings.devices.runnerCopyCodeBtn,
      en.settings.devices.runnerPairCommandLabel,
      en.settings.devices.runnerCopyCommandAria,
      en.settings.devices.runnerCopyCommandBtn,
      en.settings.devices.runnerWorkspacePlaceholder,
      en.settings.devices.runnerCodeExpiresTemplate,
      en.settings.devices.runnerPairingSteps,
      en.settings.devices.runnerOnline,
      en.settings.devices.runnerOffline,
      en.settings.devices.runnerProfilesTemplate,
      en.settings.devices.runnerWorkspacesTemplate,
      en.settings.devices.runnerLastSeenPrefix,
      en.settings.devices.runnerRemovePrompt,
      en.settings.devices.runnerRemoveConfirmBtn,
      en.settings.devices.runnerRemoveBtn,
      en.settings.devices.runnerRemovedToast,
      en.settings.devices.runnerHostCliTitle,
      en.settings.devices.runnerHostCliDesc,
      en.settings.devices.runnerHostCliRefreshBtn,
      en.settings.devices.runnerHostCliLoading,
      en.settings.devices.runnerHostCliError,
      en.settings.devices.runnerHostCliStatusReady,
      en.settings.devices.runnerHostCliStatusNeedsBridge,
      en.settings.devices.runnerHostCliStatusMissing,
      en.settings.devices.runnerHostCliInstallPrefix,
      en.settings.devices.runnerHostCliBridgePrefix,
      en.settings.devices.runnerHostCliLoginPrefix,
      en.settings.devices.runnerHostCliCopyCmdBtn,
      en.settings.devices.runnerHostCliCopyCmdAriaTemplate,
      en.settings.devices.runnerA2aHeading,
      en.settings.devices.runnerWorkflowHint,
    ].join(' ');
    expect(bundle).toContain('External agents (local runner)');
    expect(bundle).toContain('AILORA_RUNNER_ENABLED=true');
    expect(/[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/.test(bundle)).toBe(false);
  });
});
