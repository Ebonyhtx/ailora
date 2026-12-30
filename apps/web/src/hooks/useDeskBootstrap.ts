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
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ProgressState, RunLiveActivity } from '@ailora/protocol';
import type { ThemePreference } from '@ailora/design-tokens';
import { ailoraApi, ApiRequestError, type DeskBootstrapPayload } from '../lib/api.js';
import { reminderIdentityMatches } from '../lib/attention-reminders.js';
import { formatLocalizedError } from '../lib/errors.js';
import { getCopy, type CopyBundle } from '../lib/i18n.js';
import { runCalmViewTransition } from '../lib/motion.js';
import { inferLocaleFromBrowser } from '../lib/pending-sends.js';
import { THEME_PREF_STORAGE_KEY } from '../lib/theme.js';
import type {
  ActiveStreamSnapshot,
  ApiProtocol,
  AttentionCapsulePayload,
  AutonomyGrantView,
  BoardRecord,
  BrowserBridgeStatusPayload,
  BrowserSessionRecord,
  BrowserSiteStateRecord,
  CapsuleItemRecord,
  CharacterAvatarConfig,
  DeviceRecord,
  EmailAccountPayload,
  GoalRecord,
  IdentityDocRecord,
  LibraryItemRecord,
  LocalHostRunnerStatusRecord,
  LocaleCode,
  MailboxPayload,
  McpServerRecord,
  MessageRecord,
  ModelConfigState,
  PluginRecord,
  PresetAvatarId,
  ProviderKind,
  RequestEntry,
  RoutineRecord,
  RunDetailPayload,
  RunRecord,
  RunnerDeviceRecord,
  RunnerDevicesPayload,
  RunnerProfileCardRecord,
  ThreadRecord,
  TrashListPayload,
  UiPrefs,
  UserStateRecord,
} from '../lib/types.js';
import type { AiloraWsMultiplexer } from '../lib/ws-multiplexer.js';
import {
  attentionCapsuleQueryOptions,
  authorizationsQueryOptions,
  boardsListQueryOptions,
  browserBridgeStatusQueryOptions,
  browserSessionsQueryOptions,
  browserSiteStatesQueryOptions,
  devicesListQueryOptions,
  emailAccountsQueryOptions,
  goalsListQueryOptions,
  identityDocsQueryOptions,
  libraryListQueryOptions,
  libraryTrashQueryOptions,
  mailboxQueryOptions,
  mcpServersListQueryOptions,
  pluginsListQueryOptions,
  queryKeys,
  requestsListQueryOptions,
  routinesListQueryOptions,
  runnerDevicesQueryOptions,
  runsListQueryOptions,
  threadsListQueryOptions,
  type CoalescedInvalidator,
} from '../queries/index.js';
import { useStreamStore } from '../stores/stream-store.js';

export type AuthStatus = 'checking' | 'unpaired' | 'onboarding_model' | 'paired';

export type SecondaryDeskSlice =
  'routines' | 'goals' | 'library' | 'libraryTrash' | 'identityDocs' | 'devices' | 'runnerDevices';

interface SecondarySlicesState {
  readonly routines: boolean;
  readonly goals: boolean;
  readonly library: boolean;
  readonly libraryTrash: boolean;
  readonly identityDocs: boolean;
  readonly devices: boolean;
  readonly runnerDevices: boolean;
}

const INITIAL_SECONDARY_SLICES: SecondarySlicesState = {
  routines: false,
  goals: false,
  library: false,
  libraryTrash: false,
  identityDocs: false,
  devices: false,
  runnerDevices: false,
};

const ALL_SECONDARY_SLICES: SecondarySlicesState = {
  routines: true,
  goals: true,
  library: true,
  libraryTrash: true,
  identityDocs: true,
  devices: true,
  runnerDevices: true,
};

const ALL_SECONDARY_SLICE_KEYS: readonly SecondaryDeskSlice[] = [
  'routines',
  'goals',
  'library',
  'libraryTrash',
  'identityDocs',
  'devices',
  'runnerDevices',
];

const WAVE2_FALLBACK_DELAY_MS = 350;
const WAVE2_IDLE_TIMEOUT_MS = 1500;

const EMPTY_THREADS: ThreadRecord[] = [];
const EMPTY_RUNS: RunRecord[] = [];
const EMPTY_ROUTINES: RoutineRecord[] = [];
const EMPTY_REQUESTS: RequestEntry[] = [];
const EMPTY_CAPSULES: CapsuleItemRecord[] = [];
const EMPTY_GOALS: GoalRecord[] = [];
const EMPTY_BOARDS: BoardRecord[] = [];
const EMPTY_LIBRARY: LibraryItemRecord[] = [];
const EMPTY_DOCS: IdentityDocRecord[] = [];
const EMPTY_BROWSER_SESSIONS: BrowserSessionRecord[] = [];
const EMPTY_BROWSER_SITES: BrowserSiteStateRecord[] = [];
const EMPTY_DEVICES: DeviceRecord[] = [];
const EMPTY_RUNNER_DEVICES: RunnerDeviceRecord[] = [];
const EMPTY_EXTERNAL_PROFILES: RunnerProfileCardRecord[] = [];
const EMPTY_PLUGINS: PluginRecord[] = [];
const EMPTY_MCP_SERVERS: McpServerRecord[] = [];
const EMPTY_AUTHORIZATIONS: AutonomyGrantView[] = [];

export interface UseDeskBootstrapOptions {
  readonly activeThreadIdRef: MutableRefObject<string>;
  readonly setActiveThreadId: Dispatch<SetStateAction<string>>;
  readonly sinceSeqRef: MutableRefObject<number>;
  readonly wsMuxRef: MutableRefObject<AiloraWsMultiplexer | null>;
  readonly invalidator: CoalescedInvalidator;
  readonly onResetSessionMessages: () => void;
  readonly setThemePref: Dispatch<SetStateAction<ThemePreference>>;
  readonly setUiPrefs: Dispatch<SetStateAction<UiPrefs>>;
  readonly showTransientNote: (text: string) => void;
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
}

export interface UseDeskBootstrapResult {
  readonly authStatus: AuthStatus;
  readonly setAuthStatus: Dispatch<SetStateAction<AuthStatus>>;
  readonly canBootstrap: boolean;
  readonly setCanBootstrap: Dispatch<SetStateAction<boolean>>;
  readonly currentDeviceId: string | null;
  readonly authError: string | null;
  readonly pairPrefill: { readonly inviteId: string; readonly secret: string };
  readonly deskHydrated: boolean;
  readonly setDeskHydrated: Dispatch<SetStateAction<boolean>>;

  readonly userState: UserStateRecord;
  readonly setUserState: Dispatch<SetStateAction<UserStateRecord>>;
  readonly locale: LocaleCode;
  readonly copy: CopyBundle;
  readonly displayName: string;
  readonly setDisplayName: Dispatch<SetStateAction<string>>;
  readonly presetId: PresetAvatarId;
  readonly setPresetId: Dispatch<SetStateAction<PresetAvatarId>>;
  readonly avatarConfig: CharacterAvatarConfig | undefined;
  readonly setAvatarConfig: Dispatch<SetStateAction<CharacterAvatarConfig | undefined>>;
  readonly liveVideoEnabled: boolean;
  readonly setLiveVideoEnabled: Dispatch<SetStateAction<boolean>>;
  readonly progress: ProgressState;
  readonly setProgress: Dispatch<SetStateAction<ProgressState>>;
  readonly modelConfig: ModelConfigState | null;
  readonly setModelConfig: Dispatch<SetStateAction<ModelConfigState | null>>;
  readonly modelConfigError: string | null;
  readonly setModelConfigError: Dispatch<SetStateAction<string | null>>;
  readonly liveActivityByRunId: Readonly<Record<string, RunLiveActivity>>;
  readonly setLiveActivityByRunId: Dispatch<SetStateAction<Record<string, RunLiveActivity>>>;

  // TanStack Query backed server collections
  readonly threads: ThreadRecord[];
  readonly runs: RunRecord[];
  readonly routines: RoutineRecord[];
  readonly requests: RequestEntry[];
  readonly capsuleItems: CapsuleItemRecord[];
  readonly digestItems: CapsuleItemRecord[];
  readonly goals: GoalRecord[];
  readonly boards: BoardRecord[];
  readonly libraryItems: LibraryItemRecord[];
  readonly libraryTrash: TrashListPayload | null;
  readonly identityDocs: IdentityDocRecord[];
  readonly browserSessions: BrowserSessionRecord[];
  readonly browserSiteStates: BrowserSiteStateRecord[];
  readonly browserBridgeStatus: BrowserBridgeStatusPayload | null;
  readonly mailboxData: MailboxPayload | null;
  readonly mailboxLoading: boolean;
  readonly mailboxError: boolean;
  readonly emailAccounts: EmailAccountPayload | null;
  readonly devices: DeviceRecord[];
  readonly runnerEnabled: boolean;
  readonly runnerDevices: RunnerDeviceRecord[];
  readonly runnerPublicOrigin: string | null;
  readonly runnerAllowInsecureLoopback: boolean;
  readonly localHostRunner: LocalHostRunnerStatusRecord | null;
  readonly externalProfiles: RunnerProfileCardRecord[];
  readonly plugins: PluginRecord[];
  readonly mcpServers: McpServerRecord[];
  readonly authorizations: AutonomyGrantView[];

  readonly hydrateDeskData: (explicitThreadId?: string) => Promise<void>;
  readonly ensureSecondarySlices: (slices: readonly SecondaryDeskSlice[]) => Promise<void>;
  readonly refreshMailbox: () => Promise<void>;
  readonly applyRunnerDevicesPayload: (payload: RunnerDevicesPayload) => void;
  readonly setLocalHostRunnerStatus: (status: LocalHostRunnerStatusRecord | null) => void;
  readonly handleAuthRevoked: (nextCanBootstrap: boolean) => void;
  readonly resetBootstrapOnDay0: () => void;
  readonly reconcileRunDetailActivity: (detail: RunDetailPayload | null) => void;

  // Onboarding
  readonly handleBootstrapComplete: (input: {
    companionName: string;
    deviceName: string;
  }) => Promise<boolean>;
  readonly handleRedeemInvite: (
    inviteId: string,
    secret: string,
    deviceName: string,
  ) => Promise<boolean>;
  readonly handleQuickModelSetup: (input: {
    provider: ProviderKind;
    api_protocol?: ApiProtocol | undefined;
    api_key?: string | undefined;
    model_id: string;
    base_url?: string | undefined;
    allow_private_host?: boolean | undefined;
  }) => Promise<void>;
  readonly handleTestOnboardingModel: (input: {
    provider: ProviderKind;
    api_protocol?: ApiProtocol | undefined;
    api_key?: string | undefined;
    model_id: string;
    base_url?: string | undefined;
    allow_private_host?: boolean | undefined;
  }) => Promise<{
    ok: boolean;
    model?: string | undefined;
    provider?: string | undefined;
    latency_ms?: number | undefined;
    message?: string | undefined;
  }>;
  readonly handleEnterDeskAfterModel: () => void;

  // Attention & Reminders
  readonly handleDismissAttention: () => Promise<void>;
  readonly handleDismissReminder: (item: CapsuleItemRecord) => Promise<void>;
  readonly handleDismissAllReminders: () => Promise<void>;
}

function isValidDeskBootstrap(value: unknown): value is DeskBootstrapPayload {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  if (typeof obj['paired'] !== 'boolean') return false;
  if (obj['paired'] === false) return typeof obj['can_bootstrap'] === 'boolean';
  return typeof obj['active_thread_id'] === 'string' && typeof obj['sync_next_seq'] === 'number';
}

export function useDeskBootstrap({
  activeThreadIdRef,
  setActiveThreadId,
  sinceSeqRef,
  wsMuxRef,
  invalidator,
  onResetSessionMessages,
  setThemePref,
  setUiPrefs,
  showTransientNote,
  loadMessagesForThread,
}: UseDeskBootstrapOptions): UseDeskBootstrapResult {
  const queryClient = useQueryClient();

  const [authStatus, setAuthStatus] = useState<AuthStatus>('checking');
  const [canBootstrap, setCanBootstrap] = useState(true);
  const [currentDeviceId, setCurrentDeviceId] = useState<string | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [pairPrefill, setPairPrefill] = useState<{ inviteId: string; secret: string }>({
    inviteId: '',
    secret: '',
  });
  const [deskHydrated, setDeskHydrated] = useState(false);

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

  const [displayName, setDisplayName] = useState('Ailora');
  const [presetId, setPresetId] = useState<PresetAvatarId>('companion');
  const [avatarConfig, setAvatarConfig] = useState<CharacterAvatarConfig | undefined>(undefined);
  const [liveVideoEnabled, setLiveVideoEnabled] = useState(true);
  const [progress, setProgress] = useState<ProgressState>('idle');

  const [modelConfig, setModelConfig] = useState<ModelConfigState | null>(null);
  const [modelConfigError, setModelConfigError] = useState<string | null>(null);
  const [liveActivityByRunId, setLiveActivityByRunId] = useState<Record<string, RunLiveActivity>>(
    {},
  );
  const [mailboxLoading, setMailboxLoading] = useState(false);
  const [mailboxError, setMailboxError] = useState(false);
  const mailboxReqSeqRef = useRef(0);
  const hasMailboxDataRef = useRef(false);
  const [secondarySlicesEnabled, setSecondarySlicesEnabled] =
    useState<SecondarySlicesState>(INITIAL_SECONDARY_SLICES);
  const secondaryWaveGenRef = useRef(0);
  const cancelWave2ScheduleRef = useRef<(() => void) | null>(null);
  const fetchedWave2SlicesRef = useRef<Set<SecondaryDeskSlice>>(new Set());
  const wave2ForceRef = useRef(false);
  const hadSecondaryHydrationRef = useRef(false);
  const authStatusRef = useRef<AuthStatus>(authStatus);
  authStatusRef.current = authStatus;

  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      secondaryWaveGenRef.current += 1;
      cancelWave2ScheduleRef.current?.();
      cancelWave2ScheduleRef.current = null;
      fetchedWave2SlicesRef.current.clear();
    };
  }, []);

  const cancelPendingSecondaryWave = useCallback((resetSlices = false) => {
    secondaryWaveGenRef.current += 1;
    cancelWave2ScheduleRef.current?.();
    cancelWave2ScheduleRef.current = null;
    fetchedWave2SlicesRef.current.clear();
    wave2ForceRef.current = false;
    if (resetSlices) {
      setSecondarySlicesEnabled(INITIAL_SECONDARY_SLICES);
    }
  }, []);

  const fetchSecondarySlice = useCallback(
    (slice: SecondaryDeskSlice, force: boolean): Promise<unknown> => {
      switch (slice) {
        case 'routines':
          return queryClient.fetchQuery(
            force ? { ...routinesListQueryOptions(), staleTime: 0 } : routinesListQueryOptions(),
          );
        case 'goals':
          return queryClient.fetchQuery(
            force ? { ...goalsListQueryOptions(), staleTime: 0 } : goalsListQueryOptions(),
          );
        case 'library':
          return queryClient.fetchQuery(
            force ? { ...libraryListQueryOptions(), staleTime: 0 } : libraryListQueryOptions(),
          );
        case 'libraryTrash':
          return queryClient.fetchQuery(
            force ? { ...libraryTrashQueryOptions(), staleTime: 0 } : libraryTrashQueryOptions(),
          );
        case 'identityDocs':
          return queryClient.fetchQuery(
            force ? { ...identityDocsQueryOptions(), staleTime: 0 } : identityDocsQueryOptions(),
          );
        case 'devices':
          return queryClient.fetchQuery(
            force ? { ...devicesListQueryOptions(), staleTime: 0 } : devicesListQueryOptions(),
          );
        case 'runnerDevices':
          return queryClient.fetchQuery(
            force ? { ...runnerDevicesQueryOptions(), staleTime: 0 } : runnerDevicesQueryOptions(),
          );
      }
    },
    [queryClient],
  );

  const ensureSecondarySlices = useCallback(
    async (slices: readonly SecondaryDeskSlice[]) => {
      if (!isMountedRef.current || slices.length === 0) return;
      if (authStatusRef.current === 'unpaired' || authStatusRef.current === 'checking') return;
      const waveGen = secondaryWaveGenRef.current;
      const toFetch: SecondaryDeskSlice[] = [];

      for (const slice of slices) {
        if (!fetchedWave2SlicesRef.current.has(slice)) {
          fetchedWave2SlicesRef.current.add(slice);
          toFetch.push(slice);
        }
      }

      setSecondarySlicesEnabled((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const slice of slices) {
          if (!next[slice]) {
            next[slice] = true;
            changed = true;
          }
        }
        return changed ? next : prev;
      });

      if (toFetch.length === 0) return;

      const shouldForce = wave2ForceRef.current;
      await Promise.allSettled(
        toFetch.map((slice) => {
          if (!isMountedRef.current || waveGen !== secondaryWaveGenRef.current) {
            return Promise.resolve();
          }
          return fetchSecondarySlice(slice, shouldForce);
        }),
      );
    },
    [fetchSecondarySlice],
  );

  const isActivePaired =
    (authStatus === 'paired' || authStatus === 'onboarding_model') && deskHydrated;

  // Core desk collections unified in TanStack Query cache (ADR-0118).
  // Wave-2 background slices stay inactive until their deferred idle wave fires or the user opens
  // the corresponding tab/panel on demand.
  const threadsQuery = useQuery({
    ...threadsListQueryOptions(true),
    enabled: isActivePaired,
  });
  const runsQuery = useQuery({
    ...runsListQueryOptions(),
    enabled: isActivePaired,
  });
  const routinesQuery = useQuery({
    ...routinesListQueryOptions(),
    enabled: isActivePaired && secondarySlicesEnabled.routines,
  });
  const requestsQuery = useQuery({
    ...requestsListQueryOptions(),
    enabled: isActivePaired,
  });
  const attentionCapsuleQuery = useQuery({
    ...attentionCapsuleQueryOptions(),
    enabled: isActivePaired,
  });
  const goalsQuery = useQuery({
    ...goalsListQueryOptions(),
    enabled: isActivePaired && secondarySlicesEnabled.goals,
  });
  const boardsQuery = useQuery({
    ...boardsListQueryOptions(),
    enabled: isActivePaired,
  });
  const libraryQuery = useQuery({
    ...libraryListQueryOptions(),
    enabled: isActivePaired && secondarySlicesEnabled.library,
  });
  const libraryTrashQuery = useQuery({
    ...libraryTrashQueryOptions(),
    enabled: isActivePaired && secondarySlicesEnabled.libraryTrash,
  });
  const identityDocsQuery = useQuery({
    ...identityDocsQueryOptions(),
    enabled: isActivePaired && secondarySlicesEnabled.identityDocs,
  });
  const browserSessionsQuery = useQuery({
    ...browserSessionsQueryOptions(),
    enabled: isActivePaired,
  });
  const devicesQuery = useQuery({
    ...devicesListQueryOptions(),
    enabled: isActivePaired && secondarySlicesEnabled.devices,
  });
  const runnerDevicesQuery = useQuery({
    ...runnerDevicesQueryOptions(),
    enabled: isActivePaired && secondarySlicesEnabled.runnerDevices,
  });

  // On-demand desk slices populated via explicit `fetchQuery` / `setQueryData` when their workspace/tab opens.
  const browserSiteStatesQuery = useQuery({
    ...browserSiteStatesQueryOptions(),
    enabled: false,
  });
  const browserBridgeStatusQuery = useQuery({
    ...browserBridgeStatusQueryOptions(),
    enabled: false,
  });
  const mailboxQuery = useQuery({
    ...mailboxQueryOptions(40),
    enabled: false,
  });
  const emailAccountsQuery = useQuery({
    ...emailAccountsQueryOptions(),
    enabled: false,
  });
  const pluginsQuery = useQuery({
    ...pluginsListQueryOptions(),
    enabled: false,
  });
  const mcpServersQuery = useQuery({
    ...mcpServersListQueryOptions(),
    enabled: false,
  });
  const authorizationsQuery = useQuery({
    ...authorizationsQueryOptions(),
    enabled: false,
  });

  const threads = threadsQuery.data?.items ?? EMPTY_THREADS;
  const runs = runsQuery.data?.items ?? EMPTY_RUNS;
  const routines = routinesQuery.data?.routines ?? EMPTY_ROUTINES;
  const requests = requestsQuery.data?.items ?? EMPTY_REQUESTS;
  const capsuleItems = useMemo(
    () =>
      Array.isArray(attentionCapsuleQuery.data?.capsule_items)
        ? attentionCapsuleQuery.data.capsule_items
        : EMPTY_CAPSULES,
    [attentionCapsuleQuery.data],
  );
  const digestItems = useMemo(
    () =>
      Array.isArray(attentionCapsuleQuery.data?.digest_items)
        ? attentionCapsuleQuery.data.digest_items
        : EMPTY_CAPSULES,
    [attentionCapsuleQuery.data],
  );
  const goals = goalsQuery.data?.items ?? EMPTY_GOALS;
  const boards = boardsQuery.data?.items ?? EMPTY_BOARDS;
  const libraryItems = libraryQuery.data?.items ?? EMPTY_LIBRARY;
  const libraryTrash = libraryTrashQuery.data ?? null;
  const identityDocs = identityDocsQuery.data?.items ?? EMPTY_DOCS;
  const browserSessions = browserSessionsQuery.data?.items ?? EMPTY_BROWSER_SESSIONS;
  const browserSiteStates = browserSiteStatesQuery.data?.items ?? EMPTY_BROWSER_SITES;
  const browserBridgeStatus = browserBridgeStatusQuery.data ?? null;
  const mailboxData = mailboxQuery.data ?? null;
  const emailAccounts = emailAccountsQuery.data ?? null;
  const devices = devicesQuery.data?.items ?? EMPTY_DEVICES;
  const runnerPayload = runnerDevicesQuery.data;
  const runnerEnabled = Boolean(runnerPayload?.runner_enabled);
  const runnerDevices = useMemo(
    () => (Array.isArray(runnerPayload?.items) ? [...runnerPayload.items] : EMPTY_RUNNER_DEVICES),
    [runnerPayload],
  );
  const runnerPublicOrigin =
    typeof runnerPayload?.public_origin === 'string' && runnerPayload.public_origin.trim()
      ? runnerPayload.public_origin
      : null;
  const runnerAllowInsecureLoopback = runnerPayload?.allow_insecure_loopback === true;
  const localHostRunner = runnerPayload?.local_host ?? null;
  const externalProfiles = useMemo(
    () =>
      Array.isArray(runnerPayload?.external_profiles)
        ? [...runnerPayload.external_profiles]
        : EMPTY_EXTERNAL_PROFILES,
    [runnerPayload],
  );
  const plugins = pluginsQuery.data?.items ?? EMPTY_PLUGINS;
  const mcpServers = mcpServersQuery.data?.items ?? EMPTY_MCP_SERVERS;
  const authorizations = authorizationsQuery.data?.items ?? EMPTY_AUTHORIZATIONS;

  const applyRunnerDevicesPayload = useCallback(
    (payload: RunnerDevicesPayload) => {
      queryClient.setQueryData(queryKeys.devices.runners(), payload);
    },
    [queryClient],
  );

  const setLocalHostRunnerStatus = useCallback(
    (status: LocalHostRunnerStatusRecord | null) => {
      queryClient.setQueryData<RunnerDevicesPayload>(queryKeys.devices.runners(), (prev) =>
        prev
          ? { ...prev, local_host: status }
          : {
              runner_enabled: false,
              protocol_version: '1',
              items: [],
              local_host: status,
            },
      );
    },
    [queryClient],
  );

  const applyMailboxPayload = useCallback(
    (payload: MailboxPayload) => {
      hasMailboxDataRef.current = true;
      queryClient.setQueryData(queryKeys.mailbox.summary(40), payload);
      queryClient.setQueryData<EmailAccountPayload>(queryKeys.security.emailAccounts(), {
        vault_unlocked: payload.vault_unlocked,
        ...(payload.public_origin ? { public_origin: payload.public_origin } : {}),
        items: payload.accounts,
      });
    },
    [queryClient],
  );

  const refreshMailbox = useCallback(async () => {
    const seq = ++mailboxReqSeqRef.current;
    if (isMountedRef.current) {
      setMailboxLoading(true);
      setMailboxError(false);
    }
    try {
      const payload = await queryClient.fetchQuery({
        ...mailboxQueryOptions(40),
        staleTime: 0,
      });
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
  }, [applyMailboxPayload, queryClient]);

  // Clear transient hot streams whenever auth leaves paired state.
  useEffect(() => {
    if (authStatus !== 'paired') {
      useStreamStore.getState().resetAllStreams();
    }
  }, [authStatus]);

  // Reconcile transient live activity against authoritative runs cache.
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

  const reconcileRunDetailActivity = useCallback((detail: RunDetailPayload | null) => {
    if (!detail) return;
    const run = detail.run;
    const incoming = detail.live_activity ?? null;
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
  }, []);

  // Attention & reminder dismissals synced with TanStack Query attention capsule cache.
  const capsuleItemsRef = useRef(capsuleItems);
  capsuleItemsRef.current = capsuleItems;
  const digestItemsRef = useRef(digestItems);
  digestItemsRef.current = digestItems;
  const inFlightDismissCountRef = useRef<Map<string, number>>(new Map());
  const confirmedDismissedIdsRef = useRef<Set<string>>(new Set());

  const updateCapsuleCache = useCallback(
    (
      updater: (prev: {
        readonly capsule: CapsuleItemRecord[];
        readonly digest: CapsuleItemRecord[];
      }) => {
        readonly capsule: CapsuleItemRecord[];
        readonly digest: CapsuleItemRecord[];
      },
    ) => {
      queryClient.setQueryData<AttentionCapsulePayload>(queryKeys.attention.capsule(), (prev) => {
        const curCapsule = Array.isArray(prev?.capsule_items) ? prev.capsule_items : [];
        const curDigest = Array.isArray(prev?.digest_items) ? prev.digest_items : [];
        const next = updater({ capsule: curCapsule, digest: curDigest });
        return {
          user_state: prev?.user_state ?? userState,
          pending_approvals: prev?.pending_approvals ?? [],
          capsule_items: next.capsule,
          digest_items: next.digest,
        };
      });
    },
    [queryClient, userState],
  );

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

  const handleDismissReminder = useCallback(
    async (item: CapsuleItemRecord) => {
      const matches = (candidate: CapsuleItemRecord) => reminderIdentityMatches(candidate, item);
      const removedCapsule = capsuleItemsRef.current.filter(matches);
      const removedDigest = digestItemsRef.current.filter(matches);
      const trackedIds = [
        ...new Set([...removedCapsule, ...removedDigest].map((entry) => entry.id)),
      ];
      retainInFlightDismiss(trackedIds);
      updateCapsuleCache(({ capsule, digest }) => ({
        capsule: capsule.filter((candidate) => !matches(candidate)),
        digest: digest.filter((candidate) => !matches(candidate)),
      }));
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
        updateCapsuleCache(({ capsule, digest }) => ({
          capsule: restoreRemovedReminders(
            capsule.filter((candidate) => !confirmedIds.has(candidate.id)),
            unconfirmedCapsule,
          ),
          digest: restoreRemovedReminders(
            digest.filter((candidate) => !confirmedIds.has(candidate.id)),
            unconfirmedDigest,
          ),
        }));
        if (activeIds.size === 0) {
          confirmedDismissedIdsRef.current.clear();
        }
      } catch (err) {
        releaseInFlightDismiss(trackedIds);
        const confirmedIds = new Set(confirmedDismissedIdsRef.current);
        const activeIds = inFlightDismissCountRef.current;
        updateCapsuleCache(({ capsule, digest }) => ({
          capsule: restoreRemovedReminders(
            capsule.filter((candidate) => !confirmedIds.has(candidate.id)),
            removedCapsule.filter(
              (entry) => !confirmedIds.has(entry.id) && !activeIds.has(entry.id),
            ),
          ),
          digest: restoreRemovedReminders(
            digest.filter((candidate) => !confirmedIds.has(candidate.id)),
            removedDigest.filter(
              (entry) => !confirmedIds.has(entry.id) && !activeIds.has(entry.id),
            ),
          ),
        }));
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
      updateCapsuleCache,
    ],
  );

  const handleDismissAllReminders = useCallback(async () => {
    const removedCapsule = capsuleItemsRef.current;
    const removedDigest = digestItemsRef.current;
    const trackedIds = [...new Set([...removedCapsule, ...removedDigest].map((entry) => entry.id))];
    retainInFlightDismiss(trackedIds);
    updateCapsuleCache(() => ({ capsule: [], digest: [] }));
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
      updateCapsuleCache(({ capsule, digest }) => ({
        capsule: restoreRemovedReminders(
          capsule.filter((candidate) => !confirmedIds.has(candidate.id)),
          unconfirmedCapsule,
        ),
        digest: restoreRemovedReminders(
          digest.filter((candidate) => !confirmedIds.has(candidate.id)),
          unconfirmedDigest,
        ),
      }));
      if (activeIds.size === 0) {
        confirmedDismissedIdsRef.current.clear();
      }
    } catch (err) {
      releaseInFlightDismiss(trackedIds);
      const confirmedIds = new Set(confirmedDismissedIdsRef.current);
      const activeIds = inFlightDismissCountRef.current;
      updateCapsuleCache(({ capsule, digest }) => ({
        capsule: restoreRemovedReminders(
          capsule.filter((candidate) => !confirmedIds.has(candidate.id)),
          removedCapsule.filter((entry) => !confirmedIds.has(entry.id) && !activeIds.has(entry.id)),
        ),
        digest: restoreRemovedReminders(
          digest.filter((candidate) => !confirmedIds.has(candidate.id)),
          removedDigest.filter((entry) => !confirmedIds.has(entry.id) && !activeIds.has(entry.id)),
        ),
      }));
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
    updateCapsuleCache,
  ]);

  const hydrateSecondaryDeskData = useCallback(
    async (options?: { readonly force?: boolean | undefined }) => {
      const force = options?.force ?? false;
      cancelPendingSecondaryWave(false);
      const waveGen = secondaryWaveGenRef.current;
      wave2ForceRef.current = force;
      hadSecondaryHydrationRef.current = true;

      // Wave 1 (first-screen critical): fetch boards & mailbox immediately so pinned ribbon apps,
      // BoardPreviewCard, and the unread mailbox badge hydrate without waiting.
      const mailboxSeq = ++mailboxReqSeqRef.current;
      const boardsPromise = queryClient.fetchQuery(
        force ? { ...boardsListQueryOptions(), staleTime: 0 } : boardsListQueryOptions(),
      );
      const mailboxPromise = queryClient.fetchQuery({
        ...mailboxQueryOptions(40),
        staleTime: 0,
      });

      // Wave 2 (non-first-screen background data): defer after first-screen render via
      // requestIdleCallback, falling back to setTimeout(..., 350) where unavailable.
      const runWave2 = () => {
        cancelWave2ScheduleRef.current = null;
        if (!isMountedRef.current || waveGen !== secondaryWaveGenRef.current) return;

        const pendingSlices = ALL_SECONDARY_SLICE_KEYS.filter(
          (slice) => !fetchedWave2SlicesRef.current.has(slice),
        );
        for (const slice of pendingSlices) {
          fetchedWave2SlicesRef.current.add(slice);
        }
        const shouldForce = wave2ForceRef.current;
        wave2ForceRef.current = false;

        setSecondarySlicesEnabled(ALL_SECONDARY_SLICES);
        if (pendingSlices.length > 0) {
          void Promise.allSettled(
            pendingSlices.map((slice) => fetchSecondarySlice(slice, shouldForce)),
          );
        }
      };

      if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
        const idleHandle = window.requestIdleCallback(() => runWave2(), {
          timeout: WAVE2_IDLE_TIMEOUT_MS,
        });
        cancelWave2ScheduleRef.current = () => {
          if (typeof window.cancelIdleCallback === 'function') {
            window.cancelIdleCallback(idleHandle);
          }
        };
      } else {
        const timerId = window.setTimeout(runWave2, WAVE2_FALLBACK_DELAY_MS);
        cancelWave2ScheduleRef.current = () => {
          window.clearTimeout(timerId);
        };
      }

      try {
        const [, mailboxRes] = await Promise.allSettled([boardsPromise, mailboxPromise]);
        if (!isMountedRef.current || waveGen !== secondaryWaveGenRef.current) return;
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
        if (
          isMountedRef.current &&
          waveGen === secondaryWaveGenRef.current &&
          mailboxSeq === mailboxReqSeqRef.current
        ) {
          if (!hasMailboxDataRef.current) {
            setMailboxError(true);
          }
          setMailboxLoading(false);
        }
      }
    },
    [applyMailboxPayload, cancelPendingSecondaryWave, fetchSecondarySlice, queryClient],
  );

  const applyCriticalDeskSnapshot = useCallback(
    async (
      snapshot: Extract<DeskBootstrapPayload, { paired: true }>,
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
      queryClient.setQueryData(queryKeys.threads.list(true), { items: list });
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

      queryClient.setQueryData(queryKeys.runs.list(), { items: snapshot.runs?.items ?? [] });
      queryClient.setQueryData(queryKeys.requests.list(), {
        items: snapshot.requests?.items ?? [],
      });
      if (snapshot.attention_capsule) {
        queryClient.setQueryData(queryKeys.attention.capsule(), snapshot.attention_capsule);
        if (!snapshot.settings?.user_state && snapshot.attention_capsule.user_state) {
          setUserState(snapshot.attention_capsule.user_state);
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
      queryClient.setQueryData(queryKeys.browser.sessions(), {
        items: snapshot.browser_sessions?.items ?? [],
      });

      if (snapshot.active_thread_id === resolvedThreadId && snapshot.messages) {
        await loadMessagesForThread(resolvedThreadId, { prefetched: snapshot.messages });
      } else {
        await loadMessagesForThread(resolvedThreadId);
      }
    },
    [
      activeThreadIdRef,
      loadMessagesForThread,
      queryClient,
      setActiveThreadId,
      setThemePref,
      setUiPrefs,
      sinceSeqRef,
      wsMuxRef,
    ],
  );

  const hydrateDeskDataLegacy = useCallback(
    async (explicitThreadId?: string) => {
      try {
        const initialThreadId = explicitThreadId ?? activeThreadIdRef.current;
        const [
          settingsRes,
          charRes,
          threadsRes,
          ,
          ,
          attentionRes,
          ,
          ,
          ,
          ,
          ,
          ,
          ,
          ,
          modelRes,
          eventsRes,
          ,
          initialMessagesRes,
        ] = await Promise.allSettled([
          ailoraApi.getSettings(),
          ailoraApi.getCharacter(),
          queryClient.fetchQuery({ ...threadsListQueryOptions(true), staleTime: 0 }),
          queryClient.fetchQuery({ ...runsListQueryOptions(), staleTime: 0 }),
          queryClient.fetchQuery({ ...requestsListQueryOptions(), staleTime: 0 }),
          queryClient.fetchQuery({ ...attentionCapsuleQueryOptions(), staleTime: 0 }),
          queryClient.fetchQuery({ ...routinesListQueryOptions(), staleTime: 0 }),
          queryClient.fetchQuery({ ...goalsListQueryOptions(), staleTime: 0 }),
          queryClient.fetchQuery({ ...boardsListQueryOptions(), staleTime: 0 }),
          queryClient.fetchQuery({ ...libraryListQueryOptions(), staleTime: 0 }),
          queryClient.fetchQuery({ ...libraryTrashQueryOptions(), staleTime: 0 }),
          queryClient.fetchQuery({ ...identityDocsQueryOptions(), staleTime: 0 }),
          queryClient.fetchQuery({ ...devicesListQueryOptions(), staleTime: 0 }),
          queryClient.fetchQuery({ ...runnerDevicesQueryOptions(), staleTime: 0 }),
          ailoraApi.getModelConfig(),
          ailoraApi.getSyncEvents(0),
          queryClient.fetchQuery({ ...browserSessionsQueryOptions(), staleTime: 0 }),
          ailoraApi.listMessages(initialThreadId),
        ]);

        if (!isMountedRef.current) return;
        const hasSettingsUserState =
          settingsRes.status === 'fulfilled' && Boolean(settingsRes.value.user_state);
        if (settingsRes.status === 'fulfilled' && settingsRes.value.user_state) {
          let nextUserState = settingsRes.value.user_state;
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
          const exists = list.some((t) => t.id === resolvedThreadId);
          if (!exists) {
            resolvedThreadId =
              list.find((t) => t.kind === 'main')?.id ?? list[0]?.id ?? 'thread_main';
            activeThreadIdRef.current = resolvedThreadId;
            setActiveThreadId(resolvedThreadId);
          }
        }

        if (attentionRes.status === 'fulfilled' && attentionRes.value) {
          if (!hasSettingsUserState && attentionRes.value.user_state) {
            setUserState(attentionRes.value.user_state);
          }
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

        if (resolvedThreadId === initialThreadId && initialMessagesRes.status === 'fulfilled') {
          await loadMessagesForThread(resolvedThreadId, { prefetched: initialMessagesRes.value });
        } else {
          await loadMessagesForThread(resolvedThreadId);
        }
      } finally {
        if (isMountedRef.current) {
          for (const slice of ALL_SECONDARY_SLICE_KEYS) {
            fetchedWave2SlicesRef.current.add(slice);
          }
          setSecondarySlicesEnabled(ALL_SECONDARY_SLICES);
          setDeskHydrated(true);
        }
      }
    },
    [
      activeThreadIdRef,
      loadMessagesForThread,
      queryClient,
      setActiveThreadId,
      setThemePref,
      setUiPrefs,
      sinceSeqRef,
      wsMuxRef,
    ],
  );

  const handleAuthRevoked = useCallback(
    (nextCanBootstrap: boolean) => {
      invalidator.cancelAll();
      cancelPendingSecondaryWave(true);
      hadSecondaryHydrationRef.current = false;
      authStatusRef.current = 'unpaired';
      mailboxReqSeqRef.current += 1;
      hasMailboxDataRef.current = false;
      setMailboxError(false);
      setMailboxLoading(false);
      setCurrentDeviceId(null);
      setModelConfig(null);
      setModelConfigError(null);
      setLiveActivityByRunId({});
      onResetSessionMessages();
      setCanBootstrap(nextCanBootstrap);
      setDeskHydrated(false);
      setAuthStatus('unpaired');
      void queryClient.cancelQueries({ queryKey: queryKeys.all });
      queryClient.removeQueries({ queryKey: queryKeys.all });
    },
    [cancelPendingSecondaryWave, invalidator, onResetSessionMessages, queryClient],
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
          handleAuthRevoked(boot.can_bootstrap);
          return;
        }
        await applyCriticalDeskSnapshot(boot, explicitThreadId);
        if (!isMountedRef.current) return;
        void hydrateSecondaryDeskData({ force: hadSecondaryHydrationRef.current });
        setDeskHydrated(true);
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
      activeThreadIdRef,
      applyCriticalDeskSnapshot,
      handleAuthRevoked,
      hydrateDeskDataLegacy,
      hydrateSecondaryDeskData,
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
          const nextAuthStatus: AuthStatus = pendingOnboardingModel ? 'onboarding_model' : 'paired';
          authStatusRef.current = nextAuthStatus;
          setAuthStatus(nextAuthStatus);
          await applyCriticalDeskSnapshot(boot);
          if (!active) return;
          void hydrateSecondaryDeskData({ force: false });
          setDeskHydrated(true);
        } else {
          cancelPendingSecondaryWave(true);
          hadSecondaryHydrationRef.current = false;
          authStatusRef.current = 'unpaired';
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
    cancelPendingSecondaryWave,
    hydrateDeskDataLegacy,
    hydrateSecondaryDeskData,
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
        authStatusRef.current = 'onboarding_model';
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
        authStatusRef.current = 'paired';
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
    }) => ailoraApi.testModelConnection(input),
    [],
  );

  const handleEnterDeskAfterModel = useCallback(() => {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem('ailora_onboarding_model_pending');
    }
    authStatusRef.current = 'paired';
    runCalmViewTransition(() => setAuthStatus('paired'));
  }, []);

  const resetBootstrapOnDay0 = useCallback(() => {
    invalidator.cancelAll();
    cancelPendingSecondaryWave(true);
    hadSecondaryHydrationRef.current = false;
    mailboxReqSeqRef.current += 1;
    hasMailboxDataRef.current = false;
    setMailboxError(false);
    setMailboxLoading(false);
    setLiveActivityByRunId({});
    void queryClient.cancelQueries({ queryKey: queryKeys.all });
    queryClient.removeQueries({ queryKey: queryKeys.all });
  }, [cancelPendingSecondaryWave, invalidator, queryClient]);

  return {
    authStatus,
    setAuthStatus,
    canBootstrap,
    setCanBootstrap,
    currentDeviceId,
    authError,
    pairPrefill,
    deskHydrated,
    setDeskHydrated,

    userState,
    setUserState,
    locale,
    copy,
    displayName,
    setDisplayName,
    presetId,
    setPresetId,
    avatarConfig,
    setAvatarConfig,
    liveVideoEnabled,
    setLiveVideoEnabled,
    progress,
    setProgress,
    modelConfig,
    setModelConfig,
    modelConfigError,
    setModelConfigError,
    liveActivityByRunId,
    setLiveActivityByRunId,

    threads,
    runs,
    routines,
    requests,
    capsuleItems,
    digestItems,
    goals,
    boards,
    libraryItems,
    libraryTrash,
    identityDocs,
    browserSessions,
    browserSiteStates,
    browserBridgeStatus,
    mailboxData,
    mailboxLoading,
    mailboxError,
    emailAccounts,
    devices,
    runnerEnabled,
    runnerDevices,
    runnerPublicOrigin,
    runnerAllowInsecureLoopback,
    localHostRunner,
    externalProfiles,
    plugins,
    mcpServers,
    authorizations,

    hydrateDeskData,
    ensureSecondarySlices,
    refreshMailbox,
    applyRunnerDevicesPayload,
    setLocalHostRunnerStatus,
    handleAuthRevoked,
    resetBootstrapOnDay0,
    reconcileRunDetailActivity,

    handleBootstrapComplete,
    handleRedeemInvite,
    handleQuickModelSetup,
    handleTestOnboardingModel,
    handleEnterDeskAfterModel,

    handleDismissAttention,
    handleDismissReminder,
    handleDismissAllReminders,
  };
}
