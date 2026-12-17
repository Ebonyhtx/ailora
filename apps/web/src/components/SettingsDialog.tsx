import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { MagnifyingGlass } from '@phosphor-icons/react';
import type { ThemePreference } from '@ailora/design-tokens';
import type { CopyBundle } from '../lib/i18n.js';
import { handleDialogBackdropDismiss } from '../lib/motion.js';
import type {
  ApiProtocol,
  ApprovalPolicyState,
  CapabilityGrantItem,
  BackupPreviewPayload,
  BackupRestoreResult,
  BackupScope,
  BundledCatalogPayload,
  DeviceRecord,
  LocaleCode,
  McpInspectPayload,
  McpServerRecord,
  ModelConfigState,
  ModelStudioConfig,
  PairingInvitePayload,
  PreapprovalItem,
  PersonalVaultItem,
  PersonalVaultPayload,
  ProviderKind,
  ProvidersConfigV2,
  ProvidersV2State,
  ReasoningEffort,
  UiPrefs,
  UsageBreakdownPayload,
  UsageRange,
  VaultCredentialsPayload,
} from '../lib/types.js';
import { AppearanceSection } from './settings/AppearanceSection.js';
import { MemoryRhythmSection } from './settings/MemoryRhythmSection.js';
import { SettingsShell } from './settings/SettingsShell.js';
import { Empty, EmptyMedia } from './ui/Empty.js';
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
import { filterSettingsTabs, type SettingsTabId } from './settings/search-index.js';

export type { SettingsTabId };

export interface SettingsDialogProps {
  readonly open: boolean;
  readonly copy: CopyBundle;
  readonly themePref: ThemePreference;
  readonly locale: LocaleCode;
  readonly uiPrefs: UiPrefs;
  readonly liveVideoEnabled: boolean;
  readonly isCustomAvatar?: boolean | undefined;
  readonly memoryPaused: boolean;
  readonly devices: readonly DeviceRecord[];
  readonly currentDeviceId?: string | null | undefined;
  readonly latestInvite: PairingInvitePayload | null;
  readonly modelConfig: ModelConfigState | null;
  readonly providersState?: ProvidersV2State | null | undefined;
  readonly catalog?: BundledCatalogPayload | null | undefined;
  readonly vaultCredentials?: VaultCredentialsPayload | null | undefined;
  readonly personalVault?: PersonalVaultPayload | null | undefined;
  readonly mcpServers?: readonly McpServerRecord[] | undefined;
  readonly backupPreview?: BackupPreviewPayload | null | undefined;
  readonly approvalPolicy?: ApprovalPolicyState | null | undefined;
  readonly preapprovals?: readonly PreapprovalItem[] | undefined;
  readonly capabilityGrants?: readonly CapabilityGrantItem[] | undefined;
  readonly usageBreakdown?: UsageBreakdownPayload | null | undefined;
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
  readonly onSaveProvidersV2?:
    | ((payload: {
        providers_v2: ProvidersConfigV2;
        inline_secrets?: Record<string, string> | undefined;
      }) => Promise<void>)
    | undefined;
  readonly onSaveModelStudio: (payload: {
    studio: ModelStudioConfig;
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
  readonly onCreateMcpServer?:
    | ((input: {
        name: string;
        transport: 'stdio_sandbox' | 'streamable_http';
        endpoint_or_cmd: string;
        allowlist?: readonly string[] | undefined;
      }) => Promise<McpServerRecord>)
    | undefined;
  readonly onToggleMcpServer?: ((id: string, enabled: boolean) => Promise<void>) | undefined;
  readonly onDeleteMcpServer?: ((id: string) => Promise<void>) | undefined;
  readonly onInspectMcpServer?: ((id: string) => Promise<McpInspectPayload>) | undefined;
  readonly onPatchApprovalPolicy?:
    ((patch: { web_fetch?: 'auto' | 'ask' | undefined }) => Promise<void>) | undefined;
  readonly onRevokePreapproval?: ((id: string) => Promise<void>) | undefined;
  readonly onRevokeCapabilityGrant?: ((id: string) => Promise<void>) | undefined;
  readonly onResetPermissions?: (() => Promise<void>) | undefined;
  readonly onChangeUsageRange?: ((range: UsageRange) => Promise<void>) | undefined;
  readonly onExportBackup: () => Promise<void>;
  readonly onExportBackupZip?: ((scopes: readonly BackupScope[]) => Promise<void>) | undefined;
  readonly onRestoreBackup: (bundle: Record<string, unknown>) => Promise<void>;
  readonly onRestoreBackupArchive?:
    | ((input: {
        readonly fileBytes: ArrayBuffer;
        readonly isZip: boolean;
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
  copy,
  themePref,
  locale,
  uiPrefs,
  liveVideoEnabled,
  isCustomAvatar = false,
  memoryPaused,
  devices,
  currentDeviceId = null,
  latestInvite,
  modelConfig,
  providersState = null,
  catalog = null,
  personalVault = null,
  mcpServers = [],
  backupPreview = null,
  approvalPolicy = null,
  preapprovals = [],
  capabilityGrants = [],
  usageBreakdown = null,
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
  onSaveProvidersV2,
  onSaveModelStudio,
  onTestModel,
  onCreatePersonalVaultItem,
  onUpdatePersonalVaultItem,
  onDeletePersonalVaultItem,
  onCreateMcpServer,
  onToggleMcpServer,
  onDeleteMcpServer,
  onInspectMcpServer,
  onPatchApprovalPolicy,
  onRevokePreapproval,
  onRevokeCapabilityGrant,
  onResetPermissions,
  onChangeUsageRange,
  onExportBackup,
  onExportBackupZip,
  onRestoreBackup,
  onRestoreBackupArchive,
  onPreviewReset,
  onSystemReset,
}: SettingsDialogProps) {
  const { ref: dialogRef, dialogProps } = useAiloraDialog(open, onClose);
  const backdropMouseDownTargetRef = useRef<EventTarget | null>(null);
  const [activeTab, setActiveTab] = useState<SettingsTabId>('appearance');
  const [visitedTabs, setVisitedTabs] = useState<ReadonlySet<SettingsTabId>>(
    () => new Set(['appearance']),
  );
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
      copy={copy}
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
          <EmptyMedia>
            <MagnifyingGlass size={20} aria-hidden="true" />
          </EmptyMedia>
          <span>{copy.settingsNoMatchTitle}</span>
        </Empty>
      ) : null}
      {renderPanel(
        'appearance',
        <AppearanceSection
          copy={copy}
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
          providersState={providersState}
          catalog={catalog}
          onSaveProvidersV2={onSaveProvidersV2}
          onSaveModelStudio={onSaveModelStudio}
          onTestModel={onTestModel}
          onNotify={handleNotify}
        />,
      )}

      {renderPanel(
        'memory',
        <MemoryRhythmSection
          copy={copy}
          locale={locale}
          memoryPaused={memoryPaused}
          onToggleMemoryPaused={onToggleMemoryPaused}
          uiPrefs={uiPrefs}
          onPatchUiPrefs={onPatchUiPrefs}
          onNotify={handleNotify}
        />,
      )}

      {renderPanel(
        'security',
        <SecuritySection
          locale={locale}
          approvalPolicy={approvalPolicy}
          preapprovals={preapprovals}
          capabilityGrants={capabilityGrants}
          personalVault={personalVault}
          mcpServers={mcpServers}
          onPatchApprovalPolicy={onPatchApprovalPolicy}
          onRevokePreapproval={onRevokePreapproval}
          onRevokeCapabilityGrant={onRevokeCapabilityGrant}
          onResetPermissions={onResetPermissions}
          onCreatePersonalVaultItem={onCreatePersonalVaultItem}
          onUpdatePersonalVaultItem={onUpdatePersonalVaultItem}
          onDeletePersonalVaultItem={onDeletePersonalVaultItem}
          onCreateMcpServer={onCreateMcpServer}
          onToggleMcpServer={onToggleMcpServer}
          onDeleteMcpServer={onDeleteMcpServer}
          onInspectMcpServer={onInspectMcpServer}
          onNotify={handleNotify}
        />,
      )}

      {renderPanel(
        'usage',
        <UsageSection
          locale={locale}
          usageBreakdown={usageBreakdown}
          usageRange={usageRange}
          onChangeUsageRange={onChangeUsageRange}
        />,
      )}

      {renderPanel(
        'devices',
        <DeviceDataSection
          copy={copy}
          locale={locale}
          devices={devices}
          currentDeviceId={currentDeviceId}
          latestInvite={latestInvite}
          backupPreview={backupPreview}
          onCreateInvite={onCreateInvite}
          onRevokeDevice={onRevokeDevice}
          onRefreshDevices={onRefreshDevices}
          onExportBackup={onExportBackup}
          onExportBackupZip={onExportBackupZip}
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
