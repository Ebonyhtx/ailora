import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { loadServerConfig, type ServerConfig } from './config/env.js';
import { prepareSandboxWorkspaceDir, sandboxShellCommand } from './config/workspace-fs.js';
import { appendEventLog, openAiloraDatabase, runMigrations, withImmediateTx } from './db/index.js';
import { SealedVault, SecretRedactor } from './vault/index.js';
import { ApprovalGate, ConnectorPolicyStore, PreapprovalStore } from './approval/index.js';
import {
  GitHubConnector,
  HostHttpConnector,
  McpRuntimeManager,
  SandboxBrokerClient,
  wrapUntrustedExternalContent,
} from './capabilities/index.js';
import { ModelGateway, type TierCatalog } from './llm/index.js';
import {
  BrowserBroker,
  BuiltInRunWorker,
  RoutineScheduler,
  RunStore,
  createSqliteFallbackDeskBridge,
  enforceWatchdogFindings,
  inspectActiveRunsReadOnly,
} from './orchestrator/index.js';
import {
  AttentionTriageEngine,
  EvolutionSteward,
  HandoffStore,
  IdentityAndMarkdownProjector,
  MemorySteward,
  SkillSteward,
  applyCustomAvatarPack,
  createTrashExpiryReminders,
  restoreDefaultCompanionAvatar,
  runMemoryDreaming,
  runNightlyHousekeeping,
} from './steward/index.js';
import { WatchObserver } from './watch/index.js';
import {
  AuthAndPairingService,
  DualModeTurnRouter,
  RealtimeWsHub,
  createAiloraLogger,
  createBrowserCardCallbacks,
  createInteractionApp,
  type CapabilityBridge,
} from './interaction/index.js';
import type { RunControlFn } from './interaction/tools.js';
import {
  BuiltinGeneralWorkerAdapter,
  WorkerRegistry,
  createDefaultExternalAdapters,
  type WorkerDeskBridge,
} from './worker/index.js';

export interface BrainRuntimeHandle {
  readonly port: number;
  readonly host: string;
  stop(): Promise<void>;
}

/**
 * Boots the complete Ailora Single-Brain server (`ailora-core`) binding HTTP + WS + timers.
 */
export function startAiloraServer(
  customConfig?: ServerConfig,
  customCatalog?: TierCatalog,
): BrainRuntimeHandle {
  const config = customConfig ?? loadServerConfig();
  mkdirSync(config.dataDir, { recursive: true });

  const db = openAiloraDatabase({ dbPath: join(config.dataDir, 'data', 'ailora.db') });
  runMigrations(db);

  const redactor = new SecretRedactor();
  const logger = createAiloraLogger({
    level: config.logLevel,
    logDir: join(config.dataDir, 'logs'),
    redactValue: (val) => redactor.redactValue(val),
  });

  const vaultDir = join(config.dataDir, 'vault');
  mkdirSync(vaultDir, { recursive: true });
  const vault = new SealedVault(join(vaultDir, 'vault.enc'), redactor);
  let resolvedMasterKey = config.masterKey;
  if (!resolvedMasterKey) {
    const localSealPath = join(vaultDir, '.local-seal.key');
    if (existsSync(localSealPath)) {
      resolvedMasterKey = readFileSync(localSealPath, 'utf8').trim();
    } else {
      resolvedMasterKey = randomBytes(32).toString('hex');
      writeFileSync(localSealPath, `${resolvedMasterKey}\n`, { encoding: 'utf8', mode: 0o600 });
    }
  }
  vault.unlockOrCreate(resolvedMasterKey);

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
    redactor,
  });
  const runStore = new RunStore(db);
  const steward = new MemorySteward(db, gateway);
  const projector = new IdentityAndMarkdownProjector(db, steward);
  const triage = new AttentionTriageEngine(db, { dataDir: config.dataDir });
  const handoffStore = new HandoffStore(db);
  const skillSteward = new SkillSteward(db);
  const evolutionSteward = new EvolutionSteward(db);
  try {
    runNightlyHousekeeping({ db, dataDir: config.dataDir });
  } catch (err) {
    logger.warn({ err }, 'housekeeping.startup_failed');
  }
  projector.syncIdentityDocs();
  try {
    projector.exportMarkdownFiles(config.dataDir);
  } catch (err) {
    logger.warn({ err }, 'projector.startup_export_failed');
  }

  const auth = new AuthAndPairingService(db);
  const wsHub = new RealtimeWsHub(db);
  const scheduler = new RoutineScheduler(db, runStore);
  const watchObserver = new WatchObserver(db, { gateway });

  let runWorker: BuiltInRunWorker | null = null;
  const triggerRunDrain = () => {
    setImmediate(() => {
      void runWorker
        ?.drainQueuedRuns(3)
        .then((drained) => {
          if (drained > 0) {
            try {
              triage.reconcileRunCompletion();
              wsHub.flushPendingEvents();
            } catch (err) {
              logger.warn({ err }, 'triage.reconcile_failed');
            }
          }
        })
        .catch((err) => logger.warn({ err }, 'run_worker.drain_failed'));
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
  const sandboxClient =
    config.sandboxBrokerUrl && config.brokerSecret
      ? new SandboxBrokerClient({
          baseUrl: config.sandboxBrokerUrl,
          brokerSecret: config.brokerSecret,
          approvalGate,
          preapprovalStore,
        })
      : null;
  const mcpManager = new McpRuntimeManager({
    db,
    dataDir: config.dataDir,
    vault,
    approvalGate,
    preapprovalStore,
    allowPrivateHosts: config.allowPrivateEgressHosts,
    ...(sandboxClient ? { sandboxClient } : {}),
  });

  const browserBroker = new BrowserBroker({
    db,
    dataDir: config.dataDir,
    approvalGate,
    preapprovalStore,
    connectorPolicy,
    ...(sandboxClient ? { sandboxClient } : {}),
    ...(config.browserCdpUrl ? { cdpUrl: config.browserCdpUrl } : {}),
    liveCards: createBrowserCardCallbacks(db, () => wsHub.flushPendingEvents()),
  });
  try {
    const bootIso = new Date().toISOString();
    db.prepare(
      "UPDATE browser_sessions SET state = 'closed', pause_reason = NULL, ended_at = ?, end_reason = 'restart', updated_at = ? WHERE state != 'closed'",
    ).run(bootIso, bootIso);
  } catch (err) {
    logger.warn({ err }, 'browser.startup_recovery_failed');
  }

  const workerRegistry = new WorkerRegistry();
  workerRegistry.register(new BuiltinGeneralWorkerAdapter());
  for (const extAdapter of createDefaultExternalAdapters()) {
    workerRegistry.register(extAdapter);
  }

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
    emitInteractionCard: (input) => {
      const msgId = `msg_${randomUUID()}`;
      const cardId = `crd_${randomUUID().slice(0, 12)}`;
      const nowIso = new Date().toISOString();
      const payload = {
        id: msgId,
        card_id: cardId,
        kind: input.cardKind === 'question' ? 'choice' : input.cardKind,
        card_kind: input.cardKind,
        title: input.title ?? input.questions[0]?.prompt ?? '轻声确认',
        questions: input.questions,
        status: 'pending',
      };
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO interaction_cards (
             id, thread_id, message_id, run_id, card_kind, title, questions_json,
             status, blocks_presence, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
        ).run(
          cardId,
          input.threadId,
          msgId,
          input.runId ?? null,
          input.cardKind,
          payload.title,
          JSON.stringify(input.questions),
          input.blocksPresence ? 1 : 0,
          nowIso,
          nowIso,
        );
        db.prepare(
          `INSERT INTO messages (
             id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at
           ) VALUES (?, ?, 'card', ?, NULL, ?, 1, ?)`,
        ).run(msgId, input.threadId, JSON.stringify(payload), input.runId ?? null, nowIso);
        appendEventLog(db, {
          eventType: 'card.updated',
          entityType: 'card',
          entityId: cardId,
          payload: { card_id: cardId, message_id: msgId, thread_id: input.threadId },
          createdAt: nowIso,
        });
      });
      return { cardId, messageId: msgId };
    },
    flushEvents: () => {
      wsHub.flushPendingEvents();
    },
  };

  runWorker = new BuiltInRunWorker(
    db,
    runStore,
    gateway,
    () => {
      wsHub.flushPendingEvents();
    },
    {
      dataDir: config.dataDir,
      approvalGate,
      preapprovalStore,
      httpConnector,
      githubConnector,
      sandboxClient,
      sandboxImage: config.sandboxImage,
      mcpManager,
      browserBroker,
      deskBridge: workerDeskBridge,
      watchObserver,
      workerRegistry,
      onSlotAvailable: triggerRunDrain,
      onBeforePostRunReply: ({ run, summary, isRoutine, status, acceptancePassed }) => {
        try {
          const { envelope } = handoffStore.createForRun({
            runId: run.id,
            parentRunId: run.parent_run_id,
            threadId: run.thread_id,
            goal: run.title || summary.slice(0, 80),
            status,
            summaryMd: summary,
            acceptance:
              acceptancePassed === undefined ? 'unknown' : acceptancePassed ? 'passed' : 'failed',
          });
          const decision = handoffStore.decideDelivery(envelope, {
            isRoutine,
            userRequested: run.sop_id === 'sop.reminder.deliver',
            gate: triage.attentionGate,
          });
          if (decision.deliverToChat && decision.deliveryStatus === 'pending') {
            handoffStore.markDelivered(decision.envelope.id);
          }
          return { deliverToChat: decision.deliverToChat };
        } catch (err) {
          logger.warn({ err }, 'run_worker.handoff_gate_failed');
          return { deliverToChat: !isRoutine };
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
        const bounded = text.slice(0, maxChars);
        return {
          ok: res.status >= 200 && res.status < 400,
          status: res.status,
          finalUrl: res.finalUrl,
          ...(title ? { title } : {}),
          truncated: text.length > maxChars || res.truncated,
          content: wrapUntrustedExternalContent(res.finalUrl, bounded),
        };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Unable to fetch web page',
        };
      }
    },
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

  const runControl: RunControlFn = (input) => {
    const existing = runStore.getRunById(input.runId);
    if (!existing) return { ok: false, error: 'Task no longer exists.' };
    if (!runWorker) return { ok: false, error: 'Run worker is not initialized yet.' };
    const pool = runWorker.getPool();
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
      return { ok: true, status: paused.status };
    }
    if (existing.status === 'running' || existing.status === 'queued') {
      return { ok: true, status: existing.status };
    }
    if (existing.status !== 'paused') {
      return {
        ok: false,
        error: `Task is ${existing.status} and cannot be resumed.`,
      };
    }
    const resumed = pool.resumeRun(existing.id, 'user_resumed');
    triggerRunDrain();
    return { ok: true, status: resumed.status };
  };

  const router = new DualModeTurnRouter(db, runStore, steward, gateway, wsHub, triggerRunDrain, {
    dataDir: config.dataDir,
    projector,
    capabilityBridge,
    legacySemanticRouter: config.legacySemanticRouter,
    runControl,
  });

  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const staticCandidates = [
    config.publicDir,
    resolve(moduleDir, '..', 'public'),
    resolve(moduleDir, '..', '..', 'web', 'dist'),
  ].filter((p): p is string => Boolean(p));
  const resolvedStaticDir = staticCandidates.find((dir) => existsSync(join(dir, 'index.html')));

  let runtimeHandle: BrainRuntimeHandle | null = null;
  const { app, injectWebSocket } = createInteractionApp({
    db,
    auth,
    wsHub,
    router,
    runStore,
    approvalGate,
    steward,
    projector,
    triage,
    gateway,
    logger,
    secureCookies: config.nodeEnv === 'production',
    dataDir: config.dataDir,
    staticDir: resolvedStaticDir,
    scheduler,
    browserBroker,
    connectorPolicy,
    preapprovalStore,
    sandboxReady: Boolean(sandboxClient),
    mcpInspect: (serverId) => mcpManager.listServerTools(serverId),
    mcpOAuthStart: (serverId, redirectUri) => mcpManager.startOAuth(serverId, redirectUri),
    mcpOAuthComplete: (serverId, input) => mcpManager.completeOAuth(serverId, input),
    onRunSpawned: triggerRunDrain,
    runControl,
    onApprovalDecided: triggerRunDrain,
    onDrain: () => {
      setImmediate(() => {
        void runtimeHandle?.stop();
      });
    },
  });

  const server = serve({
    fetch: app.fetch,
    port: config.port,
    hostname: config.host,
  });
  injectWebSocket(server);

  const pingInterval = setInterval(() => {
    wsHub.pingAll();
  }, 25_000);
  pingInterval.unref?.();

  const routineInterval = setInterval(() => {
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
  }, 2_000);
  routineInterval.unref?.();

  const maintenanceInterval = setInterval(() => {
    const expiredCount = approvalGate.expireStaleApprovals();
    const findings = inspectActiveRunsReadOnly(db);
    const transitioned = enforceWatchdogFindings(runStore, findings);
    const watchNew = watchObserver.inspectAll();
    if (expiredCount > 0 || transitioned > 0 || watchNew.length > 0) {
      wsHub.flushPendingEvents();
    }
    triggerRunDrain();
  }, 10_000);
  maintenanceInterval.unref?.();

  const housekeepingInterval = setInterval(
    async () => {
      try {
        const report = runNightlyHousekeeping({ db, dataDir: config.dataDir });
        const todayDate = new Date().toISOString().slice(0, 10);
        const lastRemRow = db
          .prepare("SELECT value FROM system_meta WHERE key = 'last_rem_dream_date'")
          .get() as { value: string } | undefined;
        const shouldRunRem = !lastRemRow || lastRemRow.value !== todayDate;
        const dream = await runMemoryDreaming({
          db,
          dataDir: config.dataDir,
          gateway,
          mode: shouldRunRem ? 'rem' : 'light',
        });
        if (shouldRunRem && dream.status === 'completed') {
          withImmediateTx(db, () => {
            db.prepare(
              `INSERT INTO system_meta (key, value, updated_at)
               VALUES ('last_rem_dream_date', ?, ?)
               ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
            ).run(todayDate, new Date().toISOString());
          });
        }
        const reminders = createTrashExpiryReminders({
          db,
          gate: triage.attentionGate,
          threadId: 'thread_main',
        });
        skillSteward.audit(config.dataDir);
        evolutionSteward.scanFailures();
        if (
          report.expiredClaims > 0 ||
          report.prunedNoiseClaims > 0 ||
          report.deduplicatedClaims > 0 ||
          report.demotedCoreClaims > 0 ||
          report.scrubbedLegacyMessages > 0 ||
          dream.prunedCount > 0 ||
          dream.promotedCount > 0 ||
          dream.alignmentWritten ||
          reminders.some((r) => r.created)
        ) {
          projector.syncIdentityDocs();
          projector.exportMarkdownFiles(config.dataDir);
          wsHub.flushPendingEvents();
        }
        logger.info({ report, dream }, 'steward.housekeeping.completed');
      } catch (err) {
        logger.warn({ err }, 'steward.housekeeping.failed');
      }
    },
    60 * 60 * 1000,
  );
  housekeepingInterval.unref?.();

  logger.info(
    { host: config.host, port: config.port, env: config.nodeEnv },
    'ailora.core.listening',
  );

  runtimeHandle = {
    host: config.host,
    port: config.port,
    async stop() {
      clearInterval(pingInterval);
      clearInterval(routineInterval);
      clearInterval(maintenanceInterval);
      clearInterval(housekeepingInterval);
      await Promise.all(
        browserBroker
          .listSessions(true)
          .map((session) =>
            browserBroker.closeSession(session.id, 'shutdown', 'system').catch(() => undefined),
          ),
      );
      await new Promise<void>((resolve) => server.close(() => resolve()));
      vault.lock();
      redactor.clearSecrets();
      db.close();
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
