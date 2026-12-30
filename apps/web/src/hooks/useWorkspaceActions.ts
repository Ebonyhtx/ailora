import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ailoraApi } from '../lib/api.js';
import { formatLocalizedError } from '../lib/errors.js';
import type { CopyBundle } from '../lib/i18n.js';
import { runCalmViewTransition } from '../lib/motion.js';
import { buildUploadTitle } from '../lib/upload-title.js';
import type {
  AppIconSpec,
  BoardRecord,
  BrowserSiteStateRecord,
  GoalRecord,
  LibraryItemRecord,
  LocaleCode,
  RoutineRecord,
  TrashListPayload,
  WorkspaceView,
} from '../lib/types.js';
import {
  browserBridgeStatusQueryOptions,
  browserSiteStatesQueryOptions,
  patchBrowserSessionInCache,
  queryKeys,
} from '../queries/index.js';

export interface UseWorkspaceActionsOptions {
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly activeThreadId: string;
  readonly activeThreadIdRef: MutableRefObject<string>;
  readonly boards: readonly BoardRecord[];
  readonly libraryItems: readonly LibraryItemRecord[];
  readonly browserSiteStates: readonly BrowserSiteStateRecord[];
  readonly activeBoardId: string | null;
  readonly setActiveBoardId: Dispatch<SetStateAction<string | null>>;
  readonly selectedLibraryItemId: string | null;
  readonly setSelectedLibraryItemId: Dispatch<SetStateAction<string | null>>;
  readonly setWorkspaceView: Dispatch<SetStateAction<WorkspaceView>>;
  readonly setSplitDocked: Dispatch<SetStateAction<boolean>>;
  readonly refreshMailbox: () => Promise<void>;
  readonly handleSelectThread: (threadId: string) => void;
  readonly loadMessagesForThread: (threadId: string) => Promise<void>;
  readonly seedComposerIdempotent: (
    prefix: string,
    options?: { readonly skipViewSwitch?: boolean },
  ) => void;
  readonly showTransientNote: (
    text: string,
    action?: { readonly label: string; readonly onAction: () => void } | undefined,
  ) => void;
}

export function useWorkspaceActions({
  copy,
  locale,
  activeThreadId,
  activeThreadIdRef,
  boards,
  libraryItems,
  browserSiteStates,
  activeBoardId,
  setActiveBoardId,
  selectedLibraryItemId,
  setSelectedLibraryItemId,
  setWorkspaceView,
  setSplitDocked,
  refreshMailbox,
  handleSelectThread,
  loadMessagesForThread,
  seedComposerIdempotent,
  showTransientNote,
}: UseWorkspaceActionsOptions) {
  const queryClient = useQueryClient();

  const [selectedBrowserSessionId, setSelectedBrowserSessionId] = useState<string | null>(null);
  const [browserSessionBusy, setBrowserSessionBusy] = useState(false);
  const [browserSavingLogin, setBrowserSavingLogin] = useState(false);
  const browserBusyCountRef = useRef(0);

  const beginBrowserBusy = useCallback(() => {
    browserBusyCountRef.current += 1;
    setBrowserSessionBusy(true);
  }, []);

  const endBrowserBusy = useCallback(() => {
    browserBusyCountRef.current = Math.max(0, browserBusyCountRef.current - 1);
    setBrowserSessionBusy(browserBusyCountRef.current > 0);
  }, []);

  // --- Browser workspace ---
  const refreshBrowserSessions = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: queryKeys.browser.sessions(),
        exact: true,
        refetchType: 'active',
      }),
      queryClient.invalidateQueries({
        queryKey: queryKeys.browser.sessionDetails(),
        refetchType: 'active',
      }),
    ]);
  }, [queryClient]);

  const refreshBrowserSiteStates = useCallback(async () => {
    try {
      await queryClient.fetchQuery({ ...browserSiteStatesQueryOptions(), staleTime: 0 });
    } catch {
      // ignore transient errors
    }
  }, [queryClient]);

  const refreshBrowserBridgeStatus = useCallback(async () => {
    try {
      await queryClient.fetchQuery({ ...browserBridgeStatusQueryOptions(), staleTime: 0 });
    } catch {
      // ignore transient errors
    }
  }, [queryClient]);

  const refreshBrowserWorkspace = useCallback(async () => {
    await Promise.all([
      refreshBrowserSessions(),
      refreshBrowserSiteStates(),
      refreshBrowserBridgeStatus(),
    ]);
  }, [refreshBrowserBridgeStatus, refreshBrowserSessions, refreshBrowserSiteStates]);

  const browserSavedOrigins = useMemo(
    () => new Set(browserSiteStates.map((item) => item.origin)),
    [browserSiteStates],
  );

  const handleOpenBrowserUrl = useCallback(
    async (url: string): Promise<boolean> => {
      beginBrowserBusy();
      try {
        const res = await ailoraApi.openBrowserSession({ url });
        patchBrowserSessionInCache(queryClient, res.session);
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
    [
      beginBrowserBusy,
      endBrowserBusy,
      locale,
      queryClient,
      refreshBrowserWorkspace,
      showTransientNote,
    ],
  );

  const handleOpenExtensionTabSession = useCallback(
    async (tabId: string): Promise<boolean> => {
      beginBrowserBusy();
      try {
        const res = await ailoraApi.openBrowserSession({
          provider: 'extension-tab',
          tab_id: tabId,
        });
        patchBrowserSessionInCache(queryClient, res.session);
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
    [
      beginBrowserBusy,
      endBrowserBusy,
      locale,
      queryClient,
      refreshBrowserWorkspace,
      showTransientNote,
    ],
  );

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
          patchBrowserSessionInCache(queryClient, detail.session);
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
      activeThreadIdRef,
      beginBrowserBusy,
      copy.browserWorkspace.resumedToast,
      endBrowserBusy,
      loadMessagesForThread,
      locale,
      queryClient,
      refreshBrowserSessions,
      refreshBrowserSiteStates,
      showTransientNote,
    ],
  );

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
    [copy.browserWorkspace, seedComposerIdempotent, setSplitDocked, setWorkspaceView],
  );

  const handleCreateBridgePair = useCallback(async () => {
    try {
      const pair = await ailoraApi.createBrowserBridgePair(copy.browserWorkspace.tabLocalChrome);
      await refreshBrowserBridgeStatus();
      return pair;
    } catch (err) {
      showTransientNote(formatLocalizedError(err, locale));
      return null;
    }
  }, [copy.browserWorkspace.tabLocalChrome, locale, refreshBrowserBridgeStatus, showTransientNote]);

  const handleRevokeBridgeToken = useCallback(
    async (id: string) => {
      try {
        await ailoraApi.revokeBrowserBridgeToken(id);
        await refreshBrowserBridgeStatus();
        return true;
      } catch (err) {
        showTransientNote(formatLocalizedError(err, locale));
        return false;
      }
    },
    [locale, refreshBrowserBridgeStatus, showTransientNote],
  );

  // --- Watch workspace ---
  const handleCreateGoal = useCallback(
    async (input: {
      title: string;
      subtitle?: string | null | undefined;
      parent_id?: string | null | undefined;
      thread_id?: string | undefined;
    }) => {
      const created = await ailoraApi.createGoal({
        thread_id: activeThreadId,
        ...input,
      });
      queryClient.setQueryData<{ items: GoalRecord[] }>(queryKeys.goals.list(), (prev) => ({
        items: [created, ...(prev?.items ?? [])],
      }));
    },
    [activeThreadId, queryClient],
  );

  const handlePatchGoal = useCallback(
    async (
      id: string,
      input: {
        title?: string | undefined;
        subtitle?: string | null | undefined;
        kind?: 'tracker' | 'goal' | undefined;
        status?: 'active' | 'done' | 'archived' | undefined;
      },
    ) => {
      const updated = await ailoraApi.patchGoal(id, input);
      queryClient.setQueryData<{ items: GoalRecord[] }>(queryKeys.goals.list(), (prev) => ({
        items: (prev?.items ?? []).map((g) => (g.id === id ? updated : g)),
      }));
      if (input.status !== undefined) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.routines.list(),
          exact: true,
          refetchType: 'active',
        });
        if ((updated.closed_routine_ids?.length ?? 0) > 0) {
          showTransientNote(copy.goalRoutinesClosedNote);
        } else if ((updated.reopened_routine_ids?.length ?? 0) > 0) {
          showTransientNote(copy.goalRoutinesReopenedNote);
        }
      }
    },
    [copy.goalRoutinesClosedNote, copy.goalRoutinesReopenedNote, queryClient, showTransientNote],
  );

  const handleDeleteGoal = useCallback(
    async (id: string) => {
      const res = await ailoraApi.deleteGoal(id);
      queryClient.setQueryData<{ items: GoalRecord[] }>(queryKeys.goals.list(), (prev) => ({
        items: (prev?.items ?? []).filter((g) => g.id !== id && g.parent_id !== id),
      }));
      void queryClient.invalidateQueries({
        queryKey: queryKeys.routines.list(),
        exact: true,
        refetchType: 'active',
      });
      if ((res.deleted_routine_titles?.length ?? 0) > 0) {
        showTransientNote(copy.goalDeletedRoutinesNote);
      }
    },
    [copy.goalDeletedRoutinesNote, queryClient, showTransientNote],
  );

  const handleCreateRoutine = useCallback(
    async (input: {
      title: string;
      cron_expr: string;
      goal_id?: string | undefined;
      thread_id?: string | undefined;
    }) => {
      const created = await ailoraApi.createRoutine(input);
      queryClient.setQueryData<{ built_in_sops: unknown[]; routines: RoutineRecord[] }>(
        queryKeys.routines.list(),
        (prev) => ({
          built_in_sops: prev?.built_in_sops ?? [],
          routines: [created, ...(prev?.routines ?? [])],
        }),
      );
    },
    [queryClient],
  );

  const handleWatchLibraryChanged = useCallback(async () => {
    const lib = await ailoraApi.listLibrary();
    queryClient.setQueryData(queryKeys.library.list(), lib);
  }, [queryClient]);

  // --- Mailbox workspace ---
  const handleOpenMailboxInboundBranch = useCallback(
    async (inboundId: string) => {
      const res = await ailoraApi.openMailboxInboundBranch(inboundId);
      const [tRes] = await Promise.all([
        ailoraApi.listThreads(true).catch(() => null),
        refreshMailbox().catch(() => undefined),
      ]);
      if (tRes?.items) {
        queryClient.setQueryData(queryKeys.threads.list(true), tRes);
      }
      setSplitDocked(false);
      runCalmViewTransition(() => setWorkspaceView('dialogue'));
      handleSelectThread(res.thread_id);
    },
    [handleSelectThread, queryClient, refreshMailbox, setSplitDocked, setWorkspaceView],
  );

  const handleDeleteMailboxEmails = useCallback(
    async (kind: 'inbound' | 'outbound', ids: readonly string[]) => {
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
    },
    [refreshMailbox],
  );

  // --- Collection workspace ---
  const handleUploadFile = useCallback(
    async (file: File) => {
      try {
        const used = new Set(libraryItems.map((item) => item.title));
        const title = buildUploadTitle(file, locale, used);
        const item = await ailoraApi.uploadLibraryFile(file, title, 'library');
        queryClient.setQueryData<{ items: LibraryItemRecord[] }>(
          queryKeys.library.list(),
          (prev) => ({
            items: [item, ...(prev?.items ?? []).filter((x) => x.id !== item.id)],
          }),
        );
        showTransientNote(copy.common.addedToCollectionTemplate.replace('{title}', item.title));
      } catch (err) {
        showTransientNote(formatLocalizedError(err, locale));
      }
    },
    [copy, libraryItems, locale, queryClient, showTransientNote],
  );

  const handleLibraryItemUploadedFromComposer = useCallback(
    (item: LibraryItemRecord) => {
      queryClient.setQueryData<{ items: LibraryItemRecord[] }>(
        queryKeys.library.list(),
        (prev) => ({
          items: [item, ...(prev?.items ?? []).filter((x) => x.id !== item.id)],
        }),
      );
    },
    [queryClient],
  );

  const handleLoadTrash = useCallback(async () => {
    const tr = await ailoraApi.listLibraryTrash();
    queryClient.setQueryData<TrashListPayload | null>(queryKeys.library.trash(), tr);
  }, [queryClient]);

  const handleRestoreLibraryItem = useCallback(
    async (id: string) => {
      const restored = await ailoraApi.restoreLibraryItem(id);
      queryClient.setQueryData<{ items: LibraryItemRecord[] }>(
        queryKeys.library.list(),
        (prev) => ({
          items: [restored, ...(prev?.items ?? []).filter((x) => x.id !== restored.id)],
        }),
      );
      const [tr, br] = await Promise.all([ailoraApi.listLibraryTrash(), ailoraApi.listBoards()]);
      queryClient.setQueryData<TrashListPayload | null>(queryKeys.library.trash(), tr);
      queryClient.setQueryData(queryKeys.boards.list(), br);
      showTransientNote(copy.collectionTrashRestored);
    },
    [copy.collectionTrashRestored, queryClient, showTransientNote],
  );

  const handleRestoreBoard = useCallback(
    async (id: string) => {
      const restored = await ailoraApi.restoreBoard(id);
      queryClient.setQueryData<{ items: BoardRecord[] }>(queryKeys.boards.list(), (prev) => ({
        items: [restored, ...(prev?.items ?? []).filter((b) => b.id !== restored.id)],
      }));
      const [tr, lib] = await Promise.all([ailoraApi.listLibraryTrash(), ailoraApi.listLibrary()]);
      queryClient.setQueryData<TrashListPayload | null>(queryKeys.library.trash(), tr);
      queryClient.setQueryData(queryKeys.library.list(), lib);
      showTransientNote(copy.collectionTrashRestored);
    },
    [copy.collectionTrashRestored, queryClient, showTransientNote],
  );

  const handlePermanentDeleteLibraryItem = useCallback(
    async (id: string) => {
      await ailoraApi.deleteLibraryItem(id, { permanent: true });
      const tr = await ailoraApi.listLibraryTrash();
      queryClient.setQueryData<TrashListPayload | null>(queryKeys.library.trash(), tr);
    },
    [queryClient],
  );

  const handlePermanentDeleteBoard = useCallback(
    async (id: string) => {
      await ailoraApi.deleteBoard(id, { permanent: true });
      const tr = await ailoraApi.listLibraryTrash();
      queryClient.setQueryData<TrashListPayload | null>(queryKeys.library.trash(), tr);
    },
    [queryClient],
  );

  const handleEmptyTrash = useCallback(async () => {
    await ailoraApi.emptyLibraryTrash();
    const tr = await ailoraApi.listLibraryTrash();
    queryClient.setQueryData<TrashListPayload | null>(queryKeys.library.trash(), tr);
  }, [queryClient]);

  const handleUpdateLibraryItem = useCallback(
    async (
      id: string,
      input: { title?: string | undefined; content_text?: string | undefined },
    ) => {
      const updated = await ailoraApi.updateLibraryItem(id, input);
      queryClient.setQueryData<{ items: LibraryItemRecord[] }>(
        queryKeys.library.list(),
        (prev) => ({
          items: (prev?.items ?? []).map((x) => (x.id === id ? updated : x)),
        }),
      );
    },
    [queryClient],
  );

  const handleLibraryItemSynced = useCallback(
    (item: LibraryItemRecord) => {
      queryClient.setQueryData<{ items: LibraryItemRecord[] }>(
        queryKeys.library.list(),
        (prev) => ({
          items: (prev?.items ?? []).map((x) => (x.id === item.id ? item : x)),
        }),
      );
    },
    [queryClient],
  );

  const handleDeleteLibraryItem = useCallback(
    async (id: string) => {
      await ailoraApi.deleteLibraryItem(id);
      const removedBoardIds = new Set(
        boards.filter((b) => b.entry_library_item_id === id).map((b) => b.id),
      );
      queryClient.setQueryData<{ items: LibraryItemRecord[] }>(
        queryKeys.library.list(),
        (prev) => ({
          items: (prev?.items ?? []).filter((x) => x.id !== id),
        }),
      );
      if (removedBoardIds.size > 0) {
        queryClient.setQueryData<{ items: BoardRecord[] }>(queryKeys.boards.list(), (prev) => ({
          items: (prev?.items ?? []).filter((b) => !removedBoardIds.has(b.id)),
        }));
        if (activeBoardId && removedBoardIds.has(activeBoardId)) setActiveBoardId(null);
      }
      if (selectedLibraryItemId === id) setSelectedLibraryItemId(null);
      void ailoraApi
        .listLibraryTrash()
        .then((tr) =>
          queryClient.setQueryData<TrashListPayload | null>(queryKeys.library.trash(), tr),
        )
        .catch(() => undefined);
      showTransientNote(copy.collectionMovedToTrash, {
        label: copy.collectionUndoBtn,
        onAction: () => {
          void handleRestoreLibraryItem(id).catch(() => undefined);
        },
      });
    },
    [
      activeBoardId,
      boards,
      copy.collectionMovedToTrash,
      copy.collectionUndoBtn,
      handleRestoreLibraryItem,
      queryClient,
      selectedLibraryItemId,
      setActiveBoardId,
      setSelectedLibraryItemId,
      showTransientNote,
    ],
  );

  const handlePatchBoard = useCallback(
    async (
      id: string,
      input: {
        title?: string | undefined;
        icon?: string | undefined;
        app_icon?: AppIconSpec | null | undefined;
        pinned_to_rail?: boolean | undefined;
        sort_order?: number | undefined;
        archived_to_home_at?: string | null | undefined;
        state?: Record<string, unknown> | undefined;
        state_replace?: boolean | undefined;
        delete_keys?: readonly string[] | undefined;
      },
    ) => {
      const updated = await ailoraApi.patchBoard(id, input);
      queryClient.setQueryData<{ items: BoardRecord[] }>(queryKeys.boards.list(), (prev) => ({
        items: (prev?.items ?? []).map((b) => (b.id === id ? updated : b)),
      }));
      if (input.title && updated.entry_library_item_id) {
        queryClient.setQueryData<{ items: LibraryItemRecord[] }>(
          queryKeys.library.list(),
          (prev) => ({
            items: (prev?.items ?? []).map((x) =>
              x.id === updated.entry_library_item_id ? { ...x, title: updated.title } : x,
            ),
          }),
        );
      }
    },
    [queryClient],
  );

  const handleReorderBoards = useCallback(
    async (orderedIds: readonly string[]) => {
      const res = await ailoraApi.reorderBoards(orderedIds);
      queryClient.setQueryData(queryKeys.boards.list(), res);
    },
    [queryClient],
  );

  const handleDeleteBoard = useCallback(
    async (id: string) => {
      const target = boards.find((b) => b.id === id);
      const res = await ailoraApi.deleteBoard(id);
      const removedLibIds = new Set<string>(res.deleted_library_item_ids ?? []);
      if (res.deleted_library_item_id) removedLibIds.add(res.deleted_library_item_id);
      if (target?.entry_library_item_id) removedLibIds.add(target.entry_library_item_id);
      queryClient.setQueryData<{ items: BoardRecord[] }>(queryKeys.boards.list(), (prev) => ({
        items: (prev?.items ?? []).filter((b) => b.id !== id),
      }));
      if (removedLibIds.size > 0) {
        queryClient.setQueryData<{ items: LibraryItemRecord[] }>(
          queryKeys.library.list(),
          (prev) => ({
            items: (prev?.items ?? []).filter((x) => !removedLibIds.has(x.id)),
          }),
        );
        if (selectedLibraryItemId && removedLibIds.has(selectedLibraryItemId)) {
          setSelectedLibraryItemId(null);
        }
      }
      if (activeBoardId === id) setActiveBoardId(null);
      void ailoraApi
        .listLibraryTrash()
        .then((tr) =>
          queryClient.setQueryData<TrashListPayload | null>(queryKeys.library.trash(), tr),
        )
        .catch(() => undefined);
      showTransientNote(copy.collectionMovedToTrash, {
        label: copy.collectionUndoBtn,
        onAction: () => {
          void handleRestoreBoard(id).catch(() => undefined);
        },
      });
    },
    [
      activeBoardId,
      boards,
      copy.collectionMovedToTrash,
      copy.collectionUndoBtn,
      handleRestoreBoard,
      queryClient,
      selectedLibraryItemId,
      setActiveBoardId,
      setSelectedLibraryItemId,
      showTransientNote,
    ],
  );

  const handlePromoteLibraryToBoard = useCallback(
    async (itemId: string) => {
      const board = await ailoraApi.promoteLibraryItemToBoard(itemId);
      queryClient.setQueryData<{ items: BoardRecord[] }>(queryKeys.boards.list(), (prev) => {
        const items = prev?.items ?? [];
        const exists = items.some((b) => b.id === board.id);
        return {
          items: exists ? items.map((b) => (b.id === board.id ? board : b)) : [board, ...items],
        };
      });
      setSelectedLibraryItemId(null);
      setActiveBoardId(board.id);
    },
    [queryClient, setActiveBoardId, setSelectedLibraryItemId],
  );

  const runBulkLibraryAction = useCallback(
    async (
      action: 'trash' | 'restore' | 'permanent_delete',
      {
        boardIds,
        libraryItemIds,
      }: { readonly boardIds: readonly string[]; readonly libraryItemIds: readonly string[] },
      doneText: string,
      clearSelection: boolean,
    ) => {
      const res = await ailoraApi.bulkLibrary({
        action,
        board_ids: [...boardIds],
        library_item_ids: [...libraryItemIds],
      });
      const [br, lib, tr] = await Promise.all([
        ailoraApi.listBoards(),
        ailoraApi.listLibrary(),
        ailoraApi.listLibraryTrash(),
      ]);
      queryClient.setQueryData(queryKeys.boards.list(), br);
      queryClient.setQueryData(queryKeys.library.list(), lib);
      queryClient.setQueryData<TrashListPayload | null>(queryKeys.library.trash(), tr);
      if (clearSelection) {
        if (activeBoardId && boardIds.includes(activeBoardId)) setActiveBoardId(null);
        if (selectedLibraryItemId && libraryItemIds.includes(selectedLibraryItemId)) {
          setSelectedLibraryItemId(null);
        }
      }
      const suffix =
        res.failed > 0
          ? copy.common.bulkFailedSuffixTemplate.replace('{failed}', String(res.failed))
          : '';
      showTransientNote(`${doneText}${suffix}`);
    },
    [
      activeBoardId,
      copy.common.bulkFailedSuffixTemplate,
      queryClient,
      selectedLibraryItemId,
      setActiveBoardId,
      setSelectedLibraryItemId,
      showTransientNote,
    ],
  );

  const handleBulkTrash = useCallback(
    (input: { readonly boardIds: readonly string[]; readonly libraryItemIds: readonly string[] }) =>
      runBulkLibraryAction('trash', input, copy.collectionBulkTrashDone, true),
    [copy.collectionBulkTrashDone, runBulkLibraryAction],
  );

  const handleBulkRestore = useCallback(
    (input: { readonly boardIds: readonly string[]; readonly libraryItemIds: readonly string[] }) =>
      runBulkLibraryAction('restore', input, copy.collectionBulkRestoreDone, false),
    [copy.collectionBulkRestoreDone, runBulkLibraryAction],
  );

  const handleBulkPermanentDelete = useCallback(
    (input: { readonly boardIds: readonly string[]; readonly libraryItemIds: readonly string[] }) =>
      runBulkLibraryAction('permanent_delete', input, copy.collectionBulkDeleteDone, true),
    [copy.collectionBulkDeleteDone, runBulkLibraryAction],
  );

  const resetBrowserOnDay0 = useCallback(() => {
    setSelectedBrowserSessionId(null);
  }, []);

  return {
    selectedBrowserSessionId,
    setSelectedBrowserSessionId,
    browserSessionBusy,
    browserSavingLogin,
    browserSavedOrigins,
    refreshBrowserSessions,
    refreshBrowserSiteStates,
    refreshBrowserBridgeStatus,
    refreshBrowserWorkspace,
    handleOpenBrowserUrl,
    handleOpenExtensionTabSession,
    handleSaveBrowserSiteLogin,
    handleDeleteBrowserSiteState,
    handleBrowserSessionAction,
    handleUseExtensionTabInChat,
    handleCreateBridgePair,
    handleRevokeBridgeToken,
    resetBrowserOnDay0,

    handleCreateGoal,
    handlePatchGoal,
    handleDeleteGoal,
    handleCreateRoutine,
    handleWatchLibraryChanged,

    handleOpenMailboxInboundBranch,
    handleDeleteMailboxEmails,

    handleUploadFile,
    handleLibraryItemUploadedFromComposer,
    handleLoadTrash,
    handleRestoreLibraryItem,
    handleRestoreBoard,
    handlePermanentDeleteLibraryItem,
    handlePermanentDeleteBoard,
    handleEmptyTrash,
    handleUpdateLibraryItem,
    handleLibraryItemSynced,
    handleDeleteLibraryItem,
    handlePatchBoard,
    handleReorderBoards,
    handleDeleteBoard,
    handlePromoteLibraryToBoard,
    handleBulkTrash,
    handleBulkRestore,
    handleBulkPermanentDelete,
  };
}
