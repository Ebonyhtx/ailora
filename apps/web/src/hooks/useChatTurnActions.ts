import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type {
  DeclarativeAnswerPayload,
  DeclarativeAnswerRecord,
  PresenceState,
  TurnErrorState,
} from '@ailora/protocol';
import type { ThemeId, ThemePreference } from '@ailora/design-tokens';
import { ailoraApi, ApiRequestError } from '../lib/api.js';
import { formatLocalizedError } from '../lib/errors.js';
import type { CopyBundle } from '../lib/i18n.js';
import { WebOutboxService } from '../lib/idb-outbox.js';
import { runCalmViewTransition } from '../lib/motion.js';
import {
  addPendingSendMirror,
  createMutationId,
  readPendingSends,
  removePendingSendMirror,
  writePendingSends,
} from '../lib/pending-sends.js';
import type {
  ActiveStreamSnapshot,
  CompanionTab,
  ComposerContextRef,
  LocaleCode,
  MessageAttachmentRef,
  MessageQuote,
  MessageRecord,
  RequestEntry,
  RunRecord,
  ThreadRecord,
  WorkspaceView,
} from '../lib/types.js';
import {
  type ComposerDraft,
  type ComposerDraftActions,
  type ComposerHandle,
} from '../components/composer/ComposerIsland.js';
import {
  authorizationsQueryOptions,
  emailAccountsQueryOptions,
  mcpServersListQueryOptions,
  pluginsListQueryOptions,
  queryKeys,
  type CoalescedInvalidator,
} from '../queries/index.js';
import { useStreamStore } from '../stores/stream-store.js';

export interface UseChatTurnActionsOptions {
  readonly authStatus: 'checking' | 'unpaired' | 'onboarding_model' | 'paired';
  readonly deskHydrated: boolean;
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly threads: readonly ThreadRecord[];
  readonly runs: readonly RunRecord[];
  readonly requests: readonly RequestEntry[];
  readonly workspaceView: WorkspaceView;
  readonly splitDocked: boolean;
  readonly invalidator: CoalescedInvalidator;
  readonly activeThreadId: string;
  readonly setActiveThreadId: Dispatch<SetStateAction<string>>;
  readonly activeThreadIdRef: MutableRefObject<string>;
  readonly messages: MessageRecord[];
  readonly setMessages: Dispatch<SetStateAction<MessageRecord[]>>;
  readonly turnErrorByThread: Record<string, TurnErrorState>;
  readonly setTurnErrorByThread: Dispatch<SetStateAction<Record<string, TurnErrorState>>>;
  readonly activeSendsRef: MutableRefObject<number>;
  readonly activeSendMutationsByThreadRef: MutableRefObject<Map<string, Set<string>>>;
  readonly outboxRef: MutableRefObject<WebOutboxService | null>;
  readonly loadMessagesForThread: (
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
  ) => Promise<void>;
  readonly flushOutbox: () => Promise<void>;
  readonly setPresence: Dispatch<SetStateAction<PresenceState>>;
  readonly setWorkspaceView: Dispatch<SetStateAction<WorkspaceView>>;
  readonly setSplitDocked: Dispatch<SetStateAction<boolean>>;
  readonly setCompanionPanelOpen: Dispatch<SetStateAction<boolean>>;
  readonly setCompanionTab: Dispatch<SetStateAction<CompanionTab>>;
  readonly setActiveBoardId: Dispatch<SetStateAction<string | null>>;
  readonly setSelectedLibraryItemId: Dispatch<SetStateAction<string | null>>;
  readonly setReceiptMessageId: Dispatch<SetStateAction<string | null>>;
  readonly composerIslandRef: MutableRefObject<ComposerHandle | null>;
  readonly composerDraftRef: MutableRefObject<ComposerDraft>;
  readonly runComposerOp: (op: (handle: ComposerHandle) => void) => void;
  readonly seedComposerIdempotent: (
    prefix: string,
    options?: { readonly skipViewSwitch?: boolean },
  ) => void;
  readonly handleSelectThread: (threadId: string) => void;
  readonly openInspectRun?: ((runId: string) => void) | undefined;
  readonly handlePauseRun: (runId: string) => Promise<void>;
  readonly handleResumeRun: (
    runId: string,
    input?: {
      readonly mode?: 'resume' | 'redo' | undefined;
      readonly instruction?: string | undefined;
    },
  ) => Promise<void>;
  readonly handleSteerRun: (runId: string, instruction: string) => Promise<void>;
  readonly refreshOpenDetailSurfaces: () => Promise<void>;
  readonly getActiveRequestId: () => string | null;
  readonly switchOpenRequestIfMatching: (
    expectedOpenId: string | null,
    nextRequestId: string,
  ) => void;
  readonly handleSelectTheme: (pref: ThemePreference) => void;
  readonly handleBrowserSessionAction: (
    sessionId: string,
    action: 'takeover' | 'handback' | 'stop',
    options?: { readonly remember_login?: boolean | undefined },
  ) => Promise<void>;
  readonly refreshMailbox: () => Promise<void>;
  readonly handleRefreshHostAgents: (force?: boolean) => Promise<void>;
  readonly showTransientNote: (
    text: string,
    action?: { readonly label: string; readonly onAction: () => void } | undefined,
  ) => void;
  readonly clearTransientNote: () => void;
}

export interface UseThreadMessagesResult {
  readonly activeThreadId: string;
  readonly setActiveThreadId: Dispatch<SetStateAction<string>>;
  readonly activeThreadIdRef: MutableRefObject<string>;
  readonly messages: MessageRecord[];
  readonly setMessages: Dispatch<SetStateAction<MessageRecord[]>>;
  readonly turnErrorByThread: Record<string, TurnErrorState>;
  readonly setTurnErrorByThread: Dispatch<SetStateAction<Record<string, TurnErrorState>>>;
  readonly activeSendsRef: MutableRefObject<number>;
  readonly activeSendMutationsByThreadRef: MutableRefObject<Map<string, Set<string>>>;
  readonly outboxRef: MutableRefObject<WebOutboxService | null>;
  readonly loadMessagesForThread: (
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
  ) => Promise<void>;
  readonly flushOutbox: () => Promise<void>;
}

/**
 * Owns thread selection, message history hydration, IndexedDB outbox flushing,
 * and pending-send recovery mirrors. Isolated from `useDeskBootstrap` so bootstrap can
 * hydrate initial thread messages without circular hook dependencies.
 */
export function useThreadMessages(
  setPresence: Dispatch<SetStateAction<PresenceState>>,
): UseThreadMessagesResult & { readonly resetMessagesOnDay0: () => void } {
  const queryClient = useQueryClient();
  const [activeThreadId, setActiveThreadId] = useState<string>('thread_main');
  const [messages, setMessages] = useState<MessageRecord[]>([]);
  const [turnErrorByThread, setTurnErrorByThread] = useState<Record<string, TurnErrorState>>({});

  const activeThreadIdRef = useRef(activeThreadId);
  const activeSendsRef = useRef(0);
  const activeSendMutationsByThreadRef = useRef<Map<string, Set<string>>>(new Map());
  const messagesFetchSeqRef = useRef(0);
  const replayedMirrorIdsRef = useRef<Set<string>>(new Set());
  const outboxRef = useRef<WebOutboxService | null>(null);
  if (!outboxRef.current) {
    outboxRef.current = new WebOutboxService();
  }

  useEffect(() => {
    activeThreadIdRef.current = activeThreadId;
  }, [activeThreadId]);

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
          const seenIds = new Set(res.items.map((m) => m.id));
          const seenMuts = new Set(confirmedMuts);
          for (const e of extras) {
            seenIds.add(e.id);
            if (e.client_mutation_id) seenMuts.add(e.client_mutation_id);
          }
          const survivingLocals = prev.filter(
            (m) =>
              m.id.startsWith('local_') &&
              m.thread_id === threadId &&
              !seenIds.has(m.id) &&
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
    [setPresence],
  );

  const flushOutbox = useCallback(async () => {
    if (!outboxRef.current) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    const summary = await outboxRef.current.flush((mutation) =>
      ailoraApi.dispatchOutboxMutation(mutation),
    );
    if (summary.sentCount > 0 || summary.failedPermanentCount > 0) {
      await loadMessagesForThread(activeThreadIdRef.current);
      if (summary.sentCount > 0) {
        await queryClient.invalidateQueries({
          queryKey: queryKeys.requests.list(),
          exact: true,
          refetchType: 'active',
        });
      }
    }
  }, [loadMessagesForThread, queryClient]);

  const resetMessagesOnDay0 = useCallback(() => {
    messagesFetchSeqRef.current += 1;
    setMessages([]);
    setTurnErrorByThread({});
    useStreamStore.getState().resetAllStreams();
    activeThreadIdRef.current = 'thread_main';
    setActiveThreadId('thread_main');
  }, []);

  return {
    activeThreadId,
    setActiveThreadId,
    activeThreadIdRef,
    messages,
    setMessages,
    turnErrorByThread,
    setTurnErrorByThread,
    activeSendsRef,
    activeSendMutationsByThreadRef,
    outboxRef,
    loadMessagesForThread,
    flushOutbox,
    resetMessagesOnDay0,
  };
}

export function useChatTurnActions({
  authStatus,
  deskHydrated,
  copy,
  locale,
  threads,
  runs,
  requests,
  workspaceView,
  splitDocked,
  invalidator,
  activeThreadId,
  setActiveThreadId,
  activeThreadIdRef,
  messages,
  setMessages,
  turnErrorByThread,
  setTurnErrorByThread,
  activeSendsRef,
  activeSendMutationsByThreadRef,
  outboxRef,
  loadMessagesForThread,
  flushOutbox,
  setPresence,
  setWorkspaceView,
  setSplitDocked,
  setCompanionPanelOpen,
  setCompanionTab,
  setActiveBoardId,
  setSelectedLibraryItemId,
  setReceiptMessageId,
  composerIslandRef,
  composerDraftRef,
  runComposerOp,
  seedComposerIdempotent,
  handleSelectThread,
  handlePauseRun,
  handleResumeRun,
  handleSteerRun,
  refreshOpenDetailSurfaces,
  getActiveRequestId,
  switchOpenRequestIfMatching,
  handleSelectTheme,
  handleBrowserSessionAction,
  refreshMailbox,
  handleRefreshHostAgents,
  showTransientNote,
  clearTransientNote,
}: UseChatTurnActionsOptions) {
  const queryClient = useQueryClient();

  const [composerListening, setComposerListening] = useState(false);
  const [activeSends, setActiveSends] = useState(0);
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
  const [scrollTarget, setScrollTarget] = useState<{
    readonly id: string;
    readonly seq: number;
  } | null>(null);

  const highlightTimerRef = useRef<number | null>(null);
  const turnErrorByThreadRef = useRef(turnErrorByThread);
  turnErrorByThreadRef.current = turnErrorByThread;
  const requestsRef = useRef(requests);
  requestsRef.current = requests;
  const threadsRef = useRef(threads);
  threadsRef.current = threads;
  const pendingApprovalHashTargetRef = useRef<{ readonly approvalId: string } | null>(null);

  useEffect(() => {
    activeSendsRef.current = activeSends;
  }, [activeSends, activeSendsRef]);

  useEffect(
    () => () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
    },
    [],
  );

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
  }, [activeThreadIdRef, copy, showTransientNote]);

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

      // Client-side run control slash commands (/pause, /resume, /redo, /steer)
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
            await handleResumeRun(targetRun.id, {
              mode: 'resume',
              ...(arg ? { instruction: arg } : {}),
            });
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
      if (!isOfflineNow && !(targetThreadId in useStreamStore.getState().byThread)) {
        useStreamStore.getState().setThreadStream(targetThreadId, '');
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
        const remainingForThread =
          (activeSendMutationsByThreadRef.current.get(targetThreadId)?.size ?? 0) - 1;
        if (remainingForThread <= 0) {
          useStreamStore.getState().clearThreadStream(targetThreadId);
        }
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

      let asyncAccepted = false;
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
        if (outcome && 'accepted' in outcome && outcome.accepted === true) {
          asyncAccepted = true;
          const confirmedId = outcome.message_id;
          setMessages((prev) => {
            const alreadyPresent = prev.some((m) => m.id === confirmedId);
            if (alreadyPresent) {
              return prev.filter((m) => m.id !== optimistic.id);
            }
            return prev.map((m) =>
              m.id === optimistic.id
                ? {
                    ...m,
                    id: confirmedId,
                    created_at: outcome.created_at || m.created_at,
                    pending_sync: false,
                    sync_status: undefined,
                    sync_error: undefined,
                  }
                : m,
            );
          });
          removePendingSendMirror(mutationId);
          activeSendMutationsByThreadRef.current.get(targetThreadId)?.delete(mutationId);
          await Promise.all([
            loadMessagesForThread(targetThreadId, { clearStreamOnSettled: false }),
            queryClient.invalidateQueries({
              queryKey: queryKeys.threads.list(true),
              exact: true,
              refetchType: 'active',
            }),
          ]);
          return;
        }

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
        const hasOtherActiveSend =
          (activeSendMutationsByThreadRef.current.get(targetThreadId)?.size ?? 0) > 0;
        const wasSuperseded = outcome?.superseded === true || hasOtherActiveSend;
        await Promise.all([
          loadMessagesForThread(targetThreadId, { clearStreamOnSettled: !wasSuperseded }),
          queryClient.invalidateQueries({
            queryKey: queryKeys.threads.list(true),
            exact: true,
            refetchType: 'active',
          }),
          queryClient.invalidateQueries({
            queryKey: queryKeys.runs.list(),
            exact: true,
            refetchType: 'active',
          }),
          queryClient.invalidateQueries({
            queryKey: queryKeys.routines.list(),
            exact: true,
            refetchType: 'active',
          }),
          queryClient.invalidateQueries({
            queryKey: queryKeys.requests.list(),
            exact: true,
            refetchType: 'active',
          }),
          queryClient.invalidateQueries({
            queryKey: queryKeys.goals.list(),
            exact: true,
            refetchType: 'active',
          }),
          queryClient.invalidateQueries({
            queryKey: queryKeys.boards.list(),
            exact: true,
            refetchType: 'active',
          }),
          queryClient.invalidateQueries({
            queryKey: queryKeys.library.list(),
            exact: true,
            refetchType: 'active',
          }),
        ]);
      } catch (err) {
        const isNetworkFailure = !(err instanceof ApiRequestError) || err.status === 0;
        const otherActiveSendsOnThread =
          (activeSendMutationsByThreadRef.current.get(targetThreadId)?.size ?? 0) > 1;
        const isSupersededOrCancelled =
          err instanceof ApiRequestError && (err.code === 'ERR_CANCELLED' || err.status === 499);
        if (isNetworkFailure) {
          await enqueueOffline();
        } else if (isSupersededOrCancelled || otherActiveSendsOnThread) {
          // Lawfully superseded by a newer turn on this thread: keep the user's bubble intact
          // and reconcile calmly with server history without clobbering the new stream or draft.
          removePendingSendMirror(mutationId);
          void loadMessagesForThread(targetThreadId, { clearStreamOnSettled: false });
        } else {
          // Check server state first before rolling back: if the server already persisted this
          // user message before an upstream gateway/stream error, keep the persisted bubble.
          let prefetchedAfterError:
            | {
                readonly items: MessageRecord[];
                readonly next_cursor: string | null;
                readonly active_stream?: ActiveStreamSnapshot | null | undefined;
              }
            | undefined;
          let persistedOnServer = false;
          if (
            err instanceof ApiRequestError &&
            (err.status >= 500 || err.status === 408 || err.status === 429)
          ) {
            try {
              const latest = await ailoraApi.listMessages(targetThreadId);
              prefetchedAfterError = latest;
              persistedOnServer = latest.items.some((m) => m.client_mutation_id === mutationId);
            } catch {
              prefetchedAfterError = undefined;
            }
          }
          removePendingSendMirror(mutationId);
          if (persistedOnServer) {
            if (!isInteractiveSend && previousTurnError) {
              setTurnErrorByThread((prev) =>
                targetThreadId in prev ? prev : { ...prev, [targetThreadId]: previousTurnError },
              );
            }
            showTransientNote(formatLocalizedError(err, locale));
            void loadMessagesForThread(targetThreadId, {
              clearStreamOnSettled: true,
              prefetched: prefetchedAfterError,
            });
          } else {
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
            void loadMessagesForThread(targetThreadId, {
              clearStreamOnSettled: true,
              ...(prefetchedAfterError ? { prefetched: prefetchedAfterError } : {}),
            });
          }
        }
      } finally {
        const setForThread = activeSendMutationsByThreadRef.current.get(targetThreadId);
        setForThread?.delete(mutationId);
        if (!asyncAccepted && (!setForThread || setForThread.size === 0)) {
          useStreamStore.getState().clearThreadStream(targetThreadId);
        }
        activeSendsRef.current = Math.max(0, activeSendsRef.current - 1);
        setActiveSends((c) => Math.max(0, c - 1));
      }
    },
    [
      activeSendMutationsByThreadRef,
      activeSendsRef,
      activeThreadId,
      activeThreadIdRef,
      clearTransientNote,
      copy,
      handlePauseRun,
      handleResumeRun,
      handleSteerRun,
      loadMessagesForThread,
      locale,
      outboxRef,
      queryClient,
      runs,
      setMessages,
      setTurnErrorByThread,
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
  }, [activeSendMutationsByThreadRef, activeSendsRef, activeThreadId, messages, sendMessageText]);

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
    [activeThreadIdRef, flushOutbox, loadMessagesForThread, outboxRef, setMessages],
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
    [activeThreadIdRef, handleEditUserMessage, loadMessagesForThread, outboxRef, setMessages],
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
    [activeThreadIdRef, loadMessagesForThread, outboxRef, setMessages],
  );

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
  const handleCreateBranch = useCallback(async () => {
    const created = await ailoraApi.createBranchThread({
      parent_thread_id: activeThreadId,
    });
    const list = await ailoraApi.listThreads(true);
    queryClient.setQueryData(queryKeys.threads.list(true), list);
    handleSelectThread(created.id);
  }, [activeThreadId, handleSelectThread, queryClient]);

  const handleSelectWatchStarter = useCallback(
    async (categoryId: string, categoryLabel: string) => {
      const prefix =
        categoryId === 'other'
          ? copy.watchStarterSeedGeneral
          : `${copy.watchStarterSeedPrefix}${copy.common.watchStarterQuotedTemplate.replace(
              '{label}',
              categoryLabel,
            )}`;
      let branchSelected = false;
      try {
        const created = await ailoraApi.createBranchThread({
          parent_thread_id: activeThreadId,
        });
        const list = await ailoraApi.listThreads(true);
        queryClient.setQueryData(queryKeys.threads.list(true), list);
        handleSelectThread(created.id);
        branchSelected = true;
      } catch {
        // If branch creation is unavailable, seed the current conversation instead.
      }
      seedComposerIdempotent(prefix, { skipViewSwitch: branchSelected });
    },
    [
      activeThreadId,
      copy.common.watchStarterQuotedTemplate,
      copy.watchStarterSeedGeneral,
      copy.watchStarterSeedPrefix,
      handleSelectThread,
      queryClient,
      seedComposerIdempotent,
    ],
  );

  const handleRenameBranch = useCallback(
    async (threadId: string, title: string) => {
      await ailoraApi.patchThread(threadId, { title });
      const list = await ailoraApi.listThreads(true);
      queryClient.setQueryData(queryKeys.threads.list(true), list);
    },
    [queryClient],
  );

  const handleTogglePinBranch = useCallback(
    async (threadId: string, pinned: boolean) => {
      await ailoraApi.patchThread(threadId, { pinned });
      const list = await ailoraApi.listThreads(true);
      queryClient.setQueryData(queryKeys.threads.list(true), list);
    },
    [queryClient],
  );

  const handleToggleArchiveBranch = useCallback(
    async (threadId: string, archived: boolean) => {
      await ailoraApi.patchThread(threadId, { archived });
      const list = await ailoraApi.listThreads(true);
      queryClient.setQueryData(queryKeys.threads.list(true), list);
      if (archived && activeThreadIdRef.current === threadId) {
        const mainId = list.items.find((t) => t.kind === 'main')?.id ?? 'thread_main';
        setActiveThreadId(mainId);
        void loadMessagesForThread(mainId);
      }
    },
    [activeThreadIdRef, loadMessagesForThread, queryClient, setActiveThreadId],
  );

  const handleDeleteBranch = useCallback(
    async (threadId: string) => {
      const wasActive = activeThreadIdRef.current === threadId;
      invalidator.cancel('messages:active');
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
      queryClient.setQueryData(queryKeys.threads.list(true), list);
      if (reqRes) {
        queryClient.setQueryData(queryKeys.requests.list(), reqRes);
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
    [
      activeThreadIdRef,
      invalidator,
      loadMessagesForThread,
      queryClient,
      setActiveThreadId,
      setPresence,
      threads,
    ],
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
    [setMessages],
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
        .then(() =>
          queryClient.invalidateQueries({
            queryKey: queryKeys.requests.list(),
            exact: true,
            refetchType: 'active',
          }),
        )
        .catch(() => undefined);
      void sendMessageText(label);
    },
    [queryClient, sendMessageText, setMessages, setPresence],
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
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: queryKeys.requests.list(),
            exact: true,
            refetchType: 'active',
          }),
          queryClient.invalidateQueries({
            queryKey: queryKeys.runs.list(),
            exact: true,
            refetchType: 'active',
          }),
          queryClient
            .fetchQuery({ ...authorizationsQueryOptions(), staleTime: 0 })
            .catch(() => null),
        ]);
      } catch (err) {
        await loadMessagesForThread(activeThreadIdRef.current).catch(() => undefined);
        throw err;
      }
    },
    [activeThreadIdRef, loadMessagesForThread, queryClient],
  );

  const handleDecidePluginCard = useCallback(
    async (
      _messageId: string,
      cardId: string,
      decision: 'confirm' | 'cancel',
      options?: import('../lib/types.js').PluginCardDecideOptions,
    ) => {
      await ailoraApi.decidePluginCard(cardId, decision, options);
      await Promise.all([
        queryClient.fetchQuery({ ...pluginsListQueryOptions(), staleTime: 0 }).catch(() => null),
        queryClient.fetchQuery({ ...mcpServersListQueryOptions(), staleTime: 0 }).catch(() => null),
        queryClient.fetchQuery({ ...authorizationsQueryOptions(), staleTime: 0 }).catch(() => null),
        queryClient.invalidateQueries({
          queryKey: queryKeys.requests.list(),
          exact: true,
          refetchType: 'active',
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.runs.list(),
          exact: true,
          refetchType: 'active',
        }),
      ]);
      await loadMessagesForThread(activeThreadIdRef.current).catch(() => undefined);
    },
    [activeThreadIdRef, loadMessagesForThread, queryClient],
  );

  const handleSetupStateChanged = useCallback(
    async (kind: 'email' | 'external_agent') => {
      if (kind === 'email') {
        await queryClient
          .fetchQuery({ ...emailAccountsQueryOptions(), staleTime: 0 })
          .catch(() => null);
        await refreshMailbox().catch(() => undefined);
      } else {
        await queryClient.invalidateQueries({
          queryKey: queryKeys.devices.runners(),
          exact: true,
          refetchType: 'active',
        });
        await handleRefreshHostAgents(true).catch(() => undefined);
      }
    },
    [handleRefreshHostAgents, queryClient, refreshMailbox],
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
      await queryClient.invalidateQueries({
        queryKey: queryKeys.requests.list(),
        exact: true,
        refetchType: 'active',
      });
    },
    [queryClient, setMessages],
  );

  const refreshRequestAndRunSurfaces = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: queryKeys.requests.list(),
        exact: true,
        refetchType: 'active',
      }),
      queryClient.invalidateQueries({
        queryKey: queryKeys.runs.list(),
        exact: true,
        refetchType: 'active',
      }),
    ]);
  }, [queryClient]);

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
    [
      activeThreadIdRef,
      loadMessagesForThread,
      refreshOpenDetailSurfaces,
      refreshRequestAndRunSurfaces,
    ],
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
    [
      activeThreadIdRef,
      loadMessagesForThread,
      refreshOpenDetailSurfaces,
      refreshRequestAndRunSurfaces,
    ],
  );

  const handleReissueApproval = useCallback(
    async (approvalId: string) => {
      const openRequestId = getActiveRequestId();
      try {
        const result = await ailoraApi.reissueApproval(approvalId);
        await refreshRequestAndRunSurfaces();
        if (openRequestId) {
          switchOpenRequestIfMatching(openRequestId, result.approval.id);
        }
        await queryClient.invalidateQueries({
          queryKey: queryKeys.runs.details(),
          refetchType: 'active',
        });
        await loadMessagesForThread(activeThreadIdRef.current);
      } catch (err) {
        await loadMessagesForThread(activeThreadIdRef.current).catch(() => undefined);
        throw err;
      }
    },
    [
      activeThreadIdRef,
      getActiveRequestId,
      loadMessagesForThread,
      queryClient,
      refreshRequestAndRunSurfaces,
      switchOpenRequestIfMatching,
    ],
  );

  const handleDecideRoutineSetup = useCallback(
    async (messageId: string, cardId: string, decision: 'allow_auto' | 'ask_first' | 'cancel') => {
      setMessages((prev) => prev.filter((m) => m.id !== messageId));
      try {
        await ailoraApi.decideRoutineSetup(cardId, decision);
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: queryKeys.routines.list(),
            exact: true,
            refetchType: 'active',
          }),
          queryClient.invalidateQueries({
            queryKey: queryKeys.goals.list(),
            exact: true,
            refetchType: 'active',
          }),
          queryClient.invalidateQueries({
            queryKey: queryKeys.requests.list(),
            exact: true,
            refetchType: 'active',
          }),
        ]);
      } catch {
        await loadMessagesForThread(activeThreadIdRef.current);
      }
    },
    [activeThreadIdRef, loadMessagesForThread, queryClient, setMessages],
  );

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
        .then(() =>
          queryClient.invalidateQueries({
            queryKey: queryKeys.requests.list(),
            exact: true,
            refetchType: 'active',
          }),
        )
        .catch(() => undefined);
      handleSelectTheme(chosenThemeId);
    },
    [handleSelectTheme, queryClient, setMessages, setPresence],
  );

  const handleDecideProposalSlip = useCallback(
    async (messageId: string, proposalId: string, decision: 'approve' | 'reject') => {
      setMessages((prev) => prev.filter((m) => m.id !== messageId));
      setPresence((prev) => (prev === 'wait' ? 'idle' : prev));
      try {
        await ailoraApi.decidePersonalityProposal(proposalId, decision);
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: queryKeys.requests.list(),
            exact: true,
            refetchType: 'active',
          }),
          queryClient.invalidateQueries({
            queryKey: queryKeys.identity.docs(),
            exact: true,
            refetchType: 'active',
          }),
        ]);
        await loadMessagesForThread(activeThreadIdRef.current, { clearStreamOnSettled: true });
      } catch (err) {
        showTransientNote(formatLocalizedError(err, locale));
        await loadMessagesForThread(activeThreadIdRef.current, { clearStreamOnSettled: true });
      }
    },
    [
      activeThreadIdRef,
      loadMessagesForThread,
      locale,
      queryClient,
      setMessages,
      setPresence,
      showTransientNote,
    ],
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
    [
      activeThreadIdRef,
      loadMessagesForThread,
      setActiveThreadId,
      setCompanionPanelOpen,
      setSplitDocked,
      setWorkspaceView,
    ],
  );

  const handleJumpToRequestMessage = useCallback(
    (threadId: string, messageId: string) => {
      if (!threadsRef.current.some((t) => t.id === threadId)) {
        void Promise.all([ailoraApi.listThreads(true), ailoraApi.listRequests()])
          .then(([tRes, rRes]) => {
            queryClient.setQueryData(queryKeys.threads.list(true), tRes);
            queryClient.setQueryData(queryKeys.requests.list(), rRes);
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
    [
      copy.common.sideThreadClosed,
      focusRequestMessageInDialogue,
      queryClient,
      setCompanionPanelOpen,
      setCompanionTab,
      setSplitDocked,
      setWorkspaceView,
      showTransientNote,
    ],
  );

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
          queryClient.setQueryData(queryKeys.requests.list(), fresh);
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
            queryClient.setQueryData(queryKeys.threads.list(true), tRes);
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
    [
      focusRequestMessageInDialogue,
      queryClient,
      setCompanionPanelOpen,
      setCompanionTab,
      setSplitDocked,
      setWorkspaceView,
    ],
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

  const handleCiteToChat = useCallback(
    (seed: string | ComposerContextRef) => {
      if (workspaceView !== 'dialogue' && !splitDocked) {
        runCalmViewTransition(() => setWorkspaceView('dialogue'));
      }
      runComposerOp((handle) => handle.citeToChat(seed));
    },
    [runComposerOp, setWorkspaceView, splitDocked, workspaceView],
  );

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
  const handleChatOpenBoard = useCallback(
    (boardId: string) => {
      setSelectedLibraryItemId(null);
      setActiveBoardId(boardId);
      runCalmViewTransition(() => setWorkspaceView('collection'));
    },
    [setActiveBoardId, setSelectedLibraryItemId, setWorkspaceView],
  );
  const handleChatReplyToMessage = useCallback(
    (quote: MessageQuote) => {
      runComposerOp((handle) => handle.setReplyQuote(quote));
    },
    [runComposerOp],
  );
  const handleChatOpenReceipt = useCallback(
    (messageId: string) => {
      setReceiptMessageId(messageId);
    },
    [setReceiptMessageId],
  );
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

  return {
    composerListening,
    setComposerListening,
    activeSends,
    highlightedMessageId,
    scrollTarget,

    handleStopActiveStream,
    handleSubmitComposerDraft,
    handleEditUserMessage,
    handleRetryLastTurn,
    handleRetryOutboxMessage,
    handleEditOutboxMessage,
    handleDiscardOutboxMessage,
    handleAttachmentStagedFromComposer,
    handleCreateBranch,
    handleSelectWatchStarter,
    handleRenameBranch,
    handleTogglePinBranch,
    handleToggleArchiveBranch,
    handleDeleteBranch,
    handleSubmitDeclarativeAnswer,
    handleResolveChoice,
    handleApproveSlip,
    handleDecidePluginCard,
    handleSetupStateChanged,
    handleResolveSetupCard,
    handleDecideCheckpoint,
    handleDismissApproval,
    handleReissueApproval,
    handleDecideRoutineSetup,
    handleSelectThemeFromSlip,
    handleDecideProposalSlip,
    focusRequestMessageInDialogue,
    handleJumpToRequestMessage,
    handleCiteToChat,
    handleClearScrollTarget,
    handleChatDecideCheckpoint,
    handleChatDismissApproval,
    handleChatReissueApproval,
    handleChatOpenBoard,
    handleChatReplyToMessage,
    handleChatOpenReceipt,
    handleChatBrowserSessionAction,
    handleNotifyFromComposer,
  };
}
