import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it, vi } from 'vitest';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import {
  ModelGateway,
  validateAndPersistProvidersV2,
  type GenerateChatRequest,
  type ModelRouteCandidate,
  type ProvidersConfigV2,
} from '../llm/index.js';
import { SubagentRuntime } from '../orchestrator/agent-loop-runtime.js';
import { RunStore } from '../orchestrator/checkpointer.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';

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
