import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ailoraApi } from '../lib/api.js';
import { formatLocalizedError } from '../lib/errors.js';
import type { CopyBundle } from '../lib/i18n.js';
import type {
  BrowserSessionRecord,
  LocaleCode,
  RequestDetailPayload,
  RoutineDetailPayload,
  RunDetailPayload,
} from '../lib/types.js';
import {
  ACTIVE_RUN_POLL_INTERVAL_MS,
  authorizationsQueryOptions,
  browserSessionDetailQueryOptions,
  browserSiteStatesQueryOptions,
  isRunDetailActive,
  mcpServersListQueryOptions,
  pluginsListQueryOptions,
  queryKeys,
  requestDetailQueryOptions,
  routineDetailQueryOptions,
  runDetailQueryOptions,
  runnerDevicesQueryOptions,
  type CoalescedInvalidator,
} from '../queries/index.js';

export interface RoutineExecutionBackendUpdate {
  readonly worker_adapter: 'builtin' | 'acp' | 'a2a';
  readonly target_agent: string | null;
  readonly runner_device_id: string | null;
}

export interface UseInspectDialogsOptions {
  readonly isPaired: boolean;
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly invalidator: CoalescedInvalidator;
  readonly showTransientNote: (text: string) => void;
  readonly loadActiveThreadMessages: (options?: {
    readonly clearStreamOnSettled?: boolean | undefined;
  }) => Promise<void>;
}

export interface UseInspectDialogsResult {
  // Run / Footprint detail
  readonly inspectRunId: string | null;
  readonly inspectRunDetail: RunDetailPayload | null;
  readonly inspectRunOpen: boolean;
  readonly inspectRunLoading: boolean;
  readonly inspectRunError: string | null;
  readonly inspectingActiveRun: boolean;
  readonly pendingBudgetResumeInstruction: string | undefined;
  readonly setPendingBudgetResumeInstruction: (instruction: string | undefined) => void;
  readonly openInspectRun: (runId: string) => void;
  readonly closeInspectRun: () => void;
  readonly retryInspectRun: () => void;
  readonly handleStopRun: (runId: string) => void;
  readonly handlePauseRun: (runId: string) => Promise<void>;
  readonly handleResumeRun: (
    runId: string,
    input?: {
      readonly mode?: 'resume' | 'redo' | undefined;
      readonly instruction?: string | undefined;
      readonly additional_budget_usd?: number | undefined;
    },
  ) => Promise<void>;
  readonly handleSteerRun: (runId: string, instruction: string) => Promise<void>;

  // Routine / Commitment detail
  readonly inspectRoutineId: string | null;
  readonly inspectRoutineDetail: RoutineDetailPayload | null;
  readonly inspectRoutineOpen: boolean;
  readonly inspectRoutineLoading: boolean;
  readonly inspectRoutineError: string | null;
  readonly openInspectRoutine: (routineId: string) => void;
  readonly closeInspectRoutine: () => void;
  readonly retryInspectRoutine: () => void;
  readonly handleToggleRoutineEnabled: (routineId: string, enabled: boolean) => Promise<void>;
  readonly handleChangeRoutinePermission: (
    routineId: string,
    permissionMode: 'auto' | 'ask',
  ) => Promise<void>;
  readonly handleChangeRoutineExecutionBackend: (
    routineId: string,
    patch: RoutineExecutionBackendUpdate,
  ) => Promise<void>;
  readonly handleTriggerRoutineNow: (routineId: string) => Promise<void>;
  readonly handleDeleteRoutine: (routineId: string) => Promise<void>;

  // Request detail
  readonly inspectRequestId: string | null;
  readonly inspectRequestDetail: RequestDetailPayload | null;
  readonly inspectRequestOpen: boolean;
  readonly inspectRequestLoading: boolean;
  readonly openInspectRequest: (requestId: string) => void;
  readonly closeInspectRequest: () => void;
  readonly handleDecideProposalInDialog: (
    proposalId: string,
    decision: 'approve' | 'reject',
  ) => Promise<void>;
  readonly handleDecidePluginCardInDialog: (
    messageId: string,
    cardId: string,
    decision: 'confirm' | 'cancel',
  ) => Promise<void>;
  readonly handleDecideApprovalInDialog: (
    approvalId: string,
    decision: 'approved' | 'denied',
    options?: {
      readonly elicitationContent?: Readonly<Record<string, unknown>> | undefined;
    },
  ) => Promise<void>;
  readonly refreshOpenDetailSurfaces: () => Promise<void>;
  readonly switchOpenRequestIfMatching: (
    expectedOpenId: string | null,
    nextRequestId: string,
  ) => void;
  readonly getActiveRequestId: () => string | null;

  // Browser session detail
  readonly inspectBrowserSession: BrowserSessionRecord | null;
  readonly openInspectBrowserSession: (sessionId: string) => void;
  readonly closeInspectBrowserSession: () => void;

  // Lifecycle cleanup
  readonly closeAllInspectDialogs: () => void;
}

/**
 * Unified TanStack Query controller for FootprintDetailDialog, CommitmentDetailDialog,
 * RequestDetailDialog, and BrowserSessionDialog (ADR-0118).
 *
 * Eliminates hand-rolled `useRef` sequence counters, polling timer refs, and resurrection guards:
 * - Every query forwards TanStack Query's `AbortSignal` to `ailoraApi` / `fetch`.
 * - Opening, switching, closing, unpairing, or Day-0 reset cancels in-flight queries and removes
 *   stale detail cache entries so late responses can never resurrect or crosstalk.
 * - Active run fallback polling uses conditional `refetchInterval` strictly for the currently
 *   viewed active run; terminal runs are never polled because of unrelated background activity.
 */
export function useInspectDialogs({
  isPaired,
  copy,
  locale,
  invalidator,
  showTransientNote,
  loadActiveThreadMessages,
}: UseInspectDialogsOptions): UseInspectDialogsResult {
  const queryClient = useQueryClient();

  const [inspectRunId, setInspectRunId] = useState<string | null>(null);
  const inspectRunIdRef = useRef<string | null>(null);
  inspectRunIdRef.current = inspectRunId;
  const [pendingBudgetResumeInstruction, setPendingBudgetResumeInstruction] = useState<
    string | undefined
  >(undefined);
  const [inspectRoutineId, setInspectRoutineId] = useState<string | null>(null);
  const inspectRoutineIdRef = useRef<string | null>(null);
  inspectRoutineIdRef.current = inspectRoutineId;
  const [inspectRequestId, setInspectRequestId] = useState<string | null>(null);
  const inspectRequestIdRef = useRef<string | null>(null);
  inspectRequestIdRef.current = inspectRequestId;
  const [inspectBrowserSessionId, setInspectBrowserSessionId] = useState<string | null>(null);
  const inspectBrowserSessionIdRef = useRef<string | null>(null);
  inspectBrowserSessionIdRef.current = inspectBrowserSessionId;

  const runDetailQuery = useQuery({
    ...runDetailQueryOptions(inspectRunId ?? ''),
    enabled: isPaired && inspectRunId !== null,
    refetchInterval: (query) =>
      isPaired && inspectRunId !== null && isRunDetailActive(query.state.data)
        ? ACTIVE_RUN_POLL_INTERVAL_MS
        : false,
  });

  const routineDetailQuery = useQuery({
    ...routineDetailQueryOptions(inspectRoutineId ?? ''),
    enabled: isPaired && inspectRoutineId !== null,
  });

  const requestDetailQuery = useQuery({
    ...requestDetailQueryOptions(inspectRequestId ?? ''),
    enabled: isPaired && inspectRequestId !== null,
  });

  const browserSessionQuery = useQuery({
    ...browserSessionDetailQueryOptions(inspectBrowserSessionId ?? ''),
    enabled: isPaired && inspectBrowserSessionId !== null,
  });

  // RequestDetailDialog has no inline error retry UI; if initial load fails, immediately close
  // and remove the failed query so subsequent approval actions never resurrect it.
  useEffect(() => {
    if (!inspectRequestId) return;
    if (!requestDetailQuery.isError || requestDetailQuery.data !== undefined) return;
    invalidator.cancelPrefix('requestDetail:');
    queryClient.removeQueries({ queryKey: queryKeys.requests.details() });
    setInspectRequestId(null);
    showTransientNote(copy.common.requestOpenFailed);
  }, [
    copy.common.requestOpenFailed,
    inspectRequestId,
    invalidator,
    queryClient,
    requestDetailQuery.data,
    requestDetailQuery.isError,
    showTransientNote,
  ]);

  // BrowserSessionDialog closes silently if initial fetch fails.
  useEffect(() => {
    if (!inspectBrowserSessionId) return;
    if (!browserSessionQuery.isError || browserSessionQuery.data !== undefined) return;
    queryClient.removeQueries({ queryKey: queryKeys.browser.sessionDetails() });
    setInspectBrowserSessionId(null);
  }, [browserSessionQuery.data, browserSessionQuery.isError, inspectBrowserSessionId, queryClient]);

  const openInspectRun = useCallback(
    (runId: string) => {
      invalidator.cancelPrefix('runDetail:');
      if (inspectRunIdRef.current === runId) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.runs.detail(runId),
          exact: true,
          refetchType: 'active',
        });
        return;
      }
      void queryClient.cancelQueries({ queryKey: queryKeys.runs.details() });
      queryClient.removeQueries({ queryKey: queryKeys.runs.details() });
      setInspectRunId(runId);
    },
    [invalidator, queryClient],
  );

  const closeInspectRun = useCallback(() => {
    invalidator.cancelPrefix('runDetail:');
    void queryClient.cancelQueries({ queryKey: queryKeys.runs.details() });
    queryClient.removeQueries({ queryKey: queryKeys.runs.details() });
    setInspectRunId(null);
    setPendingBudgetResumeInstruction(undefined);
  }, [invalidator, queryClient]);

  const retryInspectRun = useCallback(() => {
    if (inspectRunId) {
      void runDetailQuery.refetch();
    }
  }, [inspectRunId, runDetailQuery]);

  const openInspectRoutine = useCallback(
    (routineId: string) => {
      invalidator.cancelPrefix('routineDetail:');
      void queryClient
        .fetchQuery({ ...runnerDevicesQueryOptions(), staleTime: 0 })
        .catch(() => undefined);
      if (inspectRoutineIdRef.current === routineId) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.routines.detail(routineId),
          exact: true,
          refetchType: 'active',
        });
        return;
      }
      void queryClient.cancelQueries({ queryKey: queryKeys.routines.details() });
      queryClient.removeQueries({ queryKey: queryKeys.routines.details() });
      setInspectRoutineId(routineId);
    },
    [invalidator, queryClient],
  );

  const closeInspectRoutine = useCallback(() => {
    invalidator.cancelPrefix('routineDetail:');
    void queryClient.cancelQueries({ queryKey: queryKeys.routines.details() });
    queryClient.removeQueries({ queryKey: queryKeys.routines.details() });
    setInspectRoutineId(null);
  }, [invalidator, queryClient]);

  const retryInspectRoutine = useCallback(() => {
    if (inspectRoutineId) {
      void routineDetailQuery.refetch();
    }
  }, [inspectRoutineId, routineDetailQuery]);

  const openInspectRequest = useCallback(
    (requestId: string) => {
      invalidator.cancelPrefix('requestDetail:');
      if (inspectRequestIdRef.current === requestId) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.requests.detail(requestId),
          exact: true,
          refetchType: 'active',
        });
        return;
      }
      void queryClient.cancelQueries({ queryKey: queryKeys.requests.details() });
      queryClient.removeQueries({ queryKey: queryKeys.requests.details() });
      setInspectRequestId(requestId);
    },
    [invalidator, queryClient],
  );

  const closeInspectRequest = useCallback(() => {
    invalidator.cancelPrefix('requestDetail:');
    void queryClient.cancelQueries({ queryKey: queryKeys.requests.details() });
    queryClient.removeQueries({ queryKey: queryKeys.requests.details() });
    setInspectRequestId(null);
  }, [invalidator, queryClient]);

  const openInspectBrowserSession = useCallback(
    (sessionId: string) => {
      void queryClient
        .fetchQuery({ ...browserSiteStatesQueryOptions(), staleTime: 0 })
        .catch(() => undefined);
      if (inspectBrowserSessionIdRef.current === sessionId) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.browser.session(sessionId),
          exact: true,
          refetchType: 'active',
        });
        return;
      }
      void queryClient.cancelQueries({ queryKey: queryKeys.browser.sessionDetails() });
      queryClient.removeQueries({ queryKey: queryKeys.browser.sessionDetails() });
      setInspectBrowserSessionId(sessionId);
    },
    [queryClient],
  );

  const closeInspectBrowserSession = useCallback(() => {
    void queryClient.cancelQueries({ queryKey: queryKeys.browser.sessionDetails() });
    queryClient.removeQueries({ queryKey: queryKeys.browser.sessionDetails() });
    setInspectBrowserSessionId(null);
  }, [queryClient]);

  const closeAllInspectDialogs = useCallback(() => {
    invalidator.cancelPrefix('runDetail:');
    invalidator.cancelPrefix('routineDetail:');
    invalidator.cancelPrefix('requestDetail:');
    void queryClient.cancelQueries({ queryKey: queryKeys.runs.details() });
    void queryClient.cancelQueries({ queryKey: queryKeys.routines.details() });
    void queryClient.cancelQueries({ queryKey: queryKeys.requests.details() });
    void queryClient.cancelQueries({ queryKey: queryKeys.browser.sessionDetails() });
    queryClient.removeQueries({ queryKey: queryKeys.runs.details() });
    queryClient.removeQueries({ queryKey: queryKeys.routines.details() });
    queryClient.removeQueries({ queryKey: queryKeys.requests.details() });
    queryClient.removeQueries({ queryKey: queryKeys.browser.sessionDetails() });
    setInspectRunId(null);
    setPendingBudgetResumeInstruction(undefined);
    setInspectRoutineId(null);
    setInspectRequestId(null);
    setInspectBrowserSessionId(null);
  }, [invalidator, queryClient]);

  // Close and cancel all detail queries when auth leaves paired state.
  useEffect(() => {
    if (!isPaired) {
      closeAllInspectDialogs();
    }
  }, [closeAllInspectDialogs, isPaired]);

  const handleStopRun = useCallback(
    (runId: string) => {
      void ailoraApi
        .stopRun(runId)
        .then(async () => {
          await Promise.all([
            queryClient.invalidateQueries({
              queryKey: queryKeys.runs.detail(runId),
              exact: true,
              refetchType: 'active',
            }),
            queryClient.invalidateQueries({
              queryKey: queryKeys.runs.list(),
              exact: true,
              refetchType: 'active',
            }),
          ]);
        })
        .catch(() => showTransientNote(copy.collectionActionFailed));
    },
    [copy.collectionActionFailed, queryClient, showTransientNote],
  );

  const handlePauseRun = useCallback(
    async (runId: string) => {
      await ailoraApi.pauseRun(runId);
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.runs.detail(runId),
          exact: true,
          refetchType: 'active',
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.runs.list(),
          exact: true,
          refetchType: 'active',
        }),
      ]);
      showTransientNote(copy.footprint.runControlPausedToast);
    },
    [copy.footprint.runControlPausedToast, queryClient, showTransientNote],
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
      const res = await ailoraApi.resumeRun(runId, input);
      const nextRunId = res.run?.id || runId;
      if (nextRunId !== runId) {
        invalidator.cancel(`runDetail:${runId}`);
        void queryClient.cancelQueries({ queryKey: queryKeys.runs.detail(runId), exact: true });
        queryClient.removeQueries({ queryKey: queryKeys.runs.detail(runId), exact: true });
        setInspectRunId((cur) => (cur === runId ? nextRunId : cur));
      } else {
        await queryClient.invalidateQueries({
          queryKey: queryKeys.runs.detail(runId),
          exact: true,
          refetchType: 'active',
        });
      }
      setPendingBudgetResumeInstruction(undefined);
      await queryClient.invalidateQueries({
        queryKey: queryKeys.runs.list(),
        exact: true,
        refetchType: 'active',
      });
      showTransientNote(
        res.mode === 'redo'
          ? copy.footprint.runControlRedoneToast
          : copy.footprint.runControlResumedToast,
      );
    },
    [
      copy.footprint.runControlRedoneToast,
      copy.footprint.runControlResumedToast,
      invalidator,
      queryClient,
      showTransientNote,
    ],
  );

  const handleSteerRun = useCallback(
    async (runId: string, instruction: string) => {
      await ailoraApi.steerRun(runId, instruction);
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.runs.detail(runId),
          exact: true,
          refetchType: 'active',
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.runs.list(),
          exact: true,
          refetchType: 'active',
        }),
      ]);
      showTransientNote(copy.footprint.steerSentToast);
    },
    [copy.footprint.steerSentToast, queryClient, showTransientNote],
  );

  const handleToggleRoutineEnabled = useCallback(
    async (routineId: string, enabled: boolean) => {
      await ailoraApi.updateRoutine(routineId, { enabled });
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.routines.detail(routineId),
          exact: true,
          refetchType: 'active',
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.routines.list(),
          exact: true,
          refetchType: 'active',
        }),
      ]);
    },
    [queryClient],
  );

  const handleChangeRoutinePermission = useCallback(
    async (routineId: string, permissionMode: 'auto' | 'ask') => {
      await ailoraApi.updateRoutine(routineId, { permission_mode: permissionMode });
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.routines.detail(routineId),
          exact: true,
          refetchType: 'active',
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.routines.list(),
          exact: true,
          refetchType: 'active',
        }),
      ]);
    },
    [queryClient],
  );

  const handleChangeRoutineExecutionBackend = useCallback(
    async (routineId: string, patch: RoutineExecutionBackendUpdate) => {
      try {
        await ailoraApi.updateRoutine(routineId, patch);
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: queryKeys.routines.detail(routineId),
            exact: true,
            refetchType: 'active',
          }),
          queryClient.invalidateQueries({
            queryKey: queryKeys.routines.list(),
            exact: true,
            refetchType: 'active',
          }),
        ]);
        showTransientNote(copy.footprint.executionBackendUpdatedToast);
      } catch (err) {
        showTransientNote(formatLocalizedError(err, locale));
      }
    },
    [copy.footprint.executionBackendUpdatedToast, locale, queryClient, showTransientNote],
  );

  const handleTriggerRoutineNow = useCallback(
    async (routineId: string) => {
      await ailoraApi.triggerRoutine(routineId);
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.routines.detail(routineId),
          exact: true,
          refetchType: 'active',
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.routines.list(),
          exact: true,
          refetchType: 'active',
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.runs.list(),
          exact: true,
          refetchType: 'active',
        }),
      ]);
    },
    [queryClient],
  );

  const handleDeleteRoutine = useCallback(
    async (routineId: string) => {
      await ailoraApi.deleteRoutine(routineId);
      closeInspectRoutine();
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
      ]);
    },
    [closeInspectRoutine, queryClient],
  );

  const handleDecideProposalInDialog = useCallback(
    async (proposalId: string, decision: 'approve' | 'reject') => {
      await ailoraApi.decidePersonalityProposal(proposalId, decision);
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.requests.details(),
          refetchType: 'active',
        }),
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
        loadActiveThreadMessages({ clearStreamOnSettled: true }),
      ]);
    },
    [loadActiveThreadMessages, queryClient],
  );

  const handleDecidePluginCardInDialog = useCallback(
    async (_messageId: string, cardId: string, decision: 'confirm' | 'cancel') => {
      await ailoraApi.decidePluginCard(cardId, decision);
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
        queryClient.invalidateQueries({
          queryKey: queryKeys.requests.details(),
          refetchType: 'active',
        }),
      ]);
      await loadActiveThreadMessages().catch(() => undefined);
    },
    [loadActiveThreadMessages, queryClient],
  );

  const handleDecideApprovalInDialog = useCallback(
    async (
      approvalId: string,
      decision: 'approved' | 'denied',
      options?: {
        readonly elicitationContent?: Readonly<Record<string, unknown>> | undefined;
      },
    ) => {
      await ailoraApi.decideApproval(approvalId, {
        decision,
        scope: 'once',
        ...(options?.elicitationContent
          ? { elicitation_content: { ...options.elicitationContent } }
          : {}),
      });
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.requests.details(),
          refetchType: 'active',
        }),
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
        loadActiveThreadMessages({ clearStreamOnSettled: true }).catch(() => undefined),
      ]);
    },
    [loadActiveThreadMessages, queryClient],
  );

  const refreshOpenDetailSurfaces = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: queryKeys.requests.details(),
        refetchType: 'active',
      }),
      queryClient.invalidateQueries({
        queryKey: queryKeys.runs.details(),
        refetchType: 'active',
      }),
    ]);
  }, [queryClient]);

  const getActiveRequestId = useCallback((): string | null => {
    const active = queryClient
      .getQueryCache()
      .findAll({ queryKey: queryKeys.requests.details(), type: 'active' });
    const first = active[0];
    return first && typeof first.queryKey[3] === 'string' ? first.queryKey[3] : null;
  }, [queryClient]);

  const switchOpenRequestIfMatching = useCallback(
    (expectedOpenId: string | null, nextRequestId: string) => {
      if (!expectedOpenId) return;
      if (expectedOpenId === nextRequestId) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.requests.detail(expectedOpenId),
          exact: true,
          refetchType: 'active',
        });
        return;
      }
      invalidator.cancel(`requestDetail:${expectedOpenId}`);
      void queryClient.cancelQueries({
        queryKey: queryKeys.requests.detail(expectedOpenId),
        exact: true,
      });
      queryClient.removeQueries({
        queryKey: queryKeys.requests.detail(expectedOpenId),
        exact: true,
      });
      setInspectRequestId((cur) => (cur === expectedOpenId ? nextRequestId : cur));
    },
    [invalidator, queryClient],
  );

  const inspectRunDetail = inspectRunId ? (runDetailQuery.data ?? null) : null;
  const inspectRunLoading =
    Boolean(inspectRunId) && !runDetailQuery.data && runDetailQuery.isFetching;
  const inspectRunError =
    Boolean(inspectRunId) && runDetailQuery.isError && !runDetailQuery.data
      ? copy.detailLoadError
      : null;
  const inspectRunOpen = inspectRunId !== null;
  const inspectingActiveRun = isRunDetailActive(inspectRunDetail);

  const inspectRoutineDetail = inspectRoutineId ? (routineDetailQuery.data ?? null) : null;
  const inspectRoutineLoading =
    Boolean(inspectRoutineId) && !routineDetailQuery.data && routineDetailQuery.isFetching;
  const inspectRoutineError =
    Boolean(inspectRoutineId) && routineDetailQuery.isError && !routineDetailQuery.data
      ? copy.detailLoadError
      : null;
  const inspectRoutineOpen = inspectRoutineId !== null;

  const inspectRequestDetail = inspectRequestId ? (requestDetailQuery.data ?? null) : null;
  const inspectRequestLoading =
    Boolean(inspectRequestId) && !requestDetailQuery.data && requestDetailQuery.isFetching;
  const inspectRequestOpen =
    inspectRequestId !== null &&
    !(requestDetailQuery.isError && requestDetailQuery.data === undefined);

  const inspectBrowserSession = inspectBrowserSessionId
    ? (browserSessionQuery.data?.session ?? null)
    : null;

  return {
    inspectRunId,
    inspectRunDetail,
    inspectRunOpen,
    inspectRunLoading,
    inspectRunError,
    inspectingActiveRun,
    pendingBudgetResumeInstruction,
    setPendingBudgetResumeInstruction,
    openInspectRun,
    closeInspectRun,
    retryInspectRun,
    handleStopRun,
    handlePauseRun,
    handleResumeRun,
    handleSteerRun,

    inspectRoutineId,
    inspectRoutineDetail,
    inspectRoutineOpen,
    inspectRoutineLoading,
    inspectRoutineError,
    openInspectRoutine,
    closeInspectRoutine,
    retryInspectRoutine,
    handleToggleRoutineEnabled,
    handleChangeRoutinePermission,
    handleChangeRoutineExecutionBackend,
    handleTriggerRoutineNow,
    handleDeleteRoutine,

    inspectRequestId,
    inspectRequestDetail,
    inspectRequestOpen,
    inspectRequestLoading,
    openInspectRequest,
    closeInspectRequest,
    handleDecideProposalInDialog,
    handleDecidePluginCardInDialog,
    handleDecideApprovalInDialog,
    refreshOpenDetailSurfaces,
    switchOpenRequestIfMatching,
    getActiveRequestId,

    inspectBrowserSession,
    openInspectBrowserSession,
    closeInspectBrowserSession,

    closeAllInspectDialogs,
  };
}
