import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ailoraApi } from '../lib/api.js';
import { PENDING_SENDS_STORAGE_KEY, SPLIT_LEFT_STORAGE_KEY } from '../lib/pending-sends.js';
import {
  FONT_SCALE_STORAGE_KEY,
  MOTION_INTENSITY_STORAGE_KEY,
  THEME_PREF_STORAGE_KEY,
} from '../lib/theme.js';
import type {
  ApprovalPolicyState,
  BackupPreviewPayload,
  BackupScope,
  BundledCatalogPayload,
  CharacterAvatarConfig,
  DetectedExternalAgentRecord,
  EmailAccountCreatePayload,
  EmailAccountUpdatePayload,
  EmailTestConnectionPayload,
  HostAgentCredentialEnvVar,
  HostAgentLoginMode,
  IdentityDocRecord,
  LocalHostRunnerStatusRecord,
  LocaleCode,
  McpServerRecord,
  ModelConfigState,
  PairingInvitePayload,
  PersonalVaultPayload,
  PluginComponentType,
  PluginRecord,
  ProvidersConfigV2,
  RunnerDevicesPayload,
  RunnerPairingCodePayload,
  UsageBreakdownPayload,
  UsageRange,
  UserStateRecord,
  VaultCredentialsPayload,
} from '../lib/types.js';
import {
  authorizationsQueryOptions,
  browserSiteStatesQueryOptions,
  emailAccountsQueryOptions,
  mcpServersListQueryOptions,
  pluginsListQueryOptions,
  queryKeys,
  searchQueryOptions,
  type CoalescedInvalidator,
} from '../queries/index.js';

export type SettingsTab =
  'appearance' | 'models' | 'memory' | 'security' | 'usage' | 'plugins' | 'devices';

export interface UseDeskModalsOptions {
  readonly showReceiptEntry: boolean;
  readonly userState: UserStateRecord;
  readonly setUserState: Dispatch<SetStateAction<UserStateRecord>>;
  readonly liveVideoEnabled: boolean;
  readonly setLiveVideoEnabled: Dispatch<SetStateAction<boolean>>;
  readonly setAvatarConfig: Dispatch<SetStateAction<CharacterAvatarConfig | undefined>>;
  readonly setModelConfig: Dispatch<SetStateAction<ModelConfigState | null>>;
  readonly setModelConfigError: Dispatch<SetStateAction<string | null>>;
  readonly applyRunnerDevicesPayload: (payload: RunnerDevicesPayload) => void;
  readonly setLocalHostRunnerStatus: (status: LocalHostRunnerStatusRecord | null) => void;
  readonly refreshBrowserSiteStates: () => Promise<void>;
  readonly clearTransientNote: () => void;
  readonly invalidator: CoalescedInvalidator;
  readonly closeAllInspectDialogs: () => void;
  readonly resetBootstrapOnDay0: () => void;
  readonly resetMessagesOnDay0: () => void;
  readonly resetPreferencesOnDay0: () => void;
  readonly resetNavigationOnDay0: () => void;
  readonly resetBrowserOnDay0: () => void;
  readonly hydrateDeskData: (explicitThreadId?: string) => Promise<void>;
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

export function useDeskModals({
  showReceiptEntry,
  userState,
  setUserState,
  liveVideoEnabled,
  setLiveVideoEnabled,
  setAvatarConfig,
  setModelConfig,
  setModelConfigError,
  applyRunnerDevicesPayload,
  setLocalHostRunnerStatus,
  refreshBrowserSiteStates,
  clearTransientNote,
  invalidator,
  closeAllInspectDialogs,
  resetBootstrapOnDay0,
  resetMessagesOnDay0,
  resetPreferencesOnDay0,
  resetNavigationOnDay0,
  resetBrowserOnDay0,
  hydrateDeskData,
}: UseDeskModalsOptions) {
  const queryClient = useQueryClient();

  // Modal open state
  const [searchOpen, setSearchOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab>('appearance');
  const [settingsActiveTab, setSettingsActiveTab] = useState<SettingsTab>('appearance');
  const [openDocKey, setOpenDocKey] = useState<IdentityDocRecord['doc_key'] | null>(null);
  const [receiptMessageId, setReceiptMessageId] = useState<string | null>(null);
  const settingsTabFetchedAtRef = useRef<Map<SettingsTab, number>>(new Map());

  // Settings-scoped data
  const [latestInvite, setLatestInvite] = useState<PairingInvitePayload | null>(null);
  const [vaultCredentials, setVaultCredentials] = useState<VaultCredentialsPayload | null>(null);
  const [approvalPolicy, setApprovalPolicy] = useState<ApprovalPolicyState | null>(null);
  const [usageBreakdown, setUsageBreakdown] = useState<UsageBreakdownPayload | null>(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const [usageRange, setUsageRange] = useState<UsageRange>('30d');
  const [bundledCatalog, setBundledCatalog] = useState<BundledCatalogPayload | null>(null);
  const [personalVault, setPersonalVault] = useState<PersonalVaultPayload | null>(null);
  const [backupPreview, setBackupPreview] = useState<BackupPreviewPayload | null>(null);
  const [hostAgents, setHostAgents] = useState<DetectedExternalAgentRecord[] | undefined>(
    undefined,
  );
  const [hostAgentsLoading, setHostAgentsLoading] = useState(false);
  const [hostAgentsError, setHostAgentsError] = useState(false);
  const hostAgentsReqSeqRef = useRef(0);
  const [latestRunnerPairing, setLatestRunnerPairing] = useState<RunnerPairingCodePayload | null>(
    null,
  );

  useEffect(() => {
    if (!showReceiptEntry) setReceiptMessageId(null);
  }, [showReceiptEntry]);

  // --- Host external agents & local host runner ---
  const handleRefreshHostAgents = useCallback(async (force = false) => {
    const seq = ++hostAgentsReqSeqRef.current;
    setHostAgentsLoading(true);
    setHostAgentsError(false);
    try {
      const res = await ailoraApi.detectHostExternalAgents(force);
      if (seq !== hostAgentsReqSeqRef.current) return;
      setHostAgents(Array.isArray(res.items) ? [...res.items] : []);
    } catch {
      if (seq !== hostAgentsReqSeqRef.current) return;
      setHostAgentsError(true);
    } finally {
      if (seq === hostAgentsReqSeqRef.current) {
        setHostAgentsLoading(false);
      }
    }
  }, []);

  const handleEnableLocalHostRunner = useCallback(async () => {
    const res = await ailoraApi.enableLocalHostRunner();
    setLocalHostRunnerStatus(res.status);
    const devicesRes = await ailoraApi.listRunnerDevices().catch(() => null);
    if (devicesRes) applyRunnerDevicesPayload(devicesRes);
  }, [applyRunnerDevicesPayload, setLocalHostRunnerStatus]);

  const handleDisableLocalHostRunner = useCallback(async () => {
    const res = await ailoraApi.disableLocalHostRunner();
    setLocalHostRunnerStatus(res.status);
    const devicesRes = await ailoraApi.listRunnerDevices().catch(() => null);
    if (devicesRes) applyRunnerDevicesPayload(devicesRes);
  }, [applyRunnerDevicesPayload, setLocalHostRunnerStatus]);

  const handleInstallHostAgent = useCallback(async (agentId: string, bridgeOnly: boolean) => {
    const res = await ailoraApi.installHostAgent(agentId, {
      confirmed: true,
      bridge_only: bridgeOnly,
    });
    return res.job;
  }, []);

  const handlePollHostAgentInstall = useCallback(async (agentId: string) => {
    const res = await ailoraApi.getHostAgentInstallStatus(agentId);
    return res.job;
  }, []);

  const handleStartHostAgentLogin = useCallback(
    async (agentId: string, mode: HostAgentLoginMode) => {
      const res = await ailoraApi.startHostAgentLogin(agentId, mode);
      return res.session;
    },
    [],
  );

  const handleSubmitHostAgentLogin = useCallback(
    async (
      agentId: string,
      input: {
        readonly session_id?: string | undefined;
        readonly mode?: HostAgentLoginMode | undefined;
        readonly code?: string | undefined;
        readonly callback_url?: string | undefined;
        readonly api_key?: string | undefined;
        readonly env_var?: HostAgentCredentialEnvVar | undefined;
      },
    ) => {
      const res = await ailoraApi.submitHostAgentLogin(agentId, input);
      return res.session;
    },
    [],
  );

  const handlePollHostAgentLogin = useCallback(async (agentId: string) => {
    const res = await ailoraApi.getHostAgentLoginStatus(agentId);
    return res.session;
  }, []);

  const handleCancelHostAgentLogin = useCallback(
    async (agentId: string, sessionId?: string | undefined) => {
      await ailoraApi.cancelHostAgentLogin(agentId, sessionId);
    },
    [],
  );

  // --- Opening settings tabs (ADR-0124 per-tab lazy API loading) ---
  const SETTINGS_TAB_CACHE_TTL_MS = 60_000;

  const loadSettingsTabData = useCallback(
    (tab: SettingsTab, options?: { readonly force?: boolean | undefined }) => {
      const now = Date.now();
      const lastFetched = settingsTabFetchedAtRef.current.get(tab);
      if (
        !options?.force &&
        lastFetched !== undefined &&
        now - lastFetched < SETTINGS_TAB_CACHE_TTL_MS
      ) {
        return;
      }
      settingsTabFetchedAtRef.current.set(tab, now);

      switch (tab) {
        case 'appearance':
          // Appearance relies exclusively on already-hydrated bootstrap state (0 extra requests).
          return;
        case 'models':
          void ailoraApi
            .getSettingsCatalog()
            .then((c) => setBundledCatalog(c))
            .catch(() => {
              settingsTabFetchedAtRef.current.delete('models');
            });
          return;
        case 'memory':
          // MemoryRhythmSection fetches its active-thread context breakdown & voice status when active.
          return;
        case 'security':
          void ailoraApi
            .getApprovalPolicy()
            .then((p) => setApprovalPolicy(p))
            .catch(() => undefined);
          void queryClient
            .fetchQuery({
              ...authorizationsQueryOptions(),
              staleTime: SETTINGS_TAB_CACHE_TTL_MS,
            })
            .catch(() => undefined);
          void queryClient
            .fetchQuery({
              ...browserSiteStatesQueryOptions(),
              staleTime: SETTINGS_TAB_CACHE_TTL_MS,
            })
            .catch(() => undefined);
          void ailoraApi
            .listPersonalVault()
            .then((pv) => setPersonalVault(pv))
            .catch(() => undefined);
          void queryClient
            .fetchQuery({
              ...emailAccountsQueryOptions(),
              staleTime: SETTINGS_TAB_CACHE_TTL_MS,
            })
            .catch(() => undefined);
          return;
        case 'usage':
          setUsageLoading(true);
          void ailoraApi
            .getUsageBreakdown(usageRange)
            .then((u) => setUsageBreakdown(u))
            .catch(() => {
              settingsTabFetchedAtRef.current.delete('usage');
            })
            .finally(() => setUsageLoading(false));
          return;
        case 'plugins':
          void queryClient
            .fetchQuery({
              ...pluginsListQueryOptions(),
              staleTime: SETTINGS_TAB_CACHE_TTL_MS,
            })
            .catch(() => undefined);
          void queryClient
            .fetchQuery({
              ...mcpServersListQueryOptions(),
              staleTime: SETTINGS_TAB_CACHE_TTL_MS,
            })
            .catch(() => undefined);
          return;
        case 'devices':
          void queryClient.invalidateQueries({
            queryKey: queryKeys.devices.list(),
            exact: true,
            refetchType: 'active',
          });
          void queryClient.invalidateQueries({
            queryKey: queryKeys.devices.runners(),
            exact: true,
            refetchType: 'active',
          });
          void ailoraApi
            .previewBackup()
            .then((bp) => setBackupPreview(bp))
            .catch(() => {
              settingsTabFetchedAtRef.current.delete('devices');
            });
          return;
      }
    },
    [queryClient, usageRange],
  );

  const handleOpenSettingsTab = useCallback(
    (tab: SettingsTab = 'appearance') => {
      setSettingsInitialTab(tab);
      setSettingsActiveTab(tab);
      setSettingsOpen(true);
      loadSettingsTabData(tab);
    },
    [loadSettingsTabData],
  );

  const handleSelectSettingsTab = useCallback(
    (tab: SettingsTab) => {
      setSettingsActiveTab(tab);
      loadSettingsTabData(tab);
    },
    [loadSettingsTabData],
  );

  const handleOpenSettings = useCallback(() => {
    handleOpenSettingsTab('appearance');
  }, [handleOpenSettingsTab]);

  const handleOpenVoiceSettings = useCallback(() => {
    clearTransientNote();
    handleOpenSettingsTab('models');
  }, [clearTransientNote, handleOpenSettingsTab]);

  // --- Search & Editorial Doc handlers ---
  const handleRunSearch = useCallback(
    (q: string) => queryClient.fetchQuery(searchQueryOptions(q)),
    [queryClient],
  );

  const handleSaveIdentityDoc = useCallback(
    async (docKey: IdentityDocRecord['doc_key'], contentMd: string) => {
      const res = await ailoraApi.updateIdentityDoc(docKey, contentMd);
      queryClient.setQueryData<{ items: IdentityDocRecord[] }>(
        queryKeys.identity.docs(),
        (prev) => {
          const items = prev?.items ?? [];
          const exists = items.some((d) => d.doc_key === docKey);
          return {
            items: exists
              ? items.map((d) => (d.doc_key === docKey ? res.doc : d))
              : [...items, res.doc],
          };
        },
      );
    },
    [queryClient],
  );

  const handleUndoIdentityDoc = useCallback(
    async (docKey: IdentityDocRecord['doc_key']) => {
      const res = await ailoraApi.undoIdentityDoc(docKey);
      if (res.doc) {
        queryClient.setQueryData<{ items: IdentityDocRecord[] }>(
          queryKeys.identity.docs(),
          (prev) => ({
            items: (prev?.items ?? []).map((d) => (d.doc_key === docKey ? res.doc! : d)),
          }),
        );
      }
    },
    [queryClient],
  );

  // --- SettingsDialog mutation handlers ---
  const handleSelectLocale = useCallback(
    async (loc: LocaleCode) => {
      const prev = userState.locale;
      setUserState((cur) => ({ ...cur, locale: loc }));
      try {
        await ailoraApi.patchSettings({ locale: loc });
      } catch (err) {
        setUserState((cur) => ({ ...cur, locale: prev }));
        throw err;
      }
    },
    [setUserState, userState.locale],
  );

  const handleToggleLiveVideo = useCallback(
    async (enabled: boolean) => {
      const prev = liveVideoEnabled;
      setLiveVideoEnabled(enabled);
      try {
        const updated = await ailoraApi.patchCharacter({
          video_companion_enabled: enabled,
        });
        setLiveVideoEnabled(Boolean(updated.character.avatar?.video_companion_enabled));
        setAvatarConfig(updated.character.avatar);
      } catch (err) {
        setLiveVideoEnabled(prev);
        throw err;
      }
    },
    [liveVideoEnabled, setAvatarConfig, setLiveVideoEnabled],
  );

  const handleRestoreDefaultAvatar = useCallback(async () => {
    const updated = await ailoraApi.patchCharacter({ restore_default_avatar: true });
    setAvatarConfig(updated.character.avatar);
  }, [setAvatarConfig]);

  const handleToggleMemoryPaused = useCallback(
    async (paused: boolean) => {
      const prev = userState.memory_paused;
      setUserState((cur) => ({ ...cur, memory_paused: paused ? 1 : 0 }));
      try {
        await ailoraApi.patchSettings({ memory_paused: paused });
      } catch (err) {
        setUserState((cur) => ({ ...cur, memory_paused: prev }));
        throw err;
      }
    },
    [setUserState, userState.memory_paused],
  );

  const handleCreateInvite = useCallback(async () => {
    const invite = await ailoraApi.createPairingInvite(300);
    setLatestInvite(invite);
  }, []);

  const handleRevokeDevice = useCallback(
    async (id: string) => {
      await ailoraApi.revokeDevice(id);
      const res = await ailoraApi.listDevices();
      queryClient.setQueryData(queryKeys.devices.list(), res);
    },
    [queryClient],
  );

  const handleRefreshDevices = useCallback(async () => {
    const [res, runnerRes] = await Promise.all([
      ailoraApi.listDevices(),
      ailoraApi.listRunnerDevices().catch(() => null),
    ]);
    queryClient.setQueryData(queryKeys.devices.list(), res);
    if (runnerRes) applyRunnerDevicesPayload(runnerRes);
  }, [applyRunnerDevicesPayload, queryClient]);

  const handleCreateRunnerPairing = useCallback(async () => {
    const pairing = await ailoraApi.createRunnerPairingCode(300);
    setLatestRunnerPairing(pairing);
  }, []);

  const handleRevokeRunnerDevice = useCallback(
    async (id: string) => {
      await ailoraApi.revokeRunnerDevice(id);
      const res = await ailoraApi.listRunnerDevices();
      applyRunnerDevicesPayload(res);
    },
    [applyRunnerDevicesPayload],
  );

  const handleSaveModelConfig = useCallback(
    async (payload: {
      providers_v2: ProvidersConfigV2;
      inline_secrets?: Record<string, string> | undefined;
    }) => {
      const res = await ailoraApi.saveModelConfig(payload);
      setModelConfig({
        vault_unlocked: res.vault_unlocked,
        configured_handles: res.configured_handles,
        providers_v2: res.providers_v2,
      });
      setModelConfigError(null);
      void ailoraApi
        .getVaultCredentials()
        .then((v) => setVaultCredentials(v))
        .catch(() => undefined);
    },
    [setModelConfig, setModelConfigError],
  );

  const handleTestModel = useCallback(
    (draft?: Parameters<typeof ailoraApi.testModelConnection>[0]) =>
      ailoraApi.testModelConnection(draft),
    [],
  );

  const handleSaveCredential = useCallback(async (handle: string, secret: string) => {
    await ailoraApi.saveCredential(handle, secret);
    const v = await ailoraApi.getVaultCredentials();
    setVaultCredentials(v);
  }, []);

  const handleDeleteCredential = useCallback(async (alias: string) => {
    await ailoraApi.deleteCredential(alias);
    const v = await ailoraApi.getVaultCredentials();
    setVaultCredentials(v);
  }, []);

  const handleDeleteBrowserSiteStateSettings = useCallback(
    async (id: string) => {
      await ailoraApi.deleteBrowserSiteState(id);
      await refreshBrowserSiteStates();
    },
    [refreshBrowserSiteStates],
  );

  const handleCreatePersonalVaultItem = useCallback(
    async (input: {
      name: string;
      site_url?: string | undefined;
      username?: string | undefined;
      secret: string;
      notes?: string | undefined;
    }) => {
      const res = await ailoraApi.createPersonalVaultItem(input);
      const nextPv = await ailoraApi.listPersonalVault().catch(() => null);
      if (nextPv) setPersonalVault(nextPv);
      return res.item;
    },
    [],
  );

  const handleUpdatePersonalVaultItem = useCallback(
    async (
      id: string,
      input: {
        name?: string | undefined;
        site_url?: string | undefined;
        username?: string | undefined;
        secret?: string | undefined;
        notes?: string | null | undefined;
      },
    ) => {
      const res = await ailoraApi.updatePersonalVaultItem(id, input);
      const nextPv = await ailoraApi.listPersonalVault().catch(() => null);
      if (nextPv) setPersonalVault(nextPv);
      return res.item;
    },
    [],
  );

  const handleDeletePersonalVaultItem = useCallback(async (id: string) => {
    await ailoraApi.deletePersonalVaultItem(id);
    const nextPv = await ailoraApi.listPersonalVault().catch(() => null);
    if (nextPv) setPersonalVault(nextPv);
  }, []);

  const handleCreateEmailAccount = useCallback(
    async (input: EmailAccountCreatePayload) => {
      const res = await ailoraApi.createEmailAccount(input);
      await queryClient
        .fetchQuery({ ...emailAccountsQueryOptions(), staleTime: 0 })
        .catch(() => null);
      return res.item;
    },
    [queryClient],
  );

  const handleUpdateEmailAccount = useCallback(
    async (id: string, input: EmailAccountUpdatePayload) => {
      const res = await ailoraApi.updateEmailAccount(id, input);
      await queryClient
        .fetchQuery({ ...emailAccountsQueryOptions(), staleTime: 0 })
        .catch(() => null);
      return res.item;
    },
    [queryClient],
  );

  const handleDeleteEmailAccount = useCallback(
    async (id: string) => {
      await ailoraApi.deleteEmailAccount(id);
      await Promise.all([
        queryClient.fetchQuery({ ...emailAccountsQueryOptions(), staleTime: 0 }).catch(() => null),
        queryClient.fetchQuery({ ...authorizationsQueryOptions(), staleTime: 0 }).catch(() => null),
      ]);
    },
    [queryClient],
  );

  const handleTestEmailAccount = useCallback(
    (input: EmailTestConnectionPayload) => ailoraApi.testEmailAccount(input),
    [],
  );

  const refreshPluginsMcpAndAuth = useCallback(async () => {
    await Promise.all([
      queryClient.fetchQuery({ ...pluginsListQueryOptions(), staleTime: 0 }).catch(() => null),
      queryClient.fetchQuery({ ...mcpServersListQueryOptions(), staleTime: 0 }).catch(() => null),
      queryClient.fetchQuery({ ...authorizationsQueryOptions(), staleTime: 0 }).catch(() => null),
    ]);
  }, [queryClient]);

  const handleImportPlugin = useCallback(
    (input: Parameters<typeof ailoraApi.importPlugin>[0]) => ailoraApi.importPlugin(input),
    [],
  );

  const handleConfirmPluginImport = useCallback(
    async (ticketId: string, decision: 'confirm' | 'cancel') => {
      const res = await ailoraApi.confirmPluginImport(ticketId, decision);
      await refreshPluginsMcpAndAuth();
      return res;
    },
    [refreshPluginsMcpAndAuth],
  );

  const handleTogglePlugin = useCallback(
    async (name: string, enabled: boolean) => {
      const res = await ailoraApi.setPluginEnabled(name, enabled);
      const [list, mcpList] = await Promise.all([
        ailoraApi.listPlugins().catch(() => null),
        ailoraApi.listMcpServers().catch(() => null),
      ]);
      if (list) {
        queryClient.setQueryData(queryKeys.plugins.list(), list);
      } else {
        queryClient.setQueryData<{ items: PluginRecord[] }>(queryKeys.plugins.list(), (prev) => ({
          items: (prev?.items ?? []).map((p) => (p.name === name ? res.plugin : p)),
        }));
      }
      if (mcpList) queryClient.setQueryData(queryKeys.plugins.mcpServers(), mcpList);
    },
    [queryClient],
  );

  const handleDeletePlugin = useCallback(
    async (name: string) => {
      await ailoraApi.deletePlugin(name);
      await refreshPluginsMcpAndAuth();
    },
    [refreshPluginsMcpAndAuth],
  );

  const handlePluginComponentAction = useCallback(
    async (
      name: string,
      type: PluginComponentType,
      key: string,
      action: 'approve' | 'revoke' | 'enable' | 'disable' | 'rollback' | 'restore',
    ) => {
      await ailoraApi.pluginComponentAction(name, type, key, action);
      await refreshPluginsMcpAndAuth();
    },
    [refreshPluginsMcpAndAuth],
  );

  const handleCreateMcpServer = useCallback(
    async (input: Parameters<typeof ailoraApi.createMcpServer>[0]) => {
      const created = await ailoraApi.createMcpServer(input);
      const [mcpList, plList] = await Promise.all([
        ailoraApi.listMcpServers().catch(() => null),
        ailoraApi.listPlugins().catch(() => null),
      ]);
      if (mcpList) {
        queryClient.setQueryData(queryKeys.plugins.mcpServers(), mcpList);
      } else {
        queryClient.setQueryData<{ items: McpServerRecord[] }>(
          queryKeys.plugins.mcpServers(),
          (prev) => ({ items: [created, ...(prev?.items ?? [])] }),
        );
      }
      if (plList) queryClient.setQueryData(queryKeys.plugins.list(), plList);
      return created;
    },
    [queryClient],
  );

  const handlePatchMcpServer = useCallback(
    async (id: string, patch: Parameters<typeof ailoraApi.patchMcpServer>[1]) => {
      const updated = await ailoraApi.patchMcpServer(id, patch);
      const [mcpList] = await Promise.all([
        ailoraApi.listMcpServers().catch(() => null),
        queryClient.fetchQuery({ ...authorizationsQueryOptions(), staleTime: 0 }).catch(() => null),
      ]);
      if (mcpList) {
        queryClient.setQueryData(queryKeys.plugins.mcpServers(), mcpList);
      } else {
        queryClient.setQueryData<{ items: McpServerRecord[] }>(
          queryKeys.plugins.mcpServers(),
          (prev) => ({
            items: (prev?.items ?? []).map((s) => (s.id === id ? updated : s)),
          }),
        );
      }
      return updated;
    },
    [queryClient],
  );

  const handleDeleteMcpServer = useCallback(
    async (id: string) => {
      await ailoraApi.deleteMcpServer(id);
      const [mcpList, plList] = await Promise.all([
        ailoraApi.listMcpServers().catch(() => null),
        ailoraApi.listPlugins().catch(() => null),
        queryClient.fetchQuery({ ...authorizationsQueryOptions(), staleTime: 0 }).catch(() => null),
      ]);
      if (mcpList) {
        queryClient.setQueryData(queryKeys.plugins.mcpServers(), mcpList);
      } else {
        queryClient.setQueryData<{ items: McpServerRecord[] }>(
          queryKeys.plugins.mcpServers(),
          (prev) => ({ items: (prev?.items ?? []).filter((s) => s.id !== id) }),
        );
      }
      if (plList) queryClient.setQueryData(queryKeys.plugins.list(), plList);
    },
    [queryClient],
  );

  const handleTestMcpServer = useCallback(
    async (id: string) => {
      const res = await ailoraApi.testMcpServer(id);
      await queryClient
        .fetchQuery({ ...mcpServersListQueryOptions(), staleTime: 0 })
        .catch(() => null);
      return res;
    },
    [queryClient],
  );

  const handleReconnectMcpServer = useCallback(
    async (id: string) => {
      const res = await ailoraApi.reconnectMcpServer(id);
      await queryClient
        .fetchQuery({ ...mcpServersListQueryOptions(), staleTime: 0 })
        .catch(() => null);
      return res;
    },
    [queryClient],
  );

  const handlePatchPluginComponent = useCallback(
    async (
      name: string,
      key: string,
      patch: {
        readonly elicitation_policy?: 'deny' | 'approval_gated' | undefined;
        readonly default_risk_tier?: 'low' | 'medium' | 'high' | undefined;
      },
    ) => {
      await ailoraApi.patchPluginComponent(name, key, patch);
      await refreshPluginsMcpAndAuth();
    },
    [refreshPluginsMcpAndAuth],
  );

  const handleAuditPlugins = useCallback(() => ailoraApi.auditPlugins(), []);

  const handlePatchApprovalPolicy = useCallback(
    async (patch: { web_fetch?: 'auto' | 'ask' | undefined }) => {
      const next = await ailoraApi.patchApprovalPolicy(patch);
      setApprovalPolicy(next);
    },
    [],
  );

  const handleRevokeAuthorization = useCallback(
    async (id: string) => {
      await ailoraApi.revokeAuthorization(id);
      await queryClient.fetchQuery({ ...authorizationsQueryOptions(), staleTime: 0 });
    },
    [queryClient],
  );

  const handleResetPermissions = useCallback(async () => {
    const reset = await ailoraApi.resetPermissions();
    if (reset?.approval_policy) setApprovalPolicy(reset.approval_policy);
    await queryClient.fetchQuery({ ...authorizationsQueryOptions(), staleTime: 0 });
  }, [queryClient]);

  const handleChangeUsageRange = useCallback(async (nextRange: UsageRange) => {
    setUsageRange(nextRange);
    setUsageLoading(true);
    try {
      const u = await ailoraApi.getUsageBreakdown(nextRange);
      setUsageBreakdown(u);
    } finally {
      setUsageLoading(false);
    }
  }, []);

  const handleExportBackup = useCallback(async () => {
    const bundle = await ailoraApi.exportBackup();
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
    triggerBlobDownload(blob, `ailora-backup-${new Date().toISOString().slice(0, 10)}.json`);
  }, []);

  const handleExportBackupZip = useCallback(async (scopes: readonly BackupScope[]) => {
    const { blob, filename } = await ailoraApi.exportBackupZip(scopes);
    triggerBlobDownload(blob, filename);
  }, []);

  const handleExportBackupEncrypted = useCallback(
    async (scopes: readonly BackupScope[], passphrase: string) => {
      const { blob, filename } = await ailoraApi.exportBackupEncrypted(scopes, passphrase);
      triggerBlobDownload(blob, filename);
    },
    [],
  );

  const handleRestoreBackup = useCallback(
    async (bundle: Record<string, unknown>) => {
      await ailoraApi.restoreBackup(bundle);
      settingsTabFetchedAtRef.current.clear();
      await hydrateDeskData();
      await refreshPluginsMcpAndAuth();
    },
    [hydrateDeskData, refreshPluginsMcpAndAuth],
  );

  const handleRestoreBackupArchive = useCallback(
    async (input: {
      readonly fileBytes: ArrayBuffer;
      readonly isZip: boolean;
      readonly passphrase?: string | undefined;
      readonly scopes?: readonly BackupScope[] | undefined;
      readonly dryRun?: boolean | undefined;
    }) => {
      const res = await ailoraApi.restoreBackupArchive(input);
      if (!input.dryRun) {
        settingsTabFetchedAtRef.current.clear();
        await hydrateDeskData();
        const [bp] = await Promise.all([
          ailoraApi.previewBackup().catch(() => null),
          refreshPluginsMcpAndAuth(),
        ]);
        if (bp) setBackupPreview(bp);
      }
      return res;
    },
    [hydrateDeskData, refreshPluginsMcpAndAuth],
  );

  const handlePreviewReset = useCallback(() => ailoraApi.previewSystemReset(), []);

  const handleSystemReset = useCallback(
    async (input: { confirm: 'RESET'; keep_models: boolean; keep_vault?: boolean | undefined }) => {
      await ailoraApi.systemReset(input);
      try {
        window.sessionStorage.removeItem(PENDING_SENDS_STORAGE_KEY);
        window.localStorage.removeItem(SPLIT_LEFT_STORAGE_KEY);
        window.localStorage.removeItem(THEME_PREF_STORAGE_KEY);
        window.localStorage.removeItem(FONT_SCALE_STORAGE_KEY);
        window.localStorage.removeItem(MOTION_INTENSITY_STORAGE_KEY);
      } catch {
        // ignore
      }
      invalidator.cancelAll();
      closeAllInspectDialogs();
      resetBootstrapOnDay0();
      resetMessagesOnDay0();
      resetPreferencesOnDay0();
      resetNavigationOnDay0();
      resetBrowserOnDay0();
      setHostAgents(undefined);
      setLatestRunnerPairing(null);
      setUsageBreakdown(null);
      setUsageLoading(false);
      settingsTabFetchedAtRef.current.clear();
      setSettingsOpen(false);
      await hydrateDeskData('thread_main');
    },
    [
      closeAllInspectDialogs,
      hydrateDeskData,
      invalidator,
      resetBootstrapOnDay0,
      resetBrowserOnDay0,
      resetMessagesOnDay0,
      resetNavigationOnDay0,
      resetPreferencesOnDay0,
    ],
  );

  return {
    searchOpen,
    setSearchOpen,
    settingsOpen,
    setSettingsOpen,
    settingsInitialTab,
    settingsActiveTab,
    openDocKey,
    setOpenDocKey,
    receiptMessageId,
    setReceiptMessageId,

    latestInvite,
    vaultCredentials,
    approvalPolicy,
    usageBreakdown,
    usageLoading,
    usageRange,
    bundledCatalog,
    personalVault,
    backupPreview,
    hostAgents,
    hostAgentsLoading,
    hostAgentsError,
    latestRunnerPairing,

    handleOpenSettingsTab,
    handleSelectSettingsTab,
    handleOpenSettings,
    handleOpenVoiceSettings,
    handleRunSearch,
    handleSaveIdentityDoc,
    handleUndoIdentityDoc,

    handleRefreshHostAgents,
    handleEnableLocalHostRunner,
    handleDisableLocalHostRunner,
    handleInstallHostAgent,
    handlePollHostAgentInstall,
    handleStartHostAgentLogin,
    handleSubmitHostAgentLogin,
    handlePollHostAgentLogin,
    handleCancelHostAgentLogin,

    handleSelectLocale,
    handleToggleLiveVideo,
    handleRestoreDefaultAvatar,
    handleToggleMemoryPaused,
    handleCreateInvite,
    handleRevokeDevice,
    handleRefreshDevices,
    handleCreateRunnerPairing,
    handleRevokeRunnerDevice,
    handleSaveModelConfig,
    handleTestModel,
    handleSaveCredential,
    handleDeleteCredential,
    handleDeleteBrowserSiteStateSettings,
    handleCreatePersonalVaultItem,
    handleUpdatePersonalVaultItem,
    handleDeletePersonalVaultItem,
    handleCreateEmailAccount,
    handleUpdateEmailAccount,
    handleDeleteEmailAccount,
    handleTestEmailAccount,
    handleImportPlugin,
    handleConfirmPluginImport,
    handleTogglePlugin,
    handleDeletePlugin,
    handlePluginComponentAction,
    handleCreateMcpServer,
    handlePatchMcpServer,
    handleDeleteMcpServer,
    handleTestMcpServer,
    handleReconnectMcpServer,
    handlePatchPluginComponent,
    handleAuditPlugins,
    handlePatchApprovalPolicy,
    handleRevokeAuthorization,
    handleResetPermissions,
    handleChangeUsageRange,
    handleExportBackup,
    handleExportBackupZip,
    handleExportBackupEncrypted,
    handleRestoreBackup,
    handleRestoreBackupArchive,
    handlePreviewReset,
    handleSystemReset,
  };
}
