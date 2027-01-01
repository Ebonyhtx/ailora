import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TopCompanionBar } from '../components/TopCompanionBar.js';
import { PluginsSection } from '../components/settings/PluginsSection.js';
import { DeviceDataSection } from '../components/settings/DeviceDataSection.js';
import { getCopy } from '../lib/i18n.js';
import { getSettingsCopy } from '../lib/copy/settings-bundle.js';
import type {
  DetectedExternalAgentRecord,
  McpServerRecord,
  PluginRecord,
  RunnerPairingCodePayload,
  ThreadRecord,
} from '../lib/types.js';

afterEach(() => cleanup());

const NOW_ISO = '2026-12-31T00:00:00.000Z';

function baseTopBarProps(
  overrides: Partial<React.ComponentProps<typeof TopCompanionBar>> = {},
): React.ComponentProps<typeof TopCompanionBar> {
  const mainThread: ThreadRecord = {
    id: 'thread_main',
    kind: 'main',
    title: '主线对话',
    parent_thread_id: null,
    parent_message_id: null,
    pinned: 0,
    archived_at: null,
    created_at: NOW_ISO,
    updated_at: NOW_ISO,
  };
  return {
    copy: getCopy('zh-CN'),
    displayName: 'Ailora',
    presence: 'idle',
    progress: 'idle',
    liveVideoEnabled: false,
    ribbonOpen: false,
    companionPanelOpen: false,
    workspaceView: 'dialogue',
    activeBoardId: null,
    threads: [mainThread],
    activeThreadId: 'thread_main',
    pinnedBoards: [],
    onClickCompanion: vi.fn(),
    onFoldRibbon: vi.fn(),
    onClickDialogueIcon: vi.fn(),
    onOpenWatch: vi.fn(),
    onOpenCollection: vi.fn(),
    onOpenBoard: vi.fn(),
    onWhisperCreateApp: vi.fn(),
    onOpenSearch: vi.fn(),
    onOpenSettings: vi.fn(),
    onSelectThread: vi.fn(),
    onCreateBranch: vi.fn(async () => undefined),
    onRenameBranch: vi.fn(async () => undefined),
    onTogglePinBranch: vi.fn(async () => undefined),
    onToggleArchiveBranch: vi.fn(async () => undefined),
    onDeleteBranch: vi.fn(async () => undefined),
    ...overrides,
  };
}

function baseDeviceProps(
  overrides: Partial<React.ComponentProps<typeof DeviceDataSection>> = {},
): React.ComponentProps<typeof DeviceDataSection> {
  return {
    copy: getSettingsCopy('zh-CN'),
    locale: 'zh-CN',
    devices: [],
    latestInvite: null,
    onCreateInvite: vi.fn(async () => undefined),
    onRevokeDevice: vi.fn(async () => undefined),
    onExportBackup: vi.fn(async () => undefined),
    onRestoreBackup: vi.fn(async () => undefined),
    onNotify: vi.fn(),
    runnerEnabled: true,
    runnerDevices: [],
    runnerPublicOrigin: 'https://ailora.example',
    runnerAllowInsecureLoopback: false,
    externalProfiles: [],
    latestRunnerPairing: null,
    onCreateRunnerPairing: vi.fn(async () => undefined),
    onRevokeRunnerDevice: vi.fn(async () => undefined),
    onEnableLocalHostRunner: vi.fn(async () => undefined),
    onDisableLocalHostRunner: vi.fn(async () => undefined),
    onRefreshHostAgents: vi.fn(async () => undefined),
    ...overrides,
  };
}

describe('Batch-5 Task 5B: TopCompanionBar aria-expanded & Settings L2 geek-zone disclosures', () => {
  it('reflects aria-expanded accurately on #topCompanionTrigger without altering click behavior', () => {
    const onClickCompanion = vi.fn();
    const props = baseTopBarProps({
      ribbonOpen: false,
      companionPanelOpen: false,
      onClickCompanion,
    });
    const { rerender } = render(<TopCompanionBar {...props} />);
    const trigger = document.getElementById('topCompanionTrigger') as HTMLButtonElement;
    expect(trigger).toBeTruthy();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(trigger);
    expect(onClickCompanion).toHaveBeenCalledTimes(1);

    // Click 1 -> ribbon expanded
    rerender(<TopCompanionBar {...props} ribbonOpen={true} companionPanelOpen={false} />);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    // Click 2 -> companion panel opened
    rerender(<TopCompanionBar {...props} ribbonOpen={false} companionPanelOpen={true} />);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    // Back to idle dialogue with both closed
    rerender(<TopCompanionBar {...props} ribbonOpen={false} companionPanelOpen={false} />);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('unifies installed plugins and MCP servers into one list without manual add/import forms while keeping active errors and audit alerts at L1', async () => {
    const failingServer: McpServerRecord = {
      id: 'mcp_err_1',
      name: 'Notes MCP',
      transport: 'stdio',
      endpoint_or_cmd: 'npx',
      args: ['-y', '@demo/notes-mcp'],
      manifest_sha256: 'a'.repeat(64),
      allowlist: [],
      enabled: true,
      runtime_status: {
        state: 'error',
        last_error: '连接超时，请检查本机命令是否可用',
      },
      created_at: NOW_ISO,
      updated_at: NOW_ISO,
    };
    const plugin: PluginRecord = {
      name: 'demo-pack',
      display_name: 'Demo 插件',
      description: '示例扩展包',
      version: '1.0.0',
      source_type: 'upload',
      manifest_sha256: 'b'.repeat(64),
      built_in: false,
      enabled: true,
      status: 'ready',
      components: [],
      installed_at: NOW_ISO,
      updated_at: NOW_ISO,
    };
    const onAuditPlugins = vi.fn(async () => ({
      ok: false,
      plugins: 1,
      components: 1,
      quarantined: ['demo-pack'],
      invalid: [],
      unavailable: [],
    }));

    render(
      <PluginsSection
        locale="zh-CN"
        plugins={[plugin]}
        mcpServers={[failingServer]}
        onCreateMcpServer={vi.fn(async () => failingServer)}
        onImportPlugin={vi.fn(async () => {
          throw new Error('unused');
        })}
        onAuditPlugins={onAuditPlugins}
        onNotify={vi.fn()}
      />,
    );

    // ADR-0124 WS2 removes manual MCP add / plugin import forms in favor of chat-first install
    expect(screen.queryByTestId('mcp-advanced-disclosure-trigger')).toBeNull();
    expect(screen.queryByTestId('plugin-import-disclosure-trigger')).toBeNull();
    expect(screen.queryByTestId('mcp-add-form')).toBeNull();
    expect(screen.queryByTestId('plugin-import-form')).toBeNull();

    // Both packaged plugins and direct MCP servers appear in ONE unified list with active errors visible at L1
    expect(screen.getByTestId('unified-plugins-list')).toBeTruthy();
    expect(screen.getByText('Demo 插件')).toBeTruthy();
    expect(screen.getByText('Notes MCP')).toBeTruthy();
    expect(screen.getByText('连接超时，请检查本机命令是否可用')).toBeTruthy();

    // Triggering plugin audit alert surfaces role="alert" at L1
    fireEvent.click(screen.getByRole('button', { name: '检查' }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toBeTruthy();
    });
  });

  it('folds cross-device CLI manual pairing command block into L2 Disclosure while keeping 1-click host controls and errors at L1', () => {
    const pairing: RunnerPairingCodePayload = {
      pairing_code: '482910',
      expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
      created_at: NOW_ISO,
    };
    const hostAgents: DetectedExternalAgentRecord[] = [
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
        bridge_install_command: null,
        login_command: 'codex login',
        auto_installable: true,
        managed_install: true,
        login_modes: ['api_key'],
        auth_status: 'signed_in',
        capabilities: ['code'],
        tool_families: ['files'],
      },
    ];

    render(
      <DeviceDataSection
        {...baseDeviceProps({
          latestRunnerPairing: pairing,
          hostAgents,
          hostAgentsError: true,
          localHostRunner: {
            enabled: true,
            running: false,
            online: false,
            device_id: null,
            display_name: null,
            workspaces: [],
            default_workspace: '/data/external-workspaces/default',
            profile_ids: [],
            last_error: '本机代理启动失败，请重试',
            started_at: null,
          },
        })}
      />,
    );

    const section = screen.getByTestId('runner-devices-section');

    // Everyday 1-click same-host controls & active errors stay visible at L1
    const localCard = within(section).getByTestId('local-host-runner-card');
    expect(within(localCard).getByRole('button', { name: '同步代理' })).toBeTruthy();
    expect(within(localCard).getByRole('alert').textContent).toContain('本机代理启动失败');
    const hostPanel = within(section).getByTestId('host-agents-panel');
    expect(within(hostPanel).getByRole('alert')).toBeTruthy();

    // Cross-device CLI manual pairing disclosure is collapsed by default
    const pairingTrigger = within(section).getByTestId(
      'runner-manual-pairing-disclosure-trigger',
    ) as HTMLButtonElement;
    expect(pairingTrigger.getAttribute('aria-expanded')).toBe('false');
    expect(pairingTrigger.className).toContain('settings-email-advanced-toggle');
    expect(within(section).queryByTestId('runner-pairing-code')).toBeNull();
    expect(within(section).queryByTestId('runner-pair-command')).toBeNull();
    expect(within(section).queryByRole('button', { name: /生成配对码/ })).toBeNull();

    // 1 click expands cross-device CLI pairing controls & command block cleanly
    pairingTrigger.focus();
    fireEvent.click(pairingTrigger);
    expect(pairingTrigger.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(pairingTrigger);
    expect(within(section).getByRole('button', { name: '生成配对码' })).toBeTruthy();
    expect(within(section).getByTestId('runner-pairing-code')).toBeTruthy();
    const pairCmd = within(section).getByTestId('runner-pair-command');
    expect(pairCmd.textContent).toContain('ailora-runner pair');
    expect(pairCmd.textContent).toContain('482910');
  });

  it('renders localized English disclosure labels without CJK leaks and keeps 44px DTCG tap-target CSS', () => {
    const enCopy = getSettingsCopy('en-US');
    const pluginsView = render(
      <PluginsSection
        locale="en-US"
        plugins={[]}
        mcpServers={[]}
        onCreateMcpServer={vi.fn(async () => {
          throw new Error('unused');
        })}
        onImportPlugin={vi.fn(async () => {
          throw new Error('unused');
        })}
        onNotify={vi.fn()}
      />,
    );
    expect(screen.getByTestId('plugins-empty-state').textContent).toContain(
      enCopy.settings.plugins.pluginsEmpty,
    );
    expect(pluginsView.container.textContent).not.toMatch(/[\u3400-\u9fff]/);
    pluginsView.unmount();

    const devicesView = render(
      <DeviceDataSection {...baseDeviceProps({ copy: enCopy, locale: 'en-US' })} />,
    );
    expect(screen.getByTestId('runner-manual-pairing-disclosure-trigger').textContent).toContain(
      enCopy.settings.devices.runnerManualPairingToggle,
    );
    expect(devicesView.container.textContent).not.toMatch(/[\u3400-\u9fff]/);

    // Verify shared L2 disclosure CSS enforces 44px minimum height and DTCG focus tokens
    const css = readFileSync(resolve(process.cwd(), 'src/styles/desk-settings.css'), 'utf8');
    const toggleBlock = /\.settings-email-advanced-toggle\s*\{([^}]+)\}/.exec(css)?.[1] ?? '';
    expect(toggleBlock).toContain('min-height: 44px');
    expect(toggleBlock).toContain('var(--ailora-space-');
  });
});
