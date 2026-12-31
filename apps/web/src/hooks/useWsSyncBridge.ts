import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type {
  EventLogEntry,
  PresenceState,
  ProgressState,
  RunLiveActivity,
  SystemNotice,
  TurnErrorState,
} from '@ailora/protocol';
import { ailoraApi, ApiRequestError } from '../lib/api.js';
import type { CopyBundle } from '../lib/i18n.js';
import type {
  CharacterAvatarConfig,
  PresetAvatarId,
  RoutineDetailPayload,
  RunRecord,
  UiPrefs,
  UserStateRecord,
} from '../lib/types.js';
import {
  AiloraWsMultiplexer,
  type WsConnectionStatus,
  type WsSubagentStatusFrame,
} from '../lib/ws-multiplexer.js';
import {
  authorizationsQueryOptions,
  mcpServersListQueryOptions,
  patchRunLiveActivityInCache,
  pluginsListQueryOptions,
  queryKeys,
  type CoalescedInvalidator,
} from '../queries/index.js';
import { useStreamStore } from '../stores/stream-store.js';

export const WS_DISCONNECTED_POLL_INTERVAL_MS = 2_000;
export const WS_CONNECTED_QUIET_SAFETY_INTERVAL_MS = 25_000;
export const WS_CONNECTED_QUIET_THRESHOLD_MS = 20_000;

export interface ThreadAlertEntry {
  readonly threadId: string;
  readonly excerpt: string;
  readonly createdAt: string;
}

export interface ConnectionNotice {
  readonly message: string;
  readonly actionLabel?: string | undefined;
  readonly onAction?: (() => void) | undefined;
}

export interface UseWsSyncBridgeOptions {
  readonly authStatus: 'checking' | 'unpaired' | 'onboarding_model' | 'paired';
  readonly deskHydrated: boolean;
  readonly copy: CopyBundle;
  readonly invalidator: CoalescedInvalidator;
  readonly sinceSeqRef: MutableRefObject<number>;
  readonly wsMuxRef: MutableRefObject<AiloraWsMultiplexer | null>;
  readonly activeThreadIdRef: MutableRefObject<string>;
  readonly showDialoguePaneRef: MutableRefObject<boolean>;
  readonly hasActiveRun: boolean;
  readonly isStreamingActiveThread: boolean;
  readonly inspectingActiveRun: boolean;
  readonly setActiveThreadId: Dispatch<SetStateAction<string>>;
  readonly setTurnErrorByThread: Dispatch<SetStateAction<Record<string, TurnErrorState>>>;
  readonly setLiveActivityByRunId: Dispatch<SetStateAction<Record<string, RunLiveActivity>>>;
  readonly setPresence: Dispatch<SetStateAction<PresenceState>>;
  readonly setProgress: Dispatch<SetStateAction<ProgressState>>;
  readonly setUserState: Dispatch<SetStateAction<UserStateRecord>>;
  readonly setUiPrefs: Dispatch<SetStateAction<UiPrefs>>;
  readonly setDisplayName: Dispatch<SetStateAction<string>>;
  readonly setAvatarConfig: Dispatch<SetStateAction<CharacterAvatarConfig | undefined>>;
  readonly setLiveVideoEnabled: Dispatch<SetStateAction<boolean>>;
  readonly setPresetId: Dispatch<SetStateAction<PresetAvatarId>>;
  readonly onAuthRevoked: (canBootstrap: boolean) => void;
  readonly loadMessagesForThread: (
    threadId: string,
    options?: { readonly clearStreamOnSettled?: boolean | undefined },
  ) => Promise<void>;
  readonly flushOutbox: () => Promise<void>;
  readonly hydrateDeskData: (explicitThreadId?: string) => Promise<void>;
  readonly refreshMailbox: () => Promise<void>;
  readonly refreshBrowserBridgeStatus: () => Promise<void>;
  readonly showTransientNote: (text: string) => void;
}

export interface UseWsSyncBridgeResult {
  readonly wsStatus: WsConnectionStatus;
  readonly isOnline: boolean;
  readonly connectionNotice: ConnectionNotice | null;
  readonly threadAlertsById: Readonly<Record<string, ThreadAlertEntry>>;
  readonly pendingInboxCountByThread: Readonly<Record<string, number>>;
  readonly subagentStatusByRunId: Readonly<Record<string, WsSubagentStatusFrame>>;
  readonly dismissThreadAlert: (threadId: string) => void;
  readonly handleReconnectWs: () => void;
}

/**
 * WebSocket incremental cache synchronization bridge (ADR-0118).
 *
 * Routes incoming `EventLogEntry` frames into coalesced, entity-keyed TanStack Query
 * `invalidateQueries` / `setQueryData` updates so unrelated background task churn never
 * triggers spurious detail-dialog refetches. Also maintains the 2s `/api/sync/events` +
 * runs-list fallback poller while active run detail polling stays owned by `useInspectDialogs`.
 */
export function useWsSyncBridge({
  authStatus,
  deskHydrated,
  copy,
  invalidator,
  sinceSeqRef,
  wsMuxRef,
  activeThreadIdRef,
  showDialoguePaneRef,
  hasActiveRun,
  isStreamingActiveThread,
  inspectingActiveRun,
  setActiveThreadId,
  setTurnErrorByThread,
  setLiveActivityByRunId,
  setPresence,
  setProgress,
  setUserState,
  setUiPrefs,
  setDisplayName,
  setAvatarConfig,
  setLiveVideoEnabled,
  setPresetId,
  onAuthRevoked,
  loadMessagesForThread,
  flushOutbox,
  hydrateDeskData,
  refreshMailbox,
  refreshBrowserBridgeStatus,
  showTransientNote,
}: UseWsSyncBridgeOptions): UseWsSyncBridgeResult {
  const queryClient = useQueryClient();
  const [wsStatus, setWsStatus] = useState<WsConnectionStatus>('disconnected');
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine !== false : true,
  );
  const [wsDegraded, setWsDegraded] = useState(false);
  const [threadAlertsById, setThreadAlertsById] = useState<Record<string, ThreadAlertEntry>>({});
  const [pendingInboxCountByThread, setPendingInboxCountByThread] = useState<
    Record<string, number>
  >({});
  const [subagentStatusByRunId, setSubagentStatusByRunId] = useState<
    Record<string, WsSubagentStatusFrame>
  >({});
  const wsHasConnectedRef = useRef(false);
  const lastWsFrameAtRef = useRef<number>(Date.now());
  const activeStreamIdByThreadRef = useRef<Map<string, string>>(new Map());
  const lastResumeSyncAtRef = useRef<number>(0);

  const dismissThreadAlert = useCallback((targetThreadId: string) => {
    setThreadAlertsById((prev) => {
      if (!(targetThreadId in prev)) return prev;
      const next = { ...prev };
      delete next[targetThreadId];
      return next;
    });
  }, []);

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

  const handleSyncEvent = useCallback(
    (evt: EventLogEntry) => {
      sinceSeqRef.current = Math.max(sinceSeqRef.current, evt.seq);
      const t = evt.event_type;

      if (t === 'message.created') {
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
                const next: Record<string, ThreadAlertEntry> = {
                  ...prev,
                  [eventThreadId]: {
                    threadId: eventThreadId,
                    excerpt,
                    createdAt: evt.created_at,
                  },
                };
                const entries = Object.values(next)
                  .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
                  .slice(0, 3);
                return Object.fromEntries(entries.map((entry) => [entry.threadId, entry]));
              });
            }
          }
        }
        if (!eventThreadId || eventThreadId === activeThreadIdRef.current) {
          invalidator.schedule('messages:active', () => {
            void loadMessagesForThread(activeThreadIdRef.current);
          });
        } else {
          invalidator.scheduleInvalidate('threads', queryKeys.threads.list(true));
        }
        invalidator.scheduleInvalidate('requests', queryKeys.requests.list());
      } else if (t === 'message.updated') {
        const eventThreadId =
          typeof evt.payload['thread_id'] === 'string' ? evt.payload['thread_id'] : undefined;
        if (!eventThreadId || eventThreadId === activeThreadIdRef.current) {
          invalidator.schedule('messages:active', () => {
            void loadMessagesForThread(activeThreadIdRef.current);
          });
        }
      } else if (t === 'inbox.enqueued' || t === 'inbox.updated') {
        const eventThreadId =
          typeof evt.payload['thread_id'] === 'string' ? evt.payload['thread_id'] : undefined;
        const pendingCount = evt.payload['pending_count'];
        if (eventThreadId && typeof pendingCount === 'number' && Number.isFinite(pendingCount)) {
          setPendingInboxCountByThread((prev) => ({
            ...prev,
            [eventThreadId]: Math.max(0, Math.trunc(pendingCount)),
          }));
        }
        if (
          t === 'inbox.updated' &&
          evt.payload['status'] === 'processed' &&
          (!eventThreadId || eventThreadId === activeThreadIdRef.current)
        ) {
          invalidator.schedule('messages:active', () => {
            void loadMessagesForThread(activeThreadIdRef.current);
          });
        }
      } else if (t === 'subagent.status' || t === 'subagent.message') {
        const eventRunId =
          typeof evt.payload['run_id'] === 'string' ? evt.payload['run_id'] : evt.entity_id;
        if (t === 'subagent.status' && typeof evt.payload['status'] === 'string') {
          if (evt.payload['status'] !== 'running' && eventRunId) {
            setLiveActivityByRunId((prev) => {
              if (!(eventRunId in prev)) return prev;
              const next = { ...prev };
              delete next[eventRunId];
              return next;
            });
          }
        }
        invalidator.scheduleInvalidate('runs', queryKeys.runs.list());
        if (eventRunId) {
          const activeRunQuery = queryClient.getQueryCache().find({
            queryKey: queryKeys.runs.detail(eventRunId),
            exact: true,
            type: 'active',
          });
          if (activeRunQuery) {
            invalidator.scheduleInvalidate(
              `runDetail:${eventRunId}`,
              queryKeys.runs.detail(eventRunId),
            );
          }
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
        invalidator.scheduleInvalidate('runs', queryKeys.runs.list());

        const eventRunId =
          t === 'run.updated'
            ? evt.entity_id
            : typeof evt.payload?.['run_id'] === 'string'
              ? evt.payload['run_id']
              : null;

        if (eventRunId) {
          const activeRunQuery = queryClient.getQueryCache().find({
            queryKey: queryKeys.runs.detail(eventRunId),
            exact: true,
            type: 'active',
          });
          if (activeRunQuery) {
            invalidator.scheduleInvalidate(
              `runDetail:${eventRunId}`,
              queryKeys.runs.detail(eventRunId),
            );
          }
        }

        const activeRoutineQueries = queryClient.getQueryCache().findAll({
          queryKey: queryKeys.routines.details(),
          type: 'active',
        });
        const payloadRoutineId =
          typeof evt.payload?.['routine_id'] === 'string' ? evt.payload['routine_id'] : null;
        for (const q of activeRoutineQueries) {
          const detail = q.state.data as RoutineDetailPayload | undefined;
          const routineId = typeof q.queryKey[3] === 'string' ? q.queryKey[3] : detail?.routine.id;
          if (!routineId) continue;
          const matchesPayload = payloadRoutineId === routineId;
          const matchesHistory =
            eventRunId !== null &&
            Boolean(detail?.history.some((entry) => entry.id === eventRunId));
          if (matchesPayload || matchesHistory) {
            invalidator.scheduleInvalidate(
              `routineDetail:${routineId}`,
              queryKeys.routines.detail(routineId),
            );
          }
        }
      } else if (t === 'card.updated' || t === 'capsule.updated') {
        invalidator.scheduleInvalidate('requests', queryKeys.requests.list());
        invalidator.scheduleInvalidate('capsule', queryKeys.attention.capsule());
        if (evt.entity_type === 'thread') {
          invalidator.cancel('messages:active');
          invalidator.scheduleInvalidate('threads', queryKeys.threads.list(true));
          invalidator.schedule('mailbox', () => {
            void refreshMailbox();
          });
          if (evt.entity_id === activeThreadIdRef.current) {
            activeThreadIdRef.current = 'thread_main';
            setActiveThreadId('thread_main');
            invalidator.schedule('messages:active', () => {
              void loadMessagesForThread(activeThreadIdRef.current);
            });
          }
        } else {
          invalidator.schedule('messages:active', () => {
            void loadMessagesForThread(activeThreadIdRef.current);
          });
        }
      } else if (t === 'browser.bridge.updated') {
        invalidator.schedule('browserBridge', () => {
          void refreshBrowserBridgeStatus();
        });
      } else if (t === 'browser.session.updated') {
        invalidator.schedule('browserSessions', () => {
          void queryClient.invalidateQueries({
            queryKey: queryKeys.browser.sessions(),
            exact: true,
            refetchType: 'active',
          });
          void queryClient.invalidateQueries({
            queryKey: queryKeys.browser.sessionDetails(),
            refetchType: 'active',
          });
        });
      } else if (t === 'goal.updated') {
        invalidator.scheduleInvalidate('goals', queryKeys.goals.list());
      } else if (t === 'routine.updated') {
        invalidator.scheduleInvalidate('routines', queryKeys.routines.list());
        const eventRoutineId =
          typeof evt.payload?.['routine_id'] === 'string'
            ? evt.payload['routine_id']
            : evt.entity_id;
        if (eventRoutineId) {
          const activeRoutineQuery = queryClient.getQueryCache().find({
            queryKey: queryKeys.routines.detail(eventRoutineId),
            exact: true,
            type: 'active',
          });
          if (activeRoutineQuery) {
            invalidator.scheduleInvalidate(
              `routineDetail:${eventRoutineId}`,
              queryKeys.routines.detail(eventRoutineId),
            );
          }
        }
      } else if (t === 'board.updated') {
        invalidator.schedule('boards', () => {
          void queryClient.invalidateQueries({
            queryKey: queryKeys.boards.list(),
            exact: true,
            refetchType: 'active',
          });
          void queryClient.invalidateQueries({
            queryKey: queryKeys.library.trash(),
            exact: true,
            refetchType: 'active',
          });
        });
      } else if (t === 'library.updated') {
        invalidator.schedule('library', () => {
          void queryClient.invalidateQueries({
            queryKey: queryKeys.library.list(),
            exact: true,
            refetchType: 'active',
          });
          void queryClient.invalidateQueries({
            queryKey: queryKeys.library.trash(),
            exact: true,
            refetchType: 'active',
          });
        });
      } else if (t === 'identity.updated') {
        invalidator.schedule('identity', () => {
          void queryClient.invalidateQueries({
            queryKey: queryKeys.identity.docs(),
            exact: true,
            refetchType: 'active',
          });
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
          invalidator.scheduleInvalidate('threads', queryKeys.threads.list(true));
          invalidator.schedule('mailbox', () => {
            void refreshMailbox();
          });
          return;
        }
        if (
          evt.entity_type === 'email_account' ||
          evt.entity_type === 'inbound_email' ||
          evt.entity_type === 'outbound_email'
        ) {
          invalidator.schedule('mailbox', () => {
            void refreshMailbox();
          });
          return;
        }
        if (evt.entity_type === 'runner_local_host' || evt.entity_type === 'runner_device') {
          invalidator.scheduleInvalidate('runner_devices', queryKeys.devices.runners());
          return;
        }
        invalidator.schedule('settings', () => {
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
        });
        if (
          evt.entity_type === 'mcp_server' ||
          evt.entity_type === 'plugin' ||
          evt.entity_type === 'plugin_component' ||
          evt.entity_type === 'autonomy_grant' ||
          evt.entity_type === 'user_state'
        ) {
          invalidator.schedule('settings:plugins_auth', () => {
            void queryClient
              .fetchQuery({ ...mcpServersListQueryOptions(), staleTime: 0 })
              .catch(() => undefined);
            void queryClient
              .fetchQuery({ ...pluginsListQueryOptions(), staleTime: 0 })
              .catch(() => undefined);
            void queryClient
              .fetchQuery({ ...authorizationsQueryOptions(), staleTime: 0 })
              .catch(() => undefined);
          });
        }
      } else if (t === 'device.revoked') {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.devices.list(),
          exact: true,
          refetchType: 'active',
        });
        void ailoraApi
          .getSessionStatus()
          .then((s) => {
            if (!s.paired) {
              invalidator.cancelAll();
              onAuthRevoked(s.can_bootstrap);
            }
          })
          .catch(() => undefined);
      }
    },
    [
      activeThreadIdRef,
      invalidator,
      loadMessagesForThread,
      onAuthRevoked,
      queryClient,
      refreshBrowserBridgeStatus,
      refreshMailbox,
      setActiveThreadId,
      setAvatarConfig,
      setDisplayName,
      setLiveActivityByRunId,
      setLiveVideoEnabled,
      setPresetId,
      setTurnErrorByThread,
      setUiPrefs,
      setUserState,
      sinceSeqRef,
    ],
  );

  // Realtime WS multiplexer when paired & initial desk cursor hydrated
  useEffect(() => {
    if (!deskHydrated) return;
    if (authStatus !== 'paired' && authStatus !== 'onboarding_model') return;

    const mux = new AiloraWsMultiplexer({
      onStatus: (st) => {
        setWsStatus(st);
        if (st === 'connected') {
          lastWsFrameAtRef.current = Date.now();
          void flushOutbox();
        }
      },
      onEvent: (evt) => {
        lastWsFrameAtRef.current = Date.now();
        handleSyncEvent(evt);
      },
      onPresence: (st) => {
        lastWsFrameAtRef.current = Date.now();
        setPresence(st);
      },
      onProgress: (st) => {
        lastWsFrameAtRef.current = Date.now();
        setProgress(st);
      },
      onRunActivity: (activity) => {
        lastWsFrameAtRef.current = Date.now();
        patchRunLiveActivityInCache(queryClient, activity);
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
      onInboxUpdated: (frame) => {
        lastWsFrameAtRef.current = Date.now();
        setPendingInboxCountByThread((prev) => ({
          ...prev,
          [frame.thread_id]: frame.pending_count,
        }));
        if (frame.status === 'processed' && frame.thread_id === activeThreadIdRef.current) {
          invalidator.schedule(
            `messages:${frame.thread_id}`,
            () => {
              void loadMessagesForThread(frame.thread_id, { clearStreamOnSettled: false });
            },
            32,
          );
        }
      },
      onSubagentStatus: (frame) => {
        lastWsFrameAtRef.current = Date.now();
        setSubagentStatusByRunId((prev) => ({
          ...prev,
          [frame.run_id]: frame,
        }));
        if (frame.status !== 'running') {
          setLiveActivityByRunId((prev) => {
            if (!(frame.run_id in prev)) return prev;
            const next = { ...prev };
            delete next[frame.run_id];
            return next;
          });
        }
        queryClient.setQueryData<{ readonly items: readonly RunRecord[] } | undefined>(
          queryKeys.runs.list(),
          (prev) => {
            if (!prev) return prev;
            let matched = false;
            const nextItems = prev.items.map((run) => {
              if (run.id !== frame.run_id) return run;
              matched = true;
              return {
                ...run,
                status: frame.status,
                ...(frame.subagent_name !== undefined
                  ? { subagent_name: frame.subagent_name }
                  : {}),
                ...(frame.template !== undefined ? { template: frame.template } : {}),
                ...(frame.lane !== undefined ? { lane: frame.lane } : {}),
                ...(frame.error_summary !== undefined
                  ? { error_summary: frame.error_summary }
                  : {}),
                updated_at: frame.updated_at,
              };
            });
            return matched ? { ...prev, items: nextItems } : prev;
          },
        );
        invalidator.scheduleInvalidate('runs', queryKeys.runs.list());
        const activeRunQuery = queryClient.getQueryCache().find({
          queryKey: queryKeys.runs.detail(frame.run_id),
          exact: true,
          type: 'active',
        });
        if (activeRunQuery) {
          invalidator.scheduleInvalidate(
            `runDetail:${frame.run_id}`,
            queryKeys.runs.detail(frame.run_id),
          );
        }
      },
      onSubagentMessage: (frame) => {
        lastWsFrameAtRef.current = Date.now();
        invalidator.scheduleInvalidate('runs', queryKeys.runs.list());
        const activeRunQuery = queryClient.getQueryCache().find({
          queryKey: queryKeys.runs.detail(frame.run_id),
          exact: true,
          type: 'active',
        });
        if (activeRunQuery) {
          invalidator.scheduleInvalidate(
            `runDetail:${frame.run_id}`,
            queryKeys.runs.detail(frame.run_id),
          );
        }
      },
      onStreamUpdate: (stream) => {
        lastWsFrameAtRef.current = Date.now();
        if (stream.status !== 'streaming') {
          const trackedStreamId = activeStreamIdByThreadRef.current.get(stream.threadId);
          if (trackedStreamId && trackedStreamId !== stream.streamId) {
            return;
          }
          activeStreamIdByThreadRef.current.delete(stream.threadId);
          if (stream.threadId === activeThreadIdRef.current) {
            invalidator.schedule(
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
        activeStreamIdByThreadRef.current.set(stream.threadId, stream.streamId);
        useStreamStore.getState().setThreadStream(stream.threadId, stream.text);
      },
      onTurnError: ({ threadId, streamId, error }) => {
        lastWsFrameAtRef.current = Date.now();
        const trackedStreamId = activeStreamIdByThreadRef.current.get(threadId);
        if (!trackedStreamId || trackedStreamId === streamId) {
          activeStreamIdByThreadRef.current.delete(threadId);
          useStreamStore.getState().clearThreadStream(threadId);
        }
        setTurnErrorByThread((prev) => ({ ...prev, [threadId]: error }));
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
        lastWsFrameAtRef.current = Date.now();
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
              invalidator.cancelAll();
              onAuthRevoked(s.can_bootstrap);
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
    activeThreadIdRef,
    authStatus,
    copy,
    deskHydrated,
    flushOutbox,
    handleSyncEvent,
    hydrateDeskData,
    invalidator,
    loadMessagesForThread,
    onAuthRevoked,
    queryClient,
    setLiveActivityByRunId,
    setPresence,
    setProgress,
    setTurnErrorByThread,
    showDialoguePaneRef,
    showTransientNote,
    sinceSeqRef,
    wsMuxRef,
  ]);

  const triggerResumeSync = useCallback(
    (mode: 'visibility' | 'pageshow' | 'online') => {
      if (!deskHydrated || (authStatus !== 'paired' && authStatus !== 'onboarding_model')) {
        return;
      }
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return;
      }
      const now = Date.now();
      if (mode !== 'online' && now - lastResumeSyncAtRef.current < 300) {
        return;
      }
      lastResumeSyncAtRef.current = now;

      const mux = wsMuxRef.current;
      if (mux) {
        if (mode === 'online') {
          mux.reconnectNow();
        } else {
          mux.checkConnection();
        }
      }

      void ailoraApi
        .getSyncEvents(sinceSeqRef.current)
        .then((res) => {
          if (typeof res.next_seq === 'number' && Number.isFinite(res.next_seq)) {
            sinceSeqRef.current = Math.max(sinceSeqRef.current, res.next_seq);
            wsMuxRef.current?.updateSinceSeq(sinceSeqRef.current);
          }
          for (const evt of res.items) {
            handleSyncEvent(evt);
          }
        })
        .catch((err: unknown) => {
          if (
            err instanceof ApiRequestError &&
            (err.status === 410 || err.code === 'ERR_SYNC_CURSOR_EXPIRED')
          ) {
            void hydrateDeskData();
          }
        });

      // Immediately refresh active thread messages + `active_stream` snapshot so any reply
      // emitted while the tab or mobile PWA was locked/backgrounded appears right away.
      void loadMessagesForThread(activeThreadIdRef.current);
      void flushOutbox();

      if (hasActiveRun || inspectingActiveRun) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.runs.list(),
          exact: true,
          refetchType: 'active',
        });
      }
    },
    [
      activeThreadIdRef,
      authStatus,
      deskHydrated,
      flushOutbox,
      handleSyncEvent,
      hasActiveRun,
      hydrateDeskData,
      inspectingActiveRun,
      loadMessagesForThread,
      queryClient,
      sinceSeqRef,
      wsMuxRef,
    ],
  );

  // Foreground resume & network recovery hooks (ADR-0122): self-heal half-open mobile WS
  // connections and catch up missed events, thread messages, and active streams immediately.
  useEffect(() => {
    const onOnline = () => {
      setIsOnline(true);
      triggerResumeSync('online');
    };
    const onOffline = () => {
      setIsOnline(false);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        triggerResumeSync('visibility');
      }
    };
    const onPageShow = () => {
      triggerResumeSync('pageshow');
    };
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [triggerResumeSync]);

  // Degraded 2s HTTP fallback poller ONLY when WS is not connected. When WS is connected,
  // stop high-frequency 2s polling; keep only a low-frequency quiet-socket safety net (>= 20s)
  // while active runs/streams exist and no WS frame has arrived recently.
  // Active inspected run detail polling stays owned declaratively by `useInspectDialogs`.
  useEffect(() => {
    if (authStatus !== 'paired') return;
    const wsConnected = wsStatus === 'connected';
    const needsActiveSafetyNet = hasActiveRun || isStreamingActiveThread || inspectingActiveRun;
    if (wsConnected && !needsActiveSafetyNet) {
      return;
    }

    const intervalMs = wsConnected
      ? WS_CONNECTED_QUIET_SAFETY_INTERVAL_MS
      : WS_DISCONNECTED_POLL_INTERVAL_MS;

    const timer = window.setInterval(() => {
      if (wsConnected && Date.now() - lastWsFrameAtRef.current < WS_CONNECTED_QUIET_THRESHOLD_MS) {
        return;
      }
      void ailoraApi
        .getSyncEvents(sinceSeqRef.current)
        .then((res) => {
          if (typeof res.next_seq === 'number' && Number.isFinite(res.next_seq)) {
            sinceSeqRef.current = Math.max(sinceSeqRef.current, res.next_seq);
          }
          for (const evt of res.items) {
            handleSyncEvent(evt);
          }
        })
        .catch(() => undefined);

      if (hasActiveRun || inspectingActiveRun) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.runs.list(),
          exact: true,
          refetchType: 'active',
        });
      }
    }, intervalMs);

    return () => {
      window.clearInterval(timer);
    };
  }, [
    authStatus,
    handleSyncEvent,
    hasActiveRun,
    inspectingActiveRun,
    isStreamingActiveThread,
    queryClient,
    sinceSeqRef,
    wsStatus,
  ]);

  const handleReconnectWs = useCallback(() => {
    const mux = wsMuxRef.current;
    if (mux) {
      mux.disconnect();
      mux.connect(sinceSeqRef.current);
    }
    void flushOutbox();
  }, [flushOutbox, sinceSeqRef, wsMuxRef]);

  const connectionNotice = useMemo<ConnectionNotice | null>(() => {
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

  return {
    wsStatus,
    isOnline,
    connectionNotice,
    threadAlertsById,
    pendingInboxCountByThread,
    subagentStatusByRunId,
    dismissThreadAlert,
    handleReconnectWs,
  };
}
