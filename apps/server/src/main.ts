import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { SYSTEM_META_KEYS, readSystemMeta, writeSystemMeta } from './config/system-meta.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import {
  AiloraError,
  DEFAULT_VOICE_CONFIG,
  KNOWN_EXTERNAL_AGENT_CLIS,
  VOICE_POST_CORRECTION_TIMEOUT_MS,
  VoiceConfigSchema,
} from '@ailora/protocol';
import { isLoopbackHost, loadServerConfig, type ServerConfig } from './config/env.js';
import { configureOutboundProxy } from './config/network-proxy.js';
import {
  ensureSharedWorkspaceLayout,
  syncAllActiveGoalWorkspaces,
} from './config/shared-workspace.js';
import { prepareSandboxWorkspaceDir, sandboxShellCommand } from './config/workspace-fs.js';
import {
  countPendingByThread,
  flushSearchIndex,
  openAiloraDatabase,
  PluginService,
  PushSubscriptionStore,
  refreshAllGoalWorkspaceReadmes,
  runMigrations,
  withImmediateTx,
} from './db/index.js';
import { SealedVault, SecretRedactor, resolveVaultMasterKey } from './vault/index.js';
import {
  ApprovalGate,
  ConnectorPolicyStore,
  EmailAccountStore,
  PreapprovalStore,
} from './approval/index.js';
import {
  EmailConnector,
  createDurableMcpElicitationDecider,
  fetchPluginArchiveFromUrl,
  fetchRemoteSkillSource,
  GitHubConnector,
  HostHttpConnector,
  LocalAudioTranscriber,
  LocalPlaywrightBrowserDriver,
  LocalWorkspaceExecClient,
  McpRuntimeManager,
  PlaywrightCdpBrowserEngine,
  purgeOrphanedElicitationSecrets,
  SandboxBrokerClient,
  type SandboxClientLike,
  SandboxStatusProbe,
  VoiceService,
  WebPushService,
  createOutboundHttpGuard,
} from './capabilities/index.js';
import { ModelGateway, type TierCatalog } from './llm/index.js';
import {
  BrowserSessionManager,
  HostAgentInstaller,
  HostAgentLoginManager,
  MainAgentLoopFacade,
  RunLiveActivityRegistry,
  RunnerRegistry,
  RunWorker,
  SameHostRunnerManager,
  SubagentRuntime,
  SystemTimerScheduler,
  RoutineInboxEmitter,
  RoutineScheduler,
  RunStore,
  createCachedHostAgentDetector,
  createSqliteFallbackDeskBridge,
  detectHostExternalAgents,
  enforceWatchdogFindings,
  hasAnyHostAgentVaultCredential,
  hostAgentVaultHandle,
  inspectActiveRunsReadOnly,
  redoInterruptedRun,
  type AgentLoopRuntimeDeps,
  type HostAgentVaultCredentialsPort,
  type McpExecutorPort,
  type McpToolDescriptor,
  type QuiesceRunSandboxJobsFn,
  type WorkspaceToolsFactoryPort,
  resumeInterruptedRun,
  resumePausedRun,
  runStartupRecovery,
} from './orchestrator/index.js';
import {
  AttentionGate,
  HandoffStore,
  IdentityAndMarkdownProjector,
  MemorySteward,
  SkillSteward,
  applyCustomAvatarPack,
  loadCharacterState,
  resolveVoiceContextHotwords,
  createTrashExpiryReminders,
  isLocalNightWindow,
  localCalendarDateKey,
  localDreamDateKey,
  pruneStewardJobs,
  restoreDefaultCompanionAvatar,
  runDailyArchivalSalienceDecay,
  runMemoryDreaming,
  type DreamRunResult,
  nextHeartbeatSchedulerDueMs,
  LitestreamStatusProbe,
  requestHeartbeatEvent,
  resolveUserTimeZone,
  runHeartbeatWake,
  runNightlyHousekeeping,
  withStewardJob,
} from './steward/index.js';
import { WatchObserver } from './watch/index.js';
import {
  AuthAndPairingService,
  MainTurnRouter,
  RealtimeWsHub,
  ThreadInboxCoordinator,
  createAiloraLogger,
  createBrowserCardCallbacks,
  createInteractionApp,
  ThreadProgressCoordinator,
  type CapabilityBridge,
} from './interaction/index.js';
import type { RunControlFn } from './interaction/tools.js';
import {
  AcpWorkerBackend,
  A2aWorkerBackend,
  BuiltinGeneralWorkerAdapter,
  BuiltinWorkerBackend,
  WorkerRegistry,
  WorkerRuntimeRegistry,
  cleanupSubagentGitWorktree,
  createBuiltinWorkerTools,
  prepareSubagentGitWorktree,
  type WorkerDeskBridge,
  type WorkerExecutionContext,
  type WorkerTaskSpec,
} from './worker/index.js';

export interface BrainRuntimeHandle {
  readonly port: number;
  readonly host: string;
  /** Resolves once the HTTP server socket binds successfully; rejects on bind failure. */
  readonly ready: Promise<void>;
  stop(): Promise<void>;
}

export interface AttentionMaintenanceResult {
  readonly expiredApprovals: number;
  readonly expiredAttention: number;
}

/**
 * Production maintenance pass for approval expiry and attention expiry. Exported so tests
 * exercise the same wiring the maintenance interval calls.
 */
export function runAttentionMaintenance(input: {
  readonly approvalGate: { expireStaleApprovals(): number };
  readonly attentionGate: AttentionGate;
  readonly nowIso?: string | undefined;
}): AttentionMaintenanceResult {
  const expiredApprovals = input.approvalGate.expireStaleApprovals();
  const expiredAttention = input.attentionGate.expireStale(input.nowIso);
  return { expiredApprovals, expiredAttention };
}

export interface StewardDreamingStageResult {
  readonly stage: 'light' | 'rem';
  readonly result: DreamRunResult | null;
  readonly remMarkerAdvanced: boolean;
}

/**
 * Runs one hourly dreaming stage and records the once-per-night REM marker for both
 * completed and deterministically skipped REM runs. Failed runs leave the marker unset so
 * a later hourly cycle can retry; skipped runs must not repeat every hour all night.
 * Exported so tests exercise the exact scheduler wiring used by `steward.hourly_cycle`.
 */
export async function runStewardDreamingStage(input: {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly gateway?: ModelGateway | undefined;
  readonly nowIso: string;
  readonly userTz: string;
}): Promise<StewardDreamingStageResult> {
  const { db, dataDir, gateway, nowIso, userTz } = input;
  const hourKey = nowIso.slice(0, 13);
  const localDate = localDreamDateKey(nowIso, userTz);
  const lastRemRow = db
    .prepare('SELECT value FROM system_meta WHERE key = ?')
    .get(SYSTEM_META_KEYS.lastRemDreamDate) as { value: string } | undefined;
  const shouldRunRem =
    isLocalNightWindow(nowIso, userTz) && (!lastRemRow || lastRemRow.value !== localDate);
  const stage: 'light' | 'rem' = shouldRunRem ? 'rem' : 'light';
  const dreamJob = await withStewardJob(
    db,
    {
      jobType: 'dreaming',
      idempotencyKey: `dreaming:${stage}:${localDate}:${hourKey}`,
      leaseMs: 15 * 60 * 1000,
      nowMs: Date.parse(nowIso),
    },
    () =>
      runMemoryDreaming({
        db,
        dataDir,
        gateway,
        mode: stage,
        nowIso,
        timeZone: userTz,
      }),
  );
  const result = dreamJob.result ?? null;
  const status = result?.status;
  const remMarkerAdvanced = shouldRunRem && (status === 'completed' || status === 'skipped');
  if (remMarkerAdvanced) {
    withImmediateTx(db, () => {
      db.prepare(
        `INSERT INTO system_meta (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(SYSTEM_META_KEYS.lastRemDreamDate, localDate, new Date().toISOString());
    });
  }
  return { stage, result, remMarkerAdvanced };
}

/**
 * Boots the complete Ailora Single-Brain server (`ailora-core`) binding HTTP + WS + timers.
 */
export function startAiloraServer(
  customConfig?: ServerConfig,
  customCatalog?: TierCatalog,
): BrainRuntimeHandle {
  const config = customConfig ?? loadServerConfig();
  if (config.publicDir && !existsSync(join(config.publicDir, 'index.html'))) {
    throw new AiloraError(
      'ERR_VALIDATION',
      `Configured AILORA_PUBLIC_DIR does not contain index.html: ${config.publicDir}`,
    );
  }
  mkdirSync(config.dataDir, { recursive: true });

  const db = openAiloraDatabase({ dbPath: join(config.dataDir, 'data', 'ailora.db') });
  runMigrations(db);
  const sharedWorkspace = ensureSharedWorkspaceLayout(config.dataDir);
  refreshAllGoalWorkspaceReadmes(db);
  syncAllActiveGoalWorkspaces(db, config.dataDir);
  flushSearchIndex(db, config.dataDir);
  const pluginService = new PluginService(db, config.dataDir);
  pluginService.ensureMigrated();

  const redactor = new SecretRedactor();
  const logger = createAiloraLogger({
    level: config.logLevel,
    logDir: join(config.dataDir, 'logs'),
    redactValue: (val) => redactor.redactValue(val),
  });
  const outboundProxy = configureOutboundProxy(process.env);
  if (outboundProxy.applied) {
    logger.info({ outbound_proxy: true }, 'network.outbound_proxy_enabled');
  } else if (outboundProxy.error) {
    logger.warn({ err: outboundProxy.error }, 'network.outbound_proxy_invalid');
  }

  // ADR-0041 / Phase 5: immediately account for unfinished work before any request or
  // background worker starts. Never auto-resumes or calls a model.
  const startupRecovery = runStartupRecovery({ db });
  logger.info(
    {
      interrupted_runs: startupRecovery.interruptedRuns,
      legacy_runs: startupRecovery.legacyRuns,
      interrupted_steps: startupRecovery.interruptedSteps,
      failed_streams: startupRecovery.failedStreams,
      closed_browser_sessions: startupRecovery.closedBrowserSessions,
    },
    'recovery.startup_sweep_completed',
  );

  const vaultDir = join(config.dataDir, 'vault');
  mkdirSync(vaultDir, { recursive: true });
  const vaultPath = join(vaultDir, 'vault.enc');
  const vault = new SealedVault(vaultPath, redactor);
  const resolvedVaultKey = resolveVaultMasterKey({
    dataDir: config.dataDir,
    ...(config.masterKey !== undefined ? { envMasterKey: config.masterKey } : {}),
    ...(config.sealKeyPath !== undefined ? { sealKeyPath: config.sealKeyPath } : {}),
    ...(existsSync(vaultPath)
      ? {
          verifyLegacyKey: (key: string): boolean => {
            const probe = new SealedVault(vaultPath);
            try {
              probe.unlock(key);
              return true;
            } catch {
              return false;
            } finally {
              probe.lock();
            }
          },
        }
      : {}),
  });
  if (resolvedVaultKey.source === 'legacy_seal_migrated') {
    logger.warn(
      {
        seal_key_path: resolvedVaultKey.sealKeyPath,
        legacy_seal_path: resolvedVaultKey.legacySealPath,
      },
      'vault.legacy_seal_key_migrated_out_of_data_dir',
    );
  }
  vault.unlockOrCreate(resolvedVaultKey.key);

  const catalog: TierCatalog = customCatalog ?? {
    fast_cheap: [
      {
        provider: 'openai',
        modelId: 'gpt-4o-mini',
        credentialHandle: 'cred://openai',
        inputCostPer1M: 0.15,
        outputCostPer1M: 0.6,
      },
    ],
    balanced: [
      {
        provider: 'anthropic',
        modelId: 'claude-sonnet-4-5',
        credentialHandle: 'cred://anthropic',
        inputCostPer1M: 3.0,
        outputCostPer1M: 15.0,
      },
    ],
    deep: [
      {
        provider: 'anthropic',
        modelId: 'claude-sonnet-4-5',
        credentialHandle: 'cred://anthropic',
        inputCostPer1M: 3.0,
        outputCostPer1M: 15.0,
      },
    ],
    embedding: [
      {
        provider: 'openai',
        modelId: 'text-embedding-3-small',
        credentialHandle: 'cred://openai',
        inputCostPer1M: 0.02,
        outputCostPer1M: 0,
      },
    ],
  };

  const approvalGate = new ApprovalGate(db);
  const gateway = new ModelGateway({
    db,
    vault,
    catalog,
    allowPrivateEgressHosts: config.allowPrivateEgressHosts,
    maxConcurrentRuns: config.maxConcurrentRuns,
  });
  const runStore = new RunStore(db);
  const steward = new MemorySteward(db, gateway);
  const projector = new IdentityAndMarkdownProjector(db, steward);
  const pushStore = new PushSubscriptionStore(db);
  const webPushService = new WebPushService({
    store: pushStore,
    vault,
    publicOrigin: config.publicOrigin,
    logger,
  });
  const attentionGate = new AttentionGate(db, {
    dataDir: config.dataDir,
    onCapsuleEnqueued: (event) => webPushService.notifyCapsuleEnqueued(event),
  });
  const handoffStore = new HandoffStore(db);
  const skillSteward = new SkillSteward(db, config.dataDir);
  // Claims/relationship writes trigger a debounced Markdown projection so files never lag
  // behind verified memory writes (startup + hourly export remain as a safety net).
  let memoryExportTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleMemoryExport = () => {
    if (memoryExportTimer) clearTimeout(memoryExportTimer);
    memoryExportTimer = setTimeout(() => {
      memoryExportTimer = null;
      try {
        projector.syncIdentityDocs({
          displayName: loadCharacterState(db).character.display_name,
        });
        projector.exportMarkdownFiles(
          config.dataDir,
          new Date().toISOString(),
          resolveUserTimeZone(db),
        );
      } catch (err) {
        logger.warn({ err }, 'projector.debounced_export_failed');
      }
    }, 1_200);
    memoryExportTimer.unref?.();
  };
  const unsubscribeClaims = steward.onClaimsChanged(scheduleMemoryExport);
  void withStewardJob(
    db,
    {
      jobType: 'housekeeping',
      idempotencyKey: `housekeeping:startup:${new Date().toISOString().slice(0, 13)}`,
      leaseMs: 15 * 60 * 1000,
    },
    () => runNightlyHousekeeping({ db, dataDir: config.dataDir }),
  ).catch((err) => logger.warn({ err }, 'housekeeping.startup_failed'));
  projector.syncIdentityDocs({ displayName: loadCharacterState(db).character.display_name });
  try {
    projector.exportMarkdownFiles(
      config.dataDir,
      new Date().toISOString(),
      resolveUserTimeZone(db),
    );
  } catch (err) {
    logger.warn({ err }, 'projector.startup_export_failed');
  }

  const auth = new AuthAndPairingService(db);
  const wsHub = new RealtimeWsHub(db);
  const liveActivityRegistry = new RunLiveActivityRegistry({
    onBroadcast: (activity) => {
      wsHub.broadcastRunActivity(activity);
    },
  });
  wsHub.setRunLiveActivityProvider((runId) => liveActivityRegistry.get(runId));
  const systemTimer = new SystemTimerScheduler({
    warn: (fields, message) => logger.warn(fields, message),
  });
  const progress = new ThreadProgressCoordinator({
    onEmit: (snapshot) => {
      wsHub.emitProgress(snapshot.state, snapshot.updatedAt, snapshot.activeRunId);
      if (snapshot.state === 'needs_attention') {
        try {
          const eventMs = Date.parse(snapshot.updatedAt);
          const queued = requestHeartbeatEvent(db, {
            trigger: 'progress_needs_attention',
            ...(Number.isFinite(eventMs) ? { nowMs: eventMs } : {}),
          });
          if (queued) systemTimer.wake();
        } catch (err) {
          logger.warn({ err }, 'steward.heartbeat.event_enqueue_failed');
        }
      }
    },
  });
  let inboxCoordinator: ThreadInboxCoordinator | null = null;
  const routineInboxEmitter = new RoutineInboxEmitter(db, {
    attentionGate,
    onInboxEnqueued: (threadId, item) => {
      // AttentionGate's post-commit `onCapsuleEnqueued` hook already dispatches redacted
      // ADR-0120 Web Push notifications (`kind: 'run_alert', userRequested: true`), so
      // here we immediately push the live WS inbox update and wake the Lane 1 inbox consumer.
      wsHub.emitInboxUpdated({
        threadId,
        inboxItemId: item.id,
        inboxKind: item.kind,
        status: item.status,
        pendingCount: countPendingByThread(db, threadId),
        updatedAt: item.created_at,
      });
      wsHub.flushPendingEvents();
      inboxCoordinator?.wakeThread(threadId);
    },
  });
  const scheduler = new RoutineScheduler(db, runStore, {
    logger,
    attentionGate,
    routineInboxEmitter,
  });

  let runWorker: RunWorker | null = null;
  let subagentRuntimeRef: SubagentRuntime | null = null;
  const quiesceRunSandboxJobs: QuiesceRunSandboxJobsFn = async (runIds) => {
    if (!runWorker) return;
    for (const runId of runIds) {
      await runWorker.quiesceRunSandboxJobs(runId);
    }
  };
  const triggerRunDrain = () => {
    setImmediate(() => {
      void (async () => {
        try {
          const resumedSubagents = await subagentRuntimeRef?.drainResumableSubagents();
          if (resumedSubagents && resumedSubagents > 0) {
            wsHub.flushPendingEvents();
          }
        } catch (err) {
          logger.warn({ err }, 'subagent_runtime.resume_drain_failed');
        }
        try {
          const drained = await runWorker?.drainQueuedRuns(3);
          if (drained && drained > 0) {
            // Delivery/attention is already decided through Handoff → Gate for every run;
            // do not run the legacy reconcile pass here (it duplicated attention rows).
            wsHub.flushPendingEvents();
          }
        } catch (err) {
          logger.warn({ err }, 'run_worker.drain_failed');
        }
      })();
    });
  };

  const connectorPolicy = new ConnectorPolicyStore(db);
  const preapprovalStore = new PreapprovalStore(db);
  const httpConnector = new HostHttpConnector({
    vault,
    redactor,
    approvalGate,
    connectorPolicy,
    preapprovalStore,
    allowPrivateHosts: config.allowPrivateEgressHosts,
  });
  const githubConnector = new GitHubConnector({
    httpConnector,
    approvalGate,
    preapprovalStore,
  });
  const dockerSandboxClient =
    config.sandboxEnabled && config.sandboxBrokerUrl && config.brokerSecret
      ? new SandboxBrokerClient({
          baseUrl: config.sandboxBrokerUrl,
          brokerSecret: config.brokerSecret,
          approvalGate,
          preapprovalStore,
          connectorPolicy,
        })
      : null;
  const localExecClient =
    !dockerSandboxClient && config.localExecEnabled
      ? new LocalWorkspaceExecClient({
          dataDir: config.dataDir,
          approvalGate,
          preapprovalStore,
          connectorPolicy,
        })
      : null;
  const sandboxClient: SandboxClientLike | null = dockerSandboxClient ?? localExecClient;
  const sandboxStatusProbe = new SandboxStatusProbe(sandboxClient, {
    onLog: (level, fields, message) => {
      if (level === 'warn') logger.warn(fields, message);
      else logger.info(fields, message);
    },
  });
  sandboxStatusProbe.start();
  const litestreamStatusProbe = new LitestreamStatusProbe(config.litestreamMetricsUrl, {
    onLog: (level, fields, message) => {
      if (level === 'warn') logger.warn(fields, message);
      else logger.info(fields, message);
    },
  });
  litestreamStatusProbe.start();
  const mcpManager = new McpRuntimeManager({
    db,
    dataDir: config.dataDir,
    vault,
    redactor,
    approvalGate,
    preapprovalStore,
    connectorPolicy,
    allowPrivateHosts: config.allowPrivateEgressHosts,
    elicitationDecision: createDurableMcpElicitationDecider({ db, vault, approvalGate }),
    recordComponentOutcome: (input) => {
      try {
        new PluginService(db, config.dataDir).recordMcpOutcome(
          input.pluginName,
          input.componentKey,
          input.ok,
          input.errorSummary,
          input.nowIso,
        );
      } catch {
        // Outcome accounting is best-effort and never blocks MCP calls.
      }
    },
    ...(dockerSandboxClient ? { sandboxClient: dockerSandboxClient } : {}),
    sandboxAvailable: () =>
      sandboxStatusProbe.snapshot.docker_ready === true &&
      sandboxStatusProbe.snapshot.sandbox_ready,
  });
  try {
    purgeOrphanedElicitationSecrets({
      db,
      approvalGate,
      deleteSecret: (handle) => vault.deleteSecret(handle),
      listSecrets: () => (vault.isUnlocked ? vault.listHandles() : []),
    });
  } catch (err) {
    logger.warn({ err }, 'mcp_elicitation.startup_purge_failed');
  }

  const useRemoteBrowserCdp = Boolean(config.browserCdpUrl?.trim());
  const localBrowserDriver =
    !useRemoteBrowserCdp && config.browserEnabled
      ? new LocalPlaywrightBrowserDriver({
          executablePath: config.browserExecutablePath,
          idleTimeoutMs: config.browserIdleTimeoutMs,
          noSandbox: config.browserNoSandbox,
          displayMode: config.browserDisplayMode,
          ...(config.browserProxyUrl ? { upstreamProxyUrl: config.browserProxyUrl } : {}),
          onLog: (level, fields, message) => {
            if (level === 'warn') logger.warn(fields, message);
            else logger.info(fields, message);
          },
        })
      : undefined;
  const managedBrowserEngine = new PlaywrightCdpBrowserEngine(
    localBrowserDriver ? { localDriver: localBrowserDriver } : undefined,
  );
  const browserSessionManager = new BrowserSessionManager({
    db,
    dataDir: config.dataDir,
    approvalGate,
    preapprovalStore,
    connectorPolicy,
    managedEngine: managedBrowserEngine,
    ...(useRemoteBrowserCdp && dockerSandboxClient && config.browserBrokerManaged
      ? { sandboxClient: dockerSandboxClient }
      : {}),
    ...(config.browserCdpUrl ? { cdpUrl: config.browserCdpUrl } : {}),
    ...(config.browserCdpToken ? { cdpToken: config.browserCdpToken } : {}),
    ...(config.browserTimezone ? { browserTimezone: config.browserTimezone } : {}),
    ...(config.browserLocale ? { browserLocale: config.browserLocale } : {}),
    browserEnabled: config.browserEnabled,
    onBridgeUpdated: () => wsHub.flushPendingEvents(),
    resolveCredentialSecret: (handle) => vault.getSecretForNamespace(handle, 'personal'),
    registerSecret: (secret) => redactor.registerSecret(secret),
    saveBrowserSiteSecret: (handle, plaintext) => {
      if (!vault.isUnlocked) {
        throw new Error('Vault is locked');
      }
      vault.setSecret(handle, plaintext, { namespace: 'browser' });
    },
    loadBrowserSiteSecret: (handle) => {
      if (!vault.isUnlocked) return null;
      try {
        return vault.getSecretForNamespace(handle, 'browser');
      } catch {
        return null;
      }
    },
    canLoadBrowserSiteSecrets: () => vault.isUnlocked,
    deleteBrowserSiteSecret: (handle) => {
      if (!vault.isUnlocked) return;
      try {
        vault.deleteSecretForNamespace(handle, 'browser');
      } catch {
        // Ignore missing handle during cleanup.
      }
    },
    liveCards: createBrowserCardCallbacks(db, () => wsHub.flushPendingEvents()),
  });
  const emailConnector = new EmailConnector({
    accounts: new EmailAccountStore(db),
    resolveSecret: (handle) => {
      if (!vault.isUnlocked) return null;
      try {
        return vault.getSecretForNamespace(handle, 'email') ?? null;
      } catch {
        return null;
      }
    },
    redactor,
    allowPrivateHosts: config.allowPrivateEgressHosts,
  });
  const watchObserver = new WatchObserver(db, {
    dataDir: config.dataDir,
    getLastLiveActivityMs: (runId) => liveActivityRegistry.getLastActivityMs(runId),
  });

  // ADR-0071: historical external CLI adapters are no longer registered for new dispatch;
  // new Runs execute through the three WorkerRuntime backends only.
  const workerRegistry = new WorkerRegistry();
  workerRegistry.register(new BuiltinGeneralWorkerAdapter());
  const runnerRegistry = new RunnerRegistry({ db, dataDir: config.dataDir });
  let boundServerPort = config.port;
  const hostAgentVaultPort: HostAgentVaultCredentialsPort = {
    isUnlocked: () => vault.isUnlocked,
    hasSecret: (handle) => {
      if (!vault.isUnlocked || !vault.listHandles().includes(handle)) return false;
      try {
        return vault.getSecretForNamespace(handle, 'connector').length > 0;
      } catch {
        return false;
      }
    },
    getSecret: (handle) => {
      if (!vault.isUnlocked || !vault.listHandles().includes(handle)) return null;
      try {
        return vault.getSecretForNamespace(handle, 'connector');
      } catch {
        return null;
      }
    },
    setSecret: (handle, value) => {
      vault.setSecret(handle, value, { namespace: 'connector' });
    },
    deleteSecret: (handle) =>
      vault.isUnlocked ? vault.deleteSecretForNamespace(handle, 'connector') : false,
  };
  const clearHostAgentCredentials = (): void => {
    if (!vault.isUnlocked) return;
    for (const spec of KNOWN_EXTERNAL_AGENT_CLIS) {
      for (const opt of spec.credential_env_options) {
        try {
          vault.deleteSecretForNamespace(hostAgentVaultHandle(spec.id, opt.env_var), 'connector');
        } catch {
          // continue clearing remaining handles
        }
      }
    }
  };
  const cachedHostAgents = createCachedHostAgentDetector(() =>
    detectHostExternalAgents({
      dataDir: config.dataDir,
      hasVaultCredential: (agentId) => hasAnyHostAgentVaultCredential(agentId, hostAgentVaultPort),
    }),
  );
  const sameHostRunner = new SameHostRunnerManager({
    db,
    dataDir: config.dataDir,
    runnerRegistry,
    getServerPort: () => boundServerPort,
    vaultCredentials: hostAgentVaultPort,
    logger,
    onStateChanged: () => wsHub.flushPendingEvents(),
  });
  const hostAgentInstaller = new HostAgentInstaller({
    dataDir: config.dataDir,
    onCompleted: () => {
      cachedHostAgents.invalidate();
      wsHub.flushPendingEvents();
    },
  });
  const hostAgentLogin = new HostAgentLoginManager({
    dataDir: config.dataDir,
    vaultCredentials: hostAgentVaultPort,
    onCompleted: () => {
      cachedHostAgents.invalidate();
      void sameHostRunner.reloadIfRunning().catch(() => undefined);
      wsHub.flushPendingEvents();
    },
  });
  const outboundHttpGuard = createOutboundHttpGuard({
    vault,
    redactor,
    allowPrivateHosts: config.allowPrivateEgressHosts,
  });
  const localAudioTranscriber = new LocalAudioTranscriber({
    dataDir: config.dataDir,
    pythonBin: config.voicePythonBin,
    isVoiceEnabled: () => {
      const raw = readSystemMeta(db, SYSTEM_META_KEYS.voiceConfig);
      if (!raw) return DEFAULT_VOICE_CONFIG.enabled;
      try {
        return VoiceConfigSchema.parse(JSON.parse(raw)).enabled;
      } catch {
        return DEFAULT_VOICE_CONFIG.enabled;
      }
    },
  });
  const workerRuntimeRegistry = new WorkerRuntimeRegistry();
  workerRuntimeRegistry.register(
    new BuiltinWorkerBackend(undefined, {
      dataDir: config.dataDir,
      audioTranscriber: localAudioTranscriber,
    }),
  );
  if (config.runnerEnabled) {
    workerRuntimeRegistry.register(new AcpWorkerBackend({ registry: runnerRegistry }));
  }
  let a2aBackend: A2aWorkerBackend | null = null;
  if (config.a2aAllowedEndpoints.length > 0) {
    a2aBackend = new A2aWorkerBackend({
      guard: outboundHttpGuard,
      endpoints: config.a2aAllowedEndpoints,
    });
    workerRuntimeRegistry.register(a2aBackend);
  }
  const cancelA2aRun = (runId: string): void => {
    if (!a2aBackend) return;
    void a2aBackend.cancelPendingRun({ db, runId }).catch(() => undefined);
  };

  const baseDeskBridge = createSqliteFallbackDeskBridge(db, config.dataDir, () => {
    wsHub.flushPendingEvents();
  });

  const workerDeskBridge: WorkerDeskBridge = {
    ...baseDeskBridge,
    applyAvatarPack: (input) => {
      if (input.restoreDefault) {
        const res = restoreDefaultCompanionAvatar(db);
        return { packId: 'companion', displayName: res.character.display_name };
      }
      const res = applyCustomAvatarPack(db, config.dataDir, {
        styleNote: input.styleNote,
        ...(input.packId ? { packId: input.packId } : {}),
        ...(input.svgStates ? { svgStates: input.svgStates } : {}),
        ...(input.binaryStates ? { binaryStates: input.binaryStates } : {}),
        ...(input.videoCompanionEnabled !== undefined
          ? { videoCompanionEnabled: input.videoCompanionEnabled }
          : {}),
      });
      return { packId: input.packId ?? 'custom', displayName: res.character.display_name };
    },
    flushEvents: () => {
      wsHub.flushPendingEvents();
    },
  };

  runWorker = new RunWorker(
    db,
    runStore,
    gateway,
    () => {
      wsHub.flushPendingEvents();
    },
    {
      dataDir: config.dataDir,
      approvalGate,
      attentionGate,
      preapprovalStore,
      httpConnector,
      githubConnector,
      ...(sandboxClient ? { sandboxClient } : {}),
      sandboxImage: config.sandboxImage,
      sandboxAvailable: () => sandboxStatusProbe.awaitDecision(),
      sandboxStatus: () => sandboxStatusProbe.awaitStatus(),
      mcpManager,
      browserSessionManager,
      emailConnector,
      listConnectorCredentialHandles: () =>
        vault.isUnlocked ? vault.listHandlesInNamespaces(['connector', 'general']) : [],
      deskBridge: workerDeskBridge,
      watchObserver,
      liveActivityRegistry,
      workerRegistry,
      workerRuntimeRegistry,
      onSlotAvailable: triggerRunDrain,
      shouldSkipRun: (run) => Boolean(subagentRuntimeRef?.ownsRun(run)),
      onProgress: (event) => {
        progress.note(event);
      },
      onWakeThreadInbox: (threadId) => {
        inboxCoordinator?.wakeThread(threadId);
      },
      onApprovalPresentation: (input) => {
        workerDeskBridge.emitApprovalCard(input);
      },
      onTurnError: (event) => {
        wsHub.broadcastFrame({
          kind: 'chat.error',
          thread_id: event.threadId,
          stream_id: `run_${event.runId}`,
          error: event.error,
        });
      },
      routineInboxEmitter,
      onRunReplyDelivered: (runId, nowIso) => {
        const handoff = handoffStore.getByRun(runId);
        if (handoff && handoff.decision === 'send' && handoff.delivery_status === 'pending') {
          handoffStore.markDelivered(handoff.id, nowIso);
        }
      },
      onSkillOutcome: (slug, ok) => {
        try {
          skillSteward.recordOutcome(slug, ok);
        } catch (err) {
          logger.warn({ err, slug }, 'skill_steward.record_outcome_failed');
        }
      },
    },
  );

  const capabilityBridge: CapabilityBridge = {
    fetchWebPage: async ({ url, traceId, maxChars = 12_000 }) => {
      try {
        const res = await httpConnector.execute({
          url,
          method: 'GET',
          runId: traceId,
          useCase: 'interaction_web_read',
        });
        const ct = res.headers['content-type'] ?? '';
        let text = res.bodyText;
        let title: string | undefined;
        if (ct.includes('html')) {
          const titleMatch = res.bodyText.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
          if (titleMatch?.[1]) {
            title = titleMatch[1].replace(/\s+/g, ' ').trim();
          }
          text = res.bodyText
            .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
            .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
            .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
            .replace(/<(?:br|\/p|\/div|\/li|\/h[1-6]|\/tr)\b[^>]*>/gi, '\n')
            .replace(/<[^>]+>/g, ' ')
            .replace(/&nbsp;/gi, ' ')
            .replace(/&amp;/gi, '&')
            .replace(/&lt;/gi, '<')
            .replace(/&gt;/gi, '>')
            .replace(/&quot;/gi, '"')
            .replace(/&#39;/gi, "'")
            .replace(/[ \t]+/g, ' ')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
        }
        return {
          ok: res.status >= 200 && res.status < 400,
          status: res.status,
          finalUrl: res.finalUrl,
          ...(title ? { title } : {}),
          truncated: text.length > maxChars || res.truncated,
          content: text,
        };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Unable to fetch web page',
        };
      }
    },
    fetchSkillSource: (source) =>
      fetchRemoteSkillSource(source, { allowPrivateHosts: config.allowPrivateEgressHosts }),
    ...(sandboxClient
      ? {
          runSandboxCommand: async ({ command, timeoutSec = 20 }) => {
            try {
              prepareSandboxWorkspaceDir(config.dataDir, 'tasks/workspace');
              const jobRes = await sandboxClient.execJob(
                {
                  job_id: `job_${randomUUID().slice(0, 12)}`,
                  run_id: `cmd_${randomUUID().slice(0, 12)}`,
                  image: config.sandboxImage,
                  command: sandboxShellCommand(command),
                  env_safe: {},
                  timeout_ms: timeoutSec * 1000,
                  memory_mb: 256,
                  cpus: 1.0,
                  pids_limit: 64,
                  workspace_subdir: 'tasks/workspace',
                },
                {
                  use_case: 'capability_sandbox_command',
                  risk_tier: 'medium',
                  impact_summary: `在隔离沙箱中运行命令：${command.slice(0, 140)}`,
                  script_preview: command.slice(0, 800),
                  actor: 'interaction:capability-bridge',
                },
              );
              return {
                ok: jobRes.exit_code === 0 && !jobRes.timed_out && !jobRes.oom_killed,
                ...(jobRes.exit_code !== null ? { exitCode: jobRes.exit_code } : {}),
                stdout: jobRes.stdout,
                stderr: jobRes.stderr,
              };
            } catch (err) {
              return {
                ok: false,
                error: err instanceof Error ? err.message : 'Sandbox command execution failed',
              };
            }
          },
        }
      : {}),
  };

  const runControl: RunControlFn = async (input) => {
    const existing = runStore.getRunById(input.runId);
    if (!existing) return { ok: false, error: 'Task no longer exists.' };
    if (subagentRuntimeRef && subagentRuntimeRef.ownsRun(existing)) {
      const subRes = await subagentRuntimeRef.controlRun(input);
      if (subRes.ok) {
        if (input.action === 'cancel' || input.action === 'pause') {
          liveActivityRegistry.clear(existing.id);
          watchObserver.resolveLivenessForRun(existing.id);
          progress.note({
            threadId: existing.thread_id,
            runId: existing.id,
            state: 'idle',
            reason: input.action === 'cancel' ? 'explicit_stop' : 'run_paused',
            terminal: true,
            isRoot: !existing.parent_run_id,
          });
        } else {
          if (subRes.mode === 'redo' && subRes.run_id && subRes.run_id !== existing.id) {
            progress.note({
              threadId: existing.thread_id,
              runId: existing.id,
              state: 'idle',
              reason: 'run_redone',
              terminal: true,
              isRoot: !existing.parent_run_id,
            });
          }
          progress.note({
            threadId: existing.thread_id,
            runId: subRes.run_id ?? existing.id,
            state: 'working',
            reason: subRes.mode === 'redo' ? 'run_redo_started' : 'run_resumed',
            isRoot: !existing.parent_run_id,
          });
        }
      }
      return subRes;
    }
    if (!runWorker) return { ok: false, error: 'Run worker is not initialized yet.' };
    const pool = runWorker.getPool();
    if (input.action === 'cancel') {
      pool.cancelRun(existing.id);
      runnerRegistry.cancelRun(existing.id, 'user_cancelled');
      cancelA2aRun(existing.id);
      const stopped = runStore.requestExplicitStop(existing.id);
      liveActivityRegistry.clear(existing.id);
      watchObserver.resolveLivenessForRun(existing.id);
      // Suspended runs have no live adapter finally; still quiesce retained persistent jobs.
      await runWorker.quiesceRunSandboxJobs(existing.id);
      progress.note({
        threadId: existing.thread_id,
        runId: existing.id,
        state: 'idle',
        reason: 'explicit_stop',
        terminal: true,
        isRoot: !existing.parent_run_id,
      });
      return { ok: true, status: stopped.status };
    }
    if (input.action === 'pause') {
      if (existing.status === 'paused') {
        return { ok: true, status: existing.status };
      }
      if (existing.status !== 'running' && existing.status !== 'queued') {
        return {
          ok: false,
          error: `Task is ${existing.status} and cannot be paused.`,
        };
      }
      const paused = pool.interruptRun(existing.id, 'user_paused');
      liveActivityRegistry.clear(existing.id);
      watchObserver.resolveLivenessForRun(existing.id);
      progress.note({
        threadId: existing.thread_id,
        runId: existing.id,
        state: 'idle',
        reason: 'run_paused',
        terminal: true,
        isRoot: !existing.parent_run_id,
      });
      return { ok: true, status: paused.status };
    }
    if (existing.status === 'running' || existing.status === 'queued') {
      return { ok: true, status: existing.status };
    }
    if (
      existing.status === 'interrupted' ||
      (existing.status === 'failed' && input.mode === 'redo')
    ) {
      try {
        if (input.mode === 'redo') {
          const result = await redoInterruptedRun({
            db,
            store: runStore,
            runId: existing.id,
            dataDir: config.dataDir,
            ...(input.instruction !== undefined ? { instruction: input.instruction } : {}),
            quiesceRunSandboxJobs,
          });
          progress.note({
            threadId: existing.thread_id,
            runId: existing.id,
            state: 'idle',
            reason: 'run_redone',
            terminal: true,
            isRoot: !existing.parent_run_id,
          });
          progress.note({
            threadId: result.newRun.thread_id,
            runId: result.newRun.id,
            state: 'working',
            reason: 'run_redo_started',
            isRoot: !result.newRun.parent_run_id,
          });
          triggerRunDrain();
          return {
            ok: true,
            status: result.newRun.status,
            run_id: result.newRun.id,
            source_run_id: existing.id,
            mode: 'redo',
          };
        }
        const resumed = resumeInterruptedRun({
          db,
          store: runStore,
          runId: existing.id,
          ...(input.instruction !== undefined ? { instruction: input.instruction } : {}),
        });
        progress.note({
          threadId: existing.thread_id,
          runId: existing.id,
          state: 'working',
          reason: 'run_resumed_interrupted',
          isRoot: !existing.parent_run_id,
        });
        triggerRunDrain();
        return {
          ok: true,
          status: resumed.status,
          run_id: resumed.id,
          source_run_id: existing.id,
          mode: 'resume',
        };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Failed to recover interrupted task.',
        };
      }
    }
    if (existing.status !== 'paused') {
      return {
        ok: false,
        error: `Task is ${existing.status} and cannot be resumed.`,
      };
    }
    const resumed = resumePausedRun({
      db,
      store: runStore,
      runId: existing.id,
      ...(input.instruction !== undefined ? { instruction: input.instruction } : {}),
    });
    progress.note({
      threadId: existing.thread_id,
      runId: existing.id,
      state: 'working',
      reason: 'run_resumed',
      isRoot: !existing.parent_run_id,
    });
    triggerRunDrain();
    return {
      ok: true,
      status: resumed.status,
      run_id: existing.id,
      mode: 'resume',
    };
  };

  const workspaceToolsFactory: WorkspaceToolsFactoryPort = (factoryCtx) => {
    const cleanRel = factoryCtx.workspaceCwd
      .replace(/\\/g, '/')
      .replace(/^\.\/?/, '')
      .replace(/^\/+/, '');
    const workspaceSubdir = !cleanRel
      ? 'workspace'
      : cleanRel === 'workspace' || cleanRel.startsWith('workspace/')
        ? cleanRel
        : `workspace/${cleanRel}`;
    const syntheticRunId = factoryCtx.runId ?? `main_${factoryCtx.threadId}`;
    const spec: WorkerTaskSpec = {
      runId: syntheticRunId,
      threadId: factoryCtx.threadId,
      traceId: `tr_${randomUUID().slice(0, 12)}`,
      title:
        factoryCtx.role === 'main'
          ? 'Main workspace'
          : `Subagent ${factoryCtx.template ?? 'worker'}`,
      intent: '',
      mode: 'react',
      adapter: 'builtin',
      acceptanceCriteria: [],
      inputRefs: [],
      workspaceSubdir,
      maxRounds: 24,
      maxCostUsd: 2.0,
      timeoutMs: 600_000,
      agentRole: 'worker',
      metadata: {
        caller_role: factoryCtx.role,
        template: factoryCtx.template ?? 'worker',
        read_only: factoryCtx.readOnlyWorkspace,
        ...(factoryCtx.inboundEmail ? { origin_channel: 'inbound_email' } : {}),
        ...(factoryCtx.expectedRecipients && factoryCtx.expectedRecipients.length > 0
          ? { expected_recipients: [...factoryCtx.expectedRecipients] }
          : {}),
        ...(factoryCtx.expectedSites && factoryCtx.expectedSites.length > 0
          ? { expected_sites: [...factoryCtx.expectedSites] }
          : {}),
      },
    };
    const execCtx: WorkerExecutionContext = {
      db,
      dataDir: config.dataDir,
      gateway,
      approvalGate,
      preapprovalStore,
      httpConnector,
      githubConnector,
      ...(sandboxClient ? { sandboxClient } : {}),
      sandboxImage: config.sandboxImage,
      sandboxAvailable: factoryCtx.sandboxAvailable,
      sandboxExecutionMode: sandboxStatusProbe.snapshot.execution_mode,
      mcpManager,
      browserSessionManager,
      emailConnector,
      listConnectorCredentialHandles: () =>
        vault.isUnlocked ? vault.listHandlesInNamespaces(['connector', 'general']) : [],
      deskBridge: workerDeskBridge,
      ...(factoryCtx.inboundEmail
        ? { originChannel: 'inbound_email', permissionMode: 'ask' as const }
        : {}),
      ...(factoryCtx.expectedRecipients && factoryCtx.expectedRecipients.length > 0
        ? { expectedRecipients: [...factoryCtx.expectedRecipients] }
        : {}),
      ...(factoryCtx.onApprovalRequired
        ? { onApprovalRequired: factoryCtx.onApprovalRequired }
        : {}),
      abortSignal: factoryCtx.abortSignal ?? new AbortController().signal,
      drainSteers: () => [],
    };
    return createBuiltinWorkerTools(spec, execCtx, {
      audioTranscriber: localAudioTranscriber,
      template: factoryCtx.role === 'main' ? 'worker' : (factoryCtx.template ?? 'worker'),
      readOnly: factoryCtx.readOnlyWorkspace,
      ...(factoryCtx.apiProtocol ? { apiProtocol: factoryCtx.apiProtocol } : {}),
      ...(factoryCtx.modelCapabilities ? { modelCapabilities: factoryCtx.modelCapabilities } : {}),
      ...(factoryCtx.spillDir ? { spillDir: factoryCtx.spillDir } : {}),
      ...(factoryCtx.mediaScratchDir ? { mediaScratchDir: factoryCtx.mediaScratchDir } : {}),
      ...(factoryCtx.libraryReader ? { libraryReader: factoryCtx.libraryReader } : {}),
      ...(factoryCtx.pdfTextExtractor ? { pdfTextExtractor: factoryCtx.pdfTextExtractor } : {}),
      ...(factoryCtx.localAsrRunner ? { localAsrRunner: factoryCtx.localAsrRunner } : {}),
      ...(factoryCtx.ffprobeRunner ? { ffprobeRunner: factoryCtx.ffprobeRunner } : {}),
      ...(factoryCtx.ffmpegKeyframesRunner
        ? { ffmpegKeyframesRunner: factoryCtx.ffmpegKeyframesRunner }
        : {}),
      ...(factoryCtx.visionFallbackModel
        ? { visionFallbackModel: factoryCtx.visionFallbackModel }
        : {}),
      ...(factoryCtx.onPendingVisualObservation
        ? { onPendingVisualObservation: factoryCtx.onPendingVisualObservation }
        : {}),
    });
  };

  const mcpExecutor: McpExecutorPort = {
    hasEnabledServers: () => {
      try {
        const row = db
          .prepare(
            `SELECT COUNT(*) AS cnt
             FROM plugin_components c
             JOIN plugins p ON p.name = c.plugin_name
             WHERE p.enabled = 1
               AND c.component_type = 'mcp'
               AND c.enabled = 1
               AND c.approval_state = 'approved'
               AND c.approved_digest IS NOT NULL
               AND c.approved_digest = c.digest
               AND c.status NOT IN ('invalid', 'unsupported', 'quarantined', 'unavailable', 'needs_approval')`,
          )
          .get() as { cnt: number } | undefined;
        return Number(row?.cnt ?? 0) > 0;
      } catch {
        return false;
      }
    },
    listTools: async (listInput) => {
      const pService = new PluginService(db, config.dataDir);
      const out: McpToolDescriptor[] = [];
      if (listInput?.server) {
        const resolvedSrv = pService.lookupMcpComponent({ serverName: listInput.server });
        if (!resolvedSrv) return [];
        const listed = await mcpManager.listServerTools(resolvedSrv.ref, {
          ...(listInput.readOnlyOnly ? { readOnlyOnly: true } : {}),
        });
        for (const t of listed.tools) {
          out.push({
            server: listed.name,
            name: t.name,
            description: t.description,
            readOnlyHint: t.read_only_hint,
            destructiveHint: t.destructive_hint,
            inputSchema: t.input_schema,
          });
        }
        return out;
      }
      const rows = db
        .prepare(
          `SELECT c.plugin_name, c.component_key, c.display_name
           FROM plugin_components c JOIN plugins p ON p.name = c.plugin_name
           WHERE c.component_type = 'mcp'
             AND p.enabled = 1 AND c.enabled = 1
             AND c.approval_state = 'approved' AND c.approved_digest = c.digest
             AND c.status NOT IN ('quarantined','invalid','unsupported','unavailable','needs_approval')
           ORDER BY p.name ASC, c.component_key ASC`,
        )
        .all() as Array<{ plugin_name: string; component_key: string; display_name: string }>;
      for (const row of rows) {
        const ref = `${row.plugin_name}:${row.component_key}`;
        try {
          const listed = await mcpManager.listServerTools(ref, {
            ...(listInput?.readOnlyOnly ? { readOnlyOnly: true } : {}),
          });
          for (const t of listed.tools) {
            out.push({
              server: row.display_name || listed.name,
              name: t.name,
              description: t.description,
              readOnlyHint: t.read_only_hint,
              destructiveHint: t.destructive_hint,
              inputSchema: t.input_schema,
            });
          }
        } catch {
          // Skip unreachable MCP server cleanly during discovery listing.
        }
      }
      return out;
    },
    callTool: async (callInput) => {
      const pService = new PluginService(db, config.dataDir);
      const resolvedSrv = pService.lookupMcpComponent({ serverName: callInput.server });
      if (!resolvedSrv) {
        return { ok: false, error: `Enabled MCP server "${callInput.server}" not found.` };
      }
      const result = await mcpManager.callTool({
        serverId: resolvedSrv.ref,
        toolName: callInput.tool,
        arguments: callInput.args,
        runId: callInput.runId ?? `main_${callInput.threadId}`,
        threadId: callInput.threadId,
        ...(callInput.approvalId ? { approvalId: callInput.approvalId } : {}),
        ...(callInput.originChannel ? { originChannel: callInput.originChannel } : {}),
        ...(callInput.readOnlyOnly ? { readOnlyOnly: true } : {}),
      });
      return { ok: true, result };
    },
  };

  const agentLoopRuntimeDeps: AgentLoopRuntimeDeps = {
    db,
    runStore,
    gateway,
    dataDir: config.dataDir,
    workspaceRoot: sharedWorkspace.rootAbs,
    // Read live sandbox probe status on every subagent/main tool assembly so async
    // startup probes completing after boot enable `shell`/`shell_job` immediately.
    get sandboxAvailable() {
      return sandboxStatusProbe.snapshot.sandbox_ready;
    },
    get sandboxMode() {
      return sandboxStatusProbe.snapshot.execution_mode;
    },
    workspaceToolsFactory,
    mcpExecutor,
    createWorktree: async ({ runId, workspaceRoot, branchSlug }) => {
      const handle = await prepareSubagentGitWorktree({
        dataDir: config.dataDir,
        repoDir: workspaceRoot,
        nameOrSlug: branchSlug,
        runId,
      });
      return {
        worktreeRelCwd: handle.worktreeRel.replace(/^workspace\//, ''),
      };
    },
    cleanupWorktree: async ({ worktreeRelCwd }) => {
      await cleanupSubagentGitWorktree({
        worktreeAbs: join(sharedWorkspace.rootAbs, worktreeRelCwd),
        deleteBranch: true,
        force: true,
      });
    },
    quiesceSandboxJobs: async (runId) => {
      await quiesceRunSandboxJobs([runId]);
    },
    closeBrowserSessionsForRun: async (runId) => {
      await browserSessionManager.closeSessionsForRun(runId, 'subagent_stopped');
    },
    processTreeKill: (runId) => {
      runnerRegistry.cancelRun(runId, 'subagent_stopped');
      cancelA2aRun(runId);
    },
    externalBackendExecutor: async (extInput) => {
      const backend = workerRuntimeRegistry.get(extInput.runtimeBackend);
      if (!backend || !backend.isAvailable()) {
        return {
          status: 'failed',
          summary: `External runtime backend "${extInput.runtimeBackend}" is unavailable.`,
          errorCode: 'ERR_RUNNER_UNAVAILABLE',
          errorMessage: `External runtime backend "${extInput.runtimeBackend}" is unavailable.`,
        };
      }
      const cleanRel = extInput.workspaceCwd
        .replace(/\\/g, '/')
        .replace(/^\.\/?/, '')
        .replace(/^\/+/, '');
      const workspaceSubdir = !cleanRel
        ? 'workspace'
        : cleanRel === 'workspace' || cleanRel.startsWith('workspace/')
          ? cleanRel
          : `workspace/${cleanRel}`;
      const extResult = await backend.execute(
        {
          runId: extInput.run.id,
          threadId: extInput.run.thread_id,
          traceId: extInput.run.trace_id,
          title: extInput.run.title,
          intent: extInput.goal,
          mode: 'react',
          adapter: extInput.runtimeBackend,
          acceptanceCriteria: [...(extInput.constraints ?? [])],
          inputRefs: [],
          workspaceSubdir,
          maxRounds: extInput.run.max_rounds,
          maxCostUsd: extInput.run.max_cost_usd,
          timeoutMs: extInput.run.timeout_ms,
          agentRole: 'worker',
          metadata: {
            ...(extInput.targetAgent ? { target_agent: extInput.targetAgent } : {}),
            template: extInput.run.template ?? 'worker',
          },
        },
        {
          db,
          dataDir: config.dataDir,
          gateway,
          approvalGate,
          preapprovalStore,
          httpConnector,
          githubConnector,
          ...(sandboxClient ? { sandboxClient } : {}),
          sandboxImage: config.sandboxImage,
          sandboxAvailable: sandboxStatusProbe.snapshot.sandbox_ready,
          mcpManager,
          browserSessionManager,
          emailConnector,
          deskBridge: workerDeskBridge,
          abortSignal: extInput.abortSignal,
          drainSteers: () => [],
        },
      );
      return {
        status:
          extResult.status === 'completed'
            ? 'completed'
            : extResult.status === 'cancelled'
              ? 'cancelled'
              : extResult.status === 'interrupted'
                ? 'interrupted'
                : 'failed',
        summary: extResult.summary,
        errorCode: extResult.errorCode,
        errorMessage: extResult.errorMessage,
      };
    },
    onSubagentStatus: (event) => {
      const activeRow = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM runs
           WHERE thread_id = ? AND agent_role <> 'verifier'
             AND status IN ('queued', 'running', 'paused', 'awaiting_approval', 'awaiting_user')`,
        )
        .get(event.threadId) as { cnt: number } | undefined;
      wsHub.emitSubagentStatus({
        threadId: event.threadId,
        runId: event.runId,
        subagentName: event.subagentName,
        template: event.template,
        lane: event.lane,
        status: event.status,
        activeCount: Number(activeRow?.cnt ?? 0),
        ...(event.errorSummary ? { errorSummary: event.errorSummary } : {}),
      });
      wsHub.flushPendingEvents();
    },
    onSubagentMessage: (event) => {
      wsHub.emitSubagentMessage({
        threadId: event.threadId,
        runId: event.runId,
        messageId: event.id,
        fromRole: event.fromRole,
        toRole: event.toRole,
        messageKind: event.kind,
        summaryPreview: event.content.slice(0, 400),
      });
      wsHub.flushPendingEvents();
    },
    onWakeThreadInbox: (threadId) => {
      inboxCoordinator?.wakeThread(threadId);
    },
    approvalGate,
    onApprovalPresentation: (input) => {
      workerDeskBridge.emitApprovalCard(input);
    },
    onEventsFlushed: () => {
      wsHub.flushPendingEvents();
    },
    onProgress: (event) => {
      progress.note(event);
    },
  };
  const subagentRuntime = new SubagentRuntime(agentLoopRuntimeDeps);
  subagentRuntimeRef = subagentRuntime;
  const mainLoopFacade = new MainAgentLoopFacade(agentLoopRuntimeDeps, subagentRuntime);

  const router = new MainTurnRouter(db, runStore, steward, gateway, wsHub, triggerRunDrain, {
    dataDir: config.dataDir,
    projector,
    capabilityBridge,
    mainLoopFacade,
    subagentRuntime,
    runControl,
    quiesceRunSandboxJobs,
    progress,
    logger,
    runtimeProfiles: () => workerRuntimeRegistry.listProfiles(),
    sandboxStatus: () => sandboxStatusProbe.awaitStatus({ maxAgeMs: 15_000 }),
    browserStatus: () => browserSessionManager.getRuntimeStatus(),
    pluginFetchArchive: (input) =>
      fetchPluginArchiveFromUrl(input, { allowPrivateHosts: config.allowPrivateEgressHosts }),
  });

  const onCascadeStopThread = async (threadId: string, reason = 'user_stopped'): Promise<void> => {
    await subagentRuntime.stopAllSubagentsForThread(threadId, reason);
    const remainingRuns = db
      .prepare(
        `SELECT id FROM runs
         WHERE thread_id = ?
           AND agent_role <> 'verifier'
           AND status IN ('queued', 'running', 'paused', 'awaiting_approval', 'awaiting_user')`,
      )
      .all(threadId) as Array<{ id: string }>;
    for (const row of remainingRuns) {
      try {
        await runControl({ runId: row.id, action: 'cancel' });
      } catch {
        // Best-effort cancellation of remaining active runs on thread.
      }
    }
  };

  inboxCoordinator = new ThreadInboxCoordinator({
    db,
    wsHub,
    logger,
    onExecuteTurn: (threadId, initialBatch, ctx) =>
      router.executeInboxTurn(threadId, initialBatch, ctx),
    onCascadeStopThread,
  });

  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const staticCandidates = [
    config.publicDir,
    resolve(moduleDir, 'public'),
    resolve(moduleDir, '..', 'public'),
    resolve(moduleDir, '..', '..', 'web', 'dist'),
  ].filter((p): p is string => Boolean(p));
  const resolvedStaticDir = staticCandidates.find((dir) => existsSync(join(dir, 'index.html')));

  let cachedInstalledCliNames: string[] = [];
  const refreshInstalledCliNames = () => {
    void cachedHostAgents()
      .then((detected) => {
        cachedInstalledCliNames = detected.items
          .filter((item) => item.status !== 'not_installed' || item.base_installed)
          .map((item) => item.display_name);
      })
      .catch(() => undefined);
  };
  refreshInstalledCliNames();

  const voiceService = new VoiceService({
    dataDir: config.dataDir,
    maxSessions: config.voiceMaxSessions,
    vault,
    pythonBin: config.voicePythonBin,
    customSidecarCmd: config.voiceSidecarCmd,
    customSidecarArgs: config.voiceSidecarArgs,
    allowPrivateHosts: config.allowPrivateEgressHosts,
    readConfig: () => {
      const raw = readSystemMeta(db, SYSTEM_META_KEYS.voiceConfig);
      if (!raw) return { ...DEFAULT_VOICE_CONFIG };
      try {
        return VoiceConfigSchema.parse(JSON.parse(raw));
      } catch {
        return { ...DEFAULT_VOICE_CONFIG };
      }
    },
    writeConfig: (next) => {
      writeSystemMeta(db, SYSTEM_META_KEYS.voiceConfig, JSON.stringify(next));
    },
    resolveContextHotwords: ({ threadId }) => {
      refreshInstalledCliNames();
      return resolveVoiceContextHotwords(db, {
        threadId,
        installedCliNames: cachedInstalledCliNames,
      });
    },
    postCorrectTimeoutMs: VOICE_POST_CORRECTION_TIMEOUT_MS,
    onPostCorrectionFailed: (info) => {
      logger.warn(info, 'voice.post_correction.skipped');
    },
    postCorrector: async ({ systemPrompt, userText, signal }) => {
      let lastError: unknown = null;
      const tryTier = async (tier: 'fast_cheap' | 'balanced'): Promise<string | null> => {
        try {
          const maxTokens = Math.min(1024, Math.max(256, Array.from(userText).length * 2));
          const res = await gateway.generateText({
            tier,
            scenario: 'quick',
            plane: 'interaction',
            usageScope: 'sidecar',
            traceId: `voice_polish_${randomUUID().slice(0, 8)}`,
            system: systemPrompt,
            prompt: userText,
            maxOutputTokens: maxTokens,
            temperature: 0,
            abortSignal: signal,
          });
          return res.text?.trim() || null;
        } catch (err) {
          lastError = err;
          return null;
        }
      };
      const light = await tryTier('fast_cheap');
      if (light !== null || signal.aborted) return light;
      const fallback = await tryTier('balanced');
      if (fallback !== null || signal.aborted) return fallback;
      if (lastError !== null) {
        throw lastError;
      }
      return null;
    },
  });

  const adminDrainSecret = (() => {
    const envSecret = process.env['AILORA_ADMIN_DRAIN_SECRET']?.trim();
    if (envSecret && envSecret.length >= 16) return envSecret;
    const generated = randomBytes(32).toString('hex');
    try {
      const vaultDir = join(config.dataDir, 'vault');
      mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
      const tokenFile = join(vaultDir, 'admin-drain.token');
      writeFileSync(tokenFile, `${generated}\n`, { encoding: 'utf8', mode: 0o600 });
      try {
        chmodSync(tokenFile, 0o600);
      } catch {
        // Windows ignores POSIX chmod.
      }
    } catch {
      // Fall back to in-memory per-process drain secret.
    }
    return generated;
  })();

  let runtimeHandle: BrainRuntimeHandle | null = null;
  const { app, injectWebSocket, closeWebSockets } = createInteractionApp({
    db,
    auth,
    wsHub,
    router,
    runStore,
    approvalGate,
    steward,
    projector,
    attentionGate,
    gateway,
    logger,
    secureCookies: config.publicOrigin.startsWith('https://'),
    publicOrigin: config.publicOrigin,
    allowedOrigins: [
      ...new Set([
        config.publicOrigin,
        ...config.allowedOrigins,
        ...(config.isLocalLoopback
          ? [
              `http://localhost:${config.port}`,
              `http://127.0.0.1:${config.port}`,
              `http://[::1]:${config.port}`,
            ]
          : []),
      ]),
    ],
    dataDir: config.dataDir,
    staticDir: resolvedStaticDir,
    scheduler,
    browserSessionManager,
    emailConnector,
    connectorPolicy,
    preapprovalStore,
    sandboxReady: sandboxStatusProbe.snapshot.sandbox_ready,
    sandboxStatus: () => sandboxStatusProbe.snapshot,
    litestreamStatus: () => litestreamStatusProbe.snapshot,
    mcpInspect: (serverId) => mcpManager.listServerTools(serverId),
    mcpTest: (serverId) => mcpManager.testServer(serverId),
    mcpReconnect: (serverId) => mcpManager.reconnectServer(serverId),
    mcpClose: (serverId) => mcpManager.closeServer(serverId),
    mcpCloseAll: () => mcpManager.closeAllServers(),
    mcpRuntimeStatus: (serverId) => mcpManager.getServerRuntimeStatus(serverId),
    mcpOAuthStart: (serverId, redirectUri) => mcpManager.startOAuth(serverId, redirectUri),
    mcpOAuthComplete: (serverId, input) => mcpManager.completeOAuth(serverId, input),
    pluginFetchArchive: (input) =>
      fetchPluginArchiveFromUrl(input, { allowPrivateHosts: config.allowPrivateEgressHosts }),
    onRunSpawned: triggerRunDrain,
    runControl,
    quiesceRunSandboxJobs,
    ensureVaultMasterKey: () => resolvedVaultKey.key,
    progress,
    onApprovalDecided: triggerRunDrain,
    onRunResumed: triggerRunDrain,
    onRunCancelled: (runId, reason) => {
      liveActivityRegistry.clear(runId);
      watchObserver.resolveLivenessForRun(runId);
      const cancelledSubagentRun =
        subagentRuntimeRef && !subagentRuntimeRef.isRunActive(runId)
          ? runStore.getRunById(runId)
          : null;
      if (
        subagentRuntimeRef &&
        (subagentRuntimeRef.isRunActive(runId) ||
          (cancelledSubagentRun !== null && subagentRuntimeRef.ownsRun(cancelledSubagentRun)))
      ) {
        void subagentRuntimeRef
          .controlRun({ runId, action: 'cancel', reason: reason ?? 'run_cancelled' })
          .catch(() => undefined);
      }
      runnerRegistry.cancelRun(runId, reason ?? 'run_cancelled');
      cancelA2aRun(runId);
      if (runWorker) {
        void runWorker.quiesceRunSandboxJobs(runId).catch(() => undefined);
      }
    },
    runnerEnabled: config.runnerEnabled,
    runnerRegistry,
    allowInsecureLoopback:
      config.publicOrigin.startsWith('http://') &&
      isLoopbackHost(new URL(config.publicOrigin).hostname) &&
      (config.nodeEnv !== 'production' || config.isLocalLoopback),
    runtimeProfiles: () => workerRuntimeRegistry.listProfiles(),
    detectHostAgents: cachedHostAgents,
    hostAgentInstaller,
    hostAgentLogin,
    sameHostRunner,
    clearHostAgentCredentials,
    invalidateHostAgents: () => cachedHostAgents.invalidate(),
    onHeartbeatSettingsChanged: () => systemTimer.wake(),
    onDrain: () => {
      setImmediate(() => {
        void runtimeHandle?.stop();
      });
    },
    adminDrainSecret,
    ...(config.bundleOrigin !== undefined ? { bundleOrigin: config.bundleOrigin } : {}),
    bundlePreviewMode: config.bundlePreviewMode,
    bundlePreviewSecret:
      config.bundlePreviewSecret ??
      createHash('sha256')
        .update(`ailora-bundle-preview:v1:${resolvedVaultKey.key}`, 'utf8')
        .digest('hex'),
    bundleMainOrigin: config.publicOrigin,
    ...(() => {
      const extraAncestors = [
        ...new Set([
          ...config.allowedOrigins,
          ...(config.isLocalLoopback
            ? [
                `http://localhost:${config.port}`,
                `http://127.0.0.1:${config.port}`,
                `http://[::1]:${config.port}`,
              ]
            : []),
        ]),
      ];
      return extraAncestors.length > 0 ? { bundleFrameAncestors: extraAncestors } : {};
    })(),
    ...(localExecClient ? { localExecCancelAll: () => localExecClient.cancelAllJobs() } : {}),
    voiceService,
    webPush: webPushService,
    inboxCoordinator,
    onCascadeStopThread,
    onSubagentInstruction: (info) => {
      void subagentRuntime
        .manageSubagents(
          { action: 'resume', run_id: info.runId, include_recent: false },
          { threadId: info.threadId },
        )
        .catch(() => undefined);
    },
  });

  const server = serve({
    fetch: app.fetch,
    port: config.port,
    hostname: config.host,
  });
  const serverReady = new Promise<void>((resolveReady, rejectReady) => {
    const syncBoundPort = () => {
      const addr = server.address();
      if (addr && typeof addr === 'object' && typeof addr.port === 'number' && addr.port > 0) {
        boundServerPort = addr.port;
      }
    };
    if (server.listening) {
      syncBoundPort();
      resolveReady();
      return;
    }
    const onListening = () => {
      server.off('error', onError);
      syncBoundPort();
      resolveReady();
    };
    const onError = (err: Error) => {
      server.off('listening', onListening);
      rejectReady(err);
    };
    server.once('listening', onListening);
    server.once('error', onError);
  });
  serverReady.catch(() => undefined);
  injectWebSocket(server);
  if (config.runnerEnabled) {
    void serverReady
      .then(() => sameHostRunner.startIfEnabled())
      .catch((err) => logger.warn({ err }, 'runner.local_host.boot_start_failed'));
  }

  const runMaintenanceCycle = () => {
    let expiredCount = 0;
    let expiredAttention = 0;
    let transitioned = 0;
    let watchNewCount = 0;
    try {
      const attentionMaintenance = runAttentionMaintenance({ approvalGate, attentionGate });
      expiredCount = attentionMaintenance.expiredApprovals;
      expiredAttention = attentionMaintenance.expiredAttention;
    } catch (err) {
      logger.warn({ err }, 'attention.maintenance_failed');
    }
    try {
      purgeOrphanedElicitationSecrets({
        db,
        approvalGate,
        deleteSecret: (handle) => vault.deleteSecret(handle),
        listSecrets: () => (vault.isUnlocked ? vault.listHandles() : []),
      });
    } catch (err) {
      logger.warn({ err }, 'mcp_elicitation.purge_failed');
    }
    try {
      const findings = inspectActiveRunsReadOnly(db);
      transitioned = enforceWatchdogFindings(runStore, findings, undefined, {
        onRunTransitioned: ({ run, failureSummary, nowIso }) => {
          runnerRegistry.cancelRun(run.id, 'watchdog_terminated');
          cancelA2aRun(run.id);
          runWorker?.notifyWatchdogFailure({ run, failureSummary, nowIso });
        },
      });
    } catch (err) {
      logger.warn({ err }, 'watchdog.enforce_failed');
    }
    try {
      const watchNew = watchObserver.inspectAll();
      watchNewCount = watchNew.length;
    } catch (err) {
      logger.warn({ err }, 'watch.inspect_failed');
    }
    const attentionChanged =
      expiredCount > 0 || transitioned > 0 || watchNewCount > 0 || expiredAttention > 0;
    if (attentionChanged) {
      wsHub.flushPendingEvents();
    }
    const hasQueued = Boolean(
      db.prepare("SELECT 1 AS queued FROM runs WHERE status = 'queued' LIMIT 1").get(),
    );
    if (attentionChanged || hasQueued) {
      triggerRunDrain();
    }
  };

  const runStewardHourlyCycle = async () => {
    const nowIso = new Date().toISOString();
    const nowMs = Date.parse(nowIso);
    const hourKey = nowIso.slice(0, 13);
    const userTz = resolveUserTimeZone(db);
    const localDate = localDreamDateKey(nowIso, userTz);
    const localCalendarDate = localCalendarDateKey(nowIso, userTz);
    let report: unknown = null;
    let dream: unknown = null;
    let changed = false;

    let housekeepingStageOk = false;
    try {
      const housekeepingJob = await withStewardJob(
        db,
        {
          jobType: 'housekeeping',
          idempotencyKey: `housekeeping:${hourKey}`,
          leaseMs: 15 * 60 * 1000,
          nowMs,
        },
        () =>
          runNightlyHousekeeping({
            db,
            dataDir: config.dataDir,
            nowMs,
            timeZone: userTz,
            decayArchivalSalience: false,
          }),
      );
      report = housekeepingJob.result ?? null;
      changed = changed || Boolean(report);
      housekeepingStageOk = true;
    } catch (err) {
      logger.warn({ err }, 'steward.housekeeping.stage_failed');
    }

    try {
      // Decouple archival salience decay from hourly disk/stream cleanup: run at most once per
      // user local calendar day via both job idempotency and persisted local-date marker.
      const decayJob = await withStewardJob(
        db,
        {
          jobType: 'archival_salience_decay',
          idempotencyKey: `archival_salience_decay:${localCalendarDate}`,
          leaseMs: 10 * 60 * 1000,
          nowMs,
        },
        () =>
          runDailyArchivalSalienceDecay({
            db,
            nowMs,
            timeZone: userTz,
          }),
      );
      changed = changed || Boolean(decayJob.result && decayJob.result.decayedClaims > 0);
    } catch (err) {
      logger.warn({ err }, 'steward.archival_decay.stage_failed');
    }

    try {
      const dreamStage = await runStewardDreamingStage({
        db,
        dataDir: config.dataDir,
        gateway,
        nowIso,
        userTz,
      });
      dream = dreamStage.result;
    } catch (err) {
      logger.warn({ err }, 'steward.dreaming.stage_failed');
    }

    try {
      const reminderJob = await withStewardJob(
        db,
        {
          jobType: 'trash_reminders',
          leaseMs: 10 * 60 * 1000,
          nowMs: Date.parse(nowIso),
        },
        () =>
          createTrashExpiryReminders({
            db,
            gate: attentionGate,
            threadId: 'thread_main',
          }),
      );
      const reminders = reminderJob.result ?? [];
      changed = changed || reminders.some((r) => r.created);
    } catch (err) {
      logger.warn({ err }, 'steward.reminders.stage_failed');
    }

    if (housekeepingStageOk) {
      try {
        // Skill audit is a daily sweep (idempotent per local date) rather than hourly.
        await withStewardJob(
          db,
          {
            jobType: 'skill_audit',
            idempotencyKey: `skill_audit:${localDate}`,
            leaseMs: 10 * 60 * 1000,
            nowMs: Date.parse(nowIso),
          },
          () => skillSteward.audit(config.dataDir),
        );
      } catch (err) {
        logger.warn({ err }, 'steward.skill_audit.stage_failed');
      }
    }

    try {
      // Always project Markdown after steward maintenance so export never lags SQLite.
      projector.syncIdentityDocs({
        displayName: loadCharacterState(db).character.display_name,
      });
      projector.exportMarkdownFiles(config.dataDir, new Date().toISOString(), userTz);
    } catch (err) {
      logger.warn({ err }, 'steward.projection.stage_failed');
    }

    try {
      const pruned = pruneStewardJobs(db, { nowMs: Date.parse(nowIso) });
      if (pruned > 0) changed = true;
    } catch (err) {
      logger.warn({ err }, 'steward.jobs.prune_failed');
    }

    if (changed) {
      wsHub.flushPendingEvents();
    }
    logger.info({ report, dream }, 'steward.hourly_cycle.completed');
  };

  systemTimer.register({
    name: 'ws.ping',
    intervalMs: 25_000,
    run: () => {
      wsHub.pingAll();
    },
  });
  systemTimer.register({
    name: 'routine.tick',
    intervalMs: 2_000,
    run: () => {
      try {
        const ticks = scheduler.tickDueRoutines({ threadId: 'thread_main' });
        if (ticks.length > 0) {
          wsHub.flushPendingEvents();
          triggerRunDrain();
        }
      } catch (err) {
        // Never let a single malformed/dangling routine row take down the server; the data
        // integrity fix is enforced at thread deletion and backup restore, this is defense-in-depth.
        logger.warn({ err }, 'scheduler.tick_failed');
      }
    },
  });
  systemTimer.register({
    name: 'maintenance',
    intervalMs: 10_000,
    run: () => {
      runMaintenanceCycle();
    },
  });
  systemTimer.register({
    name: 'steward.hourly_cycle',
    intervalMs: 60 * 60 * 1000,
    run: async () => {
      await runStewardHourlyCycle();
    },
  });
  systemTimer.register({
    name: 'steward.heartbeat',
    intervalMs: 60 * 60 * 1000,
    schedule: (nowMs) => nextHeartbeatSchedulerDueMs(db, nowMs),
    run: async (nowMs) => {
      const result = await runHeartbeatWake({
        db,
        gateway,
        gate: attentionGate,
        dataDir: config.dataDir,
        nowMs,
      });
      if (result.surface_target === 'capsule' || result.surface_target === 'digest') {
        wsHub.flushPendingEvents();
      }
    },
  });
  systemTimer.start();

  logger.info(
    { host: config.host, port: config.port, env: config.nodeEnv },
    'ailora.core.listening',
  );

  let stopPromise: Promise<void> | null = null;
  runtimeHandle = {
    host: config.host,
    port: config.port,
    ready: serverReady,
    stop() {
      if (stopPromise) return stopPromise;
      stopPromise = (async () => {
        // Stop accepting new HTTP/WS connections immediately so requests cannot race teardown.
        wsHub.closeAll();
        closeWebSockets();
        const httpClosePromise = new Promise<void>((resolveClose) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            resolveClose();
          };
          const httpServer = server as unknown as {
            closeIdleConnections?: () => void;
            closeAllConnections?: () => void;
          };
          const forceCloseTimer = setTimeout(() => {
            try {
              httpServer.closeAllConnections?.();
            } catch {
              // ignore
            }
            finish();
          }, 4_000);
          forceCloseTimer.unref?.();
          server.close(() => {
            clearTimeout(forceCloseTimer);
            finish();
          });
          try {
            httpServer.closeIdleConnections?.();
          } catch {
            // ignore
          }
        });
        await inboxCoordinator?.shutdown();
        await hostAgentLogin.shutdown();
        await hostAgentInstaller.shutdown();
        await sameHostRunner.shutdown();
        await runnerRegistry.shutdown();
        sandboxStatusProbe.stop();
        litestreamStatusProbe.stop();
        systemTimer.stop();
        await Promise.race([
          steward.flushPendingExtractions().catch(() => undefined),
          new Promise<void>((resolveWait) => {
            const t = setTimeout(resolveWait, 1_500);
            t.unref?.();
          }),
        ]);
        steward.dispose();
        if (memoryExportTimer) clearTimeout(memoryExportTimer);
        unsubscribeClaims();
        await browserSessionManager.shutdown();
        await mcpManager.shutdown();
        await voiceService.shutdown();
        await localExecClient?.shutdown();
        await httpClosePromise;
        try {
          db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        } catch {
          // Best-effort WAL flush before close.
        }
        vault.lock();
        redactor.clearSecrets();
        db.close();
      })();
      return stopPromise;
    },
  };
  return runtimeHandle;
}

// Execute server entrypoint directly only when launched as CLI process (skip during library imports).
const invokedPath = process.argv[1] ?? '';
if (invokedPath.endsWith('main.js') || invokedPath.endsWith('main.ts')) {
  const handle = startAiloraServer();
  const shutdown = () => {
    void handle.stop().finally(() => process.exit(0));
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
