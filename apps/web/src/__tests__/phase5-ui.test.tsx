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
    fireEvent.click(within(section).getByTestId('runner-manual-pairing-disclosure-trigger'));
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
    // Error stays visible at L1 while hostAgents disclosure starts collapsed with readiness summary
    expect(within(hostPanel).getByRole('alert')).toBeTruthy();
    const hostTrigger = within(hostPanel).getByTestId('host-agents-disclosure-trigger');
    expect(hostTrigger.getAttribute('aria-expanded')).toBe('false');
    expect(within(hostPanel).getByTestId('host-agents-summary-badge').textContent).toContain(
      '已就绪 1/2',
    );
    expect(within(hostPanel).queryByText('Claude Code')).toBeNull();
    // Expanding shows the full agent list, install commands, and refresh action
    fireEvent.click(hostTrigger);
    expect(hostTrigger.getAttribute('aria-expanded')).toBe('true');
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
      en.settings.devices.localHostTitle,
      en.settings.devices.localHostDesc,
      en.settings.devices.localHostEnableBtn,
      en.settings.devices.localHostDisableBtn,
      en.settings.devices.localHostErrorFallback,
      en.settings.devices.hostInstallBtn,
      en.settings.devices.hostInstallConfirmPrompt,
      en.settings.devices.hostLoginBtn,
      en.settings.devices.hostLoginModeDevice,
      en.settings.devices.hostLoginModeCode,
      en.settings.devices.hostLoginModeCallback,
      en.settings.devices.hostLoginModeKey,
      en.settings.devices.hostLoginCallbackHint,
      en.settings.devices.hostLoginFailedFallback,
    ].join(' ');
    expect(bundle).toContain('External agents (local runner)');
    expect(bundle).toContain('AILORA_RUNNER_ENABLED=true');
    expect(/[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/.test(bundle)).toBe(false);
  });

  it('ADR-0102: supports 1-click same-host enable/disable, 1-click CLI install, and in-app headless login', async () => {
    const onEnableLocalHostRunner = vi.fn(async () => undefined);
    const onDisableLocalHostRunner = vi.fn(async () => undefined);
    const onInstallHostAgent = vi.fn(async (agentId: string, bridgeOnly: boolean) => ({
      job_id: 'inst_1',
      agent_id: agentId,
      status: 'running' as const,
      packages: bridgeOnly ? ['@zed-industries/codex-acp'] : ['@openai/codex'],
      started_at: new Date().toISOString(),
      finished_at: null,
      error_code: null,
      error_message: null,
      log_tail: '',
    }));
    const onStartHostAgentLogin = vi.fn(
      async (
        agentId: string,
        mode: 'device_code' | 'oauth_code_paste' | 'oauth_callback_replay' | 'api_key',
      ) => ({
        session_id: 'lgn_1',
        agent_id: agentId,
        mode,
        status: 'awaiting_code' as const,
        auth_url: 'https://accounts.google.com/o/oauth2/auth?client=agy',
        user_code: null,
        message: null,
        started_at: new Date().toISOString(),
        finished_at: null,
        expires_at: new Date(Date.now() + 600_000).toISOString(),
      }),
    );
    const onSubmitHostAgentLogin = vi.fn(async (agentId: string) => ({
      session_id: 'lgn_1',
      agent_id: agentId,
      mode: 'oauth_code_paste' as const,
      status: 'completed' as const,
      auth_url: null,
      user_code: null,
      message: null,
      started_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 600_000).toISOString(),
    }));
    const onRefreshHostAgents = vi.fn(async () => undefined);
    const hostAgents: DetectedExternalAgentRecord[] = [
      {
        id: 'codex',
        display_name: 'Codex CLI',
        status: 'not_installed',
        acp_command: null,
        acp_args: [],
        base_command: 'codex',
        base_installed: false,
        version: null,
        install_command: 'npm install -g @openai/codex',
        bridge_install_command: 'npm install -g @zed-industries/codex-acp',
        login_command: 'codex login --device-auth',
        auto_installable: true,
        managed_install: false,
        login_modes: ['device_code', 'api_key'],
        auth_status: 'unknown',
        credential_env_options: [{ env_var: 'OPENAI_API_KEY', label: 'OpenAI API Key' }],
        capabilities: ['code'],
        tool_families: ['files'],
      },
      {
        id: 'agy',
        display_name: 'AGY CLI',
        status: 'ready',
        acp_command: 'agy',
        acp_args: ['acp'],
        base_command: 'agy',
        base_installed: true,
        version: '1.5.0',
        install_command: 'agy --version',
        bridge_install_command: null,
        login_command: 'agy login --no-browser',
        auto_installable: false,
        managed_install: false,
        login_modes: ['oauth_code_paste'],
        auth_status: 'signed_out',
        credential_env_options: [],
        capabilities: ['code'],
        tool_families: ['files'],
      },
    ];

    render(
      <DeviceDataSection
        {...runnerProps({
          runnerEnabled: true,
          hostAgents,
          localHostRunner: {
            enabled: false,
            running: false,
            online: false,
            device_id: null,
            display_name: null,
            workspaces: [],
            default_workspace: '/data/external-workspaces/default',
            profile_ids: [],
            last_error: null,
            started_at: null,
          },
          onRefreshHostAgents,
          onEnableLocalHostRunner,
          onDisableLocalHostRunner,
          onInstallHostAgent,
          onStartHostAgentLogin,
          onSubmitHostAgentLogin,
        })}
      />,
    );

    // 1-click same-host enable
    const localCard = screen.getByTestId('local-host-runner-card');
    fireEvent.click(within(localCard).getByRole('button', { name: '一键启用本机代理' }));
    await vi.waitFor(() => expect(onEnableLocalHostRunner).toHaveBeenCalledTimes(1));

    // Expand collapsed hostAgents disclosure before interacting with individual assistant rows
    fireEvent.click(screen.getByTestId('host-agents-disclosure-trigger'));

    // 1-click install with explicit confirmation for Codex
    const codexRow = screen.getByTestId('host-agent-row-codex');
    fireEvent.click(within(codexRow).getByRole('button', { name: '一键安装' }));
    fireEvent.click(within(codexRow).getByRole('button', { name: '确认安装' }));
    await vi.waitFor(() => expect(onInstallHostAgent).toHaveBeenCalledWith('codex', false));

    // In-app headless login for AGY CLI (URL + code paste)
    const agyRow = screen.getByTestId('host-agent-row-agy');
    fireEvent.click(within(agyRow).getByRole('button', { name: '应用内登录' }));
    const drawer = within(agyRow).getByTestId('host-agent-login-drawer');
    fireEvent.click(within(drawer).getByRole('button', { name: '获取登录链接' }));
    await vi.waitFor(() =>
      expect(onStartHostAgentLogin).toHaveBeenCalledWith('agy', 'oauth_code_paste'),
    );
    const authLink = await within(drawer).findByRole('link', { name: /打开授权页/ });
    expect(authLink.getAttribute('href')).toContain('https://accounts.google.com/o/oauth2/auth');
    fireEvent.change(within(drawer).getByPlaceholderText(/粘贴网页授权验证码/), {
      target: { value: '4/0A-agy-test-code' },
    });
    fireEvent.click(within(drawer).getByRole('button', { name: '完成登录' }));
    await vi.waitFor(() =>
      expect(onSubmitHostAgentLogin).toHaveBeenCalledWith('agy', {
        session_id: 'lgn_1',
        code: '4/0A-agy-test-code',
      }),
    );
  });

  it('ADR-0102 R2: does not resurrect cancelled login sessions from late poll responses and localizes ZH error banners', async () => {
    vi.useFakeTimers();
    try {
      type PollResult = {
        session_id: string;
        agent_id: string;
        mode: 'device_code';
        status: 'awaiting_browser';
        auth_url: string;
        user_code: string;
        message: null;
        started_at: string;
        finished_at: null;
        expires_at: string;
      };
      const latePollBox: { resolve: ((value: PollResult) => void) | null } = { resolve: null };
      const onStartHostAgentLogin = vi.fn(async () => ({
        session_id: 'lgn_cancel_race_1',
        agent_id: 'codex',
        mode: 'device_code' as const,
        status: 'awaiting_browser' as const,
        auth_url: 'https://auth.openai.com/codex/device',
        user_code: 'RACE-9999',
        message: null,
        started_at: new Date().toISOString(),
        finished_at: null,
        expires_at: new Date(Date.now() + 600_000).toISOString(),
      }));
      const onPollHostAgentLogin = vi.fn(
        () =>
          new Promise<PollResult>((resolve) => {
            latePollBox.resolve = resolve;
          }),
      );
      const cancelBox: { resolve: (() => void) | null } = { resolve: null };
      const onCancelHostAgentLogin = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            cancelBox.resolve = resolve;
          }),
      );

      render(
        <DeviceDataSection
          {...runnerProps({
            runnerEnabled: true,
            localHostRunner: {
              enabled: true,
              running: false,
              online: false,
              device_id: null,
              display_name: null,
              workspaces: [],
              default_workspace: '/data/external-workspaces/default',
              profile_ids: [],
              last_error: 'Raw English stack error should not leak in ZH',
              started_at: null,
            },
            hostAgents: [
              {
                id: 'codex',
                display_name: 'Codex CLI',
                status: 'ready',
                acp_command: 'codex-acp',
                acp_args: [],
                base_command: 'codex',
                base_installed: true,
                version: '0.9.1',
                install_command: 'npm install -g @openai/codex',
                bridge_install_command: 'npm install -g @zed-industries/codex-acp',
                login_command: 'codex login --device-auth',
                auto_installable: true,
                managed_install: true,
                login_modes: ['device_code', 'api_key'],
                auth_status: 'signed_out',
                credential_env_options: [{ env_var: 'OPENAI_API_KEY', label: 'OpenAI API Key' }],
                capabilities: ['code'],
                tool_families: ['files'],
              },
            ],
            onEnableLocalHostRunner: vi.fn(async () => undefined),
            onStartHostAgentLogin,
            onSubmitHostAgentLogin: vi.fn(async () => ({
              session_id: 'lgn_unused',
              agent_id: 'codex',
              mode: 'api_key' as const,
              status: 'completed' as const,
              auth_url: null,
              user_code: null,
              message: null,
              started_at: new Date().toISOString(),
              finished_at: new Date().toISOString(),
              expires_at: new Date(Date.now() + 600_000).toISOString(),
            })),
            onPollHostAgentLogin,
            onCancelHostAgentLogin,
          })}
        />,
      );

      // ZH locale shows localized fallback instead of raw English last_error
      const localCard = screen.getByTestId('local-host-runner-card');
      expect(within(localCard).getByRole('alert').textContent).toContain('本机代理当前启动异常');
      expect(within(localCard).getByRole('alert').textContent).not.toContain('Raw English stack');

      // Start device_code login, trigger an in-flight poll, cancel BEFORE poll resolves, then resolve poll
      fireEvent.click(screen.getByTestId('host-agents-disclosure-trigger'));
      const codexRow = screen.getByTestId('host-agent-row-codex');
      fireEvent.click(within(codexRow).getByRole('button', { name: '应用内登录' }));
      const drawer = within(codexRow).getByTestId('host-agent-login-drawer');
      fireEvent.click(within(drawer).getByRole('button', { name: '获取登录链接' }));
      await vi.waitFor(() => expect(within(drawer).getByText('RACE-9999')).toBeTruthy());

      await vi.advanceTimersByTimeAsync(2000);
      expect(onPollHostAgentLogin).toHaveBeenCalledTimes(1);

      // Cancel while poll promise is still in flight — passes session_id and holds busy lock
      fireEvent.click(within(drawer).getByRole('button', { name: '取消' }));
      expect(onCancelHostAgentLogin).toHaveBeenCalledWith('codex', 'lgn_cancel_race_1');
      expect(within(drawer).queryByText('RACE-9999')).toBeNull();
      expect(
        (within(drawer).getByRole('button', { name: /正在获取|获取登录链接/ }) as HTMLButtonElement)
          .disabled,
      ).toBe(true);
      cancelBox.resolve?.();
      await Promise.resolve();
      await Promise.resolve();

      // Late poll resolves — MUST NOT resurrect RACE-9999
      latePollBox.resolve?.({
        session_id: 'lgn_cancel_race_1',
        agent_id: 'codex',
        mode: 'device_code',
        status: 'awaiting_browser',
        auth_url: 'https://auth.openai.com/codex/device',
        user_code: 'RACE-9999',
        message: null,
        started_at: new Date().toISOString(),
        finished_at: null,
        expires_at: new Date(Date.now() + 600_000).toISOString(),
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(within(drawer).queryByText('RACE-9999')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('ADR-0102 R4: polls slow post-submit oauth_code_paste session until completed', async () => {
    vi.useFakeTimers();
    try {
      const onStartHostAgentLogin = vi.fn(async () => ({
        session_id: 'lgn_slow_1',
        agent_id: 'agy',
        mode: 'oauth_code_paste' as const,
        status: 'awaiting_code' as const,
        auth_url: 'https://accounts.google.com/o/oauth2/auth?client=agy',
        user_code: null,
        message: null,
        started_at: new Date().toISOString(),
        finished_at: null,
        expires_at: new Date(Date.now() + 600_000).toISOString(),
      }));
      const onSubmitHostAgentLogin = vi.fn(async () => ({
        session_id: 'lgn_slow_1',
        agent_id: 'agy',
        mode: 'oauth_code_paste' as const,
        status: 'awaiting_code' as const,
        auth_url: 'https://accounts.google.com/o/oauth2/auth?client=agy',
        user_code: null,
        message: null,
        started_at: new Date().toISOString(),
        finished_at: null,
        expires_at: new Date(Date.now() + 600_000).toISOString(),
      }));
      const onPollHostAgentLogin = vi.fn(async () => ({
        session_id: 'lgn_slow_1',
        agent_id: 'agy',
        mode: 'oauth_code_paste' as const,
        status: 'completed' as const,
        auth_url: null,
        user_code: null,
        message: null,
        started_at: new Date().toISOString(),
        finished_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 600_000).toISOString(),
      }));
      const onRefreshHostAgents = vi.fn(async () => undefined);

      render(
        <DeviceDataSection
          {...runnerProps({
            runnerEnabled: true,
            hostAgents: [
              {
                id: 'agy',
                display_name: 'AGY CLI',
                status: 'ready',
                acp_command: 'agy',
                acp_args: ['acp'],
                base_command: 'agy',
                base_installed: true,
                version: '1.5.2',
                install_command: 'agy --version',
                bridge_install_command: null,
                login_command: 'agy login --no-browser',
                auto_installable: false,
                managed_install: false,
                login_modes: ['oauth_code_paste'],
                auth_status: 'signed_out',
                credential_env_options: [],
                capabilities: ['code'],
                tool_families: ['files'],
              },
            ],
            onStartHostAgentLogin,
            onSubmitHostAgentLogin,
            onPollHostAgentLogin,
            onRefreshHostAgents,
          })}
        />,
      );

      fireEvent.click(screen.getByTestId('host-agents-disclosure-trigger'));
      const agyRow = screen.getByTestId('host-agent-row-agy');
      fireEvent.click(within(agyRow).getByRole('button', { name: '应用内登录' }));
      const drawer = within(agyRow).getByTestId('host-agent-login-drawer');
      fireEvent.click(within(drawer).getByRole('button', { name: '获取登录链接' }));
      await vi.waitFor(() =>
        expect(within(drawer).getByPlaceholderText(/粘贴网页授权验证码/)).toBeTruthy(),
      );

      fireEvent.change(within(drawer).getByPlaceholderText(/粘贴网页授权验证码/), {
        target: { value: '4/0A-slow-code' },
      });
      fireEvent.click(within(drawer).getByRole('button', { name: '完成登录' }));
      await vi.waitFor(() => expect(onSubmitHostAgentLogin).toHaveBeenCalledTimes(1));
      // Wait for onSubmitHostAgentLogin .then() to flush, clear input, and arm slow-completion polling
      await vi.waitFor(() =>
        expect(
          (within(drawer).getByPlaceholderText(/粘贴网页授权验证码/) as HTMLInputElement).value,
        ).toBe(''),
      );

      await vi.advanceTimersByTimeAsync(2000);
      await vi.waitFor(() => expect(onPollHostAgentLogin).toHaveBeenCalledWith('agy'));
      await vi.waitFor(() => expect(onRefreshHostAgents).toHaveBeenCalledWith(true));
      await vi.waitFor(() =>
        expect(within(agyRow).queryByTestId('host-agent-login-drawer')).toBeNull(),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('ADR-0102 R5: refuses to render non-https auth_url anchors in login drawer', async () => {
    const onStartHostAgentLogin = vi.fn(async () => ({
      session_id: 'lgn_bad_url',
      agent_id: 'agy',
      mode: 'oauth_code_paste' as const,
      status: 'awaiting_code' as const,
      auth_url: 'javascript:alert(1)',
      user_code: null,
      message: null,
      started_at: new Date().toISOString(),
      finished_at: null,
      expires_at: new Date(Date.now() + 600_000).toISOString(),
    }));
    render(
      <DeviceDataSection
        {...runnerProps({
          runnerEnabled: true,
          hostAgents: [
            {
              id: 'agy',
              display_name: 'AGY CLI',
              status: 'ready',
              acp_command: 'agy',
              acp_args: ['acp'],
              base_command: 'agy',
              base_installed: true,
              version: '1.5.2',
              install_command: 'agy --version',
              bridge_install_command: null,
              login_command: 'agy login --no-browser',
              auto_installable: false,
              managed_install: false,
              login_modes: ['oauth_code_paste'],
              auth_status: 'signed_out',
              credential_env_options: [],
              capabilities: ['code'],
              tool_families: ['files'],
            },
          ],
          onStartHostAgentLogin,
          onSubmitHostAgentLogin: vi.fn(async () => ({
            session_id: 'lgn_bad_url',
            agent_id: 'agy',
            mode: 'oauth_code_paste' as const,
            status: 'completed' as const,
            auth_url: null,
            user_code: null,
            message: null,
            started_at: new Date().toISOString(),
            finished_at: new Date().toISOString(),
            expires_at: new Date(Date.now() + 600_000).toISOString(),
          })),
        })}
      />,
    );
    fireEvent.click(screen.getByTestId('host-agents-disclosure-trigger'));
    const agyRow = screen.getByTestId('host-agent-row-agy');
    const loginToggle = within(agyRow).getByRole('button', { name: '应用内登录' });
    expect(loginToggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(loginToggle);
    expect(within(agyRow).getByRole('button', { name: '收起' }).getAttribute('aria-expanded')).toBe(
      'true',
    );
    const drawer = within(agyRow).getByTestId('host-agent-login-drawer');
    fireEvent.click(within(drawer).getByRole('button', { name: '获取登录链接' }));
    await vi.waitFor(() =>
      expect(within(drawer).getByPlaceholderText(/粘贴网页授权验证码/)).toBeTruthy(),
    );
    expect(within(drawer).queryByRole('link', { name: /打开授权页/ })).toBeNull();
  });
});
