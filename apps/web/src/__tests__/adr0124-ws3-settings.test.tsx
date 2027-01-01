import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { BUILTIN_SUBAGENT_TEMPLATES } from '@ailora/protocol';
import { CompanionPanel } from '../components/CompanionPanel.js';
import { AppearanceSection } from '../components/settings/AppearanceSection.js';
import { ExternalAgentsCard } from '../components/settings/ExternalAgentsCard.js';
import { MemoryRhythmSection } from '../components/settings/MemoryRhythmSection.js';
import { ModelsSection } from '../components/settings/ModelsSection.js';
import { SecuritySection } from '../components/settings/SecuritySection.js';
import { ailoraApi } from '../lib/api.js';
import { COMPANION_SKIN_IDS } from '../lib/companion-skin.js';
import { getSettingsCopy } from '../lib/copy/settings-bundle.js';
import { getCopy } from '../lib/i18n.js';
import type {
  DetectedExternalAgentRecord,
  ModelConfigState,
  ProvidersConfigV2,
  UiPrefs,
} from '../lib/types.js';

function selectOption(option: HTMLElement): void {
  fireEvent.pointerDown(option, { pointerType: 'mouse', button: 0 });
  fireEvent.click(option);
}

function makeUiPrefs(overrides: Partial<UiPrefs> = {}): UiPrefs {
  return {
    font_scale: 'comfortable',
    motion_intensity: 'full',
    quiet_hours_enabled: true,
    quiet_hours_start: '23:00',
    quiet_hours_end: '07:30',
    proactive_reminders_enabled: true,
    max_proactive_per_day: 3,
    heartbeat_enabled: true,
    heartbeat_checks_per_day: 3,
    auto_approve_personality_edits: true,
    show_receipt_entry: false,
    ...overrides,
  };
}

function makeModelConfig(overrides: Partial<ProvidersConfigV2> = {}): ModelConfigState {
  const v2: ProvidersConfigV2 = {
    version: 2,
    providers: [
      {
        id: 'prv_main',
        name: 'OpenAI',
        providerKind: 'openai',
        apiProtocol: 'openai_responses',
        credentialHandle: 'cred://prv_main',
        enabled: true,
        models: [
          {
            id: 'm_main',
            modelId: 'gpt-5.4',
            kind: 'chat',
            smartConfig: false,
            reasoningLevels: ['low', 'medium', 'high'],
            reasoningEffort: 'medium',
            inputCostPer1M: 0,
            outputCostPer1M: 0,
            enabled: true,
          },
          {
            id: 'm_sub',
            modelId: 'gpt-5.4-mini',
            kind: 'chat',
            smartConfig: false,
            reasoningLevels: ['low', 'medium', 'high'],
            reasoningEffort: 'low',
            inputCostPer1M: 0,
            outputCostPer1M: 0,
            enabled: true,
          },
        ],
      },
    ],
    assignments: {
      primaryModelRef: 'prv_main:m_main',
      dialogue: 'prv_main:m_main',
      worker: null,
      lightweightModelRef: 'prv_main:m_sub',
      quick: 'prv_main:m_sub',
    },
    scenarioReasoning: {
      dialogue: 'high',
      quick: 'low',
    },
    ...overrides,
  };
  return {
    vault_unlocked: true,
    providers_v2: v2,
    configured_handles: ['cred://prv_main'],
  };
}

describe('ADR-0124 WS3: Settings consolidation & CompanionPanel cleanup', () => {
  beforeEach(() => {
    HTMLDialogElement.prototype.showModal = function showModalStub(this: HTMLDialogElement) {
      this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function closeStub(this: HTMLDialogElement) {
      this.removeAttribute('open');
    };
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('ModelsSection renders 2-tier Main + Subagents (with collapsed 4-template Disclosure), drops 轻快与后台 & VoiceInputCard, and saves overrides cleanly', async () => {
    const savedPayloads: ProvidersConfigV2[] = [];
    const onSaveModelConfig = vi.fn(async (payload: { providers_v2: ProvidersConfigV2 }) => {
      savedPayloads.push(payload.providers_v2);
    });

    render(
      <ModelsSection
        locale="zh-CN"
        modelConfig={makeModelConfig()}
        onSaveModelConfig={onSaveModelConfig}
        onTestModel={vi.fn(async () => ({ ok: true }))}
        onNotify={vi.fn()}
      />,
    );

    // 2-tier section present; 3rd tier ("轻快与后台") and VoiceInputCard completely absent
    const tierSection = screen.getByTestId('models-two-tier-section');
    expect(within(tierSection).getByTestId('model-tier-main')).toBeTruthy();
    expect(within(tierSection).getByTestId('model-tier-subagent')).toBeTruthy();
    expect(screen.queryByText('轻快与后台')).toBeNull();
    expect(screen.queryByText('日常与主谈')).toBeNull();
    expect(screen.queryByText('语音输入')).toBeNull();

    // Per-template Disclosure starts collapsed by default
    const disclosureTrigger = screen.getByTestId('subagent-template-overrides-trigger');
    expect(disclosureTrigger.getAttribute('aria-expanded')).toBe('false');
    for (const tpl of BUILTIN_SUBAGENT_TEMPLATES) {
      expect(screen.queryByTestId(`subagent-template-override-${tpl}`)).toBeNull();
    }

    // Expand per-template Disclosure -> renders all 4 built-in templates (research/worker/browser/email)
    fireEvent.click(disclosureTrigger);
    expect(disclosureTrigger.getAttribute('aria-expanded')).toBe('true');
    for (const tpl of BUILTIN_SUBAGENT_TEMPLATES) {
      expect(screen.getByTestId(`subagent-template-override-${tpl}`)).toBeTruthy();
    }

    // Updating Main reasoning clears retired legacy quick/watch/steward reasoning overrides
    const mainReasoningTrigger = within(screen.getByTestId('model-tier-main')).getByRole(
      'combobox',
      { name: '主智能体思考强度' },
    );
    fireEvent.click(mainReasoningTrigger);
    selectOption(await screen.findByRole('option', { name: /适中/ }));
    await waitFor(() => expect(savedPayloads.length).toBeGreaterThanOrEqual(1));
    const afterMainReason = savedPayloads.at(-1)!;
    expect(afterMainReason.scenarioReasoning?.dialogue).toBe('medium');
    expect(afterMainReason.scenarioReasoning?.quick).toBeUndefined();
    expect(afterMainReason.scenarioReasoning?.watch).toBeUndefined();
    expect(afterMainReason.scenarioReasoning?.steward).toBeUndefined();

    // Selecting a per-template model override for `research` persists `subagentTemplateOverrides.research`
    const researchRow = screen.getByTestId('subagent-template-override-research');
    fireEvent.click(within(researchRow).getByRole('combobox', { name: '调研' }));
    selectOption(await screen.findByRole('option', { name: 'OpenAI · gpt-5.4-mini' }));
    await waitFor(() =>
      expect(savedPayloads.at(-1)?.subagentTemplateOverrides?.research?.modelRef).toBe(
        'prv_main:m_sub',
      ),
    );
    expect(disclosureTrigger.textContent).toContain('已单独指定 1 项');
  });

  it('MemoryRhythmSection has zero DND UI and zero retired switches, hosts memoryPause + show_receipt_entry + VoiceInputCard + context gauge', async () => {
    vi.spyOn(ailoraApi, 'getVoiceStatus').mockResolvedValue({
      state: 'ready',
      sidecar_alive: true,
      models_loaded: true,
      active_sessions: 0,
      max_sessions: 2,
      python_available: true,
      sherpa_available: true,
      custom_sidecar_configured: false,
      detail: null,
      config: {
        enabled: true,
        provider: 'local',
        input_mode: 'toggle',
        mirror: 'modelscope',
        post_correction_enabled: false,
        idle_unload_minutes: 10,
        use_builtin_hotwords: true,
        hotwords: [],
        auto_context_hotwords: true,
      },
      models: [],
      download: {
        active: false,
        bundle_id: null,
        mirror: null,
        percent: 0,
        bytes_downloaded: 0,
        bytes_total: null,
        error: null,
      },
      cloud: {
        volcengine_asr: {
          configured: false,
          app_id: null,
          resource_id: 'volc.seedasr.sauc.duration',
        },
        dashscope_asr: {
          configured: false,
          model: 'qwen3-asr-flash-realtime',
          workspace_id: null,
        },
      },
    } as never);
    vi.spyOn(ailoraApi, 'getThreadContextStatus').mockResolvedValue({
      thread_id: 'thread_main',
      level: 'relaxed',
      episode_count: 2,
      pinned_count: 1,
      last_compacted_at: null,
      budget: {
        contextWindowTokens: 128_000,
        highWaterTokens: 96_000,
        totalTokens: 12_000,
        frozenPrefixTokens: 2_000,
        directContractTokens: 500,
        toolSchemaTokens: 1_500,
        pinnedFactTokens: 500,
        recalledClaimTokens: 500,
        memoryUpdateTokens: 0,
        episodeTokens: 1_000,
        historyMessageTokens: 5_000,
        attachmentTokens: 500,
        currentUserTokens: 500,
      },
    } as never);

    const onPatchUiPrefs = vi.fn(async () => undefined);
    render(
      <MemoryRhythmSection
        copy={getSettingsCopy('zh-CN')}
        locale="zh-CN"
        memoryPaused={false}
        onToggleMemoryPaused={vi.fn(async () => undefined)}
        uiPrefs={makeUiPrefs()}
        onPatchUiPrefs={onPatchUiPrefs}
        onNotify={vi.fn()}
      />,
    );

    // Zero DND UI and zero retired switches
    expect(screen.queryByText(/免打扰时段|夜间静谧时段/)).toBeNull();
    expect(document.querySelectorAll('input[type="time"]')).toHaveLength(0);
    expect(screen.queryByRole('switch', { name: '让 Ailora 慢慢熟悉你' })).toBeNull();
    expect(screen.queryByRole('switch', { name: '主动提醒' })).toBeNull();
    expect(screen.queryByRole('switch', { name: '主动联系' })).toBeNull();

    // Retained switches + moved-in VoiceInputCard + context gauge
    expect(screen.getByRole('switch', { name: '暂缓记下新的日常细节' })).toBeTruthy();
    const receiptSwitch = screen.getByRole('switch', { name: '显示回复出处入口' });
    fireEvent.click(receiptSwitch);
    expect(onPatchUiPrefs).toHaveBeenCalledWith({ show_receipt_entry: true });

    await waitFor(() => expect(screen.getByText('语音输入')).toBeTruthy());
    expect(screen.getByTestId('memory-context-status')).toBeTruthy();
  });

  it('AppearanceSection moves show_receipt_entry out while strictly preserving 动态桌面肖像, restore-default-avatar button, and companion skin picker', () => {
    const onToggleLiveVideo = vi.fn(async () => undefined);
    const onRestoreDefaultAvatar = vi.fn(async () => undefined);
    render(
      <AppearanceSection
        copy={getSettingsCopy('zh-CN')}
        locale="zh-CN"
        themePref="cotton-paper"
        onSelectTheme={vi.fn()}
        onSelectLocale={vi.fn(async () => undefined)}
        uiPrefs={makeUiPrefs()}
        onPatchUiPrefs={vi.fn(async () => undefined)}
        liveVideoEnabled={true}
        onToggleLiveVideo={onToggleLiveVideo}
        isCustomAvatar={true}
        onRestoreDefaultAvatar={onRestoreDefaultAvatar}
        onNotify={vi.fn()}
      />,
    );

    expect(screen.queryByRole('switch', { name: '显示回复出处入口' })).toBeNull();

    // Hard red line: MUST preserve 动态桌面肖像 toggle, restore-default-avatar button, and skin picker!
    const liveSwitch = screen.getByRole('switch', { name: '动态桌面肖像' });
    expect(liveSwitch.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(liveSwitch);
    expect(onToggleLiveVideo).toHaveBeenCalledWith(false);

    const restoreBtn = screen.getByRole('button', { name: '恢复默认' });
    expect(restoreBtn).toBeTruthy();
    const skinGroup = screen.getByRole('group', { name: '选择伴侣形象画风' });
    expect(within(skinGroup).getAllByRole('button')).toHaveLength(COMPANION_SKIN_IDS.length);
  });

  it('SecuritySection removes 自动读网页 while keeping Ailora 自己会做的事, 发件邮箱, and 安全存储', () => {
    render(
      <SecuritySection
        locale="zh-CN"
        authorizations={[]}
        personalVault={{ vault_unlocked: true, items: [] }}
        emailAccounts={{ vault_unlocked: true, items: [] }}
        onNotify={vi.fn()}
      />,
    );

    expect(screen.queryByRole('switch', { name: '自动读网页' })).toBeNull();
    expect(screen.queryByText('默认策略')).toBeNull();
    expect(screen.getByText('Ailora 自己会做的事')).toBeTruthy();
    expect(screen.getByText('发件邮箱')).toBeTruthy();
    expect(screen.getByText('安全存储')).toBeTruthy();
  });

  it('ExternalAgentsCard defaults hostAgents collapsed with localized readiness summary and expands cleanly', () => {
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
      {
        id: 'claude-code',
        display_name: 'Claude Code',
        status: 'not_installed',
        acp_command: null,
        acp_args: [],
        base_command: 'claude',
        base_installed: false,
        version: null,
        install_command: 'npm install -g @anthropic-ai/claude-code',
        bridge_install_command: null,
        login_command: 'claude login',
        auto_installable: true,
        managed_install: false,
        login_modes: ['api_key'],
        auth_status: 'signed_out',
        capabilities: ['code'],
        tool_families: ['files'],
      },
    ];

    render(
      <ExternalAgentsCard
        copy={getSettingsCopy('en-US')}
        locale="en-US"
        runnerEnabled={true}
        runnerDevices={[]}
        runnerPublicOrigin="https://ailora.example"
        runnerAllowInsecureLoopback={false}
        externalProfiles={[]}
        hostAgents={hostAgents}
        hostAgentsLoading={false}
        hostAgentsError={false}
        latestRunnerPairing={null}
        copiedField={null}
        onCopyText={vi.fn()}
        formatTime={(iso) => iso}
        formatDay={(iso) => iso}
        nowMs={Date.now()}
        onRefreshHostAgents={vi.fn(async () => undefined)}
        onNotify={vi.fn()}
      />,
    );

    const trigger = screen.getByTestId('host-agents-disclosure-trigger');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByTestId('host-agents-summary-badge').textContent).toBe('1 of 2 ready');
    expect(screen.queryByTestId('host-agent-row-codex')).toBeNull();

    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('host-agent-row-codex')).toBeTruthy();
    expect(screen.getByTestId('host-agent-row-claude-code')).toBeTruthy();
  });

  it('CompanionPanel removes .companion-edit-pen shortcut while preserving portrait and restore-default button', () => {
    const { container } = render(
      <CompanionPanel
        open={true}
        activeTab="tracks"
        displayName="Ailora"
        presence="idle"
        liveVideoEnabled={false}
        avatarConfig={{
          kind: 'custom_file',
          file_path: 'avatars/custom/cat.png',
          video_companion_enabled: false,
        }}
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        routines={[]}
        runs={[]}
        requests={[]}
        identityDocs={[]}
        onChangeTab={vi.fn()}
        onClose={vi.fn()}
        onRestoreDefaultAvatar={vi.fn()}
        onInspectRun={vi.fn()}
        onInspectRequest={vi.fn()}
        onOpenIdentityDoc={vi.fn()}
      />,
    );

    expect(container.querySelector('.companion-edit-pen')).toBeNull();
    expect(screen.queryByRole('button', { name: /请把虚拟形象改成/ })).toBeNull();
    expect(screen.getByRole('button', { name: '恢复默认小像' })).toBeTruthy();
  });
});
