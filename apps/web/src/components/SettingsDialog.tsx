import { lazy, Suspense, useEffect, useRef, useState } from 'react';

import type { ThemePreference } from '@ailora/design-tokens';
import type { CopyBundle } from '../lib/i18n.js';
import { getSettingsCopy } from '../lib/copy/settings-bundle.js';
import { handleDialogBackdropDismiss } from '../lib/motion.js';
import type {
  ApiProtocol,
  ApprovalPolicyState,
  AutonomyGrantView,
  PermissionActivityView,
  BackupPreviewPayload,
  BackupRestoreResult,
  BackupScope,
  BundledCatalogPayload,
  DetectedExternalAgentRecord,
  BrowserSiteStateRecord,
  DeviceRecord,
  LocaleCode,
  McpInspectPayload,
  McpServerRecord,
  ModelConfigState,
  PairingInvitePayload,
  PersonalVaultItem,
  PersonalVaultPayload,
  EmailAccountCreatePayload,
  EmailAccountPayload,
  EmailAccountUpdatePayload,
  EmailAccountView,
  EmailTestConnectionPayload,
  EmailTestConnectionResult,
  InboundEmailView,
  PluginAuditResult,
  PluginComponentType,
  PluginRecord,
  PluginStagePreview,
  ProviderKind,
  ProvidersConfigV2,
  ReasoningEffort,
  RunnerDeviceRecord,
  RunnerPairingCodePayload,
  RunnerProfileCardRecord,
  UiPrefs,
  UsageBreakdownPayload,
  UsageRange,
  VaultCredentialsPayload,
} from '../lib/types.js';
import { AppearanceSection } from './settings/AppearanceSection.js';
import { MemoryRhythmSection } from './settings/MemoryRhythmSection.js';
import { SettingsShell } from './settings/SettingsShell.js';
import type {
  CreateDirectMcpInput,
  PatchDirectMcpInput,
} from './settings/plugins/McpServersCard.js';
import { Empty } from './ui/Empty.js';
import { SurfaceFallback } from './ui/SurfaceFallback.js';
import { useAiloraDialog } from './ui/useAiloraDialog.js';

const DeviceDataSection = lazy(() =>
  import('./settings/DeviceDataSection.js').then((module) => ({
    default: module.DeviceDataSection,
  })),
);
const ModelsSection = lazy(() =>
  import('./settings/ModelsSection.js').then((module) => ({ default: module.ModelsSection })),
);
const SecuritySection = lazy(() =>
  import('./settings/SecuritySection.js').then((module) => ({
    default: module.SecuritySection,
  })),
);
const UsageSection = lazy(() =>
  import('./settings/UsageSection.js').then((module) => ({ default: module.UsageSection })),
);
const PluginsSection = lazy(() =>
  import('./settings/PluginsSection.js').then((module) => ({ default: module.PluginsSection })),
);
import { filterSettingsTabs, type SettingsTabId } from './settings/search-index.js';

export type { SettingsTabId };

export interface SettingsDialogProps {
  readonly open: boolean;
  readonly initialTab?: SettingsTabId | undefined;
  readonly copy: CopyBundle;
  readonly themePref: ThemePreference;
  readonly locale: LocaleCode;
  readonly uiPrefs: UiPrefs;
  readonly liveVideoEnabled: boolean;
  readonly isCustomAvatar?: boolean | undefined;
  readonly memoryPaused: boolean;
  readonly activeThreadId?: string | undefined;
  readonly activeThreadTitle?: string | undefined;
  readonly activeThreadKind?: 'main' | 'branch' | undefined;
  readonly timezone?: string | undefined;
  readonly devices: readonly DeviceRecord[];
  readonly currentDeviceId?: string | null | undefined;
  readonly latestInvite: PairingInvitePayload | null;
  readonly modelConfig: ModelConfigState | null;
  readonly modelConfigError?: string | null | undefined;
  readonly catalog?: BundledCatalogPayload | null | undefined;
  readonly vaultCredentials?: VaultCredentialsPayload | null | undefined;
  readonly personalVault?: PersonalVaultPayload | null | undefined;
  readonly browserSiteStates?: readonly BrowserSiteStateRecord[] | undefined;
  readonly onDeleteBrowserSiteState?: ((id: string) => Promise<void>) | undefined;
  readonly emailAccounts?: EmailAccountPayload | null | undefined;
  readonly inboundEmails?: readonly InboundEmailView[] | undefined;
  readonly inboundEmailsLoading?: boolean | undefined;
  readonly onRefreshInboundEmails?: (() => Promise<void>) | undefined;
  readonly plugins?: readonly PluginRecord[] | undefined;
  readonly mcpServers?: readonly McpServerRecord[] | undefined;
  readonly backupPreview?: BackupPreviewPayload | null | undefined;
  readonly approvalPolicy?: ApprovalPolicyState | null | undefined;
  readonly authorizations?: readonly AutonomyGrantView[] | undefined;
  readonly recentPermissionActivity?: readonly PermissionActivityView[] | undefined;
  readonly usageBreakdown?: UsageBreakdownPayload | null | undefined;
  readonly usageLoading?: boolean | undefined;
  readonly usageRange?: UsageRange | undefined;
  readonly onClose: () => void;
  readonly onSelectTheme: (pref: ThemePreference) => void;
  readonly onSelectLocale: (locale: LocaleCode) => Promise<void>;
  readonly onPatchUiPrefs: (patch: Partial<UiPrefs>) => Promise<void>;
  readonly onToggleLiveVideo: (enabled: boolean) => Promise<void>;
  readonly onRestoreDefaultAvatar?: (() => Promise<void>) | undefined;
  readonly onToggleMemoryPaused: (paused: boolean) => Promise<void>;
  readonly onCreateInvite: () => Promise<void>;
  readonly onRevokeDevice: (id: string) => Promise<void>;
  readonly onRefreshDevices?: (() => Promise<void>) | undefined;
  readonly runnerEnabled?: boolean | undefined;
  readonly runnerDevices?: readonly RunnerDeviceRecord[] | undefined;
  readonly runnerPublicOrigin?: string | null | undefined;
  readonly runnerAllowInsecureLoopback?: boolean | undefined;
  readonly localHostRunner?:
    import('../lib/types.js').LocalHostRunnerStatusRecord | null | undefined;
  readonly externalProfiles?: readonly RunnerProfileCardRecord[] | undefined;
  readonly hostAgents?: readonly DetectedExternalAgentRecord[] | undefined;
  readonly hostAgentsLoading?: boolean | undefined;
  readonly hostAgentsError?: boolean | undefined;
  readonly onRefreshHostAgents?: ((force?: boolean) => Promise<void>) | undefined;
  readonly latestRunnerPairing?: RunnerPairingCodePayload | null | undefined;
  readonly onCreateRunnerPairing?: (() => Promise<void>) | undefined;
  readonly onRevokeRunnerDevice?: ((id: string) => Promise<void>) | undefined;
  readonly onEnableLocalHostRunner?: (() => Promise<void>) | undefined;
  readonly onDisableLocalHostRunner?: (() => Promise<void>) | undefined;
  readonly onInstallHostAgent?:
    | ((
        agentId: string,
        bridgeOnly: boolean,
      ) => Promise<import('../lib/types.js').HostAgentInstallJobRecord>)
    | undefined;
  readonly onPollHostAgentInstall?:
    | ((agentId: string) => Promise<import('../lib/types.js').HostAgentInstallJobRecord | null>)
    | undefined;
  readonly onStartHostAgentLogin?:
    | ((
        agentId: string,
        mode: import('../lib/types.js').HostAgentLoginMode,
      ) => Promise<import('../lib/types.js').HostAgentLoginSessionRecord>)
    | undefined;
  readonly onSubmitHostAgentLogin?:
    | ((
        agentId: string,
        input: {
          readonly session_id?: string | undefined;
          readonly mode?: import('../lib/types.js').HostAgentLoginMode | undefined;
          readonly code?: string | undefined;
          readonly callback_url?: string | undefined;
          readonly api_key?: string | undefined;
          readonly env_var?: import('../lib/types.js').HostAgentCredentialEnvVar | undefined;
        },
      ) => Promise<import('../lib/types.js').HostAgentLoginSessionRecord>)
    | undefined;
  readonly onPollHostAgentLogin?:
    | ((agentId: string) => Promise<import('../lib/types.js').HostAgentLoginSessionRecord | null>)
    | undefined;
  readonly onCancelHostAgentLogin?:
    ((agentId: string, sessionId?: string | undefined) => Promise<void>) | undefined;
  readonly onSaveModelConfig: (payload: {
    providers_v2: ProvidersConfigV2;
    inline_secrets?: Record<string, string> | undefined;
  }) => Promise<void>;
  readonly onTestModel: (draft?: {
    profile_id?: string | undefined;
    provider?: ProviderKind | undefined;
    api_protocol?: ApiProtocol | undefined;
    model_id?: string | undefined;
    credential_handle?: string | undefined;
    api_key?: string | undefined;
    base_url?: string | undefined;
    allow_private_host?: boolean | undefined;
    reasoning_effort?: ReasoningEffort | undefined;
  }) => Promise<{
    ok: boolean;
    model?: string | undefined;
    latency_ms?: number | undefined;
    message?: string | undefined;
  }>;
  readonly onSaveCredential?: ((handle: string, secret: string) => Promise<void>) | undefined;
  readonly onDeleteCredential?: ((alias: string) => Promise<void>) | undefined;
  readonly onCreatePersonalVaultItem?:
    | ((input: {
        name: string;
        site_url?: string | undefined;
        username?: string | undefined;
        secret: string;
        notes?: string | undefined;
      }) => Promise<PersonalVaultItem>)
    | undefined;
  readonly onUpdatePersonalVaultItem?:
    | ((
        id: string,
        input: {
          name?: string | undefined;
          site_url?: string | undefined;
          username?: string | undefined;
          secret?: string | undefined;
          notes?: string | null | undefined;
        },
      ) => Promise<PersonalVaultItem>)
    | undefined;
  readonly onDeletePersonalVaultItem?: ((id: string) => Promise<void>) | undefined;
  readonly onCreateEmailAccount?:
    ((input: EmailAccountCreatePayload) => Promise<EmailAccountView>) | undefined;
  readonly onUpdateEmailAccount?:
    ((id: string, input: EmailAccountUpdatePayload) => Promise<EmailAccountView>) | undefined;
  readonly onDeleteEmailAccount?: ((id: string) => Promise<void>) | undefined;
  readonly onTestEmailAccount?:
    ((input: EmailTestConnectionPayload) => Promise<EmailTestConnectionResult>) | undefined;
  readonly onImportPlugin?:
    | ((input: {
        readonly source: 'url' | 'upload' | 'directory';
        readonly url?: string | undefined;
        readonly sha256?: string | undefined;
        readonly filename?: string | undefined;
        readonly archive_base64?: string | undefined;
        readonly directory_path?: string | undefined;
      }) => Promise<PluginStagePreview>)
    | undefined;
  readonly onConfirmPluginImport?:
    | ((
        ticketId: string,
        decision: 'confirm' | 'cancel',
      ) => Promise<{
        readonly ok: boolean;
        readonly cancelled: boolean;
        readonly plugin?: PluginRecord;
      }>)
    | undefined;
  readonly onTogglePlugin?: ((name: string, enabled: boolean) => Promise<void>) | undefined;
  readonly onDeletePlugin?: ((name: string) => Promise<void>) | undefined;
  readonly onPluginComponentAction?:
    | ((
        name: string,
        type: PluginComponentType,
        key: string,
        action: 'approve' | 'revoke' | 'enable' | 'disable' | 'rollback' | 'restore',
      ) => Promise<void>)
    | undefined;
  readonly onCreateMcpServer?:
    ((input: CreateDirectMcpInput) => Promise<McpServerRecord>) | undefined;
  readonly onPatchMcpServer?:
    ((id: string, patch: PatchDirectMcpInput) => Promise<McpServerRecord>) | undefined;
  readonly onDeleteMcpServer?: ((id: string) => Promise<void>) | undefined;
  readonly onTestMcpServer?: ((id: string) => Promise<McpInspectPayload>) | undefined;
  readonly onReconnectMcpServer?: ((id: string) => Promise<McpInspectPayload>) | undefined;
  readonly onPatchPluginComponent?:
    | ((
        name: string,
        key: string,
        patch: {
          readonly elicitation_policy?: 'deny' | 'approval_gated' | undefined;
          readonly default_risk_tier?: 'low' | 'medium' | 'high' | undefined;
        },
      ) => Promise<void>)
    | undefined;
  readonly onAuditPlugins?: (() => Promise<PluginAuditResult>) | undefined;
  readonly onPatchApprovalPolicy?:
    ((patch: { web_fetch?: 'auto' | 'ask' | undefined }) => Promise<void>) | undefined;
  readonly onRevokeAuthorization?: ((id: string) => Promise<void>) | undefined;
  readonly onResetPermissions?: (() => Promise<void>) | undefined;
  readonly onChangeUsageRange?: ((range: UsageRange) => Promise<void>) | undefined;
  readonly onExportBackup: () => Promise<void>;
  readonly onExportBackupZip?: ((scopes: readonly BackupScope[]) => Promise<void>) | undefined;
  readonly onExportBackupEncrypted?:
    ((scopes: readonly BackupScope[], passphrase: string) => Promise<void>) | undefined;
  readonly onRestoreBackup: (bundle: Record<string, unknown>) => Promise<void>;
  readonly onRestoreBackupArchive?:
    | ((input: {
        readonly fileBytes: ArrayBuffer;
        readonly isZip: boolean;
        readonly passphrase?: string | undefined;
        readonly scopes?: readonly BackupScope[] | undefined;
        readonly dryRun?: boolean | undefined;
      }) => Promise<BackupRestoreResult>)
    | undefined;
  readonly onPreviewReset?:
    (() => Promise<import('../lib/types.js').ResetPreviewPayload>) | undefined;
  readonly onSystemReset?:
    | ((input: {
        confirm: 'RESET';
        keep_models: boolean;
        keep_vault?: boolean | undefined;
      }) => Promise<void>)
    | undefined;
}

export function SettingsDialog({
  open,
  initialTab,
  copy,
  themePref,
  locale,
  uiPrefs,
  liveVideoEnabled,
  isCustomAvatar = false,
  memoryPaused,
  activeThreadId = 'thread_main',
  activeThreadTitle,
  activeThreadKind,
  timezone = '',
  devices,
  currentDeviceId = null,
  latestInvite,
  modelConfig,
  modelConfigError = null,
  catalog = null,
  personalVault = null,
  browserSiteStates = [],
  onDeleteBrowserSiteState,
  emailAccounts = null,
  inboundEmails,
  inboundEmailsLoading = false,
  onRefreshInboundEmails,
  plugins = [],
  mcpServers,
  backupPreview = null,
  approvalPolicy = null,
  authorizations = [],
  recentPermissionActivity = [],
  usageBreakdown = null,
  usageLoading = false,
  usageRange = '30d',
  onClose,
  onSelectTheme,
  onSelectLocale,
  onPatchUiPrefs,
  onToggleLiveVideo,
  onRestoreDefaultAvatar,
  onToggleMemoryPaused,
  onCreateInvite,
  onRevokeDevice,
  onRefreshDevices,
  runnerEnabled = false,
  runnerDevices = [],
  runnerPublicOrigin = null,
  runnerAllowInsecureLoopback = false,
  localHostRunner = null,
  externalProfiles = [],
  hostAgents,
  hostAgentsLoading = false,
  hostAgentsError = false,
  onRefreshHostAgents,
  latestRunnerPairing = null,
  onCreateRunnerPairing,
  onRevokeRunnerDevice,
  onEnableLocalHostRunner,
  onDisableLocalHostRunner,
  onInstallHostAgent,
  onPollHostAgentInstall,
  onStartHostAgentLogin,
  onSubmitHostAgentLogin,
  onPollHostAgentLogin,
  onCancelHostAgentLogin,
  onSaveModelConfig,
  onTestModel,
  onCreatePersonalVaultItem,
  onUpdatePersonalVaultItem,
  onDeletePersonalVaultItem,
  onCreateEmailAccount,
  onUpdateEmailAccount,
  onDeleteEmailAccount,
  onTestEmailAccount,
  onImportPlugin,
  onConfirmPluginImport,
  onTogglePlugin,
  onDeletePlugin,
  onPluginComponentAction,
  onCreateMcpServer,
  onPatchMcpServer,
  onDeleteMcpServer,
  onTestMcpServer,
  onReconnectMcpServer,
  onPatchPluginComponent,
  onAuditPlugins,
  onPatchApprovalPolicy,
  onRevokeAuthorization,
  onResetPermissions,
  onChangeUsageRange,
  onExportBackup,
  onExportBackupZip,
  onExportBackupEncrypted,
  onRestoreBackup,
  onRestoreBackupArchive,
  onPreviewReset,
  onSystemReset,
}: SettingsDialogProps) {
  const settingsCopy = getSettingsCopy(locale);
  const { ref: dialogRef, dialogProps } = useAiloraDialog(open, onClose);
  useEffect(() => {
    if (!open) return;
    const el = dialogRef.current;
    if (el?.open) el.focus({ preventScroll: true });
  }, [dialogRef, open]);
  const backdropMouseDownTargetRef = useRef<EventTarget | null>(null);
  const [activeTab, setActiveTab] = useState<SettingsTabId>(initialTab ?? 'appearance');
  const [visitedTabs, setVisitedTabs] = useState<ReadonlySet<SettingsTabId>>(
    () => new Set([initialTab ?? 'appearance']),
  );
  const prevOpenRef = useRef(open);
  useEffect(() => {
    const justOpened = open && !prevOpenRef.current;
    prevOpenRef.current = open;
    if (!justOpened || !initialTab) return;
    setActiveTab(initialTab);
    setVisitedTabs((prev) => {
      if (prev.has(initialTab)) return prev;
      const next = new Set(prev);
      next.add(initialTab);
      return next;
    });
  }, [initialTab, open]);
  const [searchQuery, setSearchQuery] = useState('');
  const [notice, setNotice] = useState<{
    readonly text: string;
    readonly tone: 'info' | 'error';
  } | null>(null);

  const handleNotify = (text: string, tone: 'info' | 'error' = 'info') => {
    setNotice({ text, tone });
  };

  useEffect(() => {
    if (!notice || notice.tone === 'error') return;
    const t = window.setTimeout(() => setNotice(null), 3200);
    return () => window.clearTimeout(t);
  }, [notice]);

  const selectTab = (tab: SettingsTabId) => {
    setNotice(null);
    setActiveTab(tab);
    setVisitedTabs((prev) => {
      if (prev.has(tab)) return prev;
      const next = new Set(prev);
      next.add(tab);
      return next;
    });
  };

  const searchMatchedTabs = searchQuery.trim()
    ? filterSettingsTabs(searchQuery, locale).matchedTabs
    : null;
  const noSearchMatches = searchMatchedTabs !== null && searchMatchedTabs.size === 0;

  const renderPanel = (tab: SettingsTabId, node: React.ReactNode) => {
    const tabInDom = !searchMatchedTabs || searchMatchedTabs.has(tab);
    const isHidden = activeTab !== tab || !tabInDom;
    return (
      <div
        key={tab}
        role="tabpanel"
        id={`settings-panel-${tab}`}
        aria-labelledby={tabInDom ? `settings-tab-${tab}` : undefined}
        hidden={isHidden}
        ref={(el) => {
          if (!el) return;
          if (isHidden) el.setAttribute('inert', '');
          else el.removeAttribute('inert');
        }}
        className="space-y-5"
      >
        {visitedTabs.has(tab) ? (
          <Suspense fallback={<SurfaceFallback label={copy.surfaceLoadingLabel} />}>
            {node}
          </Suspense>
        ) : null}
      </div>
    );
  };

  return (
    <SettingsShell
      open={open}
      dialogRef={dialogRef}
      activeTab={activeTab}
      onSelectTab={selectTab}
      searchQuery={searchQuery}
      onChangeSearchQuery={setSearchQuery}
      notice={notice?.text ?? null}
      noticeTone={notice?.tone ?? 'info'}
      locale={locale}
      copy={settingsCopy}
      onClose={onClose}
      onBackdropMouseDown={(e) => {
        backdropMouseDownTargetRef.current = e.target;
      }}
      onBackdropClick={(e) => {
        if (backdropMouseDownTargetRef.current === dialogRef.current) {
          handleDialogBackdropDismiss(dialogRef.current, e, onClose);
        }
        backdropMouseDownTargetRef.current = null;
      }}
      dialogProps={dialogProps}
    >
      {noSearchMatches ? (
        <Empty role="status" className="settings-empty settings-no-match">
          <img
            src="/assets/companion/chibi-thinking.webp"
            alt=""
            width={92}
            height={92}
            loading="lazy"
            decoding="async"
            aria-hidden="true"
            className="ailora-ink-cutout"
          />
          <span>{copy.settingsNoMatchTitle}</span>
        </Empty>
      ) : null}
      {renderPanel(
        'appearance',
        <AppearanceSection
          copy={settingsCopy}
          locale={locale}
          themePref={themePref}
          onSelectTheme={onSelectTheme}
          onSelectLocale={onSelectLocale}
          uiPrefs={uiPrefs}
          onPatchUiPrefs={onPatchUiPrefs}
          liveVideoEnabled={liveVideoEnabled}
          onToggleLiveVideo={onToggleLiveVideo}
          isCustomAvatar={isCustomAvatar}
          onRestoreDefaultAvatar={onRestoreDefaultAvatar}
          onNotify={handleNotify}
        />,
      )}

      {renderPanel(
        'models',
        <ModelsSection
          locale={locale}
          modelConfig={modelConfig}
          modelConfigError={modelConfigError}
          catalog={catalog}
          onSaveModelConfig={onSaveModelConfig}
          onTestModel={onTestModel}
          onNotify={handleNotify}
        />,
      )}

      {renderPanel(
        'memory',
        <MemoryRhythmSection
          copy={settingsCopy}
          locale={locale}
          memoryPaused={memoryPaused}
          onToggleMemoryPaused={onToggleMemoryPaused}
          uiPrefs={uiPrefs}
          onPatchUiPrefs={onPatchUiPrefs}
          onNotify={handleNotify}
          contextThreadId={activeThreadId}
          contextThreadTitle={activeThreadTitle}
          contextThreadKind={activeThreadKind}
          timezone={timezone}
          isActive={open && activeTab === 'memory'}
        />,
      )}

      {renderPanel(
        'security',
        <SecuritySection
          locale={locale}
          approvalPolicy={approvalPolicy}
          authorizations={authorizations}
          recentPermissionActivity={recentPermissionActivity}
          personalVault={personalVault}
          browserSiteStates={browserSiteStates}
          onDeleteBrowserSiteState={onDeleteBrowserSiteState}
          emailAccounts={emailAccounts}
          inboundEmails={inboundEmails}
          inboundEmailsLoading={inboundEmailsLoading}
          onRefreshInboundEmails={onRefreshInboundEmails}
          onPatchApprovalPolicy={onPatchApprovalPolicy}
          onRevokeAuthorization={onRevokeAuthorization}
          onResetPermissions={onResetPermissions}
          onCreatePersonalVaultItem={onCreatePersonalVaultItem}
          onUpdatePersonalVaultItem={onUpdatePersonalVaultItem}
          onDeletePersonalVaultItem={onDeletePersonalVaultItem}
          onCreateEmailAccount={onCreateEmailAccount}
          onUpdateEmailAccount={onUpdateEmailAccount}
          onDeleteEmailAccount={onDeleteEmailAccount}
          onTestEmailAccount={onTestEmailAccount}
          onNotify={handleNotify}
        />,
      )}

      {renderPanel(
        'usage',
        <UsageSection
          locale={locale}
          usageBreakdown={usageBreakdown}
          loading={usageLoading}
          usageRange={usageRange}
          onChangeUsageRange={onChangeUsageRange}
        />,
      )}

      {renderPanel(
        'plugins',
        <PluginsSection
          locale={locale}
          plugins={plugins}
          mcpServers={mcpServers}
          onCreateMcpServer={onCreateMcpServer}
          onPatchMcpServer={onPatchMcpServer}
          onDeleteMcpServer={onDeleteMcpServer}
          onTestMcpServer={onTestMcpServer}
          onReconnectMcpServer={onReconnectMcpServer}
          onImportPlugin={onImportPlugin}
          onConfirmPluginImport={onConfirmPluginImport}
          onTogglePlugin={onTogglePlugin}
          onDeletePlugin={onDeletePlugin}
          onPluginComponentAction={onPluginComponentAction}
          onPatchPluginComponent={onPatchPluginComponent}
          onAuditPlugins={onAuditPlugins}
          onNotify={handleNotify}
        />,
      )}

      {renderPanel(
        'devices',
        <DeviceDataSection
          active={open && activeTab === 'devices'}
          copy={settingsCopy}
          locale={locale}
          devices={devices}
          currentDeviceId={currentDeviceId}
          latestInvite={latestInvite}
          backupPreview={backupPreview}
          onCreateInvite={onCreateInvite}
          onRevokeDevice={onRevokeDevice}
          onRefreshDevices={onRefreshDevices}
          runnerEnabled={runnerEnabled}
          runnerDevices={runnerDevices}
          runnerPublicOrigin={runnerPublicOrigin}
          runnerAllowInsecureLoopback={runnerAllowInsecureLoopback}
          localHostRunner={localHostRunner}
          externalProfiles={externalProfiles}
          hostAgents={hostAgents}
          hostAgentsLoading={hostAgentsLoading}
          hostAgentsError={hostAgentsError}
          onRefreshHostAgents={onRefreshHostAgents}
          latestRunnerPairing={latestRunnerPairing}
          onCreateRunnerPairing={onCreateRunnerPairing}
          onRevokeRunnerDevice={onRevokeRunnerDevice}
          onEnableLocalHostRunner={onEnableLocalHostRunner}
          onDisableLocalHostRunner={onDisableLocalHostRunner}
          onInstallHostAgent={onInstallHostAgent}
          onPollHostAgentInstall={onPollHostAgentInstall}
          onStartHostAgentLogin={onStartHostAgentLogin}
          onSubmitHostAgentLogin={onSubmitHostAgentLogin}
          onPollHostAgentLogin={onPollHostAgentLogin}
          onCancelHostAgentLogin={onCancelHostAgentLogin}
          onExportBackup={onExportBackup}
          onExportBackupZip={onExportBackupZip}
          onExportBackupEncrypted={onExportBackupEncrypted}
          onRestoreBackup={onRestoreBackup}
          onRestoreBackupArchive={onRestoreBackupArchive}
          onPreviewReset={onPreviewReset}
          onSystemReset={onSystemReset}
          onNotify={handleNotify}
        />,
      )}
    </SettingsShell>
  );
}
