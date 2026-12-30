import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { ThemeId, ThemePreference } from '@ailora/design-tokens';
import { useHashLocation } from 'wouter/use-hash-location';
import { ailoraApi } from '../lib/api.js';
import type { CopyBundle } from '../lib/i18n.js';
import { runCalmViewTransition } from '../lib/motion.js';
import { getSavedSplitPct, SPLIT_LEFT_STORAGE_KEY } from '../lib/pending-sends.js';
import {
  applyClientTheme,
  applyFontScale,
  applyMotionIntensity,
  getSavedFontScale,
  getSavedMotionIntensity,
  getSavedThemePreference,
} from '../lib/theme.js';
import type {
  BoardRecord,
  CompanionTab,
  LocaleCode,
  RunDetailPayload,
  UiPrefs,
  WorkspaceView,
} from '../lib/types.js';
import {
  EMPTY_COMPOSER_DRAFT,
  type ComposerDraft,
  type ComposerHandle,
} from '../components/composer/ComposerIsland.js';
import { boardsListQueryOptions, libraryListQueryOptions } from '../queries/index.js';
import { useStreamStore } from '../stores/stream-store.js';

export interface WatchFocusRequest {
  readonly goalId: string;
  readonly nonce: number;
  readonly filePath?: string | undefined;
  readonly rev?: number | undefined;
}

export interface FilesTreeRequest {
  readonly path?: string | undefined;
  readonly nonce: number;
}

/**
 * Owns client theme preference, resolved theme, and serialized optimistic UI preference saves.
 */
export function useDeskPreferences() {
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

  const handleSelectTheme = useCallback((pref: ThemePreference) => {
    setThemePref(pref);
    // Do NOT trigger a nested startViewTransition here; AnimatedThemeToggler owns the single circular wipe.
    const resolved = applyClientTheme(pref, { animate: false });
    setResolvedTheme(resolved);
    void ailoraApi.patchSettings({ theme_id: resolved }).catch(() => undefined);
  }, []);

  const patchUiPrefs = useCallback(async (patch: Partial<UiPrefs>) => {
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
  }, []);

  const resetPreferencesOnDay0 = useCallback(() => {
    setThemePref('cotton-paper');
    setResolvedTheme(applyClientTheme('cotton-paper'));
    applyFontScale('comfortable');
    applyMotionIntensity('full');
  }, []);

  return {
    themePref,
    setThemePref,
    resolvedTheme,
    handleSelectTheme,
    uiPrefs,
    setUiPrefs,
    patchUiPrefs,
    resetPreferencesOnDay0,
  };
}

export interface UseDeskNavigationOptions {
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly boards: readonly BoardRecord[];
  readonly setActiveThreadId: Dispatch<SetStateAction<string>>;
  readonly loadMessagesForThread: (threadId: string) => Promise<void>;
}

export interface UseDeskNavigationResult {
  readonly ribbonOpen: boolean;
  readonly setRibbonOpen: Dispatch<SetStateAction<boolean>>;
  readonly mobileBranchSheetOpen: boolean;
  readonly setMobileBranchSheetOpen: Dispatch<SetStateAction<boolean>>;
  readonly companionPanelOpen: boolean;
  readonly setCompanionPanelOpen: Dispatch<SetStateAction<boolean>>;
  readonly companionTab: CompanionTab;
  readonly setCompanionTab: Dispatch<SetStateAction<CompanionTab>>;
  readonly workspaceView: WorkspaceView;
  readonly setWorkspaceView: Dispatch<SetStateAction<WorkspaceView>>;
  readonly watchFocusRequest: WatchFocusRequest | null;
  readonly setWatchFocusRequest: Dispatch<SetStateAction<WatchFocusRequest | null>>;
  readonly splitDocked: boolean;
  readonly setSplitDocked: Dispatch<SetStateAction<boolean>>;
  readonly splitLeftPct: number;
  readonly isResizingSplit: boolean;
  readonly isDesktopViewport: boolean;
  readonly activeBoardId: string | null;
  readonly setActiveBoardId: Dispatch<SetStateAction<string | null>>;
  readonly selectedLibraryItemId: string | null;
  readonly setSelectedLibraryItemId: Dispatch<SetStateAction<string | null>>;
  readonly immersiveAppStage: boolean;
  readonly setImmersiveAppStage: Dispatch<SetStateAction<boolean>>;
  readonly filesTreeRequest: FilesTreeRequest | null;
  readonly workspaceContainerRef: RefObject<HTMLDivElement | null>;

  readonly composerIslandRef: MutableRefObject<ComposerHandle | null>;
  readonly composerDraftRef: MutableRefObject<ComposerDraft>;
  readonly runComposerOp: (op: (handle: ComposerHandle) => void) => void;
  readonly handleComposerMounted: (handle: ComposerHandle) => void;
  readonly seedComposerIdempotent: (
    prefix: string,
    options?: { readonly skipViewSwitch?: boolean },
  ) => void;

  readonly immersiveChromeHidden: boolean;
  readonly isSplit: boolean;
  readonly showDialoguePane: boolean;
  readonly showDialoguePaneRef: MutableRefObject<boolean>;

  readonly handleClickCompanion: () => void;
  readonly handleSelectThread: (threadId: string) => void;
  readonly openCollectionFile: (path?: string) => void;
  readonly openLibraryItemOrBoard: (libraryItemId: string) => void;
  readonly startSplitResize: (evt: React.PointerEvent<HTMLDivElement>) => void;
  readonly onSplitKeyDown: (evt: React.KeyboardEvent<HTMLDivElement>) => void;
  readonly resetNavigationOnDay0: () => void;
}

export function useDeskNavigation({
  copy,
  locale,
  boards,
  setActiveThreadId,
  loadMessagesForThread,
}: UseDeskNavigationOptions): UseDeskNavigationResult {
  const queryClient = useQueryClient();

  const [ribbonOpen, setRibbonOpen] = useState(false);
  const [mobileBranchSheetOpen, setMobileBranchSheetOpen] = useState(false);
  const [companionPanelOpen, setCompanionPanelOpen] = useState(false);
  const [companionTab, setCompanionTab] = useState<CompanionTab>('tracks');
  const [workspaceView, setWorkspaceView] = useState<WorkspaceView>('dialogue');
  const [watchFocusRequest, setWatchFocusRequest] = useState<WatchFocusRequest | null>(null);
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
  const [filesTreeRequest, setFilesTreeRequest] = useState<FilesTreeRequest | null>(null);

  const workspaceContainerRef = useRef<HTMLDivElement | null>(null);
  const composerIslandRef = useRef<ComposerHandle | null>(null);
  const composerDraftRef = useRef<ComposerDraft>(EMPTY_COMPOSER_DRAFT);
  const pendingComposerOpsRef = useRef<Array<(handle: ComposerHandle) => void>>([]);
  const openLibrarySeqRef = useRef(0);
  const workspaceViewRef = useRef(workspaceView);
  workspaceViewRef.current = workspaceView;
  const selectedLibraryItemIdRef = useRef(selectedLibraryItemId);
  selectedLibraryItemIdRef.current = selectedLibraryItemId;

  const isSplit = splitDocked && isDesktopViewport && workspaceView !== 'dialogue';
  const showDialoguePane = workspaceView === 'dialogue' || isSplit;
  const showDialoguePaneRef = useRef(showDialoguePane);
  showDialoguePaneRef.current = showDialoguePane;

  const isUnSplitImmersiveApp =
    workspaceView === 'collection' && immersiveAppStage && (!splitDocked || !isDesktopViewport);
  const immersiveChromeHidden = isUnSplitImmersiveApp;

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

  const handleSelectThread = useCallback(
    (threadId: string) => {
      setActiveThreadId(threadId);
      setSplitDocked(false);
      setActiveBoardId(null);
      setSelectedLibraryItemId(null);
      runCalmViewTransition(() => setWorkspaceView('dialogue'));
      void loadMessagesForThread(threadId);
    },
    [loadMessagesForThread, setActiveThreadId],
  );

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
        queryClient.fetchQuery({ ...boardsListQueryOptions(), staleTime: 0 }).catch(() => null),
        queryClient.fetchQuery({ ...libraryListQueryOptions(), staleTime: 0 }).catch(() => null),
      ]).then(([boardRes]) => {
        if (seq !== openLibrarySeqRef.current) return;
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
    [boards, queryClient],
  );

  const openCollectionFile = useCallback((path?: string) => {
    setActiveBoardId(null);
    setSelectedLibraryItemId(null);
    setFilesTreeRequest((prev) => {
      const nonce = (prev?.nonce ?? 0) + 1;
      return path ? { path, nonce } : { nonce };
    });
    runCalmViewTransition(() => setWorkspaceView('collection'));
  }, []);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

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

  useEffect(() => {
    if (workspaceView !== 'collection') {
      setImmersiveAppStage(false);
    }
  }, [workspaceView]);

  useEffect(() => {
    if (!isUnSplitImmersiveApp) return;
    setCompanionPanelOpen(false);
    setMobileBranchSheetOpen(false);
  }, [isUnSplitImmersiveApp]);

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

  const resetNavigationOnDay0 = useCallback(() => {
    pendingComposerOpsRef.current = [];
    composerDraftRef.current = EMPTY_COMPOSER_DRAFT;
    composerIslandRef.current?.clearDraft();
    setActiveBoardId(null);
    setSelectedLibraryItemId(null);
    setWorkspaceView('dialogue');
    setSplitDocked(false);
    setCompanionPanelOpen(false);
  }, []);

  return {
    ribbonOpen,
    setRibbonOpen,
    mobileBranchSheetOpen,
    setMobileBranchSheetOpen,
    companionPanelOpen,
    setCompanionPanelOpen,
    companionTab,
    setCompanionTab,
    workspaceView,
    setWorkspaceView,
    watchFocusRequest,
    setWatchFocusRequest,
    splitDocked,
    setSplitDocked,
    splitLeftPct,
    isResizingSplit,
    isDesktopViewport,
    activeBoardId,
    setActiveBoardId,
    selectedLibraryItemId,
    setSelectedLibraryItemId,
    immersiveAppStage,
    setImmersiveAppStage,
    filesTreeRequest,
    workspaceContainerRef,

    composerIslandRef,
    composerDraftRef,
    runComposerOp,
    handleComposerMounted,
    seedComposerIdempotent,

    immersiveChromeHidden,
    isSplit,
    showDialoguePane,
    showDialoguePaneRef,

    handleClickCompanion,
    handleSelectThread,
    openCollectionFile,
    openLibraryItemOrBoard,
    startSplitResize,
    onSplitKeyDown,
    resetNavigationOnDay0,
  };
}

export interface UseDeskGlobalEffectsOptions {
  readonly authStatus: 'checking' | 'unpaired' | 'onboarding_model' | 'paired';
  readonly activeThreadId: string;
  readonly activeThreadIdRef: MutableRefObject<string>;
  readonly mobileBranchSheetOpen: boolean;
  readonly companionPanelOpen: boolean;
  readonly anyModalOpen: boolean;
  readonly inspectRunDetail: RunDetailPayload | null;
  readonly setCompanionPanelOpen: Dispatch<SetStateAction<boolean>>;
  readonly setWorkspaceView: Dispatch<SetStateAction<WorkspaceView>>;
  readonly setActiveBoardId: Dispatch<SetStateAction<string | null>>;
  readonly setSelectedLibraryItemId: Dispatch<SetStateAction<string | null>>;
  readonly dismissThreadAlert: (threadId: string) => void;
  readonly reconcileRunDetailActivity: (detail: RunDetailPayload | null) => void;
  readonly onStopActiveStream: () => void;
  readonly onOpenSearch: () => void;
  readonly onOpenSettings: () => void;
  readonly onOpenCollectionFile: (path?: string) => void;
  readonly onRefreshMailbox: () => Promise<void>;
  readonly onRefreshBrowserWorkspace: () => Promise<void>;
}

/**
 * Global keyboard shortcuts, Escape handling, wouter hash deep-links, and cross-hook
 * reconciliation effects executed once all desk hooks are initialized.
 */
export function useDeskGlobalEffects({
  authStatus,
  activeThreadId,
  activeThreadIdRef,
  mobileBranchSheetOpen,
  companionPanelOpen,
  anyModalOpen,
  inspectRunDetail,
  setCompanionPanelOpen,
  setWorkspaceView,
  setActiveBoardId,
  setSelectedLibraryItemId,
  dismissThreadAlert,
  reconcileRunDetailActivity,
  onStopActiveStream,
  onOpenSearch,
  onOpenSettings,
  onOpenCollectionFile,
  onRefreshMailbox,
  onRefreshBrowserWorkspace,
}: UseDeskGlobalEffectsOptions): void {
  const [hashPath] = useHashLocation();

  useEffect(() => {
    dismissThreadAlert(activeThreadId);
  }, [activeThreadId, dismissThreadAlert]);

  useEffect(() => {
    reconcileRunDetailActivity(inspectRunDetail);
  }, [inspectRunDetail, reconcileRunDetailActivity]);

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
      if (mobileBranchSheetOpen || anyModalOpen) return;
      if (useStreamStore.getState().byThread[activeThreadIdRef.current] !== undefined) {
        evt.preventDefault();
        onStopActiveStream();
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
    activeThreadIdRef,
    anyModalOpen,
    companionPanelOpen,
    mobileBranchSheetOpen,
    onStopActiveStream,
    setCompanionPanelOpen,
  ]);

  // Desktop keyboard shortcuts: Cmd/Ctrl+K search, Cmd/Ctrl+, settings, Cmd/Ctrl+Shift+P quick files.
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
        onOpenSearch();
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
        onOpenSettings();
        return;
      }
      if (key === 'p' && evt.shiftKey) {
        evt.preventDefault();
        onOpenCollectionFile();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [mobileBranchSheetOpen, onOpenCollectionFile, onOpenSearch, onOpenSettings]);

  // Consume one-shot workspace hash deep links via wouter's `useHashLocation` (ADR-0114).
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
      void onRefreshMailbox();
      consumed = true;
    } else if (pathPart === '/browser') {
      setWorkspaceView('browser');
      void onRefreshBrowserWorkspace();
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
  }, [
    authStatus,
    hashPath,
    onRefreshBrowserWorkspace,
    onRefreshMailbox,
    setActiveBoardId,
    setSelectedLibraryItemId,
    setWorkspaceView,
  ]);
}
