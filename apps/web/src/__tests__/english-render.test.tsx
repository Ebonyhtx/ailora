import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CheckpointCard } from '../components/CheckpointCard.js';
import { ChatStream } from '../components/ChatStream.js';
import { CollectionWorkspace } from '../components/CollectionWorkspace.js';
import { CommitmentDetailDialog } from '../components/CommitmentDetailDialog.js';
import { OnboardingHero } from '../components/OnboardingHero.js';
import { WatchWorkspace } from '../components/WatchWorkspace.js';
import { SearchDialog } from '../components/Dialogs.js';
import { AppearanceSection } from '../components/settings/AppearanceSection.js';
import { DeviceDataSection } from '../components/settings/DeviceDataSection.js';
import { PluginsSection } from '../components/settings/PluginsSection.js';
import { MemoryRhythmSection } from '../components/settings/MemoryRhythmSection.js';
import { ModelEditModal } from '../components/settings/ModelEditModal.js';
import { ModelsSection } from '../components/settings/ModelsSection.js';
import { SecuritySection } from '../components/settings/SecuritySection.js';
import { SettingsShell } from '../components/settings/SettingsShell.js';
import { UsageSection } from '../components/settings/UsageSection.js';
import { getSettingsCopy } from '../lib/copy/settings-bundle.js';
import { getCopy } from '../lib/i18n.js';
import type {
  EphemeralSlipPayload,
  MessageRecord,
  PluginRecord,
  RoutineDetailPayload,
  UiPrefs,
} from '../lib/types.js';

function makePrefs(): UiPrefs {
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
  };
}

describe('English (en-US) rendering (ADR-0068)', () => {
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

  it('renders the Settings memory/rhythm card in English', () => {
    const copy = getSettingsCopy('en-US');
    render(
      <MemoryRhythmSection
        copy={copy}
        locale="en-US"
        memoryPaused={false}
        onToggleMemoryPaused={vi.fn()}
        uiPrefs={makePrefs()}
        onPatchUiPrefs={vi.fn()}
        onNotify={vi.fn()}
      />,
    );
    expect(screen.getByText(copy.models.memoryCardTitle)).toBeTruthy();
    expect(screen.getByRole('switch', { name: copy.memoryPauseTitle })).toBeTruthy();
    expect(
      screen.getByRole('switch', { name: copy.settings.appearance.receiptEntryTitle }),
    ).toBeTruthy();
    expect(screen.queryByRole('switch', { name: copy.models.familiarSwitchAria })).toBeNull();
    expect(document.body.textContent).not.toMatch(/让 Ailora|主动联系|记忆与熟悉|[\u3400-\u9fff]/);
  });

  it('renders the Plugins Settings page in English', async () => {
    const copy = getSettingsCopy('en-US');
    const nowIso = '2026-12-20T08:00:00.000Z';
    const plugin: PluginRecord = {
      name: 'demo-plugin',
      display_name: 'Demo plugin',
      description: 'Demo plugin description',
      version: '1.0.0',
      source_type: 'upload',
      manifest_sha256: 'd'.repeat(64),
      enabled: true,
      status: 'quarantined',
      installed_at: nowIso,
      updated_at: nowIso,
      built_in: false,
      components: [
        {
          plugin_name: 'demo-plugin',
          component_type: 'skill',
          component_key: 'writer',
          source_path: 'skills/writer/SKILL.md',
          display_name: 'Writer',
          digest: 'b'.repeat(64),
          enabled: true,
          status: 'quarantined',
          config: { broader_scope: false },
          allowed_tools: [],
          egress_domains: [],
          vetting_status: 'verified',
          quarantine_reason: 'consecutive_failures_3',
          approval_state: 'not_required',
          trial_status: 'failed',
          consecutive_failures: 3,
          rollback_available: true,
          usage_count: 0,
          success_count: 0,
          failure_count: 3,
          score: 0,
          created_at: nowIso,
          updated_at: nowIso,
        },
      ],
    };
    render(
      <PluginsSection
        locale="en-US"
        plugins={[plugin]}
        mcpServers={[
          {
            id: 'mcp_local_fs',
            name: 'Local Filesystem',
            transport: 'stdio',
            endpoint_or_cmd: 'npx',
            args: ['-y', '@modelcontextprotocol/server-filesystem', '.'],
            manifest_sha256: 'c'.repeat(64),
            allowlist: [],
            enabled: true,
            runtime_status: { state: 'connected', tool_count: 2 },
            created_at: nowIso,
            updated_at: nowIso,
          },
        ]}
        onCreateMcpServer={vi.fn(async () => ({
          id: 'mcp_new',
          name: 'New',
          transport: 'streamable_http' as const,
          endpoint_or_cmd: 'https://example.com/mcp',
          manifest_sha256: 'd'.repeat(64),
          allowlist: ['example.com'],
          enabled: true,
          created_at: nowIso,
          updated_at: nowIso,
        }))}
        onTestMcpServer={vi.fn(async () => ({
          ok: true,
          server_id: 'mcp_local_fs',
          name: 'Local Filesystem',
          latency_ms: 12,
          tools: [],
        }))}
        onPluginComponentAction={vi.fn(async () => undefined)}
        onNotify={vi.fn()}
      />,
    );
    expect(screen.getByText(copy.settings.plugins.pluginsTitle)).toBeTruthy();
    expect(screen.getByText(copy.settings.plugins.pluginsDesc)).toBeTruthy();
    expect(screen.getByText('Local Filesystem')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Demo plugin/ }));
    await waitFor(() => {
      expect(screen.getByText(copy.settings.plugins.pluginDetailsTitle)).toBeTruthy();
    });
    expect(screen.getByRole('button', { name: copy.settings.plugins.rollbackBtn })).toBeTruthy();
    expect(screen.getByRole('button', { name: copy.settings.plugins.restoreBtn })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it('renders the Search dialog in English without Chinese fallbacks', () => {
    const copy = getCopy('en-US');
    render(
      <SearchDialog
        open
        copy={copy}
        locale="en-US"
        onClose={vi.fn()}
        onRunSearch={vi.fn(async () => ({
          claims: [],
          messages: [],
          library_items: [],
          boards: [],
          goals: [],
          workspace_files: [],
        }))}
        onSelectThread={vi.fn()}
      />,
    );
    expect(screen.getByText(copy.searchPlaceholder)).toBeTruthy();
    expect(screen.getByRole('button', { name: copy.navSearch })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/翻找|在记忆、旧信与收藏里翻找/);
  });

  it('renders all seven Settings tab labels and captions in English', () => {
    const copy = getSettingsCopy('en-US');
    const view = render(
      <SettingsShell
        open
        dialogRef={{ current: null }}
        activeTab="appearance"
        onSelectTab={vi.fn()}
        searchQuery=""
        onChangeSearchQuery={vi.fn()}
        notice={null}
        locale="en-US"
        copy={copy}
        onClose={vi.fn()}
        onBackdropMouseDown={vi.fn()}
        onBackdropClick={vi.fn()}
      >
        <div>Settings body</div>
      </SettingsShell>,
    );
    for (const tab of Object.values(copy.settings.shell.tabs)) {
      expect(screen.getAllByText(tab.label).length).toBeGreaterThan(0);
      expect(screen.getAllByText(tab.caption).length).toBeGreaterThan(0);
    }
    expect(view.container.textContent).not.toMatch(/外观|权限与凭据|设备与备份/);
  });

  it('renders Appearance and Usage Settings sections in English', () => {
    const copy = getSettingsCopy('en-US');
    const prefs = makePrefs();
    render(
      <AppearanceSection
        copy={copy}
        locale="en-US"
        themePref="cotton-paper"
        onSelectTheme={vi.fn()}
        onSelectLocale={vi.fn(async () => undefined)}
        uiPrefs={prefs}
        onPatchUiPrefs={vi.fn(async () => undefined)}
        liveVideoEnabled={false}
        onToggleLiveVideo={vi.fn(async () => undefined)}
        isCustomAvatar={false}
        onNotify={vi.fn()}
      />,
    );
    expect(screen.getByText(copy.settings.appearance.languageTitle)).toBeTruthy();
    expect(screen.getByText(copy.settings.appearance.fontSizeTitle)).toBeTruthy();
    cleanup();
    const usage = render(<UsageSection locale="en-US" usageRange="7d" />);
    expect(usage.container.textContent!.trim().length).toBeGreaterThan(0);
    expect(usage.container.textContent).not.toMatch(/[\u3400-\u9fff]/);
  });

  it('renders CommitmentDetailDialog in English without Chinese fallbacks', () => {
    const copy = getCopy('en-US');
    const detail: RoutineDetailPayload = {
      routine: {
        id: 'rt_en_1',
        title: 'Morning brief',
        cron_expr: '0 9 * * *',
        sop_id: null,
        enabled: 1,
        next_run_at: '2026-12-18T09:00:00.000Z',
        kind: 'reminder',
        permission_mode: 'ask',
        intent: 'Summarize the morning news',
        source_text: 'Summarize the morning news',
        goal_id: null,
      },
      config: {
        intent: 'Summarize the morning news',
        kind: 'reminder',
        permission_mode: 'ask',
        one_shot: false,
        time_zone: 'UTC',
      },
      history: [],
    };
    const view = render(
      <CommitmentDetailDialog
        open
        detail={detail}
        copy={copy}
        locale="en-US"
        timezone="UTC"
        onClose={vi.fn()}
        onToggleEnabled={vi.fn(async () => undefined)}
        onChangePermission={vi.fn(async () => undefined)}
        onEditInChat={vi.fn()}
        onTriggerNow={vi.fn(async () => undefined)}
        onDelete={vi.fn(async () => undefined)}
        onInspectRun={vi.fn()}
      />,
    );
    expect(view.container.textContent).toContain('Morning brief');
    expect(view.container.textContent).toContain('Summarize the morning news');
    expect(view.container.textContent).not.toMatch(/[\u3400-\u9fff]/);
  });

  it('renders OnboardingHero and its model presets in English', async () => {
    const copy = getCopy('en-US');
    const view = render(
      <OnboardingHero
        locale="en-US"
        canBootstrap
        errorText={null}
        onBootstrapComplete={vi.fn(async () => true)}
        onRedeemInvite={vi.fn(async () => true)}
        onQuickModelSetup={vi.fn(async () => undefined)}
        onEnterDeskAfterModel={vi.fn()}
      />,
    );
    const textWithoutSeal = () => view.container.textContent!.replaceAll(copy.chapterSeal, '');
    expect(textWithoutSeal()).toContain(copy.onboardingHeroLead);
    expect(textWithoutSeal()).not.toMatch(/[\u3400-\u9fff]/);
    fireEvent.click(screen.getByRole('button', { name: copy.chat.startTogether }));
    await waitFor(() => {
      expect(screen.getByText(copy.chat.modelPresetLabels['custom']!)).toBeTruthy();
    });
    expect(textWithoutSeal()).not.toMatch(/[\u3400-\u9fff]/);
  });

  it('renders CheckpointCard with English chrome and no Chinese fallback copy', () => {
    const slip: EphemeralSlipPayload = {
      id: 'msg_cp_en',
      kind: 'checkpoint',
      checkpoint_id: 'chk_en',
      checkpoint_kind: 'delivery',
      title: 'Review the draft',
      prompt: 'Please confirm the drafted file.',
      status: 'pending',
      allow_comment: true,
      created_at: '2026-12-17T10:00:00.000Z',
    };
    const view = render(
      <CheckpointCard
        slip={slip}
        locale="en-US"
        nowMs={Date.parse('2026-12-17T12:00:00.000Z')}
        busy={false}
        error={null}
        onDecide={vi.fn()}
      />,
    );
    expect(view.container.textContent).toContain('Review the draft');
    expect(view.container.textContent).toContain('Please confirm the drafted file.');
    expect(view.container.textContent).not.toMatch(/[\u3400-\u9fff]/);
  });

  it('renders ChatStream approval slips in English', () => {
    const copy = getCopy('en-US');
    const message: MessageRecord = {
      id: 'msg_approval_en',
      thread_id: 'thread_main',
      role: 'card',
      content_json: JSON.stringify({
        kind: 'approval',
        id: 'msg_approval_en',
        approval_id: 'apr_en',
        title: 'Read webpage',
        prompt: 'Read webpage',
        action_summary: 'Fetch the public homepage of example.com',
        risk_reason: 'Only public content is read.',
        connector: 'http',
        destination: 'example.com',
        use_case: 'worker_web_fetch',
        risk_tier: 'low',
        expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
        status: 'pending',
        created_at: new Date().toISOString(),
      }),
      client_mutation_id: null,
      run_id: 'run_1',
      unread: 0,
      created_at: new Date().toISOString(),
    };
    const view = render(
      <ChatStream
        threadId="thread_main"
        messages={[message]}
        streamingText={null}
        copy={copy}
        locale="en-US"
        timezone="UTC"
        chapterDate="December 17"
        onResolveChoice={vi.fn()}
        onApproveSlip={vi.fn()}
        onSelectThemeFromSlip={vi.fn()}
      />,
    );
    expect(view.container.textContent).toContain('Fetch the public homepage of example.com');
    expect(screen.getByRole('button', { name: copy.approveOnce })).toBeTruthy();
    // The vermilion chapter seal is a brand mark kept in both locales.
    expect(view.container.textContent!.replaceAll(copy.chapterSeal, '')).not.toMatch(
      /[\u3400-\u9fff]/,
    );
  });

  it('renders Collection and Watch workspaces in English without Chinese fallbacks', () => {
    const copy = getCopy('en-US');
    const collection = render(
      <CollectionWorkspace
        copy={copy}
        locale="en-US"
        timezone="UTC"
        resolvedTheme="cotton-paper"
        docked={false}
        boards={[]}
        libraryItems={[]}
        selectedBoardId={null}
        onSelectBoard={vi.fn()}
        onToggleDock={vi.fn()}
        onCiteToChat={vi.fn()}
        onUploadFile={vi.fn(async () => undefined)}
        onUpdateLibraryItem={vi.fn(async () => undefined)}
        onDeleteLibraryItem={vi.fn(async () => undefined)}
        onPatchBoard={vi.fn(async () => undefined)}
        onReorderBoards={vi.fn(async () => undefined)}
        onDeleteBoard={vi.fn(async () => undefined)}
      />,
    );
    expect(collection.container.textContent).toContain(copy.collection.emptyCollectionHint);
    expect(collection.container.textContent).not.toMatch(/[\u3400-\u9fff]/);
    cleanup();
    const watch = render(
      <WatchWorkspace
        copy={copy}
        locale="en-US"
        timezone="UTC"
        docked={false}
        goals={[]}
        onToggleDock={vi.fn()}
        onDiscussInChat={vi.fn()}
        onSelectStarterCategory={vi.fn()}
        onCreateGoal={vi.fn(async () => undefined)}
        onPatchGoal={vi.fn(async () => undefined)}
        onDeleteGoal={vi.fn(async () => undefined)}
        onCreateRoutine={vi.fn(async () => undefined)}
      />,
    );
    expect(watch.container.textContent).toContain(copy.watch.trackingHeading);
    expect(watch.container.textContent).not.toMatch(/[\u3400-\u9fff]/);
  });

  it('renders Security and Devices Settings sections in English', () => {
    const copy = getSettingsCopy('en-US');
    const security = render(
      <SecuritySection
        locale="en-US"
        approvalPolicy={{
          web_fetch: 'ask',
          external_message: 'always_ask',
          payment_and_delete: 'always_once',
        }}
        authorizations={[]}
        personalVault={{ vault_unlocked: true, items: [] }}
        onNotify={vi.fn()}
      />,
    );
    expect(security.container.textContent).not.toContain(copy.settings.security.webReadingTitle);
    expect(security.container.textContent).toContain(
      copy.settings.security.allowedCapabilitiesTitle,
    );
    expect(security.container.textContent).toContain(
      copy.settings.security.allowedCapabilitiesEmpty,
    );
    expect(security.container.textContent).not.toMatch(/[\u3400-\u9fff]/);
    cleanup();
    const devices = render(
      <DeviceDataSection
        copy={copy}
        locale="en-US"
        devices={[
          {
            id: 'dev_1',
            name: 'This browser',
            platform: 'web',
            last_seen_at: '2026-12-19T00:00:00.000Z',
            revoked_at: null,
            created_at: '2026-12-18T00:00:00.000Z',
          },
        ]}
        currentDeviceId="dev_1"
        latestInvite={null}
        onCreateInvite={vi.fn(async () => undefined)}
        onRevokeDevice={vi.fn(async () => undefined)}
        onExportBackup={vi.fn(async () => undefined)}
        onRestoreBackup={vi.fn(async () => undefined)}
        onNotify={vi.fn()}
      />,
    );
    expect(devices.container.textContent).toContain(copy.settings.devices.connectedDevicesTitle);
    expect(devices.container.textContent).not.toMatch(/[\u3400-\u9fff]/);
  });

  it('renders ModelsSection in English', () => {
    const copy = getSettingsCopy('en-US');
    const models = render(
      <ModelsSection
        locale="en-US"
        modelConfig={null}
        modelConfigError="ERR_MODEL_CONFIG_CORRUPT"
        catalog={null}
        onSaveModelConfig={vi.fn(async () => undefined)}
        onTestModel={vi.fn(async () => ({ ok: true }))}
        onNotify={vi.fn()}
      />,
    );
    expect(models.container.textContent).toContain(copy.models.emptyProvidersTitle);
    expect(models.container.textContent).toContain(copy.models.configLoadErrorTitle);
    expect(models.container.textContent).toContain(copy.models.configLoadErrorDesc);
    expect(models.container.textContent).not.toMatch(/[\u3400-\u9fff]/);
  });

  it('renders ModelEditModal in English', () => {
    const modal = render(
      <ModelEditModal
        open
        model={null}
        providerKind="openai"
        apiProtocol="openai_responses"
        credentialHandle="cred://test"
        locale="en-US"
        onSave={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(modal.container.textContent!.trim().length).toBeGreaterThan(0);
    expect(modal.container.textContent).not.toMatch(/[\u3400-\u9fff]/);
  });
});
