import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tool, type ModelMessage, type ToolSet } from 'ai';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { DEFAULT_SANDBOX_IMAGE, WsServerFrameSchema, type WsServerFrame } from '@ailora/protocol';
import { ApprovalGate } from '../approval/index.js';
import { LocalWorkspaceExecClient } from '../capabilities/local-exec-client.js';
import {
  SandboxStatusProbe,
  deriveBuildProfileCapability,
  deriveEgressProfileCapability,
} from '../capabilities/sandbox-status.js';
import {
  assertPairedToolMessagesIntegrity,
  maskModelTrajectoryObservations,
  type MaskableModelMessage,
  type TemporaryVisualObservationInput,
} from '../config/context-masking.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import { PluginService } from '../db/plugin-store.js';
import { enqueueInboxItem } from '../db/thread-inbox-store.js';
import {
  buildLiveWorkspaceSnapshot,
  measureMainFixedPrefixTokens,
} from '../interaction/agent-core.js';
import { MainTurnRouter } from '../interaction/main-turn-router.js';
import { ThreadInboxCoordinator } from '../interaction/thread-inbox-coordinator.js';
import { RealtimeWsHub, type WsSendSink } from '../interaction/ws-hub.js';
import {
  ModelGateway,
  validateAndPersistProvidersV2,
  type GenerateChatRequest,
  type ModelRouteCandidate,
  type ProvidersConfigV2,
} from '../llm/index.js';
import { SubagentRuntime } from '../orchestrator/agent-loop-runtime.js';
import { RunStore } from '../orchestrator/checkpointer.js';
import { parseRunRecoveryState } from '../orchestrator/recovery.js';
import { MemorySteward, isHeartbeatNoReply } from '../steward/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';
import { runUnifiedAgentLoop } from '../worker/agent-loop.js';
import { createBuiltinWorkerTools } from '../worker/builtin-tools.js';
import { measureInlineMediaFootprint } from '../worker/context-compaction.js';
import { loadCustomSubagentTemplate } from '../worker/custom-agent-templates.js';

interface RecordedInvocation {
  readonly modelId: string;
  readonly provider: string;
  readonly reasoningEffort: string | undefined;
  readonly reqMaxOutputTokens: number | undefined;
  readonly reqSubagentTemplate: string | undefined;
  readonly reqSubagentBaseTemplate: string | undefined;
}

function createTwoTierProvidersBase(): ProvidersConfigV2 {
  return {
    version: 2,
    providers: [
      {
        id: 'prv_main',
        name: 'OpenAI Primary',
        providerKind: 'openai',
        apiProtocol: 'openai_responses',
        credentialHandle: 'cred://prv_main',
        enabled: true,
        models: [
          {
            id: 'm_main',
            modelId: 'gpt-5.4',
            kind: 'chat',
            smartConfig: false,
            reasoningLevels: ['low', 'medium', 'high'],
            reasoningEffort: 'medium',
            inputCostPer1M: 0,
            outputCostPer1M: 0,
            enabled: true,
          },
          {
            id: 'm_email',
            modelId: 'gpt-4o-mini',
            kind: 'chat',
            smartConfig: false,
            reasoningLevels: [],
            reasoningEffort: 'default',
            inputCostPer1M: 0,
            outputCostPer1M: 0,
            enabled: true,
          },
        ],
      },
      {
        id: 'prv_alt',
        name: 'Anthropic Subagent',
        providerKind: 'anthropic',
        apiProtocol: 'anthropic_messages',
        credentialHandle: 'cred://prv_alt',
        enabled: true,
        models: [
          {
            id: 'm_sub',
            modelId: 'claude-sonnet-4-5',
            kind: 'chat',
            smartConfig: false,
            reasoningLevels: ['low', 'medium', 'high'],
            reasoningEffort: 'medium',
            inputCostPer1M: 0,
            outputCostPer1M: 0,
            enabled: true,
          },
          {
            id: 'm_research',
            modelId: 'claude-haiku-4-5',
            kind: 'chat',
            smartConfig: false,
            reasoningLevels: ['low', 'medium'],
            reasoningEffort: 'low',
            inputCostPer1M: 0,
            outputCostPer1M: 0,
            enabled: true,
          },
        ],
      },
    ],
    assignments: {
      primaryModelRef: 'prv_main:m_main',
      dialogue: 'prv_main:m_main',
      worker: null,
      lightweightModelRef: null,
      router: null,
      watch: null,
      attention: null,
      quick: null,
    },
    scenarioReasoning: {
      dialogue: 'high',
    },
  };
}

function createHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-adr0124-stage2-'));
  const workspaceRoot = join(dir, 'workspace');
  mkdirSync(join(workspaceRoot, 'agents'), { recursive: true });
  mkdirSync(join(workspaceRoot, 'runs'), { recursive: true });
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const now = new Date().toISOString();
  db.prepare(
    `INSERT OR IGNORE INTO threads(id, kind, title, created_at, updated_at)
     VALUES ('thread_main', 'main', 'Main', ?, ?)`,
  ).run(now, now);

  const redactor = new SecretRedactor();
  const vault = new SealedVault(join(dir, 'vault.enc'), redactor);
  vault.create('stage2-two-tier-passphrase-1234');
  vault.setSecret('cred://prv_main', 'sk-stage2-main');
  vault.setSecret('cred://prv_alt', 'sk-stage2-alt');

  const invocations: RecordedInvocation[] = [];
  let lastGenerateReq: GenerateChatRequest | undefined;

  const buildGateway = () => {
    const gateway = new ModelGateway({
      db,
      vault,
      catalog: {},
      resolveLanguageModel: (route: ModelRouteCandidate) =>
        new MockLanguageModelV4({
          modelId: route.modelId,
          doGenerate: async () => {
            invocations.push({
              modelId: route.modelId,
              provider: route.provider,
              reasoningEffort: route.reasoningEffort,
              reqMaxOutputTokens: lastGenerateReq?.maxOutputTokens,
              reqSubagentTemplate: lastGenerateReq?.subagentTemplate,
              reqSubagentBaseTemplate: lastGenerateReq?.subagentBaseTemplate,
            });
            return {
              content: [{ type: 'text', text: `Done via ${route.modelId}` }],
              finishReason: { unified: 'stop', raw: 'stop' },
              usage: {
                inputTokens: { total: 40, noCache: 40, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 10, text: 10, reasoning: 0 },
              },
              warnings: [],
            };
          },
        }),
    });
    const origGenerateText = gateway.generateText.bind(gateway);
    vi.spyOn(gateway, 'generateText').mockImplementation(async (req) => {
      lastGenerateReq = req;
      return origGenerateText(req);
    });
    return gateway;
  };

  return {
    dir,
    workspaceRoot,
    db,
    vault,
    runStore: new RunStore(db),
    invocations,
    buildGateway,
    cleanup: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('ADR-0124 Stage 2 Seam A: Real 2-tier subagent routing in SubagentRuntime + AgentLoop', () => {
  it('resolves and invokes Main (follow-Main default), unified subagent override, per-template overrides, and custom baseTemplate with zero hidden maxOutputTokens or silent downgrade', async () => {
    const h = createHarness();
    try {
      // Seed a custom workspace subagent template inheriting base_template: research
      writeFileSync(
        join(h.workspaceRoot, 'agents', 'deep-analyst.md'),
        [
          '---',
          'name: deep-analyst',
          'description: Deep research specialist',
          'base_template: research',
          'tools: [read, glob, grep, send_message]',
          '---',
          'Inspect workspace files and report concise evidence to main.',
        ].join('\n'),
        'utf8',
      );

      // 1. Default 2-tier Follow Main: subagents inherit Main model (`gpt-5.4`) and Main
      //    reasoning_effort (`high`) with zero silent downgrade and zero maxOutputTokens cap.
      const baseV2 = createTwoTierProvidersBase();
      await validateAndPersistProvidersV2(h.db, baseV2);
      const gw1 = h.buildGateway();
      const rt1 = new SubagentRuntime({
        db: h.db,
        runStore: h.runStore,
        gateway: gw1,
        dataDir: h.dir,
        workspaceRoot: h.workspaceRoot,
      });

      const followMainSpawn = await rt1.spawnSubagent(
        {
          goal: 'Verify follow-Main routing',
          template: 'research',
          name: 'follow-main-research',
          context_mode: 'fresh',
          isolation: 'shared',
          runtime_backend: 'builtin',
        },
        { threadId: 'thread_main', traceId: 'tr_s2_follow_main' },
      );
      expect(followMainSpawn.ok).toBe(true);
      await rt1.waitForAllSubagents();

      expect(h.invocations).toHaveLength(1);
      expect(h.invocations[0]).toEqual({
        modelId: 'gpt-5.4',
        provider: 'openai',
        reasoningEffort: 'high',
        reqMaxOutputTokens: undefined,
        reqSubagentTemplate: 'research',
        reqSubagentBaseTemplate: 'research',
      });

      // 2. Unified Subagent Override: `assignments.worker` + `scenarioReasoning.creation`
      //    routes all subagents to `claude-sonnet-4-5` (`medium`) while Main stays `gpt-5.4` (`high`).
      h.invocations.length = 0;
      const unifiedSubV2: ProvidersConfigV2 = {
        ...baseV2,
        assignments: {
          ...baseV2.assignments,
          worker: 'prv_alt:m_sub',
        },
        scenarioReasoning: {
          dialogue: 'high',
          creation: 'medium',
        },
      };
      await validateAndPersistProvidersV2(h.db, unifiedSubV2);
      const gw2 = h.buildGateway();
      const rt2 = new SubagentRuntime({
        db: h.db,
        runStore: h.runStore,
        gateway: gw2,
        dataDir: h.dir,
        workspaceRoot: h.workspaceRoot,
      });

      const unifiedSpawn = await rt2.spawnSubagent(
        {
          goal: 'Verify unified subagent override',
          template: 'worker',
          name: 'unified-worker',
          context_mode: 'fresh',
          isolation: 'shared',
          runtime_backend: 'builtin',
        },
        { threadId: 'thread_main', traceId: 'tr_s2_unified' },
      );
      expect(unifiedSpawn.ok).toBe(true);
      await rt2.waitForAllSubagents();

      expect(h.invocations).toHaveLength(1);
      expect(h.invocations[0]).toEqual({
        modelId: 'claude-sonnet-4-5',
        provider: 'anthropic',
        reasoningEffort: 'medium',
        reqMaxOutputTokens: undefined,
        reqSubagentTemplate: 'worker',
        reqSubagentBaseTemplate: 'worker',
      });
      // Main route remains strictly Main (`gpt-5.4`)
      expect(gw2.getPrimaryRouteMeta('dialogue', 'balanced').route?.modelId).toBe('gpt-5.4');

      // 3. Per-Template Overrides (`research` -> `claude-haiku-4-5`/`low`, `worker` -> `gpt-5.4`/`high`,
      //    `browser` -> falls back to unified subagent `claude-sonnet-4-5`/`medium`,
      //    custom `deep-analyst` with `base_template: research` -> inherits `research` override!).
      h.invocations.length = 0;
      const perTplV2: ProvidersConfigV2 = {
        ...unifiedSubV2,
        subagentTemplateOverrides: {
          research: { modelRef: 'prv_alt:m_research', reasoningEffort: 'low' },
          worker: { modelRef: 'prv_main:m_main', reasoningEffort: 'high' },
          email: { modelRef: 'prv_main:m_email' },
        },
      };
      await validateAndPersistProvidersV2(h.db, perTplV2);
      const gw3 = h.buildGateway();
      const rt3 = new SubagentRuntime({
        db: h.db,
        runStore: h.runStore,
        gateway: gw3,
        dataDir: h.dir,
        workspaceRoot: h.workspaceRoot,
      });

      const resResearch = await rt3.spawnSubagent(
        {
          goal: 'Template override: research',
          template: 'research',
          name: 'tpl-research',
          context_mode: 'fresh',
          isolation: 'shared',
          runtime_backend: 'builtin',
        },
        { threadId: 'thread_main', traceId: 'tr_s2_tpl_research' },
      );
      expect(resResearch.ok).toBe(true);
      await rt3.waitForAllSubagents();

      const resWorker = await rt3.spawnSubagent(
        {
          goal: 'Template override: worker',
          template: 'worker',
          name: 'tpl-worker',
          context_mode: 'fresh',
          isolation: 'shared',
          runtime_backend: 'builtin',
        },
        { threadId: 'thread_main', traceId: 'tr_s2_tpl_worker' },
      );
      expect(resWorker.ok).toBe(true);
      await rt3.waitForAllSubagents();

      const resBrowser = await rt3.spawnSubagent(
        {
          goal: 'Template fallback: browser',
          template: 'browser',
          name: 'tpl-browser',
          context_mode: 'fresh',
          isolation: 'shared',
          runtime_backend: 'builtin',
        },
        { threadId: 'thread_main', traceId: 'tr_s2_tpl_browser' },
      );
      expect(resBrowser.ok).toBe(true);
      await rt3.waitForAllSubagents();

      const resCustom = await rt3.spawnSubagent(
        {
          goal: 'Custom template inheriting research override',
          template: 'deep-analyst',
          name: 'tpl-custom-analyst',
          context_mode: 'fresh',
          isolation: 'shared',
          runtime_backend: 'builtin',
        },
        { threadId: 'thread_main', traceId: 'tr_s2_tpl_custom' },
      );
      expect(resCustom.ok).toBe(true);
      await rt3.waitForAllSubagents();

      expect(h.invocations).toEqual([
        {
          modelId: 'claude-haiku-4-5',
          provider: 'anthropic',
          reasoningEffort: 'low',
          reqMaxOutputTokens: undefined,
          reqSubagentTemplate: 'research',
          reqSubagentBaseTemplate: 'research',
        },
        {
          modelId: 'gpt-5.4',
          provider: 'openai',
          reasoningEffort: 'high',
          reqMaxOutputTokens: undefined,
          reqSubagentTemplate: 'worker',
          reqSubagentBaseTemplate: 'worker',
        },
        {
          modelId: 'claude-sonnet-4-5',
          provider: 'anthropic',
          reasoningEffort: 'medium',
          reqMaxOutputTokens: undefined,
          reqSubagentTemplate: 'browser',
          reqSubagentBaseTemplate: 'browser',
        },
        {
          modelId: 'claude-haiku-4-5',
          provider: 'anthropic',
          reasoningEffort: 'low',
          reqMaxOutputTokens: undefined,
          reqSubagentTemplate: 'deep-analyst',
          reqSubagentBaseTemplate: 'research',
        },
      ]);
    } finally {
      h.cleanup();
    }
  });
});

describe('ADR-0124 Stage 3 Regression Suite: Plugin Agents, Egress/Build Profiles, Media Compaction, No-Reply & Recovery Steps', () => {
  it('BLOCK #2: loads & spawns installed plugin agents at depth 1 via SubagentRuntime + builtin tools and surfaces them in Layer-3 snapshot only', async () => {
    const h = createHarness();
    try {
      const baseV2 = createTwoTierProvidersBase();
      await validateAndPersistProvidersV2(h.db, baseV2);

      // Measure Layer-1 fixed prefix before plugin installation
      const prefixBefore = measureMainFixedPrefixTokens();

      // Install a real .claude-plugin/plugin.json package containing agents/code-auditor.md
      // that attempts to request forbidden tools (spawn_subagent, memory, present, manage_plugins)
      const pluginService = new PluginService(h.db, h.dir);
      const files = new Map<string, Buffer>([
        [
          '.claude-plugin/plugin.json',
          Buffer.from(
            JSON.stringify({
              name: 'audit-kit',
              displayName: 'Audit Kit',
              version: '1.0.0',
              description: 'Plugin providing depth-1 code-auditor specialist',
              agents: './agents',
            }),
            'utf8',
          ),
        ],
        [
          'agents/code-auditor.md',
          Buffer.from(
            [
              '---',
              'name: code-auditor',
              'description: Audits repository changes at depth 1.',
              'base_template: research',
              'tools: [read, glob, grep, spawn_subagent, memory, present, manage_plugins]',
              '---',
              'Audit changes concisely and send findings back via send_message.',
            ].join('\n'),
            'utf8',
          ),
        ],
      ]);
      const staged = pluginService.stageFiles(files, {
        sourceType: 'upload',
        sourceRef: 'audit-kit.zip',
      });
      const confirmed = pluginService.confirmStagedImport(staged.ticket_id, 'confirm', 'user');
      expect('cancelled' in confirmed).toBe(false);

      // 1. Layer-3 <workspace_snapshot> surfaces plugin_agents_enabled without touching Layer-1 prefix
      expect(measureMainFixedPrefixTokens()).toStrictEqual(prefixBefore);
      const snapshot = buildLiveWorkspaceSnapshot(h.db, null, 'thread_main');
      expect(snapshot).toContain('plugin_agents_enabled');
      expect(snapshot).toContain('code-auditor');
      expect(snapshot).toContain('base=research');
      expect(snapshot).toContain('Audits repository changes at depth 1.');

      // 2. loadCustomSubagentTemplate works both for `<dataDir>/workspace` and custom `<dir>/my-workspace` with explicit dataDir
      const viaDefault = loadCustomSubagentTemplate(h.workspaceRoot, 'code-auditor', {}, h.db);
      expect(viaDefault?.slug).toBe('code-auditor');
      expect(viaDefault?.baseTemplate).toBe('research');
      expect(viaDefault?.resolvedTools).toContain('read');
      expect(viaDefault?.resolvedTools).not.toContain('spawn_subagent');
      expect(viaDefault?.resolvedTools).not.toContain('memory');
      expect(viaDefault?.resolvedTools).not.toContain('present');
      expect(viaDefault?.resolvedTools).not.toContain('manage_plugins');

      const customNamedWorkspace = join(h.dir, 'my-workspace');
      mkdirSync(customNamedWorkspace, { recursive: true });
      const viaExplicitDataDir = loadCustomSubagentTemplate(
        customNamedWorkspace,
        'code-auditor',
        { dataDir: h.dir },
        h.db,
      );
      expect(viaExplicitDataDir?.slug).toBe('code-auditor');

      // 3. Live SubagentRuntime + createBuiltinWorkerTools executes plugin agent at depth 1 (not ERR_NOT_FOUND)
      let capturedToolNames: string[] = [];
      const approvalGate = new ApprovalGate(h.db);
      const gw = h.buildGateway();
      const rt = new SubagentRuntime({
        db: h.db,
        runStore: h.runStore,
        gateway: gw,
        dataDir: h.dir,
        workspaceRoot: h.workspaceRoot,
        workspaceToolsFactory: (factoryCtx) => {
          const built = createBuiltinWorkerTools(
            {
              runId: factoryCtx.runId ?? 'run_plugin_agent',
              threadId: factoryCtx.threadId,
              traceId: 'tr_s3_plugin_agent',
              title: 'plugin-agent-test',
              intent: 'audit',
              mode: 'react',
              adapter: 'builtin',
              acceptanceCriteria: [],
              inputRefs: [],
              workspaceSubdir: 'workspace',
              maxRounds: 4,
              maxCostUsd: 0.2,
              timeoutMs: 30_000,
              agentRole: 'worker',
              metadata: { template: factoryCtx.template ?? 'code-auditor' },
            },
            {
              db: h.db,
              dataDir: h.dir,
              gateway: gw,
              approvalGate,
              sandboxImage: DEFAULT_SANDBOX_IMAGE,
              sandboxAvailable: false,
              abortSignal: factoryCtx.abortSignal ?? new AbortController().signal,
              drainSteers: () => [],
            },
            { template: factoryCtx.template ?? 'code-auditor' },
          );
          capturedToolNames = Object.keys(built.tools);
          return built;
        },
      });

      const spawned = await rt.spawnSubagent(
        {
          goal: 'Run plugin code-auditor specialist',
          template: 'code-auditor',
          name: 'plugin-auditor-run',
          context_mode: 'fresh',
          isolation: 'shared',
          runtime_backend: 'builtin',
        },
        { threadId: 'thread_main', traceId: 'tr_s3_plugin_agent' },
      );
      expect(spawned.ok).toBe(true);
      await rt.waitForAllSubagents();

      expect(h.invocations).toHaveLength(1);
      expect(h.invocations[0]?.reqSubagentTemplate).toBe('code-auditor');
      expect(h.invocations[0]?.reqSubagentBaseTemplate).toBe('research');
      expect(capturedToolNames).toContain('read');
      expect(capturedToolNames).not.toContain('spawn_subagent');
      expect(capturedToolNames).not.toContain('memory');
      expect(capturedToolNames).not.toContain('present');
      expect(capturedToolNames).not.toContain('manage_plugins');
      // Research base template enforces read-only toolset (no shell/write)
      expect(capturedToolNames).not.toContain('shell');
    } finally {
      h.cleanup();
    }
  });

  it('Major #3 & QA #1: LocalWorkspaceExecClient honors AILORA_SANDBOX_ALLOW_BUILD_NETWORK and AILORA_SANDBOX_ALLOW_EGRESS independently', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-s3-local-exec-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    const approvalGate = new ApprovalGate(db);
    try {
      const clientBuildOffEgressOn = new LocalWorkspaceExecClient({
        dataDir: join(dir, 'exec-1'),
        approvalGate,
        baseEnv: {
          AILORA_SANDBOX_ALLOW_BUILD_NETWORK: 'false',
          AILORA_SANDBOX_ALLOW_EGRESS: 'true',
        },
      });
      const h1 = await clientBuildOffEgressOn.health();
      expect(h1.build_profile?.enabled).toBe(false);
      expect(h1.egress_profile?.enabled).toBe(true);
      const snap1 = await new SandboxStatusProbe(clientBuildOffEgressOn).refresh();
      expect(snap1.sandbox_ready).toBe(true);
      expect(deriveBuildProfileCapability(snap1).available).toBe(false);
      expect(deriveEgressProfileCapability(snap1).available).toBe(true);

      await expect(
        clientBuildOffEgressOn.execJob(
          {
            job_id: 'job_s3_build_blocked',
            run_id: 'run_s3_build_blocked',
            image: DEFAULT_SANDBOX_IMAGE,
            workspace_subdir: 'workspace',
            env_safe: {},
            command: ['node', '-e', 'console.log(1)'],
            network_profile: 'build',
            timeout_ms: 5_000,
          },
          { use_case: 'worker_shell_exec', permission_mode: 'auto', risk_tier: 'low' },
        ),
      ).rejects.toThrow(/build network profile is disabled/i);

      const clientEgressOff = new LocalWorkspaceExecClient({
        dataDir: join(dir, 'exec-2'),
        approvalGate,
        baseEnv: {
          AILORA_SANDBOX_ALLOW_BUILD_NETWORK: 'true',
          AILORA_SANDBOX_ALLOW_EGRESS: 'false',
        },
      });
      const h2 = await clientEgressOff.health();
      expect(h2.build_profile?.enabled).toBe(true);
      expect(h2.egress_profile?.enabled).toBe(false);
      const snap2 = await new SandboxStatusProbe(clientEgressOff).refresh();
      expect(snap2.sandbox_ready).toBe(true);
      expect(deriveBuildProfileCapability(snap2).available).toBe(true);
      expect(deriveEgressProfileCapability(snap2).available).toBe(false);

      await expect(
        clientEgressOff.execJob(
          {
            job_id: 'job_s3_egress_blocked',
            run_id: 'run_s3_egress_blocked',
            image: DEFAULT_SANDBOX_IMAGE,
            workspace_subdir: 'workspace',
            env_safe: {},
            command: ['node', '-e', 'console.log(1)'],
            network_profile: 'egress',
            egress_allowlist: ['api.github.com'],
            timeout_ms: 5_000,
          },
          { use_case: 'worker_shell_exec', permission_mode: 'auto', risk_tier: 'low' },
        ),
      ).rejects.toThrow(/egress network profile is disabled/i);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Major #4: AgentLoop enforces <=32 inline images and masks type:"image" tool-results even in a single-step visual batch', async () => {
    const h = createHarness();
    try {
      const baseV2 = createTwoTierProvidersBase();
      await validateAndPersistProvidersV2(h.db, baseV2);

      // 1. Unit check: maskModelTrajectoryObservations masks `type: 'image'` inside `tool-result` content
      const rawTrajectory: MaskableModelMessage[] = [
        { role: 'user', content: 'Inspect images' },
        {
          role: 'assistant',
          content: [{ type: 'tool-call', toolCallId: 'tc_img_1', toolName: 'read', input: {} }],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'tc_img_1',
              toolName: 'read',
              output: {
                type: 'content',
                value: [{ type: 'image', data: 'iVBORw0KGgo=', mediaType: 'image/png' }],
              },
            },
          ],
        },
      ];
      const masked = maskModelTrajectoryObservations(rawTrajectory, {
        keepRecentUnits: 0,
        maskTemporaryVisuals: false,
        binaryOnly: true,
      });
      expect(assertPairedToolMessagesIntegrity(masked).ok).toBe(true);
      const maskedToolText = JSON.stringify(masked[2]);
      expect(maskedToolText).toContain('tool_observation_stub');
      expect(maskedToolText).not.toContain('iVBORw0KGgo=');

      // 2. Single-step openai_chat visual batch exceeding 32 images: outgoing step-2 request NEVER exceeds ceiling
      const seenOutgoingFootprints: Array<{ images: number; bytes: number }> = [];
      let callCount = 0;
      const gw = new ModelGateway({
        db: h.db,
        vault: h.vault,
        catalog: {
          balanced: [
            {
              provider: 'openai_compatible',
              modelId: 'gpt-5.4-compat',
              credentialHandle: 'cred://prv_main',
              baseUrl: 'https://127.0.0.1:19999/v1',
              apiProtocol: 'openai_chat',
              inputCostPer1M: 0,
              outputCostPer1M: 0,
            },
          ],
        },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            modelId: 'gpt-5.4-compat',
            doGenerate: async () => {
              callCount += 1;
              if (callCount === 1) {
                return {
                  content: [
                    {
                      type: 'tool-call',
                      toolCallId: 'tc_burst',
                      toolName: 'burst_images',
                      input: '{}',
                    },
                  ],
                  finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
                  usage: {
                    inputTokens: { total: 40, noCache: 40, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 10, text: 10, reasoning: 0 },
                  },
                  warnings: [],
                };
              }
              return {
                content: [{ type: 'text', text: 'Reviewed safely.' }],
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 40, noCache: 40, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 10, text: 10, reasoning: 0 },
                },
                warnings: [],
              };
            },
          }),
      });
      const origGenerate = gw.generateText.bind(gw);
      vi.spyOn(gw, 'generateText').mockImplementation(async (req) => {
        if (req.messages) {
          const fp = measureInlineMediaFootprint(req.messages as readonly ModelMessage[]);
          seenOutgoingFootprints.push({ images: fp.imageCount, bytes: fp.totalBinaryBytes });
        }
        return origGenerate(req);
      });

      const pendingVisuals: TemporaryVisualObservationInput[] = [];
      const tinyPng = Buffer.from(
        '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489' +
          '0000000d49444154789c6360000000020001e221bc330000000049454e44ae426082',
        'hex',
      );
      const tools: ToolSet = {
        burst_images: tool({
          description: 'Produce 35 inline images in one step',
          inputSchema: z.object({}),
          execute: async () => {
            for (let i = 0; i < 35; i += 1) {
              pendingVisuals.push({
                path: `frame-${i}.png`,
                mimeType: 'image/png',
                imageBytes: tinyPng,
                summary: `frame ${i}`,
              });
            }
            return { ok: true, count: 35 };
          },
        }),
      };

      const res = await runUnifiedAgentLoop({
        role: 'subagent',
        template: 'research',
        traceId: 'tr_s3_media_cap',
        threadId: 'thread_main',
        gateway: gw,
        scenario: 'dialogue',
        tier: 'balanced',
        apiProtocol: 'openai_chat',
        systemPrompt: 'Inspect safely.',
        initialMessages: [{ role: 'user', content: 'Run burst_images' }],
        tools,
        streaming: false,
        maxSteps: 4,
        inlineImageMaxCount: 32,
        consumePendingVisualObservations: () => pendingVisuals.splice(0),
      });

      expect(res.status).toBe('completed');
      expect(seenOutgoingFootprints).toHaveLength(2);
      expect(seenOutgoingFootprints[1]!.images).toBeLessThanOrEqual(32);
      expect(res.stage1MaskCompactions ?? 0).toBeGreaterThanOrEqual(1);
    } finally {
      h.cleanup();
    }
  });

  it('Minor #8a: suppresses punctuated [NO_REPLY]. / [NO_REPLY]。 / NO_REPLY without leaking WS deltas while streaming normal "no..." replies cleanly', async () => {
    expect(isHeartbeatNoReply('[NO_REPLY].')).toBe(true);
    expect(isHeartbeatNoReply('[NO_REPLY]。')).toBe(true);
    expect(isHeartbeatNoReply('NO_REPLY')).toBe(true);
    expect(isHeartbeatNoReply('no_reply!')).toBe(true);
    expect(isHeartbeatNoReply('no problem, here is your update')).toBe(false);

    const h = createHarness();
    try {
      const sequences: ReadonlyArray<readonly string[]> = [
        ['[NO_', 'REPLY]', '.'],
        ['NO_', 'REPLY', '。'],
        ['not ', 'a sentinel, actual update!'],
      ];
      let seqIdx = 0;
      const chunkedStream = (chunks: readonly string[]) =>
        simulateReadableStream({
          chunks: [
            { type: 'text-start', id: 'txt_1' },
            ...chunks.map((delta) => ({ type: 'text-delta', id: 'txt_1', delta })),
            { type: 'text-end', id: 'txt_1' },
            {
              type: 'finish',
              finishReason: { unified: 'stop', raw: 'stop' },
              usage: {
                inputTokens: { total: 30, noCache: 30, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 10, text: 10, reasoning: 0 },
              },
            },
          ] as never,
        });

      const gateway = new ModelGateway({
        db: h.db,
        vault: h.vault,
        catalog: {
          balanced: [
            {
              provider: 'openai',
              modelId: 'gpt-5.4',
              credentialHandle: 'cred://prv_main',
              inputCostPer1M: 0,
              outputCostPer1M: 0,
            },
          ],
        },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doStream: async () => {
              const seq = sequences[seqIdx] ?? ['done'];
              seqIdx += 1;
              return { stream: chunkedStream(seq) as never };
            },
          }) as never,
      });

      const wsHub = new RealtimeWsHub(h.db);
      const frames: WsServerFrame[] = [];
      const sink: WsSendSink = {
        readyState: 1,
        send: (raw) => frames.push(WsServerFrameSchema.parse(JSON.parse(raw))),
      };
      wsHub.addClient(sink);
      const steward = new MemorySteward(h.db, gateway);
      const router = new MainTurnRouter(h.db, h.runStore, steward, gateway, wsHub, undefined, {
        dataDir: h.dir,
      });
      const coordinator = new ThreadInboxCoordinator({
        db: h.db,
        wsHub,
        onExecuteTurn: (threadId, batch, ctx) => router.executeInboxTurn(threadId, batch, ctx),
      });
      try {
        // Turn 1: chunked `[NO_REPLY].` -> suppressed cleanly
        enqueueInboxItem(h.db, {
          threadId: 'thread_main',
          kind: 'routine_event',
          senderRole: 'routine',
          priority: -10,
          payload: {
            allow_no_reply: true,
            title: 'heartbeat',
            summary: 'Heartbeat check 1',
            prompt: 'Heartbeat check 1',
          },
        });
        coordinator.wakeThread('thread_main');
        await coordinator.waitForThreadIdle('thread_main');

        // Turn 2: chunked `NO_REPLY。` -> suppressed cleanly
        enqueueInboxItem(h.db, {
          threadId: 'thread_main',
          kind: 'routine_event',
          senderRole: 'routine',
          priority: -10,
          payload: {
            allow_no_reply: true,
            title: 'heartbeat',
            summary: 'Heartbeat check 2',
            prompt: 'Heartbeat check 2',
          },
        });
        coordinator.wakeThread('thread_main');
        await coordinator.waitForThreadIdle('thread_main');

        expect(
          frames.filter(
            (f) =>
              f.kind === 'chat.delta' ||
              (f.kind === 'event' && f.event.event_type === 'message.created'),
          ),
        ).toHaveLength(0);
        expect(
          h.db.prepare("SELECT COUNT(*) AS c FROM messages WHERE thread_id = 'thread_main'").get(),
        ).toEqual({ c: 0 });

        // Turn 3: normal text starting with `no` -> streams & persists cleanly
        enqueueInboxItem(h.db, {
          threadId: 'thread_main',
          kind: 'routine_event',
          senderRole: 'routine',
          priority: -10,
          payload: {
            allow_no_reply: true,
            title: 'heartbeat',
            summary: 'Heartbeat check 3',
            prompt: 'Heartbeat check 3',
          },
        });
        coordinator.wakeThread('thread_main');
        await coordinator.waitForThreadIdle('thread_main');

        expect(frames.some((f) => f.kind === 'chat.delta')).toBe(true);
        const persisted = h.db
          .prepare("SELECT content_json FROM messages WHERE thread_id = 'thread_main'")
          .all() as Array<{ content_json: string }>;
        expect(persisted).toHaveLength(1);
        expect(JSON.parse(persisted[0]!.content_json).text).toContain('not a sentinel');
      } finally {
        await coordinator.shutdown();
      }
    } finally {
      h.cleanup();
    }
  });

  it('Minor QA #2: updates runs.recovery_state_json.cumulative_steps and clears paused_reason when a resumed step_checkpoint subagent completes', async () => {
    const h = createHarness();
    try {
      const baseV2 = createTwoTierProvidersBase();
      await validateAndPersistProvidersV2(h.db, baseV2);

      let generateCalls = 0;
      const gateway = new ModelGateway({
        db: h.db,
        vault: h.vault,
        catalog: {
          balanced: [
            {
              provider: 'openai',
              modelId: 'gpt-5.4',
              credentialHandle: 'cred://prv_main',
              inputCostPer1M: 0,
              outputCostPer1M: 0,
            },
          ],
        },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            modelId: 'gpt-5.4',
            doGenerate: async () => {
              generateCalls += 1;
              if (generateCalls <= 2) {
                return {
                  content: [
                    {
                      type: 'tool-call',
                      toolCallId: `tc_step_${generateCalls}`,
                      toolName: 'noop_step',
                      input: JSON.stringify({ n: generateCalls }),
                    },
                  ],
                  finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
                  usage: {
                    inputTokens: { total: 40, noCache: 40, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 10, text: 10, reasoning: 0 },
                  },
                  warnings: [],
                };
              }
              return {
                content: [{ type: 'text', text: 'Completed on segment 2.' }],
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 40, noCache: 40, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 10, text: 10, reasoning: 0 },
                },
                warnings: [],
              };
            },
          }),
      });

      const rt = new SubagentRuntime({
        db: h.db,
        runStore: h.runStore,
        gateway,
        dataDir: h.dir,
        workspaceRoot: h.workspaceRoot,
        workspaceToolsFactory: () => ({
          tools: {
            noop_step: tool({
              description: 'Deterministic single step',
              inputSchema: z.object({ n: z.number() }),
              execute: async ({ n }) => ({ ok: true, step: n }),
            }),
          },
          cleanup: async () => undefined,
        }),
      });

      // Segment 1 (max_rounds: 2) hits step_checkpoint with cumulative_steps = 2
      const spawned = await rt.spawnSubagent(
        {
          goal: 'Multi-segment task',
          template: 'worker',
          name: 'checkpoint-recovery-sync',
          context_mode: 'fresh',
          isolation: 'shared',
          runtime_backend: 'builtin',
          max_rounds: 2,
        },
        { threadId: 'thread_main', traceId: 'tr_s3_ckpt_1' },
      );
      expect(spawned.ok).toBe(true);
      await rt.waitForAllSubagents();

      const runId = spawned.run_id!;
      const pausedRow = h.db
        .prepare('SELECT status, recovery_state_json FROM runs WHERE id = ?')
        .get(runId) as { status: string; recovery_state_json: string | null };
      expect(pausedRow.status).toBe('paused');
      const pausedRecovery = parseRunRecoveryState(pausedRow.recovery_state_json);
      expect(pausedRecovery?.paused_reason).toBe('step_checkpoint');
      expect(pausedRecovery?.cumulative_steps).toBe(2);

      // Segment 2 resumes and completes in 1 more step -> cumulative_steps MUST update to 3 & clear paused_reason
      const resumed = await rt.manageSubagents(
        {
          action: 'resume',
          run_id: runId,
          instruction: 'Continue and finish',
          include_recent: false,
        },
        { threadId: 'thread_main' },
      );
      expect(resumed.ok).toBe(true);
      await rt.waitForAllSubagents();

      const doneRow = h.db
        .prepare('SELECT status, recovery_state_json FROM runs WHERE id = ?')
        .get(runId) as { status: string; recovery_state_json: string | null };
      expect(doneRow.status).toBe('completed');
      const doneRecovery = parseRunRecoveryState(doneRow.recovery_state_json);
      expect(doneRecovery?.cumulative_steps).toBe(3);
      expect(doneRecovery?.paused_reason).toBeUndefined();
    } finally {
      h.cleanup();
    }
  });

  it('[Major-3] legacy scenarioReasoning default entries for steward/watch/quick follow Main reasoning effort without silent downgrade', async () => {
    const h = createHarness();
    try {
      const legacyDefaultV2: ProvidersConfigV2 = {
        ...createTwoTierProvidersBase(),
        scenarioReasoning: {
          dialogue: 'high',
          steward: 'default',
          watch: 'default',
          quick: 'default',
        },
      };
      await validateAndPersistProvidersV2(h.db, legacyDefaultV2);
      const gw = h.buildGateway();

      for (const scenario of ['steward', 'watch', 'quick'] as const) {
        h.invocations.length = 0;
        await gw.generateText({
          tier: 'fast_cheap',
          scenario,
          plane: 'steward',
          traceId: `tr_legacy_default_${scenario}`,
          prompt: `check ${scenario}`,
        });
        expect(h.invocations).toHaveLength(1);
        expect(h.invocations[0]).toMatchObject({
          modelId: 'gpt-5.4',
          provider: 'openai',
          reasoningEffort: 'high',
        });
      }
    } finally {
      h.cleanup();
    }
  });
});
