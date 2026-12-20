import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { DeviceDataSection } from '../components/settings/DeviceDataSection.js';
import { getSettingsCopy } from '../lib/copy/settings-bundle.js';
import type { RunnerDeviceRecord, RunnerPairingCodePayload } from '../lib/types.js';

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
  it('shows honest local-unavailable copy when the runner feature is disabled', () => {
    render(<DeviceDataSection {...runnerProps({ runnerEnabled: false })} />);
    const section = screen.getByTestId('runner-devices-section');
    expect(within(section).getByText('外部代理（本地运行器）')).toBeTruthy();
    expect(within(section).getByText(/当前未启用外部运行器/)).toBeTruthy();
    expect(within(section).queryByRole('button', { name: /生成配对码/ })).toBeNull();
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
    rerender(<DeviceDataSection {...props} latestRunnerPairing={pairing} />);
    const codeBox = screen.getByTestId('runner-pairing-code');
    expect(within(codeBox).getByText(pairing.pairing_code)).toBeTruthy();
    expect(within(codeBox).getByText(/ailora-runner --config/)).toBeTruthy();
    expect(within(codeBox).getByText('复制配对码')).toBeTruthy();
    fireEvent.click(within(codeBox).getByRole('button', { name: '复制配对码' }));
    expect(writeText).toHaveBeenCalledWith(pairing.pairing_code);
    expect(within(codeBox).getByText('已复制')).toBeTruthy();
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
    ].join(' ');
    expect(bundle).toContain('External agents (local runner)');
    expect(bundle).toContain('AILORA_RUNNER_ENABLED=true');
    expect(/[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/.test(bundle)).toBe(false);
  });
});
