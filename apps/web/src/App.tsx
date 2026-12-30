import { lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type {
  DeclarativeAnswerPayload,
  DeclarativeAnswerRecord,
  EventLogEntry,
  PresenceState,
  ProgressState,
  RunLiveActivity,
  SystemNotice,
  TurnErrorState,
} from '@ailora/protocol';
import type { ThemeId, ThemePreference } from '@ailora/design-tokens';
import { ailoraApi, ApiRequestError } from './lib/api.js';
import { reminderIdentityMatches } from './lib/attention-reminders.js';
import { formatLocalizedError } from './lib/errors.js';
import { getCopy } from './lib/i18n.js';
import { WebOutboxService } from './lib/idb-outbox.js';
import { runCalmViewTransition } from './lib/motion.js';
import {
  applyClientTheme,
  applyFontScale,
  applyMotionIntensity,
  FONT_SCALE_STORAGE_KEY,
  getSavedFontScale,
  getSavedMotionIntensity,
  getSavedThemePreference,
  MOTION_INTENSITY_STORAGE_KEY,
  THEME_PREF_STORAGE_KEY,
} from './lib/theme.js';
import { AiloraMotionProvider } from './lib/motion-runtime.js';
import type {
  ActiveStreamSnapshot,
  ApiProtocol,
  AutonomyGrantView,
  ApprovalPolicyState,
  BackupPreviewPayload,
  BoardRecord,
  BrowserBridgeStatusPayload,
  BrowserSessionRecord,
  BrowserSiteStateRecord,
  BundledCatalogPayload,
  CharacterAvatarConfig,
  CompanionTab,
  ComposerContextRef,
  DetectedExternalAgentRecord,
  DeviceRecord,
  RunnerDeviceRecord,
  RunnerDevicesPayload,
  RunnerPairingCodePayload,
  RunnerProfileCardRecord,
  GoalRecord,
  IdentityDocRecord,
  LibraryItemRecord,
  McpServerRecord,
  PluginRecord,
  MessageAttachmentRef,
  MessageQuote,
  MessageRecord,
  ModelConfigState,
  PairingInvitePayload,
  PersonalVaultPayload,
  EmailAccountPayload,
  MailboxPayload,
  PresetAvatarId,
  ProviderKind,
  RequestDetailPayload,
  CapsuleItemRecord,
  RequestEntry,
  RoutineDetailPayload,
  RoutineRecord,
  RunDetailPayload,
  RunRecord,
  ThreadRecord,
  TrashListPayload,
  UiPrefs,
  UsageBreakdownPayload,
  UsageRange,
  UserStateRecord,
  VaultCredentialsPayload,
  WorkspaceView,
} from './lib/types.js';
import { AiloraWsMultiplexer, type WsConnectionStatus } from './lib/ws-multiplexer.js';
import {
  PENDING_SENDS_STORAGE_KEY,
  SPLIT_LEFT_STORAGE_KEY,
  addPendingSendMirror,
  createMutationId,
  getSavedSplitPct,
  inferLocaleFromBrowser,
  readPendingSends,
  removePendingSendMirror,
  writePendingSends,
} from './lib/pending-sends.js';
import { buildUploadTitle } from './lib/upload-title.js';
import { ChatStream } from './components/ChatStream.js';
import {
  ComposerIsland,
  EMPTY_COMPOSER_DRAFT,
  type ComposerDraft,
  type ComposerDraftActions,
  type ComposerHandle,
} from './components/composer/ComposerIsland.js';
import { CompanionPanel } from './components/CompanionPanel.js';
import { MobileBottomNav } from './components/MobileBottomNav.js';
import { SurfaceBoundary } from './components/ui/SurfaceBoundary.js';
import { TopCompanionBar } from './components/TopCompanionBar.js';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { useVisualViewport } from './lib/use-visual-viewport.js';
import { useStreamStore } from './stores/stream-store.js';
import { useHashLocation } from 'wouter/use-hash-location';

const loadDialogs = () => import('./components/Dialogs.js');
const BrowserSessionDialog = lazy(() =>
  import('./components/BrowserSessionDialog.js').then((module) => ({
    default: module.BrowserSessionDialog,
  })),
);
const CollectionWorkspace = lazy(() =>
  import('./components/CollectionWorkspace.js').then((module) => ({
    default: module.CollectionWorkspace,
  })),
);
const MailboxWorkspace = lazy(() =>
  import('./components/MailboxWorkspace.js').then((module) => ({
    default: module.MailboxWorkspace,
  })),
);
const BrowserWorkspace = lazy(() =>
  import('./components/BrowserWorkspace.js').then((module) => ({
    default: module.BrowserWorkspace,
  })),
);
const CommitmentDetailDialog = lazy(() =>
  loadDialogs().then((module) => ({ default: module.CommitmentDetailDialog })),
);
const FootprintDetailDialog = lazy(() =>
  loadDialogs().then((module) => ({ default: module.FootprintDetailDialog })),
);
const RequestDetailDialog = lazy(() =>
  loadDialogs().then((module) => ({ default: module.RequestDetailDialog })),
);
const SearchDialog = lazy(() => loadDialogs().then((module) => ({ default: module.SearchDialog })));
const EditorialDocView = lazy(() =>
  import('./components/EditorialDocView.js').then((module) => ({
    default: module.EditorialDocView,
  })),
);
const OnboardingHero = lazy(() =>
  import('./components/OnboardingHero.js').then((module) => ({
    default: module.OnboardingHero,
  })),
);
const WatchWorkspace = lazy(() =>
  import('./components/WatchWorkspace.js').then((module) => ({
    default: module.WatchWorkspace,
  })),
);
const SettingsDialog = lazy(() =>
  import('./components/SettingsDialog.js').then((module) => ({ default: module.SettingsDialog })),
);
const ReceiptDrawer = lazy(() =>
  import('./components/ReceiptDrawer.js').then((module) => ({ default: module.ReceiptDrawer })),
);

function createAiloraQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: 0,
        refetchOnWindowFocus: false,
        staleTime: 15_000,
      },
    },
  });
}

export function App() {
  const [queryClient] = useState(createAiloraQueryClient);
  return (
    <QueryClientProvider client={queryClient}>
      <AppShell />
    </QueryClientProvider>
  );
}

function AppShell() {
  const [authStatus, setAuthStatus] = useState<
    'checking' | 'unpaired' | 'onboarding_model' | 'paired'
  >('checking');
  const [canBootstrap, setCanBootstrap] = useState(true);
  const [currentDeviceId, setCurrentDeviceId] = useState<string | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [pairPrefill, setPairPrefill] = useState<{ inviteId: string; secret: string }>({
    inviteId: '',
    secret: '',
  });

  // Theme & user preferences
  const [themePref, setThemePref] = useState<ThemePreference>(() => getSavedThemePreference());
  const [resolvedTheme, setResolvedTheme] = useState<ThemeId>(() =>
    applyClientTheme(getSavedThemePreference()),
  );
  const [uiPrefs, setUiPrefs] = useState<UiPrefs>(() => ({
    font_scale: applyFontScale(getSavedFontScale()),
    motion_intensity: applyMotionIntensity(getSavedMotionIntensity()),
    quiet_hours_enabled: true,
    quiet_hours_start: '23:00',
    quiet_hours_end: '07:30',
    proactive_reminders_enabled: true,
    max_proactive_per_day: 3,
    heartbeat_enabled: true,
    heartbeat_checks_per_day: 3,
    auto_approve_personality_edits: true,
    show_receipt_entry: false,
  }));
  const uiPrefsRef = useRef(uiPrefs);
  const uiPrefsQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const uiPrefsSeqRef = useRef(0);
  const [userState, setUserState] = useState<UserStateRecord>({
    timezone:
      typeof Intl !== 'undefined'
        ? Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
        : 'Asia/Shanghai',
    locale: inferLocaleFromBrowser(),
    memory_paused: 0,
  });

  const locale = userState.locale;
  const copy = useMemo(() => getCopy(locale), [locale]);

  // Companion look & presence
  const [displayName, setDisplayName] = useState('Ailora');
  const [presetId, setPresetId] = useState<PresetAvatarId>('companion');
  const [avatarConfig, setAvatarConfig] = useState<CharacterAvatarConfig | undefined>(undefined);
  const [liveVideoEnabled, setLiveVideoEnabled] = useState(true);
  const [presence, setPresence] = useState<PresenceState>('idle');
  const [progress, setProgress] = useState<ProgressState>('idle');

  // Top-center & Dual-zone navigation state
  const [ribbonOpen, setRibbonOpen] = useState(false);
  const [mobileBranchSheetOpen, setMobileBranchSheetOpen] = useState(false);
  const [companionPanelOpen, setCompanionPanelOpen] = useState(false);
  const [companionTab, setCompanionTab] = useState<CompanionTab>('tracks');
  const [workspaceView, setWorkspaceView] = useState<WorkspaceView>('dialogue');
  const [watchFocusRequest, setWatchFocusRequest] = useState<{
    readonly goalId: string;
    readonly nonce: number;
    readonly filePath?: string | undefined;
    readonly rev?: number | undefined;
  } | null>(null);
  const [splitDocked, setSplitDocked] = useState(false);
  const [splitLeftPct, setSplitLeftPct] = useState<number>(() => getSavedSplitPct());
  const [isResizingSplit, setIsResizingSplit] = useState(false);
  const [isDesktopViewport, setIsDesktopViewport] = useState<boolean>(() => {
    if (typeof window === 'undefined') return true;
    return window.innerWidth >= 1024;
  });
  const [activeBoardId, setActiveBoardId] = useState<string | null>(null);
  const [selectedLibraryItemId, setSelectedLibraryItemId] = useState<string | null>(null);
  const [immersiveAppStage, setImmersiveAppStage] = useState(false);
  const [filesTreeRequest, setFilesTreeRequest] = useState<{
    readonly path?: string | undefined;
    readonly nonce: number;
  } | null>(null);

  // Domain datasets
  const [deskHydrated, setDeskHydrated] = useState(false);
  const [threads, setThreads] = useState<ThreadRecord[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string>('thread_main');
  const [messages, setMessages] = useState<MessageRecord[]>([]);
  const isStreamingActiveThread = useStreamStore(
    (state) => state.byThread[activeThreadId] !== undefined,
  );
  const queryClient = useQueryClient();
  const [hashPath] = useHashLocation();
  useVisualViewport();
  const [turnErrorByThread, setTurnErrorByThread] = useState<Record<string, TurnErrorState>>({});
  const [threadAlertsById, setThreadAlertsById] = useState<
    Record<
      string,
      { readonly threadId: string; readonly excerpt: string; readonly createdAt: string }
    >
  >({});
  const turnError = turnErrorByThread[activeThreadId] ?? null;
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
  const [scrollTarget, setScrollTarget] = useState<{
    readonly id: string;
    readonly seq: number;
  } | null>(null);
  const [receiptMessageId, setReceiptMessageId] = useState<string | null>(null);
  const latestReceiptEntry = useMemo(() => {
    const msg = [...messages]
      .reverse()
      .find((m) => m.role === 'ailora' && !m.id.startsWith('local_'));
    if (!msg) return null;
    let excerpt = '';
    try {
      const parsed = JSON.parse(msg.content_json) as { text?: string };
      excerpt = (parsed.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 64);
    } catch {
      excerpt = '';
    }
    return { messageId: msg.id, ...(excerpt ? { excerpt } : {}) };
  }, [messages]);
  const showReceiptEntry = uiPrefs.show_receipt_entry === true;
  useEffect(() => {
    if (!showReceiptEntry) setReceiptMessageId(null);
  }, [showReceiptEntry]);

  const [runs, setRuns] = useState<RunRecord[]>([]);
  const [liveActivityByRunId, setLiveActivityByRunId] = useState<Record<string, RunLiveActivity>>(
    {},
  );
  const [routines, setRoutines] = useState<RoutineRecord[]>([]);
  const [requests, setRequests] = useState<RequestEntry[]>([]);
  const [capsuleItems, setCapsuleItems] = useState<CapsuleItemRecord[]>([]);
  const [digestItems, setDigestItems] = useState<CapsuleItemRecord[]>([]);
  const [browserSessions, setBrowserSessions] = useState<BrowserSessionRecord[]>([]);
  const [selectedBrowserSessionId, setSelectedBrowserSessionId] = useState<string | null>(null);
  const [browserSiteStates, setBrowserSiteStates] = useState<BrowserSiteStateRecord[]>([]);
  const [browserBridgeStatus, setBrowserBridgeStatus] = useState<BrowserBridgeStatusPayload | null>(
    null,
  );
  const [identityDocs, setIdentityDocs] = useState<IdentityDocRecord[]>([]);
  const [goals, setGoals] = useState<GoalRecord[]>([]);
  const [boards, setBoards] = useState<BoardRecord[]>([]);
  const [libraryItems, setLibraryItems] = useState<LibraryItemRecord[]>([]);
  const [libraryTrash, setLibraryTrash] = useState<TrashListPayload | null>(null);
  const [plugins, setPlugins] = useState<PluginRecord[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerRecord[]>([]);
  const [devices, setDevices] = useState<DeviceRecord[]>([]);
  const [runnerEnabled, setRunnerEnabled] = useState(false);
  const [runnerDevices, setRunnerDevices] = useState<RunnerDeviceRecord[]>([]);
  const [runnerPublicOrigin, setRunnerPublicOrigin] = useState<string | null>(null);
  const [runnerAllowInsecureLoopback, setRunnerAllowInsecureLoopback] = useState(false);
  const [externalProfiles, setExternalProfiles] = useState<RunnerProfileCardRecord[]>([]);
  const [hostAgents, setHostAgents] = useState<DetectedExternalAgentRecord[] | undefined>(
    undefined,
  );
  const [hostAgentsLoading, setHostAgentsLoading] = useState(false);
  const [hostAgentsError, setHostAgentsError] = useState(false);
  const hostAgentsReqSeqRef = useRef(0);
  const [latestRunnerPairing, setLatestRunnerPairing] = useState<RunnerPairingCodePayload | null>(
    null,
  );
  const [localHostRunner, setLocalHostRunner] = useState<
    import('./lib/types.js').LocalHostRunnerStatusRecord | null
  >(null);

  const applyRunnerDevicesPayload = useCallback((payload: RunnerDevicesPayload) => {
    setRunnerEnabled(Boolean(payload.runner_enabled));
    setRunnerDevices(Array.isArray(payload.items) ? [...payload.items] : []);
    setRunnerPublicOrigin(
      typeof payload.public_origin === 'string' && payload.public_origin.trim()
        ? payload.public_origin
        : null,
    );
    setRunnerAllowInsecureLoopback(payload.allow_insecure_loopback === true);
    setLocalHostRunner(payload.local_host ?? null);
    setExternalProfiles(
      Array.isArray(payload.external_profiles) ? [...payload.external_profiles] : [],
    );
  }, []);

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
    setLocalHostRunner(res.status);
    const devicesRes = await ailoraApi.listRunnerDevices().catch(() => null);
    if (devicesRes) applyRunnerDevicesPayload(devicesRes);
  }, [applyRunnerDevicesPayload]);

  const handleDisableLocalHostRunner = useCallback(async () => {
    const res = await ailoraApi.disableLocalHostRunner();
    setLocalHostRunner(res.status);
    const devicesRes = await ailoraApi.listRunnerDevices().catch(() => null);
    if (devicesRes) applyRunnerDevicesPayload(devicesRes);
  }, [applyRunnerDevicesPayload]);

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
    async (agentId: string, mode: import('./lib/types.js').HostAgentLoginMode) => {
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
        readonly mode?: import('./lib/types.js').HostAgentLoginMode | undefined;
        readonly code?: string | undefined;
        readonly callback_url?: string | undefined;
        readonly api_key?: string | undefined;
        readonly env_var?: import('./lib/types.js').HostAgentCredentialEnvVar | undefined;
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
  const [latestInvite, setLatestInvite] = useState<PairingInvitePayload | null>(null);
  const [modelConfig, setModelConfig] = useState<ModelConfigState | null>(null);
  const [modelConfigError, setModelConfigError] = useState<string | null>(null);
  const [vaultCredentials, setVaultCredentials] = useState<VaultCredentialsPayload | null>(null);
  const [approvalPolicy, setApprovalPolicy] = useState<ApprovalPolicyState | null>(null);
  const [authorizations, setAuthorizations] = useState<AutonomyGrantView[]>([]);
  const [usageBreakdown, setUsageBreakdown] = useState<UsageBreakdownPayload | null>(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const [usageRange, setUsageRange] = useState<UsageRange>('30d');
  const [bundledCatalog, setBundledCatalog] = useState<BundledCatalogPayload | null>(null);
  const [personalVault, setPersonalVault] = useState<PersonalVaultPayload | null>(null);
  const [emailAccounts, setEmailAccounts] = useState<EmailAccountPayload | null>(null);
  const [mailboxData, setMailboxData] = useState<MailboxPayload | null>(null);
  const [mailboxLoading, setMailboxLoading] = useState(false);
  const [mailboxError, setMailboxError] = useState(false);
  const mailboxReqSeqRef = useRef(0);
  const hasMailboxDataRef = useRef(false);

  const applyMailboxPayload = useCallback((payload: MailboxPayload) => {
    hasMailboxDataRef.current = true;
    setMailboxData(payload);
    setEmailAccounts({
      vault_unlocked: payload.vault_unlocked,
      ...(payload.public_origin ? { public_origin: payload.public_origin } : {}),
      items: payload.accounts,
    });
  }, []);

  const refreshMailbox = useCallback(async () => {
    const seq = ++mailboxReqSeqRef.current;
    if (isMountedRef.current) {
      setMailboxLoading(true);
      setMailboxError(false);
    }
    try {
      const payload = await ailoraApi.getMailbox({ limit: 40 });
      if (!isMountedRef.current || seq !== mailboxReqSeqRef.current) return;
      applyMailboxPayload(payload);
    } catch {
      if (!isMountedRef.current || seq !== mailboxReqSeqRef.current) return;
      setMailboxError(true);
    } finally {
      if (isMountedRef.current && seq === mailboxReqSeqRef.current) {
        setMailboxLoading(false);
      }
    }
  }, [applyMailboxPayload]);
  const [backupPreview, setBackupPreview] = useState<BackupPreviewPayload | null>(null);

  // Modals & readers
  const [searchOpen, setSearchOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<
    'appearance' | 'models' | 'memory' | 'security' | 'usage' | 'plugins' | 'devices'
  >('appearance');
  const [openDocKey, setOpenDocKey] = useState<IdentityDocRecord['doc_key'] | null>(null);
  const [inspectRunDetail, setInspectRunDetail] = useState<RunDetailPayload | null>(null);
  const [inspectRunLoading, setInspectRunLoading] = useState(false);
  const [inspectRunError, setInspectRunError] = useState<string | null>(null);
  const [inspectRequestDetail, setInspectRequestDetail] = useState<RequestDetailPayload | null>(
    null,
  );
  const [inspectRequestLoading, setInspectRequestLoading] = useState(false);
  const [inspectRoutineDetail, setInspectRoutineDetail] = useState<RoutineDetailPayload | null>(
    null,
  );
  const [inspectRoutineLoading, setInspectRoutineLoading] = useState(false);
  const [inspectRoutineError, setInspectRoutineError] = useState<string | null>(null);
  const [inspectBrowserSession, setInspectBrowserSession] = useState<BrowserSessionRecord | null>(
    null,
  );
  const [browserSessionBusy, setBrowserSessionBusy] = useState(false);
  const [browserSavingLogin, setBrowserSavingLogin] = useState(false);
  const browserBusyCountRef = useRef(0);
  const inspectBrowserSeqRef = useRef(0);
  const beginBrowserBusy = useCallback(() => {
    browserBusyCountRef.current += 1;
    setBrowserSessionBusy(true);
  }, []);
  const endBrowserBusy = useCallback(() => {
    browserBusyCountRef.current = Math.max(0, browserBusyCountRef.current - 1);
    setBrowserSessionBusy(browserBusyCountRef.current > 0);
  }, []);

  // Composer island isolation (ADR-0094) & transient notices
  const [composerListening, setComposerListening] = useState(false);
  const [activeSends, setActiveSends] = useState(0);
  const [transientNote, setTransientNote] = useState<string | null>(null);
  const [transientAction, setTransientAction] = useState<{
    readonly label: string;
    readonly onAction: () => void;
  } | null>(null);
  const [wsStatus, setWsStatus] = useState<WsConnectionStatus>('disconnected');
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine !== false : true,
  );
  const [wsDegraded, setWsDegraded] = useState(false);
  const [pendingBudgetResumeInstruction, setPendingBudgetResumeInstruction] = useState<
    string | undefined
  >(undefined);

  const composerIslandRef = useRef<ComposerHandle | null>(null);
  const composerDraftRef = useRef<ComposerDraft>(EMPTY_COMPOSER_DRAFT);
  const pendingComposerOpsRef = useRef<Array<(handle: ComposerHandle) => void>>([]);
  const turnErrorByThreadRef = useRef(turnErrorByThread);
  turnErrorByThreadRef.current = turnErrorByThread;
  const wsMuxRef = useRef<AiloraWsMultiplexer | null>(null);
  const wsHasConnectedRef = useRef(false);
  const workspaceContainerRef = useRef<HTMLDivElement | null>(null);
  const noteTimerRef = useRef<number | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const refreshTimersRef = useRef<Map<string, number>>(new Map());
  const inspectRunIdRef = useRef<string | null>(null);
  const inspectRequestIdRef = useRef<string | null>(null);
  const inspectRoutineIdRef = useRef<string | null>(null);
  const inspectRoutineRunIdsRef = useRef<ReadonlySet<string>>(new Set());
  const inspectRunSeqRef = useRef(0);
  const inspectRequestSeqRef = useRef(0);
  const inspectRoutineSeqRef = useRef(0);
  const runsRef = useRef<readonly RunRecord[]>(runs);
  const inspectRunDetailRef = useRef<RunDetailPayload | null>(inspectRunDetail);
  const activeThreadIdRef = useRef(activeThreadId);
  const activeSendsRef = useRef(activeSends);
  const activeSendMutationsByThreadRef = useRef<Map<string, Set<string>>>(new Map());
  const messagesFetchSeqRef = useRef(0);
  const replayedMirrorIdsRef = useRef<Set<string>>(new Set());
  const sinceSeqRef = useRef(0);
  const outboxRef = useRef<WebOutboxService | null>(null);
  if (!outboxRef.current) {
    outboxRef.current = new WebOutboxService();
  }

  useEffect(() => {
    activeThreadIdRef.current = activeThreadId;
    setThreadAlertsById((prev) => {
      if (!(activeThreadId in prev)) return prev;
      const next = { ...prev };
      delete next[activeThreadId];
      return next;
    });
  }, [activeThreadId]);

  useEffect(() => {
    activeSendsRef.current = activeSends;
  }, [activeSends]);

  useEffect(() => {
    runsRef.current = runs;
  }, [runs]);

  useEffect(() => {
    inspectRunDetailRef.current = inspectRunDetail;
  }, [inspectRunDetail]);

  useEffect(() => {
    inspectRoutineRunIdsRef.current = new Set(inspectRoutineDetail?.history.map((h) => h.id) ?? []);
  }, [inspectRoutineDetail]);

  const clearTransientNote = useCallback(() => {
    if (noteTimerRef.current !== null) {
      window.clearTimeout(noteTimerRef.current);
      noteTimerRef.current = null;
    }
    setTransientNote(null);
    setTransientAction(null);
  }, []);

  const showTransientNote = useCallback(
    (
      text: string,
      action?: { readonly label: string; readonly onAction: () => void } | undefined,
    ) => {
      setTransientNote(text);
      setTransientAction(action ?? null);
      if (noteTimerRef.current !== null) {
        window.clearTimeout(noteTimerRef.current);
      }
      noteTimerRef.current = window.setTimeout(
        () => {
          setTransientNote(null);
          setTransientAction(null);
          noteTimerRef.current = null;
        },
        action ? 5200 : 2800,
      );
    },
    [],
  );

  const handleDismissAttention = useCallback(async () => {
    const previous = progress;
    setProgress('idle');
    try {
      const result = await ailoraApi.dismissProgressAttention();
      setProgress(result.progress?.state ?? 'idle');
    } catch (err) {
      setProgress(previous);
      showTransientNote(formatLocalizedError(err, locale));
    }
  }, [locale, progress, showTransientNote]);

  const capsuleItemsRef = useRef(capsuleItems);
  capsuleItemsRef.current = capsuleItems;
  const digestItemsRef = useRef(digestItems);
  digestItemsRef.current = digestItems;
  const inFlightDismissCountRef = useRef<Map<string, number>>(new Map());
  const confirmedDismissedIdsRef = useRef<Set<string>>(new Set());

  const retainInFlightDismiss = useCallback((ids: readonly string[]) => {
    const map = inFlightDismissCountRef.current;
    for (const id of ids) {
      map.set(id, (map.get(id) ?? 0) + 1);
    }
  }, []);

  const releaseInFlightDismiss = useCallback((ids: readonly string[]) => {
    const map = inFlightDismissCountRef.current;
    for (const id of ids) {
      const next = (map.get(id) ?? 1) - 1;
      if (next <= 0) map.delete(id);
      else map.set(id, next);
    }
  }, []);

  const restoreRemovedReminders = useCallback(
    (curr: CapsuleItemRecord[], removed: readonly CapsuleItemRecord[]): CapsuleItemRecord[] => {
      if (removed.length === 0) return curr;
      const existingIds = new Set(curr.map((entry) => entry.id));
      const missing = removed.filter((entry) => !existingIds.has(entry.id));
      return missing.length > 0 ? [...missing, ...curr] : curr;
    },
    [],
  );

  const handleDismissReminder = useCallback(
    async (item: CapsuleItemRecord) => {
      const matches = (candidate: CapsuleItemRecord) => reminderIdentityMatches(candidate, item);
      const removedCapsule = capsuleItemsRef.current.filter(matches);
      const removedDigest = digestItemsRef.current.filter(matches);
      const trackedIds = [
        ...new Set([...removedCapsule, ...removedDigest].map((entry) => entry.id)),
      ];
      retainInFlightDismiss(trackedIds);
      setCapsuleItems((curr) => curr.filter((candidate) => !matches(candidate)));
      setDigestItems((curr) => curr.filter((candidate) => !matches(candidate)));
      try {
        const result = await ailoraApi.dismissAttention({ id: item.id });
        releaseInFlightDismiss(trackedIds);
        for (const id of result.dismissed_ids) {
          confirmedDismissedIdsRef.current.add(id);
        }
        const confirmedIds = new Set(confirmedDismissedIdsRef.current);
        const activeIds = inFlightDismissCountRef.current;
        const unconfirmedCapsule = removedCapsule.filter(
          (entry) => !confirmedIds.has(entry.id) && !activeIds.has(entry.id),
        );
        const unconfirmedDigest = removedDigest.filter(
          (entry) => !confirmedIds.has(entry.id) && !activeIds.has(entry.id),
        );
        // Functional state update: prune server-confirmed ids and restore any item the server
        // protected (not in confirmed dismissed_ids) without overwriting concurrent dismissals.
        setCapsuleItems((curr) =>
          restoreRemovedReminders(
            curr.filter((candidate) => !confirmedIds.has(candidate.id)),
            unconfirmedCapsule,
          ),
        );
        setDigestItems((curr) =>
          restoreRemovedReminders(
            curr.filter((candidate) => !confirmedIds.has(candidate.id)),
            unconfirmedDigest,
          ),
        );
        if (activeIds.size === 0) {
          confirmedDismissedIdsRef.current.clear();
        }
      } catch (err) {
        releaseInFlightDismiss(trackedIds);
        const confirmedIds = new Set(confirmedDismissedIdsRef.current);
        const activeIds = inFlightDismissCountRef.current;
        setCapsuleItems((curr) =>
          restoreRemovedReminders(
            curr.filter((candidate) => !confirmedIds.has(candidate.id)),
            removedCapsule.filter(
              (entry) => !confirmedIds.has(entry.id) && !activeIds.has(entry.id),
            ),
          ),
        );
        setDigestItems((curr) =>
          restoreRemovedReminders(
            curr.filter((candidate) => !confirmedIds.has(candidate.id)),
            removedDigest.filter(
              (entry) => !confirmedIds.has(entry.id) && !activeIds.has(entry.id),
            ),
          ),
        );
        if (activeIds.size === 0) {
          confirmedDismissedIdsRef.current.clear();
        }
        showTransientNote(formatLocalizedError(err, locale));
      }
    },
    [
      locale,
      releaseInFlightDismiss,
      restoreRemovedReminders,
      retainInFlightDismiss,
      showTransientNote,
    ],
  );

  const handleDismissAllReminders = useCallback(async () => {
    const removedCapsule = capsuleItemsRef.current;
    const removedDigest = digestItemsRef.current;
    const trackedIds = [...new Set([...removedCapsule, ...removedDigest].map((entry) => entry.id))];
    retainInFlightDismiss(trackedIds);
    setCapsuleItems([]);
    setDigestItems([]);
    try {
      const result = await ailoraApi.dismissAttention({ all: true });
      releaseInFlightDismiss(trackedIds);
      for (const id of result.dismissed_ids) {
        confirmedDismissedIdsRef.current.add(id);
      }
      const confirmedIds = new Set(confirmedDismissedIdsRef.current);
      const activeIds = inFlightDismissCountRef.current;
      const unconfirmedCapsule = removedCapsule.filter(
        (entry) => !confirmedIds.has(entry.id) && !activeIds.has(entry.id),
      );
      const unconfirmedDigest = removedDigest.filter(
        (entry) => !confirmedIds.has(entry.id) && !activeIds.has(entry.id),
      );
      setCapsuleItems((curr) =>
        restoreRemovedReminders(
          curr.filter((candidate) => !confirmedIds.has(candidate.id)),
          unconfirmedCapsule,
        ),
      );
      setDigestItems((curr) =>
        restoreRemovedReminders(
          curr.filter((candidate) => !confirmedIds.has(candidate.id)),
          unconfirmedDigest,
        ),
      );
      if (activeIds.size === 0) {
        confirmedDismissedIdsRef.current.clear();
      }
    } catch (err) {
      releaseInFlightDismiss(trackedIds);
      const confirmedIds = new Set(confirmedDismissedIdsRef.current);
      const activeIds = inFlightDismissCountRef.current;
      setCapsuleItems((curr) =>
        restoreRemovedReminders(
          curr.filter((candidate) => !confirmedIds.has(candidate.id)),
          removedCapsule.filter((entry) => !confirmedIds.has(entry.id) && !activeIds.has(entry.id)),
        ),
      );
      setDigestItems((curr) =>
        restoreRemovedReminders(
          curr.filter((candidate) => !confirmedIds.has(candidate.id)),
          removedDigest.filter((entry) => !confirmedIds.has(entry.id) && !activeIds.has(entry.id)),
        ),
      );
      if (activeIds.size === 0) {
        confirmedDismissedIdsRef.current.clear();
      }
      showTransientNote(formatLocalizedError(err, locale));
    }
  }, [
    locale,
    releaseInFlightDismiss,
    restoreRemovedReminders,
    retainInFlightDismiss,
    showTransientNote,
  ]);

  const openLibrarySeqRef = useRef(0);
  const workspaceViewRef = useRef(workspaceView);
  workspaceViewRef.current = workspaceView;
  const showDialoguePaneRef = useRef(true);
  const selectedLibraryItemIdRef = useRef(selectedLibraryItemId);
  selectedLibraryItemIdRef.current = selectedLibraryItemId;

  const openLibraryItemOrBoard = useCallback(
    (libraryItemId: string) => {
      const seq = ++openLibrarySeqRef.current;
      const matchedBoard = boards.find((b) => b.entry_library_item_id === libraryItemId);
      if (matchedBoard) {
        setSelectedLibraryItemId(null);
        setActiveBoardId(matchedBoard.id);
        runCalmViewTransition(() => setWorkspaceView('collection'));
        return;
      }
      setActiveBoardId(null);
      setSelectedLibraryItemId(libraryItemId);
      runCalmViewTransition(() => setWorkspaceView('collection'));
      void Promise.all([
        ailoraApi.listBoards().catch(() => null),
        ailoraApi.listLibrary().catch(() => null),
      ]).then(([boardRes, libRes]) => {
        if (seq !== openLibrarySeqRef.current) return;
        if (boardRes) setBoards(boardRes.items);
        if (libRes) setLibraryItems(libRes.items);
        if (
          workspaceViewRef.current !== 'collection' ||
          selectedLibraryItemIdRef.current !== libraryItemId
        ) {
          return;
        }
        const freshBoard = boardRes?.items.find((b) => b.entry_library_item_id === libraryItemId);
        if (freshBoard) {
          setSelectedLibraryItemId(null);
          setActiveBoardId(freshBoard.id);
        }
      });
    },
    [boards],
  );

  const scheduleCoalescedRefresh = useCallback((key: string, fn: () => void, delayMs = 80) => {
    const existing = refreshTimersRef.current.get(key);
    if (existing !== undefined) {
      window.clearTimeout(existing);
    }
    const timer = window.setTimeout(() => {
      refreshTimersRef.current.delete(key);
      fn();
    }, delayMs);
    refreshTimersRef.current.set(key, timer);
  }, []);

  const cancelCoalescedRefresh = useCallback((key: string) => {
    const existing = refreshTimersRef.current.get(key);
    if (existing !== undefined) {
      window.clearTimeout(existing);
      refreshTimersRef.current.delete(key);
    }
  }, []);

  useEffect(() => {
    const timers = refreshTimersRef.current;
    return () => {
      for (const timer of timers.values()) {
        window.clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const handleInspectRun = useCallback(
    (runId: string) => {
      const prevId = inspectRunIdRef.current;
      if (prevId) {
        cancelCoalescedRefresh(`runDetail:${prevId}`);
      }
      const seq = ++inspectRunSeqRef.current;
      inspectRunIdRef.current = runId;
      setInspectRunDetail(null);
      setInspectRunError(null);
      setInspectRunLoading(true);
      void ailoraApi
        .getRunDetails(runId)
        .then((detail) => {
          if (inspectRunIdRef.current === runId && inspectRunSeqRef.current === seq) {
            setInspectRunDetail(detail);
          }
        })
        .catch(() => {
          if (inspectRunIdRef.current === runId && inspectRunSeqRef.current === seq) {
            setInspectRunError(copy.detailLoadError);
          }
        })
        .finally(() => {
          if (inspectRunIdRef.current === runId && inspectRunSeqRef.current === seq) {
            setInspectRunLoading(false);
          }
        });
    },
    [cancelCoalescedRefresh, copy.detailLoadError],
  );

  const closeInspectRun = useCallback(() => {
    const prevId = inspectRunIdRef.current;
    if (prevId) {
      cancelCoalescedRefresh(`runDetail:${prevId}`);
    }
    inspectRunSeqRef.current += 1;
    inspectRunIdRef.current = null;
    setInspectRunDetail(null);
    setInspectRunError(null);
    setInspectRunLoading(false);
    setPendingBudgetResumeInstruction(undefined);
  }, [cancelCoalescedRefresh]);

  const retryInspectRun = useCallback(() => {
    const runId = inspectRunIdRef.current;
    if (runId) handleInspectRun(runId);
  }, [handleInspectRun]);

  const handleInspectRoutine = useCallback(
    (routineId: string) => {
      const prevId = inspectRoutineIdRef.current;
      if (prevId) {
        cancelCoalescedRefresh(`routineDetail:${prevId}`);
      }
      const seq = ++inspectRoutineSeqRef.current;
      inspectRoutineIdRef.current = routineId;
      inspectRoutineRunIdsRef.current = new Set();
      setInspectRoutineDetail(null);
      setInspectRoutineError(null);
      setInspectRoutineLoading(true);
      void ailoraApi
        .listRunnerDevices()
        .then((r) => applyRunnerDevicesPayload(r))
        .catch(() => undefined);
      void ailoraApi
        .getRoutineDetail(routineId)
        .then((detail) => {
          if (inspectRoutineIdRef.current === routineId && inspectRoutineSeqRef.current === seq) {
            setInspectRoutineDetail(detail);
          }
        })
        .catch(() => {
          if (inspectRoutineIdRef.current === routineId && inspectRoutineSeqRef.current === seq) {
            setInspectRoutineError(copy.detailLoadError);
          }
        })
        .finally(() => {
          if (inspectRoutineIdRef.current === routineId && inspectRoutineSeqRef.current === seq) {
            setInspectRoutineLoading(false);
          }
        });
    },
    [applyRunnerDevicesPayload, cancelCoalescedRefresh, copy.detailLoadError],
  );

  const closeInspectRoutine = useCallback(() => {
    const prevId = inspectRoutineIdRef.current;
    if (prevId) {
      cancelCoalescedRefresh(`routineDetail:${prevId}`);
    }
    inspectRoutineSeqRef.current += 1;
    inspectRoutineIdRef.current = null;
    inspectRoutineRunIdsRef.current = new Set();
    setInspectRoutineDetail(null);
    setInspectRoutineError(null);
    setInspectRoutineLoading(false);
  }, [cancelCoalescedRefresh]);

  const retryInspectRoutine = useCallback(() => {
    const routineId = inspectRoutineIdRef.current;
    if (routineId) handleInspectRoutine(routineId);
  }, [handleInspectRoutine]);

  const openCollectionFile = useCallback((path?: string) => {
    setActiveBoardId(null);
    setSelectedLibraryItemId(null);
    setFilesTreeRequest((prev) => {
      const nonce = (prev?.nonce ?? 0) + 1;
      return path ? { path, nonce } : { nonce };
    });
    runCalmViewTransition(() => setWorkspaceView('collection'));
  }, []);

  const handleStopActiveStream = useCallback(() => {
    const threadId = activeThreadIdRef.current;
    void ailoraApi
      .stopThread(threadId)
      .then((res) => {
        if (!res.stopped) return;
        useStreamStore.getState().clearThreadStream(threadId);
        showTransientNote(copy.common.stoppedReply);
      })
      .catch(() => undefined);
  }, [copy, showTransientNote]);

  const handleOpenSettingsTab = useCallback(
    (
      tab:
        | 'appearance'
        | 'models'
        | 'memory'
        | 'security'
        | 'usage'
        | 'plugins'
        | 'devices' = 'appearance',
    ) => {
      setSettingsInitialTab(tab);
      setSettingsOpen(true);
      void ailoraApi
        .listDevices()
        .then((r) => setDevices(r.items))
        .catch(() => undefined);
      void ailoraApi
        .listRunnerDevices()
        .then((r) => applyRunnerDevicesPayload(r))
        .catch(() => undefined);
      void ailoraApi
        .getVaultCredentials()
        .then((v) => setVaultCredentials(v))
        .catch(() => undefined);
      void ailoraApi
        .getApprovalPolicy()
        .then((p) => setApprovalPolicy(p))
        .catch(() => undefined);
      void ailoraApi
        .listAuthorizations()
        .then((a) => {
          setAuthorizations(Array.isArray(a?.items) ? a.items : []);
        })
        .catch(() => undefined);
      void ailoraApi
        .listBrowserSiteStates()
        .then((res) => setBrowserSiteStates(Array.isArray(res?.items) ? res.items : []))
        .catch(() => undefined);
      setUsageLoading(true);
      void ailoraApi
        .getUsageBreakdown(usageRange)
        .then((u) => setUsageBreakdown(u))
        .catch(() => undefined)
        .finally(() => setUsageLoading(false));
      void ailoraApi
        .getSettingsCatalog()
        .then((c) => setBundledCatalog(c))
        .catch(() => undefined);
      void ailoraApi
        .listPersonalVault()
        .then((pv) => setPersonalVault(pv))
        .catch(() => undefined);
      void ailoraApi
        .listEmailAccounts()
        .then((ea) => setEmailAccounts(ea))
        .catch(() => undefined);
      void ailoraApi
        .listPlugins()
        .then((pl) => {
          if (Array.isArray(pl?.items)) setPlugins(pl.items);
        })
        .catch(() => undefined);
      void ailoraApi
        .listMcpServers()
        .then((res) => {
          if (Array.isArray(res?.items)) setMcpServers(res.items);
        })
        .catch(() => undefined);
      void ailoraApi
        .previewBackup()
        .then((bp) => setBackupPreview(bp))
        .catch(() => undefined);
    },
    [usageRange],
  );

  const handleOpenSettings = useCallback(() => {
    handleOpenSettingsTab('appearance');
  }, [handleOpenSettingsTab]);

  const handleOpenVoiceSettings = useCallback(() => {
    clearTransientNote();
    handleOpenSettingsTab('models');
  }, [clearTransientNote, handleOpenSettingsTab]);

  // Track desktop viewport width cleanly so narrow/portrait devices NEVER split vertically
  useEffect(() => {
    const updateViewport = () => {
      const desktop = window.innerWidth >= 1024;
      setIsDesktopViewport(desktop);
      if (!desktop) {
        setSplitDocked(false);
      }
    };
    window.addEventListener('resize', updateViewport);
    return () => window.removeEventListener('resize', updateViewport);
  }, []);

  // Theme & font scale application & system color-scheme tracking
  useEffect(() => {
    uiPrefsRef.current = uiPrefs;
  }, [uiPrefs]);

  useEffect(() => {
    applyFontScale(uiPrefs.font_scale);
  }, [uiPrefs.font_scale]);

  useEffect(() => {
    applyMotionIntensity(uiPrefs.motion_intensity);
  }, [uiPrefs.motion_intensity]);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  useEffect(() => {
    const resolved = applyClientTheme(themePref);
    setResolvedTheme(resolved);
    if (themePref !== 'system' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => {
      setResolvedTheme(applyClientTheme('system'));
    };
    mq.addEventListener('change', onChange);
    return () => {
      mq.removeEventListener('change', onChange);
    };
  }, [themePref]);

  useEffect(() => {
    if (workspaceView !== 'collection') {
      setImmersiveAppStage(false);
    }
  }, [workspaceView]);

  const isUnSplitImmersiveApp =
    workspaceView === 'collection' && immersiveAppStage && (!splitDocked || !isDesktopViewport);
  const immersiveChromeHidden = isUnSplitImmersiveApp;

  useEffect(() => {
    if (!isUnSplitImmersiveApp) return;
    setCompanionPanelOpen(false);
    setMobileBranchSheetOpen(false);
  }, [isUnSplitImmersiveApp]);

  // Global Escape key: dismiss hover tooltips cleanly (WCAG 1.4.13), close non-modal
  // companion drawer, or stop the active assistant stream when no dialog is open.
  useEffect(() => {
    const onKeyDown = (evt: KeyboardEvent) => {
      if (evt.key !== 'Escape') return;
      if (evt.isComposing || evt.defaultPrevented) return;
      document.documentElement.dataset.dismissTips = 'true';
      const clearDismiss = () => {
        delete document.documentElement.dataset.dismissTips;
      };
      window.addEventListener('pointermove', clearDismiss, { once: true });
      const anyModalOpen =
        mobileBranchSheetOpen ||
        searchOpen ||
        settingsOpen ||
        openDocKey !== null ||
        inspectRunDetail !== null ||
        inspectRoutineDetail !== null ||
        inspectRequestDetail !== null ||
        inspectBrowserSession !== null;
      if (anyModalOpen) return;
      if (useStreamStore.getState().byThread[activeThreadIdRef.current] !== undefined) {
        evt.preventDefault();
        handleStopActiveStream();
        return;
      }
      if (companionPanelOpen) {
        runCalmViewTransition(() => setCompanionPanelOpen(false));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [
    companionPanelOpen,
    handleStopActiveStream,
    inspectBrowserSession,
    inspectRequestDetail,
    inspectRoutineDetail,
    inspectRunDetail,
    mobileBranchSheetOpen,
    openDocKey,
    searchOpen,
    settingsOpen,
  ]);

  // Desktop keyboard shortcuts: Cmd/Ctrl+K search (allowed even while focused in the main
  // composer, ADR-0114), Cmd/Ctrl+, settings, Cmd/Ctrl+Shift+P quick files.
  useEffect(() => {
    const onKeyDown = (evt: KeyboardEvent) => {
      if (evt.isComposing || evt.defaultPrevented) return;
      if (!(evt.metaKey || evt.ctrlKey) || evt.altKey) return;
      if (mobileBranchSheetOpen || document.querySelector('dialog[open]')) return;
      const key = evt.key.toLowerCase();
      const target = evt.target as HTMLElement | null;
      const isMainComposer = target?.id === 'ailoraComposer';
      if (key === 'k' && !evt.shiftKey) {
        if (
          target &&
          !isMainComposer &&
          (target.isContentEditable ||
            target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT')
        ) {
          return;
        }
        evt.preventDefault();
        setSearchOpen(true);
        return;
      }
      if (
        target &&
        (target.isContentEditable ||
          target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT')
      ) {
        return;
      }
      if (key === ',' && !evt.shiftKey) {
        evt.preventDefault();
        handleOpenSettings();
        return;
      }
      if (key === 'p' && evt.shiftKey) {
        evt.preventDefault();
        openCollectionFile();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [handleOpenSettings, mobileBranchSheetOpen, openCollectionFile]);

  // Clear transient hot streams whenever auth leaves the paired state (MINOR-13).
  useEffect(() => {
    if (authStatus !== 'paired') {
      useStreamStore.getState().resetAllStreams();
    }
  }, [authStatus]);

  const loadMessagesForThread = useCallback(
    async (
      threadId: string,
      options?: {
        readonly clearStreamOnSettled?: boolean | undefined;
        readonly prefetched?:
          | {
              readonly items: MessageRecord[];
              readonly next_cursor: string | null;
              readonly active_stream?: ActiveStreamSnapshot | null | undefined;
            }
          | undefined;
      },
    ) => {
      const fetchSeq = ++messagesFetchSeqRef.current;
      try {
        const [res, queuedOutbox] = await Promise.all([
          options?.prefetched
            ? Promise.resolve(options.prefetched)
            : ailoraApi.listMessages(threadId),
          outboxRef.current?.list().catch(() => []) ?? Promise.resolve([]),
        ]);
        if (fetchSeq !== messagesFetchSeqRef.current || activeThreadIdRef.current !== threadId) {
          if (
            options?.clearStreamOnSettled &&
            activeThreadIdRef.current !== threadId &&
            !res.active_stream
          ) {
            useStreamStore.getState().clearThreadStream(threadId);
          }
          return;
        }

        const confirmedMuts = new Set<string>();
        for (const m of res.items) {
          if (m.client_mutation_id) confirmedMuts.add(m.client_mutation_id);
        }

        // Clean confirmed items from sessionStorage recovery mirror
        const mirrors = readPendingSends();
        const unconfirmedMirrors = mirrors.filter((m) => !confirmedMuts.has(m.client_mutation_id));
        if (unconfirmedMirrors.length !== mirrors.length) {
          writePendingSends(unconfirmedMirrors);
        }

        const isOfflineNow = typeof navigator !== 'undefined' && navigator.onLine === false;
        const queuedMuts = new Set(queuedOutbox.map((q) => q.mutation.client_mutation_id));
        const extras: MessageRecord[] = [];
        for (const q of queuedOutbox) {
          if (
            q.mutation.entity_type === 'message' &&
            q.mutation.op === 'create' &&
            String(q.mutation.payload.thread_id ?? 'thread_main') === threadId &&
            !confirmedMuts.has(q.mutation.client_mutation_id)
          ) {
            const hydratedContentJson =
              typeof q.mutation.payload.content_json === 'string' &&
              q.mutation.payload.content_json.trim()
                ? q.mutation.payload.content_json
                : JSON.stringify({
                    text: String(q.mutation.payload.text ?? ''),
                    ...(q.mutation.payload.quote && typeof q.mutation.payload.quote === 'object'
                      ? { quote: q.mutation.payload.quote }
                      : {}),
                    ...(Array.isArray(q.mutation.payload.attachment_meta) &&
                    q.mutation.payload.attachment_meta.length > 0
                      ? { attachments: q.mutation.payload.attachment_meta }
                      : {}),
                    ...(Array.isArray(q.mutation.payload.refs) && q.mutation.payload.refs.length > 0
                      ? { refs: q.mutation.payload.refs }
                      : {}),
                  });
            extras.push({
              id: `local_${q.mutation.client_mutation_id}`,
              thread_id: threadId,
              role: 'user',
              content_json: hydratedContentJson,
              client_mutation_id: q.mutation.client_mutation_id,
              run_id: null,
              unread: 0,
              created_at: q.mutation.created_at,
              pending_sync: q.status === 'pending',
              sync_status: q.status,
              ...(q.lastErrorCode ? { sync_error: q.lastErrorCode } : {}),
            });
          }
        }

        for (const mir of unconfirmedMirrors) {
          if (
            mir.thread_id === threadId &&
            !confirmedMuts.has(mir.client_mutation_id) &&
            !queuedMuts.has(mir.client_mutation_id)
          ) {
            const isActiveSend = Boolean(
              activeSendMutationsByThreadRef.current.get(threadId)?.has(mir.client_mutation_id),
            );
            extras.push({
              id: `local_${mir.client_mutation_id}`,
              thread_id: threadId,
              role: 'user',
              content_json: mir.content_json,
              client_mutation_id: mir.client_mutation_id,
              run_id: null,
              unread: 0,
              created_at: mir.created_at,
              pending_sync: isOfflineNow && !isActiveSend,
            });
            if (
              activeSendsRef.current === 0 &&
              !isOfflineNow &&
              !replayedMirrorIdsRef.current.has(mir.client_mutation_id)
            ) {
              replayedMirrorIdsRef.current.add(mir.client_mutation_id);
              void ailoraApi
                .postMessage(mir.thread_id, {
                  text: mir.text,
                  ...(mir.attachments && mir.attachments.length > 0
                    ? { attachments: mir.attachments }
                    : {}),
                  ...(mir.refs && mir.refs.length > 0 ? { refs: mir.refs } : {}),
                  ...(mir.quote ? { quote: mir.quote } : {}),
                  client_mutation_id: mir.client_mutation_id,
                })
                .then(() => {
                  removePendingSendMirror(mir.client_mutation_id);
                  void loadMessagesForThread(mir.thread_id);
                })
                .catch(() => {
                  replayedMirrorIdsRef.current.delete(mir.client_mutation_id);
                });
            }
          }
        }

        setMessages((prev) => {
          const seenMuts = new Set(confirmedMuts);
          for (const e of extras) {
            if (e.client_mutation_id) seenMuts.add(e.client_mutation_id);
          }
          const survivingLocals = prev.filter(
            (m) =>
              m.id.startsWith('local_') &&
              m.thread_id === threadId &&
              (!m.client_mutation_id || !seenMuts.has(m.client_mutation_id)),
          );
          return [...res.items, ...extras, ...survivingLocals];
        });

        const hasInFlightSend =
          (activeSendMutationsByThreadRef.current.get(threadId)?.size ?? 0) > 0;
        if (res.active_stream) {
          const snap = res.active_stream;
          const cur = useStreamStore.getState().byThread[threadId] ?? '';
          useStreamStore
            .getState()
            .setThreadStream(threadId, cur.length > snap.text.length ? cur : snap.text);
          setPresence((prev) => (prev === 'idle' ? (snap.text ? 'working' : 'thinking') : prev));
        } else if (
          res.active_stream === null &&
          (options?.clearStreamOnSettled || !hasInFlightSend)
        ) {
          useStreamStore.getState().clearThreadStream(threadId);
        }
      } catch {
        // Handled silently; sync loop retries if online
      }
    },
    [],
  );

  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const hydrateSecondaryDeskData = useCallback(async () => {
    const mailboxSeq = ++mailboxReqSeqRef.current;
    try {
      const [
        routinesRes,
        goalsRes,
        boardsRes,
        libraryRes,
        trashRes,
        docsRes,
        devicesRes,
        runnerDevicesRes,
        mailboxRes,
      ] = await Promise.allSettled([
        ailoraApi.listRoutines(),
        ailoraApi.listGoals(),
        ailoraApi.listBoards(),
        ailoraApi.listLibrary(),
        ailoraApi.listLibraryTrash(),
        ailoraApi.listIdentityDocs(),
        ailoraApi.listDevices(),
        ailoraApi.listRunnerDevices(),
        ailoraApi.getMailbox({ limit: 40 }),
      ]);

      if (!isMountedRef.current) return;
      if (routinesRes.status === 'fulfilled') setRoutines(routinesRes.value.routines);
      if (goalsRes.status === 'fulfilled') setGoals(goalsRes.value.items);
      if (boardsRes.status === 'fulfilled') setBoards(boardsRes.value.items);
      if (libraryRes.status === 'fulfilled') setLibraryItems(libraryRes.value.items);
      if (trashRes.status === 'fulfilled' && Array.isArray(trashRes.value?.boards)) {
        setLibraryTrash(trashRes.value);
      }
      if (docsRes.status === 'fulfilled') setIdentityDocs(docsRes.value.items);
      if (devicesRes.status === 'fulfilled') setDevices(devicesRes.value.items);
      if (runnerDevicesRes.status === 'fulfilled') {
        applyRunnerDevicesPayload(runnerDevicesRes.value);
      }
      if (mailboxSeq === mailboxReqSeqRef.current) {
        if (mailboxRes.status === 'fulfilled' && mailboxRes.value?.summary) {
          applyMailboxPayload(mailboxRes.value);
          setMailboxError(false);
        } else if (mailboxRes.status === 'rejected' && !hasMailboxDataRef.current) {
          setMailboxError(true);
        }
        setMailboxLoading(false);
      }
    } catch {
      if (isMountedRef.current && mailboxSeq === mailboxReqSeqRef.current) {
        if (!hasMailboxDataRef.current) {
          setMailboxError(true);
        }
        setMailboxLoading(false);
      }
      // Non-blocking background hydration; individual panels refresh on open.
    }
  }, [applyMailboxPayload, applyRunnerDevicesPayload]);

  const applyCriticalDeskSnapshot = useCallback(
    async (
      snapshot: Extract<import('./lib/api.js').DeskBootstrapPayload, { paired: true }>,
      explicitThreadId?: string,
    ) => {
      if (snapshot.settings?.user_state) {
        let nextUserState = snapshot.settings.user_state;
        try {
          const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
          if (nextUserState.timezone === 'UTC' && browserTz && browserTz !== 'UTC') {
            nextUserState = { ...nextUserState, timezone: browserTz };
            void ailoraApi.patchSettings({ timezone: browserTz }).catch(() => undefined);
          }
        } catch {
          // ignore
        }
        setUserState(nextUserState);
        if (snapshot.settings.ui_prefs) {
          setUiPrefs((prev) => ({ ...prev, ...snapshot.settings.ui_prefs }));
        }
        try {
          if (!window.localStorage.getItem(THEME_PREF_STORAGE_KEY) && snapshot.settings.theme_id) {
            setThemePref(snapshot.settings.theme_id as ThemePreference);
          }
        } catch {
          // Storage blocked
        }
      }

      if (snapshot.character?.character) {
        setDisplayName(snapshot.character.character.display_name || 'Ailora');
        setAvatarConfig(snapshot.character.character.avatar);
        setLiveVideoEnabled(Boolean(snapshot.character.character.avatar?.video_companion_enabled));
        if (snapshot.character.character.avatar?.preset_id) {
          setPresetId(snapshot.character.character.avatar.preset_id);
        }
      }

      const list = snapshot.threads?.items ?? [];
      setThreads(list);
      let resolvedThreadId = explicitThreadId ?? activeThreadIdRef.current;
      const exists = list.some((t) => t.id === resolvedThreadId);
      if (!exists) {
        resolvedThreadId =
          (snapshot.active_thread_id && list.some((t) => t.id === snapshot.active_thread_id)
            ? snapshot.active_thread_id
            : undefined) ??
          list.find((t) => t.kind === 'main')?.id ??
          list[0]?.id ??
          'thread_main';
      }
      activeThreadIdRef.current = resolvedThreadId;
      setActiveThreadId(resolvedThreadId);

      setRuns(snapshot.runs?.items ?? []);
      setRequests(snapshot.requests?.items ?? []);
      if (snapshot.attention_capsule) {
        const capsule = snapshot.attention_capsule;
        setCapsuleItems(Array.isArray(capsule.capsule_items) ? capsule.capsule_items : []);
        setDigestItems(Array.isArray(capsule.digest_items) ? capsule.digest_items : []);
        if (!snapshot.settings?.user_state && capsule.user_state) {
          setUserState(capsule.user_state);
        }
      }

      if (snapshot.model_config) {
        setModelConfig(snapshot.model_config);
        setModelConfigError(null);
        const configuredHandles = snapshot.model_config.configured_handles ?? [];
        const hasConfiguredModel =
          snapshot.model_config.providers_v2?.providers?.some(
            (provider) =>
              provider.enabled !== false && configuredHandles.includes(provider.credentialHandle),
          ) ?? false;
        if (hasConfiguredModel) {
          if (typeof sessionStorage !== 'undefined') {
            sessionStorage.removeItem('ailora_onboarding_model_pending');
          }
          setAuthStatus((prev) => (prev === 'onboarding_model' ? 'paired' : prev));
        }
      } else if (snapshot.model_config_error === 'ERR_MODEL_CONFIG_CORRUPT') {
        setModelConfig(null);
        setModelConfigError(snapshot.model_config_error);
        if (typeof sessionStorage !== 'undefined') {
          sessionStorage.removeItem('ailora_onboarding_model_pending');
        }
        setAuthStatus((prev) => (prev === 'onboarding_model' ? 'paired' : prev));
      }

      if (typeof snapshot.sync_next_seq === 'number' && Number.isFinite(snapshot.sync_next_seq)) {
        sinceSeqRef.current = snapshot.sync_next_seq;
        wsMuxRef.current?.updateSinceSeq(snapshot.sync_next_seq);
      }
      setBrowserSessions(snapshot.browser_sessions?.items ?? []);

      if (snapshot.active_thread_id === resolvedThreadId && snapshot.messages) {
        await loadMessagesForThread(resolvedThreadId, { prefetched: snapshot.messages });
      } else {
        await loadMessagesForThread(resolvedThreadId);
      }
    },
    [loadMessagesForThread],
  );

  const hydrateDeskDataLegacy = useCallback(
    async (explicitThreadId?: string) => {
      try {
        const initialThreadId = explicitThreadId ?? activeThreadIdRef.current;
        const [
          settingsRes,
          charRes,
          threadsRes,
          runsRes,
          requestsRes,
          attentionRes,
          routinesRes,
          goalsRes,
          boardsRes,
          libraryRes,
          trashRes,
          docsRes,
          devicesRes,
          runnerDevicesRes,
          modelRes,
          eventsRes,
          browserRes,
          initialMessagesRes,
        ] = await Promise.allSettled([
          ailoraApi.getSettings(),
          ailoraApi.getCharacter(),
          ailoraApi.listThreads(true),
          ailoraApi.listRuns(),
          ailoraApi.listRequests(),
          ailoraApi.getAttentionCapsule(),
          ailoraApi.listRoutines(),
          ailoraApi.listGoals(),
          ailoraApi.listBoards(),
          ailoraApi.listLibrary(),
          ailoraApi.listLibraryTrash(),
          ailoraApi.listIdentityDocs(),
          ailoraApi.listDevices(),
          ailoraApi.listRunnerDevices(),
          ailoraApi.getModelConfig(),
          ailoraApi.getSyncEvents(0),
          ailoraApi.listBrowserSessions(),
          ailoraApi.listMessages(initialThreadId),
        ]);

        if (!isMountedRef.current) return;
        const hasSettingsUserState =
          settingsRes.status === 'fulfilled' && Boolean(settingsRes.value.user_state);
        if (settingsRes.status === 'fulfilled' && settingsRes.value.user_state) {
          let nextUserState = settingsRes.value.user_state;
          // Auto-sync browser timezone once if server defaulted to UTC
          try {
            const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
            if (nextUserState.timezone === 'UTC' && browserTz && browserTz !== 'UTC') {
              nextUserState = { ...nextUserState, timezone: browserTz };
              void ailoraApi.patchSettings({ timezone: browserTz }).catch(() => undefined);
            }
          } catch {
            // ignore
          }
          setUserState(nextUserState);
          if (settingsRes.value.ui_prefs) {
            setUiPrefs((prev) => ({ ...prev, ...settingsRes.value.ui_prefs }));
          }
          try {
            if (
              !window.localStorage.getItem(THEME_PREF_STORAGE_KEY) &&
              settingsRes.value.theme_id
            ) {
              setThemePref(settingsRes.value.theme_id as ThemePreference);
            }
          } catch {
            // Storage blocked
          }
        }

        if (charRes.status === 'fulfilled' && charRes.value.character) {
          setDisplayName(charRes.value.character.display_name || 'Ailora');
          setAvatarConfig(charRes.value.character.avatar);
          setLiveVideoEnabled(Boolean(charRes.value.character.avatar?.video_companion_enabled));
          if (charRes.value.character.avatar?.preset_id) {
            setPresetId(charRes.value.character.avatar.preset_id);
          }
        }

        let resolvedThreadId = explicitThreadId ?? activeThreadIdRef.current;
        if (threadsRes.status === 'fulfilled') {
          const list = threadsRes.value.items;
          setThreads(list);
          const exists = list.some((t) => t.id === resolvedThreadId);
          if (!exists) {
            resolvedThreadId =
              list.find((t) => t.kind === 'main')?.id ?? list[0]?.id ?? 'thread_main';
            activeThreadIdRef.current = resolvedThreadId;
            setActiveThreadId(resolvedThreadId);
          }
        }

        if (runsRes.status === 'fulfilled') setRuns(runsRes.value.items);
        if (requestsRes.status === 'fulfilled') setRequests(requestsRes.value.items);
        if (attentionRes.status === 'fulfilled' && attentionRes.value) {
          const capsule = attentionRes.value;
          setCapsuleItems(Array.isArray(capsule.capsule_items) ? capsule.capsule_items : []);
          setDigestItems(Array.isArray(capsule.digest_items) ? capsule.digest_items : []);
          if (!hasSettingsUserState && capsule.user_state) {
            setUserState(capsule.user_state);
          }
        }
        if (routinesRes.status === 'fulfilled') setRoutines(routinesRes.value.routines);
        if (goalsRes.status === 'fulfilled') setGoals(goalsRes.value.items);
        if (boardsRes.status === 'fulfilled') setBoards(boardsRes.value.items);
        if (libraryRes.status === 'fulfilled') setLibraryItems(libraryRes.value.items);
        if (trashRes.status === 'fulfilled' && Array.isArray(trashRes.value?.boards)) {
          setLibraryTrash(trashRes.value);
        }
        if (docsRes.status === 'fulfilled') setIdentityDocs(docsRes.value.items);
        if (devicesRes.status === 'fulfilled') setDevices(devicesRes.value.items);
        if (runnerDevicesRes.status === 'fulfilled') {
          applyRunnerDevicesPayload(runnerDevicesRes.value);
        }
        if (modelRes.status === 'fulfilled') {
          setModelConfig(modelRes.value);
          setModelConfigError(null);
          const configuredHandles = modelRes.value?.configured_handles ?? [];
          const hasConfiguredModel =
            modelRes.value?.providers_v2?.providers?.some(
              (provider) =>
                provider.enabled !== false && configuredHandles.includes(provider.credentialHandle),
            ) ?? false;
          if (hasConfiguredModel) {
            if (typeof sessionStorage !== 'undefined') {
              sessionStorage.removeItem('ailora_onboarding_model_pending');
            }
            setAuthStatus((prev) => (prev === 'onboarding_model' ? 'paired' : prev));
          }
        } else if (
          modelRes.reason instanceof ApiRequestError &&
          modelRes.reason.code === 'ERR_MODEL_CONFIG_CORRUPT'
        ) {
          setModelConfig(null);
          setModelConfigError(modelRes.reason.code);
          if (typeof sessionStorage !== 'undefined') {
            sessionStorage.removeItem('ailora_onboarding_model_pending');
          }
          setAuthStatus((prev) => (prev === 'onboarding_model' ? 'paired' : prev));
        }
        if (eventsRes.status === 'fulfilled') {
          sinceSeqRef.current = eventsRes.value.next_seq;
          wsMuxRef.current?.updateSinceSeq(eventsRes.value.next_seq);
        }
        if (browserRes.status === 'fulfilled') {
          setBrowserSessions(Array.isArray(browserRes.value?.items) ? browserRes.value.items : []);
        }

        if (resolvedThreadId === initialThreadId && initialMessagesRes.status === 'fulfilled') {
          await loadMessagesForThread(resolvedThreadId, { prefetched: initialMessagesRes.value });
        } else {
          await loadMessagesForThread(resolvedThreadId);
        }
      } finally {
        if (isMountedRef.current) setDeskHydrated(true);
      }
    },
    [loadMessagesForThread],
  );

  const isValidDeskBootstrap = useCallback(
    (value: unknown): value is import('./lib/api.js').DeskBootstrapPayload => {
      if (!value || typeof value !== 'object') return false;
      const obj = value as Record<string, unknown>;
      if (typeof obj['paired'] !== 'boolean') return false;
      if (obj['paired'] === false) return typeof obj['can_bootstrap'] === 'boolean';
      return (
        typeof obj['active_thread_id'] === 'string' && typeof obj['sync_next_seq'] === 'number'
      );
    },
    [],
  );

  const hydrateDeskData = useCallback(
    async (explicitThreadId?: string) => {
      try {
        const targetThreadId = explicitThreadId ?? activeThreadIdRef.current;
        const boot = await ailoraApi.getDeskBootstrap(targetThreadId);
        if (!isMountedRef.current) return;
        if (!isValidDeskBootstrap(boot)) {
          await hydrateDeskDataLegacy(explicitThreadId);
          return;
        }
        if (!boot.paired) {
          setCanBootstrap(boot.can_bootstrap);
          setCurrentDeviceId(null);
          setDeskHydrated(false);
          setAuthStatus('unpaired');
          return;
        }
        await applyCriticalDeskSnapshot(boot, explicitThreadId);
        if (!isMountedRef.current) return;
        setDeskHydrated(true);
        void hydrateSecondaryDeskData();
      } catch (err) {
        if (!isMountedRef.current) return;
        if (err instanceof ApiRequestError && (err.status === 404 || err.status === 405)) {
          await hydrateDeskDataLegacy(explicitThreadId);
          return;
        }
        setDeskHydrated(true);
      }
    },
    [
      applyCriticalDeskSnapshot,
      hydrateDeskDataLegacy,
      hydrateSecondaryDeskData,
      isValidDeskBootstrap,
    ],
  );

  // Day-0 session probe + QR URL auto-prefill
  useEffect(() => {
    let active = true;
    const consumePairingFromLocation = () => {
      const params = new URLSearchParams(window.location.search);
      const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
      const pairId =
        params.get('pair') ??
        params.get('pair_id') ??
        hashParams.get('pair') ??
        hashParams.get('pair_id') ??
        '';
      const pairSecret =
        params.get('secret') ??
        params.get('pair_secret') ??
        hashParams.get('secret') ??
        hashParams.get('pair_secret') ??
        '';
      if (!pairId && !pairSecret) return;
      setPairPrefill({ inviteId: pairId, secret: pairSecret });
      // Scrub one-time pairing secret from address bar/history immediately while preserving unrelated query params (ADR-0096).
      try {
        params.delete('pair');
        params.delete('pair_id');
        params.delete('secret');
        params.delete('pair_secret');
        const nextSearch = params.toString();
        const nextUrl = `${window.location.pathname || '/'}${nextSearch ? `?${nextSearch}` : ''}`;
        window.history.replaceState({}, document.title, nextUrl);
      } catch {
        // ignore restricted history environments
      }
    };
    consumePairingFromLocation();
    window.addEventListener('hashchange', consumePairingFromLocation);

    const runLegacySessionBootstrap = async () => {
      try {
        const session = await ailoraApi.getSessionStatus();
        if (!active) return;
        setCanBootstrap(session.can_bootstrap);
        setCurrentDeviceId(session.device_id ?? null);
        if (session.paired) {
          const pendingId =
            typeof sessionStorage !== 'undefined'
              ? sessionStorage.getItem('ailora_onboarding_model_pending')
              : null;
          const pendingOnboardingModel =
            Boolean(pendingId) && (!session.device_id || pendingId === session.device_id);
          setAuthStatus(pendingOnboardingModel ? 'onboarding_model' : 'paired');
          await hydrateDeskDataLegacy();
        } else {
          setDeskHydrated(false);
          setAuthStatus('unpaired');
        }
      } catch {
        if (!active) return;
        setCanBootstrap(true);
        setDeskHydrated(false);
        setAuthStatus('unpaired');
      }
    };

    void ailoraApi
      .getDeskBootstrap()
      .then(async (boot) => {
        if (!active) return;
        if (!isValidDeskBootstrap(boot)) {
          await runLegacySessionBootstrap();
          return;
        }
        setCanBootstrap(boot.can_bootstrap);
        if (boot.paired) {
          setCurrentDeviceId(boot.device_id ?? null);
          const pendingId =
            typeof sessionStorage !== 'undefined'
              ? sessionStorage.getItem('ailora_onboarding_model_pending')
              : null;
          const pendingOnboardingModel =
            Boolean(pendingId) && (!boot.device_id || pendingId === boot.device_id);
          setAuthStatus(pendingOnboardingModel ? 'onboarding_model' : 'paired');
          await applyCriticalDeskSnapshot(boot);
          if (!active) return;
          setDeskHydrated(true);
          void hydrateSecondaryDeskData();
        } else {
          setCurrentDeviceId(null);
          setDeskHydrated(false);
          setAuthStatus('unpaired');
        }
      })
      .catch(async (err) => {
        if (!active) return;
        if (err instanceof ApiRequestError && (err.status === 404 || err.status === 405)) {
          await runLegacySessionBootstrap();
          return;
        }
        setCanBootstrap(true);
        setDeskHydrated(false);
        setAuthStatus('unpaired');
      });

    return () => {
      active = false;
      window.removeEventListener('hashchange', consumePairingFromLocation);
    };
  }, [
    applyCriticalDeskSnapshot,
    hydrateDeskDataLegacy,
    hydrateSecondaryDeskData,
    isValidDeskBootstrap,
  ]);

  // Flush IndexedDB outbox when back online
  const flushOutbox = useCallback(async () => {
    if (!outboxRef.current) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    const summary = await outboxRef.current.flush((mutation) =>
      ailoraApi.dispatchOutboxMutation(mutation),
    );
    if (summary.sentCount > 0 || summary.failedPermanentCount > 0) {
      await loadMessagesForThread(activeThreadIdRef.current);
      if (summary.sentCount > 0) {
        const reqRes = await ailoraApi.listRequests().catch(() => null);
        if (reqRes) setRequests(reqRes.items);
      }
    }
  }, [loadMessagesForThread]);

  useEffect(() => {
    const onOnline = () => {
      setIsOnline(true);
      void flushOutbox();
    };
    const onOffline = () => {
      setIsOnline(false);
    };
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [flushOutbox]);

  useEffect(() => {
    if (wsStatus === 'connected') {
      wsHasConnectedRef.current = true;
      setWsDegraded(false);
      return;
    }
    if (!deskHydrated || authStatus !== 'paired') {
      setWsDegraded(false);
      return;
    }
    if (wsStatus === 'reconnecting' || wsStatus === 'disconnected') {
      const delayMs = wsHasConnectedRef.current ? 1500 : 4000;
      const timer = window.setTimeout(() => {
        setWsDegraded(true);
      }, delayMs);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [authStatus, deskHydrated, wsStatus]);

  const refreshBrowserBridgeStatus = useCallback(async () => {
    try {
      const res = await ailoraApi.getBrowserBridgeStatus();
      setBrowserBridgeStatus(res);
    } catch {
      // ignore transient errors
    }
  }, []);

  // Process server sync events (via WS multiplexer or fallback delta polling)
  const handleSyncEvent = useCallback(
    (evt: EventLogEntry) => {
      sinceSeqRef.current = Math.max(sinceSeqRef.current, evt.seq);
      const t = evt.event_type;

      if (t === 'message.created') {
        // A later successful assistant delivery (run presentation or direct reply) supersedes an
        // earlier turn error banner; dispatch-only cards without text/run_id do not.
        const payload = evt.payload;
        const eventThreadId =
          typeof payload['thread_id'] === 'string' ? payload['thread_id'] : undefined;
        const content = payload['content'];
        const contentText =
          content &&
          typeof content === 'object' &&
          !Array.isArray(content) &&
          typeof (content as Record<string, unknown>)['text'] === 'string'
            ? ((content as Record<string, unknown>)['text'] as string).trim()
            : '';
        const hasRunId = typeof payload['run_id'] === 'string' && payload['run_id'].length > 0;
        if (payload['role'] === 'ailora' && eventThreadId && (hasRunId || contentText.length > 0)) {
          setTurnErrorByThread((prev) => {
            if (!(eventThreadId in prev)) return prev;
            const next = { ...prev };
            delete next[eventThreadId];
            return next;
          });
          if (eventThreadId !== activeThreadIdRef.current) {
            const evtTs = Date.parse(evt.created_at ?? '');
            const isRecentLive = Number.isFinite(evtTs) && Date.now() - evtTs < 90_000;
            if (isRecentLive) {
              const excerpt = contentText.replace(/\s+/g, ' ').slice(0, 64);
              setThreadAlertsById((prev) => {
                const next = {
                  ...prev,
                  [eventThreadId]: {
                    threadId: eventThreadId,
                    excerpt,
                    createdAt: evt.created_at,
                  },
                };
                // Keep at most the 3 newest unread cross-thread alerts.
                const entries = Object.values(next)
                  .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
                  .slice(0, 3);
                return Object.fromEntries(entries.map((entry) => [entry.threadId, entry]));
              });
            }
          }
        }
        scheduleCoalescedRefresh('messages:active', () => {
          void loadMessagesForThread(activeThreadIdRef.current);
        });
        scheduleCoalescedRefresh('requests', () => {
          void ailoraApi
            .listRequests()
            .then((r) => setRequests(r.items))
            .catch(() => undefined);
        });
      } else if (t === 'message.updated') {
        const eventThreadId =
          typeof evt.payload['thread_id'] === 'string' ? evt.payload['thread_id'] : undefined;
        if (!eventThreadId || eventThreadId === activeThreadIdRef.current) {
          scheduleCoalescedRefresh('messages:active', () => {
            void loadMessagesForThread(activeThreadIdRef.current);
          });
        }
      } else if (t === 'run.updated' || t === 'run.step.updated') {
        if (t === 'run.updated') {
          const nextStatus = evt.payload['status'];
          if (typeof nextStatus === 'string' && nextStatus !== 'running') {
            setLiveActivityByRunId((prev) => {
              if (!(evt.entity_id in prev)) return prev;
              const next = { ...prev };
              delete next[evt.entity_id];
              return next;
            });
          }
        }
        scheduleCoalescedRefresh('runs', () => {
          void ailoraApi
            .listRuns()
            .then((r) => setRuns(r.items))
            .catch(() => undefined);
        });
        const inspectingId = inspectRunIdRef.current;
        if (
          inspectingId &&
          (evt.entity_id === inspectingId || evt.payload?.['run_id'] === inspectingId)
        ) {
          const targetRunId = inspectingId;
          const runSeq = inspectRunSeqRef.current;
          scheduleCoalescedRefresh(`runDetail:${targetRunId}`, () => {
            if (inspectRunIdRef.current !== targetRunId || inspectRunSeqRef.current !== runSeq) {
              return;
            }
            void ailoraApi
              .getRunDetails(targetRunId)
              .then((d) => {
                if (
                  inspectRunIdRef.current === targetRunId &&
                  inspectRunSeqRef.current === runSeq
                ) {
                  setInspectRunDetail(d);
                }
              })
              .catch(() => undefined);
          });
        }
        const openRoutineId = inspectRoutineIdRef.current;
        const eventRunId =
          t === 'run.updated'
            ? evt.entity_id
            : typeof evt.payload?.['run_id'] === 'string'
              ? evt.payload['run_id']
              : null;
        if (
          openRoutineId &&
          (evt.payload?.['routine_id'] === openRoutineId ||
            (eventRunId !== null && inspectRoutineRunIdsRef.current.has(eventRunId)))
        ) {
          const targetRoutineId = openRoutineId;
          const routineSeq = inspectRoutineSeqRef.current;
          scheduleCoalescedRefresh(`routineDetail:${targetRoutineId}`, () => {
            if (
              inspectRoutineIdRef.current !== targetRoutineId ||
              inspectRoutineSeqRef.current !== routineSeq
            ) {
              return;
            }
            void ailoraApi
              .getRoutineDetail(targetRoutineId)
              .then((detail) => {
                if (
                  inspectRoutineIdRef.current === targetRoutineId &&
                  inspectRoutineSeqRef.current === routineSeq
                ) {
                  setInspectRoutineDetail(detail);
                }
              })
              .catch(() => undefined);
          });
        }
      } else if (t === 'card.updated' || t === 'capsule.updated') {
        scheduleCoalescedRefresh('requests', () => {
          void ailoraApi
            .listRequests()
            .then((r) => setRequests(r.items))
            .catch(() => undefined);
          void ailoraApi
            .getAttentionCapsule()
            .then((capsule) => {
              if (Array.isArray(capsule.capsule_items)) setCapsuleItems(capsule.capsule_items);
              if (Array.isArray(capsule.digest_items)) setDigestItems(capsule.digest_items);
            })
            .catch(() => undefined);
        });
        if (evt.entity_type === 'thread') {
          cancelCoalescedRefresh('messages:active');
          scheduleCoalescedRefresh('threads', () => {
            void ailoraApi
              .listThreads(true)
              .then((r) => setThreads(r.items))
              .catch(() => undefined);
          });
          scheduleCoalescedRefresh('mailbox', () => {
            void refreshMailbox();
          });
          if (evt.entity_id === activeThreadIdRef.current) {
            activeThreadIdRef.current = 'thread_main';
            setActiveThreadId('thread_main');
            scheduleCoalescedRefresh('messages:active', () => {
              void loadMessagesForThread(activeThreadIdRef.current);
            });
          }
        } else {
          scheduleCoalescedRefresh('messages:active', () => {
            void loadMessagesForThread(activeThreadIdRef.current);
          });
        }
      } else if (t === 'browser.bridge.updated') {
        scheduleCoalescedRefresh('browserBridge', () => {
          void refreshBrowserBridgeStatus();
        });
      } else if (t === 'browser.session.updated') {
        scheduleCoalescedRefresh('browserSessions', () => {
          void ailoraApi
            .listBrowserSessions()
            .then((r) => {
              const items = Array.isArray(r?.items) ? r.items : [];
              setBrowserSessions(items);
              setInspectBrowserSession((prev) =>
                prev ? (items.find((item) => item.id === prev.id) ?? prev) : prev,
              );
            })
            .catch(() => undefined);
        });
      } else if (t === 'goal.updated') {
        scheduleCoalescedRefresh('goals', () => {
          void ailoraApi
            .listGoals()
            .then((r) => setGoals(r.items))
            .catch(() => undefined);
        });
      } else if (t === 'routine.updated') {
        scheduleCoalescedRefresh('routines', () => {
          void ailoraApi
            .listRoutines()
            .then((r) => setRoutines(r.routines))
            .catch(() => undefined);
        });
        const openRoutineId = inspectRoutineIdRef.current;
        if (
          openRoutineId &&
          (evt.entity_id === openRoutineId || evt.payload?.['routine_id'] === openRoutineId)
        ) {
          const targetRoutineId = openRoutineId;
          const routineSeq = inspectRoutineSeqRef.current;
          scheduleCoalescedRefresh(`routineDetail:${targetRoutineId}`, () => {
            if (
              inspectRoutineIdRef.current !== targetRoutineId ||
              inspectRoutineSeqRef.current !== routineSeq
            ) {
              return;
            }
            void ailoraApi
              .getRoutineDetail(targetRoutineId)
              .then((detail) => {
                if (
                  inspectRoutineIdRef.current === targetRoutineId &&
                  inspectRoutineSeqRef.current === routineSeq
                ) {
                  setInspectRoutineDetail(detail);
                }
              })
              .catch(() => undefined);
          });
        }
      } else if (t === 'board.updated') {
        scheduleCoalescedRefresh('boards', () => {
          void ailoraApi
            .listBoards()
            .then((r) => setBoards(r.items))
            .catch(() => undefined);
          void ailoraApi
            .listLibraryTrash()
            .then((tr) => setLibraryTrash(tr))
            .catch(() => undefined);
        });
      } else if (t === 'library.updated') {
        scheduleCoalescedRefresh('library', () => {
          void ailoraApi
            .listLibrary()
            .then((r) => setLibraryItems(r.items))
            .catch(() => undefined);
          void ailoraApi
            .listLibraryTrash()
            .then((tr) => setLibraryTrash(tr))
            .catch(() => undefined);
        });
      } else if (t === 'identity.updated') {
        scheduleCoalescedRefresh('identity', () => {
          void ailoraApi
            .listIdentityDocs()
            .then((r) => setIdentityDocs(r.items))
            .catch(() => undefined);
          void ailoraApi
            .getCharacter()
            .then((c) => {
              if (!c?.character) return;
              setDisplayName(c.character.display_name || 'Ailora');
              setAvatarConfig(c.character.avatar);
              setLiveVideoEnabled(Boolean(c.character.avatar?.video_companion_enabled));
              if (c.character.avatar?.preset_id) setPresetId(c.character.avatar.preset_id);
            })
            .catch(() => undefined);
        });
      } else if (t === 'settings.updated') {
        if (evt.entity_type === 'thread') {
          scheduleCoalescedRefresh('threads', () => {
            void ailoraApi
              .listThreads(true)
              .then((r) => setThreads(r.items))
              .catch(() => undefined);
          });
          scheduleCoalescedRefresh('mailbox', () => {
            void refreshMailbox();
          });
          return;
        }
        if (
          evt.entity_type === 'email_account' ||
          evt.entity_type === 'inbound_email' ||
          evt.entity_type === 'outbound_email'
        ) {
          scheduleCoalescedRefresh('mailbox', () => {
            void refreshMailbox();
          });
          return;
        }
        if (evt.entity_type === 'runner_local_host' || evt.entity_type === 'runner_device') {
          scheduleCoalescedRefresh('runner_devices', () => {
            void ailoraApi
              .listRunnerDevices()
              .then((r) => applyRunnerDevicesPayload(r))
              .catch(() => undefined);
          });
          return;
        }
        scheduleCoalescedRefresh('settings', () => {
          void ailoraApi
            .getSettings()
            .then((s) => {
              if (s?.user_state) setUserState(s.user_state);
              if (s?.ui_prefs) setUiPrefs((prev) => ({ ...prev, ...s.ui_prefs }));
            })
            .catch(() => undefined);
          void ailoraApi
            .getCharacter()
            .then((c) => {
              if (!c?.character) return;
              setDisplayName(c.character.display_name || 'Ailora');
              setAvatarConfig(c.character.avatar);
              setLiveVideoEnabled(Boolean(c.character.avatar?.video_companion_enabled));
              if (c.character.avatar?.preset_id) setPresetId(c.character.avatar.preset_id);
            })
            .catch(() => undefined);
          if (
            evt.entity_type === 'mcp_server' ||
            evt.entity_type === 'plugin' ||
            evt.entity_type === 'plugin_component' ||
            evt.entity_type === 'autonomy_grant' ||
            evt.entity_type === 'user_state'
          ) {
            void ailoraApi
              .listMcpServers()
              .then((r) => {
                if (Array.isArray(r?.items)) setMcpServers(r.items);
              })
              .catch(() => undefined);
            void ailoraApi
              .listPlugins()
              .then((r) => {
                if (Array.isArray(r?.items)) setPlugins(r.items);
              })
              .catch(() => undefined);
            void ailoraApi
              .listAuthorizations()
              .then((a) => {
                setAuthorizations(Array.isArray(a?.items) ? a.items : []);
              })
              .catch(() => undefined);
          }
        });
      } else if (t === 'device.revoked') {
        void ailoraApi
          .listDevices()
          .then((r) => setDevices(r.items))
          .catch(() => undefined);
        void ailoraApi
          .getSessionStatus()
          .then((s) => {
            if (!s.paired) {
              setCanBootstrap(s.can_bootstrap);
              setDeskHydrated(false);
              setAuthStatus('unpaired');
            }
          })
          .catch(() => undefined);
      }
    },
    [
      applyRunnerDevicesPayload,
      cancelCoalescedRefresh,
      loadMessagesForThread,
      refreshBrowserBridgeStatus,
      refreshMailbox,
      scheduleCoalescedRefresh,
    ],
  );

  // Reconcile transient in-memory live activity against authoritative runs/detail snapshots.
  useEffect(() => {
    setLiveActivityByRunId((prev) => {
      if (runs.length === 0) {
        return Object.keys(prev).length === 0 ? prev : {};
      }
      const statusById = new Map<string, RunRecord['status']>();
      let changed = false;
      const next: Record<string, RunLiveActivity> = { ...prev };
      for (const run of runs) {
        statusById.set(run.id, run.status);
        if (run.status !== 'running') {
          if (run.id in next) {
            delete next[run.id];
            changed = true;
          }
          continue;
        }
        if (run.live_activity) {
          const existing = next[run.id];
          const existingMs = existing ? Date.parse(existing.updated_at) : -1;
          const incomingMs = Date.parse(run.live_activity.updated_at);
          if (
            !existing ||
            (Number.isFinite(incomingMs) &&
              (!Number.isFinite(existingMs) || incomingMs > existingMs))
          ) {
            next[run.id] = run.live_activity;
            changed = true;
          }
        }
      }
      for (const runId of Object.keys(next)) {
        const status = statusById.get(runId);
        if (status !== undefined && status !== 'running') {
          delete next[runId];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [runs]);

  useEffect(() => {
    if (!inspectRunDetail) return;
    const run = inspectRunDetail.run;
    const incoming = inspectRunDetail.live_activity ?? null;
    setLiveActivityByRunId((prev) => {
      if (run.status !== 'running') {
        if (!(run.id in prev)) return prev;
        const next = { ...prev };
        delete next[run.id];
        return next;
      }
      if (!incoming) return prev;
      const existing = prev[run.id];
      const existingMs = existing ? Date.parse(existing.updated_at) : -1;
      const incomingMs = Date.parse(incoming.updated_at);
      if (
        existing &&
        Number.isFinite(existingMs) &&
        Number.isFinite(incomingMs) &&
        existingMs >= incomingMs
      ) {
        return prev;
      }
      return { ...prev, [run.id]: incoming };
    });
  }, [inspectRunDetail]);

  // Realtime WS multiplexer when paired & initial desk cursor hydrated
  useEffect(() => {
    if (!deskHydrated) return;
    if (authStatus !== 'paired' && authStatus !== 'onboarding_model') return;

    const mux = new AiloraWsMultiplexer({
      onStatus: (st) => {
        setWsStatus(st);
        if (st === 'connected') {
          void flushOutbox();
        }
      },
      onEvent: handleSyncEvent,
      onPresence: (st) => setPresence(st),
      onProgress: (st) => setProgress(st),
      onRunActivity: (activity) => {
        setLiveActivityByRunId((prev) => {
          const existing = prev[activity.run_id];
          if (
            existing &&
            Number.isFinite(Date.parse(existing.updated_at)) &&
            Number.isFinite(Date.parse(activity.updated_at)) &&
            Date.parse(existing.updated_at) > Date.parse(activity.updated_at)
          ) {
            return prev;
          }
          return { ...prev, [activity.run_id]: activity };
        });
      },
      onStreamUpdate: (stream) => {
        if (stream.status !== 'streaming') {
          if (stream.threadId === activeThreadIdRef.current) {
            scheduleCoalescedRefresh(
              `messages:${stream.threadId}`,
              () => {
                void loadMessagesForThread(stream.threadId, { clearStreamOnSettled: true });
              },
              16,
            );
          } else {
            useStreamStore.getState().clearThreadStream(stream.threadId);
          }
          return;
        }
        useStreamStore.getState().setThreadStream(stream.threadId, stream.text);
      },
      onTurnError: ({ threadId, error }) => {
        useStreamStore.getState().clearThreadStream(threadId);
        setTurnErrorByThread((prev) => ({ ...prev, [threadId]: error }));
        // ChatStream already displays the centered inline turn-error-state pill whenever the Dialogue pane is visible
        // (including desktop split-screen); only show the floating transient note when Dialogue is hidden.
        if (threadId === activeThreadIdRef.current && !showDialoguePaneRef.current) {
          showTransientNote(
            `${copy.turnErrorCopy[error.code]}${error.retryable ? ` ${copy.turnErrorRetryHint}` : ''}`,
          );
        }
      },
      onSystemNotice: ({
        threadId: noticeThreadId,
        notice,
      }: {
        threadId: string;
        notice: SystemNotice;
      }) => {
        const base = copy.systemNoticeCopy[notice.notice];
        const extra =
          notice.notice === 'need_run_choice' && notice.run_titles?.length
            ? ` ${notice.run_titles.map((title, idx) => `${idx + 1}. ${title}`).join(' · ')}`
            : '';
        if (noticeThreadId === activeThreadIdRef.current) {
          showTransientNote(`${base}${extra}`);
        }
      },
      onCursorExpired: () => {
        void hydrateDeskData();
      },
      onAuthRequired: () => {
        void ailoraApi
          .getSessionStatus()
          .then((s) => {
            if (!s.paired) {
              setCanBootstrap(s.can_bootstrap);
              setDeskHydrated(false);
              setAuthStatus('unpaired');
            }
          })
          .catch(() => undefined);
      },
    });

    wsMuxRef.current = mux;
    mux.connect(sinceSeqRef.current);
    return () => {
      if (wsMuxRef.current === mux) wsMuxRef.current = null;
      mux.disconnect();
    };
  }, [
    authStatus,
    copy,
    deskHydrated,
    flushOutbox,
    handleSyncEvent,
    hydrateDeskData,
    loadMessagesForThread,
    scheduleCoalescedRefresh,
    showTransientNote,
  ]);

  // 2s fallback poller whenever WS is not connected OR runs are currently active
  const hasActiveRun = useMemo(
    () => runs.some((r) => r.status === 'running' || r.status === 'queued'),
    [runs],
  );
  const inspectingActiveRun =
    inspectRunDetail !== null &&
    (inspectRunDetail.run.status === 'running' ||
      inspectRunDetail.run.status === 'queued' ||
      (inspectRunDetail.child_runs ?? []).some(
        (cr) => cr.run.status === 'running' || cr.run.status === 'queued',
      ));

  useEffect(() => {
    if (authStatus !== 'paired') return;
    if (
      wsStatus === 'connected' &&
      !hasActiveRun &&
      !isStreamingActiveThread &&
      !inspectingActiveRun
    ) {
      return;
    }

    const timer = window.setInterval(() => {
      void ailoraApi
        .getSyncEvents(sinceSeqRef.current)
        .then((res) => {
          sinceSeqRef.current = res.next_seq;
          for (const evt of res.items) {
            handleSyncEvent(evt);
          }
        })
        .catch(() => undefined);

      if (hasActiveRun || inspectingActiveRun) {
        void ailoraApi
          .listRuns()
          .then((r) => setRuns(r.items))
          .catch(() => undefined);
      }

      const targetRunId = inspectRunIdRef.current;
      if (targetRunId) {
        const knownRun = runsRef.current.find((r) => r.id === targetRunId);
        const knownRunActive =
          knownRun !== undefined && (knownRun.status === 'running' || knownRun.status === 'queued');
        const knownRunTerminal = knownRun !== undefined && !knownRunActive;
        const loadedDetail = inspectRunDetailRef.current;
        const detailLoadedForTarget = loadedDetail !== null && loadedDetail.run.id === targetRunId;
        const detailActive =
          detailLoadedForTarget &&
          (loadedDetail.run.status === 'running' ||
            loadedDetail.run.status === 'queued' ||
            (loadedDetail.child_runs ?? []).some(
              (cr) => cr.run.status === 'running' || cr.run.status === 'queued',
            ));
        const shouldPollTargetRun =
          detailActive || knownRunActive || (!detailLoadedForTarget && !knownRunTerminal);
        if (shouldPollTargetRun) {
          const runSeq = inspectRunSeqRef.current;
          void ailoraApi
            .getRunDetails(targetRunId)
            .then((detail) => {
              if (inspectRunIdRef.current === targetRunId && inspectRunSeqRef.current === runSeq) {
                setInspectRunDetail(detail);
              }
            })
            .catch(() => undefined);
        }
      }
    }, 2000);

    return () => {
      window.clearInterval(timer);
    };
  }, [
    authStatus,
    handleSyncEvent,
    hasActiveRun,
    inspectingActiveRun,
    isStreamingActiveThread,
    wsStatus,
  ]);

  // Onboarding handlers
  const handleBootstrapComplete = useCallback(
    async (input: { companionName: string; deviceName: string }): Promise<boolean> => {
      setAuthError(null);
      try {
        const invite = await ailoraApi.createPairingInvite(180);
        const redeemed = await ailoraApi.redeemPairingInvite({
          invite_id: invite.invite_id,
          one_time_secret: invite.one_time_secret,
          device_name: input.deviceName,
        });
        setCurrentDeviceId(redeemed.device_id);
        const cleanName = input.companionName.trim() || 'Ailora';
        await ailoraApi.patchCharacter({ display_name: cleanName });
        setDisplayName(cleanName);
        if (typeof sessionStorage !== 'undefined') {
          sessionStorage.setItem('ailora_onboarding_model_pending', redeemed.device_id || '1');
        }
        setAuthStatus('onboarding_model');
        void hydrateDeskData();
        return true;
      } catch (err) {
        setAuthError(formatLocalizedError(err, locale));
        return false;
      }
    },
    [hydrateDeskData, locale],
  );

  const handleRedeemInvite = useCallback(
    async (inviteId: string, secret: string, deviceName: string): Promise<boolean> => {
      setAuthError(null);
      try {
        const redeemed = await ailoraApi.redeemPairingInvite({
          invite_id: inviteId,
          one_time_secret: secret,
          device_name: deviceName,
        });
        setCurrentDeviceId(redeemed.device_id);
        if (window.location.search || window.location.hash) {
          window.history.replaceState({}, '', window.location.pathname);
        }
        setPairPrefill({ inviteId: '', secret: '' });
        runCalmViewTransition(() => setAuthStatus('paired'));
        await hydrateDeskData();
        return true;
      } catch (err) {
        setAuthError(formatLocalizedError(err, locale));
        return false;
      }
    },
    [hydrateDeskData, locale],
  );

  const handleQuickModelSetup = useCallback(
    async (input: {
      provider: ProviderKind;
      api_protocol?: ApiProtocol | undefined;
      api_key?: string | undefined;
      model_id: string;
      base_url?: string | undefined;
      allow_private_host?: boolean | undefined;
    }) => {
      await ailoraApi.quickSetupModel(input);
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.removeItem('ailora_onboarding_model_pending');
      }
      const cfg = await ailoraApi.getModelConfig();
      setModelConfig(cfg);
      setModelConfigError(null);
    },
    [],
  );

  const handleTestOnboardingModel = useCallback(
    async (input: {
      provider: ProviderKind;
      api_protocol?: ApiProtocol | undefined;
      api_key?: string | undefined;
      model_id: string;
      base_url?: string | undefined;
      allow_private_host?: boolean | undefined;
    }) => {
      return ailoraApi.testModelConnection(input);
    },
    [],
  );

  const handleEnterDeskAfterModel = useCallback(() => {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem('ailora_onboarding_model_pending');
    }
    runCalmViewTransition(() => setAuthStatus('paired'));
  }, []);

  const runComposerOp = useCallback((op: (handle: ComposerHandle) => void) => {
    const handle = composerIslandRef.current;
    if (handle) {
      op(handle);
    } else {
      pendingComposerOpsRef.current.push(op);
    }
  }, []);

  const handleComposerMounted = useCallback((handle: ComposerHandle) => {
    if (pendingComposerOpsRef.current.length === 0) return;
    const queued = pendingComposerOpsRef.current.splice(0, pendingComposerOpsRef.current.length);
    for (const op of queued) {
      op(handle);
    }
  }, []);

  // Idempotent Whisper seeding (never duplicates prefix across repeated clicks,
  // and cleanly swaps an unedited prior whisper prefix instead of stitching two prompts)
  const seedComposerIdempotent = useCallback(
    (prefix: string, options?: { readonly skipViewSwitch?: boolean }) => {
      if (!options?.skipViewSwitch && workspaceView !== 'dialogue' && !splitDocked) {
        runCalmViewTransition(() => setWorkspaceView('dialogue'));
      }
      const bareSeeds = [
        copy.whisperEditPortrait.trim(),
        copy.whisperCreateApp.trim(),
        copy.watchStarterSeedGeneral.trim(),
      ];
      const watchPrefix = copy.watchStarterSeedPrefix.trim();
      runComposerOp((handle) => handle.seedIdempotent(prefix, bareSeeds, watchPrefix));
    },
    [
      copy.watchStarterSeedGeneral,
      copy.watchStarterSeedPrefix,
      copy.whisperCreateApp,
      copy.whisperEditPortrait,
      runComposerOp,
      splitDocked,
      workspaceView,
    ],
  );

  // Scrolling the conversation folds an open ribbon. Listen from the first frame (no delay) so
  // even a quick scroll during the opening animation closes it; the ribbon-open mask hides content
  // behind the ribbon while it stays open for navigation on an already-scrolled thread.
  useLayoutEffect(() => {
    if (!ribbonOpen || workspaceView !== 'dialogue') return;
    const chat = document.getElementById('chatScroll');
    if (!chat) return;
    const foldIfScrolled = () => {
      if (chat.scrollTop > 0) setRibbonOpen(false);
    };
    chat.addEventListener('scroll', foldIfScrolled, { passive: true });
    return () => chat.removeEventListener('scroll', foldIfScrolled);
  }, [ribbonOpen, workspaceView]);

  // Keep desktop top-ribbon state cleared when resizing down into Compact mobile (<= 639px).
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-width:639px)');
    const sync = () => {
      if (mq.matches) setRibbonOpen(false);
    };
    sync();
    mq.addEventListener?.('change', sync);
    return () => mq.removeEventListener?.('change', sync);
  }, []);

  // Two-click companion progression on desktop; on compact mobile (`<= 639px`),
  // MobileBottomNav already hosts the 5 workspaces so tapping the portrait opens CompanionPanel directly.
  const handleClickCompanion = useCallback(() => {
    if (typeof window !== 'undefined' && window.matchMedia?.('(max-width:639px)').matches) {
      setMobileBranchSheetOpen(false);
      setRibbonOpen(false);
      runCalmViewTransition(() => setCompanionPanelOpen(true));
      return;
    }
    if (!ribbonOpen && workspaceView === 'dialogue') {
      setRibbonOpen(true);
      return;
    }
    setRibbonOpen(true);
    runCalmViewTransition(() => setCompanionPanelOpen(true));
  }, [ribbonOpen, workspaceView]);

  const handlePauseRun = useCallback(
    async (runId: string) => {
      const runSeq = inspectRunSeqRef.current;
      await ailoraApi.pauseRun(runId);
      const shouldRefreshDetail =
        inspectRunIdRef.current === runId && inspectRunSeqRef.current === runSeq;
      const [detail, list] = await Promise.all([
        shouldRefreshDetail
          ? ailoraApi.getRunDetails(runId).catch(() => null)
          : Promise.resolve(null),
        ailoraApi.listRuns().catch(() => null),
      ]);
      if (detail && inspectRunIdRef.current === runId && inspectRunSeqRef.current === runSeq) {
        setInspectRunDetail(detail);
      }
      if (list) setRuns(list.items);
      showTransientNote(copy.footprint.runControlPausedToast);
    },
    [copy.footprint.runControlPausedToast, showTransientNote],
  );

  const handleResumeRun = useCallback(
    async (
      runId: string,
      input?: {
        readonly mode?: 'resume' | 'redo' | undefined;
        readonly instruction?: string | undefined;
        readonly additional_budget_usd?: number | undefined;
      },
    ) => {
      const runSeq = inspectRunSeqRef.current;
      const res = await ailoraApi.resumeRun(runId, input);
      const nextRunId = res.run?.id || runId;
      const shouldRefreshDetail =
        inspectRunSeqRef.current === runSeq &&
        (inspectRunIdRef.current === runId || inspectRunIdRef.current === nextRunId);
      const [detail, list] = await Promise.all([
        shouldRefreshDetail
          ? ailoraApi.getRunDetails(nextRunId).catch(() => null)
          : Promise.resolve(null),
        ailoraApi.listRuns().catch(() => null),
      ]);
      if (
        detail &&
        inspectRunSeqRef.current === runSeq &&
        (inspectRunIdRef.current === runId || inspectRunIdRef.current === nextRunId)
      ) {
        if (inspectRunIdRef.current && inspectRunIdRef.current !== nextRunId) {
          cancelCoalescedRefresh(`runDetail:${inspectRunIdRef.current}`);
        }
        inspectRunIdRef.current = nextRunId;
        setInspectRunDetail(detail);
      }
      setPendingBudgetResumeInstruction(undefined);
      if (list) setRuns(list.items);
      showTransientNote(
        res.mode === 'redo'
          ? copy.footprint.runControlRedoneToast
          : copy.footprint.runControlResumedToast,
      );
    },
    [
      cancelCoalescedRefresh,
      copy.footprint.runControlRedoneToast,
      copy.footprint.runControlResumedToast,
      showTransientNote,
    ],
  );

  const handleSteerRun = useCallback(
    async (runId: string, instruction: string) => {
      const runSeq = inspectRunSeqRef.current;
      await ailoraApi.steerRun(runId, instruction);
      const shouldRefreshDetail =
        inspectRunIdRef.current === runId && inspectRunSeqRef.current === runSeq;
      const [detail, list] = await Promise.all([
        shouldRefreshDetail
          ? ailoraApi.getRunDetails(runId).catch(() => null)
          : Promise.resolve(null),
        ailoraApi.listRuns().catch(() => null),
      ]);
      if (detail && inspectRunIdRef.current === runId && inspectRunSeqRef.current === runSeq) {
        setInspectRunDetail(detail);
      }
      if (list) setRuns(list.items);
      showTransientNote(copy.footprint.steerSentToast);
    },
    [copy.footprint.steerSentToast, showTransientNote],
  );

  // Send message (with optional staged chat attachments & reference blocks) to active or explicit thread
  const sendMessageText = useCallback(
    async (
      explicitText?: string,
      threadIdOverride?: string,
      payloadOverride?: {
        readonly attachments?: readonly MessageAttachmentRef[] | undefined;
        readonly refs?: readonly ComposerContextRef[] | undefined;
        readonly quote?: MessageQuote | null | undefined;
      },
      draftActions?: ComposerDraftActions,
    ) => {
      const isInteractiveSend = Boolean(draftActions);
      const raw = explicitText ?? '';
      const text = raw.trim();
      const attachmentsToSend = payloadOverride?.attachments ?? [];
      const refsToSend = payloadOverride?.refs ?? [];
      const quoteToSend = payloadOverride?.quote ?? null;
      if (!text && attachmentsToSend.length === 0 && refsToSend.length === 0) return;

      const targetThreadId = threadIdOverride ?? activeThreadId;

      const isLiveComposerEmpty = () => {
        const current = composerDraftRef.current;
        return (
          !current.text.trim() &&
          current.attachments.length === 0 &&
          current.refs.length === 0 &&
          current.quote === null
        );
      };
      const restoreLiveDraft = (draft: ComposerDraft) => {
        composerDraftRef.current = draft;
        composerIslandRef.current?.setDraft(draft);
      };
      const restoreLiveTextOnly = (nextText: string) => {
        composerDraftRef.current = { ...composerDraftRef.current, text: nextText };
        composerIslandRef.current?.restoreTextOnly(nextText);
      };

      // Client-side run control slash commands (/pause, /resume, /redo, /steer) operate
      // directly on the active thread's run without spending LLM tokens.
      if (
        isInteractiveSend &&
        attachmentsToSend.length === 0 &&
        refsToSend.length === 0 &&
        /^\/(?:pause|resume|redo|steer)(?:\s|$)/i.test(text)
      ) {
        const match = /^\/(pause|resume|redo|steer)(?:\s+([\s\S]*))?$/i.exec(text);
        const cmd = match?.[1]?.toLowerCase();
        const arg = (match?.[2] ?? '').trim();
        const threadRuns = runs.filter((r) => !r.parent_run_id && r.thread_id === targetThreadId);
        const matchingRuns = threadRuns
          .filter((r) => {
            if (cmd === 'pause' || cmd === 'steer') {
              return r.status === 'running' || r.status === 'queued';
            }
            if (cmd === 'resume') return r.status === 'paused' || r.status === 'interrupted';
            if (cmd === 'redo') return r.status === 'interrupted' || r.status === 'failed';
            return false;
          })
          .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
        if (cmd === 'steer' && !arg) {
          showTransientNote(copy.footprint.runControlSteerNeedText);
          return;
        }
        if (matchingRuns.length === 0) {
          showTransientNote(copy.footprint.runControlNoTarget);
          return;
        }
        if (cmd !== 'redo' && matchingRuns.length > 1) {
          const choices = matchingRuns
            .slice(0, 4)
            .map((r, idx) => `${idx + 1}. ${r.title}`)
            .join(' · ');
          showTransientNote(`${copy.systemNoticeCopy.need_run_choice} ${choices}`);
          return;
        }
        const targetRun = matchingRuns[0]!;
        draftActions?.clearTextOnly();
        try {
          if (cmd === 'pause') {
            await handlePauseRun(targetRun.id);
          } else if (cmd === 'steer') {
            await handleSteerRun(targetRun.id, arg);
          } else if (cmd === 'resume') {
            if (targetRun.status === 'paused' && targetRun.paused_reason === 'budget_checkpoint') {
              setPendingBudgetResumeInstruction(arg || undefined);
              handleInspectRun(targetRun.id);
            } else {
              await handleResumeRun(targetRun.id, {
                mode: 'resume',
                ...(arg ? { instruction: arg } : {}),
              });
            }
          } else if (cmd === 'redo') {
            await handleResumeRun(targetRun.id, {
              mode: 'redo',
              ...(arg ? { instruction: arg } : {}),
            });
          }
        } catch (err) {
          const restoreSlashDraft = () => {
            restoreLiveTextOnly(raw);
            clearTransientNote();
          };
          if (isLiveComposerEmpty()) {
            restoreLiveTextOnly(raw);
            showTransientNote(formatLocalizedError(err, locale));
          } else {
            showTransientNote(formatLocalizedError(err, locale), {
              label: copy.draftRestoredBtn,
              onAction: restoreSlashDraft,
            });
          }
        }
        return;
      }

      const previousTurnError = turnErrorByThreadRef.current[targetThreadId];

      const mutationId = createMutationId();
      const isOfflineNow = typeof navigator !== 'undefined' && navigator.onLine === false;
      if (isInteractiveSend) {
        draftActions?.clearDraft();
      }
      let threadSendSet = activeSendMutationsByThreadRef.current.get(targetThreadId);
      if (!threadSendSet) {
        threadSendSet = new Set();
        activeSendMutationsByThreadRef.current.set(targetThreadId, threadSendSet);
      }
      threadSendSet.add(mutationId);
      activeSendsRef.current += 1;
      setActiveSends((c) => c + 1);

      const optimistic: MessageRecord = {
        id: `local_${mutationId}`,
        thread_id: targetThreadId,
        role: 'user',
        content_json: JSON.stringify({
          text,
          ...(quoteToSend ? { quote: quoteToSend } : {}),
          ...(attachmentsToSend.length > 0 ? { attachments: attachmentsToSend } : {}),
          ...(refsToSend.length > 0 ? { refs: refsToSend } : {}),
        }),
        client_mutation_id: mutationId,
        run_id: null,
        unread: 0,
        created_at: new Date().toISOString(),
        pending_sync: isOfflineNow,
        ...(isOfflineNow ? { sync_status: 'pending' as const } : {}),
      };
      setMessages((prev) => [...prev, optimistic]);
      setTurnErrorByThread((prev) => {
        if (!(targetThreadId in prev)) return prev;
        const next = { ...prev };
        delete next[targetThreadId];
        return next;
      });
      if (!isOfflineNow) {
        useStreamStore.getState().startThreadStream(targetThreadId);
      }

      const attachmentRefs =
        attachmentsToSend.length > 0
          ? attachmentsToSend.map((a) => ({ library_item_id: a.library_item_id }))
          : undefined;

      const enqueueOffline = async () => {
        removePendingSendMirror(mutationId);
        setMessages((prev) =>
          prev.map((m) =>
            m.id === optimistic.id ? { ...m, pending_sync: true, sync_status: 'pending' } : m,
          ),
        );
        useStreamStore.getState().clearThreadStream(targetThreadId);
        await outboxRef.current?.enqueue({
          client_mutation_id: mutationId,
          entity_type: 'message',
          op: 'create',
          payload: {
            thread_id: targetThreadId,
            text,
            ...(attachmentRefs ? { attachments: attachmentRefs } : {}),
            ...(attachmentsToSend.length > 0 ? { attachment_meta: attachmentsToSend } : {}),
            ...(refsToSend.length > 0 ? { refs: refsToSend } : {}),
            ...(quoteToSend ? { quote: quoteToSend } : {}),
            content_json: optimistic.content_json,
          },
          created_at: new Date().toISOString(),
        });
      };

      addPendingSendMirror({
        client_mutation_id: mutationId,
        thread_id: targetThreadId,
        text,
        ...(attachmentRefs ? { attachments: attachmentRefs } : {}),
        ...(refsToSend.length > 0 ? { refs: refsToSend } : {}),
        ...(quoteToSend ? { quote: quoteToSend } : {}),
        content_json: optimistic.content_json,
        created_at: optimistic.created_at,
      });

      try {
        if (isOfflineNow) {
          await enqueueOffline();
          return;
        }
        const outcome = await ailoraApi.postMessage(targetThreadId, {
          text,
          ...(attachmentRefs ? { attachments: attachmentRefs } : {}),
          ...(refsToSend.length > 0 ? { refs: refsToSend } : {}),
          ...(quoteToSend ? { quote: quoteToSend } : {}),
          client_mutation_id: mutationId,
        });
        if (outcome?.error) {
          setTurnErrorByThread((prev) => ({ ...prev, [targetThreadId]: outcome.error! }));
        }
        if (outcome?.notice && targetThreadId === activeThreadIdRef.current) {
          const base = copy.systemNoticeCopy[outcome.notice.notice];
          const extra =
            outcome.notice.notice === 'need_run_choice' && outcome.notice.run_titles?.length
              ? ` ${outcome.notice.run_titles.map((title, idx) => `${idx + 1}. ${title}`).join(' · ')}`
              : '';
          showTransientNote(`${base}${extra}`);
        }
        removePendingSendMirror(mutationId);
        activeSendMutationsByThreadRef.current.get(targetThreadId)?.delete(mutationId);
        await Promise.all([
          loadMessagesForThread(targetThreadId, { clearStreamOnSettled: true }),
          ailoraApi
            .listThreads(true)
            .then((r) => setThreads(r.items))
            .catch(() => undefined),
          ailoraApi
            .listRuns()
            .then((r) => setRuns(r.items))
            .catch(() => undefined),
          ailoraApi
            .listRoutines()
            .then((r) => setRoutines(r.routines))
            .catch(() => undefined),
          ailoraApi
            .listRequests()
            .then((r) => setRequests(r.items))
            .catch(() => undefined),
          ailoraApi
            .listGoals()
            .then((r) => setGoals(r.items))
            .catch(() => undefined),
          ailoraApi
            .listBoards()
            .then((r) => setBoards(r.items))
            .catch(() => undefined),
          ailoraApi
            .listLibrary()
            .then((r) => setLibraryItems(r.items))
            .catch(() => undefined),
        ]);
      } catch (err) {
        const isNetworkFailure = !(err instanceof ApiRequestError) || err.status === 0;
        if (isNetworkFailure) {
          await enqueueOffline();
        } else {
          removePendingSendMirror(mutationId);
          const applyDraft = () => {
            restoreLiveDraft({
              text: raw,
              attachments: [...attachmentsToSend],
              refs: [...refsToSend],
              quote: quoteToSend,
            });
          };
          if (isInteractiveSend && isLiveComposerEmpty()) {
            applyDraft();
            showTransientNote(formatLocalizedError(err, locale));
          } else if (isInteractiveSend) {
            showTransientNote(formatLocalizedError(err, locale), {
              label: copy.draftRestoredBtn,
              onAction: () => {
                applyDraft();
                clearTransientNote();
              },
            });
          } else {
            if (previousTurnError) {
              setTurnErrorByThread((prev) =>
                targetThreadId in prev ? prev : { ...prev, [targetThreadId]: previousTurnError },
              );
            }
            showTransientNote(formatLocalizedError(err, locale));
          }
          setMessages((prev) => prev.filter((m) => m.id !== optimistic.id));
          void loadMessagesForThread(targetThreadId, { clearStreamOnSettled: true });
        }
      } finally {
        const setForThread = activeSendMutationsByThreadRef.current.get(targetThreadId);
        setForThread?.delete(mutationId);
        if (!setForThread || setForThread.size === 0) {
          useStreamStore.getState().clearThreadStream(targetThreadId);
        }
        activeSendsRef.current = Math.max(0, activeSendsRef.current - 1);
        setActiveSends((c) => Math.max(0, c - 1));
      }
    },
    [
      activeThreadId,
      clearTransientNote,
      copy,
      handleInspectRun,
      handlePauseRun,
      handleResumeRun,
      handleSteerRun,
      loadMessagesForThread,
      locale,
      runs,
      showTransientNote,
    ],
  );

  const handleSubmitComposerDraft = useCallback(
    async (draft: ComposerDraft, actions: ComposerDraftActions) => {
      await sendMessageText(
        draft.text,
        undefined,
        {
          attachments: draft.attachments,
          refs: draft.refs,
          quote: draft.quote,
        },
        actions,
      );
    },
    [sendMessageText],
  );

  const handleEditUserMessage = useCallback(
    (draft: {
      readonly text: string;
      readonly attachments: readonly MessageAttachmentRef[];
      readonly refs: readonly ComposerContextRef[];
      readonly quote?: MessageQuote | null | undefined;
    }) => {
      runComposerOp((handle) =>
        handle.setDraft({
          text: draft.text,
          attachments: draft.attachments,
          refs: draft.refs,
          quote: draft.quote ?? null,
        }),
      );
    },
    [runComposerOp],
  );

  const handleRetryLastTurn = useCallback(() => {
    if (
      activeSendsRef.current > 0 ||
      (activeSendMutationsByThreadRef.current.get(activeThreadId)?.size ?? 0) > 0
    ) {
      return;
    }
    const lastUserMsg = [...messages].reverse().find((m) => m.role === 'user');
    if (!lastUserMsg) return;
    try {
      const parsed = JSON.parse(lastUserMsg.content_json) as {
        text?: string;
        attachments?: MessageAttachmentRef[];
        refs?: ComposerContextRef[];
        quote?: MessageQuote | null;
      };
      const text = typeof parsed.text === 'string' ? parsed.text : '';
      const attachments = Array.isArray(parsed.attachments) ? parsed.attachments : [];
      const refs = Array.isArray(parsed.refs) ? parsed.refs : [];
      const quote = parsed.quote ?? null;
      if (!text.trim() && attachments.length === 0 && refs.length === 0) return;
      void sendMessageText(text, activeThreadId, { attachments, refs, quote });
    } catch {
      // ignore malformed message JSON
    }
  }, [activeThreadId, messages, sendMessageText]);

  const handleRetryOutboxMessage = useCallback(
    (clientMutationId: string) => {
      void (async () => {
        if (!outboxRef.current) return;
        await outboxRef.current.retry(clientMutationId);
        setMessages((prev) =>
          prev.map((m) =>
            m.client_mutation_id === clientMutationId
              ? { ...m, pending_sync: true, sync_status: 'pending', sync_error: undefined }
              : m,
          ),
        );
        await flushOutbox();
        await loadMessagesForThread(activeThreadIdRef.current).catch(() => undefined);
      })();
    },
    [flushOutbox, loadMessagesForThread],
  );

  const handleEditOutboxMessage = useCallback(
    (clientMutationId: string) => {
      void (async () => {
        if (!outboxRef.current) return;
        const entries = await outboxRef.current.list();
        const entry = entries.find((e) => e.mutation.client_mutation_id === clientMutationId);
        await outboxRef.current.remove(clientMutationId);
        setMessages((prev) => prev.filter((m) => m.client_mutation_id !== clientMutationId));
        if (entry) {
          const payload = entry.mutation.payload;
          handleEditUserMessage({
            text: String(payload.text ?? ''),
            attachments: Array.isArray(payload.attachment_meta)
              ? (payload.attachment_meta as MessageAttachmentRef[])
              : [],
            refs: Array.isArray(payload.refs) ? (payload.refs as ComposerContextRef[]) : [],
            quote:
              payload.quote && typeof payload.quote === 'object'
                ? (payload.quote as MessageQuote)
                : null,
          });
        }
        await loadMessagesForThread(activeThreadIdRef.current).catch(() => undefined);
      })();
    },
    [handleEditUserMessage, loadMessagesForThread],
  );

  const handleDiscardOutboxMessage = useCallback(
    (clientMutationId: string) => {
      void (async () => {
        if (!outboxRef.current) return;
        await outboxRef.current.remove(clientMutationId);
        setMessages((prev) => prev.filter((m) => m.client_mutation_id !== clientMutationId));
        await loadMessagesForThread(activeThreadIdRef.current).catch(() => undefined);
      })();
    },
    [loadMessagesForThread],
  );

  const handleReconnectWs = useCallback(() => {
    const mux = wsMuxRef.current;
    if (mux) {
      mux.disconnect();
      mux.connect(sinceSeqRef.current);
    }
    void flushOutbox();
  }, [flushOutbox]);

  const connectionNotice = useMemo(() => {
    if (!isOnline) {
      return { message: copy.connectionOffline };
    }
    if (wsDegraded && wsStatus === 'reconnecting') {
      return {
        message: copy.connectionReconnecting,
        actionLabel: copy.connectionReconnectBtn,
        onAction: handleReconnectWs,
      };
    }
    if (wsDegraded && wsStatus === 'disconnected') {
      return {
        message: copy.connectionDisconnected,
        actionLabel: copy.connectionReconnectBtn,
        onAction: handleReconnectWs,
      };
    }
    return null;
  }, [
    copy.connectionDisconnected,
    copy.connectionOffline,
    copy.connectionReconnectBtn,
    copy.connectionReconnecting,
    handleReconnectWs,
    isOnline,
    wsDegraded,
    wsStatus,
  ]);

  // Clipboard images arrive as "image.png"; give every upload a calm, unique name
  // instead of letting several Collection items share one indistinguishable title.
  const handleUploadFile = useCallback(
    async (file: File) => {
      try {
        const used = new Set(libraryItems.map((item) => item.title));
        const title = buildUploadTitle(file, locale, used);
        const item = await ailoraApi.uploadLibraryFile(file, title, 'library');
        setLibraryItems((prev) => [item, ...prev.filter((x) => x.id !== item.id)]);
        showTransientNote(copy.common.addedToCollectionTemplate.replace('{title}', item.title));
      } catch (err) {
        showTransientNote(formatLocalizedError(err, locale));
      }
    },
    [copy, libraryItems, locale, showTransientNote],
  );

  const handleLibraryItemUploadedFromComposer = useCallback((item: LibraryItemRecord) => {
    setLibraryItems((prev) => [item, ...prev.filter((x) => x.id !== item.id)]);
  }, []);

  const handleAttachmentStagedFromComposer = useCallback((entry: MessageAttachmentRef) => {
    if (composerIslandRef.current) {
      composerIslandRef.current.appendAttachment(entry);
      return;
    }
    const base = composerDraftRef.current;
    composerDraftRef.current = {
      ...base,
      attachments: [
        ...base.attachments.filter((a) => a.library_item_id !== entry.library_item_id),
        entry,
      ],
    };
  }, []);

  // Thread / branch management
  const handleSelectThread = useCallback(
    (threadId: string) => {
      setActiveThreadId(threadId);
      setSplitDocked(false);
      setActiveBoardId(null);
      setSelectedLibraryItemId(null);
      runCalmViewTransition(() => setWorkspaceView('dialogue'));
      void loadMessagesForThread(threadId);
    },
    [loadMessagesForThread],
  );

  const handleCreateBranch = useCallback(async () => {
    const created = await ailoraApi.createBranchThread({
      parent_thread_id: activeThreadId,
    });
    const list = await ailoraApi.listThreads(true);
    setThreads(list.items);
    handleSelectThread(created.id);
  }, [activeThreadId, handleSelectThread]);

  const handleSelectWatchStarter = useCallback(
    async (categoryId: string, categoryLabel: string) => {
      const prefix =
        categoryId === 'other'
          ? copy.watchStarterSeedGeneral
          : `${copy.watchStarterSeedPrefix}${copy.common.watchStarterQuotedTemplate.replace(
              '{label}',
              categoryLabel,
            )}`;
      // A starter opens a fresh branch so the user and Ailora can settle what this
      // 关注 item should actually track before it is written down.
      let branchSelected = false;
      try {
        const created = await ailoraApi.createBranchThread({
          parent_thread_id: activeThreadId,
        });
        const list = await ailoraApi.listThreads(true);
        setThreads(list.items);
        handleSelectThread(created.id);
        branchSelected = true;
      } catch {
        // If branch creation is unavailable, seed the current conversation instead.
      }
      seedComposerIdempotent(prefix, { skipViewSwitch: branchSelected });
    },
    [
      activeThreadId,
      copy.watchStarterSeedGeneral,
      copy.watchStarterSeedPrefix,
      handleSelectThread,
      locale,
      seedComposerIdempotent,
    ],
  );

  const handleRenameBranch = useCallback(async (threadId: string, title: string) => {
    await ailoraApi.patchThread(threadId, { title });
    const list = await ailoraApi.listThreads(true);
    setThreads(list.items);
  }, []);

  const handleTogglePinBranch = useCallback(async (threadId: string, pinned: boolean) => {
    await ailoraApi.patchThread(threadId, { pinned });
    const list = await ailoraApi.listThreads(true);
    setThreads(list.items);
  }, []);

  const handleToggleArchiveBranch = useCallback(
    async (threadId: string, archived: boolean) => {
      await ailoraApi.patchThread(threadId, { archived });
      const list = await ailoraApi.listThreads(true);
      setThreads(list.items);
      if (archived && activeThreadIdRef.current === threadId) {
        const mainId = list.items.find((t) => t.kind === 'main')?.id ?? 'thread_main';
        setActiveThreadId(mainId);
        void loadMessagesForThread(mainId);
      }
    },
    [loadMessagesForThread],
  );

  const handleDeleteBranch = useCallback(
    async (threadId: string) => {
      const wasActive = activeThreadIdRef.current === threadId;
      cancelCoalescedRefresh('messages:active');
      if (wasActive) {
        const fallbackMain = threads.find((t) => t.kind === 'main')?.id ?? 'thread_main';
        activeThreadIdRef.current = fallbackMain;
        setActiveThreadId(fallbackMain);
      }
      await ailoraApi.deleteThread(threadId);
      useStreamStore.getState().clearThreadStream(threadId);
      const [list, reqRes] = await Promise.all([
        ailoraApi.listThreads(true),
        ailoraApi.listRequests().catch(() => null),
      ]);
      setThreads(list.items);
      if (reqRes) {
        setRequests(reqRes.items);
        if (!reqRes.items.some((r) => r.status === 'pending')) {
          setPresence((prev) => (prev === 'wait' ? 'idle' : prev));
        }
      }
      if (wasActive) {
        const mainId = list.items.find((t) => t.kind === 'main')?.id ?? 'thread_main';
        activeThreadIdRef.current = mainId;
        setActiveThreadId(mainId);
        void loadMessagesForThread(mainId);
      }
    },
    [cancelCoalescedRefresh, loadMessagesForThread, threads],
  );

  const handleSubmitDeclarativeAnswer = useCallback(
    async (
      messageId: string,
      blockId: string,
      payload: DeclarativeAnswerPayload,
    ): Promise<DeclarativeAnswerRecord> => {
      const result = await ailoraApi.submitDeclarativeAnswer(messageId, blockId, payload);
      setMessages((prev) =>
        prev.map((message) => {
          if (message.id !== messageId) return message;
          try {
            const parsed = JSON.parse(message.content_json) as Record<string, unknown>;
            const existingRaw = parsed['block_answers'];
            const existing =
              existingRaw && typeof existingRaw === 'object' && !Array.isArray(existingRaw)
                ? (existingRaw as Record<string, unknown>)
                : {};
            return {
              ...message,
              content_json: JSON.stringify({
                ...parsed,
                block_answers: { ...existing, [blockId]: result.answer },
              }),
            };
          } catch {
            return message;
          }
        }),
      );
      return result.answer;
    },
    [],
  );

  // Ephemeral chat slips
  const handleResolveChoice = useCallback(
    (
      messageId: string,
      label: string,
      selectedIds?: string[],
      answers?: Record<string, string | string[]>,
    ) => {
      setMessages((prev) => prev.filter((m) => m.id !== messageId));
      setPresence((prev) => (prev === 'wait' ? 'idle' : prev));
      void ailoraApi
        .resolveCard(messageId, {
          status: 'answered',
          selected_label: label,
          ...(selectedIds && selectedIds.length > 0
            ? { selected_value: selectedIds.join(',') }
            : {}),
          ...(answers ? { answers } : {}),
        })
        .then(() => ailoraApi.listRequests())
        .then((r) => setRequests(r.items))
        .catch(() => undefined);
      void sendMessageText(label);
    },
    [sendMessageText],
  );

  const handleApproveSlip = useCallback(
    async (
      _messageId: string,
      approvalId: string,
      decision: 'approved' | 'denied' | 'changes_requested',
      _scope: 'once',
      options?: {
        readonly comment?: string | undefined;
        readonly rememberOfferId?: string | undefined;
        readonly elicitationContent?: Readonly<Record<string, unknown>> | undefined;
      },
    ) => {
      try {
        await ailoraApi.decideApproval(approvalId, {
          decision,
          scope: 'once',
          ...(options?.comment ? { comment: options.comment } : {}),
          ...(options?.rememberOfferId ? { remember_offer_id: options.rememberOfferId } : {}),
          ...(options?.elicitationContent
            ? { elicitation_content: { ...options.elicitationContent } }
            : {}),
        });
        const [reqRes, runRes, authRes] = await Promise.all([
          ailoraApi.listRequests(),
          ailoraApi.listRuns(),
          ailoraApi.listAuthorizations().catch(() => null),
        ]);
        setRequests(reqRes.items);
        setRuns(runRes.items);
        if (authRes) {
          setAuthorizations(Array.isArray(authRes.items) ? authRes.items : []);
        }
      } catch (err) {
        await loadMessagesForThread(activeThreadIdRef.current).catch(() => undefined);
        throw err;
      }
    },
    [loadMessagesForThread],
  );

  const handleDecidePluginCard = useCallback(
    async (_messageId: string, cardId: string, decision: 'confirm' | 'cancel') => {
      await ailoraApi.decidePluginCard(cardId, decision);
      const [pluginRes, mcpRes, authRes, reqRes, runRes] = await Promise.all([
        ailoraApi.listPlugins().catch(() => null),
        ailoraApi.listMcpServers().catch(() => null),
        ailoraApi.listAuthorizations().catch(() => null),
        ailoraApi.listRequests().catch(() => null),
        ailoraApi.listRuns().catch(() => null),
      ]);
      if (pluginRes) setPlugins(pluginRes.items);
      if (mcpRes) setMcpServers(mcpRes.items);
      if (authRes) {
        setAuthorizations(Array.isArray(authRes.items) ? authRes.items : []);
      }
      if (reqRes) setRequests(reqRes.items);
      if (runRes) setRuns(runRes.items);
      await loadMessagesForThread(activeThreadIdRef.current).catch(() => undefined);
    },
    [loadMessagesForThread],
  );

  const handleSetupStateChanged = useCallback(
    async (kind: 'email' | 'external_agent') => {
      if (kind === 'email') {
        const emailRes = await ailoraApi.listEmailAccounts().catch(() => null);
        if (emailRes) setEmailAccounts(emailRes);
        await refreshMailbox().catch(() => undefined);
      } else {
        const devicesRes = await ailoraApi.listRunnerDevices().catch(() => null);
        if (devicesRes) applyRunnerDevicesPayload(devicesRes);
        await handleRefreshHostAgents(true).catch(() => undefined);
      }
    },
    [applyRunnerDevicesPayload, handleRefreshHostAgents, refreshMailbox],
  );

  const handleResolveSetupCard = useCallback(
    async (
      messageId: string,
      cardId: string,
      decision: 'complete' | 'dismiss',
      summaryLabel?: string,
    ) => {
      await ailoraApi.resolveCard(cardId, {
        status: decision === 'dismiss' ? 'denied' : 'answered',
        selected_value: decision === 'dismiss' ? 'dismissed' : 'configured',
        ...(summaryLabel ? { selected_label: summaryLabel } : {}),
      });
      setMessages((prev) => prev.filter((m) => m.id !== messageId));
      const reqRes = await ailoraApi.listRequests().catch(() => null);
      if (reqRes) setRequests(reqRes.items);
    },
    [],
  );

  const refreshRequestAndRunSurfaces = useCallback(async () => {
    const [reqRes, runRes] = await Promise.all([
      ailoraApi.listRequests().catch(() => null),
      ailoraApi.listRuns().catch(() => null),
    ]);
    if (reqRes) setRequests(reqRes.items);
    if (runRes) setRuns(runRes.items);
  }, []);

  const refreshOpenDetailSurfaces = useCallback(async () => {
    const requestId = inspectRequestIdRef.current;
    const requestSeq = inspectRequestSeqRef.current;
    if (requestId) {
      const detail = await ailoraApi.getRequestDetail(requestId).catch(() => null);
      if (
        detail &&
        inspectRequestIdRef.current === requestId &&
        inspectRequestSeqRef.current === requestSeq
      ) {
        setInspectRequestDetail(detail);
      }
    }
    const runId = inspectRunIdRef.current;
    const runSeq = inspectRunSeqRef.current;
    if (runId) {
      const detail = await ailoraApi.getRunDetails(runId).catch(() => null);
      if (detail && inspectRunIdRef.current === runId && inspectRunSeqRef.current === runSeq) {
        setInspectRunDetail(detail);
      }
    }
  }, []);

  const handleDecideCheckpoint = useCallback(
    async (
      checkpointId: string,
      decision: 'approved' | 'changes_requested' | 'rejected',
      comment?: string,
    ) => {
      try {
        await ailoraApi.decideCheckpoint(checkpointId, {
          decision,
          ...(comment ? { comment } : {}),
        });
        await Promise.all([
          refreshRequestAndRunSurfaces(),
          refreshOpenDetailSurfaces(),
          loadMessagesForThread(activeThreadIdRef.current, { clearStreamOnSettled: true }),
        ]);
      } catch (err) {
        await loadMessagesForThread(activeThreadIdRef.current).catch(() => undefined);
        throw err;
      }
    },
    [loadMessagesForThread, refreshOpenDetailSurfaces, refreshRequestAndRunSurfaces],
  );

  const handleDismissApproval = useCallback(
    async (approvalId: string) => {
      try {
        await ailoraApi.dismissApproval(approvalId);
        await Promise.all([
          refreshRequestAndRunSurfaces(),
          refreshOpenDetailSurfaces(),
          loadMessagesForThread(activeThreadIdRef.current),
        ]);
      } catch (err) {
        await loadMessagesForThread(activeThreadIdRef.current).catch(() => undefined);
        throw err;
      }
    },
    [loadMessagesForThread, refreshOpenDetailSurfaces, refreshRequestAndRunSurfaces],
  );

  const handleReissueApproval = useCallback(
    async (approvalId: string) => {
      const openRequestId = inspectRequestIdRef.current;
      const openRequestSeq = inspectRequestSeqRef.current;
      const openRunId = inspectRunIdRef.current;
      const openRunSeq = inspectRunSeqRef.current;
      try {
        const result = await ailoraApi.reissueApproval(approvalId);
        await refreshRequestAndRunSurfaces();
        if (
          openRequestId &&
          inspectRequestIdRef.current === openRequestId &&
          inspectRequestSeqRef.current === openRequestSeq
        ) {
          const detail =
            (await ailoraApi.getRequestDetail(result.approval.id).catch(() => null)) ??
            (await ailoraApi.getRequestDetail(openRequestId).catch(() => null));
          if (
            detail &&
            inspectRequestIdRef.current === openRequestId &&
            inspectRequestSeqRef.current === openRequestSeq
          ) {
            inspectRequestIdRef.current = detail.id;
            setInspectRequestDetail(detail);
          }
        }
        if (
          openRunId &&
          inspectRunIdRef.current === openRunId &&
          inspectRunSeqRef.current === openRunSeq
        ) {
          const detail = await ailoraApi.getRunDetails(openRunId).catch(() => null);
          if (
            detail &&
            inspectRunIdRef.current === openRunId &&
            inspectRunSeqRef.current === openRunSeq
          ) {
            setInspectRunDetail(detail);
          }
        }
        await loadMessagesForThread(activeThreadIdRef.current);
      } catch (err) {
        await loadMessagesForThread(activeThreadIdRef.current).catch(() => undefined);
        throw err;
      }
    },
    [loadMessagesForThread, refreshRequestAndRunSurfaces],
  );

  const handleDecideRoutineSetup = useCallback(
    async (messageId: string, cardId: string, decision: 'allow_auto' | 'ask_first' | 'cancel') => {
      setMessages((prev) => prev.filter((m) => m.id !== messageId));
      try {
        await ailoraApi.decideRoutineSetup(cardId, decision);
        const [routineRes, goalsRes, reqRes] = await Promise.all([
          ailoraApi.listRoutines(),
          ailoraApi.listGoals(),
          ailoraApi.listRequests(),
        ]);
        setRoutines(routineRes.routines);
        setGoals(goalsRes.items);
        setRequests(reqRes.items);
      } catch {
        await loadMessagesForThread(activeThreadIdRef.current);
      }
    },
    [loadMessagesForThread],
  );

  const handleSelectTheme = useCallback((pref: ThemePreference) => {
    setThemePref(pref);
    // Do NOT trigger a nested startViewTransition here; AnimatedThemeToggler owns the single circular wipe.
    const resolved = applyClientTheme(pref, { animate: false });
    setResolvedTheme(resolved);
    void ailoraApi.patchSettings({ theme_id: resolved }).catch(() => undefined);
  }, []);

  const handleSelectThemeFromSlip = useCallback(
    (messageId: string, chosenThemeId: ThemeId) => {
      setMessages((prev) => prev.filter((m) => m.id !== messageId));
      setPresence((prev) => (prev === 'wait' ? 'idle' : prev));
      void ailoraApi
        .resolveCard(messageId, {
          status: 'approved',
          selected_value: chosenThemeId,
          selected_label: chosenThemeId,
        })
        .then(() => ailoraApi.listRequests())
        .then((r) => setRequests(r.items))
        .catch(() => undefined);
      handleSelectTheme(chosenThemeId);
    },
    [handleSelectTheme],
  );

  const handleDecideProposalSlip = useCallback(
    async (messageId: string, proposalId: string, decision: 'approve' | 'reject') => {
      setMessages((prev) => prev.filter((m) => m.id !== messageId));
      setPresence((prev) => (prev === 'wait' ? 'idle' : prev));
      try {
        await ailoraApi.decidePersonalityProposal(proposalId, decision);
        const [reqRes, docsRes] = await Promise.all([
          ailoraApi.listRequests().catch(() => null),
          ailoraApi.listIdentityDocs().catch(() => null),
        ]);
        if (reqRes) setRequests(reqRes.items);
        if (docsRes) setIdentityDocs(docsRes.items);
        await loadMessagesForThread(activeThreadIdRef.current, { clearStreamOnSettled: true });
      } catch (err) {
        showTransientNote(formatLocalizedError(err, locale));
        await loadMessagesForThread(activeThreadIdRef.current, { clearStreamOnSettled: true });
      }
    },
    [loadMessagesForThread, locale, showTransientNote],
  );

  const closeInspectRequest = useCallback(() => {
    const prevId = inspectRequestIdRef.current;
    if (prevId) {
      cancelCoalescedRefresh(`requestDetail:${prevId}`);
    }
    inspectRequestSeqRef.current += 1;
    inspectRequestIdRef.current = null;
    setInspectRequestDetail(null);
    setInspectRequestLoading(false);
  }, [cancelCoalescedRefresh]);

  const handleInspectRequest = useCallback(
    (requestId: string) => {
      const prevId = inspectRequestIdRef.current;
      if (prevId) {
        cancelCoalescedRefresh(`requestDetail:${prevId}`);
      }
      const seq = ++inspectRequestSeqRef.current;
      inspectRequestIdRef.current = requestId;
      setInspectRequestLoading(true);
      setInspectRequestDetail(null);
      void ailoraApi
        .getRequestDetail(requestId)
        .then((detail) => {
          if (inspectRequestIdRef.current === requestId && inspectRequestSeqRef.current === seq) {
            setInspectRequestDetail(detail);
          }
        })
        .catch(() => {
          if (inspectRequestIdRef.current === requestId && inspectRequestSeqRef.current === seq) {
            inspectRequestIdRef.current = null;
            inspectRequestSeqRef.current += 1;
            setInspectRequestLoading(false);
            showTransientNote(copy.common.requestOpenFailed);
          }
        })
        .finally(() => {
          if (inspectRequestIdRef.current === requestId && inspectRequestSeqRef.current === seq) {
            setInspectRequestLoading(false);
          }
        });
    },
    [cancelCoalescedRefresh, copy, showTransientNote],
  );

  const refreshBrowserSessions = useCallback(async () => {
    const result = await ailoraApi.listBrowserSessions().catch(() => null);
    if (!result || !Array.isArray(result.items)) return;
    setBrowserSessions(result.items);
    setInspectBrowserSession((prev) =>
      prev ? (result.items.find((item) => item.id === prev.id) ?? prev) : prev,
    );
  }, []);

  const refreshBrowserSiteStates = useCallback(async () => {
    try {
      const res = await ailoraApi.listBrowserSiteStates();
      setBrowserSiteStates(Array.isArray(res?.items) ? res.items : []);
    } catch {
      // ignore transient errors
    }
  }, []);

  const closeInspectBrowserSession = useCallback(() => {
    inspectBrowserSeqRef.current += 1;
    setInspectBrowserSession(null);
  }, []);

  const handleInspectBrowserSession = useCallback(
    (sessionId: string) => {
      const seq = ++inspectBrowserSeqRef.current;
      void refreshBrowserSiteStates();
      void ailoraApi
        .getBrowserSession(sessionId)
        .then((detail) => {
          if (inspectBrowserSeqRef.current === seq) {
            setInspectBrowserSession(detail.session);
          }
        })
        .catch(() => undefined);
    },
    [refreshBrowserSiteStates],
  );

  const browserSavedOrigins = useMemo(
    () => new Set(browserSiteStates.map((item) => item.origin)),
    [browserSiteStates],
  );

  const refreshBrowserWorkspace = useCallback(async () => {
    await Promise.all([
      refreshBrowserSessions(),
      refreshBrowserSiteStates(),
      refreshBrowserBridgeStatus(),
    ]);
  }, [refreshBrowserBridgeStatus, refreshBrowserSessions, refreshBrowserSiteStates]);

  const handleOpenBrowserUrl = useCallback(
    async (url: string): Promise<boolean> => {
      beginBrowserBusy();
      try {
        const res = await ailoraApi.openBrowserSession({ url });
        setBrowserSessions((prev) => [
          res.session,
          ...prev.filter((item) => item.id !== res.session.id),
        ]);
        setSelectedBrowserSessionId(res.session.id);
        await refreshBrowserWorkspace();
        return true;
      } catch (err) {
        showTransientNote(formatLocalizedError(err, locale));
        return false;
      } finally {
        endBrowserBusy();
      }
    },
    [beginBrowserBusy, endBrowserBusy, locale, refreshBrowserWorkspace, showTransientNote],
  );

  const handleOpenExtensionTabSession = useCallback(
    async (tabId: string): Promise<boolean> => {
      beginBrowserBusy();
      try {
        const res = await ailoraApi.openBrowserSession({
          provider: 'extension-tab',
          tab_id: tabId,
        });
        setBrowserSessions((prev) => [
          res.session,
          ...prev.filter((item) => item.id !== res.session.id),
        ]);
        setSelectedBrowserSessionId(res.session.id);
        await refreshBrowserWorkspace();
        return true;
      } catch (err) {
        showTransientNote(formatLocalizedError(err, locale));
        return false;
      } finally {
        endBrowserBusy();
      }
    },
    [beginBrowserBusy, endBrowserBusy, locale, refreshBrowserWorkspace, showTransientNote],
  );

  // Consume one-shot workspace hash deep links via wouter's `useHashLocation` (ADR-0114).
  // Scrubs the consumed hash so switching workspaces never snaps back, parses
  // `#collection?board=<id>` / `#collection?item=<id>`, and refreshes Mailbox/Browser data.
  useEffect(() => {
    if (authStatus !== 'paired') return;
    const raw = hashPath || '/';
    const qIdx = raw.indexOf('?');
    const pathPart = (qIdx >= 0 ? raw.slice(0, qIdx) : raw).toLowerCase();
    const params = qIdx >= 0 ? new URLSearchParams(raw.slice(qIdx + 1)) : null;

    let consumed = false;
    if (pathPart === '/watch') {
      setWorkspaceView('watch');
      consumed = true;
    } else if (pathPart === '/collection') {
      setWorkspaceView('collection');
      const boardId = params?.get('board')?.trim();
      const itemId = params?.get('item')?.trim();
      if (boardId) {
        setSelectedLibraryItemId(null);
        setActiveBoardId(boardId);
      } else if (itemId) {
        setActiveBoardId(null);
        setSelectedLibraryItemId(itemId);
      }
      consumed = true;
    } else if (pathPart === '/mailbox') {
      setWorkspaceView('mailbox');
      void refreshMailbox();
      consumed = true;
    } else if (pathPart === '/browser') {
      setWorkspaceView('browser');
      void refreshBrowserWorkspace();
      consumed = true;
    }

    if (consumed && typeof window !== 'undefined' && window.location.hash) {
      try {
        window.history.replaceState(
          null,
          '',
          `${window.location.pathname}${window.location.search}`,
        );
      } catch {
        // Ignore restricted history APIs in test environments.
      }
    }
  }, [authStatus, hashPath, refreshBrowserWorkspace, refreshMailbox]);

  const handleSaveBrowserSiteLogin = useCallback(
    async (sessionId: string) => {
      setBrowserSavingLogin(true);
      try {
        await ailoraApi.saveBrowserSiteLogin(sessionId);
        await refreshBrowserSiteStates();
        showTransientNote(copy.browserWorkspace.loginSavedToast);
      } catch (err) {
        showTransientNote(formatLocalizedError(err, locale));
      } finally {
        setBrowserSavingLogin(false);
      }
    },
    [copy.browserWorkspace.loginSavedToast, locale, refreshBrowserSiteStates, showTransientNote],
  );

  const handleDeleteBrowserSiteState = useCallback(
    async (id: string) => {
      try {
        await ailoraApi.deleteBrowserSiteState(id);
        await refreshBrowserSiteStates();
      } catch (err) {
        showTransientNote(formatLocalizedError(err, locale));
      }
    },
    [locale, refreshBrowserSiteStates, showTransientNote],
  );

  const handleBrowserSessionAction = useCallback(
    async (
      sessionId: string,
      action: 'takeover' | 'handback' | 'stop',
      options?: { readonly remember_login?: boolean | undefined },
    ) => {
      beginBrowserBusy();
      try {
        if (action === 'stop') {
          await ailoraApi.stopBrowserSession(sessionId);
        } else {
          const controlRes = await ailoraApi.browserSessionControl(sessionId, action, options);
          if (controlRes.saved_login_origin) {
            void refreshBrowserSiteStates();
          }
          if (controlRes.resumed_run) {
            showTransientNote(copy.browserWorkspace.resumedToast);
          }
        }
        const detail = await ailoraApi.getBrowserSession(sessionId).catch(() => null);
        if (detail) {
          setInspectBrowserSession((prev) => (prev?.id === sessionId ? detail.session : prev));
          setBrowserSessions((prev) =>
            prev.map((item) => (item.id === sessionId ? detail.session : item)),
          );
        }
        await Promise.all([
          refreshBrowserSessions(),
          loadMessagesForThread(activeThreadIdRef.current),
        ]);
      } catch (err) {
        showTransientNote(formatLocalizedError(err, locale));
      } finally {
        endBrowserBusy();
      }
    },
    [
      beginBrowserBusy,
      copy.browserWorkspace.resumedToast,
      endBrowserBusy,
      loadMessagesForThread,
      locale,
      refreshBrowserSessions,
      refreshBrowserSiteStates,
      showTransientNote,
    ],
  );

  const requestsRef = useRef(requests);
  requestsRef.current = requests;
  const threadsRef = useRef(threads);
  threadsRef.current = threads;
  const pendingApprovalHashTargetRef = useRef<{ readonly approvalId: string } | null>(null);

  const handleUseExtensionTabInChat = useCallback(
    (grant: { readonly tab_id: string; readonly origin: string; readonly title: string }) => {
      const label = (grant.title || grant.origin).trim();
      runCalmViewTransition(() => {
        setWorkspaceView('dialogue');
        setSplitDocked(false);
      });
      seedComposerIdempotent(copy.browserWorkspace.useExtensionTabWhisper(label), {
        skipViewSwitch: true,
      });
    },
    [copy.browserWorkspace, seedComposerIdempotent],
  );

  const focusRequestMessageInDialogue = useCallback(
    (threadId: string, messageId: string) => {
      runCalmViewTransition(() => {
        setWorkspaceView('dialogue');
        setSplitDocked(false);
        setCompanionPanelOpen(false);
      });
      if (threadId !== activeThreadIdRef.current) {
        setActiveThreadId(threadId);
        void loadMessagesForThread(threadId).then(() => {
          setHighlightedMessageId(messageId);
          setScrollTarget({ id: messageId, seq: Date.now() });
        });
      } else {
        setHighlightedMessageId(messageId);
        setScrollTarget({ id: messageId, seq: Date.now() });
      }
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
      highlightTimerRef.current = window.setTimeout(() => {
        setHighlightedMessageId(null);
        highlightTimerRef.current = null;
      }, 2600);
    },
    [loadMessagesForThread],
  );

  // Jump from CompanionPanel Requests tab or BrowserWorkspace banner -> dialogue message
  const handleJumpToRequestMessage = useCallback(
    (threadId: string, messageId: string) => {
      if (!threadsRef.current.some((t) => t.id === threadId)) {
        void Promise.all([ailoraApi.listThreads(true), ailoraApi.listRequests()])
          .then(([tRes, rRes]) => {
            setThreads(tRes.items);
            setRequests(rRes.items);
            if (tRes.items.some((t) => t.id === threadId)) {
              focusRequestMessageInDialogue(threadId, messageId);
              return;
            }
            runCalmViewTransition(() => {
              setWorkspaceView('dialogue');
              setSplitDocked(false);
              setCompanionTab('requests');
              setCompanionPanelOpen(true);
            });
            showTransientNote(copy.common.sideThreadClosed);
          })
          .catch(() => {
            runCalmViewTransition(() => {
              setWorkspaceView('dialogue');
              setSplitDocked(false);
              setCompanionTab('requests');
              setCompanionPanelOpen(true);
            });
            showTransientNote(copy.common.sideThreadClosed);
          });
        return;
      }
      focusRequestMessageInDialogue(threadId, messageId);
    },
    [copy.common.sideThreadClosed, focusRequestMessageInDialogue, showTransientNote],
  );

  // ADR-0108: Deep-link `#approvals` (from Chrome Side Panel `去 Ailora 确认 ↗`) directly to
  // the actionable approval card in Dialogue (falling back to the Requests drawer if needed).
  const navigateToPendingApproval = useCallback(
    async (targetApprovalId: string) => {
      const findExact = (list: readonly RequestEntry[]): RequestEntry | undefined =>
        targetApprovalId
          ? list.find(
              (item) =>
                item.status === 'pending' &&
                (item.approval_id === targetApprovalId || item.id === targetApprovalId),
            )
          : undefined;
      const findFallback = (list: readonly RequestEntry[]): RequestEntry | undefined => {
        const pending = list.filter((item) => item.status === 'pending');
        return pending.find((item) => item.connector === 'browser') ?? pending[0];
      };

      let match = targetApprovalId
        ? findExact(requestsRef.current)
        : findFallback(requestsRef.current);
      if (!match) {
        try {
          const fresh = await ailoraApi.listRequests();
          setRequests(fresh.items);
          match = findExact(fresh.items) ?? findFallback(fresh.items);
        } catch {
          match = findFallback(requestsRef.current);
        }
      }
      if (match?.thread_id && match?.message_id) {
        let knownThreads = threadsRef.current;
        if (!knownThreads.some((t) => t.id === match!.thread_id)) {
          try {
            const tRes = await ailoraApi.listThreads(true);
            setThreads(tRes.items);
            knownThreads = tRes.items;
          } catch {
            // Fall through to opening dialogue + requests drawer below.
          }
        }
        if (knownThreads.some((t) => t.id === match.thread_id)) {
          focusRequestMessageInDialogue(match.thread_id, match.message_id);
          return;
        }
      }
      runCalmViewTransition(() => {
        setWorkspaceView('dialogue');
        setSplitDocked(false);
        setCompanionTab('requests');
        setCompanionPanelOpen(true);
      });
    },
    [focusRequestMessageInDialogue],
  );

  const navigateToPendingApprovalRef = useRef(navigateToPendingApproval);
  navigateToPendingApprovalRef.current = navigateToPendingApproval;

  useEffect(() => {
    const consumeApprovalsHash = () => {
      const rawHash = window.location.hash || '';
      if (!/^#approvals(?:$|[/?&])/.test(rawHash)) return;
      const queryPart = rawHash.includes('?') ? rawHash.slice(rawHash.indexOf('?') + 1) : '';
      const approvalId = new URLSearchParams(queryPart).get('id')?.trim() ?? '';
      try {
        const nextUrl = `${window.location.pathname || '/'}${window.location.search || ''}`;
        window.history.replaceState({}, document.title, nextUrl);
      } catch {
        // ignore restricted history environments
      }
      if (deskHydrated && authStatus === 'paired') {
        void navigateToPendingApprovalRef.current(approvalId);
      } else {
        pendingApprovalHashTargetRef.current = { approvalId };
      }
    };
    consumeApprovalsHash();
    window.addEventListener('hashchange', consumeApprovalsHash);
    return () => {
      window.removeEventListener('hashchange', consumeApprovalsHash);
    };
  }, [authStatus, deskHydrated]);

  useEffect(() => {
    if (!deskHydrated || authStatus !== 'paired') return;
    const pendingTarget = pendingApprovalHashTargetRef.current;
    if (!pendingTarget) return;
    pendingApprovalHashTargetRef.current = null;
    void navigateToPendingApprovalRef.current(pendingTarget.approvalId);
  }, [authStatus, deskHydrated]);

  // Cite structured block or seed text from Watch / Collection directly into Composer (never auto-sends)
  const handleCiteToChat = useCallback(
    (seed: string | ComposerContextRef) => {
      if (workspaceView !== 'dialogue' && !splitDocked) {
        runCalmViewTransition(() => setWorkspaceView('dialogue'));
      }
      runComposerOp((handle) => handle.citeToChat(seed));
    },
    [runComposerOp, splitDocked, workspaceView],
  );

  // Memoized ChatStream callbacks so React.memo(ChatStream) never re-renders on composer/chrome updates.
  const handleClearScrollTarget = useCallback(() => setScrollTarget(null), []);
  const handleChatDecideCheckpoint = useCallback(
    (
      _messageId: string,
      checkpointId: string,
      decision: 'approved' | 'changes_requested' | 'rejected',
      comment?: string,
    ) => handleDecideCheckpoint(checkpointId, decision, comment),
    [handleDecideCheckpoint],
  );
  const handleChatDismissApproval = useCallback(
    (_messageId: string, approvalId: string) => handleDismissApproval(approvalId),
    [handleDismissApproval],
  );
  const handleChatReissueApproval = useCallback(
    (_messageId: string, approvalId: string) => handleReissueApproval(approvalId),
    [handleReissueApproval],
  );
  const handleChatOpenBoard = useCallback((boardId: string) => {
    setSelectedLibraryItemId(null);
    setActiveBoardId(boardId);
    runCalmViewTransition(() => setWorkspaceView('collection'));
  }, []);
  const handleChatReplyToMessage = useCallback(
    (quote: MessageQuote) => {
      runComposerOp((handle) => handle.setReplyQuote(quote));
    },
    [runComposerOp],
  );
  const handleChatOpenReceipt = useCallback((messageId: string) => {
    setReceiptMessageId(messageId);
  }, []);
  const handleChatBrowserSessionAction = useCallback(
    (sessionId: string, action: 'takeover' | 'handback' | 'stop') => {
      void handleBrowserSessionAction(sessionId, action);
    },
    [handleBrowserSessionAction],
  );
  const handleNotifyFromComposer = useCallback(
    (msg: string, action?: { readonly label: string; readonly onAction: () => void }) =>
      showTransientNote(msg, action),
    [showTransientNote],
  );

  // Pinned boards on top Bookmark Ribbon
  const pinnedBoards = useMemo(
    () =>
      boards
        .filter((b) => Boolean(b.pinned_to_rail) && !b.archived_to_home_at)
        .sort((a, b) => a.sort_order - b.sort_order),
    [boards],
  );

  const goalRunIds = useMemo(
    () =>
      (runs ?? [])
        .filter((run) => typeof run.goal_id === 'string' && run.goal_id.length > 0)
        .map((run) => run.id),
    [runs],
  );

  // Compute live 7-state living presence smoothly
  const hasVisibleWaitSlip = useMemo(
    () =>
      messages.some((m) => {
        if (m.role !== 'card') return false;
        try {
          const p = JSON.parse(m.content_json) as {
            kind?: string;
            blocks_presence?: boolean;
            status?: string;
            expires_at?: string;
          };
          if (p.kind === 'checkpoint') return p.status === 'pending' || !p.status;
          if (p.status && p.status !== 'pending') return false;
          if (p.expires_at && Date.parse(p.expires_at) <= Date.now()) return false;
          return p.kind === 'approval' || p.blocks_presence === true;
        } catch {
          return false;
        }
      }),
    [messages],
  );

  const effectivePresence: PresenceState = useMemo(() => {
    if (presence === 'wait' || hasVisibleWaitSlip) return 'wait';
    if (isStreamingActiveThread || hasActiveRun || presence === 'working') return 'working';
    if (activeSends > 0 || presence === 'thinking') return 'thinking';
    if (presence === 'done') return 'done';
    if (composerListening || presence === 'listening') return 'listening';
    return 'idle';
  }, [
    activeSends,
    composerListening,
    hasActiveRun,
    hasVisibleWaitSlip,
    isStreamingActiveThread,
    presence,
  ]);

  const effectiveProgress: ProgressState = useMemo(() => {
    if (progress !== 'idle') return progress;
    if (hasVisibleWaitSlip) return 'awaiting_user';
    return 'idle';
  }, [hasVisibleWaitSlip, progress]);

  const chromePresence: PresenceState = useMemo(() => {
    switch (effectiveProgress) {
      case 'working':
        return 'working';
      case 'checking':
        return 'thinking';
      case 'awaiting_user':
      case 'needs_attention':
        return 'wait';
      default:
        return effectivePresence;
    }
  }, [effectivePresence, effectiveProgress]);

  const updateSplitPct = useCallback((pct: number) => {
    const clamped = Math.min(68, Math.max(32, Math.round(pct * 10) / 10));
    setSplitLeftPct(clamped);
    try {
      window.localStorage.setItem(SPLIT_LEFT_STORAGE_KEY, String(clamped));
    } catch {
      // ignore
    }
  }, []);

  const startSplitResize = useCallback(
    (evt: React.PointerEvent<HTMLDivElement>) => {
      evt.preventDefault();
      setIsResizingSplit(true);
      const onMove = (moveEvt: PointerEvent) => {
        const container = workspaceContainerRef.current;
        if (!container) return;
        const rect = container.getBoundingClientRect();
        if (rect.width <= 0) return;
        const pct = ((moveEvt.clientX - rect.left) / rect.width) * 100;
        updateSplitPct(pct);
      };
      const onUp = () => {
        setIsResizingSplit(false);
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    },
    [updateSplitPct],
  );

  const onSplitKeyDown = useCallback(
    (evt: React.KeyboardEvent<HTMLDivElement>) => {
      const delta = evt.shiftKey ? 5 : 2;
      let next: number | null = null;
      if (evt.key === 'ArrowLeft') next = splitLeftPct - delta;
      else if (evt.key === 'ArrowRight') next = splitLeftPct + delta;
      else if (evt.key === 'Home') next = 32;
      else if (evt.key === 'End') next = 68;
      if (next === null) return;
      evt.preventDefault();
      updateSplitPct(next);
    },
    [splitLeftPct, updateSplitPct],
  );

  const firstMessageCreatedAt = messages[0]?.created_at;
  const chapterDate = useMemo(
    () => firstMessageCreatedAt ?? new Date().toISOString(),
    [firstMessageCreatedAt],
  );
  const isSplit = splitDocked && isDesktopViewport && workspaceView !== 'dialogue';
  const showDialoguePane = workspaceView === 'dialogue' || isSplit;
  showDialoguePaneRef.current = showDialoguePane;
  const openDocRecord = useMemo(
    () => (openDocKey ? (identityDocs.find((d) => d.doc_key === openDocKey) ?? null) : null),
    [identityDocs, openDocKey],
  );

  if (authStatus === 'checking') {
    return <div className="desk-stage flex items-center justify-center" />;
  }

  if (authStatus === 'unpaired' || authStatus === 'onboarding_model') {
    return (
      <div className="desk-stage">
        <SurfaceBoundary
          loadingLabel={copy.surfaceLoadingLabel}
          errorLabel={copy.surfaceLoadFailed}
          reloadLabel={copy.surfaceReloadBtn}
        >
          <OnboardingHero
            locale={locale}
            canBootstrap={canBootstrap}
            initialStep={authStatus === 'onboarding_model' ? 'model' : 'hero'}
            prefillInviteId={pairPrefill.inviteId || undefined}
            prefillSecret={pairPrefill.secret || undefined}
            errorText={authError}
            onBootstrapComplete={handleBootstrapComplete}
            onRedeemInvite={handleRedeemInvite}
            onQuickModelSetup={handleQuickModelSetup}
            onTestModelConnection={handleTestOnboardingModel}
            onEnterDeskAfterModel={handleEnterDeskAfterModel}
          />
        </SurfaceBoundary>
      </div>
    );
  }

  return (
    <AiloraMotionProvider intensity={uiPrefs.motion_intensity}>
      <div
        className="desk-stage"
        data-split={isSplit ? 'true' : 'false'}
        data-immersive-app={
          workspaceView === 'collection' && immersiveAppStage ? 'true' : undefined
        }
        data-immersive-chrome-hidden={
          workspaceView === 'collection' && immersiveAppStage
            ? immersiveChromeHidden
              ? 'true'
              : 'false'
            : undefined
        }
        style={
          isSplit
            ? ({
                '--ailora-split-left': `${splitLeftPct}%`,
                '--ailora-split-left-vw': `${splitLeftPct}vw`,
              } as React.CSSProperties)
            : undefined
        }
      >
        <a href="#ailoraComposer" className="skip-link">
          {copy.skipToComposer}
        </a>

        {/* Floating Top-Center Living Companion + Pure-Icon Bookmark Ribbon + Top-Right Controls */}
        {!immersiveChromeHidden ? (
          <TopCompanionBar
            copy={copy}
            displayName={displayName}
            presence={chromePresence}
            progress={effectiveProgress}
            liveVideoEnabled={liveVideoEnabled}
            presetId={presetId}
            avatarConfig={avatarConfig}
            ribbonOpen={ribbonOpen}
            mobileBranchSheetOpen={mobileBranchSheetOpen}
            onMobileBranchSheetOpenChange={setMobileBranchSheetOpen}
            companionPanelOpen={companionPanelOpen}
            workspaceView={workspaceView}
            activeBoardId={activeBoardId}
            threads={threads}
            activeThreadId={activeThreadId}
            pinnedBoards={pinnedBoards}
            onClickCompanion={handleClickCompanion}
            onFoldRibbon={() => setRibbonOpen(false)}
            onClickDialogueIcon={() => {
              setSplitDocked(false);
              setActiveBoardId(null);
              setSelectedLibraryItemId(null);
              if (
                typeof window !== 'undefined' &&
                window.matchMedia?.('(max-width:639px)').matches
              ) {
                setRibbonOpen(false);
              }
              runCalmViewTransition(() => setWorkspaceView('dialogue'));
            }}
            onOpenWatch={() => {
              setActiveBoardId(null);
              setSelectedLibraryItemId(null);
              if (
                typeof window !== 'undefined' &&
                window.matchMedia?.('(max-width:639px)').matches
              ) {
                setRibbonOpen(false);
              }
              runCalmViewTransition(() => setWorkspaceView('watch'));
            }}
            onOpenCollection={() => {
              setActiveBoardId(null);
              setSelectedLibraryItemId(null);
              if (
                typeof window !== 'undefined' &&
                window.matchMedia?.('(max-width:639px)').matches
              ) {
                setRibbonOpen(false);
              }
              runCalmViewTransition(() => setWorkspaceView('collection'));
            }}
            onOpenMailbox={() => {
              setSplitDocked(false);
              setActiveBoardId(null);
              setSelectedLibraryItemId(null);
              if (
                typeof window !== 'undefined' &&
                window.matchMedia?.('(max-width:639px)').matches
              ) {
                setRibbonOpen(false);
              }
              runCalmViewTransition(() => setWorkspaceView('mailbox'));
              void refreshMailbox();
            }}
            mailboxUnreadCount={mailboxData?.summary.unhandled_count ?? 0}
            onOpenBrowser={() => {
              setSplitDocked(false);
              setActiveBoardId(null);
              setSelectedLibraryItemId(null);
              if (
                typeof window !== 'undefined' &&
                window.matchMedia?.('(max-width:639px)').matches
              ) {
                setRibbonOpen(false);
              }
              runCalmViewTransition(() => setWorkspaceView('browser'));
              void refreshBrowserWorkspace();
            }}
            browserActiveCount={
              browserSessions.filter((s) => s.state !== 'closed' && s.provider !== 'extension-tab')
                .length
            }
            browserNeedsTakeover={browserSessions.some(
              (s) =>
                s.provider !== 'extension-tab' &&
                (s.state === 'paused' || s.state === 'user_takeover'),
            )}
            onOpenBoard={(boardId) => {
              setSelectedLibraryItemId(null);
              setActiveBoardId(boardId);
              runCalmViewTransition(() => setWorkspaceView('collection'));
            }}
            onWhisperCreateApp={() => seedComposerIdempotent(copy.whisperCreateApp)}
            onOpenSearch={() => setSearchOpen(true)}
            onOpenSettings={handleOpenSettings}
            onSelectThread={handleSelectThread}
            onCreateBranch={handleCreateBranch}
            onRenameBranch={handleRenameBranch}
            onTogglePinBranch={handleTogglePinBranch}
            onToggleArchiveBranch={handleToggleArchiveBranch}
            onDeleteBranch={handleDeleteBranch}
          />
        ) : null}

        {/* Non-Pushing Floating Left Companion Panel */}
        <CompanionPanel
          open={companionPanelOpen}
          activeTab={companionTab}
          displayName={displayName}
          presence={chromePresence}
          progress={effectiveProgress}
          liveVideoEnabled={liveVideoEnabled}
          presetId={presetId}
          avatarConfig={avatarConfig}
          copy={copy}
          locale={locale}
          timezone={userState.timezone}
          routines={routines}
          runs={runs}
          liveActivityByRunId={liveActivityByRunId}
          requests={requests}
          capsuleItems={capsuleItems}
          digestItems={digestItems}
          threadAlerts={Object.values(threadAlertsById)
            .filter((alert) => {
              const match = threads.find((tr) => tr.id === alert.threadId);
              return Boolean(match && (match.kind === 'main' || match.kind === 'branch'));
            })
            .map((alert) => {
              const match = threads.find((tr) => tr.id === alert.threadId)!;
              return {
                ...alert,
                threadTitle: match.title || (match.kind === 'main' ? copy.branchMain : ''),
              };
            })
            .filter((alert) => alert.threadTitle.length > 0)}
          onDismissThreadAlert={(targetThreadId) => {
            setThreadAlertsById((prev) => {
              if (!(targetThreadId in prev)) return prev;
              const next = { ...prev };
              delete next[targetThreadId];
              return next;
            });
          }}
          onOpenThreadAlert={(targetThreadId) => {
            setThreadAlertsById((prev) => {
              if (!(targetThreadId in prev)) return prev;
              const next = { ...prev };
              delete next[targetThreadId];
              return next;
            });
            setWorkspaceView('dialogue');
            setActiveThreadId(targetThreadId);
            void loadMessagesForThread(targetThreadId);
          }}
          identityDocs={identityDocs}
          receiptEntry={showReceiptEntry ? latestReceiptEntry : null}
          onOpenReceipt={
            showReceiptEntry ? (messageId) => setReceiptMessageId(messageId) : undefined
          }
          showBrowserTab={false}
          browserSessions={browserSessions.filter((s) => s.provider !== 'extension-tab')}
          onChangeTab={setCompanionTab}
          onClose={() =>
            runCalmViewTransition(() => {
              setCompanionPanelOpen(false);
              setRibbonOpen(false);
            })
          }
          onDismissAttention={handleDismissAttention}
          onDismissReminder={handleDismissReminder}
          onDismissAllReminders={handleDismissAllReminders}
          onWhisperEditPortrait={() => seedComposerIdempotent(copy.whisperEditPortrait)}
          onRestoreDefaultAvatar={async () => {
            const updated = await ailoraApi.patchCharacter({ restore_default_avatar: true });
            setAvatarConfig(updated.character.avatar);
          }}
          onInspectRun={handleInspectRun}
          onInspectRoutine={handleInspectRoutine}
          onInspectRequest={handleInspectRequest}
          onInspectBrowserSession={handleInspectBrowserSession}
          onOpenIdentityDoc={(docKey) => setOpenDocKey(docKey)}
        />

        {/* Main Stage (Single-column by default; draggable side-by-side split on wide desktops only) */}
        <div
          ref={workspaceContainerRef}
          className="desk-workspace"
          data-split={isSplit ? 'true' : 'false'}
          data-companion-open={companionPanelOpen ? 'true' : 'false'}
          data-resizing={isResizingSplit ? 'true' : undefined}
          style={
            isSplit
              ? ({ '--ailora-split-left': `${splitLeftPct}%` } as React.CSSProperties)
              : undefined
          }
        >
          {showDialoguePane ? (
            <main
              className="desk-dialogue-pane"
              data-ribbon-open={ribbonOpen ? 'true' : 'false'}
              data-compact-top={
                companionPanelOpen || workspaceView !== 'dialogue' ? 'true' : 'false'
              }
              onDragOver={(e) => {
                if (e.dataTransfer.types.includes('Files')) e.preventDefault();
              }}
              onDrop={(e) => {
                if (e.dataTransfer.files?.length) {
                  e.preventDefault();
                  void composerIslandRef.current?.stageFiles(e.dataTransfer.files);
                }
              }}
            >
              <div className="chat-top-fade" aria-hidden="true" />
              <div className="desk-dialogue-column">
                <ChatStream
                  threadId={activeThreadId}
                  messages={messages}
                  turnError={turnError}
                  copy={copy}
                  locale={locale}
                  timezone={userState.timezone}
                  chapterDate={chapterDate}
                  highlightedMessageId={highlightedMessageId}
                  scrollTarget={scrollTarget}
                  onScrollTargetHandled={handleClearScrollTarget}
                  onResolveChoice={handleResolveChoice}
                  onSubmitDeclarativeAnswer={handleSubmitDeclarativeAnswer}
                  onApproveSlip={handleApproveSlip}
                  onDecideCheckpoint={handleChatDecideCheckpoint}
                  onDismissApproval={handleChatDismissApproval}
                  onReissueApproval={handleChatReissueApproval}
                  onDecideRoutineSetup={handleDecideRoutineSetup}
                  onDecidePluginCard={handleDecidePluginCard}
                  onResolveSetupCard={handleResolveSetupCard}
                  onSetupStateChanged={handleSetupStateChanged}
                  onSelectThemeFromSlip={handleSelectThemeFromSlip}
                  onDecideProposalSlip={handleDecideProposalSlip}
                  onOpenAttachment={openLibraryItemOrBoard}
                  onOpenBoard={handleChatOpenBoard}
                  onReplyToMessage={handleChatReplyToMessage}
                  onEditUserMessage={handleEditUserMessage}
                  onRetryLastTurn={handleRetryLastTurn}
                  onRetryOutboxMessage={handleRetryOutboxMessage}
                  onEditOutboxMessage={handleEditOutboxMessage}
                  onDiscardOutboxMessage={handleDiscardOutboxMessage}
                  onOpenReceipt={showReceiptEntry ? handleChatOpenReceipt : undefined}
                  onInspectBrowserSession={handleInspectBrowserSession}
                  onBrowserSessionAction={handleChatBrowserSessionAction}
                />

                <ComposerIsland
                  ref={composerIslandRef}
                  copy={copy}
                  locale={locale}
                  activeThreadId={activeThreadId}
                  transientNote={transientNote}
                  transientAction={transientAction}
                  connectionNotice={connectionNotice}
                  presence={chromePresence}
                  progress={effectiveProgress}
                  mentionBoards={boards}
                  mentionItems={libraryItems}
                  draftSnapshotRef={composerDraftRef}
                  onMounted={handleComposerMounted}
                  onListeningChange={setComposerListening}
                  onLibraryItemUploaded={handleLibraryItemUploadedFromComposer}
                  onAttachmentStaged={handleAttachmentStagedFromComposer}
                  onNotifyError={handleNotifyFromComposer}
                  onOpenVoiceSettings={handleOpenVoiceSettings}
                  streaming={isStreamingActiveThread}
                  onStop={handleStopActiveStream}
                  onSubmitDraft={handleSubmitComposerDraft}
                />
              </div>
            </main>
          ) : null}

          {isSplit ? (
            <div
              role="separator"
              tabIndex={0}
              aria-orientation="vertical"
              aria-label={copy.navDockSplit}
              aria-valuemin={32}
              aria-valuemax={68}
              aria-valuenow={Math.round(splitLeftPct)}
              onPointerDown={startSplitResize}
              onKeyDown={onSplitKeyDown}
              className="split-resizer"
            />
          ) : null}

          {workspaceView === 'watch' ? (
            <SurfaceBoundary
              loadingLabel={copy.surfaceLoadingLabel}
              errorLabel={copy.surfaceLoadFailed}
              reloadLabel={copy.surfaceReloadBtn}
            >
              <WatchWorkspace
                copy={copy}
                locale={locale}
                timezone={userState.timezone}
                externalProfiles={externalProfiles}
                docked={isSplit}
                allowDockSplit={isDesktopViewport}
                goals={goals}
                routines={routines}
                runs={runs}
                loading={!deskHydrated}
                focusGoal={watchFocusRequest}
                onFocusConsumed={() => setWatchFocusRequest(null)}
                onToggleDock={() => runCalmViewTransition(() => setSplitDocked((v) => !v))}
                onDiscussInChat={handleCiteToChat}
                onSelectStarterCategory={handleSelectWatchStarter}
                onCreateGoal={async (input) => {
                  const created = await ailoraApi.createGoal({
                    thread_id: activeThreadId,
                    ...input,
                  });
                  setGoals((prev) => [created, ...prev]);
                }}
                onPatchGoal={async (id, input) => {
                  const updated = await ailoraApi.patchGoal(id, input);
                  setGoals((prev) => prev.map((g) => (g.id === id ? updated : g)));
                  if (input.status !== undefined) {
                    void ailoraApi
                      .listRoutines()
                      .then((r) => setRoutines(r.routines))
                      .catch(() => undefined);
                    if ((updated.closed_routine_ids?.length ?? 0) > 0) {
                      showTransientNote(copy.goalRoutinesClosedNote);
                    } else if ((updated.reopened_routine_ids?.length ?? 0) > 0) {
                      showTransientNote(copy.goalRoutinesReopenedNote);
                    }
                  }
                }}
                onDeleteGoal={async (id) => {
                  const res = await ailoraApi.deleteGoal(id);
                  setGoals((prev) => prev.filter((g) => g.id !== id && g.parent_id !== id));
                  void ailoraApi
                    .listRoutines()
                    .then((r) => setRoutines(r.routines))
                    .catch(() => undefined);
                  if ((res.deleted_routine_titles?.length ?? 0) > 0) {
                    showTransientNote(copy.goalDeletedRoutinesNote);
                  }
                }}
                onCreateRoutine={async (input) => {
                  const created = await ailoraApi.createRoutine(input);
                  setRoutines((prev) => [created, ...prev]);
                }}
                onInspectRoutine={handleInspectRoutine}
                onInspectRun={handleInspectRun}
                onLibraryChanged={async () => {
                  const lib = await ailoraApi.listLibrary();
                  setLibraryItems(lib.items);
                }}
              />
            </SurfaceBoundary>
          ) : null}

          {workspaceView === 'mailbox' ? (
            <SurfaceBoundary
              loadingLabel={copy.surfaceLoadingLabel}
              errorLabel={copy.surfaceLoadFailed}
              reloadLabel={copy.surfaceReloadBtn}
            >
              <MailboxWorkspace
                copy={copy}
                locale={locale}
                timezone={userState.timezone}
                docked={isSplit}
                mailbox={mailboxData}
                loading={mailboxLoading}
                error={mailboxError}
                onRefresh={refreshMailbox}
                onOpenSettings={() => handleOpenSettingsTab('security')}
                onSetupInChat={() => {
                  setSplitDocked(false);
                  runCalmViewTransition(() => setWorkspaceView('dialogue'));
                  seedComposerIdempotent(copy.mailbox.setupInChatWhisper);
                }}
                onOpenThread={(threadId) => {
                  setSplitDocked(false);
                  runCalmViewTransition(() => setWorkspaceView('dialogue'));
                  handleSelectThread(threadId);
                }}
                onOpenInboundBranch={async (inboundId) => {
                  const res = await ailoraApi.openMailboxInboundBranch(inboundId);
                  const [tRes] = await Promise.all([
                    ailoraApi.listThreads(true).catch(() => null),
                    refreshMailbox().catch(() => undefined),
                  ]);
                  if (tRes?.items) {
                    setThreads(tRes.items);
                  }
                  setSplitDocked(false);
                  runCalmViewTransition(() => setWorkspaceView('dialogue'));
                  handleSelectThread(res.thread_id);
                }}
                onDeleteEmails={async (kind, ids) => {
                  try {
                    if (kind === 'inbound') {
                      if (ids.length === 1) {
                        await ailoraApi.deleteMailboxInbound(ids[0]!);
                      } else {
                        await ailoraApi.batchDeleteMailboxInbound(ids);
                      }
                    } else if (ids.length === 1) {
                      await ailoraApi.deleteMailboxOutbound(ids[0]!);
                    } else {
                      await ailoraApi.batchDeleteMailboxOutbound(ids);
                    }
                  } catch (err) {
                    const status =
                      err && typeof err === 'object' && 'status' in err
                        ? (err as { status?: unknown }).status
                        : undefined;
                    if (status !== 404) throw err;
                  } finally {
                    await refreshMailbox().catch(() => undefined);
                  }
                }}
              />
            </SurfaceBoundary>
          ) : null}

          {workspaceView === 'browser' ? (
            <SurfaceBoundary
              loadingLabel={copy.surfaceLoadingLabel}
              errorLabel={copy.surfaceLoadFailed}
              reloadLabel={copy.surfaceReloadBtn}
            >
              <BrowserWorkspace
                copy={copy}
                locale={locale}
                docked={isSplit}
                sessions={browserSessions}
                selectedSessionId={selectedBrowserSessionId}
                siteStates={browserSiteStates}
                bridgeStatus={browserBridgeStatus}
                pendingBrowserRequests={requests.filter(
                  (item) => item.status === 'pending' && item.connector === 'browser',
                )}
                busy={browserSessionBusy}
                onSelectSession={setSelectedBrowserSessionId}
                onOpenUrl={handleOpenBrowserUrl}
                onOpenExtensionTab={handleOpenExtensionTabSession}
                onUseExtensionTabInChat={handleUseExtensionTabInChat}
                onJumpToRequest={handleJumpToRequestMessage}
                onSessionAction={handleBrowserSessionAction}
                onSaveLogin={handleSaveBrowserSiteLogin}
                onDeleteSiteState={handleDeleteBrowserSiteState}
                onCreateBridgePair={async () => {
                  try {
                    const pair = await ailoraApi.createBrowserBridgePair(
                      copy.browserWorkspace.tabLocalChrome,
                    );
                    await refreshBrowserBridgeStatus();
                    return pair;
                  } catch (err) {
                    showTransientNote(formatLocalizedError(err, locale));
                    return null;
                  }
                }}
                onRevokeBridgeToken={async (id) => {
                  try {
                    await ailoraApi.revokeBrowserBridgeToken(id);
                    await refreshBrowserBridgeStatus();
                    return true;
                  } catch (err) {
                    showTransientNote(formatLocalizedError(err, locale));
                    return false;
                  }
                }}
                onRefresh={refreshBrowserWorkspace}
                onRefreshBridge={refreshBrowserBridgeStatus}
              />
            </SurfaceBoundary>
          ) : null}

          {workspaceView === 'collection' ? (
            <SurfaceBoundary
              loadingLabel={copy.surfaceLoadingLabel}
              errorLabel={copy.surfaceLoadFailed}
              reloadLabel={copy.surfaceReloadBtn}
            >
              <CollectionWorkspace
                copy={copy}
                locale={locale}
                timezone={userState.timezone}
                resolvedTheme={resolvedTheme}
                docked={isSplit}
                allowDockSplit={isDesktopViewport}
                boards={boards}
                libraryItems={libraryItems}
                loading={!deskHydrated}
                goalRunIds={goalRunIds}
                trash={libraryTrash}
                selectedBoardId={activeBoardId}
                selectedItemId={selectedLibraryItemId}
                onSelectBoard={setActiveBoardId}
                onSelectItem={setSelectedLibraryItemId}
                onImmersiveStageChange={setImmersiveAppStage}
                onToggleDock={() => runCalmViewTransition(() => setSplitDocked((v) => !v))}
                onCiteToChat={handleCiteToChat}
                onEditAppInChat={(title) =>
                  seedComposerIdempotent(
                    `${copy.editAppInChatPrefix}${title}${copy.common.editAppInChatSuffix}`,
                  )
                }
                onUploadFile={handleUploadFile}
                onLoadTrash={async () => {
                  const tr = await ailoraApi.listLibraryTrash();
                  setLibraryTrash(tr);
                }}
                onRestoreLibraryItem={async (id) => {
                  const restored = await ailoraApi.restoreLibraryItem(id);
                  setLibraryItems((prev) => [
                    restored,
                    ...prev.filter((x) => x.id !== restored.id),
                  ]);
                  const [tr, br] = await Promise.all([
                    ailoraApi.listLibraryTrash(),
                    ailoraApi.listBoards(),
                  ]);
                  setLibraryTrash(tr);
                  setBoards(br.items);
                  showTransientNote(copy.collectionTrashRestored);
                }}
                onRestoreBoard={async (id) => {
                  const restored = await ailoraApi.restoreBoard(id);
                  setBoards((prev) => [restored, ...prev.filter((b) => b.id !== restored.id)]);
                  const [tr, lib] = await Promise.all([
                    ailoraApi.listLibraryTrash(),
                    ailoraApi.listLibrary(),
                  ]);
                  setLibraryTrash(tr);
                  setLibraryItems(lib.items);
                  showTransientNote(copy.collectionTrashRestored);
                }}
                onPermanentDeleteLibraryItem={async (id) => {
                  await ailoraApi.deleteLibraryItem(id, { permanent: true });
                  const tr = await ailoraApi.listLibraryTrash();
                  setLibraryTrash(tr);
                }}
                onPermanentDeleteBoard={async (id) => {
                  await ailoraApi.deleteBoard(id, { permanent: true });
                  const tr = await ailoraApi.listLibraryTrash();
                  setLibraryTrash(tr);
                }}
                onEmptyTrash={async () => {
                  await ailoraApi.emptyLibraryTrash();
                  const tr = await ailoraApi.listLibraryTrash();
                  setLibraryTrash(tr);
                }}
                onUpdateLibraryItem={async (id, input) => {
                  const updated = await ailoraApi.updateLibraryItem(id, input);
                  setLibraryItems((prev) => prev.map((x) => (x.id === id ? updated : x)));
                }}
                onLibraryItemSynced={(item) => {
                  setLibraryItems((prev) => prev.map((x) => (x.id === item.id ? item : x)));
                }}
                onDeleteLibraryItem={async (id) => {
                  await ailoraApi.deleteLibraryItem(id);
                  const removedBoardIds = new Set(
                    boards.filter((b) => b.entry_library_item_id === id).map((b) => b.id),
                  );
                  setLibraryItems((prev) => prev.filter((x) => x.id !== id));
                  if (removedBoardIds.size > 0) {
                    setBoards((prev) => prev.filter((b) => !removedBoardIds.has(b.id)));
                    if (activeBoardId && removedBoardIds.has(activeBoardId)) setActiveBoardId(null);
                  }
                  if (selectedLibraryItemId === id) setSelectedLibraryItemId(null);
                  void ailoraApi
                    .listLibraryTrash()
                    .then((tr) => setLibraryTrash(tr))
                    .catch(() => undefined);
                  showTransientNote(copy.collectionMovedToTrash, {
                    label: copy.collectionUndoBtn,
                    onAction: () => {
                      void ailoraApi
                        .restoreLibraryItem(id)
                        .then(async (restored) => {
                          setLibraryItems((prev) => [
                            restored,
                            ...prev.filter((x) => x.id !== restored.id),
                          ]);
                          const [tr, br] = await Promise.all([
                            ailoraApi.listLibraryTrash(),
                            ailoraApi.listBoards(),
                          ]);
                          setLibraryTrash(tr);
                          setBoards(br.items);
                          showTransientNote(copy.collectionTrashRestored);
                        })
                        .catch(() => undefined);
                    },
                  });
                }}
                onPatchBoard={async (id, input) => {
                  const updated = await ailoraApi.patchBoard(id, input);
                  setBoards((prev) => prev.map((b) => (b.id === id ? updated : b)));
                  if (input.title && updated.entry_library_item_id) {
                    setLibraryItems((prev) =>
                      prev.map((x) =>
                        x.id === updated.entry_library_item_id ? { ...x, title: updated.title } : x,
                      ),
                    );
                  }
                }}
                onReorderBoards={async (orderedIds) => {
                  const res = await ailoraApi.reorderBoards(orderedIds);
                  setBoards(res.items);
                }}
                onDeleteBoard={async (id) => {
                  const target = boards.find((b) => b.id === id);
                  const res = await ailoraApi.deleteBoard(id);
                  const removedLibIds = new Set<string>(res.deleted_library_item_ids ?? []);
                  if (res.deleted_library_item_id) removedLibIds.add(res.deleted_library_item_id);
                  if (target?.entry_library_item_id)
                    removedLibIds.add(target.entry_library_item_id);
                  setBoards((prev) => prev.filter((b) => b.id !== id));
                  if (removedLibIds.size > 0) {
                    setLibraryItems((prev) => prev.filter((x) => !removedLibIds.has(x.id)));
                    if (selectedLibraryItemId && removedLibIds.has(selectedLibraryItemId)) {
                      setSelectedLibraryItemId(null);
                    }
                  }
                  if (activeBoardId === id) setActiveBoardId(null);
                  void ailoraApi
                    .listLibraryTrash()
                    .then((tr) => setLibraryTrash(tr))
                    .catch(() => undefined);
                  showTransientNote(copy.collectionMovedToTrash, {
                    label: copy.collectionUndoBtn,
                    onAction: () => {
                      void ailoraApi
                        .restoreBoard(id)
                        .then(async (restored) => {
                          setBoards((prev) => [
                            restored,
                            ...prev.filter((b) => b.id !== restored.id),
                          ]);
                          const [tr, lib] = await Promise.all([
                            ailoraApi.listLibraryTrash(),
                            ailoraApi.listLibrary(),
                          ]);
                          setLibraryTrash(tr);
                          setLibraryItems(lib.items);
                          showTransientNote(copy.collectionTrashRestored);
                        })
                        .catch(() => undefined);
                    },
                  });
                }}
                onPromoteLibraryToBoard={async (itemId) => {
                  const board = await ailoraApi.promoteLibraryItemToBoard(itemId);
                  setBoards((prev) => {
                    const exists = prev.some((b) => b.id === board.id);
                    return exists
                      ? prev.map((b) => (b.id === board.id ? board : b))
                      : [board, ...prev];
                  });
                  setSelectedLibraryItemId(null);
                  setActiveBoardId(board.id);
                }}
                filesTreeRequest={filesTreeRequest}
                onBulkTrash={async ({ boardIds, libraryItemIds }) => {
                  const res = await ailoraApi.bulkLibrary({
                    action: 'trash',
                    board_ids: [...boardIds],
                    library_item_ids: [...libraryItemIds],
                  });
                  const [br, lib, tr] = await Promise.all([
                    ailoraApi.listBoards(),
                    ailoraApi.listLibrary(),
                    ailoraApi.listLibraryTrash(),
                  ]);
                  setBoards(br.items);
                  setLibraryItems(lib.items);
                  setLibraryTrash(tr);
                  if (activeBoardId && boardIds.includes(activeBoardId)) setActiveBoardId(null);
                  if (selectedLibraryItemId && libraryItemIds.includes(selectedLibraryItemId)) {
                    setSelectedLibraryItemId(null);
                  }
                  const suffix =
                    res.failed > 0
                      ? copy.common.bulkFailedSuffixTemplate.replace('{failed}', String(res.failed))
                      : '';
                  showTransientNote(`${copy.collectionBulkTrashDone}${suffix}`);
                }}
                onBulkRestore={async ({ boardIds, libraryItemIds }) => {
                  const res = await ailoraApi.bulkLibrary({
                    action: 'restore',
                    board_ids: [...boardIds],
                    library_item_ids: [...libraryItemIds],
                  });
                  const [br, lib, tr] = await Promise.all([
                    ailoraApi.listBoards(),
                    ailoraApi.listLibrary(),
                    ailoraApi.listLibraryTrash(),
                  ]);
                  setBoards(br.items);
                  setLibraryItems(lib.items);
                  setLibraryTrash(tr);
                  const suffix =
                    res.failed > 0
                      ? copy.common.bulkFailedSuffixTemplate.replace('{failed}', String(res.failed))
                      : '';
                  showTransientNote(`${copy.collectionBulkRestoreDone}${suffix}`);
                }}
                onBulkPermanentDelete={async ({ boardIds, libraryItemIds }) => {
                  const res = await ailoraApi.bulkLibrary({
                    action: 'permanent_delete',
                    board_ids: [...boardIds],
                    library_item_ids: [...libraryItemIds],
                  });
                  const [br, lib, tr] = await Promise.all([
                    ailoraApi.listBoards(),
                    ailoraApi.listLibrary(),
                    ailoraApi.listLibraryTrash(),
                  ]);
                  setBoards(br.items);
                  setLibraryItems(lib.items);
                  setLibraryTrash(tr);
                  if (activeBoardId && boardIds.includes(activeBoardId)) setActiveBoardId(null);
                  if (selectedLibraryItemId && libraryItemIds.includes(selectedLibraryItemId)) {
                    setSelectedLibraryItemId(null);
                  }
                  const suffix =
                    res.failed > 0
                      ? copy.common.bulkFailedSuffixTemplate.replace('{failed}', String(res.failed))
                      : '';
                  showTransientNote(`${copy.collectionBulkDeleteDone}${suffix}`);
                }}
              />
            </SurfaceBoundary>
          ) : null}
        </div>

        {/* Editorial 4-Document Reader & Editor (自述 / 心性 / 关于你 / 记忆) */}
        {openDocKey !== null ? (
          <SurfaceBoundary
            loadingLabel={copy.surfaceLoadingLabel}
            errorLabel={copy.surfaceLoadFailed}
            reloadLabel={copy.surfaceReloadBtn}
            overlay
          >
            <EditorialDocView
              open
              docKey={openDocKey}
              doc={openDocRecord}
              copy={copy}
              onClose={() => setOpenDocKey(null)}
              onSave={async (docKey, contentMd) => {
                const res = await ailoraApi.updateIdentityDoc(docKey, contentMd);
                setIdentityDocs((prev) => {
                  const exists = prev.some((d) => d.doc_key === docKey);
                  return exists
                    ? prev.map((d) => (d.doc_key === docKey ? res.doc : d))
                    : [...prev, res.doc];
                });
              }}
              onUndo={async (docKey) => {
                const res = await ailoraApi.undoIdentityDoc(docKey);
                if (res.doc) {
                  setIdentityDocs((prev) => prev.map((d) => (d.doc_key === docKey ? res.doc! : d)));
                }
              }}
            />
          </SurfaceBoundary>
        ) : null}

        {/* Search Modal */}
        {searchOpen ? (
          <SurfaceBoundary
            loadingLabel={copy.surfaceLoadingLabel}
            errorLabel={copy.surfaceLoadFailed}
            reloadLabel={copy.surfaceReloadBtn}
            overlay
          >
            <SearchDialog
              open
              copy={copy}
              locale={locale}
              onClose={() => setSearchOpen(false)}
              onRunSearch={(q) =>
                queryClient.fetchQuery({
                  queryKey: ['ailora', 'search', q],
                  queryFn: () => ailoraApi.search(q),
                  staleTime: 5_000,
                })
              }
              onSelectThread={(threadId, messageId) => {
                if (messageId) {
                  focusRequestMessageInDialogue(threadId, messageId);
                } else {
                  handleSelectThread(threadId);
                }
              }}
              onSelectLibraryItem={(itemId) => {
                openLibraryItemOrBoard(itemId);
              }}
              onSelectBoard={(boardId) => {
                setSelectedLibraryItemId(null);
                setActiveBoardId(boardId);
                runCalmViewTransition(() => setWorkspaceView('collection'));
              }}
              onSelectGoal={(goalId) => {
                setActiveBoardId(null);
                setSelectedLibraryItemId(null);
                setWatchFocusRequest((prev) => ({
                  goalId,
                  nonce: (prev?.nonce ?? 0) + 1,
                }));
                runCalmViewTransition(() => setWorkspaceView('watch'));
              }}
              onSelectWorkspaceFile={(goalId, path, rev) => {
                setActiveBoardId(null);
                setSelectedLibraryItemId(null);
                setWatchFocusRequest((prev) => ({
                  goalId,
                  nonce: (prev?.nonce ?? 0) + 1,
                  filePath: path,
                  ...(rev === undefined ? {} : { rev }),
                }));
                runCalmViewTransition(() => setWorkspaceView('watch'));
              }}
              onSelectFile={(path) => openCollectionFile(path)}
            />
          </SurfaceBoundary>
        ) : null}

        {/* Workspace-visible transient notice when ComposerIsland is unmounted */}
        {!showDialoguePane && transientNote ? (
          <div
            role="status"
            aria-live="polite"
            data-testid="workspace-transient-note"
            className="fixed bottom-[calc(76px+env(safe-area-inset-bottom,0px))] sm:bottom-5 left-1/2 -translate-x-1/2 z-40 flex items-center gap-3 rounded-2xl px-4 py-2 text-xs max-w-[min(520px,calc(100vw-32px))]"
            style={{
              background: 'var(--ailora-surface-elevated)',
              border: '1px solid var(--ailora-border-strong)',
              color: 'var(--ailora-text-primary)',
              boxShadow: 'var(--ailora-shadow-lifted)',
            }}
          >
            <span className="min-w-0 break-words">{transientNote}</span>
            {transientAction ? (
              <button
                type="button"
                onClick={() => {
                  const act = transientAction;
                  setTransientNote(null);
                  setTransientAction(null);
                  act.onAction();
                }}
                className="ailora-hit rounded-lg px-2.5 py-1 text-xs font-medium border-0 cursor-pointer shrink-0"
                style={{
                  background: 'var(--ailora-accent-seal)',
                  color: 'var(--ailora-accent-seal-ink)',
                }}
              >
                {transientAction.label}
              </button>
            ) : null}
            <button
              type="button"
              aria-label={copy.closeLabel}
              onClick={() => {
                setTransientNote(null);
                setTransientAction(null);
              }}
              className="ailora-hit inline-flex items-center justify-center rounded-lg border-0 bg-transparent p-1 cursor-pointer shrink-0"
              style={{ color: 'var(--ailora-text-muted)' }}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        ) : null}

        {/* Quiet Settings Modal */}
        {settingsOpen ? (
          <SurfaceBoundary
            loadingLabel={copy.surfaceLoadingLabel}
            errorLabel={copy.surfaceLoadFailed}
            reloadLabel={copy.surfaceReloadBtn}
            overlay
          >
            <SettingsDialog
              open={settingsOpen}
              initialTab={settingsInitialTab}
              copy={copy}
              themePref={themePref}
              locale={locale}
              uiPrefs={uiPrefs}
              liveVideoEnabled={liveVideoEnabled}
              isCustomAvatar={avatarConfig?.kind === 'custom_file'}
              memoryPaused={Boolean(userState.memory_paused)}
              activeThreadId={activeThreadId}
              activeThreadTitle={threads.find((t) => t.id === activeThreadId)?.title}
              activeThreadKind={
                threads.find((t) => t.id === activeThreadId)?.kind === 'branch' ? 'branch' : 'main'
              }
              timezone={userState.timezone}
              devices={devices}
              currentDeviceId={currentDeviceId}
              latestInvite={latestInvite}
              modelConfig={modelConfig}
              modelConfigError={modelConfigError}
              catalog={bundledCatalog}
              vaultCredentials={vaultCredentials}
              personalVault={personalVault}
              browserSiteStates={browserSiteStates}
              onDeleteBrowserSiteState={async (id) => {
                await ailoraApi.deleteBrowserSiteState(id);
                await refreshBrowserSiteStates();
              }}
              emailAccounts={emailAccounts}
              plugins={plugins}
              mcpServers={mcpServers}
              backupPreview={backupPreview}
              approvalPolicy={approvalPolicy}
              authorizations={authorizations}
              usageBreakdown={usageBreakdown}
              usageLoading={usageLoading}
              usageRange={usageRange}
              onClose={() => setSettingsOpen(false)}
              onSelectTheme={handleSelectTheme}
              onSelectLocale={async (loc) => {
                const prev = userState.locale;
                setUserState((cur) => ({ ...cur, locale: loc }));
                try {
                  await ailoraApi.patchSettings({ locale: loc });
                } catch (err) {
                  setUserState((cur) => ({ ...cur, locale: prev }));
                  throw err;
                }
              }}
              onPatchUiPrefs={async (patch) => {
                const previous = uiPrefsRef.current;
                const optimistic = { ...previous, ...patch };
                uiPrefsRef.current = optimistic;
                setUiPrefs(optimistic);
                const seq = ++uiPrefsSeqRef.current;
                const run = uiPrefsQueueRef.current
                  .catch(() => undefined)
                  .then(() => ailoraApi.patchSettings(patch));
                uiPrefsQueueRef.current = run;
                try {
                  const res = await run;
                  if (seq === uiPrefsSeqRef.current && res.ui_prefs) {
                    uiPrefsRef.current = res.ui_prefs;
                    setUiPrefs(res.ui_prefs);
                  }
                } catch (err) {
                  if (seq === uiPrefsSeqRef.current) {
                    uiPrefsRef.current = previous;
                    setUiPrefs(previous);
                  }
                  throw err;
                }
              }}
              onToggleLiveVideo={async (enabled) => {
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
              }}
              onRestoreDefaultAvatar={async () => {
                const updated = await ailoraApi.patchCharacter({ restore_default_avatar: true });
                setAvatarConfig(updated.character.avatar);
              }}
              onToggleMemoryPaused={async (paused) => {
                const prev = userState.memory_paused;
                setUserState((cur) => ({ ...cur, memory_paused: paused ? 1 : 0 }));
                try {
                  await ailoraApi.patchSettings({ memory_paused: paused });
                } catch (err) {
                  setUserState((cur) => ({ ...cur, memory_paused: prev }));
                  throw err;
                }
              }}
              onCreateInvite={async () => {
                const invite = await ailoraApi.createPairingInvite(300);
                setLatestInvite(invite);
              }}
              onRevokeDevice={async (id) => {
                await ailoraApi.revokeDevice(id);
                const res = await ailoraApi.listDevices();
                setDevices(res.items);
              }}
              onRefreshDevices={async () => {
                const [res, runnerRes] = await Promise.all([
                  ailoraApi.listDevices(),
                  ailoraApi.listRunnerDevices().catch(() => null),
                ]);
                setDevices(res.items);
                if (runnerRes) {
                  applyRunnerDevicesPayload(runnerRes);
                }
              }}
              runnerEnabled={runnerEnabled}
              runnerDevices={runnerDevices}
              runnerPublicOrigin={runnerPublicOrigin}
              runnerAllowInsecureLoopback={runnerAllowInsecureLoopback}
              localHostRunner={localHostRunner}
              externalProfiles={externalProfiles}
              hostAgents={hostAgents}
              hostAgentsLoading={hostAgentsLoading}
              hostAgentsError={hostAgentsError}
              onRefreshHostAgents={handleRefreshHostAgents}
              latestRunnerPairing={latestRunnerPairing}
              onCreateRunnerPairing={async () => {
                const pairing = await ailoraApi.createRunnerPairingCode(300);
                setLatestRunnerPairing(pairing);
              }}
              onRevokeRunnerDevice={async (id) => {
                await ailoraApi.revokeRunnerDevice(id);
                const res = await ailoraApi.listRunnerDevices();
                applyRunnerDevicesPayload(res);
              }}
              onEnableLocalHostRunner={handleEnableLocalHostRunner}
              onDisableLocalHostRunner={handleDisableLocalHostRunner}
              onInstallHostAgent={handleInstallHostAgent}
              onPollHostAgentInstall={handlePollHostAgentInstall}
              onStartHostAgentLogin={handleStartHostAgentLogin}
              onSubmitHostAgentLogin={handleSubmitHostAgentLogin}
              onPollHostAgentLogin={handlePollHostAgentLogin}
              onCancelHostAgentLogin={handleCancelHostAgentLogin}
              onSaveModelConfig={async (payload) => {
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
              }}
              onTestModel={(draft) => ailoraApi.testModelConnection(draft)}
              onSaveCredential={async (handle, secret) => {
                await ailoraApi.saveCredential(handle, secret);
                const v = await ailoraApi.getVaultCredentials();
                setVaultCredentials(v);
              }}
              onDeleteCredential={async (alias) => {
                await ailoraApi.deleteCredential(alias);
                const v = await ailoraApi.getVaultCredentials();
                setVaultCredentials(v);
              }}
              onCreatePersonalVaultItem={async (input) => {
                const res = await ailoraApi.createPersonalVaultItem(input);
                const nextPv = await ailoraApi.listPersonalVault().catch(() => null);
                if (nextPv) setPersonalVault(nextPv);
                return res.item;
              }}
              onUpdatePersonalVaultItem={async (id, input) => {
                const res = await ailoraApi.updatePersonalVaultItem(id, input);
                const nextPv = await ailoraApi.listPersonalVault().catch(() => null);
                if (nextPv) setPersonalVault(nextPv);
                return res.item;
              }}
              onDeletePersonalVaultItem={async (id) => {
                await ailoraApi.deletePersonalVaultItem(id);
                const nextPv = await ailoraApi.listPersonalVault().catch(() => null);
                if (nextPv) setPersonalVault(nextPv);
              }}
              onCreateEmailAccount={async (input) => {
                const res = await ailoraApi.createEmailAccount(input);
                const next = await ailoraApi.listEmailAccounts().catch(() => null);
                if (next) setEmailAccounts(next);
                return res.item;
              }}
              onUpdateEmailAccount={async (id, input) => {
                const res = await ailoraApi.updateEmailAccount(id, input);
                const next = await ailoraApi.listEmailAccounts().catch(() => null);
                if (next) setEmailAccounts(next);
                return res.item;
              }}
              onDeleteEmailAccount={async (id) => {
                await ailoraApi.deleteEmailAccount(id);
                const [next, authRes] = await Promise.all([
                  ailoraApi.listEmailAccounts().catch(() => null),
                  ailoraApi.listAuthorizations().catch(() => null),
                ]);
                if (next) setEmailAccounts(next);
                if (authRes) {
                  setAuthorizations(Array.isArray(authRes.items) ? authRes.items : []);
                }
              }}
              onTestEmailAccount={(input) => ailoraApi.testEmailAccount(input)}
              onImportPlugin={async (input) => {
                const preview = await ailoraApi.importPlugin(input);
                return preview;
              }}
              onConfirmPluginImport={async (ticketId, decision) => {
                const res = await ailoraApi.confirmPluginImport(ticketId, decision);
                const [list, mcpList, authRes] = await Promise.all([
                  ailoraApi.listPlugins().catch(() => null),
                  ailoraApi.listMcpServers().catch(() => null),
                  ailoraApi.listAuthorizations().catch(() => null),
                ]);
                if (list) setPlugins(list.items);
                if (mcpList) setMcpServers(mcpList.items);
                if (authRes) {
                  setAuthorizations(Array.isArray(authRes.items) ? authRes.items : []);
                }
                return res;
              }}
              onTogglePlugin={async (name, enabled) => {
                const res = await ailoraApi.setPluginEnabled(name, enabled);
                const [list, mcpList] = await Promise.all([
                  ailoraApi.listPlugins().catch(() => null),
                  ailoraApi.listMcpServers().catch(() => null),
                ]);
                if (list) setPlugins(list.items);
                else setPlugins((prev) => prev.map((p) => (p.name === name ? res.plugin : p)));
                if (mcpList) setMcpServers(mcpList.items);
              }}
              onDeletePlugin={async (name) => {
                await ailoraApi.deletePlugin(name);
                const [list, mcpList, authRes] = await Promise.all([
                  ailoraApi.listPlugins().catch(() => null),
                  ailoraApi.listMcpServers().catch(() => null),
                  ailoraApi.listAuthorizations().catch(() => null),
                ]);
                if (list) setPlugins(list.items);
                if (mcpList) setMcpServers(mcpList.items);
                if (authRes) {
                  setAuthorizations(Array.isArray(authRes.items) ? authRes.items : []);
                }
              }}
              onPluginComponentAction={async (name, type, key, action) => {
                await ailoraApi.pluginComponentAction(name, type, key, action);
                const [list, mcpList, authRes] = await Promise.all([
                  ailoraApi.listPlugins().catch(() => null),
                  ailoraApi.listMcpServers().catch(() => null),
                  ailoraApi.listAuthorizations().catch(() => null),
                ]);
                if (list) setPlugins(list.items);
                if (mcpList) setMcpServers(mcpList.items);
                if (authRes) {
                  setAuthorizations(Array.isArray(authRes.items) ? authRes.items : []);
                }
              }}
              onCreateMcpServer={async (input) => {
                const created = await ailoraApi.createMcpServer(input);
                const [mcpList, plList] = await Promise.all([
                  ailoraApi.listMcpServers().catch(() => null),
                  ailoraApi.listPlugins().catch(() => null),
                ]);
                if (mcpList) setMcpServers(mcpList.items);
                else setMcpServers((prev) => [created, ...prev]);
                if (plList) setPlugins(plList.items);
                return created;
              }}
              onPatchMcpServer={async (id, patch) => {
                const updated = await ailoraApi.patchMcpServer(id, patch);
                const [mcpList, authRes] = await Promise.all([
                  ailoraApi.listMcpServers().catch(() => null),
                  ailoraApi.listAuthorizations().catch(() => null),
                ]);
                if (mcpList) setMcpServers(mcpList.items);
                else setMcpServers((prev) => prev.map((s) => (s.id === id ? updated : s)));
                if (authRes) {
                  setAuthorizations(Array.isArray(authRes.items) ? authRes.items : []);
                }
                return updated;
              }}
              onDeleteMcpServer={async (id) => {
                await ailoraApi.deleteMcpServer(id);
                const [mcpList, plList, authRes] = await Promise.all([
                  ailoraApi.listMcpServers().catch(() => null),
                  ailoraApi.listPlugins().catch(() => null),
                  ailoraApi.listAuthorizations().catch(() => null),
                ]);
                if (mcpList) setMcpServers(mcpList.items);
                else setMcpServers((prev) => prev.filter((s) => s.id !== id));
                if (plList) setPlugins(plList.items);
                if (authRes) {
                  setAuthorizations(Array.isArray(authRes.items) ? authRes.items : []);
                }
              }}
              onTestMcpServer={async (id) => {
                const res = await ailoraApi.testMcpServer(id);
                const mcpList = await ailoraApi.listMcpServers().catch(() => null);
                if (mcpList) setMcpServers(mcpList.items);
                return res;
              }}
              onReconnectMcpServer={async (id) => {
                const res = await ailoraApi.reconnectMcpServer(id);
                const mcpList = await ailoraApi.listMcpServers().catch(() => null);
                if (mcpList) setMcpServers(mcpList.items);
                return res;
              }}
              onPatchPluginComponent={async (name, key, patch) => {
                await ailoraApi.patchPluginComponent(name, key, patch);
                const [list, mcpList, authRes] = await Promise.all([
                  ailoraApi.listPlugins().catch(() => null),
                  ailoraApi.listMcpServers().catch(() => null),
                  ailoraApi.listAuthorizations().catch(() => null),
                ]);
                if (list) setPlugins(list.items);
                if (mcpList) setMcpServers(mcpList.items);
                if (authRes) {
                  setAuthorizations(Array.isArray(authRes.items) ? authRes.items : []);
                }
              }}
              onAuditPlugins={() => ailoraApi.auditPlugins()}
              onPatchApprovalPolicy={async (patch) => {
                const next = await ailoraApi.patchApprovalPolicy(patch);
                setApprovalPolicy(next);
              }}
              onRevokeAuthorization={async (id) => {
                await ailoraApi.revokeAuthorization(id);
                const res = await ailoraApi.listAuthorizations();
                setAuthorizations(Array.isArray(res?.items) ? res.items : []);
              }}
              onResetPermissions={async () => {
                const reset = await ailoraApi.resetPermissions();
                if (reset?.approval_policy) setApprovalPolicy(reset.approval_policy);
                const res = await ailoraApi.listAuthorizations();
                setAuthorizations(Array.isArray(res?.items) ? res.items : []);
              }}
              onChangeUsageRange={async (nextRange) => {
                setUsageRange(nextRange);
                setUsageLoading(true);
                try {
                  const u = await ailoraApi.getUsageBreakdown(nextRange);
                  setUsageBreakdown(u);
                } finally {
                  setUsageLoading(false);
                }
              }}
              onExportBackup={async () => {
                const bundle = await ailoraApi.exportBackup();
                const blob = new Blob([JSON.stringify(bundle, null, 2)], {
                  type: 'application/json',
                });
                const url = URL.createObjectURL(blob);
                const anchor = document.createElement('a');
                anchor.href = url;
                anchor.download = `ailora-backup-${new Date().toISOString().slice(0, 10)}.json`;
                anchor.click();
                URL.revokeObjectURL(url);
              }}
              onExportBackupZip={async (scopes) => {
                const { blob, filename } = await ailoraApi.exportBackupZip(scopes);
                const url = URL.createObjectURL(blob);
                const anchor = document.createElement('a');
                anchor.href = url;
                anchor.download = filename;
                anchor.click();
                URL.revokeObjectURL(url);
              }}
              onExportBackupEncrypted={async (scopes, passphrase) => {
                const { blob, filename } = await ailoraApi.exportBackupEncrypted(
                  scopes,
                  passphrase,
                );
                const url = URL.createObjectURL(blob);
                const anchor = document.createElement('a');
                anchor.href = url;
                anchor.download = filename;
                anchor.click();
                URL.revokeObjectURL(url);
              }}
              onRestoreBackup={async (bundle) => {
                await ailoraApi.restoreBackup(bundle);
                await hydrateDeskData();
                const [mcpRes, plRes, authRes] = await Promise.all([
                  ailoraApi.listMcpServers().catch(() => null),
                  ailoraApi.listPlugins().catch(() => null),
                  ailoraApi.listAuthorizations().catch(() => null),
                ]);
                if (mcpRes) setMcpServers(mcpRes.items);
                if (plRes) setPlugins(plRes.items);
                if (authRes) {
                  setAuthorizations(Array.isArray(authRes.items) ? authRes.items : []);
                }
              }}
              onRestoreBackupArchive={async (input) => {
                const res = await ailoraApi.restoreBackupArchive(input);
                if (!input.dryRun) {
                  await hydrateDeskData();
                  const [bp, mcpRes, plRes, authRes] = await Promise.all([
                    ailoraApi.previewBackup().catch(() => null),
                    ailoraApi.listMcpServers().catch(() => null),
                    ailoraApi.listPlugins().catch(() => null),
                    ailoraApi.listAuthorizations().catch(() => null),
                  ]);
                  if (bp) setBackupPreview(bp);
                  if (mcpRes) setMcpServers(mcpRes.items);
                  if (plRes) setPlugins(plRes.items);
                  if (authRes) {
                    setAuthorizations(Array.isArray(authRes.items) ? authRes.items : []);
                  }
                }
                return res;
              }}
              onPreviewReset={() => ailoraApi.previewSystemReset()}
              onSystemReset={async (input) => {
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
                setThemePref('cotton-paper');
                applyClientTheme('cotton-paper');
                applyFontScale('comfortable');
                applyMotionIntensity('full');
                setMessages([]);
                useStreamStore.getState().resetAllStreams();
                setRuns([]);
                setRoutines([]);
                setRequests([]);
                setGoals([]);
                setBoards([]);
                setLibraryItems([]);
                setLibraryTrash(null);
                setEmailAccounts(null);
                hasMailboxDataRef.current = false;
                setMailboxData(null);
                setMailboxError(false);
                setMailboxLoading(false);
                setLocalHostRunner(null);
                setHostAgents(undefined);
                setLatestRunnerPairing(null);
                pendingComposerOpsRef.current = [];
                composerDraftRef.current = EMPTY_COMPOSER_DRAFT;
                composerIslandRef.current?.clearDraft();
                setUsageBreakdown(null);
                setUsageLoading(false);
                closeInspectRun();
                closeInspectRoutine();
                closeInspectRequest();
                closeInspectBrowserSession();
                setBrowserSessions([]);
                setBrowserSiteStates([]);
                setBrowserBridgeStatus(null);
                setSelectedBrowserSessionId(null);
                setActiveBoardId(null);
                setSelectedLibraryItemId(null);
                setWorkspaceView('dialogue');
                setSplitDocked(false);
                setCompanionPanelOpen(false);
                setActiveThreadId('thread_main');
                setSettingsOpen(false);
                await hydrateDeskData('thread_main');
              }}
            />
          </SurfaceBoundary>
        ) : null}

        {/* Receipt Drawer */}
        {showReceiptEntry && receiptMessageId ? (
          <SurfaceBoundary
            loadingLabel={copy.surfaceLoadingLabel}
            errorLabel={copy.surfaceLoadFailed}
            reloadLabel={copy.surfaceReloadBtn}
            overlay
          >
            <ReceiptDrawer
              open
              messageId={receiptMessageId}
              copy={copy}
              locale={locale}
              timezone={userState.timezone}
              onClose={() => setReceiptMessageId(null)}
            />
          </SurfaceBoundary>
        ) : null}

        {/* Footprint Floating Detail Modal */}
        {inspectRunDetail !== null || inspectRunLoading || inspectRunError !== null ? (
          <SurfaceBoundary
            loadingLabel={copy.surfaceLoadingLabel}
            errorLabel={copy.surfaceLoadFailed}
            reloadLabel={copy.surfaceReloadBtn}
            overlay
          >
            <FootprintDetailDialog
              open
              detail={inspectRunDetail}
              liveActivity={
                inspectRunDetail
                  ? (liveActivityByRunId[inspectRunDetail.run.id] ??
                    inspectRunDetail.live_activity ??
                    null)
                  : null
              }
              loading={inspectRunLoading}
              error={inspectRunError}
              onRetry={retryInspectRun}
              displayName={displayName}
              copy={copy}
              locale={locale}
              timezone={userState.timezone}
              onClose={closeInspectRun}
              onStopRun={(runId) => {
                const runSeq = inspectRunSeqRef.current;
                void ailoraApi
                  .stopRun(runId)
                  .then(async () => {
                    const shouldRefreshDetail =
                      inspectRunIdRef.current === runId && inspectRunSeqRef.current === runSeq;
                    const [detail, list] = await Promise.all([
                      shouldRefreshDetail ? ailoraApi.getRunDetails(runId) : Promise.resolve(null),
                      ailoraApi.listRuns(),
                    ]);
                    if (
                      detail &&
                      inspectRunIdRef.current === runId &&
                      inspectRunSeqRef.current === runSeq
                    ) {
                      setInspectRunDetail(detail);
                    }
                    setRuns(list.items);
                  })
                  .catch(() => showTransientNote(copy.collectionActionFailed));
              }}
              onPauseRun={handlePauseRun}
              onResumeRun={handleResumeRun}
              onSteerRun={handleSteerRun}
              initialResumeInstruction={pendingBudgetResumeInstruction}
              onOpenLibraryItem={(libraryItemId) => {
                closeInspectRun();
                openLibraryItemOrBoard(libraryItemId);
              }}
              onOpenBoard={(boardId) => {
                closeInspectRun();
                setSelectedLibraryItemId(null);
                setActiveBoardId(boardId);
                runCalmViewTransition(() => setWorkspaceView('collection'));
              }}
              onDecideCheckpoint={(checkpointId, decision, comment) =>
                handleDecideCheckpoint(checkpointId, decision, comment)
              }
              onReissueApproval={(approvalId) => handleReissueApproval(approvalId)}
              onDismissApproval={(approvalId) => handleDismissApproval(approvalId)}
            />
          </SurfaceBoundary>
        ) : null}

        {/* Request Ledger Detail Floating Modal */}
        {inspectRequestDetail !== null || inspectRequestLoading ? (
          <SurfaceBoundary
            loadingLabel={copy.surfaceLoadingLabel}
            errorLabel={copy.surfaceLoadFailed}
            reloadLabel={copy.surfaceReloadBtn}
            overlay
          >
            <RequestDetailDialog
              open
              detail={inspectRequestDetail}
              loading={inspectRequestLoading}
              locale={locale}
              timezone={userState.timezone}
              copy={copy}
              onClose={closeInspectRequest}
              onJumpToThread={handleJumpToRequestMessage}
              onOpenRun={(runId) => {
                closeInspectRequest();
                handleInspectRun(runId);
              }}
              onDecideProposal={async (proposalId, decision) => {
                const targetRequestId = inspectRequestIdRef.current;
                const reqSeq = inspectRequestSeqRef.current;
                await ailoraApi.decidePersonalityProposal(proposalId, decision);
                const shouldRefreshDetail =
                  Boolean(targetRequestId) &&
                  inspectRequestIdRef.current === targetRequestId &&
                  inspectRequestSeqRef.current === reqSeq;
                const [detailRes, reqRes, docsRes] = await Promise.all([
                  shouldRefreshDetail
                    ? ailoraApi.getRequestDetail(proposalId).catch(() => null)
                    : Promise.resolve(null),
                  ailoraApi.listRequests().catch(() => null),
                  ailoraApi.listIdentityDocs().catch(() => null),
                ]);
                if (
                  detailRes &&
                  targetRequestId &&
                  inspectRequestIdRef.current === targetRequestId &&
                  inspectRequestSeqRef.current === reqSeq
                ) {
                  setInspectRequestDetail(detailRes);
                }
                if (reqRes) setRequests(reqRes.items);
                if (docsRes) setIdentityDocs(docsRes.items);
                await loadMessagesForThread(activeThreadIdRef.current, {
                  clearStreamOnSettled: true,
                });
              }}
              onDecideCheckpoint={(checkpointId, decision, comment) =>
                handleDecideCheckpoint(checkpointId, decision, comment)
              }
              onReissueApproval={(approvalId) => handleReissueApproval(approvalId)}
              onDismissApproval={(approvalId) => handleDismissApproval(approvalId)}
              onDecidePluginCard={async (messageId, cardId, decision) => {
                const targetRequestId = inspectRequestIdRef.current;
                const reqSeq = inspectRequestSeqRef.current;
                await handleDecidePluginCard(messageId, cardId, decision);
                if (
                  !targetRequestId ||
                  inspectRequestIdRef.current !== targetRequestId ||
                  inspectRequestSeqRef.current !== reqSeq
                ) {
                  return;
                }
                const detailRes = await ailoraApi.getRequestDetail(messageId).catch(() => null);
                if (
                  detailRes &&
                  inspectRequestIdRef.current === targetRequestId &&
                  inspectRequestSeqRef.current === reqSeq
                ) {
                  setInspectRequestDetail(detailRes);
                }
              }}
              onDecideApproval={async (approvalId, decision, options) => {
                const targetRequestId = inspectRequestIdRef.current;
                const reqSeq = inspectRequestSeqRef.current;
                await ailoraApi.decideApproval(approvalId, {
                  decision,
                  scope: 'once',
                  ...(options?.elicitationContent
                    ? { elicitation_content: { ...options.elicitationContent } }
                    : {}),
                });
                const shouldRefreshDetail =
                  Boolean(targetRequestId) &&
                  inspectRequestIdRef.current === targetRequestId &&
                  inspectRequestSeqRef.current === reqSeq;
                const [detailRes, reqRes, runRes] = await Promise.all([
                  shouldRefreshDetail
                    ? ailoraApi.getRequestDetail(approvalId).catch(() => null)
                    : Promise.resolve(null),
                  ailoraApi.listRequests().catch(() => null),
                  ailoraApi.listRuns().catch(() => null),
                ]);
                if (
                  detailRes &&
                  targetRequestId &&
                  inspectRequestIdRef.current === targetRequestId &&
                  inspectRequestSeqRef.current === reqSeq
                ) {
                  setInspectRequestDetail(detailRes);
                }
                if (reqRes) setRequests(reqRes.items);
                if (runRes) setRuns(runRes.items);
                await loadMessagesForThread(activeThreadIdRef.current, {
                  clearStreamOnSettled: true,
                }).catch(() => undefined);
              }}
              onOpenAttachment={(libraryItemId) => {
                closeInspectRequest();
                openLibraryItemOrBoard(libraryItemId);
              }}
            />
          </SurfaceBoundary>
        ) : null}

        {/* Browser Session Detail Floating Modal */}
        {inspectBrowserSession !== null ? (
          <SurfaceBoundary
            loadingLabel={copy.surfaceLoadingLabel}
            errorLabel={copy.surfaceLoadFailed}
            reloadLabel={copy.surfaceReloadBtn}
            overlay
          >
            <BrowserSessionDialog
              session={inspectBrowserSession}
              copy={copy}
              busy={browserSessionBusy}
              savingLogin={browserSavingLogin}
              savedOrigins={browserSavedOrigins}
              onClose={closeInspectBrowserSession}
              onAction={(sessionId, action, options) => {
                void handleBrowserSessionAction(sessionId, action, options);
              }}
              onSaveLogin={(sessionId) => {
                void handleSaveBrowserSiteLogin(sessionId);
              }}
              onOpenWorkspace={(sessionId) => {
                setSelectedBrowserSessionId(sessionId);
                setSplitDocked(false);
                setActiveBoardId(null);
                setSelectedLibraryItemId(null);
                runCalmViewTransition(() => setWorkspaceView('browser'));
                void refreshBrowserWorkspace();
              }}
            />
          </SurfaceBoundary>
        ) : null}

        {/* Commitment Detail Floating Modal */}
        {inspectRoutineDetail !== null || inspectRoutineLoading || inspectRoutineError !== null ? (
          <SurfaceBoundary
            loadingLabel={copy.surfaceLoadingLabel}
            errorLabel={copy.surfaceLoadFailed}
            reloadLabel={copy.surfaceReloadBtn}
            overlay
          >
            <CommitmentDetailDialog
              open
              detail={inspectRoutineDetail}
              loading={inspectRoutineLoading}
              error={inspectRoutineError}
              onRetry={retryInspectRoutine}
              copy={copy}
              locale={locale}
              timezone={userState.timezone}
              externalProfiles={externalProfiles}
              onClose={closeInspectRoutine}
              onToggleEnabled={async (routineId, enabled) => {
                const routineSeq = inspectRoutineSeqRef.current;
                await ailoraApi.updateRoutine(routineId, { enabled });
                const shouldRefreshDetail =
                  inspectRoutineIdRef.current === routineId &&
                  inspectRoutineSeqRef.current === routineSeq;
                const [detail, list] = await Promise.all([
                  shouldRefreshDetail
                    ? ailoraApi.getRoutineDetail(routineId)
                    : Promise.resolve(null),
                  ailoraApi.listRoutines(),
                ]);
                if (
                  detail &&
                  inspectRoutineIdRef.current === routineId &&
                  inspectRoutineSeqRef.current === routineSeq
                ) {
                  setInspectRoutineDetail(detail);
                }
                setRoutines(list.routines);
              }}
              onChangePermission={async (routineId, permissionMode) => {
                const routineSeq = inspectRoutineSeqRef.current;
                await ailoraApi.updateRoutine(routineId, { permission_mode: permissionMode });
                const shouldRefreshDetail =
                  inspectRoutineIdRef.current === routineId &&
                  inspectRoutineSeqRef.current === routineSeq;
                const [detail, list] = await Promise.all([
                  shouldRefreshDetail
                    ? ailoraApi.getRoutineDetail(routineId)
                    : Promise.resolve(null),
                  ailoraApi.listRoutines(),
                ]);
                if (
                  detail &&
                  inspectRoutineIdRef.current === routineId &&
                  inspectRoutineSeqRef.current === routineSeq
                ) {
                  setInspectRoutineDetail(detail);
                }
                setRoutines(list.routines);
              }}
              onChangeExecutionBackend={async (routineId, patch) => {
                const routineSeq = inspectRoutineSeqRef.current;
                try {
                  await ailoraApi.updateRoutine(routineId, patch);
                  const shouldRefreshDetail =
                    inspectRoutineIdRef.current === routineId &&
                    inspectRoutineSeqRef.current === routineSeq;
                  const [detail, list] = await Promise.all([
                    shouldRefreshDetail
                      ? ailoraApi.getRoutineDetail(routineId)
                      : Promise.resolve(null),
                    ailoraApi.listRoutines(),
                  ]);
                  if (
                    detail &&
                    inspectRoutineIdRef.current === routineId &&
                    inspectRoutineSeqRef.current === routineSeq
                  ) {
                    setInspectRoutineDetail(detail);
                  }
                  setRoutines(list.routines);
                  showTransientNote(copy.footprint.executionBackendUpdatedToast);
                } catch (err) {
                  showTransientNote(formatLocalizedError(err, locale));
                }
              }}
              onEditInChat={(seed) => {
                seedComposerIdempotent(seed);
              }}
              onTriggerNow={async (routineId) => {
                const routineSeq = inspectRoutineSeqRef.current;
                await ailoraApi.triggerRoutine(routineId);
                const shouldRefreshDetail =
                  inspectRoutineIdRef.current === routineId &&
                  inspectRoutineSeqRef.current === routineSeq;
                const [detail, routineRes, runsRes] = await Promise.all([
                  shouldRefreshDetail
                    ? ailoraApi.getRoutineDetail(routineId)
                    : Promise.resolve(null),
                  ailoraApi.listRoutines(),
                  ailoraApi.listRuns(),
                ]);
                if (
                  detail &&
                  inspectRoutineIdRef.current === routineId &&
                  inspectRoutineSeqRef.current === routineSeq
                ) {
                  setInspectRoutineDetail(detail);
                }
                setRoutines(routineRes.routines);
                setRuns(runsRes.items);
              }}
              onDelete={async (routineId) => {
                await ailoraApi.deleteRoutine(routineId);
                closeInspectRoutine();
                const [routineRes, goalsRes] = await Promise.all([
                  ailoraApi.listRoutines(),
                  ailoraApi.listGoals(),
                ]);
                setRoutines(routineRes.routines);
                setGoals(goalsRes.items);
              }}
              onInspectRun={handleInspectRun}
            />
          </SurfaceBoundary>
        ) : null}

        {!immersiveChromeHidden ? (
          <MobileBottomNav
            activeWorkspace={workspaceView === 'dialogue' ? 'chat' : workspaceView}
            copy={copy}
            hidden={
              mobileBranchSheetOpen ||
              settingsOpen ||
              searchOpen ||
              openDocKey !== null ||
              inspectRunDetail !== null ||
              inspectRoutineDetail !== null ||
              inspectRequestDetail !== null ||
              inspectBrowserSession !== null ||
              companionPanelOpen
            }
            unreadMailCount={mailboxData?.summary.unhandled_count ?? 0}
            watchBadgeCount={goals.filter((g) => g.status === 'active').length}
            activeCloudBrowserCount={
              browserSessions.filter((s) => s.state !== 'closed' && s.provider !== 'extension-tab')
                .length
            }
            onSelectWorkspace={(tab) => {
              setSplitDocked(false);
              setActiveBoardId(null);
              setSelectedLibraryItemId(null);
              if (tab === 'chat') {
                if (workspaceView === 'dialogue') {
                  setMobileBranchSheetOpen((open) => !open);
                  return;
                }
                setMobileBranchSheetOpen(false);
                runCalmViewTransition(() => setWorkspaceView('dialogue'));
              } else if (tab === 'watch') {
                setMobileBranchSheetOpen(false);
                runCalmViewTransition(() => setWorkspaceView('watch'));
              } else if (tab === 'collection') {
                setMobileBranchSheetOpen(false);
                runCalmViewTransition(() => setWorkspaceView('collection'));
              } else if (tab === 'mailbox') {
                setMobileBranchSheetOpen(false);
                runCalmViewTransition(() => setWorkspaceView('mailbox'));
                void refreshMailbox();
              } else if (tab === 'browser') {
                setMobileBranchSheetOpen(false);
                runCalmViewTransition(() => setWorkspaceView('browser'));
                void refreshBrowserWorkspace();
              }
            }}
          />
        ) : null}
      </div>
    </AiloraMotionProvider>
  );
}
