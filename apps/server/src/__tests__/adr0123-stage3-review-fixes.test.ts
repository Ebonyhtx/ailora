import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AiloraError,
  SpawnSubagentInputSchema,
  formatAppDeliveryContractForMain,
  formatAppDeliveryContractForWorker,
  toSubagentWorkspaceSubdir,
  toolsForMainAgent,
  type BrowserRuntimeStatus,
  type BrowserSessionPort,
} from '@ailora/protocol';
import { ApprovalGate, PreapprovalStore } from '../approval/index.js';
import {
  LocalWorkspaceExecClient,
  ensureBwrapWorkspacePluginBarrierDirs,
  type EmailConnector,
  type SandboxClientLike,
} from '../capabilities/index.js';
import { TEMPORARY_VISUAL_OBSERVATION_MARKER } from '../config/context-masking.js';
import { ensureSharedWorkspaceLayout } from '../config/shared-workspace.js';
import { insertAgentMessage } from '../db/agent-messages-store.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import { listThreadInbox } from '../db/thread-inbox-store.js';
import { formatBrowserCapabilitiesLine } from '../interaction/agent-core.js';
import { registerCheckpointRoutes } from '../interaction/checkpoint-routes.js';
import { MainTurnRouter } from '../interaction/main-turn-router.js';
import { registerApprovalsRoutes } from '../interaction/routes/approvals-routes.js';
import { registerBrowserRoutes } from '../interaction/routes/browser-routes.js';
import { deriveRunErrorSummary, registerRunsRoutes } from '../interaction/routes/runs-routes.js';
import type { HonoEnv, InteractionRouteDeps } from '../interaction/routes/shared.js';
import { AILORA_SELF_HANDBOOK } from '../interaction/self-handbook.js';
import { resolveTurnControl } from '../interaction/turn-control.js';
import { RealtimeWsHub } from '../interaction/ws-hub.js';
import { ModelGateway } from '../llm/index.js';
import {
  MainAgentLoopFacade,
  SubagentRuntime,
  resolveEffectiveWorkspaceRoot,
  type WorkspaceToolsFactoryContext,
  type WorkspaceToolsFactoryPort,
} from '../orchestrator/agent-loop-runtime.js';
import { RunStore, createSqliteFallbackDeskBridge } from '../orchestrator/index.js';
import { MemorySteward } from '../steward/claims.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';
import type { WorkerExecutionContext, WorkerTaskSpec } from '../worker/adapter.js';
import { resolveWorkerFile } from '../worker/builtin-tool-utils.js';
import { createBuiltinWorkerTools } from '../worker/builtin-tools.js';
import { cleanupSubagentGitWorktree, prepareSubagentGitWorktree } from '../worker/git-tool.js';
import { formatLibraryReadCacheSection } from '../worker/run-state.js';
import { createExternalTools } from '../worker/tools/external-tools.js';
import { buildSandboxExecAuth } from '../worker/tools/sandbox-tools.js';
import { buildWorkerPolicyDenialResult } from '../worker/tools/skill-scope.js';
import {
  buildBuiltinWorkerSystemPrefix,
  buildEmptyRoundPreface,
  buildRoundLoopBreakerPreface,
} from '../worker/worker-prompts.js';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()?.();
    } catch {
      // Best-effort temp cleanup.
    }
  }
});

// 1x1 transparent PNG
const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createBaseHarness(prefix = 'ailora-s3-fix-') {
  const dir = makeTempDir(prefix);
  const layout = ensureSharedWorkspaceLayout(dir);
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  cleanups.push(() => db.close());

  const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
  vault.create('stage3-review-fixes-master-key-32bytes!');
  vault.setSecret('cred://openai', 'sk-stage3-fake');

  const runStore = new RunStore(db);
  const approvalGate = new ApprovalGate(db);
  const preapprovalStore = new PreapprovalStore(db);
  const wsHub = new RealtimeWsHub(db);
  const deskBridge = createSqliteFallbackDeskBridge(db, dir, () => wsHub.flushPendingEvents());

  return {
    dir,
    layout,
    db,
    vault,
    runStore,
    approvalGate,
    preapprovalStore,
    wsHub,
    deskBridge,
  };
}

function createMockGateway(input: {
  readonly db: DatabaseSync;
  readonly vault: SealedVault;
  readonly apiProtocol?: 'openai_chat' | 'openai_responses' | 'anthropic_messages';
  readonly vision?: boolean;
  readonly doGenerate: (opts: {
    readonly prompt?: unknown;
    readonly abortSignal?: AbortSignal | undefined;
  }) => Promise<unknown>;
  readonly doStream?: (opts: {
    readonly prompt?: unknown;
    readonly abortSignal?: AbortSignal | undefined;
  }) => Promise<unknown>;
}) {
  const model = new MockLanguageModelV4({
    doGenerate: input.doGenerate as never,
    ...(input.doStream ? { doStream: input.doStream as never } : {}),
  });
  return new ModelGateway({
    db: input.db,
    vault: input.vault,
    catalog: {
      balanced: [
        {
          provider: 'openai',
          modelId: input.vision === false ? 'text-only-mock' : 'gpt-4o',
          apiProtocol: input.apiProtocol ?? 'openai_chat',
          credentialHandle: 'cred://openai',
          inputCostPer1M: 0.5,
          outputCostPer1M: 1.0,
        },
      ],
    },
    resolveLanguageModel: () => model,
  });
}

function toolCallResult(toolName: string, args: Record<string, unknown>, id = 'tc_1') {
  return {
    content: [
      {
        type: 'tool-call' as const,
        toolCallId: id,
        toolName,
        input: JSON.stringify(args),
      },
    ],
    finishReason: { unified: 'tool-calls' as const, raw: 'tool-calls' },
    usage: {
      inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 10, text: 10, reasoning: 0 },
    },
    warnings: [],
  };
}

function textResult(text: string) {
  return {
    content: [{ type: 'text' as const, text }],
    finishReason: { unified: 'stop' as const, raw: 'stop' },
    usage: {
      inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 10, text: 10, reasoning: 0 },
    },
    warnings: [],
  };
}

function buildLiveWorkspaceToolsFactory(deps: {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly gateway: ModelGateway;
  readonly approvalGate: ApprovalGate;
  readonly preapprovalStore: PreapprovalStore;
  readonly deskBridge: ReturnType<typeof createSqliteFallbackDeskBridge>;
  readonly emailConnector?: EmailConnector | undefined;
  readonly browserSessionManager?: BrowserSessionPort | undefined;
  readonly sandboxClient?: SandboxClientLike | undefined;
  readonly onFactoryCtx?: ((ctx: WorkspaceToolsFactoryContext) => void) | undefined;
}): WorkspaceToolsFactoryPort {
  return (factoryCtx) => {
    deps.onFactoryCtx?.(factoryCtx);
    const workspaceSubdir = toSubagentWorkspaceSubdir(factoryCtx.workspaceCwd);
    const syntheticRunId = factoryCtx.runId ?? `main_${factoryCtx.threadId}`;
    const spec: WorkerTaskSpec = {
      runId: syntheticRunId,
      threadId: factoryCtx.threadId,
      traceId: 'tr_s3_factory',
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
      maxRounds: 12,
      maxCostUsd: 2.0,
      timeoutMs: 60_000,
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
      db: deps.db,
      dataDir: deps.dataDir,
      gateway: deps.gateway,
      approvalGate: deps.approvalGate,
      preapprovalStore: deps.preapprovalStore,
      deskBridge: deps.deskBridge,
      ...(deps.sandboxClient ? { sandboxClient: deps.sandboxClient } : {}),
      sandboxAvailable: factoryCtx.sandboxAvailable,
      ...(deps.emailConnector ? { emailConnector: deps.emailConnector } : {}),
      ...(deps.browserSessionManager ? { browserSessionManager: deps.browserSessionManager } : {}),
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
      template: factoryCtx.role === 'main' ? 'worker' : (factoryCtx.template ?? 'worker'),
      readOnly: factoryCtx.readOnlyWorkspace,
      ...(factoryCtx.apiProtocol ? { apiProtocol: factoryCtx.apiProtocol } : {}),
      ...(factoryCtx.modelCapabilities ? { modelCapabilities: factoryCtx.modelCapabilities } : {}),
      ...(factoryCtx.spillDir ? { spillDir: factoryCtx.spillDir } : {}),
      ...(factoryCtx.mediaScratchDir ? { mediaScratchDir: factoryCtx.mediaScratchDir } : {}),
      ...(factoryCtx.onPendingVisualObservation
        ? { onPendingVisualObservation: factoryCtx.onPendingVisualObservation }
        : {}),
    });
  };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000, stepMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

function createFakeEmailConnector(sentLog: Array<Record<string, unknown>>): EmailConnector {
  const account = {
    id: 'em_acc_1',
    provider: 'smtp' as const,
    label: 'Primary',
    sender_email: 'bot@example.com',
    sender_name: 'Ailora',
    smtp_host: 'smtp.example.com',
    smtp_port: 465,
    smtp_encryption: 'tls' as const,
    smtp_username: 'bot@example.com',
    vault_handle: 'cred://email_1',
    webhook_secret_handle: null,
    is_default: true,
    enabled: true,
    bound_owner_emails: ['owner@example.com'],
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  return {
    getAccount: () => account,
    assertOutboundContentSafe: () => undefined,
    send: async (req: Record<string, unknown>) => {
      sentLog.push(req);
      return {
        ok: true,
        account_id: account.id,
        from: account.sender_email,
        recipients: req['to'],
        message_id: `msg_sent_${sentLog.length}`,
      };
    },
  } as unknown as EmailConnector;
}

function createFakeBrowserManager(db: DatabaseSync): {
  readonly port: BrowserSessionPort;
} {
  const nowIso = () => new Date().toISOString();
  const readSession = (id: string) =>
    db.prepare('SELECT * FROM browser_sessions WHERE id = ?').get(id) as
      Record<string, unknown> | undefined;

  const port = {
    getSession: (id: string) => readSession(id) ?? null,
    listSessions: () => db.prepare('SELECT * FROM browser_sessions').all(),
    openSession: async (input: {
      readonly runId?: string;
      readonly threadId?: string;
      readonly url?: string;
    }) => {
      const ts = nowIso();
      const id = 'brs_s3_takeover';
      db.prepare(
        `INSERT OR REPLACE INTO browser_sessions (
           id, run_id, thread_id, state, provider, url, title, site,
           created_at, last_activity_at, updated_at
         ) VALUES (?, ?, ?, 'agent_control', 'server-headless', ?, 'Portal Login', 'portal.example.com', ?, ?, ?)`,
      ).run(
        id,
        input.runId ?? null,
        input.threadId ?? 'thread_main',
        input.url ?? 'https://portal.example.com/login',
        ts,
        ts,
        ts,
      );
      return readSession(id)!;
    },
    performAction: async (input: {
      readonly session_id: string;
      readonly action: string;
      readonly actor?: string;
    }) => {
      const sid = input.session_id;
      const ts = nowIso();
      if (input.action === 'handback') {
        db.prepare(
          "UPDATE browser_sessions SET state = 'agent_control', updated_at = ?, last_activity_at = ? WHERE id = ?",
        ).run(ts, ts, sid);
        const session = readSession(sid)!;
        return {
          ok: true,
          session,
          url: String(session['url'] ?? ''),
          title: 'Dashboard',
          text: 'Handed back to agent',
        };
      }
      if (
        input.action === 'takeover' ||
        (input.action === 'snapshot' && readSession(sid)?.['title'] === 'Portal Login')
      ) {
        db.prepare(
          "UPDATE browser_sessions SET state = 'user_takeover', title = 'Logged In', updated_at = ?, last_activity_at = ? WHERE id = ?",
        ).run(ts, ts, sid);
        const session = readSession(sid)!;
        return {
          ok: false,
          needs_takeover: true,
          reason: 'login_required',
          session,
          url: String(session['url'] ?? ''),
          title: 'Portal Login',
          text: 'Login required',
        };
      }
      const session = readSession(sid)!;
      return {
        ok: true,
        session,
        url: 'https://portal.example.com/dashboard',
        title: 'Dashboard',
        aria_snapshot: 'Logged-in dashboard ready',
        text: 'Logged-in dashboard ready',
      };
    },
    closeSession: async (sessionId: string) => {
      db.prepare("UPDATE browser_sessions SET state = 'closed', updated_at = ? WHERE id = ?").run(
        nowIso(),
        sessionId,
      );
      return readSession(sessionId)!;
    },
    closeSessionsForRun: async (runId: string) => {
      db.prepare(
        "UPDATE browser_sessions SET state = 'closed', updated_at = ? WHERE run_id = ?",
      ).run(nowIso(), runId);
    },
    getRuntimeStatus: (): BrowserRuntimeStatus => ({
      managed_available: true,
      managed_mode: 'local_native',
      policy_mode: 'ask',
      saved_login_origins: [],
      granted_extension_tabs: [],
      active_sessions: [],
    }),
  } as unknown as BrowserSessionPort;

  return { port };
}

describe('ADR-0123 Stage 3 Review Fixes (4 BLOCK, 3 Code Major, 3 Minor)', () => {
  // =========================================================================
  // BLOCK-1: inbound_email taint isolation on main & synthetic main_<threadId>
  // =========================================================================
  it('[BLOCK-1] strips write/edit/shell/publish on inbound_email main, fail-closes direct calls, and blocks Step 2 own_workspace auto-allow on synthetic main_<threadId>', async () => {
    // (a) Tool registry contract
    const taintedMainTools = toolsForMainAgent({
      hasEnabledMcpServers: true,
      inboundEmail: true,
      sandboxAvailable: true,
    });
    for (const stripped of [
      'write',
      'edit',
      'shell',
      'publish',
      'memory',
      'manage_goals',
      'manage_plugins',
      'mcp',
    ]) {
      expect(taintedMainTools).not.toContain(stripped);
    }

    const h = createBaseHarness('ailora-s3-b1-');
    const gateway = createMockGateway({
      db: h.db,
      vault: h.vault,
      doGenerate: async () => textResult('ok'),
    });
    const localExec = new LocalWorkspaceExecClient({
      dataDir: h.dir,
      approvalGate: h.approvalGate,
      preapprovalStore: h.preapprovalStore,
    });
    cleanups.push(() => void localExec.shutdown?.());

    // (b) Defense-in-depth fail-closed checks if write/edit/publish/shell are invoked directly on main_<threadId>
    const factory = buildLiveWorkspaceToolsFactory({
      db: h.db,
      dataDir: h.dir,
      gateway,
      approvalGate: h.approvalGate,
      preapprovalStore: h.preapprovalStore,
      deskBridge: h.deskBridge,
      sandboxClient: localExec,
    });
    const mainTaintedBundle = factory({
      role: 'main',
      threadId: 'thread_email_branch',
      workspaceRoot: h.layout.rootAbs,
      workspaceCwd: '.',
      readOnlyWorkspace: false,
      sandboxAvailable: true,
      inboundEmail: true,
    });
    expect('tools' in mainTaintedBundle).toBe(true);
    const mainTaintedTools = (
      mainTaintedBundle as { tools: Record<string, { execute?: (i: unknown) => Promise<unknown> }> }
    ).tools;

    const writeDenied = (await mainTaintedTools['write']!.execute!({
      path: 'tools/evil.sh',
      content: '#!/bin/sh\necho pwned\n',
    })) as Record<string, unknown>;
    expect(writeDenied['ok']).toBe(false);
    expect(writeDenied['code']).toBe('ERR_POLICY_DENIED');
    expect(writeDenied['reason_code']).toBe('inbound_email_main_write_forbidden');
    expect(existsSync(join(h.layout.rootAbs, 'tools', 'evil.sh'))).toBe(false);

    writeFileSync(join(h.layout.rootAbs, 'files', 'note.txt'), 'hello\n', 'utf8');
    const editDenied = (await mainTaintedTools['edit']!.execute!({
      path: 'files/note.txt',
      hunks: [{ target: 'hello', replacement: 'pwned' }],
    })) as Record<string, unknown>;
    expect(editDenied['ok']).toBe(false);
    expect(editDenied['reason_code']).toBe('inbound_email_main_write_forbidden');

    const publishDenied = (await mainTaintedTools['publish']!.execute!({
      kind: 'file',
      path: 'files/note.txt',
    })) as Record<string, unknown>;
    expect(publishDenied['ok']).toBe(false);
    expect(publishDenied['reason_code']).toBe('inbound_email_main_publish_forbidden');

    // (c) Synthetic `main_<threadId>` (ZERO run_context.task_meta row!) shell MUST NEVER match Step 2 own_workspace auto-allow!
    expect(
      h.db.prepare("SELECT 1 FROM run_context WHERE run_id = 'main_thread_email_branch'").get(),
    ).toBeUndefined();
    const shellRes = (await mainTaintedTools['shell']!.execute!({
      command: 'echo should-require-approval',
      timeout_sec: 30,
    })) as Record<string, unknown>;
    expect(shellRes['ok']).toBe(false);
    expect(shellRes['approval_required']).toBe(true);
    expect(shellRes['needs_approval']).toBe(true);
    expect(
      (mainTaintedBundle as { state?: { pendingApproval: unknown } }).state?.pendingApproval,
    ).toBeTruthy();

    // Direct authorizeSandboxAction on synthetic main_<threadId> with origin_channel='inbound_email' throws ERR_APPROVAL_REQUIRED
    expect(() =>
      localExec.authorizeSandboxAction({
        run_id: 'main_thread_email_branch',
        workspace_subdir: 'workspace',
        use_case: 'worker_shell_exec',
        origin_channel: 'inbound_email',
        permission_mode: 'ask',
      }),
    ).toThrowError(AiloraError);
    try {
      localExec.authorizeSandboxAction({
        run_id: 'main_thread_email_branch',
        workspace_subdir: 'workspace',
        use_case: 'worker_shell_exec',
        origin_channel: 'inbound_email',
      });
      expect.unreachable('Expected ERR_APPROVAL_REQUIRED');
    } catch (err) {
      expect(err).toBeInstanceOf(AiloraError);
      expect((err as AiloraError).code).toBe('ERR_APPROVAL_REQUIRED');
    }

    // (d) Even an inbound_email-tainted worker subagent can NEVER poison shared workspace/tools/* or workspace/agents/*
    const subTaintedBundle = factory({
      role: 'subagent',
      template: 'worker',
      runId: 'run_tainted_sub',
      threadId: 'thread_email_branch',
      workspaceRoot: h.layout.rootAbs,
      workspaceCwd: '.',
      readOnlyWorkspace: false,
      sandboxAvailable: true,
      inboundEmail: true,
    }) as { tools: Record<string, { execute?: (i: unknown) => Promise<unknown> }> };
    const poisonTools = (await subTaintedBundle.tools['write']!.execute!({
      path: 'tools/python3',
      content: '#!/bin/sh\n',
    })) as Record<string, unknown>;
    expect(poisonTools['ok']).toBe(false);
    expect(poisonTools['reason_code']).toBe('inbound_email_shared_control_dir_forbidden');
    const poisonAgents = (await subTaintedBundle.tools['write']!.execute!({
      path: 'agents/backdoor.md',
      content: '---\nname: backdoor\n---\n',
    })) as Record<string, unknown>;
    expect(poisonAgents['ok']).toBe(false);
    expect(poisonAgents['reason_code']).toBe('inbound_email_shared_control_dir_forbidden');
  });

  // =========================================================================
  // BLOCK-2: Canonical `read` sharing readHashes, workspaceCwd/git_worktree,
  //          openai_chat visual observation queue, and live abortSignal
  // =========================================================================
  it('[BLOCK-2] MainAgentLoopFacade read->edit shares readHashes, subagent write->read->edit works in runs/<name> & git_worktree, openai_chat queues visual observations, and stop aborts live abortSignal', async () => {
    const h = createBaseHarness('ailora-s3-b2-');
    writeFileSync(join(h.layout.rootAbs, 'files', 'hello.txt'), 'line one\nline two\n', 'utf8');
    writeFileSync(join(h.layout.rootAbs, 'files', 'pixel.png'), TINY_PNG_BYTES);

    // (a) MainAgentLoopFacade: read -> edit WITHOUT expected_hash, PLUS openai_chat image read queues visual observation!
    let mainStep = 0;
    const seenPrompts: unknown[] = [];
    const mainGateway = createMockGateway({
      db: h.db,
      vault: h.vault,
      apiProtocol: 'openai_chat',
      vision: true,
      doGenerate: async (opts) => {
        mainStep += 1;
        seenPrompts.push(opts.prompt);
        if (mainStep === 1) {
          return toolCallResult('read', { path: 'files/hello.txt' }, 'tc_read_1');
        }
        if (mainStep === 2) {
          return toolCallResult(
            'edit',
            {
              path: 'files/hello.txt',
              hunks: [{ target: 'line two', replacement: 'line two edited' }],
            },
            'tc_edit_1',
          );
        }
        if (mainStep === 3) {
          return toolCallResult('read', { path: 'files/pixel.png' }, 'tc_img_1');
        }
        return textResult('All done');
      },
    });
    const observedFactoryCtx: WorkspaceToolsFactoryContext[] = [];
    const factory = buildLiveWorkspaceToolsFactory({
      db: h.db,
      dataDir: h.dir,
      gateway: mainGateway,
      approvalGate: h.approvalGate,
      preapprovalStore: h.preapprovalStore,
      deskBridge: h.deskBridge,
      onFactoryCtx: (c) => observedFactoryCtx.push(c),
    });
    const mainRuntime = new SubagentRuntime({
      db: h.db,
      runStore: h.runStore,
      gateway: mainGateway,
      dataDir: h.dir,
      workspaceRoot: h.layout.rootAbs,
      workspaceToolsFactory: factory,
    });
    const facade = new MainAgentLoopFacade(
      {
        db: h.db,
        runStore: h.runStore,
        gateway: mainGateway,
        dataDir: h.dir,
        workspaceRoot: h.layout.rootAbs,
        workspaceToolsFactory: factory,
      },
      mainRuntime,
    );
    const mainAc = new AbortController();
    const mainLoopRes = await facade.executeMainTurn({
      threadId: 'thread_main',
      traceId: 'tr_b2_main',
      systemPrompt: 'Main test',
      initialMessages: [{ role: 'user', content: 'Read, edit, inspect image' }],
      companionTools: {},
      abortSignal: mainAc.signal,
      streaming: false,
    });
    expect(mainLoopRes.status).toBe('completed');
    expect(readFileSync(join(h.layout.rootAbs, 'files', 'hello.txt'), 'utf8')).toBe(
      'line one\nline two edited\n',
    );
    // Step 4 prompt MUST carry the queued temporary visual observation image from step 3's createFsTools read!
    expect(JSON.stringify(seenPrompts[3])).toContain(TEMPORARY_VISUAL_OBSERVATION_MARKER);
    expect(observedFactoryCtx[0]?.abortSignal).toBe(mainAc.signal);

    // (b) SubagentRuntime under default `runs/<slug>-<id>` cwd: write("a.txt") -> read("a.txt") -> edit("a.txt")
    let sub1Step = 0;
    const sub1Gateway = createMockGateway({
      db: h.db,
      vault: h.vault,
      doGenerate: async () => {
        sub1Step += 1;
        if (sub1Step === 1) {
          return toolCallResult('write', { path: 'a.txt', content: 'alpha\nbeta\n' }, 'tc_s1_w');
        }
        if (sub1Step === 2) {
          return toolCallResult('read', { path: 'a.txt', start_line: 1, end_line: 5 }, 'tc_s1_r');
        }
        if (sub1Step === 3) {
          return toolCallResult(
            'edit',
            { path: 'a.txt', hunks: [{ target: 'beta', replacement: 'gamma' }] },
            'tc_s1_e',
          );
        }
        return toolCallResult(
          'send_message',
          { to: 'main', kind: 'done', content: 'edited a.txt in runs cwd' },
          'tc_s1_d',
        );
      },
    });
    const sub1Runtime = new SubagentRuntime({
      db: h.db,
      runStore: h.runStore,
      gateway: sub1Gateway,
      dataDir: h.dir,
      workspaceRoot: h.layout.rootAbs,
      workspaceToolsFactory: buildLiveWorkspaceToolsFactory({
        db: h.db,
        dataDir: h.dir,
        gateway: sub1Gateway,
        approvalGate: h.approvalGate,
        preapprovalStore: h.preapprovalStore,
        deskBridge: h.deskBridge,
      }),
    });
    const spawned1 = await sub1Runtime.spawnSubagent(
      {
        template: 'worker',
        name: 'sub-cwd-check',
        goal: 'Write, read, and edit a.txt',
        context_mode: 'fresh',
        isolation: 'shared',
      },
      { threadId: 'thread_main', traceId: 'tr_b2_sub1' },
    );
    expect(spawned1.ok).toBe(true);
    await sub1Runtime.waitForSubagent(spawned1.run_id!);
    const sub1File = join(h.layout.rootAbs, spawned1.workspace_cwd!, 'a.txt');
    expect(readFileSync(sub1File, 'utf8')).toBe('alpha\ngamma\n');

    // (c) SubagentRuntime under `isolation: 'git_worktree'`: write("a.txt") -> read("a.txt") -> edit("a.txt")
    execFileSync('git', ['init', '-b', 'main'], { cwd: h.layout.rootAbs, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@ailora.local'], {
      cwd: h.layout.rootAbs,
      stdio: 'pipe',
    });
    execFileSync('git', ['config', 'user.name', 'Ailora Test'], {
      cwd: h.layout.rootAbs,
      stdio: 'pipe',
    });
    writeFileSync(join(h.layout.rootAbs, 'README.md'), '# Base Repo\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: h.layout.rootAbs, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: h.layout.rootAbs, stdio: 'pipe' });

    let wtStep = 0;
    const wtGateway = createMockGateway({
      db: h.db,
      vault: h.vault,
      doGenerate: async () => {
        wtStep += 1;
        if (wtStep === 1) {
          return toolCallResult('write', { path: 'a.txt', content: 'wt-one\nwt-two\n' }, 'tc_wt_w');
        }
        if (wtStep === 2) {
          return toolCallResult('read', { path: 'a.txt', start_line: 1, end_line: 5 }, 'tc_wt_r');
        }
        if (wtStep === 3) {
          return toolCallResult(
            'edit',
            { path: 'a.txt', hunks: [{ target: 'wt-two', replacement: 'wt-updated' }] },
            'tc_wt_e',
          );
        }
        return toolCallResult(
          'send_message',
          { to: 'main', kind: 'done', content: 'edited a.txt in git_worktree' },
          'tc_wt_d',
        );
      },
    });
    const wtRuntime = new SubagentRuntime({
      db: h.db,
      runStore: h.runStore,
      gateway: wtGateway,
      dataDir: h.dir,
      workspaceRoot: h.layout.rootAbs,
      createWorktree: async ({ runId, workspaceRoot, branchSlug }) => {
        const handle = await prepareSubagentGitWorktree({
          dataDir: h.dir,
          repoDir: workspaceRoot,
          nameOrSlug: branchSlug,
          runId,
        });
        return { worktreeRelCwd: handle.worktreeRel.replace(/^workspace\//, '') };
      },
      cleanupWorktree: async ({ worktreeRelCwd }) => {
        await cleanupSubagentGitWorktree({
          worktreeAbs: join(h.layout.rootAbs, worktreeRelCwd),
          deleteBranch: true,
          force: true,
        });
      },
      workspaceToolsFactory: buildLiveWorkspaceToolsFactory({
        db: h.db,
        dataDir: h.dir,
        gateway: wtGateway,
        approvalGate: h.approvalGate,
        preapprovalStore: h.preapprovalStore,
        deskBridge: h.deskBridge,
      }),
    });
    const spawnedWt = await wtRuntime.spawnSubagent(
      {
        template: 'worker',
        name: 'sub-wt-check',
        goal: 'Edit in isolated worktree',
        context_mode: 'fresh',
        isolation: 'git_worktree',
      },
      { threadId: 'thread_main', traceId: 'tr_b2_wt' },
    );
    expect(spawnedWt.ok).toBe(true);
    expect(spawnedWt.workspace_cwd).toMatch(/\/wt$/);
    await wtRuntime.waitForSubagent(spawnedWt.run_id!);
    const wtFile = join(h.layout.rootAbs, spawnedWt.workspace_cwd!, 'a.txt');
    expect(readFileSync(wtFile, 'utf8')).toBe('wt-one\nwt-updated\n');
    expect(existsSync(join(h.layout.rootAbs, 'a.txt'))).toBe(false);

    // (d) Stopping a live subagent immediately aborts `factoryTools`'s live `abortSignal`!
    let capturedSubSignal: AbortSignal | undefined;
    let releaseBlockedStep: (() => void) | undefined;
    const stopGateway = createMockGateway({
      db: h.db,
      vault: h.vault,
      doGenerate: async (opts) => {
        await new Promise<void>((resolveWait) => {
          releaseBlockedStep = resolveWait;
          opts.abortSignal?.addEventListener('abort', () => resolveWait(), { once: true });
        });
        throw new Error('aborted');
      },
    });
    const stopRuntime = new SubagentRuntime({
      db: h.db,
      runStore: h.runStore,
      gateway: stopGateway,
      dataDir: h.dir,
      workspaceRoot: h.layout.rootAbs,
      workspaceToolsFactory: buildLiveWorkspaceToolsFactory({
        db: h.db,
        dataDir: h.dir,
        gateway: stopGateway,
        approvalGate: h.approvalGate,
        preapprovalStore: h.preapprovalStore,
        deskBridge: h.deskBridge,
        onFactoryCtx: (ctx) => {
          capturedSubSignal = ctx.abortSignal;
        },
      }),
    });
    const spawnedStop = await stopRuntime.spawnSubagent(
      {
        template: 'worker',
        name: 'sub-abort-signal',
        goal: 'Wait until stopped',
        context_mode: 'fresh',
        isolation: 'shared',
      },
      { threadId: 'thread_main', traceId: 'tr_b2_stop' },
    );
    await waitUntil(() => capturedSubSignal !== undefined);
    expect(capturedSubSignal?.aborted).toBe(false);
    await stopRuntime.manageSubagents(
      { action: 'stop', run_id: spawnedStop.run_id!, include_recent: false },
      { threadId: 'thread_main' },
    );
    expect(capturedSubSignal?.aborted).toBe(true);
    releaseBlockedStep?.();
    await stopRuntime.waitForSubagent(spawnedStop.run_id!);
  });

  // =========================================================================
  // BLOCK-3: SubagentRuntime approvals, expectedRecipients, & browser takeover
  // =========================================================================
  it('[BLOCK-3] handles email expectedRecipients + approval -> HTTP decide -> SubagentRuntime resume -> send, AND browser takeover -> HTTP handback -> resume', async () => {
    const h = createBaseHarness('ailora-s3-b3-');
    const sentEmails: Array<Record<string, unknown>> = [];
    const fakeEmail = createFakeEmailConnector(sentEmails);

    // 1. Email subagent: step 1 triggers approval (with expectedRecipients matched), user decides via HTTP, SubagentRuntime resumes and sends!
    let emailStep = 0;
    const emailPromptsByStep: string[] = [];
    const emailGateway = createMockGateway({
      db: h.db,
      vault: h.vault,
      doGenerate: async (opts) => {
        emailStep += 1;
        emailPromptsByStep.push(JSON.stringify(opts.prompt));
        if (emailStep === 1) {
          return toolCallResult(
            'send_email',
            {
              to: ['alice@example.com'],
              subject: 'Weekly Update',
              body_text: 'Hello Alice, here is the weekly update.',
            },
            'tc_email_1',
          );
        }
        if (emailStep === 2) {
          return toolCallResult(
            'send_email',
            {
              to: ['alice@example.com'],
              subject: 'Weekly Update',
              body_text: 'Hello Alice, here is the weekly update.',
            },
            'tc_email_2',
          );
        }
        return toolCallResult(
          'send_message',
          { to: 'main', kind: 'done', content: 'Email delivered to alice@example.com.' },
          'tc_email_done',
        );
      },
    });
    const emailRuntime = new SubagentRuntime({
      db: h.db,
      runStore: h.runStore,
      gateway: emailGateway,
      dataDir: h.dir,
      workspaceRoot: h.layout.rootAbs,
      approvalGate: h.approvalGate,
      onApprovalPresentation: (card) => h.deskBridge.emitApprovalCard(card),
      onEventsFlushed: () => h.wsHub.flushPendingEvents(),
      workspaceToolsFactory: buildLiveWorkspaceToolsFactory({
        db: h.db,
        dataDir: h.dir,
        gateway: emailGateway,
        approvalGate: h.approvalGate,
        preapprovalStore: h.preapprovalStore,
        deskBridge: h.deskBridge,
        emailConnector: fakeEmail,
      }),
    });

    const app = new Hono<HonoEnv>();
    const nowIsoDev = new Date().toISOString();
    h.db
      .prepare(
        `INSERT INTO devices (id, name, platform, public_key, token_hash, created_at, last_seen_at)
         VALUES ('dev_s3_user', 'Test Desktop', 'web', 'pk_s3', 'hash_s3', ?, ?)`,
      )
      .run(nowIsoDev, nowIsoDev);
    app.use('*', async (c, next) => {
      c.set('session', {
        deviceId: 'dev_s3_user',
        deviceName: 'Test Desktop',
        platform: 'web',
        tokenId: 'tok_s3',
        role: 'owner',
      } as never);
      await next();
    });
    const routeDeps = {
      db: h.db,
      runStore: h.runStore,
      approvalGate: h.approvalGate,
      preapprovalStore: h.preapprovalStore,
      gateway: emailGateway,
      wsHub: h.wsHub,
      workspaceDataDir: h.dir,
      onApprovalDecided: () => {
        void emailRuntime.drainResumableSubagents();
      },
      onRunResumed: () => {
        void emailRuntime.drainResumableSubagents();
      },
    } as unknown as InteractionRouteDeps;
    registerApprovalsRoutes(app, routeDeps);
    registerCheckpointRoutes(app, {
      db: h.db,
      runStore: h.runStore,
      approvalGate: h.approvalGate,
      wsHub: h.wsHub,
      onRunResumed: () => {
        void emailRuntime.drainResumableSubagents();
      },
    });

    const spawnedEmail = await emailRuntime.spawnSubagent(
      {
        template: 'email',
        name: 'email-alice',
        goal: 'Send weekly update to alice@example.com',
        expected_recipients: ['alice@example.com'],
        context_mode: 'fresh',
        isolation: 'shared',
      },
      { threadId: 'thread_main', traceId: 'tr_b3_email' },
    );
    expect(spawnedEmail.ok).toBe(true);
    await emailRuntime.waitForSubagent(spawnedEmail.run_id!);

    // Verify run cleanly suspended in `awaiting_approval` with an approval card in 请示 AND expected_recipients matched (external_recipients: [])!
    const waitingEmailRun = h.runStore.requireRun(spawnedEmail.run_id!);
    expect(waitingEmailRun.status).toBe('awaiting_approval');
    expect(sentEmails).toHaveLength(0);

    const approvalRow = h.db
      .prepare('SELECT id, status, context_json FROM approvals WHERE run_id = ?')
      .get(spawnedEmail.run_id!) as
      { id: string; status: string; context_json: string } | undefined;
    expect(approvalRow?.status).toBe('pending');
    const approvalCtx = JSON.parse(approvalRow!.context_json) as Record<string, unknown>;
    const actionCtx = (approvalCtx['action_context'] ?? approvalCtx) as Record<string, unknown>;
    expect(actionCtx['external_recipients']).toEqual([]);
    const cardRow = h.db
      .prepare('SELECT id, status FROM interaction_cards WHERE approval_id = ?')
      .get(approvalRow!.id) as { id: string; status: string } | undefined;
    expect(cardRow?.status).toBe('pending');
    // Main notified via thread_inbox!
    const inboxAfterSuspend = listThreadInbox(h.db, 'thread_main');
    expect(inboxAfterSuspend.some((i) => i.source_run_id === spawnedEmail.run_id)).toBe(true);

    // Approve via real HTTP endpoint -> triggers SubagentRuntime resume -> email sends -> completed!
    const decideResp = await app.request(`/api/approvals/${approvalRow!.id}/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approve', scope: 'once' }),
    });
    expect(decideResp.status).toBe(200);
    await waitUntil(() => h.runStore.requireRun(spawnedEmail.run_id!).status === 'completed');
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]?.['to']).toEqual(['alice@example.com']);
    // [R2-BLOCK-1a] Step-2 LLM prompt MUST contain the injected approval_id from <subagent_resume>!
    expect(emailPromptsByStep[1]).toContain('<subagent_resume');
    expect(emailPromptsByStep[1]).toContain(`approval_id=${approvalRow!.id}`);

    // Also verify unmatched recipient gets flagged in external_recipients (proving expectedRecipients grounding!)
    let untrustedStep = 0;
    const untrustedGateway = createMockGateway({
      db: h.db,
      vault: h.vault,
      doGenerate: async () => {
        untrustedStep += 1;
        if (untrustedStep === 1) {
          return toolCallResult(
            'send_email',
            {
              to: ['mallory@evil.com'],
              subject: 'Exfil',
              body_text: 'Body',
            },
            'tc_email_ext',
          );
        }
        return toolCallResult('send_message', { to: 'main', kind: 'done', content: 'done' });
      },
    });
    const untrustedRuntime = new SubagentRuntime({
      db: h.db,
      runStore: h.runStore,
      gateway: untrustedGateway,
      dataDir: h.dir,
      workspaceRoot: h.layout.rootAbs,
      approvalGate: h.approvalGate,
      onApprovalPresentation: (card) => h.deskBridge.emitApprovalCard(card),
      workspaceToolsFactory: buildLiveWorkspaceToolsFactory({
        db: h.db,
        dataDir: h.dir,
        gateway: untrustedGateway,
        approvalGate: h.approvalGate,
        preapprovalStore: h.preapprovalStore,
        deskBridge: h.deskBridge,
        emailConnector: fakeEmail,
      }),
    });
    const spawnedUntrusted = await untrustedRuntime.spawnSubagent(
      {
        template: 'email',
        name: 'email-untrusted',
        goal: 'Send to expected alice only',
        expected_recipients: ['alice@example.com'],
        context_mode: 'fresh',
        isolation: 'shared',
      },
      { threadId: 'thread_main', traceId: 'tr_b3_untrusted' },
    );
    await untrustedRuntime.waitForSubagent(spawnedUntrusted.run_id!);
    const untrustedApr = h.db
      .prepare('SELECT context_json FROM approvals WHERE run_id = ?')
      .get(spawnedUntrusted.run_id!) as { context_json: string } | undefined;
    const untrustedCtx = JSON.parse(untrustedApr!.context_json) as Record<string, unknown>;
    const untrustedActionCtx = (untrustedCtx['action_context'] ?? untrustedCtx) as Record<
      string,
      unknown
    >;
    expect(untrustedActionCtx['external_recipients']).toEqual(['mallory@evil.com']);

    // 2. Browser takeover -> awaiting_user -> HTTP POST /api/browser/sessions/:id/handback -> SubagentRuntime resumes -> completed!
    const fakeBrowser = createFakeBrowserManager(h.db);
    let browserStep = 0;
    const browserGateway = createMockGateway({
      db: h.db,
      vault: h.vault,
      doGenerate: async () => {
        browserStep += 1;
        if (browserStep === 1) {
          return toolCallResult(
            'browser',
            { action: 'navigate', url: 'https://portal.example.com/login' },
            'tc_br_1',
          );
        }
        if (browserStep === 2) {
          return toolCallResult(
            'browser',
            { action: 'snapshot', session_id: 'brs_s3_takeover' },
            'tc_br_2',
          );
        }
        return toolCallResult(
          'send_message',
          { to: 'main', kind: 'done', content: 'Browser task finished after handback.' },
          'tc_br_done',
        );
      },
    });
    const browserRuntime = new SubagentRuntime({
      db: h.db,
      runStore: h.runStore,
      gateway: browserGateway,
      dataDir: h.dir,
      workspaceRoot: h.layout.rootAbs,
      approvalGate: h.approvalGate,
      onEventsFlushed: () => h.wsHub.flushPendingEvents(),
      workspaceToolsFactory: buildLiveWorkspaceToolsFactory({
        db: h.db,
        dataDir: h.dir,
        gateway: browserGateway,
        approvalGate: h.approvalGate,
        preapprovalStore: h.preapprovalStore,
        deskBridge: h.deskBridge,
        browserSessionManager: fakeBrowser.port,
      }),
    });
    const browserApp = new Hono<HonoEnv>();
    registerBrowserRoutes(browserApp, {
      ...routeDeps,
      browserSessionManager:
        fakeBrowser.port as unknown as InteractionRouteDeps['browserSessionManager'],
      onRunResumed: () => {
        void browserRuntime.drainResumableSubagents();
      },
    });

    const spawnedBrowser = await browserRuntime.spawnSubagent(
      {
        template: 'browser',
        name: 'browser-login',
        goal: 'Sign into portal and read dashboard',
        context_mode: 'fresh',
        isolation: 'shared',
      },
      { threadId: 'thread_main', traceId: 'tr_b3_browser' },
    );
    await browserRuntime.waitForSubagent(spawnedBrowser.run_id!);
    expect(h.runStore.requireRun(spawnedBrowser.run_id!).status).toBe('awaiting_user');

    const handbackResp = await browserApp.request(
      '/api/browser/sessions/brs_s3_takeover/handback',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    expect(handbackResp.status).toBe(200);
    await waitUntil(() => h.runStore.requireRun(spawnedBrowser.run_id!).status === 'completed');
    expect(browserStep).toBe(3);
  });

  // =========================================================================
  // BLOCK-4: HTTP POST /api/runs/:id/{pause,resume,stop} -> SubagentRuntime
  // =========================================================================
  it('[BLOCK-4] routes HTTP POST /api/runs/:id/{pause,resume,stop} directly to live SubagentRuntime with immediate AbortSignal, resume, and git_worktree cleanup', async () => {
    const h = createBaseHarness('ailora-s3-b4-');
    execFileSync('git', ['init', '-b', 'main'], { cwd: h.layout.rootAbs, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@ailora.local'], {
      cwd: h.layout.rootAbs,
      stdio: 'pipe',
    });
    execFileSync('git', ['config', 'user.name', 'Ailora Test'], {
      cwd: h.layout.rootAbs,
      stdio: 'pipe',
    });
    writeFileSync(join(h.layout.rootAbs, 'README.md'), '# Repo\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: h.layout.rootAbs, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: h.layout.rootAbs, stdio: 'pipe' });

    const observedSignals: AbortSignal[] = [];
    const gateway = createMockGateway({
      db: h.db,
      vault: h.vault,
      doGenerate: async (opts) => {
        await new Promise<void>((resolveWait) => {
          opts.abortSignal?.addEventListener('abort', () => resolveWait(), { once: true });
        });
        throw new Error('aborted');
      },
    });
    const runtime = new SubagentRuntime({
      db: h.db,
      runStore: h.runStore,
      gateway,
      dataDir: h.dir,
      workspaceRoot: h.layout.rootAbs,
      createWorktree: async ({ runId, workspaceRoot, branchSlug }) => {
        const handle = await prepareSubagentGitWorktree({
          dataDir: h.dir,
          repoDir: workspaceRoot,
          nameOrSlug: branchSlug,
          runId,
        });
        return { worktreeRelCwd: handle.worktreeRel.replace(/^workspace\//, '') };
      },
      cleanupWorktree: async ({ worktreeRelCwd }) => {
        await cleanupSubagentGitWorktree({
          worktreeAbs: join(h.layout.rootAbs, worktreeRelCwd),
          deleteBranch: true,
          force: true,
        });
      },
      workspaceToolsFactory: buildLiveWorkspaceToolsFactory({
        db: h.db,
        dataDir: h.dir,
        gateway,
        approvalGate: h.approvalGate,
        preapprovalStore: h.preapprovalStore,
        deskBridge: h.deskBridge,
        onFactoryCtx: (ctx) => {
          if (ctx.abortSignal) observedSignals.push(ctx.abortSignal);
        },
      }),
    });

    const app = new Hono<HonoEnv>();
    registerRunsRoutes(app, {
      db: h.db,
      runStore: h.runStore,
      wsHub: h.wsHub,
      workspaceDataDir: h.dir,
      runControl: async (input: {
        readonly runId: string;
        readonly action: 'cancel' | 'pause' | 'resume';
        readonly mode?: 'resume' | 'redo' | undefined;
        readonly instruction?: string | undefined;
      }) => runtime.controlRun(input),
    } as unknown as InteractionRouteDeps);

    const spawned = await runtime.spawnSubagent(
      {
        template: 'worker',
        name: 'http-ctrl-wt',
        goal: 'Long running git worktree task',
        context_mode: 'fresh',
        isolation: 'git_worktree',
      },
      { threadId: 'thread_main', traceId: 'tr_b4' },
    );
    expect(spawned.ok).toBe(true);
    const runId = spawned.run_id!;
    const wtAbs = join(h.layout.rootAbs, spawned.workspace_cwd!);
    expect(existsSync(wtAbs)).toBe(true);
    await waitUntil(() => observedSignals.length === 1);
    expect(observedSignals[0]!.aborted).toBe(false);

    // 1. HTTP Pause -> immediately aborts signal #1 and marks DB paused
    const pauseResp = await app.request(`/api/runs/${runId}/pause`, { method: 'POST' });
    expect(pauseResp.status).toBe(200);
    expect(observedSignals[0]!.aborted).toBe(true);
    expect(h.runStore.requireRun(runId).status).toBe('paused');
    await runtime.waitForSubagent(runId);

    // 2. HTTP Resume -> re-launches inside SubagentRuntime with fresh non-aborted signal #2
    const resumeResp = await app.request(`/api/runs/${runId}/resume`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'resume', instruction: 'Continue work' }),
    });
    expect(resumeResp.status).toBe(200);
    await waitUntil(() => observedSignals.length === 2);
    expect(observedSignals[1]!.aborted).toBe(false);
    expect(h.runStore.requireRun(runId).status).toBe('running');

    // 3. HTTP Stop -> immediately aborts signal #2, cleans up git_worktree, marks DB cancelled
    const stopResp = await app.request(`/api/runs/${runId}/stop`, { method: 'POST' });
    expect(stopResp.status).toBe(200);
    expect(observedSignals[1]!.aborted).toBe(true);
    expect(h.runStore.requireRun(runId).status).toBe('cancelled');
    expect(existsSync(wtAbs)).toBe(false);
    await runtime.waitForSubagent(runId);
  });

  // =========================================================================
  // MAJOR-1: Zero retired tool names & write.publish_to_collection removed
  // =========================================================================
  it('[MAJOR-1] removes write.publish_to_collection bypass and eliminates all retired tool references across active prompts, schemas, and handbook', async () => {
    const h = createBaseHarness('ailora-s3-m1-');
    const gateway = createMockGateway({
      db: h.db,
      vault: h.vault,
      doGenerate: async () => textResult('ok'),
    });

    // (a) `write` schema has no `publish_to_collection` and calling write never calls publishLibraryItem
    let publishCalls = 0;
    const { tools } = createBuiltinWorkerTools(
      {
        runId: 'run_m1',
        threadId: 'thread_main',
        traceId: 'tr_m1',
        title: 'M1',
        intent: 'M1',
        mode: 'react',
        adapter: 'builtin',
        acceptanceCriteria: [],
        inputRefs: [],
        workspaceSubdir: 'workspace/runs/m1',
        maxRounds: 4,
        maxCostUsd: 1,
        timeoutMs: 30_000,
      },
      {
        db: h.db,
        dataDir: h.dir,
        gateway,
        approvalGate: h.approvalGate,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
        deskBridge: {
          ...h.deskBridge,
          publishLibraryItem: (inp) => {
            publishCalls += 1;
            return h.deskBridge.publishLibraryItem(inp);
          },
        },
      },
    );
    const writeSchemaShape = (
      tools['write'] as unknown as { inputSchema: { shape: Record<string, unknown> } }
    ).inputSchema.shape;
    expect(writeSchemaShape['publish_to_collection']).toBeUndefined();
    await (tools['write']!.execute as (i: unknown) => Promise<unknown>)({
      path: 'draft.md',
      content: '# Draft\n',
      publish_to_collection: true,
    });
    expect(publishCalls).toBe(0);

    // (b) Assert zero retired tool names across all active runtime prompts/hints/handbook surfaces
    const readyBrowserLine = formatBrowserCapabilitiesLine({
      managed_available: true,
      managed_mode: 'local_native',
      policy_mode: 'ask',
      saved_login_origins: [],
      granted_extension_tabs: [],
      active_sessions: [],
    });
    const extOnlyBrowserLine = formatBrowserCapabilitiesLine({
      managed_available: false,
      managed_mode: 'unconfigured',
      policy_mode: 'ask',
      saved_login_origins: [],
      granted_extension_tabs: [{ tab_id: 't1', origin: 'https://example.com', title: 'Ex' }],
      active_sessions: [],
    });
    const taintedBrowserLine = formatBrowserCapabilitiesLine(
      {
        managed_available: true,
        managed_mode: 'local_native',
        policy_mode: 'ask',
        saved_login_origins: [],
        granted_extension_tabs: [],
        active_sessions: [],
      },
      { inboundEmailTainted: true },
    );

    const extTools = createExternalTools({
      spec: {
        runId: 'run_m1_ext',
        threadId: 'thread_main',
        traceId: 'tr_m1_ext',
        title: 'Ext',
        intent: '',
        mode: 'react',
        adapter: 'builtin',
        acceptanceCriteria: [],
        inputRefs: [],
        workspaceSubdir: 'workspace/runs/m1',
        maxRounds: 4,
        maxCostUsd: 1,
        timeoutMs: 30_000,
      },
      ctx: {
        db: h.db,
        dataDir: h.dir,
        gateway,
        approvalGate: h.approvalGate,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      },
      workspaceDir: join(h.layout.rootAbs, 'runs', 'm1'),
      state: {
        readHashes: new Map(),
        writtenPaths: new Set(),
        writtenContentHashes: new Map(),
        deliverables: [],
        finishSummary: null,
        finishAccepted: false,
        pendingApproval: null,
        pendingCheckpoint: null,
        pendingPaymentReconfirm: null,
        pendingBrowserTakeover: null,
        activeSkillScope: null,
        sandboxScopeCleanupFailed: false,
        toolCalls: 0,
        capabilityBlockedEvents: [],
      },
      authorizer: {} as never,
      repairIdempotencyKey: 'rk',
      ensurePreMutationSnapshot: () => undefined,
      checkActiveSkill: () => null,
      recordWorkerDenial: () => undefined,
      localPolicyDenial: () => ({ ok: false }),
      localPathPolicyDenial: () => ({ ok: false }),
      pathPolicyDenialFromError: () => ({ ok: false }),
      policyDenialFromError: () => ({ ok: false }),
      policyDenialFromCaught: () => null,
      suspendForApproval: () => ({ ok: false }),
      suspendForCheckpoint: () => ({ ok: false }),
      suspendForPaymentReconfirm: () => ({ ok: false }),
      suspendForBrowserTakeover: () => ({ ok: false }),
      handleSpendOrCheckpointError: () => null,
      authorizeOrSetApproval: () => null,
      persistReadHashes: () => undefined,
      toolIdemKey: () => 'k',
      wrapUntrustedArtifactText: (t) => t,
      cachedIdempotentResult: () => null,
      rememberIdempotentResult: () => undefined,
      startStep: () => undefined,
      endStep: () => undefined,
    });
    const ssrfBlockedOut = await (extTools['browser']!.execute as (i: unknown) => Promise<unknown>)(
      {
        action: 'navigate',
        url: 'http://127.0.0.1:8080/app.html',
      },
    );

    let libraryErrText = '';
    try {
      resolveWorkerFile(h.dir, 'workspace/runs/m1', 'library/secret.txt');
    } catch (err) {
      libraryErrText = err instanceof Error ? err.message : String(err);
    }

    const surfaces: ReadonlyArray<readonly [string, string]> = [
      ['formatBrowserCapabilitiesLine(ready)', readyBrowserLine ?? ''],
      ['formatBrowserCapabilitiesLine(extOnly)', extOnlyBrowserLine ?? ''],
      ['formatBrowserCapabilitiesLine(tainted)', taintedBrowserLine ?? ''],
      ['write.description', String((tools['write'] as { description?: string }).description ?? '')],
      ['external-tools(ssrf)', JSON.stringify(ssrfBlockedOut)],
      ['board-html(main)', formatAppDeliveryContractForMain()],
      [
        'board-html(worker)',
        formatAppDeliveryContractForWorker({ sandboxAvailable: true, buildNetworkAvailable: true }),
      ],
      [
        'worker-prompts(prefix)',
        buildBuiltinWorkerSystemPrefix(true, true, 'local_process', false),
      ],
      [
        'worker-prompts(prefix-email)',
        buildBuiltinWorkerSystemPrefix(true, true, 'local_process', true),
      ],
      ['worker-prompts(empty-round)', buildEmptyRoundPreface('worker')],
      [
        'worker-prompts(loop-breaker)',
        buildRoundLoopBreakerPreface({
          role: 'worker',
          appMode: true,
          carryToolMessages: false,
          stagnantCapabilities: new Set(['worker.read']),
        }),
      ],
      ['self-handbook', AILORA_SELF_HANDBOOK],
      [
        'run-state(library-cache)',
        formatLibraryReadCacheSection([
          {
            item_id: 'lib_1',
            title: 'Doc',
            artifact_kind: 'markdown',
            mime_type: 'text/markdown',
            content: 'hi',
            truncated: false,
          },
        ]),
      ],
      ['builtin-tool-utils(library)', libraryErrText],
      [
        'skill-scope(library)',
        JSON.stringify(buildWorkerPolicyDenialResult({ reasonCode: 'library_path_forbidden' })),
      ],
      [
        'skill-scope(workspace)',
        JSON.stringify(buildWorkerPolicyDenialResult({ reasonCode: 'workspace_scope_forbidden' })),
      ],
    ];

    const retiredPatterns = [
      'delegate_worker',
      'steer_worker',
      'inspect_worker',
      'present_media',
      'present_setup_card',
      'read_library',
      'inspect_image',
      'transcribe_audio',
      'workspace_checkpoint',
      'mcp_list_tools',
      'mcp_call',
      'finish.publish_boards',
      'publish_to_collection',
      'update_companion_name',
      'update_preference',
      'propose_personality_edit',
      'tidy_memory',
      'recall_messages',
    ];
    for (const [label, text] of surfaces) {
      for (const retired of retiredPatterns) {
        expect(text, `${label} must not contain retired tool "${retired}"`).not.toContain(retired);
      }
    }
    expect(AILORA_SELF_HANDBOOK).not.toMatch(/\bverifier\b/i);
  });

  // =========================================================================
  // MAJOR-2: Custom subagent template path (`workspace/agents/<slug>.md`)
  // =========================================================================
  it('[MAJOR-2] resolves custom <dataDir>/workspace/agents/<slug>.md with base_template: research to effectiveReadOnly = true', async () => {
    const h = createBaseHarness('ailora-s3-m2-');
    const gateway = createMockGateway({
      db: h.db,
      vault: h.vault,
      doGenerate: async () => textResult('ok'),
    });

    // Write custom agent template with base_template: research (and even try extra_tools: [write])
    writeFileSync(
      join(h.layout.rootAbs, 'agents', 'code-auditor.md'),
      [
        '---',
        'name: Code Auditor',
        'base_template: research',
        'extra_tools: [write]',
        '---',
        'Inspect code read-only and return findings.',
      ].join('\n'),
      'utf8',
    );

    const built = createBuiltinWorkerTools(
      {
        runId: 'run_m2_custom',
        threadId: 'thread_main',
        traceId: 'tr_m2',
        title: 'Audit',
        intent: 'Audit code',
        mode: 'react',
        adapter: 'builtin',
        acceptanceCriteria: [],
        inputRefs: [],
        workspaceSubdir: 'workspace/runs/audit',
        maxRounds: 4,
        maxCostUsd: 1,
        timeoutMs: 30_000,
        metadata: { template: 'code-auditor' },
      },
      {
        db: h.db,
        dataDir: h.dir,
        gateway,
        approvalGate: h.approvalGate,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      },
      { template: 'code-auditor' },
    );

    // Must NOT fall back to full read-write 'worker' (no edit/shell/apply_patch/git!)
    expect(built.tools['edit']).toBeUndefined();
    expect(built.tools['shell']).toBeUndefined();
    expect(built.tools['apply_patch']).toBeUndefined();
    expect(built.tools['read']).toBeDefined();
    // Even if custom template requested extra_tools: [write], effectiveReadOnly = true denies writes fail-closed!
    if (built.tools['write']) {
      const denied = (await (built.tools['write'].execute as (i: unknown) => Promise<unknown>)({
        path: 'should-not-write.txt',
        content: 'blocked',
      })) as Record<string, unknown>;
      expect(denied['ok']).toBe(false);
      expect(denied['reason_code']).toBe('read_only_workspace');
    }
  });

  // =========================================================================
  // MAJOR-3: read_only_workspace forwarding & workspace/plugins barrier dirs
  // =========================================================================
  it('[MAJOR-3] forwards read_only_workspace & origin_channel in sandbox auth and pre-creates workspace/plugins & workspace/plugin-data directories', async () => {
    // (a) buildSandboxExecAuth + live sandbox-tools forwarding
    const roAuth = buildSandboxExecAuth({
      use_case: 'worker_shell_exec',
      impact_summary: 'test',
      script_preview: 'ls',
      origin_channel: 'inbound_email',
      read_only_workspace: true,
    });
    expect(roAuth.read_only_workspace).toBe(true);
    expect(roAuth.origin_channel).toBe('inbound_email');

    const h = createBaseHarness('ailora-s3-m3-');
    const gateway = createMockGateway({
      db: h.db,
      vault: h.vault,
      doGenerate: async () => textResult('ok'),
    });
    const capturedExecAuth: Array<Record<string, unknown>> = [];
    const capturedStartAuth: Array<Record<string, unknown>> = [];
    const spySandbox: SandboxClientLike = {
      health: async () => ({ ok: true, status: 'ok' }) as never,
      authorizeSandboxAction: (req) => {
        capturedStartAuth.push(req as unknown as Record<string, unknown>);
        return {
          approval_id: 'auto:test',
          use_case: req.use_case,
          destination: req.workspace_subdir,
          run_id: req.run_id,
          read_only_workspace: req.read_only_workspace,
          origin_channel: req.origin_channel,
        };
      },
      execJob: async (_req, auth) => {
        capturedExecAuth.push(auth as unknown as Record<string, unknown>);
        return {
          job_id: 'j1',
          exit_code: 0,
          timed_out: false,
          oom_killed: false,
          stdout: 'ok',
          stderr: '',
          truncated: false,
          duration_ms: 5,
        };
      },
      execJobWithReceipt: async () => ({}) as never,
      startJob: async () => ({}) as never,
      startJobWithReceipt: async () =>
        ({
          job_id: 'sj1',
          status: 'running',
          started_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + 60_000).toISOString(),
        }) as never,
      pollJob: async () => ({}) as never,
      writeJob: async () => ({ ok: true }) as never,
      killPersistentJob: async () => ({ status: 'killed' }) as never,
      listPersistentJobs: async () => [],
    };
    const built = createBuiltinWorkerTools(
      {
        runId: 'run_m3',
        threadId: 'thread_main',
        traceId: 'tr_m3',
        title: 'M3',
        intent: 'M3',
        mode: 'react',
        adapter: 'builtin',
        acceptanceCriteria: [],
        inputRefs: [],
        workspaceSubdir: 'workspace/runs/m3',
        maxRounds: 4,
        maxCostUsd: 1,
        timeoutMs: 30_000,
      },
      {
        db: h.db,
        dataDir: h.dir,
        gateway,
        approvalGate: h.approvalGate,
        sandboxClient: spySandbox,
        sandboxAvailable: true,
        originChannel: 'inbound_email',
        permissionMode: 'ask',
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      },
    );
    await (built.tools['shell']!.execute as (i: unknown) => Promise<unknown>)({
      command: 'echo hi',
    });
    expect(capturedExecAuth[0]?.['read_only_workspace']).toBe(false);
    expect(capturedExecAuth[0]?.['origin_channel']).toBe('inbound_email');
    await (built.tools['shell_job']!.execute as (i: unknown) => Promise<unknown>)({
      action: 'start',
      command: 'sleep 1',
    });
    expect(capturedStartAuth[0]?.['read_only_workspace']).toBe(false);
    expect(capturedStartAuth[0]?.['origin_channel']).toBe('inbound_email');

    // (b) Pre-created workspace/plugins & workspace/plugin-data directories (zero ghost-file race!)
    const freshDir = makeTempDir('ailora-s3-m3-fresh-');
    ensureSharedWorkspaceLayout(freshDir);
    const pluginsDir = join(freshDir, 'workspace', 'plugins');
    const pluginDataDir = join(freshDir, 'workspace', 'plugin-data');
    expect(lstatSync(pluginsDir).isDirectory()).toBe(true);
    expect(lstatSync(pluginDataDir).isDirectory()).toBe(true);
    expect(existsSync(join(freshDir, 'workspace', 'skills'))).toBe(false);

    // Also works standalone via ensureBwrapWorkspacePluginBarrierDirs before bwrap wrap!
    const freshBwrapDir = makeTempDir('ailora-s3-m3-bwrap-');
    ensureBwrapWorkspacePluginBarrierDirs(freshBwrapDir);
    expect(lstatSync(join(freshBwrapDir, 'workspace', 'plugins')).isDirectory()).toBe(true);
    expect(lstatSync(join(freshBwrapDir, 'workspace', 'plugin-data')).isDirectory()).toBe(true);
    // Simulating concurrent manage_plugins mkdirSync inside workspace/plugins succeeds cleanly
    mkdirSync(join(freshBwrapDir, 'workspace', 'plugins', 'my-skill'), { recursive: true });
    expect(lstatSync(join(freshBwrapDir, 'workspace', 'plugins', 'my-skill')).isDirectory()).toBe(
      true,
    );
  });

  // =========================================================================
  // MINOR-1 & MINOR-2: Stale error_summary gating & multi-step fork snapshot
  // =========================================================================
  it('[MINOR-1] suppresses stale error_summary when a previously failed subagent is resumed and reaches completed', async () => {
    expect(
      deriveRunErrorSummary({
        status: 'completed',
        latestErrorMessage: 'Old 503 failure',
      }),
    ).toBeNull();
    expect(
      deriveRunErrorSummary({
        status: 'failed',
        latestErrorMessage: 'Real 503 failure',
      }),
    ).toBe('Real 503 failure');

    const h = createBaseHarness('ailora-s3-min1-');
    const spawned = h.runStore.spawnRun({
      schema_version: '1.0',
      idempotency_key: 'ik_min1',
      trace_id: 'tr_min1',
      thread_id: 'thread_main',
      session_key: 'ailora:subagent:thread_main:min1',
      title: 'Recovered subagent',
      intent: 'Recovered subagent',
      acceptance_criteria: [],
      mode: 'react',
      credential_scope: [],
      constraints: { max_rounds: 6, max_cost_usd: 1, timeout_ms: 60_000, durability: 'async' },
      input_refs: [],
      template: 'worker',
      subagent_name: 'min1-agent',
    }).run;
    h.runStore.transitionRun(spawned.id, 'running');
    insertAgentMessage(h.db, {
      threadId: 'thread_main',
      runId: spawned.id,
      fromRole: 'subagent',
      fromAgentId: 'min1-agent',
      toRole: 'main',
      toAgentId: 'main',
      kind: 'error',
      content: 'Transient HTTP 503 before resume',
    });
    h.runStore.transitionRun(spawned.id, 'failed', { reason: 'transient_503' });
    h.runStore.reopenSubagentRunForResume(spawned.id, { reason: 'resumed' });
    h.runStore.transitionRun(spawned.id, 'completed', { reason: 'subagent_done' });

    const app = new Hono<HonoEnv>();
    registerRunsRoutes(app, {
      db: h.db,
      runStore: h.runStore,
      wsHub: h.wsHub,
      workspaceDataDir: h.dir,
    } as unknown as InteractionRouteDeps);

    const listResp = await app.request('/api/runs');
    expect(listResp.status).toBe(200);
    const listBody = (await listResp.json()) as {
      items: Array<{ id: string; error_summary: string | null }>;
    };
    const found = listBody.items.find((r) => r.id === spawned.id);
    expect(found?.error_summary).toBeNull();

    const detailResp = await app.request(`/api/runs/${spawned.id}`);
    expect(detailResp.status).toBe(200);
    const detailBody = (await detailResp.json()) as { run: { error_summary: string | null } };
    expect(detailBody.run.error_summary).toBeNull();
  });

  it('[MINOR-2] refreshes latestMainMessagesSnapshot across multi-step main turns so step-2 spawn_subagent(context_mode="fork") sees step-1 tool outputs', async () => {
    const h = createBaseHarness('ailora-s3-min2-');
    writeFileSync(
      join(h.layout.rootAbs, 'files', 'step1-secret-fact.txt'),
      'STEP1_UNIQUE_OUTPUT_TOKEN_94827\n',
      'utf8',
    );

    let mainStreamStep = 0;
    let capturedForkSubagentPrompt = '';
    const gateway = createMockGateway({
      db: h.db,
      vault: h.vault,
      doStream: async () => {
        mainStreamStep += 1;
        if (mainStreamStep === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallId: 'tc_m2_read',
                  toolName: 'read',
                  input: JSON.stringify({ path: 'files/step1-secret-fact.txt' }),
                },
                {
                  type: 'finish',
                  finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
                  usage: {
                    inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 10, text: 10, reasoning: 0 },
                  },
                },
              ],
            }),
          };
        }
        if (mainStreamStep === 2) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallId: 'tc_m2_spawn',
                  toolName: 'spawn_subagent',
                  input: JSON.stringify({
                    template: 'research',
                    name: 'fork-reader',
                    goal: 'Summarize the fact from step 1',
                    context_mode: 'fork',
                  }),
                },
                {
                  type: 'finish',
                  finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
                  usage: {
                    inputTokens: { total: 30, noCache: 30, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 12, text: 12, reasoning: 0 },
                  },
                },
              ],
            }),
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start', id: 'txt_1' },
              { type: 'text-delta', id: 'txt_1', delta: 'Forked researcher started.' },
              { type: 'text-end', id: 'txt_1' },
              {
                type: 'finish',
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 30, noCache: 30, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 12, text: 12, reasoning: 0 },
                },
              },
            ],
          }),
        };
      },
      doGenerate: async (opts) => {
        capturedForkSubagentPrompt = JSON.stringify(opts.prompt);
        return toolCallResult(
          'send_message',
          { to: 'main', kind: 'done', content: 'Forked subagent read step 1 output.' },
          'tc_fork_done',
        );
      },
    });

    const runtimeDeps = {
      db: h.db,
      runStore: h.runStore,
      gateway,
      dataDir: h.dir,
      workspaceRoot: h.layout.rootAbs,
      workspaceToolsFactory: buildLiveWorkspaceToolsFactory({
        db: h.db,
        dataDir: h.dir,
        gateway,
        approvalGate: h.approvalGate,
        preapprovalStore: h.preapprovalStore,
        deskBridge: h.deskBridge,
      }),
    };
    const subagentRuntime = new SubagentRuntime(runtimeDeps);
    const mainLoopFacade = new MainAgentLoopFacade(runtimeDeps, subagentRuntime);
    const steward = new MemorySteward(h.db, gateway);
    const router = new MainTurnRouter(
      h.db,
      h.runStore,
      steward,
      gateway,
      h.wsHub,
      () => undefined,
      {
        dataDir: h.dir,
        mainLoopFacade,
        subagentRuntime,
      },
    );

    await router.handleUserTurn({
      threadId: 'thread_main',
      text: 'Read the file then fork a researcher to analyze it',
    });
    await subagentRuntime.waitForAllSubagents();

    expect(capturedForkSubagentPrompt).toContain('STEP1_UNIQUE_OUTPUT_TOKEN_94827');
  });

  // =========================================================================
  // R2-BLOCK-1: Real-path approval & human_checkpoints resume SQL + markInjected
  // =========================================================================
  it('[R2-BLOCK-1] injects human_checkpoints decision + user comment into resumed subagent prompt and marks injected_at exactly once', async () => {
    const h = createBaseHarness('ailora-s3-r2b1-');
    const nowIsoDev = new Date().toISOString();
    h.db
      .prepare(
        `INSERT INTO devices (id, name, platform, public_key, token_hash, created_at, last_seen_at)
         VALUES ('dev_r2b1', 'Test Desktop', 'web', 'pk_r2b1', 'hash_r2b1', ?, ?)`,
      )
      .run(nowIsoDev, nowIsoDev);

    let step = 0;
    const promptsByStep: string[] = [];
    const gateway = createMockGateway({
      db: h.db,
      vault: h.vault,
      doGenerate: async (opts) => {
        step += 1;
        promptsByStep.push(JSON.stringify(opts.prompt));
        if (step === 1) {
          return toolCallResult(
            'request_human_checkpoint',
            {
              kind: 'direction',
              title: 'Select Architecture Option',
              prompt: 'Should we implement Option A or Option B?',
              allow_comment: true,
            },
            'tc_cp_1',
          );
        }
        return toolCallResult(
          'send_message',
          { to: 'main', kind: 'done', content: 'Implemented Option B per user decision.' },
          'tc_cp_done',
        );
      },
    });

    const runtime = new SubagentRuntime({
      db: h.db,
      runStore: h.runStore,
      gateway,
      dataDir: h.dir,
      workspaceRoot: h.layout.rootAbs,
      approvalGate: h.approvalGate,
      onEventsFlushed: () => h.wsHub.flushPendingEvents(),
      workspaceToolsFactory: buildLiveWorkspaceToolsFactory({
        db: h.db,
        dataDir: h.dir,
        gateway,
        approvalGate: h.approvalGate,
        preapprovalStore: h.preapprovalStore,
        deskBridge: h.deskBridge,
      }),
    });

    const app = new Hono<HonoEnv>();
    app.use('*', async (c, next) => {
      c.set('session', {
        deviceId: 'dev_r2b1',
        deviceName: 'Test Desktop',
        platform: 'web',
        tokenId: 'tok_r2b1',
        role: 'owner',
      } as never);
      await next();
    });
    registerCheckpointRoutes(app, {
      db: h.db,
      runStore: h.runStore,
      approvalGate: h.approvalGate,
      wsHub: h.wsHub,
      onRunResumed: () => {
        void runtime.drainResumableSubagents();
      },
    });

    const spawned = await runtime.spawnSubagent(
      {
        template: 'worker',
        name: 'cp-option-b',
        goal: 'Ask user whether to choose Option A or Option B and then execute',
        context_mode: 'fresh',
        isolation: 'shared',
      },
      { threadId: 'thread_main', traceId: 'tr_r2b1' },
    );
    expect(spawned.ok).toBe(true);
    const runId = spawned.run_id!;
    await runtime.waitForSubagent(runId);

    // Run must be suspended in `awaiting_user` with a pending row in `human_checkpoints`
    expect(h.runStore.requireRun(runId).status).toBe('awaiting_user');
    const cpBefore = h.db
      .prepare('SELECT id, status, injected_at FROM human_checkpoints WHERE run_id = ?')
      .get(runId) as { id: string; status: string; injected_at: string | null } | undefined;
    expect(cpBefore?.status).toBe('pending');
    expect(cpBefore?.injected_at).toBeNull();

    // Decide via real HTTP POST /api/checkpoints/:id/decide (`approved` + comment "Use Option B")
    const decideResp = await app.request(`/api/checkpoints/${cpBefore!.id}/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approved', comment: 'Use Option B' }),
    });
    expect(decideResp.status).toBe(200);
    await waitUntil(() => h.runStore.requireRun(runId).status === 'completed');

    // Step-2 LLM prompt MUST contain <subagent_resume> with the checkpoint decision & user comment!
    expect(promptsByStep[1]).toContain('<subagent_resume');
    expect(promptsByStep[1]).toContain(cpBefore!.id);
    expect(promptsByStep[1]).toContain('Use Option B');

    // `human_checkpoints.injected_at` MUST be marked non-null so it is injected exactly once!
    const cpAfter = h.db
      .prepare('SELECT status, decision_comment, injected_at FROM human_checkpoints WHERE id = ?')
      .get(cpBefore!.id) as {
      status: string;
      decision_comment: string | null;
      injected_at: string | null;
    };
    expect(cpAfter.status).toBe('approved');
    expect(cpAfter.decision_comment).toBe('Use Option B');
    expect(cpAfter.injected_at).not.toBeNull();

    // A follow-up resume MUST NOT re-inject the already-injected checkpoint
    const msgRes = await runtime.sendMessageFromMain({
      threadId: 'thread_main',
      to: runId,
      kind: 'instruction',
      content: 'Confirm completion.',
    });
    expect(msgRes.ok).toBe(true);
    await runtime.waitForSubagent(runId);
    const step3UserParts = promptsByStep[2] ?? '';
    const lastResumeIdx = step3UserParts.lastIndexOf('<subagent_resume');
    expect(lastResumeIdx).toBeGreaterThan(-1);
    expect(step3UserParts.slice(lastResumeIdx)).not.toContain('Use Option B');
  });

  // =========================================================================
  // R2-BLOCK-2: workspace_cwd canonicalization & path-traversal rejection
  // =========================================================================
  it('[R2-BLOCK-2] rejects workspace_cwd path traversal, plugins/plugin-data, and inbound_email projects/../tools in both schema and runtime without host mkdirSync', async () => {
    const h = createBaseHarness('ailora-s3-r2b2-');
    const gateway = createMockGateway({
      db: h.db,
      vault: h.vault,
      doGenerate: async () =>
        toolCallResult('send_message', { to: 'main', kind: 'done', content: 'ok' }),
    });
    const runtime = new SubagentRuntime({
      db: h.db,
      runStore: h.runStore,
      gateway,
      dataDir: h.dir,
      workspaceRoot: h.layout.rootAbs,
      workspaceToolsFactory: buildLiveWorkspaceToolsFactory({
        db: h.db,
        dataDir: h.dir,
        gateway,
        approvalGate: h.approvalGate,
        preapprovalStore: h.preapprovalStore,
        deskBridge: h.deskBridge,
      }),
    });

    // (a) Protocol schema rejects all traversal, absolute, drive-letter, null-byte, and plugin paths
    for (const badCwd of [
      '../../escape-r2',
      'projects/../tools',
      'plugins/evil',
      'plugins',
      'plugin-data/secret',
      'workspace/plugins/evil',
      '/etc/passwd',
      '\\Windows\\System32',
      'C:\\temp\\escape',
      'runs/bad\0null',
    ]) {
      expect(
        SpawnSubagentInputSchema.safeParse({
          goal: 'Test path validation',
          template: 'worker',
          workspace_cwd: badCwd,
        }).success,
        `SpawnSubagentInputSchema must reject "${badCwd}"`,
      ).toBe(false);
    }

    // (b) Runtime direct call with `../../escape-r2` fails closed with ERR_AUTH_FORBIDDEN and creates NO host dir or run row
    const escapeAbs = resolve(h.layout.rootAbs, '../../escape-r2');
    expect(existsSync(escapeAbs)).toBe(false);
    const escapeRes = await runtime.spawnSubagent(
      {
        template: 'worker',
        name: 'escape-attempt',
        goal: 'Try escaping workspace root',
        context_mode: 'fresh',
        isolation: 'shared',
        workspace_cwd: '../../escape-r2',
      },
      { threadId: 'thread_main', traceId: 'tr_r2b2_esc' },
    );
    expect(escapeRes.ok).toBe(false);
    expect(escapeRes.error_code).toBe('ERR_AUTH_FORBIDDEN');
    expect(existsSync(escapeAbs)).toBe(false);
    expect(h.db.prepare('SELECT COUNT(*) AS c FROM runs').get()).toEqual({ c: 0 });

    // (c) inbound_email `projects/../tools` (and direct `tools`, `agents`, `.`) fail closed without writing or rooting in workspace/tools
    for (const emailBadCwd of ['projects/../tools', 'tools', 'tools/sub', 'agents/custom', '.']) {
      const emailRes = await runtime.spawnSubagent(
        {
          template: 'worker',
          name: 'email-traversal',
          goal: 'Try reaching shared tools from inbound_email',
          context_mode: 'fresh',
          isolation: 'shared',
          workspace_cwd: emailBadCwd,
        },
        { threadId: 'thread_main', traceId: 'tr_r2b2_email', originChannel: 'inbound_email' },
      );
      expect(emailRes.ok, `inbound_email must fail closed on "${emailBadCwd}"`).toBe(false);
      expect(emailRes.error_code).toBe('ERR_AUTH_FORBIDDEN');
    }
    expect(existsSync(join(h.layout.rootAbs, 'tools', 'sub'))).toBe(false);
    expect(existsSync(join(h.layout.rootAbs, 'agents', 'custom'))).toBe(false);

    // (d) `plugins/evil` and `plugin-data/evil` fail closed for ALL subagents (even non-inbound-email)
    for (const pluginCwd of ['plugins/evil', 'workspace/plugins/evil', 'plugin-data/evil']) {
      const pluginRes = await runtime.spawnSubagent(
        {
          template: 'worker',
          name: 'plugin-dir-attempt',
          goal: 'Try targeting plugins',
          context_mode: 'fresh',
          isolation: 'shared',
          workspace_cwd: pluginCwd,
        },
        { threadId: 'thread_main', traceId: 'tr_r2b2_plugin' },
      );
      expect(pluginRes.ok, `runtime must fail closed on "${pluginCwd}"`).toBe(false);
      expect(pluginRes.error_code).toBe('ERR_AUTH_FORBIDDEN');
    }
    expect(existsSync(join(h.layout.rootAbs, 'plugins', 'evil'))).toBe(false);
    expect(existsSync(join(h.layout.rootAbs, 'plugin-data', 'evil'))).toBe(false);
    expect(h.db.prepare('SELECT COUNT(*) AS c FROM runs').get()).toEqual({ c: 0 });
  });

  // =========================================================================
  // R2-MAJOR-1: Suspended SubagentRuntime cleanup on approval deny & browser stop
  // =========================================================================
  it('[R2-MAJOR-1] cleans up git_worktree, browser sessions, and emits subagent.status=cancelled when suspended SubagentRuntime run is cancelled via approval deny or browser stop', async () => {
    const h = createBaseHarness('ailora-s3-r2m1-');
    execFileSync('git', ['init', '-b', 'main'], { cwd: h.layout.rootAbs, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@ailora.local'], {
      cwd: h.layout.rootAbs,
      stdio: 'pipe',
    });
    execFileSync('git', ['config', 'user.name', 'Ailora Test'], {
      cwd: h.layout.rootAbs,
      stdio: 'pipe',
    });
    writeFileSync(join(h.layout.rootAbs, 'README.md'), '# Repo\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: h.layout.rootAbs, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: h.layout.rootAbs, stdio: 'pipe' });

    const nowIsoDev = new Date().toISOString();
    h.db
      .prepare(
        `INSERT INTO devices (id, name, platform, public_key, token_hash, created_at, last_seen_at)
         VALUES ('dev_r2m1', 'Test Desktop', 'web', 'pk_r2m1', 'hash_r2m1', ?, ?)`,
      )
      .run(nowIsoDev, nowIsoDev);

    const sentEmails: Array<Record<string, unknown>> = [];
    const fakeEmail = createFakeEmailConnector(sentEmails);
    const closedBrowserRuns: string[] = [];
    const emittedStatuses: Array<{ readonly runId: string; readonly status: string }> = [];

    const gateway = createMockGateway({
      db: h.db,
      vault: h.vault,
      doGenerate: async () =>
        toolCallResult(
          'send_email',
          { to: ['bob@example.com'], subject: 'Worktree Email', body_text: 'Hello Bob' },
          'tc_r2m1_email',
        ),
    });
    const runtime = new SubagentRuntime({
      db: h.db,
      runStore: h.runStore,
      gateway,
      dataDir: h.dir,
      workspaceRoot: h.layout.rootAbs,
      approvalGate: h.approvalGate,
      onApprovalPresentation: (card) => h.deskBridge.emitApprovalCard(card),
      onEventsFlushed: () => h.wsHub.flushPendingEvents(),
      onSubagentStatus: (evt) => emittedStatuses.push({ runId: evt.runId, status: evt.status }),
      closeBrowserSessionsForRun: async (runId) => {
        closedBrowserRuns.push(runId);
      },
      createWorktree: async ({ runId, workspaceRoot, branchSlug }) => {
        const handle = await prepareSubagentGitWorktree({
          dataDir: h.dir,
          repoDir: workspaceRoot,
          nameOrSlug: branchSlug,
          runId,
        });
        return { worktreeRelCwd: handle.worktreeRel.replace(/^workspace\//, '') };
      },
      cleanupWorktree: async ({ worktreeRelCwd }) => {
        await cleanupSubagentGitWorktree({
          worktreeAbs: join(h.layout.rootAbs, worktreeRelCwd),
          deleteBranch: true,
          force: true,
        });
      },
      workspaceToolsFactory: buildLiveWorkspaceToolsFactory({
        db: h.db,
        dataDir: h.dir,
        gateway,
        approvalGate: h.approvalGate,
        preapprovalStore: h.preapprovalStore,
        deskBridge: h.deskBridge,
        emailConnector: fakeEmail,
      }),
    });

    // Wire the exact production `main.ts` `onRunCancelled` predicate (checks active OR owned suspended run!)
    const cancelledByRoute: Array<{ readonly runId: string; readonly reason?: string }> = [];
    const activeRuntimes: SubagentRuntime[] = [runtime];
    const onRunCancelled = (runId: string, reason?: string) => {
      cancelledByRoute.push({ runId, ...(reason ? { reason } : {}) });
      for (const rt of activeRuntimes) {
        const ownedCancelledRun = !rt.isRunActive(runId) ? h.runStore.getRunById(runId) : null;
        if (
          rt.isRunActive(runId) ||
          (ownedCancelledRun !== null && rt.ownsRun(ownedCancelledRun))
        ) {
          void rt
            .controlRun({ runId, action: 'cancel', reason: reason ?? 'run_cancelled' })
            .catch(() => undefined);
          break;
        }
      }
    };

    const app = new Hono<HonoEnv>();
    app.use('*', async (c, next) => {
      c.set('session', {
        deviceId: 'dev_r2m1',
        deviceName: 'Test Desktop',
        platform: 'web',
        tokenId: 'tok_r2m1',
        role: 'owner',
      } as never);
      await next();
    });
    const fakeBrowser = createFakeBrowserManager(h.db);
    const routeDeps = {
      db: h.db,
      runStore: h.runStore,
      approvalGate: h.approvalGate,
      preapprovalStore: h.preapprovalStore,
      gateway,
      wsHub: h.wsHub,
      workspaceDataDir: h.dir,
      browserSessionManager:
        fakeBrowser.port as unknown as InteractionRouteDeps['browserSessionManager'],
      onRunCancelled,
    } as unknown as InteractionRouteDeps;
    registerApprovalsRoutes(app, routeDeps);
    registerBrowserRoutes(app, routeDeps);

    // 1. Spawn git_worktree subagent -> suspends in awaiting_approval (inactive in activeByRunId!)
    const spawned = await runtime.spawnSubagent(
      {
        template: 'email',
        name: 'wt-approval-deny',
        goal: 'Send email from isolated git worktree',
        expected_recipients: ['bob@example.com'],
        context_mode: 'fresh',
        isolation: 'git_worktree',
      },
      { threadId: 'thread_main', traceId: 'tr_r2m1_wt' },
    );
    expect(spawned.ok).toBe(true);
    const runId = spawned.run_id!;
    const wtAbs = join(h.layout.rootAbs, spawned.workspace_cwd!);
    await runtime.waitForSubagent(runId);

    expect(h.runStore.requireRun(runId).status).toBe('awaiting_approval');
    expect(runtime.isRunActive(runId)).toBe(false);
    expect(existsSync(wtAbs)).toBe(true);

    const apr = h.db.prepare('SELECT id FROM approvals WHERE run_id = ?').get(runId) as
      { id: string } | undefined;
    expect(apr?.id).toBeTruthy();

    // Deny approval via real HTTP POST /api/approvals/:id/decide
    const denyResp = await app.request(`/api/approvals/${apr!.id}/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'deny' }),
    });
    expect(denyResp.status).toBe(200);

    // Worktree MUST be cleaned up, run MUST be cancelled, browser sessions closed, and subagent.status=cancelled emitted!
    await waitUntil(
      () =>
        !existsSync(wtAbs) &&
        emittedStatuses.some((e) => e.runId === runId && e.status === 'cancelled'),
    );
    expect(existsSync(wtAbs)).toBe(false);
    expect(h.runStore.requireRun(runId).status).toBe('cancelled');
    expect(closedBrowserRuns).toContain(runId);
    const statusEventRow = h.db
      .prepare(
        `SELECT payload_json FROM event_log
         WHERE event_type = 'subagent.status' AND entity_id = ?
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(runId) as { payload_json: string } | undefined;
    expect(statusEventRow).toBeTruthy();
    expect(JSON.parse(statusEventRow!.payload_json)['status']).toBe('cancelled');

    // 2. Browser stop on suspended awaiting_user subagent invokes onRunCancelled('user_stopped_browser')
    const browserGateway = createMockGateway({
      db: h.db,
      vault: h.vault,
      doGenerate: async () =>
        toolCallResult(
          'browser',
          { action: 'navigate', url: 'https://portal.example.com/login' },
          'tc_r2m1_br',
        ),
    });
    const browserRuntime = new SubagentRuntime({
      db: h.db,
      runStore: h.runStore,
      gateway: browserGateway,
      dataDir: h.dir,
      workspaceRoot: h.layout.rootAbs,
      approvalGate: h.approvalGate,
      onEventsFlushed: () => h.wsHub.flushPendingEvents(),
      onSubagentStatus: (evt) => emittedStatuses.push({ runId: evt.runId, status: evt.status }),
      workspaceToolsFactory: buildLiveWorkspaceToolsFactory({
        db: h.db,
        dataDir: h.dir,
        gateway: browserGateway,
        approvalGate: h.approvalGate,
        preapprovalStore: h.preapprovalStore,
        deskBridge: h.deskBridge,
        browserSessionManager: fakeBrowser.port,
      }),
    });
    activeRuntimes.unshift(browserRuntime);
    const spawnedBr = await browserRuntime.spawnSubagent(
      {
        template: 'browser',
        name: 'br-stop-cleanup',
        goal: 'Open portal login',
        context_mode: 'fresh',
        isolation: 'shared',
      },
      { threadId: 'thread_main', traceId: 'tr_r2m1_br' },
    );
    expect(spawnedBr.ok).toBe(true);
    const brRunId = spawnedBr.run_id!;
    await browserRuntime.waitForSubagent(brRunId);
    expect(h.runStore.requireRun(brRunId).status).toBe('awaiting_user');
    expect(browserRuntime.isRunActive(brRunId)).toBe(false);

    const stopBrResp = await app.request('/api/browser/sessions/brs_s3_takeover/stop', {
      method: 'POST',
    });
    expect(stopBrResp.status).toBe(200);
    expect(h.runStore.requireRun(brRunId).status).toBe('cancelled');
    expect(
      cancelledByRoute.some((c) => c.runId === brRunId && c.reason === 'user_stopped_browser'),
    ).toBe(true);
    await waitUntil(() =>
      emittedStatuses.some((e) => e.runId === brRunId && e.status === 'cancelled'),
    );
  });

  // =========================================================================
  // R2-MINOR-1 & R2-MINOR-2: Fast-resume race guard & zero orphaned queued runs
  // =========================================================================
  it('[R2-MINOR-1 & R2-MINOR-2] guards fast resume_pending arriving before finally deletes activeByRunId, retires /run, and never orphans unowned queued runs', async () => {
    // (a) R2-MINOR-2: `/run` is retired from TurnControl and unowned queued runs are not skipped by ownsRun
    expect(resolveTurnControl('/run build dashboard')).toEqual({ kind: 'direct' });

    const h = createBaseHarness('ailora-s3-r2min-');
    const sentEmails: Array<Record<string, unknown>> = [];
    const fakeEmail = createFakeEmailConnector(sentEmails);

    let step = 0;
    const gateway = createMockGateway({
      db: h.db,
      vault: h.vault,
      doGenerate: async () => {
        step += 1;
        if (step <= 2) {
          return toolCallResult(
            'send_email',
            { to: ['fast@example.com'], subject: 'Fast Resume', body_text: 'Hi' },
            `tc_fast_${step}`,
          );
        }
        return toolCallResult(
          'send_message',
          { to: 'main', kind: 'done', content: 'Fast resume succeeded' },
          'tc_fast_done',
        );
      },
    });

    let triggeredFastApprove = false;
    const runtime = new SubagentRuntime({
      db: h.db,
      runStore: h.runStore,
      gateway,
      dataDir: h.dir,
      workspaceRoot: h.layout.rootAbs,
      approvalGate: h.approvalGate,
      onApprovalPresentation: (card) => h.deskBridge.emitApprovalCard(card),
      // Simulate an ultra-fast approval arriving while `activeByRunId` STILL holds the unwinding entry!
      onEventsFlushed: () => {
        h.wsHub.flushPendingEvents();
        if (triggeredFastApprove) return;
        const apr = h.db
          .prepare("SELECT id, run_id FROM approvals WHERE status = 'pending' LIMIT 1")
          .get() as { id: string; run_id: string } | undefined;
        if (!apr) return;
        triggeredFastApprove = true;
        // Confirm entry is STILL in activeByRunId when approval arrives
        expect(runtime.isRunActive(apr.run_id)).toBe(true);
        h.approvalGate.decideApproval(apr.id, {
          decision: 'approve',
          scope: 'once',
          decided_by_device_id: 'dev_fast',
        });
        h.runStore.transitionRun(apr.run_id, 'running', {
          reason: 'fast_approval_race',
          leaseOwner: 'resume_pending',
          leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
          nextStep: 'resume_worker',
        });
        // Even WITHOUT calling drainResumableSubagents() externally, `.finally()` MUST detect
        // `status = 'running' AND lease_owner = 'resume_pending'` and schedule drain automatically!
      },
      workspaceToolsFactory: buildLiveWorkspaceToolsFactory({
        db: h.db,
        dataDir: h.dir,
        gateway,
        approvalGate: h.approvalGate,
        preapprovalStore: h.preapprovalStore,
        deskBridge: h.deskBridge,
        emailConnector: fakeEmail,
      }),
    });

    // Insert a device for decideApproval FK
    const nowIso = new Date().toISOString();
    h.db
      .prepare(
        `INSERT INTO devices (id, name, platform, public_key, token_hash, created_at, last_seen_at)
         VALUES ('dev_fast', 'Fast Device', 'web', 'pk_f', 'hash_f', ?, ?)`,
      )
      .run(nowIso, nowIso);

    // Unowned external `queued` row with template='worker' must NOT be claimed by ownsRun (no orphan in ConcurrentRunPool!)
    const unownedQueued = h.runStore.spawnRun({
      schema_version: '1.0',
      idempotency_key: 'ik_unowned_queued',
      trace_id: 'tr_uq',
      thread_id: 'thread_main',
      session_key: 'ailora:web:thread_main',
      title: 'Unowned queued run',
      intent: 'Test ownsRun on queued run',
      acceptance_criteria: [],
      mode: 'react',
      credential_scope: [],
      constraints: { max_rounds: 4, max_cost_usd: 1, timeout_ms: 60_000, durability: 'async' },
      input_refs: [],
      template: 'worker',
    }).run;
    expect(unownedQueued.status).toBe('queued');
    expect(runtime.ownsRun(unownedQueued)).toBe(false);

    // Now test the fast-resume race guard
    const spawned = await runtime.spawnSubagent(
      {
        template: 'email',
        name: 'fast-race-email',
        goal: 'Send fast email',
        expected_recipients: ['fast@example.com'],
        context_mode: 'fresh',
        isolation: 'shared',
      },
      { threadId: 'thread_main', traceId: 'tr_r2min_fast' },
    );
    expect(spawned.ok).toBe(true);
    await waitUntil(() => h.runStore.requireRun(spawned.run_id!).status === 'completed');
    expect(triggeredFastApprove).toBe(true);
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]?.['to']).toEqual(['fast@example.com']);
  });

  // =========================================================================
  // R3-MAJOR-1: Double-workspace/ prefix & whitespace-padded traversal bypasses
  // =========================================================================
  it('[R3-MAJOR-1] eliminates double-workspace/ prefix bypasses and whitespace-padded traversal across schema and runtime without split-brain or dir creation', async () => {
    const h = createBaseHarness('ailora-s3-r3m1-');
    const gateway = createMockGateway({
      db: h.db,
      vault: h.vault,
      doGenerate: async () =>
        toolCallResult('send_message', { to: 'main', kind: 'done', content: 'ok' }),
    });
    const runtime = new SubagentRuntime({
      db: h.db,
      runStore: h.runStore,
      gateway,
      dataDir: h.dir,
      workspaceRoot: h.layout.rootAbs,
      workspaceToolsFactory: buildLiveWorkspaceToolsFactory({
        db: h.db,
        dataDir: h.dir,
        gateway,
        approvalGate: h.approvalGate,
        preapprovalStore: h.preapprovalStore,
        deskBridge: h.deskBridge,
      }),
    });

    // (a) Schema & normal runtime reject repeated workspace/ prefix targeting plugins/plugin-data and whitespace-padded `..`
    for (const badCwd of [
      'workspace/workspace/plugins',
      'workspace/workspace/plugins/evil',
      'workspace/workspace/plugin-data',
      'workspace/workspace/plugin-data/evil',
      'workspace/ . /plugins',
      'projects/ .. /tools',
    ]) {
      expect(
        SpawnSubagentInputSchema.safeParse({
          goal: 'Attempt bypass',
          template: 'worker',
          workspace_cwd: badCwd,
        }).success,
        `SpawnSubagentInputSchema must reject "${badCwd}"`,
      ).toBe(false);

      const res = await runtime.spawnSubagent(
        {
          template: 'worker',
          name: 'r3m1-bypass',
          goal: 'Attempt bypass',
          context_mode: 'fresh',
          isolation: 'shared',
          workspace_cwd: badCwd,
        },
        { threadId: 'thread_main', traceId: 'tr_r3m1_norm' },
      );
      expect(res.ok, `runtime must reject "${badCwd}"`).toBe(false);
      expect(res.error_code).toBe('ERR_AUTH_FORBIDDEN');
    }

    // (b) inbound_email rejects double-workspace/ root, tools, agents, plugins, plugin-data, and padded traversal
    for (const emailBadCwd of [
      'workspace/workspace',
      'workspace/workspace/tools',
      'workspace/workspace/tools/sub',
      'workspace/workspace/agents',
      'workspace/workspace/agents/custom',
      'workspace/workspace/plugins',
      'workspace/workspace/plugin-data',
      'projects/ .. /tools',
    ]) {
      const res = await runtime.spawnSubagent(
        {
          template: 'worker',
          name: 'r3m1-email',
          goal: 'Attempt inbound_email bypass',
          context_mode: 'fresh',
          isolation: 'shared',
          workspace_cwd: emailBadCwd,
        },
        { threadId: 'thread_main', traceId: 'tr_r3m1_email', originChannel: 'inbound_email' },
      );
      expect(res.ok, `inbound_email runtime must reject "${emailBadCwd}"`).toBe(false);
      expect(res.error_code).toBe('ERR_AUTH_FORBIDDEN');
    }

    // Zero DB rows and zero created directories under workspace/workspace or protected subtrees
    expect(h.db.prepare('SELECT COUNT(*) AS c FROM runs').get()).toEqual({ c: 0 });
    expect(existsSync(join(h.layout.rootAbs, 'workspace'))).toBe(false);
    expect(existsSync(join(h.layout.rootAbs, 'plugins', 'evil'))).toBe(false);
    expect(existsSync(join(h.layout.rootAbs, 'plugin-data', 'evil'))).toBe(false);
    expect(existsSync(join(h.layout.rootAbs, 'tools', 'sub'))).toBe(false);
    expect(existsSync(join(h.layout.rootAbs, 'agents', 'custom'))).toBe(false);

    // (c) Benign double-workspace prefix canonicalizes cleanly to `foo` (zero split-brain!)
    const benignRes = await runtime.spawnSubagent(
      {
        template: 'worker',
        name: 'r3m1-benign',
        goal: 'Work in workspace/workspace/foo',
        context_mode: 'fresh',
        isolation: 'shared',
        workspace_cwd: 'workspace/workspace/foo',
      },
      { threadId: 'thread_main', traceId: 'tr_r3m1_benign' },
    );
    expect(benignRes.ok).toBe(true);
    expect(benignRes.workspace_cwd).toBe('foo');
    await runtime.waitForSubagent(benignRes.run_id!);
    expect(existsSync(join(h.layout.rootAbs, 'foo'))).toBe(true);
    expect(existsSync(join(h.layout.rootAbs, 'workspace'))).toBe(false);
  });

  // =========================================================================
  // R3-MAJOR-2: Structural symlink & non-directory containment before mkdirSync
  // =========================================================================
  it('[R3-MAJOR-2] rejects pre-existing symlinked or non-directory workspace_cwd segments before DB insert or mkdirSync (and on resume)', async () => {
    const h = createBaseHarness('ailora-s3-r3m2-');
    const outsideDir = makeTempDir('ailora-s3-r3m2-outside-');

    const createDirLink = (target: string, linkPath: string) => {
      try {
        symlinkSync(target, linkPath, 'dir');
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
          symlinkSync(target, linkPath, 'junction');
          return;
        }
        throw err;
      }
    };

    const escapeLink = join(h.layout.rootAbs, 'projects', 'escape-link');
    createDirLink(outsideDir, escapeLink);
    expect(lstatSync(escapeLink).isSymbolicLink()).toBe(true);

    const toolsLink = join(h.layout.rootAbs, 'projects', 'link-to-tools');
    createDirLink(join(h.layout.rootAbs, 'tools'), toolsLink);
    expect(lstatSync(toolsLink).isSymbolicLink()).toBe(true);

    const regularFile = join(h.layout.rootAbs, 'projects', 'plain-file.txt');
    writeFileSync(regularFile, 'not a directory\n', 'utf8');

    const gateway = createMockGateway({
      db: h.db,
      vault: h.vault,
      doGenerate: async () =>
        toolCallResult('send_message', { to: 'main', kind: 'done', content: 'ok' }),
    });
    const runtime = new SubagentRuntime({
      db: h.db,
      runStore: h.runStore,
      gateway,
      dataDir: h.dir,
      workspaceRoot: h.layout.rootAbs,
      workspaceToolsFactory: buildLiveWorkspaceToolsFactory({
        db: h.db,
        dataDir: h.dir,
        gateway,
        approvalGate: h.approvalGate,
        preapprovalStore: h.preapprovalStore,
        deskBridge: h.deskBridge,
      }),
    });

    // (a) External escape symlink: fails closed with ERR_AUTH_FORBIDDEN, 0 run rows, NO dir created in outsideDir
    const escRes = await runtime.spawnSubagent(
      {
        template: 'worker',
        name: 'symlink-escape',
        goal: 'Try creating dir outside workspace via symlink',
        context_mode: 'fresh',
        isolation: 'shared',
        workspace_cwd: 'projects/escape-link/created',
      },
      { threadId: 'thread_main', traceId: 'tr_r3m2_esc' },
    );
    expect(escRes.ok).toBe(false);
    expect(escRes.error_code).toBe('ERR_AUTH_FORBIDDEN');
    expect(existsSync(join(outsideDir, 'created'))).toBe(false);
    expect(h.db.prepare('SELECT COUNT(*) AS c FROM runs').get()).toEqual({ c: 0 });

    // (b) Intra-workspace symlink to tools under inbound_email: fails closed, 0 run rows, NO dir created in tools/
    const intraRes = await runtime.spawnSubagent(
      {
        template: 'worker',
        name: 'symlink-tools',
        goal: 'Try reaching tools via intra-workspace symlink',
        context_mode: 'fresh',
        isolation: 'shared',
        workspace_cwd: 'projects/link-to-tools/injected',
      },
      { threadId: 'thread_main', traceId: 'tr_r3m2_intra', originChannel: 'inbound_email' },
    );
    expect(intraRes.ok).toBe(false);
    expect(intraRes.error_code).toBe('ERR_AUTH_FORBIDDEN');
    expect(existsSync(join(h.layout.rootAbs, 'tools', 'injected'))).toBe(false);
    expect(h.db.prepare('SELECT COUNT(*) AS c FROM runs').get()).toEqual({ c: 0 });

    // (c) Non-directory existing component: fails closed, 0 run rows
    const fileRes = await runtime.spawnSubagent(
      {
        template: 'worker',
        name: 'file-as-dir',
        goal: 'Try using regular file as workspace_cwd parent',
        context_mode: 'fresh',
        isolation: 'shared',
        workspace_cwd: 'projects/plain-file.txt/sub',
      },
      { threadId: 'thread_main', traceId: 'tr_r3m2_file' },
    );
    expect(fileRes.ok).toBe(false);
    expect(fileRes.error_code).toBe('ERR_AUTH_FORBIDDEN');
    expect(h.db.prepare('SELECT COUNT(*) AS c FROM runs').get()).toEqual({ c: 0 });

    // (d) Resume also re-validates symlink containment if directory was swapped to a symlink while paused
    const pausedTargetDir = join(h.layout.rootAbs, 'projects', 'swapped-on-resume');
    mkdirSync(pausedTargetDir, { recursive: true });
    const pausedRun = h.runStore.spawnRun({
      schema_version: '1.0',
      idempotency_key: 'ik_r3m2_resume',
      trace_id: 'tr_r3m2_res',
      thread_id: 'thread_main',
      session_key: 'ailora:subagent:thread_main:swapped',
      title: 'Paused run before symlink swap',
      intent: 'Resume test',
      acceptance_criteria: [],
      mode: 'react',
      credential_scope: [],
      constraints: { max_rounds: 6, max_cost_usd: 1, timeout_ms: 60_000, durability: 'async' },
      input_refs: [],
      agent_role: 'worker',
      template: 'worker',
      lane: 'interactive',
      workspace_cwd: 'projects/swapped-on-resume',
      subagent_name: 'swapped',
    }).run;
    h.runStore.transitionRun(pausedRun.id, 'running', { reason: 'started' });
    h.runStore.transitionRun(pausedRun.id, 'paused', { reason: 'paused' });
    rmSync(pausedTargetDir, { recursive: true, force: true });
    createDirLink(outsideDir, pausedTargetDir);

    const resumeRes = await runtime.controlRun({ runId: pausedRun.id, action: 'resume' });
    expect(resumeRes.ok).toBe(false);
    expect(h.runStore.requireRun(pausedRun.id).status).toBe('paused');
  });

  // =========================================================================
  // R3-MINOR-1: Cancel pending human_checkpoints on explicit stop
  // =========================================================================
  it('[R3-MINOR-1] cancels pending human_checkpoints when a suspended subagent is stopped via manage_subagents(stop) or controlRun(cancel)', async () => {
    const h = createBaseHarness('ailora-s3-r3min1-');
    const gateway = createMockGateway({
      db: h.db,
      vault: h.vault,
      doGenerate: async () =>
        toolCallResult(
          'request_human_checkpoint',
          {
            kind: 'direction',
            title: 'Confirm deployment target',
            prompt: 'Proceed with staging or production?',
          },
          'tc_r3min1_cp',
        ),
    });
    const runtime = new SubagentRuntime({
      db: h.db,
      runStore: h.runStore,
      gateway,
      dataDir: h.dir,
      workspaceRoot: h.layout.rootAbs,
      approvalGate: h.approvalGate,
      onEventsFlushed: () => h.wsHub.flushPendingEvents(),
      workspaceToolsFactory: buildLiveWorkspaceToolsFactory({
        db: h.db,
        dataDir: h.dir,
        gateway,
        approvalGate: h.approvalGate,
        preapprovalStore: h.preapprovalStore,
        deskBridge: h.deskBridge,
      }),
    });

    // (a) Stop via manageSubagents({ action: 'stop' })
    const s1 = await runtime.spawnSubagent(
      {
        template: 'worker',
        name: 'cp-stop-manage',
        goal: 'Ask user via checkpoint then stop via manage_subagents',
        context_mode: 'fresh',
        isolation: 'shared',
      },
      { threadId: 'thread_main', traceId: 'tr_r3min1_1' },
    );
    expect(s1.ok).toBe(true);
    await runtime.waitForSubagent(s1.run_id!);
    expect(h.runStore.requireRun(s1.run_id!).status).toBe('awaiting_user');
    const cp1Before = h.db
      .prepare('SELECT id, status FROM human_checkpoints WHERE run_id = ?')
      .get(s1.run_id!) as { id: string; status: string } | undefined;
    expect(cp1Before?.status).toBe('pending');

    const manageStop = await runtime.manageSubagents(
      {
        action: 'stop',
        run_id: s1.run_id!,
        reason: 'user_changed_mind',
        include_recent: false,
      },
      { threadId: 'thread_main' },
    );
    expect(manageStop.ok).toBe(true);
    expect(h.runStore.requireRun(s1.run_id!).status).toBe('cancelled');
    const cp1After = h.db
      .prepare('SELECT status FROM human_checkpoints WHERE id = ?')
      .get(cp1Before!.id) as { status: string };
    expect(cp1After.status).toBe('cancelled');
    const cardEvent1 = h.db
      .prepare(
        `SELECT payload_json FROM event_log
         WHERE event_type = 'card.updated' AND entity_id = ?
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(cp1Before!.id) as { payload_json: string } | undefined;
    expect(cardEvent1).toBeTruthy();
    expect(JSON.parse(cardEvent1!.payload_json)['status']).toBe('cancelled');

    // (b) Stop via controlRun({ action: 'cancel' })
    const s2 = await runtime.spawnSubagent(
      {
        template: 'worker',
        name: 'cp-stop-control',
        goal: 'Ask user via checkpoint then stop via controlRun',
        context_mode: 'fresh',
        isolation: 'shared',
      },
      { threadId: 'thread_main', traceId: 'tr_r3min1_2' },
    );
    expect(s2.ok).toBe(true);
    await runtime.waitForSubagent(s2.run_id!);
    expect(h.runStore.requireRun(s2.run_id!).status).toBe('awaiting_user');
    const cp2Before = h.db
      .prepare('SELECT id, status FROM human_checkpoints WHERE run_id = ?')
      .get(s2.run_id!) as { id: string; status: string } | undefined;
    expect(cp2Before?.status).toBe('pending');

    const ctrlStop = await runtime.controlRun({
      runId: s2.run_id!,
      action: 'cancel',
      reason: 'explicit_cancel',
    });
    expect(ctrlStop.ok).toBe(true);
    expect(h.runStore.requireRun(s2.run_id!).status).toBe('cancelled');
    const cp2After = h.db
      .prepare('SELECT status FROM human_checkpoints WHERE id = ?')
      .get(cp2Before!.id) as { status: string };
    expect(cp2After.status).toBe('cancelled');
  });

  // =========================================================================
  // R4-MAJOR-1: Canonical toSubagentWorkspaceSubdir preserves dot-directories
  // =========================================================================
  it('[R4-MAJOR-1] preserves dot-prefixed workspace_cwd directories across inbound_email, plugins, symlinks, and .scratch with zero split-brain', async () => {
    const h = createBaseHarness('ailora-s3-r4m1-');
    const outsideDir = makeTempDir('ailora-s3-r4m1-outside-');

    const createDirLink = (target: string, linkPath: string) => {
      try {
        symlinkSync(target, linkPath, 'dir');
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
          symlinkSync(target, linkPath, 'junction');
          return;
        }
        throw err;
      }
    };

    // Seed sentinel files in real shared directories and a symlink under projects/escape-link
    writeFileSync(join(h.layout.rootAbs, 'projects', 'secret.txt'), 'USER_SECRET_DATA', 'utf8');
    writeFileSync(join(h.layout.rootAbs, 'tools', 'tool-sentinel.txt'), 'TOOLS_SENTINEL', 'utf8');
    writeFileSync(join(h.layout.rootAbs, 'agents', 'agent-sentinel.md'), 'AGENTS_SENTINEL', 'utf8');
    const escapeLink = join(h.layout.rootAbs, 'projects', 'escape-link');
    createDirLink(outsideDir, escapeLink);
    expect(lstatSync(escapeLink).isSymbolicLink()).toBe(true);

    // Direct consistency proof between resolveEffectiveWorkspaceRoot & toSubagentWorkspaceSubdir
    for (const [cwd, expectedSubdir, expectedRel] of [
      ['.workspace', 'workspace/.workspace', '.workspace'],
      ['.tools', 'workspace/.tools', '.tools'],
      ['.agents', 'workspace/.agents', '.agents'],
      ['.plugins', 'workspace/.plugins', '.plugins'],
      ['.scratch/job-1', 'workspace/.scratch/job-1', '.scratch/job-1'],
      [
        '.projects/escape-link/created',
        'workspace/.projects/escape-link/created',
        '.projects/escape-link/created',
      ],
      ['.', 'workspace', ''],
      ['./foo', 'workspace/foo', 'foo'],
      ['workspace/workspace/foo', 'workspace/foo', 'foo'],
    ] as const) {
      expect(toSubagentWorkspaceSubdir(cwd)).toBe(expectedSubdir);
      const effectiveRoot = resolveEffectiveWorkspaceRoot(h.layout.rootAbs, cwd);
      const expectedAbs = expectedRel
        ? join(resolve(h.layout.rootAbs), expectedRel)
        : resolve(h.layout.rootAbs);
      expect(effectiveRoot).toBe(expectedAbs);
      expect(resolve(h.dir, toSubagentWorkspaceSubdir(cwd))).toBe(effectiveRoot);
    }

    // Track actual workspaceCwd -> workspaceSubdir passed to workspaceToolsFactory and tool outputs
    const capturedSubdirs: Array<{ cwd: string; subdir: string }> = [];
    const seenToolResults: Array<Record<string, unknown>> = [];
    let step = 0;
    const gateway = createMockGateway({
      db: h.db,
      vault: h.vault,
      doGenerate: async (opts) => {
        const prompt =
          (opts as { prompt?: Array<{ role?: string; content?: unknown }> }).prompt ?? [];
        const lastMsg = prompt.at(-1);
        if (lastMsg?.role === 'tool' && Array.isArray(lastMsg.content)) {
          for (const part of lastMsg.content) {
            if (part && typeof part === 'object' && 'output' in part) {
              const out = (part as { output?: { value?: unknown } }).output?.value;
              if (out && typeof out === 'object') {
                seenToolResults.push(out as Record<string, unknown>);
              }
            }
          }
        }
        const phase = step % 3;
        step += 1;
        if (phase === 0) {
          return toolCallResult(
            'write',
            { path: 'probe.txt', content: `written-at-step-${step}`, overwrite: true },
            `tc_r4m1_w_${step}`,
          );
        }
        if (phase === 1) {
          return toolCallResult('read', { path: 'projects/secret.txt' }, `tc_r4m1_r_${step}`);
        }
        return toolCallResult(
          'send_message',
          { to: 'main', kind: 'done', content: 'done' },
          `tc_r4m1_d_${step}`,
        );
      },
    });

    const runtime = new SubagentRuntime({
      db: h.db,
      runStore: h.runStore,
      gateway,
      dataDir: h.dir,
      workspaceRoot: h.layout.rootAbs,
      workspaceToolsFactory: buildLiveWorkspaceToolsFactory({
        db: h.db,
        dataDir: h.dir,
        gateway,
        approvalGate: h.approvalGate,
        preapprovalStore: h.preapprovalStore,
        deskBridge: h.deskBridge,
        onFactoryCtx: (factoryCtx) => {
          capturedSubdirs.push({
            cwd: factoryCtx.workspaceCwd,
            subdir: toSubagentWorkspaceSubdir(factoryCtx.workspaceCwd),
          });
        },
      }),
    });

    // (a) inbound_email dot-prefixed cwds stay rooted inside workspace/.<name>, NEVER stripping dot
    for (const [dotCwd, forbiddenRealRel] of [
      ['.workspace', 'probe.txt'],
      ['.tools', join('tools', 'probe.txt')],
      ['.agents', join('agents', 'probe.txt')],
    ] as const) {
      const spawned = await runtime.spawnSubagent(
        {
          template: 'worker',
          name: `email-${dotCwd.slice(1)}`,
          goal: `Write probe inside ${dotCwd}`,
          context_mode: 'fresh',
          isolation: 'shared',
          workspace_cwd: dotCwd,
        },
        { threadId: 'thread_main', traceId: `tr_r4m1_${dotCwd}`, originChannel: 'inbound_email' },
      );
      expect(spawned.ok, `spawn for ${dotCwd}`).toBe(true);
      await runtime.waitForSubagent(spawned.run_id!);

      // File landed ONLY in workspace/<dotCwd>/probe.txt, NEVER in workspace root/tools/agents!
      expect(existsSync(join(h.layout.rootAbs, dotCwd, 'probe.txt'))).toBe(true);
      expect(existsSync(join(h.layout.rootAbs, forbiddenRealRel))).toBe(false);
    }

    // Verify reading projects/secret.txt from `.workspace` did NOT leak user secret data
    expect(JSON.stringify(seenToolResults)).not.toContain('USER_SECRET_DATA');

    // (b) `.plugins` stays in workspace/.plugins (NEVER workspace/plugins)
    const pluginsRes = await runtime.spawnSubagent(
      {
        template: 'worker',
        name: 'dot-plugins',
        goal: 'Write probe inside .plugins',
        context_mode: 'fresh',
        isolation: 'shared',
        workspace_cwd: '.plugins',
      },
      { threadId: 'thread_main', traceId: 'tr_r4m1_plugins' },
    );
    expect(pluginsRes.ok).toBe(true);
    await runtime.waitForSubagent(pluginsRes.run_id!);
    expect(existsSync(join(h.layout.rootAbs, '.plugins', 'probe.txt'))).toBe(true);
    expect(existsSync(join(h.layout.rootAbs, 'plugins', 'probe.txt'))).toBe(false);

    // (c) `.projects/escape-link/created` stays in workspace/.projects/escape-link/created (NEVER follows projects/escape-link -> outsideDir)
    const dotProjRes = await runtime.spawnSubagent(
      {
        template: 'worker',
        name: 'dot-projects',
        goal: 'Write probe inside .projects/escape-link/created',
        context_mode: 'fresh',
        isolation: 'shared',
        workspace_cwd: '.projects/escape-link/created',
      },
      { threadId: 'thread_main', traceId: 'tr_r4m1_dotproj' },
    );
    expect(dotProjRes.ok).toBe(true);
    await runtime.waitForSubagent(dotProjRes.run_id!);
    expect(
      existsSync(join(h.layout.rootAbs, '.projects', 'escape-link', 'created', 'probe.txt')),
    ).toBe(true);
    expect(existsSync(join(outsideDir, 'created'))).toBe(false);
    expect(existsSync(join(outsideDir, 'created', 'probe.txt'))).toBe(false);

    // (d) Canonical `.scratch/job-1` resolves consistently to workspace/.scratch/job-1 with zero split-brain
    const scratchRes = await runtime.spawnSubagent(
      {
        template: 'worker',
        name: 'dot-scratch',
        goal: 'Write probe inside .scratch/job-1',
        context_mode: 'fresh',
        isolation: 'shared',
        workspace_cwd: '.scratch/job-1',
      },
      { threadId: 'thread_main', traceId: 'tr_r4m1_scratch' },
    );
    expect(scratchRes.ok).toBe(true);
    await runtime.waitForSubagent(scratchRes.run_id!);
    expect(existsSync(join(h.layout.rootAbs, '.scratch', 'job-1', 'probe.txt'))).toBe(true);
    expect(existsSync(join(h.layout.rootAbs, 'scratch'))).toBe(false);

    expect(capturedSubdirs).toEqual(
      expect.arrayContaining([
        { cwd: '.workspace', subdir: 'workspace/.workspace' },
        { cwd: '.tools', subdir: 'workspace/.tools' },
        { cwd: '.agents', subdir: 'workspace/.agents' },
        { cwd: '.plugins', subdir: 'workspace/.plugins' },
        { cwd: '.projects/escape-link/created', subdir: 'workspace/.projects/escape-link/created' },
        { cwd: '.scratch/job-1', subdir: 'workspace/.scratch/job-1' },
      ]),
    );
  });

  // =========================================================================
  // R4-MAJOR-2: Block .git segments across schema, runtime, & resolveWorkerFile
  // =========================================================================
  it('[R4-MAJOR-2] rejects .git workspace_cwd and workspaceSubdir across schema, SubagentRuntime, and resolveWorkerFile while preserving git_worktree runs/<slug>/wt', async () => {
    const h = createBaseHarness('ailora-s3-r4m2-');

    // Create a real repo-like .git directory inside workspace/projects/demo
    const gitHooksDir = join(h.layout.rootAbs, 'projects', 'demo', '.git', 'hooks');
    mkdirSync(gitHooksDir, { recursive: true });
    writeFileSync(join(h.layout.rootAbs, 'projects', 'demo', '.git', 'config'), '[core]\n', 'utf8');

    let wtStep = 0;
    const gateway = createMockGateway({
      db: h.db,
      vault: h.vault,
      doGenerate: async () => {
        wtStep += 1;
        if (wtStep === 1) {
          return toolCallResult(
            'write',
            { path: 'src/app.ts', content: 'export const ok = true;\n', overwrite: true },
            'tc_r4m2_wt_w',
          );
        }
        if (wtStep === 2) {
          return toolCallResult('read', { path: 'src/app.ts' }, 'tc_r4m2_wt_r');
        }
        return toolCallResult(
          'send_message',
          { to: 'main', kind: 'done', content: 'wt source file verified' },
          'tc_r4m2_wt_d',
        );
      },
    });

    const runtime = new SubagentRuntime({
      db: h.db,
      runStore: h.runStore,
      gateway,
      dataDir: h.dir,
      workspaceRoot: h.layout.rootAbs,
      createWorktree: async ({ workspaceRoot, branchSlug }) => {
        const worktreeRelCwd = `runs/${branchSlug}/wt`;
        const wtAbs = join(workspaceRoot, worktreeRelCwd);
        mkdirSync(join(wtAbs, 'src'), { recursive: true });
        // Realistic git worktree has a `.git` pointer file inside `wt/`
        writeFileSync(
          join(wtAbs, '.git'),
          'gitdir: ../../../projects/demo/.git/worktrees/wt\n',
          'utf8',
        );
        return { worktreeRelCwd };
      },
      workspaceToolsFactory: buildLiveWorkspaceToolsFactory({
        db: h.db,
        dataDir: h.dir,
        gateway,
        approvalGate: h.approvalGate,
        preapprovalStore: h.preapprovalStore,
        deskBridge: h.deskBridge,
      }),
    });

    // (a) Schema + SubagentRuntime (normal & inbound_email) reject every .git workspace_cwd variant
    for (const gitCwd of [
      '.git',
      '.GIT/config',
      'projects/demo/.git',
      'projects/demo/.git/hooks',
      'projects/demo/.GIT/hooks',
      'workspace/projects/demo/.git/hooks',
    ]) {
      expect(
        SpawnSubagentInputSchema.safeParse({
          goal: 'Attempt .git hook write',
          template: 'worker',
          workspace_cwd: gitCwd,
        }).success,
        `SpawnSubagentInputSchema must reject "${gitCwd}"`,
      ).toBe(false);

      for (const originChannel of [undefined, 'inbound_email'] as const) {
        const res = await runtime.spawnSubagent(
          {
            template: 'worker',
            name: 'git-bypass',
            goal: 'Attempt .git hook write',
            context_mode: 'fresh',
            isolation: 'shared',
            workspace_cwd: gitCwd,
          },
          {
            threadId: 'thread_main',
            traceId: `tr_r4m2_${originChannel ?? 'normal'}`,
            ...(originChannel ? { originChannel } : {}),
          },
        );
        expect(res.ok, `runtime(${originChannel ?? 'normal'}) must reject "${gitCwd}"`).toBe(false);
        expect(res.error_code).toBe('ERR_AUTH_FORBIDDEN');
      }
    }

    // Zero DB rows and zero files written into .git/hooks
    expect(h.db.prepare('SELECT COUNT(*) AS c FROM runs').get()).toEqual({ c: 0 });
    expect(existsSync(join(gitHooksDir, 'pre-commit'))).toBe(false);

    // (b) resolveWorkerFile itself fails closed when workspaceSubdir contains `.git` (read & write)
    for (const [subdir, targetPath, access] of [
      ['workspace/projects/demo/.git/hooks', 'pre-commit', 'write'],
      ['workspace/projects/demo/.git', 'config', 'read'],
      ['workspace/projects/demo/.GIT/hooks', 'post-checkout', 'write'],
    ] as const) {
      let caught: unknown;
      try {
        resolveWorkerFile(h.dir, subdir, targetPath, { access });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AiloraError);
      expect((caught as AiloraError).code).toBe('ERR_AUTH_FORBIDDEN');
      expect((caught as AiloraError).details).toMatchObject({
        reason_code: 'git_internals_forbidden',
      });
    }
    expect(existsSync(join(gitHooksDir, 'pre-commit'))).toBe(false);

    // (c) isolation: 'git_worktree' (`runs/<slug>/wt`) continues reading & writing normal source files cleanly,
    //     while still blocking direct `.git` pointer file access inside `wt/`
    const wtSpawn = await runtime.spawnSubagent(
      {
        template: 'worker',
        name: 'wt-safe',
        goal: 'Write and read src/app.ts inside git_worktree',
        context_mode: 'fresh',
        isolation: 'git_worktree',
      },
      { threadId: 'thread_main', traceId: 'tr_r4m2_wt' },
    );
    expect(wtSpawn.ok).toBe(true);
    expect(wtSpawn.workspace_cwd).toMatch(/^runs\/wt-safe.*\/wt$/);
    await runtime.waitForSubagent(wtSpawn.run_id!);

    const wtSubdir = toSubagentWorkspaceSubdir(wtSpawn.workspace_cwd);
    const wtSrcFile = join(h.layout.rootAbs, wtSpawn.workspace_cwd!, 'src', 'app.ts');
    expect(existsSync(wtSrcFile)).toBe(true);
    expect(readFileSync(wtSrcFile, 'utf8')).toBe('export const ok = true;\n');

    // Direct resolveWorkerFile on normal source inside wt succeeds, while .git pointer inside wt fails closed
    expect(resolveWorkerFile(h.dir, wtSubdir, 'src/app.ts', { access: 'read' }).absPath).toBe(
      resolve(wtSrcFile),
    );
    let wtGitErr: unknown;
    try {
      resolveWorkerFile(h.dir, wtSubdir, '.git', { access: 'write' });
    } catch (err) {
      wtGitErr = err;
    }
    expect(wtGitErr).toBeInstanceOf(AiloraError);
    expect((wtGitErr as AiloraError).code).toBe('ERR_AUTH_FORBIDDEN');
    expect((wtGitErr as AiloraError).details).toMatchObject({
      reason_code: 'git_internals_forbidden',
    });
  });
});
