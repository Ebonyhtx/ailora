import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { PresenceState, ProgressState } from '@ailora/protocol';
import { QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { createAiloraQueryClient } from './lib/query-client.js';
import { lazyWithRetry, scheduleIdleSurfacePrefetch } from './lib/lazy-surface.js';
import { runCalmViewTransition } from './lib/motion.js';
import { AiloraMotionProvider } from './lib/motion-runtime.js';
import { useVisualViewport } from './lib/use-visual-viewport.js';
import type { AiloraWsMultiplexer } from './lib/ws-multiplexer.js';
import { createCoalescedInvalidator, isRunStatusActive } from './queries/index.js';
import { useStreamStore } from './stores/stream-store.js';
import { useTransientNote } from './hooks/useTransientNote.js';
import { useDeskBootstrap } from './hooks/useDeskBootstrap.js';
import {
  useDeskGlobalEffects,
  useDeskNavigation,
  useDeskPreferences,
} from './hooks/useDeskNavigation.js';
import { useInspectDialogs } from './hooks/useInspectDialogs.js';
import { useWorkspaceActions } from './hooks/useWorkspaceActions.js';
import { useDeskModals } from './hooks/useDeskModals.js';
import { useChatTurnActions, useThreadMessages } from './hooks/useChatTurnActions.js';
import { useWsSyncBridge } from './hooks/useWsSyncBridge.js';
import { ChatStream } from './components/ChatStream.js';
import { ComposerIsland } from './components/composer/ComposerIsland.js';
import { CompanionPanel } from './components/CompanionPanel.js';
import { MobileBottomNav } from './components/MobileBottomNav.js';
import { SurfaceBoundary } from './components/ui/SurfaceBoundary.js';
import { TopCompanionBar } from './components/TopCompanionBar.js';

const loadDialogs = () => import('./components/Dialogs.js');
const loadCollectionWorkspace = () => import('./components/CollectionWorkspace.js');
const loadWatchWorkspace = () => import('./components/WatchWorkspace.js');
const loadSettingsDialog = () => import('./components/SettingsDialog.js');
const loadModelsSection = () => import('./components/settings/ModelsSection.js');
const loadUsageSection = () => import('./components/settings/UsageSection.js');

const IDLE_PREFETCH_LOADERS: ReadonlyArray<() => Promise<unknown>> = [
  loadSettingsDialog,
  loadCollectionWorkspace,
  loadDialogs,
  loadWatchWorkspace,
  loadModelsSection,
  loadUsageSection,
];

const BrowserSessionDialog = lazyWithRetry(() =>
  import('./components/BrowserSessionDialog.js').then((module) => ({
    default: module.BrowserSessionDialog,
  })),
);
const CollectionWorkspace = lazyWithRetry(() =>
  loadCollectionWorkspace().then((module) => ({
    default: module.CollectionWorkspace,
  })),
);
const MailboxWorkspace = lazyWithRetry(() =>
  import('./components/MailboxWorkspace.js').then((module) => ({
    default: module.MailboxWorkspace,
  })),
);
const BrowserWorkspace = lazyWithRetry(() =>
  import('./components/BrowserWorkspace.js').then((module) => ({
    default: module.BrowserWorkspace,
  })),
);
const CommitmentDetailDialog = lazyWithRetry(() =>
  loadDialogs().then((module) => ({ default: module.CommitmentDetailDialog })),
);
const FootprintDetailDialog = lazyWithRetry(() =>
  loadDialogs().then((module) => ({ default: module.FootprintDetailDialog })),
);
const RequestDetailDialog = lazyWithRetry(() =>
  loadDialogs().then((module) => ({ default: module.RequestDetailDialog })),
);
const SearchDialog = lazyWithRetry(() =>
  loadDialogs().then((module) => ({ default: module.SearchDialog })),
);
const EditorialDocView = lazyWithRetry(() =>
  import('./components/EditorialDocView.js').then((module) => ({
    default: module.EditorialDocView,
  })),
);
const OnboardingHero = lazyWithRetry(() =>
  import('./components/OnboardingHero.js').then((module) => ({
    default: module.OnboardingHero,
  })),
);
const WatchWorkspace = lazyWithRetry(() =>
  loadWatchWorkspace().then((module) => ({
    default: module.WatchWorkspace,
  })),
);
const SettingsDialog = lazyWithRetry(() =>
  loadSettingsDialog().then((module) => ({ default: module.SettingsDialog })),
);
const ReceiptDrawer = lazyWithRetry(() =>
  import('./components/ReceiptDrawer.js').then((module) => ({ default: module.ReceiptDrawer })),
);

export function App() {
  const [queryClient] = useState(createAiloraQueryClient);
  return (
    <QueryClientProvider client={queryClient}>
      <AppShell />
    </QueryClientProvider>
  );
}

function AppShell() {
  const queryClient = useQueryClient();
  const invalidator = useMemo(() => createCoalescedInvalidator(queryClient), [queryClient]);
  useEffect(() => () => invalidator.cancelAll(), [invalidator]);
  useVisualViewport();

  const sinceSeqRef = useRef(0);
  const wsMuxRef = useRef<AiloraWsMultiplexer | null>(null);
  const [presence, setPresence] = useState<PresenceState>('idle');

  const note = useTransientNote();
  const prefs = useDeskPreferences();
  const threadMsgs = useThreadMessages(setPresence);

  const bootstrap = useDeskBootstrap({
    activeThreadIdRef: threadMsgs.activeThreadIdRef,
    setActiveThreadId: threadMsgs.setActiveThreadId,
    sinceSeqRef,
    wsMuxRef,
    invalidator,
    onResetSessionMessages: threadMsgs.resetMessagesOnDay0,
    setThemePref: prefs.setThemePref,
    setUiPrefs: prefs.setUiPrefs,
    showTransientNote: note.showTransientNote,
    loadMessagesForThread: threadMsgs.loadMessagesForThread,
  });

  const { copy, locale } = bootstrap;
  const isPaired = bootstrap.authStatus === 'paired';
  const showReceiptEntry = prefs.uiPrefs.show_receipt_entry === true;

  const isStreamingActiveThread = useStreamStore(
    (state) => state.byThread[threadMsgs.activeThreadId] !== undefined,
  );

  const nav = useDeskNavigation({
    copy,
    locale,
    boards: bootstrap.boards,
    setActiveThreadId: threadMsgs.setActiveThreadId,
    loadMessagesForThread: threadMsgs.loadMessagesForThread,
  });

  const loadActiveThreadMessages = useCallback(
    (options?: { readonly clearStreamOnSettled?: boolean | undefined }) =>
      threadMsgs.loadMessagesForThread(threadMsgs.activeThreadIdRef.current, options),
    [threadMsgs.activeThreadIdRef, threadMsgs.loadMessagesForThread],
  );

  const inspect = useInspectDialogs({
    isPaired,
    copy,
    locale,
    invalidator,
    showTransientNote: note.showTransientNote,
    loadActiveThreadMessages,
  });

  const workspace = useWorkspaceActions({
    copy,
    locale,
    activeThreadId: threadMsgs.activeThreadId,
    activeThreadIdRef: threadMsgs.activeThreadIdRef,
    boards: bootstrap.boards,
    libraryItems: bootstrap.libraryItems,
    browserSiteStates: bootstrap.browserSiteStates,
    activeBoardId: nav.activeBoardId,
    setActiveBoardId: nav.setActiveBoardId,
    selectedLibraryItemId: nav.selectedLibraryItemId,
    setSelectedLibraryItemId: nav.setSelectedLibraryItemId,
    setWorkspaceView: nav.setWorkspaceView,
    setSplitDocked: nav.setSplitDocked,
    refreshMailbox: bootstrap.refreshMailbox,
    handleSelectThread: nav.handleSelectThread,
    loadMessagesForThread: threadMsgs.loadMessagesForThread,
    seedComposerIdempotent: nav.seedComposerIdempotent,
    showTransientNote: note.showTransientNote,
  });

  const modals = useDeskModals({
    showReceiptEntry,
    userState: bootstrap.userState,
    setUserState: bootstrap.setUserState,
    liveVideoEnabled: bootstrap.liveVideoEnabled,
    setLiveVideoEnabled: bootstrap.setLiveVideoEnabled,
    setAvatarConfig: bootstrap.setAvatarConfig,
    setModelConfig: bootstrap.setModelConfig,
    setModelConfigError: bootstrap.setModelConfigError,
    applyRunnerDevicesPayload: bootstrap.applyRunnerDevicesPayload,
    setLocalHostRunnerStatus: bootstrap.setLocalHostRunnerStatus,
    refreshBrowserSiteStates: workspace.refreshBrowserSiteStates,
    clearTransientNote: note.clearTransientNote,
    invalidator,
    closeAllInspectDialogs: inspect.closeAllInspectDialogs,
    resetBootstrapOnDay0: bootstrap.resetBootstrapOnDay0,
    resetMessagesOnDay0: threadMsgs.resetMessagesOnDay0,
    resetPreferencesOnDay0: prefs.resetPreferencesOnDay0,
    resetNavigationOnDay0: nav.resetNavigationOnDay0,
    resetBrowserOnDay0: workspace.resetBrowserOnDay0,
    hydrateDeskData: bootstrap.hydrateDeskData,
  });

  const chat = useChatTurnActions({
    authStatus: bootstrap.authStatus,
    deskHydrated: bootstrap.deskHydrated,
    copy,
    locale,
    threads: bootstrap.threads,
    runs: bootstrap.runs,
    requests: bootstrap.requests,
    workspaceView: nav.workspaceView,
    splitDocked: nav.splitDocked,
    invalidator,
    activeThreadId: threadMsgs.activeThreadId,
    setActiveThreadId: threadMsgs.setActiveThreadId,
    activeThreadIdRef: threadMsgs.activeThreadIdRef,
    messages: threadMsgs.messages,
    setMessages: threadMsgs.setMessages,
    turnErrorByThread: threadMsgs.turnErrorByThread,
    setTurnErrorByThread: threadMsgs.setTurnErrorByThread,
    activeSendsRef: threadMsgs.activeSendsRef,
    activeSendMutationsByThreadRef: threadMsgs.activeSendMutationsByThreadRef,
    outboxRef: threadMsgs.outboxRef,
    loadMessagesForThread: threadMsgs.loadMessagesForThread,
    flushOutbox: threadMsgs.flushOutbox,
    setPresence,
    setWorkspaceView: nav.setWorkspaceView,
    setSplitDocked: nav.setSplitDocked,
    setCompanionPanelOpen: nav.setCompanionPanelOpen,
    setCompanionTab: nav.setCompanionTab,
    setActiveBoardId: nav.setActiveBoardId,
    setSelectedLibraryItemId: nav.setSelectedLibraryItemId,
    setReceiptMessageId: modals.setReceiptMessageId,
    composerIslandRef: nav.composerIslandRef,
    composerDraftRef: nav.composerDraftRef,
    runComposerOp: nav.runComposerOp,
    seedComposerIdempotent: nav.seedComposerIdempotent,
    handleSelectThread: nav.handleSelectThread,
    openInspectRun: inspect.openInspectRun,
    handlePauseRun: inspect.handlePauseRun,
    handleResumeRun: inspect.handleResumeRun,
    handleSteerRun: inspect.handleSteerRun,
    refreshOpenDetailSurfaces: inspect.refreshOpenDetailSurfaces,
    getActiveRequestId: inspect.getActiveRequestId,
    switchOpenRequestIfMatching: inspect.switchOpenRequestIfMatching,
    handleSelectTheme: prefs.handleSelectTheme,
    handleBrowserSessionAction: workspace.handleBrowserSessionAction,
    refreshMailbox: bootstrap.refreshMailbox,
    handleRefreshHostAgents: modals.handleRefreshHostAgents,
    showTransientNote: note.showTransientNote,
    clearTransientNote: note.clearTransientNote,
  });

  const hasActiveRun = useMemo(
    () => bootstrap.runs.some((r) => isRunStatusActive(r.status)),
    [bootstrap.runs],
  );

  const wsSync = useWsSyncBridge({
    authStatus: bootstrap.authStatus,
    deskHydrated: bootstrap.deskHydrated,
    copy,
    invalidator,
    sinceSeqRef,
    wsMuxRef,
    activeThreadIdRef: threadMsgs.activeThreadIdRef,
    showDialoguePaneRef: nav.showDialoguePaneRef,
    hasActiveRun,
    isStreamingActiveThread,
    inspectingActiveRun: inspect.inspectingActiveRun,
    setActiveThreadId: threadMsgs.setActiveThreadId,
    setTurnErrorByThread: threadMsgs.setTurnErrorByThread,
    setLiveActivityByRunId: bootstrap.setLiveActivityByRunId,
    setPresence,
    setProgress: bootstrap.setProgress,
    setUserState: bootstrap.setUserState,
    setUiPrefs: prefs.setUiPrefs,
    setDisplayName: bootstrap.setDisplayName,
    setAvatarConfig: bootstrap.setAvatarConfig,
    setLiveVideoEnabled: bootstrap.setLiveVideoEnabled,
    setPresetId: bootstrap.setPresetId,
    onAuthRevoked: bootstrap.handleAuthRevoked,
    loadMessagesForThread: threadMsgs.loadMessagesForThread,
    flushOutbox: threadMsgs.flushOutbox,
    hydrateDeskData: bootstrap.hydrateDeskData,
    refreshMailbox: bootstrap.refreshMailbox,
    refreshBrowserBridgeStatus: workspace.refreshBrowserBridgeStatus,
    showTransientNote: note.showTransientNote,
  });

  const anyModalOpen =
    modals.searchOpen ||
    modals.settingsOpen ||
    modals.openDocKey !== null ||
    inspect.inspectRunOpen ||
    inspect.inspectRoutineOpen ||
    inspect.inspectRequestOpen ||
    inspect.inspectBrowserSession !== null;

  useDeskGlobalEffects({
    authStatus: bootstrap.authStatus,
    activeThreadId: threadMsgs.activeThreadId,
    activeThreadIdRef: threadMsgs.activeThreadIdRef,
    mobileBranchSheetOpen: nav.mobileBranchSheetOpen,
    companionPanelOpen: nav.companionPanelOpen,
    anyModalOpen,
    inspectRunDetail: inspect.inspectRunDetail,
    setCompanionPanelOpen: nav.setCompanionPanelOpen,
    setWorkspaceView: nav.setWorkspaceView,
    setActiveBoardId: nav.setActiveBoardId,
    setSelectedLibraryItemId: nav.setSelectedLibraryItemId,
    dismissThreadAlert: wsSync.dismissThreadAlert,
    reconcileRunDetailActivity: bootstrap.reconcileRunDetailActivity,
    onStopActiveStream: chat.handleStopActiveStream,
    onOpenSearch: () => modals.setSearchOpen(true),
    onOpenSettings: modals.handleOpenSettings,
    onOpenCollectionFile: nav.openCollectionFile,
    onRefreshMailbox: bootstrap.refreshMailbox,
    onRefreshBrowserWorkspace: workspace.refreshBrowserWorkspace,
  });

  // Immediately hydrate deferred Wave-2 slices on demand if the user enters a tab/panel/modal
  // before the background idle wave runs.
  useEffect(() => {
    if (!bootstrap.deskHydrated) return;
    if (nav.workspaceView === 'watch') {
      void bootstrap.ensureSecondarySlices(['goals', 'routines', 'runnerDevices']);
    } else if (nav.workspaceView === 'collection') {
      void bootstrap.ensureSecondarySlices(['library', 'libraryTrash']);
    }
  }, [bootstrap.deskHydrated, bootstrap.ensureSecondarySlices, nav.workspaceView]);

  useEffect(() => {
    if (!bootstrap.deskHydrated) return;
    if (nav.companionPanelOpen && nav.companionTab === 'tracks') {
      void bootstrap.ensureSecondarySlices(['routines']);
    } else if (
      (nav.companionPanelOpen && nav.companionTab === 'personality') ||
      modals.openDocKey !== null
    ) {
      void bootstrap.ensureSecondarySlices(['identityDocs']);
    }
  }, [
    bootstrap.deskHydrated,
    bootstrap.ensureSecondarySlices,
    modals.openDocKey,
    nav.companionPanelOpen,
    nav.companionTab,
  ]);

  useEffect(() => {
    if (!bootstrap.deskHydrated || !modals.settingsOpen || modals.settingsActiveTab !== 'devices') {
      return;
    }
    void bootstrap.ensureSecondarySlices(['devices', 'runnerDevices']);
  }, [
    bootstrap.deskHydrated,
    bootstrap.ensureSecondarySlices,
    modals.settingsActiveTab,
    modals.settingsOpen,
  ]);

  // Low-priority idle prefetch for high-frequency lazy surface chunks after first paint (ADR-0124).
  useEffect(() => {
    if (!isPaired || !bootstrap.deskHydrated) return;
    return scheduleIdleSurfacePrefetch(IDLE_PREFETCH_LOADERS);
  }, [bootstrap.deskHydrated, isPaired]);

  // Derived view models
  const turnError = threadMsgs.turnErrorByThread[threadMsgs.activeThreadId] ?? null;

  const latestReceiptEntry = useMemo(() => {
    const msg = [...threadMsgs.messages]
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
  }, [threadMsgs.messages]);

  const pinnedBoards = useMemo(
    () =>
      bootstrap.boards
        .filter((b) => Boolean(b.pinned_to_rail) && !b.archived_to_home_at)
        .sort((a, b) => a.sort_order - b.sort_order),
    [bootstrap.boards],
  );

  const goalRunIds = useMemo(
    () =>
      bootstrap.runs
        .filter((run) => typeof run.goal_id === 'string' && run.goal_id.length > 0)
        .map((run) => run.id),
    [bootstrap.runs],
  );

  const hasVisibleWaitSlip = useMemo(
    () =>
      threadMsgs.messages.some((m) => {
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
    [threadMsgs.messages],
  );

  const effectivePresence: PresenceState = useMemo(() => {
    if (presence === 'wait' || hasVisibleWaitSlip) return 'wait';
    if (isStreamingActiveThread || hasActiveRun || presence === 'working') return 'working';
    if (chat.activeSends > 0 || presence === 'thinking') return 'thinking';
    if (presence === 'done') return 'done';
    if (chat.composerListening || presence === 'listening') return 'listening';
    return 'idle';
  }, [
    chat.activeSends,
    chat.composerListening,
    hasActiveRun,
    hasVisibleWaitSlip,
    isStreamingActiveThread,
    presence,
  ]);

  const effectiveProgress: ProgressState = useMemo(() => {
    if (bootstrap.progress !== 'idle') return bootstrap.progress;
    if (hasVisibleWaitSlip) return 'awaiting_user';
    return 'idle';
  }, [bootstrap.progress, hasVisibleWaitSlip]);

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

  const firstMessageCreatedAt = threadMsgs.messages[0]?.created_at;
  const chapterDate = useMemo(
    () => firstMessageCreatedAt ?? new Date().toISOString(),
    [firstMessageCreatedAt],
  );

  const openDocRecord = useMemo(
    () =>
      modals.openDocKey
        ? (bootstrap.identityDocs.find((d) => d.doc_key === modals.openDocKey) ?? null)
        : null,
    [bootstrap.identityDocs, modals.openDocKey],
  );

  const companionThreadAlerts = useMemo(
    () =>
      Object.values(wsSync.threadAlertsById)
        .filter((alert) => {
          const match = bootstrap.threads.find((tr) => tr.id === alert.threadId);
          return Boolean(match && (match.kind === 'main' || match.kind === 'branch'));
        })
        .map((alert) => {
          const match = bootstrap.threads.find((tr) => tr.id === alert.threadId)!;
          return {
            ...alert,
            threadTitle: match.title || (match.kind === 'main' ? copy.branchMain : ''),
          };
        })
        .filter((alert) => alert.threadTitle.length > 0),
    [bootstrap.threads, copy.branchMain, wsSync.threadAlertsById],
  );

  const cloudBrowserSessions = useMemo(
    () => bootstrap.browserSessions.filter((s) => s.provider !== 'extension-tab'),
    [bootstrap.browserSessions],
  );
  const activeCloudBrowserCount = useMemo(
    () => cloudBrowserSessions.filter((s) => s.state !== 'closed').length,
    [cloudBrowserSessions],
  );
  const browserNeedsTakeover = useMemo(
    () => cloudBrowserSessions.some((s) => s.state === 'paused' || s.state === 'user_takeover'),
    [cloudBrowserSessions],
  );
  const pendingBrowserRequests = useMemo(
    () =>
      bootstrap.requests.filter(
        (item) => item.status === 'pending' && item.connector === 'browser',
      ),
    [bootstrap.requests],
  );

  const activeThreadRecord = useMemo(
    () => bootstrap.threads.find((t) => t.id === threadMsgs.activeThreadId),
    [bootstrap.threads, threadMsgs.activeThreadId],
  );

  const closeRibbonOnCompact = () => {
    if (typeof window !== 'undefined' && window.matchMedia?.('(max-width:639px)').matches) {
      nav.setRibbonOpen(false);
    }
  };

  if (bootstrap.authStatus === 'checking') {
    return <div className="desk-stage flex items-center justify-center" />;
  }

  if (bootstrap.authStatus === 'unpaired' || bootstrap.authStatus === 'onboarding_model') {
    return (
      <div className="desk-stage">
        <SurfaceBoundary
          loadingLabel={copy.surfaceLoadingLabel}
          slowHint={copy.surfaceLoadingSlowHint}
          errorLabel={copy.surfaceLoadFailed}
          staleErrorLabel={copy.surfaceLoadStaleFailed}
          reloadLabel={copy.surfaceReloadBtn}
          retryLabel={copy.surfaceRetryBtn}
        >
          <OnboardingHero
            locale={locale}
            canBootstrap={bootstrap.canBootstrap}
            initialStep={bootstrap.authStatus === 'onboarding_model' ? 'model' : 'hero'}
            prefillInviteId={bootstrap.pairPrefill.inviteId || undefined}
            prefillSecret={bootstrap.pairPrefill.secret || undefined}
            errorText={bootstrap.authError}
            onBootstrapComplete={bootstrap.handleBootstrapComplete}
            onRedeemInvite={bootstrap.handleRedeemInvite}
            onQuickModelSetup={bootstrap.handleQuickModelSetup}
            onTestModelConnection={bootstrap.handleTestOnboardingModel}
            onEnterDeskAfterModel={bootstrap.handleEnterDeskAfterModel}
          />
        </SurfaceBoundary>
      </div>
    );
  }

  return (
    <AiloraMotionProvider intensity={prefs.uiPrefs.motion_intensity}>
      <div
        className="desk-stage"
        data-split={nav.isSplit ? 'true' : 'false'}
        data-immersive-app={
          nav.workspaceView === 'collection' && nav.immersiveAppStage ? 'true' : undefined
        }
        data-immersive-chrome-hidden={
          nav.workspaceView === 'collection' && nav.immersiveAppStage
            ? nav.immersiveChromeHidden
              ? 'true'
              : 'false'
            : undefined
        }
        style={
          nav.isSplit
            ? ({
                '--ailora-split-left': `${nav.splitLeftPct}%`,
                '--ailora-split-left-vw': `${nav.splitLeftPct}vw`,
              } as React.CSSProperties)
            : undefined
        }
      >
        <a href="#ailoraComposer" className="skip-link">
          {copy.skipToComposer}
        </a>

        {/* Floating Top-Center Living Companion + Pure-Icon Bookmark Ribbon + Top-Right Controls */}
        {!nav.immersiveChromeHidden ? (
          <TopCompanionBar
            copy={copy}
            displayName={bootstrap.displayName}
            presence={chromePresence}
            progress={effectiveProgress}
            liveVideoEnabled={bootstrap.liveVideoEnabled}
            presetId={bootstrap.presetId}
            avatarConfig={bootstrap.avatarConfig}
            ribbonOpen={nav.ribbonOpen}
            mobileBranchSheetOpen={nav.mobileBranchSheetOpen}
            onMobileBranchSheetOpenChange={nav.setMobileBranchSheetOpen}
            companionPanelOpen={nav.companionPanelOpen}
            workspaceView={nav.workspaceView}
            activeBoardId={nav.activeBoardId}
            threads={bootstrap.threads}
            activeThreadId={threadMsgs.activeThreadId}
            pinnedBoards={pinnedBoards}
            onClickCompanion={nav.handleClickCompanion}
            onFoldRibbon={() => nav.setRibbonOpen(false)}
            onClickDialogueIcon={() => {
              nav.setSplitDocked(false);
              nav.setActiveBoardId(null);
              nav.setSelectedLibraryItemId(null);
              closeRibbonOnCompact();
              runCalmViewTransition(() => nav.setWorkspaceView('dialogue'));
            }}
            onOpenWatch={() => {
              nav.setActiveBoardId(null);
              nav.setSelectedLibraryItemId(null);
              closeRibbonOnCompact();
              runCalmViewTransition(() => nav.setWorkspaceView('watch'));
            }}
            onOpenCollection={() => {
              nav.setActiveBoardId(null);
              nav.setSelectedLibraryItemId(null);
              closeRibbonOnCompact();
              runCalmViewTransition(() => nav.setWorkspaceView('collection'));
            }}
            onOpenMailbox={() => {
              nav.setSplitDocked(false);
              nav.setActiveBoardId(null);
              nav.setSelectedLibraryItemId(null);
              closeRibbonOnCompact();
              runCalmViewTransition(() => nav.setWorkspaceView('mailbox'));
              void bootstrap.refreshMailbox();
            }}
            mailboxUnreadCount={bootstrap.mailboxData?.summary.unhandled_count ?? 0}
            onOpenBrowser={() => {
              nav.setSplitDocked(false);
              nav.setActiveBoardId(null);
              nav.setSelectedLibraryItemId(null);
              closeRibbonOnCompact();
              runCalmViewTransition(() => nav.setWorkspaceView('browser'));
              void workspace.refreshBrowserWorkspace();
            }}
            browserActiveCount={activeCloudBrowserCount}
            browserNeedsTakeover={browserNeedsTakeover}
            onOpenBoard={(boardId) => {
              nav.setSelectedLibraryItemId(null);
              nav.setActiveBoardId(boardId);
              runCalmViewTransition(() => nav.setWorkspaceView('collection'));
            }}
            onWhisperCreateApp={() => nav.seedComposerIdempotent(copy.whisperCreateApp)}
            onOpenSearch={() => modals.setSearchOpen(true)}
            onOpenSettings={modals.handleOpenSettings}
            onSelectThread={nav.handleSelectThread}
            onCreateBranch={chat.handleCreateBranch}
            onRenameBranch={chat.handleRenameBranch}
            onTogglePinBranch={chat.handleTogglePinBranch}
            onToggleArchiveBranch={chat.handleToggleArchiveBranch}
            onDeleteBranch={chat.handleDeleteBranch}
          />
        ) : null}

        {/* Non-Pushing Floating Left Companion Panel */}
        <CompanionPanel
          open={nav.companionPanelOpen}
          activeTab={nav.companionTab}
          displayName={bootstrap.displayName}
          presence={chromePresence}
          progress={effectiveProgress}
          liveVideoEnabled={bootstrap.liveVideoEnabled}
          presetId={bootstrap.presetId}
          avatarConfig={bootstrap.avatarConfig}
          copy={copy}
          locale={locale}
          timezone={bootstrap.userState.timezone}
          routines={bootstrap.routines}
          runs={bootstrap.runs}
          liveActivityByRunId={bootstrap.liveActivityByRunId}
          requests={bootstrap.requests}
          capsuleItems={bootstrap.capsuleItems}
          digestItems={bootstrap.digestItems}
          threadAlerts={companionThreadAlerts}
          onDismissThreadAlert={wsSync.dismissThreadAlert}
          onOpenThreadAlert={(targetThreadId) => {
            wsSync.dismissThreadAlert(targetThreadId);
            nav.setWorkspaceView('dialogue');
            threadMsgs.setActiveThreadId(targetThreadId);
            void threadMsgs.loadMessagesForThread(targetThreadId);
          }}
          identityDocs={bootstrap.identityDocs}
          receiptEntry={showReceiptEntry ? latestReceiptEntry : null}
          onOpenReceipt={
            showReceiptEntry ? (messageId) => modals.setReceiptMessageId(messageId) : undefined
          }
          showBrowserTab={false}
          browserSessions={cloudBrowserSessions}
          onChangeTab={nav.setCompanionTab}
          onClose={() =>
            runCalmViewTransition(() => {
              nav.setCompanionPanelOpen(false);
              nav.setRibbonOpen(false);
            })
          }
          onDismissAttention={bootstrap.handleDismissAttention}
          onDismissReminder={bootstrap.handleDismissReminder}
          onDismissAllReminders={bootstrap.handleDismissAllReminders}
          onWhisperEditPortrait={() => nav.seedComposerIdempotent(copy.whisperEditPortrait)}
          onRestoreDefaultAvatar={modals.handleRestoreDefaultAvatar}
          onInspectRun={inspect.openInspectRun}
          onInspectRoutine={inspect.openInspectRoutine}
          onInspectRequest={inspect.openInspectRequest}
          onInspectBrowserSession={inspect.openInspectBrowserSession}
          onOpenIdentityDoc={(docKey) => modals.setOpenDocKey(docKey)}
        />

        {/* Main Stage (Single-column by default; draggable side-by-side split on wide desktops only) */}
        <div
          ref={nav.workspaceContainerRef}
          className="desk-workspace"
          data-split={nav.isSplit ? 'true' : 'false'}
          data-companion-open={nav.companionPanelOpen ? 'true' : 'false'}
          data-resizing={nav.isResizingSplit ? 'true' : undefined}
          style={
            nav.isSplit
              ? ({ '--ailora-split-left': `${nav.splitLeftPct}%` } as React.CSSProperties)
              : undefined
          }
        >
          {nav.showDialoguePane ? (
            <main
              className="desk-dialogue-pane"
              data-ribbon-open={nav.ribbonOpen ? 'true' : 'false'}
              data-compact-top={
                nav.companionPanelOpen || nav.workspaceView !== 'dialogue' ? 'true' : 'false'
              }
              onDragOver={(e) => {
                if (e.dataTransfer.types.includes('Files')) e.preventDefault();
              }}
              onDrop={(e) => {
                if (e.dataTransfer.files?.length) {
                  e.preventDefault();
                  void nav.composerIslandRef.current?.stageFiles(e.dataTransfer.files);
                }
              }}
            >
              <div className="chat-top-fade" aria-hidden="true" />
              <div className="desk-dialogue-column">
                <ChatStream
                  threadId={threadMsgs.activeThreadId}
                  messages={threadMsgs.messages}
                  turnError={turnError}
                  copy={copy}
                  locale={locale}
                  timezone={bootstrap.userState.timezone}
                  chapterDate={chapterDate}
                  highlightedMessageId={chat.highlightedMessageId}
                  scrollTarget={chat.scrollTarget}
                  onScrollTargetHandled={chat.handleClearScrollTarget}
                  onResolveChoice={chat.handleResolveChoice}
                  onSubmitDeclarativeAnswer={chat.handleSubmitDeclarativeAnswer}
                  onApproveSlip={chat.handleApproveSlip}
                  onDecideCheckpoint={chat.handleChatDecideCheckpoint}
                  onDismissApproval={chat.handleChatDismissApproval}
                  onReissueApproval={chat.handleChatReissueApproval}
                  onDecideRoutineSetup={chat.handleDecideRoutineSetup}
                  onDecidePluginCard={chat.handleDecidePluginCard}
                  onResolveSetupCard={chat.handleResolveSetupCard}
                  onSetupStateChanged={chat.handleSetupStateChanged}
                  onSelectThemeFromSlip={chat.handleSelectThemeFromSlip}
                  onDecideProposalSlip={chat.handleDecideProposalSlip}
                  onOpenAttachment={nav.openLibraryItemOrBoard}
                  onOpenBoard={chat.handleChatOpenBoard}
                  onReplyToMessage={chat.handleChatReplyToMessage}
                  onEditUserMessage={chat.handleEditUserMessage}
                  onRetryLastTurn={chat.handleRetryLastTurn}
                  onRetryOutboxMessage={chat.handleRetryOutboxMessage}
                  onEditOutboxMessage={chat.handleEditOutboxMessage}
                  onDiscardOutboxMessage={chat.handleDiscardOutboxMessage}
                  onOpenReceipt={showReceiptEntry ? chat.handleChatOpenReceipt : undefined}
                  onInspectBrowserSession={inspect.openInspectBrowserSession}
                  onBrowserSessionAction={chat.handleChatBrowserSessionAction}
                />

                <ComposerIsland
                  ref={nav.composerIslandRef}
                  copy={copy}
                  locale={locale}
                  activeThreadId={threadMsgs.activeThreadId}
                  transientNote={note.transientNote}
                  transientAction={note.transientAction}
                  connectionNotice={wsSync.connectionNotice}
                  presence={chromePresence}
                  progress={effectiveProgress}
                  mentionBoards={bootstrap.boards}
                  mentionItems={bootstrap.libraryItems}
                  draftSnapshotRef={nav.composerDraftRef}
                  onMounted={nav.handleComposerMounted}
                  onListeningChange={chat.setComposerListening}
                  onLibraryItemUploaded={workspace.handleLibraryItemUploadedFromComposer}
                  onAttachmentStaged={chat.handleAttachmentStagedFromComposer}
                  onNotifyError={chat.handleNotifyFromComposer}
                  onOpenVoiceSettings={modals.handleOpenVoiceSettings}
                  streaming={isStreamingActiveThread}
                  onStop={chat.handleStopActiveStream}
                  onSubmitDraft={chat.handleSubmitComposerDraft}
                />
              </div>
            </main>
          ) : null}

          {nav.isSplit ? (
            <div
              role="separator"
              tabIndex={0}
              aria-orientation="vertical"
              aria-label={copy.navDockSplit}
              aria-valuemin={32}
              aria-valuemax={68}
              aria-valuenow={Math.round(nav.splitLeftPct)}
              onPointerDown={nav.startSplitResize}
              onKeyDown={nav.onSplitKeyDown}
              className="split-resizer"
            />
          ) : null}

          {nav.workspaceView === 'watch' ? (
            <SurfaceBoundary
              loadingLabel={copy.surfaceLoadingLabel}
              slowHint={copy.surfaceLoadingSlowHint}
              errorLabel={copy.surfaceLoadFailed}
              staleErrorLabel={copy.surfaceLoadStaleFailed}
              reloadLabel={copy.surfaceReloadBtn}
              retryLabel={copy.surfaceRetryBtn}
            >
              <WatchWorkspace
                copy={copy}
                locale={locale}
                timezone={bootstrap.userState.timezone}
                externalProfiles={bootstrap.externalProfiles}
                docked={nav.isSplit}
                allowDockSplit={nav.isDesktopViewport}
                goals={bootstrap.goals}
                routines={bootstrap.routines}
                runs={bootstrap.runs}
                loading={!bootstrap.deskHydrated}
                focusGoal={nav.watchFocusRequest}
                onFocusConsumed={() => nav.setWatchFocusRequest(null)}
                onToggleDock={() => runCalmViewTransition(() => nav.setSplitDocked((v) => !v))}
                onDiscussInChat={chat.handleCiteToChat}
                onSelectStarterCategory={chat.handleSelectWatchStarter}
                onCreateGoal={workspace.handleCreateGoal}
                onPatchGoal={workspace.handlePatchGoal}
                onDeleteGoal={workspace.handleDeleteGoal}
                onCreateRoutine={workspace.handleCreateRoutine}
                onInspectRoutine={inspect.openInspectRoutine}
                onInspectRun={inspect.openInspectRun}
                onLibraryChanged={workspace.handleWatchLibraryChanged}
              />
            </SurfaceBoundary>
          ) : null}

          {nav.workspaceView === 'mailbox' ? (
            <SurfaceBoundary
              loadingLabel={copy.surfaceLoadingLabel}
              slowHint={copy.surfaceLoadingSlowHint}
              errorLabel={copy.surfaceLoadFailed}
              staleErrorLabel={copy.surfaceLoadStaleFailed}
              reloadLabel={copy.surfaceReloadBtn}
              retryLabel={copy.surfaceRetryBtn}
            >
              <MailboxWorkspace
                copy={copy}
                locale={locale}
                timezone={bootstrap.userState.timezone}
                docked={nav.isSplit}
                mailbox={bootstrap.mailboxData}
                loading={bootstrap.mailboxLoading}
                error={bootstrap.mailboxError}
                onRefresh={bootstrap.refreshMailbox}
                onOpenSettings={() => modals.handleOpenSettingsTab('security')}
                onSetupInChat={() => {
                  nav.setSplitDocked(false);
                  runCalmViewTransition(() => nav.setWorkspaceView('dialogue'));
                  nav.seedComposerIdempotent(copy.mailbox.setupInChatWhisper);
                }}
                onOpenThread={(threadId) => {
                  nav.setSplitDocked(false);
                  runCalmViewTransition(() => nav.setWorkspaceView('dialogue'));
                  nav.handleSelectThread(threadId);
                }}
                onOpenInboundBranch={workspace.handleOpenMailboxInboundBranch}
                onDeleteEmails={workspace.handleDeleteMailboxEmails}
              />
            </SurfaceBoundary>
          ) : null}

          {nav.workspaceView === 'browser' ? (
            <SurfaceBoundary
              loadingLabel={copy.surfaceLoadingLabel}
              slowHint={copy.surfaceLoadingSlowHint}
              errorLabel={copy.surfaceLoadFailed}
              staleErrorLabel={copy.surfaceLoadStaleFailed}
              reloadLabel={copy.surfaceReloadBtn}
              retryLabel={copy.surfaceRetryBtn}
            >
              <BrowserWorkspace
                copy={copy}
                locale={locale}
                docked={nav.isSplit}
                sessions={bootstrap.browserSessions}
                selectedSessionId={workspace.selectedBrowserSessionId}
                siteStates={bootstrap.browserSiteStates}
                bridgeStatus={bootstrap.browserBridgeStatus}
                pendingBrowserRequests={pendingBrowserRequests}
                busy={workspace.browserSessionBusy}
                onSelectSession={workspace.setSelectedBrowserSessionId}
                onOpenUrl={workspace.handleOpenBrowserUrl}
                onOpenExtensionTab={workspace.handleOpenExtensionTabSession}
                onUseExtensionTabInChat={workspace.handleUseExtensionTabInChat}
                onJumpToRequest={chat.handleJumpToRequestMessage}
                onSessionAction={workspace.handleBrowserSessionAction}
                onSaveLogin={workspace.handleSaveBrowserSiteLogin}
                onDeleteSiteState={workspace.handleDeleteBrowserSiteState}
                onCreateBridgePair={workspace.handleCreateBridgePair}
                onRevokeBridgeToken={workspace.handleRevokeBridgeToken}
                onRefresh={workspace.refreshBrowserWorkspace}
                onRefreshBridge={workspace.refreshBrowserBridgeStatus}
              />
            </SurfaceBoundary>
          ) : null}

          {nav.workspaceView === 'collection' ? (
            <SurfaceBoundary
              loadingLabel={copy.surfaceLoadingLabel}
              slowHint={copy.surfaceLoadingSlowHint}
              errorLabel={copy.surfaceLoadFailed}
              staleErrorLabel={copy.surfaceLoadStaleFailed}
              reloadLabel={copy.surfaceReloadBtn}
              retryLabel={copy.surfaceRetryBtn}
            >
              <CollectionWorkspace
                copy={copy}
                locale={locale}
                timezone={bootstrap.userState.timezone}
                resolvedTheme={prefs.resolvedTheme}
                docked={nav.isSplit}
                allowDockSplit={nav.isDesktopViewport}
                boards={bootstrap.boards}
                libraryItems={bootstrap.libraryItems}
                loading={!bootstrap.deskHydrated}
                goalRunIds={goalRunIds}
                trash={bootstrap.libraryTrash}
                selectedBoardId={nav.activeBoardId}
                selectedItemId={nav.selectedLibraryItemId}
                onSelectBoard={nav.setActiveBoardId}
                onSelectItem={nav.setSelectedLibraryItemId}
                onImmersiveStageChange={nav.setImmersiveAppStage}
                onToggleDock={() => runCalmViewTransition(() => nav.setSplitDocked((v) => !v))}
                onCiteToChat={chat.handleCiteToChat}
                onEditAppInChat={(title) =>
                  nav.seedComposerIdempotent(
                    `${copy.editAppInChatPrefix}${title}${copy.common.editAppInChatSuffix}`,
                  )
                }
                onUploadFile={workspace.handleUploadFile}
                onLoadTrash={workspace.handleLoadTrash}
                onRestoreLibraryItem={workspace.handleRestoreLibraryItem}
                onRestoreBoard={workspace.handleRestoreBoard}
                onPermanentDeleteLibraryItem={workspace.handlePermanentDeleteLibraryItem}
                onPermanentDeleteBoard={workspace.handlePermanentDeleteBoard}
                onEmptyTrash={workspace.handleEmptyTrash}
                onUpdateLibraryItem={workspace.handleUpdateLibraryItem}
                onLibraryItemSynced={workspace.handleLibraryItemSynced}
                onDeleteLibraryItem={workspace.handleDeleteLibraryItem}
                onPatchBoard={workspace.handlePatchBoard}
                onReorderBoards={workspace.handleReorderBoards}
                onDeleteBoard={workspace.handleDeleteBoard}
                onPromoteLibraryToBoard={workspace.handlePromoteLibraryToBoard}
                filesTreeRequest={nav.filesTreeRequest}
                onBulkTrash={workspace.handleBulkTrash}
                onBulkRestore={workspace.handleBulkRestore}
                onBulkPermanentDelete={workspace.handleBulkPermanentDelete}
              />
            </SurfaceBoundary>
          ) : null}
        </div>

        {/* Editorial 4-Document Reader & Editor (自述 / 心性 / 关于你 / 记忆) */}
        {modals.openDocKey !== null ? (
          <SurfaceBoundary
            loadingLabel={copy.surfaceLoadingLabel}
            slowHint={copy.surfaceLoadingSlowHint}
            errorLabel={copy.surfaceLoadFailed}
            staleErrorLabel={copy.surfaceLoadStaleFailed}
            reloadLabel={copy.surfaceReloadBtn}
            retryLabel={copy.surfaceRetryBtn}
            closeLabel={copy.closeLabel}
            onClose={() => modals.setOpenDocKey(null)}
            overlay
          >
            <EditorialDocView
              open
              docKey={modals.openDocKey}
              doc={openDocRecord}
              copy={copy}
              onClose={() => modals.setOpenDocKey(null)}
              onSave={modals.handleSaveIdentityDoc}
              onUndo={modals.handleUndoIdentityDoc}
            />
          </SurfaceBoundary>
        ) : null}

        {/* Search Modal */}
        {modals.searchOpen ? (
          <SurfaceBoundary
            loadingLabel={copy.surfaceLoadingLabel}
            slowHint={copy.surfaceLoadingSlowHint}
            errorLabel={copy.surfaceLoadFailed}
            staleErrorLabel={copy.surfaceLoadStaleFailed}
            reloadLabel={copy.surfaceReloadBtn}
            retryLabel={copy.surfaceRetryBtn}
            closeLabel={copy.closeLabel}
            onClose={() => modals.setSearchOpen(false)}
            overlay
          >
            <SearchDialog
              open
              copy={copy}
              locale={locale}
              onClose={() => modals.setSearchOpen(false)}
              onRunSearch={modals.handleRunSearch}
              onSelectThread={(threadId, messageId) => {
                if (messageId) {
                  chat.focusRequestMessageInDialogue(threadId, messageId);
                } else {
                  nav.handleSelectThread(threadId);
                }
              }}
              onSelectLibraryItem={nav.openLibraryItemOrBoard}
              onSelectBoard={(boardId) => {
                nav.setSelectedLibraryItemId(null);
                nav.setActiveBoardId(boardId);
                runCalmViewTransition(() => nav.setWorkspaceView('collection'));
              }}
              onSelectGoal={(goalId) => {
                nav.setActiveBoardId(null);
                nav.setSelectedLibraryItemId(null);
                nav.setWatchFocusRequest((prev) => ({
                  goalId,
                  nonce: (prev?.nonce ?? 0) + 1,
                }));
                runCalmViewTransition(() => nav.setWorkspaceView('watch'));
              }}
              onSelectWorkspaceFile={(goalId, path, rev) => {
                nav.setActiveBoardId(null);
                nav.setSelectedLibraryItemId(null);
                nav.setWatchFocusRequest((prev) => ({
                  goalId,
                  nonce: (prev?.nonce ?? 0) + 1,
                  filePath: path,
                  ...(rev === undefined ? {} : { rev }),
                }));
                runCalmViewTransition(() => nav.setWorkspaceView('watch'));
              }}
              onSelectFile={nav.openCollectionFile}
            />
          </SurfaceBoundary>
        ) : null}

        {/* Workspace-visible transient notice when ComposerIsland is unmounted */}
        {!nav.showDialoguePane && note.transientNote ? (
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
            <span className="min-w-0 break-words">{note.transientNote}</span>
            {note.transientAction ? (
              <button
                type="button"
                onClick={() => {
                  const act = note.transientAction;
                  note.clearTransientNote();
                  act?.onAction();
                }}
                className="ailora-hit rounded-lg px-2.5 py-1 text-xs font-medium border-0 cursor-pointer shrink-0"
                style={{
                  background: 'var(--ailora-accent-seal)',
                  color: 'var(--ailora-accent-seal-ink)',
                }}
              >
                {note.transientAction.label}
              </button>
            ) : null}
            <button
              type="button"
              aria-label={copy.closeLabel}
              onClick={note.clearTransientNote}
              className="ailora-hit inline-flex items-center justify-center rounded-lg border-0 bg-transparent p-1 cursor-pointer shrink-0"
              style={{ color: 'var(--ailora-text-muted)' }}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        ) : null}

        {/* Quiet Settings Modal */}
        {modals.settingsOpen ? (
          <SurfaceBoundary
            loadingLabel={copy.surfaceLoadingLabel}
            slowHint={copy.surfaceLoadingSlowHint}
            errorLabel={copy.surfaceLoadFailed}
            staleErrorLabel={copy.surfaceLoadStaleFailed}
            reloadLabel={copy.surfaceReloadBtn}
            retryLabel={copy.surfaceRetryBtn}
            closeLabel={copy.closeLabel}
            onClose={() => modals.setSettingsOpen(false)}
            overlay
          >
            <SettingsDialog
              open={modals.settingsOpen}
              initialTab={modals.settingsInitialTab}
              onActiveTabChange={modals.handleSelectSettingsTab}
              copy={copy}
              themePref={prefs.themePref}
              locale={locale}
              uiPrefs={prefs.uiPrefs}
              liveVideoEnabled={bootstrap.liveVideoEnabled}
              isCustomAvatar={bootstrap.avatarConfig?.kind === 'custom_file'}
              memoryPaused={Boolean(bootstrap.userState.memory_paused)}
              activeThreadId={threadMsgs.activeThreadId}
              activeThreadTitle={activeThreadRecord?.title}
              activeThreadKind={activeThreadRecord?.kind === 'branch' ? 'branch' : 'main'}
              timezone={bootstrap.userState.timezone}
              devices={bootstrap.devices}
              currentDeviceId={bootstrap.currentDeviceId}
              latestInvite={modals.latestInvite}
              modelConfig={bootstrap.modelConfig}
              modelConfigError={bootstrap.modelConfigError}
              catalog={modals.bundledCatalog}
              vaultCredentials={modals.vaultCredentials}
              personalVault={modals.personalVault}
              browserSiteStates={bootstrap.browserSiteStates}
              onDeleteBrowserSiteState={modals.handleDeleteBrowserSiteStateSettings}
              emailAccounts={bootstrap.emailAccounts}
              plugins={bootstrap.plugins}
              mcpServers={bootstrap.mcpServers}
              backupPreview={modals.backupPreview}
              approvalPolicy={modals.approvalPolicy}
              authorizations={bootstrap.authorizations}
              usageBreakdown={modals.usageBreakdown}
              usageLoading={modals.usageLoading}
              usageRange={modals.usageRange}
              onClose={() => modals.setSettingsOpen(false)}
              onSelectTheme={prefs.handleSelectTheme}
              onSelectLocale={modals.handleSelectLocale}
              onPatchUiPrefs={prefs.patchUiPrefs}
              onToggleLiveVideo={modals.handleToggleLiveVideo}
              onRestoreDefaultAvatar={modals.handleRestoreDefaultAvatar}
              onToggleMemoryPaused={modals.handleToggleMemoryPaused}
              onCreateInvite={modals.handleCreateInvite}
              onRevokeDevice={modals.handleRevokeDevice}
              onRefreshDevices={modals.handleRefreshDevices}
              runnerEnabled={bootstrap.runnerEnabled}
              runnerDevices={bootstrap.runnerDevices}
              runnerPublicOrigin={bootstrap.runnerPublicOrigin}
              runnerAllowInsecureLoopback={bootstrap.runnerAllowInsecureLoopback}
              localHostRunner={bootstrap.localHostRunner}
              externalProfiles={bootstrap.externalProfiles}
              hostAgents={modals.hostAgents}
              hostAgentsLoading={modals.hostAgentsLoading}
              hostAgentsError={modals.hostAgentsError}
              onRefreshHostAgents={modals.handleRefreshHostAgents}
              latestRunnerPairing={modals.latestRunnerPairing}
              onCreateRunnerPairing={modals.handleCreateRunnerPairing}
              onRevokeRunnerDevice={modals.handleRevokeRunnerDevice}
              onEnableLocalHostRunner={modals.handleEnableLocalHostRunner}
              onDisableLocalHostRunner={modals.handleDisableLocalHostRunner}
              onInstallHostAgent={modals.handleInstallHostAgent}
              onPollHostAgentInstall={modals.handlePollHostAgentInstall}
              onStartHostAgentLogin={modals.handleStartHostAgentLogin}
              onSubmitHostAgentLogin={modals.handleSubmitHostAgentLogin}
              onPollHostAgentLogin={modals.handlePollHostAgentLogin}
              onCancelHostAgentLogin={modals.handleCancelHostAgentLogin}
              onSaveModelConfig={modals.handleSaveModelConfig}
              onTestModel={modals.handleTestModel}
              onSaveCredential={modals.handleSaveCredential}
              onDeleteCredential={modals.handleDeleteCredential}
              onCreatePersonalVaultItem={modals.handleCreatePersonalVaultItem}
              onUpdatePersonalVaultItem={modals.handleUpdatePersonalVaultItem}
              onDeletePersonalVaultItem={modals.handleDeletePersonalVaultItem}
              onCreateEmailAccount={modals.handleCreateEmailAccount}
              onUpdateEmailAccount={modals.handleUpdateEmailAccount}
              onDeleteEmailAccount={modals.handleDeleteEmailAccount}
              onTestEmailAccount={modals.handleTestEmailAccount}
              onImportPlugin={modals.handleImportPlugin}
              onConfirmPluginImport={modals.handleConfirmPluginImport}
              onTogglePlugin={modals.handleTogglePlugin}
              onDeletePlugin={modals.handleDeletePlugin}
              onPluginComponentAction={modals.handlePluginComponentAction}
              onCreateMcpServer={modals.handleCreateMcpServer}
              onPatchMcpServer={modals.handlePatchMcpServer}
              onDeleteMcpServer={modals.handleDeleteMcpServer}
              onTestMcpServer={modals.handleTestMcpServer}
              onReconnectMcpServer={modals.handleReconnectMcpServer}
              onPatchPluginComponent={modals.handlePatchPluginComponent}
              onAuditPlugins={modals.handleAuditPlugins}
              onPatchApprovalPolicy={modals.handlePatchApprovalPolicy}
              onRevokeAuthorization={modals.handleRevokeAuthorization}
              onResetPermissions={modals.handleResetPermissions}
              onChangeUsageRange={modals.handleChangeUsageRange}
              onExportBackup={modals.handleExportBackup}
              onExportBackupZip={modals.handleExportBackupZip}
              onExportBackupEncrypted={modals.handleExportBackupEncrypted}
              onRestoreBackup={modals.handleRestoreBackup}
              onRestoreBackupArchive={modals.handleRestoreBackupArchive}
              onPreviewReset={modals.handlePreviewReset}
              onSystemReset={modals.handleSystemReset}
            />
          </SurfaceBoundary>
        ) : null}

        {/* Receipt Drawer */}
        {showReceiptEntry && modals.receiptMessageId ? (
          <SurfaceBoundary
            loadingLabel={copy.surfaceLoadingLabel}
            slowHint={copy.surfaceLoadingSlowHint}
            errorLabel={copy.surfaceLoadFailed}
            staleErrorLabel={copy.surfaceLoadStaleFailed}
            reloadLabel={copy.surfaceReloadBtn}
            retryLabel={copy.surfaceRetryBtn}
            closeLabel={copy.closeLabel}
            onClose={() => modals.setReceiptMessageId(null)}
            overlay
          >
            <ReceiptDrawer
              open
              messageId={modals.receiptMessageId}
              copy={copy}
              locale={locale}
              timezone={bootstrap.userState.timezone}
              onClose={() => modals.setReceiptMessageId(null)}
            />
          </SurfaceBoundary>
        ) : null}

        {/* Footprint Floating Detail Modal */}
        {inspect.inspectRunOpen ? (
          <SurfaceBoundary
            loadingLabel={copy.surfaceLoadingLabel}
            slowHint={copy.surfaceLoadingSlowHint}
            errorLabel={copy.surfaceLoadFailed}
            staleErrorLabel={copy.surfaceLoadStaleFailed}
            reloadLabel={copy.surfaceReloadBtn}
            retryLabel={copy.surfaceRetryBtn}
            closeLabel={copy.closeLabel}
            onClose={inspect.closeInspectRun}
            overlay
          >
            <FootprintDetailDialog
              open
              detail={inspect.inspectRunDetail}
              liveActivity={
                inspect.inspectRunDetail
                  ? (bootstrap.liveActivityByRunId[inspect.inspectRunDetail.run.id] ??
                    inspect.inspectRunDetail.live_activity ??
                    null)
                  : null
              }
              loading={inspect.inspectRunLoading}
              error={inspect.inspectRunError}
              onRetry={inspect.retryInspectRun}
              displayName={bootstrap.displayName}
              copy={copy}
              locale={locale}
              timezone={bootstrap.userState.timezone}
              onClose={inspect.closeInspectRun}
              onStopRun={inspect.handleStopRun}
              onPauseRun={inspect.handlePauseRun}
              onResumeRun={inspect.handleResumeRun}
              onSteerRun={inspect.handleSteerRun}
              onOpenLibraryItem={(libraryItemId) => {
                inspect.closeInspectRun();
                nav.openLibraryItemOrBoard(libraryItemId);
              }}
              onOpenBoard={(boardId) => {
                inspect.closeInspectRun();
                nav.setSelectedLibraryItemId(null);
                nav.setActiveBoardId(boardId);
                runCalmViewTransition(() => nav.setWorkspaceView('collection'));
              }}
              onDecideCheckpoint={chat.handleDecideCheckpoint}
              onReissueApproval={chat.handleReissueApproval}
              onDismissApproval={chat.handleDismissApproval}
            />
          </SurfaceBoundary>
        ) : null}

        {/* Request Ledger Detail Floating Modal */}
        {inspect.inspectRequestOpen ? (
          <SurfaceBoundary
            loadingLabel={copy.surfaceLoadingLabel}
            slowHint={copy.surfaceLoadingSlowHint}
            errorLabel={copy.surfaceLoadFailed}
            staleErrorLabel={copy.surfaceLoadStaleFailed}
            reloadLabel={copy.surfaceReloadBtn}
            retryLabel={copy.surfaceRetryBtn}
            closeLabel={copy.closeLabel}
            onClose={inspect.closeInspectRequest}
            overlay
          >
            <RequestDetailDialog
              open
              detail={inspect.inspectRequestDetail}
              loading={inspect.inspectRequestLoading}
              locale={locale}
              timezone={bootstrap.userState.timezone}
              copy={copy}
              onClose={inspect.closeInspectRequest}
              onJumpToThread={chat.handleJumpToRequestMessage}
              onOpenRun={(runId) => {
                inspect.closeInspectRequest();
                inspect.openInspectRun(runId);
              }}
              onDecideProposal={inspect.handleDecideProposalInDialog}
              onDecideCheckpoint={chat.handleDecideCheckpoint}
              onReissueApproval={chat.handleReissueApproval}
              onDismissApproval={chat.handleDismissApproval}
              onDecidePluginCard={inspect.handleDecidePluginCardInDialog}
              onDecideApproval={inspect.handleDecideApprovalInDialog}
              onOpenAttachment={(libraryItemId) => {
                inspect.closeInspectRequest();
                nav.openLibraryItemOrBoard(libraryItemId);
              }}
            />
          </SurfaceBoundary>
        ) : null}

        {/* Browser Session Detail Floating Modal */}
        {inspect.inspectBrowserSession !== null ? (
          <SurfaceBoundary
            loadingLabel={copy.surfaceLoadingLabel}
            slowHint={copy.surfaceLoadingSlowHint}
            errorLabel={copy.surfaceLoadFailed}
            staleErrorLabel={copy.surfaceLoadStaleFailed}
            reloadLabel={copy.surfaceReloadBtn}
            retryLabel={copy.surfaceRetryBtn}
            closeLabel={copy.closeLabel}
            onClose={inspect.closeInspectBrowserSession}
            overlay
          >
            <BrowserSessionDialog
              session={inspect.inspectBrowserSession}
              copy={copy}
              busy={workspace.browserSessionBusy}
              savingLogin={workspace.browserSavingLogin}
              savedOrigins={workspace.browserSavedOrigins}
              onClose={inspect.closeInspectBrowserSession}
              onAction={(sessionId, action, options) => {
                void workspace.handleBrowserSessionAction(sessionId, action, options);
              }}
              onSaveLogin={(sessionId) => {
                void workspace.handleSaveBrowserSiteLogin(sessionId);
              }}
              onOpenWorkspace={(sessionId) => {
                workspace.setSelectedBrowserSessionId(sessionId);
                nav.setSplitDocked(false);
                nav.setActiveBoardId(null);
                nav.setSelectedLibraryItemId(null);
                runCalmViewTransition(() => nav.setWorkspaceView('browser'));
                void workspace.refreshBrowserWorkspace();
              }}
            />
          </SurfaceBoundary>
        ) : null}

        {/* Commitment Detail Floating Modal */}
        {inspect.inspectRoutineOpen ? (
          <SurfaceBoundary
            loadingLabel={copy.surfaceLoadingLabel}
            slowHint={copy.surfaceLoadingSlowHint}
            errorLabel={copy.surfaceLoadFailed}
            staleErrorLabel={copy.surfaceLoadStaleFailed}
            reloadLabel={copy.surfaceReloadBtn}
            retryLabel={copy.surfaceRetryBtn}
            closeLabel={copy.closeLabel}
            onClose={inspect.closeInspectRoutine}
            overlay
          >
            <CommitmentDetailDialog
              open
              detail={inspect.inspectRoutineDetail}
              loading={inspect.inspectRoutineLoading}
              error={inspect.inspectRoutineError}
              onRetry={inspect.retryInspectRoutine}
              copy={copy}
              locale={locale}
              timezone={bootstrap.userState.timezone}
              externalProfiles={bootstrap.externalProfiles}
              onClose={inspect.closeInspectRoutine}
              onToggleEnabled={inspect.handleToggleRoutineEnabled}
              onChangePermission={inspect.handleChangeRoutinePermission}
              onChangeExecutionBackend={inspect.handleChangeRoutineExecutionBackend}
              onEditInChat={nav.seedComposerIdempotent}
              onTriggerNow={inspect.handleTriggerRoutineNow}
              onDelete={inspect.handleDeleteRoutine}
              onInspectRun={inspect.openInspectRun}
            />
          </SurfaceBoundary>
        ) : null}

        {!nav.immersiveChromeHidden ? (
          <MobileBottomNav
            activeWorkspace={nav.workspaceView === 'dialogue' ? 'chat' : nav.workspaceView}
            copy={copy}
            hidden={nav.mobileBranchSheetOpen || anyModalOpen || nav.companionPanelOpen}
            unreadMailCount={bootstrap.mailboxData?.summary.unhandled_count ?? 0}
            watchBadgeCount={bootstrap.goals.filter((g) => g.status === 'active').length}
            activeCloudBrowserCount={activeCloudBrowserCount}
            onSelectWorkspace={(tab) => {
              nav.setSplitDocked(false);
              nav.setActiveBoardId(null);
              nav.setSelectedLibraryItemId(null);
              if (tab === 'chat') {
                if (nav.workspaceView === 'dialogue') {
                  nav.setMobileBranchSheetOpen((open) => !open);
                  return;
                }
                nav.setMobileBranchSheetOpen(false);
                runCalmViewTransition(() => nav.setWorkspaceView('dialogue'));
              } else if (tab === 'watch') {
                nav.setMobileBranchSheetOpen(false);
                runCalmViewTransition(() => nav.setWorkspaceView('watch'));
              } else if (tab === 'collection') {
                nav.setMobileBranchSheetOpen(false);
                runCalmViewTransition(() => nav.setWorkspaceView('collection'));
              } else if (tab === 'mailbox') {
                nav.setMobileBranchSheetOpen(false);
                runCalmViewTransition(() => nav.setWorkspaceView('mailbox'));
                void bootstrap.refreshMailbox();
              } else if (tab === 'browser') {
                nav.setMobileBranchSheetOpen(false);
                runCalmViewTransition(() => nav.setWorkspaceView('browser'));
                void workspace.refreshBrowserWorkspace();
              }
            }}
          />
        ) : null}
      </div>
    </AiloraMotionProvider>
  );
}
