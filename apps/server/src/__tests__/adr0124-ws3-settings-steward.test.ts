import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { describe, expect, it } from 'vitest';
import {
  HEARTBEAT_INBOX_PRIORITY,
  HEARTBEAT_REFLECTION_MAX_DEFER_MS,
  HEARTBEAT_WINDOW_MAX_DEFER_MS,
  REMINDER_INBOX_PRIORITY,
  WsServerFrameSchema,
  type WsServerFrame,
} from '@ailora/protocol';
import {
  ApprovalGate,
  PermissionEngine,
  isWebFetchAllowed,
  loadApprovalPolicy,
  type PermissionRequest,
} from '../approval/index.js';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import {
  claimNextPendingBatch,
  enqueueInboxItem,
  listThreadInbox,
  markInboxItemFailed,
} from '../db/thread-inbox-store.js';
import { buildRestorePreflightPlan } from '../interaction/backup/preflight.js';
import { restoreSettingsTx } from '../interaction/backup/restore-settings.js';
import { AuthAndPairingService, createInteractionApp } from '../interaction/index.js';
import { MainTurnRouter } from '../interaction/main-turn-router.js';
import { ThreadInboxCoordinator } from '../interaction/thread-inbox-coordinator.js';
import { RealtimeWsHub, type WsSendSink } from '../interaction/ws-hub.js';
import { createZipArchive } from '../interaction/zip.js';
import {
  ModelGateway,
  PROVIDERS_V2_META_KEY,
  extractTwoTierModelRouting,
  loadModelConfigFromSingleSource,
  synthesizeProvidersV2FromStudio,
  validateAndPersistProvidersV2,
  validateProvidersV2Payload,
  type ProvidersConfigV2,
} from '../llm/index.js';
import { RunStore } from '../orchestrator/index.js';
import {
  ATTENTION_PENDING_MAIN_DECISION_REASON,
  AttentionGate,
  HEARTBEAT_CANDIDATE_COOLDOWN_MS,
  HEARTBEAT_INBOX_ROUTINE_KIND,
  HEARTBEAT_QUIET_REFLECTION_MS,
  IdentityAndMarkdownProjector,
  MemorySteward,
  isHeartbeatNoReply,
  isPersonalityAutoApproveEnabled,
  loadUiPrefs,
  runHeartbeatWake,
  type HeartbeatGateway,
} from '../steward/index.js';
import { SealedVault, SecretRedactor, validateOutboundUrl } from '../vault/index.js';

const MOCK_USAGE = {
  inputTokens: { total: 45, noCache: 45, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 18, text: 18, reasoning: 0 },
};

function chunkedTextStream(chunks: readonly string[]) {
  const parts: Array<Record<string, unknown>> = [{ type: 'text-start', id: 'txt_1' }];
  for (const delta of chunks) {
    parts.push({ type: 'text-delta', id: 'txt_1', delta });
  }
  parts.push({ type: 'text-end', id: 'txt_1' });
  parts.push({
    type: 'finish',
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: MOCK_USAGE,
  });
  return simulateReadableStream({ chunks: parts as never });
}

function createScriptedStreamGateway(
  db: ReturnType<typeof openAiloraDatabase>,
  dir: string,
  chunkSequences: ReadonlyArray<readonly string[]>,
): ModelGateway {
  const redactor = new SecretRedactor();
  const vault = new SealedVault(join(dir, 'vault.enc'), redactor);
  vault.create('ws3-test-passphrase-1234');
  vault.setSecret('cred://ws3_main', 'sk-ws3-test-key');
  let idx = 0;
  const mockModel = new MockLanguageModelV4({
    doStream: async () => {
      const seq = chunkSequences[Math.min(idx, chunkSequences.length - 1)] ?? ['好的。'];
      idx += 1;
      return { stream: chunkedTextStream(seq) as never };
    },
  });
  const gateway = new ModelGateway({
    db,
    vault,
    catalog: {
      balanced: [
        {
          provider: 'openai',
          modelId: 'gpt-5.4',
          credentialHandle: 'cred://ws3_main',
          inputCostPer1M: 2.5,
          outputCostPer1M: 10,
        },
      ],
      fast_cheap: [
        {
          provider: 'openai',
          modelId: 'gpt-5.4',
          credentialHandle: 'cred://ws3_main',
          inputCostPer1M: 2.5,
          outputCostPer1M: 10,
        },
      ],
    },
    resolveLanguageModel: () => mockModel as never,
  });
  return gateway;
}

function createWsCapture(wsHub: RealtimeWsHub) {
  const frames: WsServerFrame[] = [];
  const sink: WsSendSink = {
    readyState: 1,
    send(raw: string) {
      frames.push(WsServerFrameSchema.parse(JSON.parse(raw)));
    },
  };
  wsHub.addClient(sink);
  return { frames, sink };
}

async function seedTwoTierProviders(db: ReturnType<typeof openAiloraDatabase>, vault: SealedVault) {
  vault.setSecret('cred://prv_main', 'sk-main-secret');
  vault.setSecret('cred://prv_alt', 'sk-alt-secret');
  const v2: ProvidersConfigV2 = {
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
            id: 'm_plain',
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
            id: 'm_browser',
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
  await validateAndPersistProvidersV2(db, v2);
  return v2;
}

describe('ADR-0124 WS3: 2-tier model routing, retired always-on switches, web_fetch & heartbeat-to-inbox', () => {
  it('routes 2-tier Main + Subagent (Follow Main, unified override, per-template overrides & custom baseTemplate) with follow-Main maintenance and zero silent downgrade', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dir = mkdtempSync(join(tmpdir(), 'ailora-ws3-llm-'));
    try {
      runMigrations(db);
      const redactor = new SecretRedactor();
      const vault = new SealedVault(join(dir, 'vault.enc'), redactor);
      vault.create('ws3-llm-passphrase-1234');
      const v2 = await seedTwoTierProviders(db, vault);
      const gateway = new ModelGateway({ db, vault, catalog: {} });

      // 1. Default 2-tier Follow Main: Main, maintenance (steward/watch/quick), and all subagent templates
      // inherit BOTH Main model (gpt-5.4) and Main reasoningEffort ('high') with zero silent downgrade.
      expect(gateway.getTwoTierModelRouting()).toEqual({
        mainModelRef: 'prv_main:m_main',
        mainReasoningEffort: 'high',
      });
      expect(gateway.resolveTwoTierModelSelection({ role: 'main' })).toEqual({
        modelRef: 'prv_main:m_main',
        reasoningEffort: 'high',
        source: 'main',
        inheritedFromMain: true,
      });
      expect(gateway.resolveTwoTierModelSelection({ role: 'maintenance' })).toEqual({
        modelRef: 'prv_main:m_main',
        reasoningEffort: 'high',
        source: 'main',
        inheritedFromMain: true,
      });
      expect(
        gateway.resolveTwoTierModelSelection({ role: 'subagent', template: 'research' }),
      ).toEqual({
        modelRef: 'prv_main:m_main',
        reasoningEffort: 'high',
        source: 'main',
        inheritedFromMain: true,
      });

      // Runtime bindings honor exact Main model + 'high' reasoning across maintenance & subagent templates.
      for (const scenario of ['dialogue', 'steward', 'watch', 'quick'] as const) {
        const meta = gateway.getPrimaryRouteMeta(scenario);
        expect(meta.route?.modelId).toBe('gpt-5.4');
        expect(meta.route?.reasoningEffort).toBe('high');
      }
      const researchFollowMain = gateway.getBindingsForSubagentTemplate('research')[0];
      expect(researchFollowMain?.candidate.modelId).toBe('gpt-5.4');
      expect(researchFollowMain?.candidate.reasoningEffort).toBe('high');

      // 2. Unified Subagent override + collapsed per-template overrides across 4 built-in templates.
      const updatedV2: ProvidersConfigV2 = {
        ...v2,
        assignments: {
          ...v2.assignments,
          worker: 'prv_alt:m_sub',
        },
        scenarioReasoning: {
          dialogue: 'high',
          creation: 'medium',
        },
        subagentTemplateOverrides: {
          research: { reasoningEffort: 'low' },
          browser: { modelRef: 'prv_alt:m_browser', reasoningEffort: 'low' },
          email: { modelRef: 'prv_main:m_plain' },
        },
      };
      await validateAndPersistProvidersV2(db, updatedV2);
      gateway.reloadModelConfig();

      // Maintenance still follows Main (gpt-5.4 @ high) untouched!
      expect(gateway.getPrimaryRouteMeta('steward').route?.modelId).toBe('gpt-5.4');
      expect(gateway.getPrimaryRouteMeta('steward').route?.reasoningEffort).toBe('high');

      // `worker` uses unified subagent override (claude-sonnet-4-5 @ medium)
      const workerBinding = gateway.getBindingsForSubagentTemplate('worker')[0];
      expect(workerBinding?.candidate.modelId).toBe('claude-sonnet-4-5');
      expect(workerBinding?.candidate.reasoningEffort).toBe('medium');

      // `research` inherits unified subagent model (claude-sonnet-4-5) with template reasoning ('low')
      const researchBinding = gateway.getBindingsForSubagentTemplate('research')[0];
      expect(researchBinding?.candidate.modelId).toBe('claude-sonnet-4-5');
      expect(researchBinding?.candidate.reasoningEffort).toBe('low');

      // `browser` uses explicit per-template model + reasoning (claude-haiku-4-5 @ low)
      const browserBinding = gateway.getBindingsForSubagentTemplate('browser')[0];
      expect(browserBinding?.candidate.modelId).toBe('claude-haiku-4-5');
      expect(browserBinding?.candidate.reasoningEffort).toBe('low');

      // Custom template inherits its built-in `baseTemplate` ('browser') override cleanly!
      const customMeta = gateway.getPrimaryRouteMeta('creation', 'balanced', {
        subagentTemplate: 'custom-qa-crawler',
        subagentBaseTemplate: 'browser',
      });
      expect(customMeta.route?.modelId).toBe('claude-haiku-4-5');
      expect(customMeta.route?.reasoningEffort).toBe('low');

      // `email` overrides to non-reasoning `gpt-4o-mini` without explicit reasoning override:
      // must NOT crash on Main/Subagent reasoning while invalid explicit reasoning fails closed.
      const emailMeta = gateway.getPrimaryRouteMeta('creation', 'balanced', {
        subagentTemplate: 'email',
      });
      expect(emailMeta.route?.modelId).toBe('gpt-4o-mini');
      expect(gateway.isScenarioReady('creation', { subagentTemplate: 'email' })).toBe(true);

      await expect(
        validateProvidersV2Payload({
          ...updatedV2,
          subagentTemplateOverrides: {
            email: { modelRef: 'prv_main:m_plain', reasoningEffort: 'high' },
          },
        }),
      ).rejects.toThrow();

      // 3. Lossless legacy config preservation & studio synthesis (identical-to-Main collapses to null)
      const legacyV2: ProvidersConfigV2 = {
        ...v2,
        assignments: {
          primaryModelRef: 'prv_main:m_main',
          dialogue: 'prv_main:m_main',
          worker: 'prv_alt:m_sub',
          lightweightModelRef: 'prv_main:m_plain',
          quick: 'prv_main:m_plain',
        },
        scenarioReasoning: {
          dialogue: 'high',
          creation: 'low',
          quick: 'default',
        },
      };
      db.prepare(
        `INSERT OR REPLACE INTO system_meta (key, value, updated_at) VALUES (?, ?, ?)`,
      ).run(PROVIDERS_V2_META_KEY, JSON.stringify(legacyV2), new Date().toISOString());
      const loaded = loadModelConfigFromSingleSource(db, {});
      expect(loaded.providersV2?.providers[0]?.credentialHandle).toBe('cred://prv_main');
      expect(loaded.providersV2?.assignments.worker).toBe('prv_alt:m_sub');
      expect(extractTwoTierModelRouting(loaded.providersV2!)).toEqual({
        mainModelRef: 'prv_main:m_main',
        mainReasoningEffort: 'high',
        subagentDefaultModelRef: 'prv_alt:m_sub',
        subagentDefaultReasoningEffort: 'low',
      });
      const synthesized = synthesizeProvidersV2FromStudio({
        defaultProfileId: 'p_main',
        profiles: [
          {
            id: 'p_main',
            name: 'gpt-5.4',
            provider: 'openai',
            modelId: 'gpt-5.4',
            credentialHandle: 'cred://prv_main',
            inputCostPer1M: 0,
            outputCostPer1M: 0,
            reasoningEffort: 'high',
          },
        ],
        assignments: {
          dialogue: 'p_main',
          creation: 'p_main',
          quick: 'p_main',
          watch: 'p_main',
          steward: 'p_main',
        },
      });
      expect(synthesized.assignments.dialogue).toBeTruthy();
      expect(synthesized.assignments.worker).toBeNull();
      expect(synthesized.assignments.lightweightModelRef).toBeNull();
      expect(synthesized.assignments.quick).toBeNull();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('treats all 3 retired 分寸 switches as always-on (ignoring legacy false in DB & backups) and always auto-allows public web_fetch while preserving security red lines', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const nowIso = '2026-12-31T08:00:00.000Z';

      // Seed legacy DB rows with ALL retired switches disabled and web_fetch='ask'
      withImmediateTx(db, () => {
        db.prepare(
          "INSERT OR REPLACE INTO system_meta (key, value, updated_at) VALUES ('ui_prefs_v1', ?, ?)",
        ).run(
          JSON.stringify({
            font_scale: 'large',
            motion_intensity: 'soft',
            auto_approve_personality_edits: false,
            proactive_reminders_enabled: false,
            heartbeat_enabled: false,
            show_receipt_entry: true,
          }),
          nowIso,
        );
        db.prepare(
          "INSERT OR REPLACE INTO system_meta (key, value, updated_at) VALUES ('approval_policy_v1', ?, ?)",
        ).run(
          JSON.stringify({
            web_fetch: 'ask',
            external_message: 'always_ask',
            payment_and_delete: 'always_once',
          }),
          nowIso,
        );
      });

      // Runtime readers MUST treat retired switches as always-on
      expect(isPersonalityAutoApproveEnabled(db)).toBe(true);
      const prefs = loadUiPrefs(db);
      expect(prefs.proactive_reminders_enabled).toBe(true);
      expect(prefs.heartbeat_enabled).toBe(true);

      // Runtime approval policy MUST ignore legacy web_fetch='ask'
      expect(loadApprovalPolicy(db)).toEqual({
        web_fetch: 'auto',
        external_message: 'always_ask',
        payment_and_delete: 'always_once',
      });
      expect(isWebFetchAllowed(db)).toBe(true);

      // Legacy backup restore with all 3 flags = false + web_fetch = 'ask' stays schema-compatible
      // and normalizes restored state cleanly to always-on / web_fetch='auto'.
      const legacyZip = createZipArchive([
        {
          path: 'snapshot.json',
          data: Buffer.from(
            JSON.stringify({
              settings: {
                theme_id: 'cotton-paper',
                ui_prefs: {
                  font_scale: 'compact',
                  motion_intensity: 'full',
                  proactive_reminders_enabled: false,
                  heartbeat_enabled: false,
                  auto_approve_personality_edits: false,
                  show_receipt_entry: false,
                },
                approval_policy: {
                  web_fetch: 'ask',
                  external_message: 'always_ask',
                  payment_and_delete: 'always_once',
                },
              },
            }),
            'utf8',
          ),
        },
      ]);
      const plan = await buildRestorePreflightPlan(
        db,
        { format: 'zip', zipBuffer: legacyZip, scopes: ['settings'] },
        {},
      );
      withImmediateTx(db, () => {
        restoreSettingsTx(db, plan, {});
      });
      const restoredPrefs = JSON.parse(
        (
          db.prepare("SELECT value FROM system_meta WHERE key = 'ui_prefs_v1'").get() as {
            value: string;
          }
        ).value,
      ) as Record<string, unknown>;
      expect(restoredPrefs['font_scale']).toBe('compact');
      expect(restoredPrefs['proactive_reminders_enabled']).toBe(true);
      expect(restoredPrefs['heartbeat_enabled']).toBe(true);
      expect(restoredPrefs['auto_approve_personality_edits']).toBe(true);
      const restoredPolicy = JSON.parse(
        (
          db.prepare("SELECT value FROM system_meta WHERE key = 'approval_policy_v1'").get() as {
            value: string;
          }
        ).value,
      ) as Record<string, unknown>;
      expect(restoredPolicy['web_fetch']).toBe('auto');

      // PermissionEngine + SSRF security red lines MUST stay 100% enforced!
      const engine = new PermissionEngine({ approvalGate: new ApprovalGate(db) });
      const basePublicRead: PermissionRequest = {
        run_id: 'run_ws3_perm',
        connector: 'web',
        destination: 'https://docs.example.com/guide',
        use_case: 'worker_web_fetch',
        impact_summary: 'Read public docs page',
        risk_tier: 'low',
        permission_mode: 'auto',
        detail: { allow_default_read: true },
      };

      // Public read-only web_fetch auto-allows cleanly
      expect(engine.evaluate(basePublicRead).outcome).toBe('allow');

      // Explicit permission_mode='ask' still asks
      expect(engine.evaluate({ ...basePublicRead, permission_mode: 'ask' }).outcome).toBe(
        'ask_user',
      );

      // Non-public / login-state / inbound_email taint MUST STILL ASK
      expect(
        engine.evaluate({
          ...basePublicRead,
          detail: { allow_default_read: false },
        }).outcome,
      ).toBe('ask_user');
      expect(
        engine.evaluate({
          ...basePublicRead,
          origin_channel: 'inbound_email',
        }).outcome,
      ).toBe('ask_user');

      // Browser mutations, payments, hard deletes, external messages NEVER auto-allow
      expect(
        engine.evaluate({
          run_id: 'run_ws3_perm',
          connector: 'browser',
          destination: 'https://shop.example.com/checkout',
          use_case: 'browser_action',
          impact_summary: 'Submit checkout form',
          risk_tier: 'high',
          spend: {
            amount: 50,
            currency: 'USD',
            target: 'shop.example.com',
          },
        }).outcome,
      ).toBe('ask_user');
      expect(
        engine.evaluate({
          run_id: 'run_ws3_perm',
          connector: 'email',
          destination: 'stranger@example.com',
          use_case: 'send_email',
          impact_summary: 'Send email',
          risk_tier: 'high',
        }).outcome,
      ).toBe('ask_user');

      // SSRF private-network & metadata endpoints MUST STILL BE BLOCKED
      await expect(validateOutboundUrl('http://127.0.0.1:8080/admin')).rejects.toThrow();
      await expect(
        validateOutboundUrl('http://169.254.169.254/latest/meta-data/'),
      ).rejects.toThrow();
    } finally {
      db.close();
    }
  });

  it('closes the Heartbeat -> thread_inbox (-10) -> real MainTurnRouter loop for both natural delivery and chunked [NO_REPLY] silent suppression, plus Lane 3/4 isolation', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dir = mkdtempSync(join(tmpdir(), 'ailora-ws3-heartbeat-inbox-'));
    try {
      runMigrations(db);
      db.prepare(
        "UPDATE user_state SET timezone = 'Asia/Shanghai', locale = 'zh-CN' WHERE id = 1",
      ).run();
      const baseMs = Date.parse('2026-12-18T01:00:00.000Z'); // 09:00 Asia/Shanghai
      const baseIso = new Date(baseMs).toISOString();

      // Seed a step_checkpoint-paused subagent run so collectHeartbeatSnapshot finds a real cue
      // AND verify Lane 4 does NOT defer on a `paused` run (zero paused-run starvation!).
      const runStore = new RunStore(db);
      const pausedRun = runStore.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'ws3:paused-subagent',
        trace_id: 'tr_ws3_paused',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '整理架构对比调研',
        intent: '整理架构对比调研',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 8, max_cost_usd: 0.25, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
      }).run;
      db.prepare(
        `UPDATE runs
         SET status = 'paused',
             recovery_state_json = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(
        JSON.stringify({ paused_reason: 'step_checkpoint', steps_completed: 20 }),
        baseIso,
        pausedRun.id,
      );

      // Verify Lane 3 REMINDER_INBOX_PRIORITY (100) & User (0) preempt HEARTBEAT_INBOX_PRIORITY (-10)
      const hbPriorityCheck = enqueueInboxItem(db, {
        threadId: 'thread_main',
        kind: 'routine_event',
        senderRole: 'system',
        senderId: 'steward:heartbeat',
        dedupeKey: 'ws3:priority-check:hb',
        payload: { routine_kind: HEARTBEAT_INBOX_ROUTINE_KIND, allow_no_reply: true },
        priority: HEARTBEAT_INBOX_PRIORITY,
        nowIso: '2026-12-18T00:59:00.000Z',
      });
      const userPriorityCheck = enqueueInboxItem(db, {
        threadId: 'thread_main',
        kind: 'user_message',
        senderRole: 'user',
        clientMessageId: 'mut_ws3_prio_user',
        payload: { text: 'hello' },
        priority: 0,
        nowIso: '2026-12-18T00:59:01.000Z',
      });
      const reminderPriorityCheck = enqueueInboxItem(db, {
        threadId: 'thread_main',
        kind: 'routine_event',
        senderRole: 'routine',
        dedupeKey: 'ws3:priority-check:rem',
        payload: { title: '吃药提醒' },
        priority: REMINDER_INBOX_PRIORITY,
        nowIso: '2026-12-18T00:59:02.000Z',
      });
      const ordered = claimNextPendingBatch(db, 'thread_main', 'claimer_prio', 10);
      expect(ordered.map((x) => x.id)).toEqual([
        reminderPriorityCheck.item.id,
        userPriorityCheck.item.id,
        hbPriorityCheck.item.id,
      ]);
      // Clean priority-check rows before closed-loop tests
      db.prepare('DELETE FROM thread_inbox').run();

      // Build real MainTurnRouter + ThreadInboxCoordinator + RealtimeWsHub
      const streamGateway = createScriptedStreamGateway(db, dir, [
        ['早上好，', '你刚才的调研任务停在检查点了，需要我继续做完吗？'],
        // Split `[NO_REPLY]` across 3 chunks to prove streaming hold-buffer leaks ZERO deltas!
        ['[NO_', 'REP', 'LY]'],
      ]);
      const wsHub = new RealtimeWsHub(db);
      const wsCapture = createWsCapture(wsHub);
      const steward = new MemorySteward(db);
      const capsulePushEvents: unknown[] = [];
      const gate = new AttentionGate(db, {
        onCapsuleEnqueued: (evt) => {
          capsulePushEvents.push(evt);
        },
      });
      const router = new MainTurnRouter(db, runStore, steward, streamGateway, wsHub, undefined, {
        dataDir: dir,
      });
      const coordinator = new ThreadInboxCoordinator({
        db,
        wsHub,
        onExecuteTurn: (threadId, batch, ctx) => router.executeInboxTurn(threadId, batch, ctx),
      });

      const makeJudgeResponse = (text: string, costUsd = 0.001) => ({
        text,
        provider: 'openai',
        model: 'gpt-5.4',
        inputTokens: 20,
        outputTokens: 12,
        cacheReadTokens: 0,
        costUsd,
        latencyMs: 5,
      });

      // Stub Steward judge always votes 'notify' when called
      const judgeGateway: HeartbeatGateway = {
        isTierReady: () => true,
        generateText: async () =>
          makeJudgeResponse(
            JSON.stringify({
              decision: 'notify',
              reason: 'paused_subagent_needs_followup',
              message: '调研子任务已暂停在检查点，可以询问是否继续。',
            }),
          ),
      };

      // ---- Path A: Real Heartbeat wakeup -> thread_inbox (-10) -> Main Agent delivers natural message ----
      // Defer waking Main until we assert zero pre-decision Web Push / capsule.updated / live capsule!
      let queuedThreadA: string | null = null;
      const resA = await runHeartbeatWake({
        db,
        gateway: judgeGateway,
        gate,
        nowMs: baseMs,
        dataDir: dir,
        onInboxEnqueued: (threadId) => {
          queuedThreadA = threadId;
        },
      });
      expect(resA.decision).toBe('notify');
      expect(resA.surface_target).toBe('capsule');
      expect(resA.inbox_item_id).toBeTruthy();
      expect(resA.attention_id).toBeTruthy();
      expect(queuedThreadA).toBe('thread_main');

      // [Major-2] Pre-decision invariants: ZERO Web Push, ZERO live capsule, ZERO capsule.updated!
      expect(capsulePushEvents).toHaveLength(0);
      expect(gate.getCapsuleItems(20, baseIso)).toHaveLength(0);
      const preDecisionCapsuleEventsA = db
        .prepare("SELECT seq FROM event_log WHERE event_type = 'capsule.updated' AND entity_id = ?")
        .all(resA.attention_id);
      expect(preDecisionCapsuleEventsA).toHaveLength(0);

      const inboxItemsA = listThreadInbox(db, 'thread_main');
      const enqueuedA = inboxItemsA.find((item) => item.id === resA.inbox_item_id);
      expect(enqueuedA?.priority).toBe(HEARTBEAT_INBOX_PRIORITY);
      expect(enqueuedA?.kind).toBe('routine_event');
      expect(enqueuedA?.payload['routine_kind']).toBe(HEARTBEAT_INBOX_ROUTINE_KIND);
      expect(enqueuedA?.payload['allow_no_reply']).toBe(true);

      // Now wake Main to decide and complete the heartbeat turn
      coordinator.wakeThread(queuedThreadA!);
      await coordinator.waitForThreadIdle(queuedThreadA!);

      const msgsAfterA = db
        .prepare(
          "SELECT role, content_json FROM messages WHERE thread_id = 'thread_main' ORDER BY rowid",
        )
        .all() as Array<{ role: string; content_json: string }>;
      expect(msgsAfterA).toHaveLength(1);
      expect(msgsAfterA[0]?.role).toBe('ailora');
      expect(JSON.parse(msgsAfterA[0]!.content_json).text).toContain('停在检查点了');
      expect(
        wsCapture.frames.some(
          (f) =>
            f.kind === 'chat.delta' ||
            (f.kind === 'event' && f.event.event_type === 'message.created'),
        ),
      ).toBe(true);
      expect(
        listThreadInbox(db, 'thread_main').find((item) => item.id === resA.inbox_item_id)?.status,
      ).toBe('processed');

      // [Major-2] Genuine warm reply atomically resolves linked attention row (`delivered_in_chat`),
      // broadcasts `capsule.updated` consistency event, leaves 0 unresolved capsules & 0 duplicate pushes!
      const attA = db
        .prepare('SELECT resolved_at, suppressed_reason FROM attention_queue WHERE id = ?')
        .get(resA.attention_id) as { resolved_at: string | null; suppressed_reason: string | null };
      expect(attA.resolved_at).toBeTruthy();
      expect(attA.suppressed_reason).toBe('delivered_in_chat');
      expect(gate.getCapsuleItems(20, baseIso)).toHaveLength(0);
      expect(
        db.prepare('SELECT COUNT(*) AS cnt FROM attention_queue WHERE resolved_at IS NULL').get(),
      ).toEqual({ cnt: 0 });
      expect(
        wsCapture.frames.some(
          (f) =>
            f.kind === 'event' &&
            f.event.event_type === 'capsule.updated' &&
            f.event.entity_id === resA.attention_id &&
            f.event.payload['reason'] === 'delivered_in_chat',
        ),
      ).toBe(true);
      expect(capsulePushEvents).toHaveLength(0);

      // ---- Path B: Real Heartbeat wakeup -> Main Agent replies chunked `[NO_REPLY]` -> silent suppression ----
      expect(isHeartbeatNoReply('[NO_REPLY]')).toBe(true);
      expect(isHeartbeatNoReply('  [no_reply]\n')).toBe(true);
      expect(isHeartbeatNoReply('早上好')).toBe(false);

      // Clear captured WS frames and trigger a noon window with an upcoming schedule cue
      wsCapture.frames.length = 0;
      const noonMs = Date.parse('2026-12-18T05:00:00.000Z'); // 13:00 Asia/Shanghai
      const upcomingIso = new Date(noonMs + 60 * 60_000).toISOString();
      db.prepare(
        `INSERT INTO routines (
           id, title, cron_expr, sop_id, config_json, misfire_policy, enabled, next_run_at, created_at
         ) VALUES ('rtn_ws3_noon', '下午复盘会前准备', '0 14 * * *', 'sop.agent.task', '{}',
                   'run_once', 1, ?, ?)`,
      ).run(upcomingIso, baseIso);

      let queuedThreadB: string | null = null;
      const resB = await runHeartbeatWake({
        db,
        gateway: judgeGateway,
        gate,
        nowMs: noonMs,
        dataDir: dir,
        onInboxEnqueued: (threadId) => {
          queuedThreadB = threadId;
        },
      });
      expect(resB.decision).toBe('notify');
      expect(resB.inbox_item_id).toBeTruthy();
      expect(queuedThreadB).toBe('thread_main');
      // Pre-decision: still 0 Web Push & 0 live capsules!
      expect(capsulePushEvents).toHaveLength(0);
      expect(gate.getCapsuleItems(20, new Date(noonMs).toISOString())).toHaveLength(0);

      coordinator.wakeThread(queuedThreadB!);
      await coordinator.waitForThreadIdle(queuedThreadB!);

      // ZERO new assistant bubbles, ZERO WS delta/message.created/error/capsule.updated leaks,
      // ZERO Web Push, ZERO unresolved capsules, processed cleanly!
      const msgsAfterB = db
        .prepare("SELECT role, content_json FROM messages WHERE thread_id = 'thread_main'")
        .all() as Array<{ role: string; content_json: string }>;
      expect(msgsAfterB).toHaveLength(1); // still only Path A's message!
      expect(
        wsCapture.frames.filter(
          (f) =>
            f.kind === 'chat.delta' ||
            f.kind === 'chat.error' ||
            (f.kind === 'event' &&
              (f.event.event_type === 'message.created' ||
                (f.event.event_type === 'capsule.updated' &&
                  f.event.entity_id === resB.attention_id))),
        ),
      ).toHaveLength(0);
      expect(capsulePushEvents).toHaveLength(0);
      expect(gate.getCapsuleItems(20, new Date(noonMs).toISOString())).toHaveLength(0);
      expect(
        db.prepare('SELECT COUNT(*) AS cnt FROM attention_queue WHERE resolved_at IS NULL').get(),
      ).toEqual({ cnt: 0 });
      expect(
        listThreadInbox(db, 'thread_main').find((item) => item.id === resB.inbox_item_id)?.status,
      ).toBe('processed');

      // Linked attention_queue row marked resolved with suppressed_reason='main_no_reply' + audited
      const attB = db
        .prepare('SELECT resolved_at, suppressed_reason FROM attention_queue WHERE id = ?')
        .get(resB.attention_id) as { resolved_at: string | null; suppressed_reason: string | null };
      expect(attB.resolved_at).toBeTruthy();
      expect(attB.suppressed_reason).toBe('main_no_reply');
      const auditB = db
        .prepare("SELECT action FROM audit_logs WHERE action = 'steward.heartbeat.main_no_reply'")
        .all();
      expect(auditB).toHaveLength(1);

      // ---- Path C: Lane 4 bounded deferral (5m window cap on live stream; 30m reflection cap on running run) ----
      const runningRun = runStore.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'ws3:active-running-subagent',
        trace_id: 'tr_ws3_running',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '长时运行工程任务',
        intent: '长时运行工程任务',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 8, max_cost_usd: 0.25, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
      }).run;
      db.prepare("UPDATE runs SET status = 'running', updated_at = ? WHERE id = ?").run(
        new Date(noonMs + 60_000).toISOString(),
        runningRun.id,
      );

      // Seed a fresh unnotified failed_run candidate + a recent settled message so reflection & evening window have a cue
      const failedCue = runStore.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'ws3:failed-cue-for-lane4',
        trace_id: 'tr_ws3_failed_lane4',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '晚间报表导出',
        intent: '晚间报表导出',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 8, max_cost_usd: 0.25, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
      }).run;
      const settledMs = noonMs + 10 * 60_000;
      const settledIso = new Date(settledMs).toISOString();
      db.prepare("UPDATE runs SET status = 'failed', updated_at = ? WHERE id = ?").run(
        settledIso,
        failedCue.id,
      );
      // Normalize existing Path A message timestamp to baseIso so settledIso is the latest message
      db.prepare('UPDATE messages SET created_at = ? WHERE thread_id = ?').run(
        baseIso,
        'thread_main',
      );
      db.prepare(
        `INSERT INTO messages (id, thread_id, role, content_json, unread, created_at)
         VALUES ('msg_ws3_settled', 'thread_main', 'user', '{"text":"先忙一下"}', 0, ?)`,
      ).run(settledIso);

      // Ensure the noon window slot is marked consumed so Path C isolates quiet reflection first
      const hbStateRaw = db
        .prepare("SELECT value FROM system_meta WHERE key = 'heartbeat_state_v1'")
        .get() as { value: string };
      const hbStateObj = JSON.parse(hbStateRaw.value) as Record<string, unknown>;
      hbStateObj['last_window_key'] = '2026-12-18:1';
      db.prepare("UPDATE system_meta SET value = ? WHERE key = 'heartbeat_state_v1'").run(
        JSON.stringify(hbStateObj),
      );

      // Quiet reflection defers while `runningRun` is actively running, then proceeds once 30m cap elapses
      const reflectDueMs = settledMs + HEARTBEAT_QUIET_REFLECTION_MS;
      const deferredReflect = await runHeartbeatWake({
        db,
        gateway: judgeGateway,
        gate,
        nowMs: reflectDueMs,
        dataDir: dir,
      });
      expect(deferredReflect).toMatchObject({ skipped: true, reason: 'not_due' });

      const postCapReflect = await runHeartbeatWake({
        db,
        gateway: {
          isTierReady: () => true,
          generateText: async () =>
            makeJudgeResponse('{"decision":"silent","reason":"user_still_busy"}', 0.0005),
        },
        gate,
        nowMs: reflectDueMs + HEARTBEAT_REFLECTION_MAX_DEFER_MS + 1_000,
        dataDir: dir,
      });
      expect(postCapReflect.skipped).toBe(false);
      expect(postCapReflect.trigger).toBe('reflection');
      expect(postCapReflect.reason).toBe('model_silent:user_still_busy');

      // Evening fixed window (20:00) yields ONLY to a live main stream (capped at 5m), never to background subagents
      const eveningMs = Date.parse('2026-12-18T12:00:00.000Z'); // 20:00 Asia/Shanghai
      db.prepare(
        `INSERT INTO active_streams (stream_id, thread_id, run_id, status, last_seq, created_at, updated_at)
         VALUES ('str_ws3_live', 'thread_main', NULL, 'streaming', 0, ?, ?)`,
      ).run(new Date(eveningMs).toISOString(), new Date(eveningMs).toISOString());

      const deferredEvening = await runHeartbeatWake({
        db,
        gateway: judgeGateway,
        gate,
        nowMs: eveningMs,
        dataDir: dir,
      });
      expect(deferredEvening.skipped).toBe(true);
      expect(deferredEvening.reason).toBe('user_actively_engaged');

      const postCapEvening = await runHeartbeatWake({
        db,
        gateway: {
          isTierReady: () => true,
          generateText: async () =>
            makeJudgeResponse('{"decision":"silent","reason":"evening_ok"}', 0.0005),
        },
        gate,
        nowMs: eveningMs + HEARTBEAT_WINDOW_MAX_DEFER_MS + 1_000,
        dataDir: dir,
      });
      expect(postCapEvening.skipped).toBe(false);
      expect(postCapEvening.trigger).toBe('window');
      expect(postCapEvening.reason).toBe('model_silent:evening_ok');
      await coordinator.shutdown();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('[Major-2] silently resolves pending_main_decision on Main turn error/abort without blackholing future cues, and protects pending rows from dismissUnread({ all: true })', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dir = mkdtempSync(join(tmpdir(), 'ailora-ws3-heartbeat-err-abort-'));
    try {
      runMigrations(db);
      db.prepare(
        "UPDATE user_state SET timezone = 'Asia/Shanghai', locale = 'zh-CN' WHERE id = 1",
      ).run();
      const baseMs = Date.parse('2026-12-18T01:00:00.000Z'); // 09:00 Asia/Shanghai
      const baseIso = new Date(baseMs).toISOString();

      const runStore = new RunStore(db);
      const failedRun = runStore.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'ws3:major2-error-abort-cue',
        trace_id: 'tr_ws3_major2_err',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '季度账单核对任务',
        intent: '季度账单核对任务',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 8, max_cost_usd: 0.25, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
      }).run;
      db.prepare("UPDATE runs SET status = 'failed', updated_at = ? WHERE id = ?").run(
        baseIso,
        failedRun.id,
      );

      const wsHub = new RealtimeWsHub(db);
      const wsCapture = createWsCapture(wsHub);
      const steward = new MemorySteward(db);
      const gate = new AttentionGate(db);
      const judgeGateway: HeartbeatGateway = {
        isTierReady: () => true,
        generateText: async () => ({
          text: JSON.stringify({
            decision: 'notify',
            reason: 'failed_run_needs_attention',
            message: '账单核对任务失败了，可以提醒一下。',
          }),
          provider: 'openai',
          model: 'gpt-5.4',
          inputTokens: 20,
          outputTokens: 12,
          cacheReadTokens: 0,
          costUsd: 0.001,
          latencyMs: 5,
        }),
      };

      // 1. Heartbeat enqueues `pending_main_decision` row + `thread_inbox` item
      const wakeErr = await runHeartbeatWake({
        db,
        gateway: judgeGateway,
        gate,
        nowMs: baseMs,
        dataDir: dir,
      });
      expect(wakeErr.decision).toBe('notify');
      expect(wakeErr.attention_id).toBeTruthy();
      expect(wakeErr.inbox_item_id).toBeTruthy();

      // 2. Clicking「全部已读」(`dismissUnread({ all: true })`) while heartbeat wakeup is queued
      //    MUST leave `pending_main_decision` untouched with ZERO spurious `capsule.updated`,
      //    while still dismissing ordinary visible capsules!
      const visibleCapsule = gate.evaluateAndEnqueue({
        kind: 'run_alert',
        refId: 'run_other_visible',
        title: '普通可见提醒',
        urgency: 0.6,
        actionability: 0.6,
        dedupeKey: 'ws3:ordinary-visible',
        nowIso: baseIso,
      });
      wsCapture.frames.length = 0;

      const dismissRes = gate.dismissUnread({ all: true }, baseIso);
      expect(dismissRes.dismissed).toBe(1);
      expect(dismissRes.dismissed_ids).toEqual([visibleCapsule.id]);

      const pendingRowAfterDismiss = db
        .prepare('SELECT resolved_at, suppressed_reason FROM attention_queue WHERE id = ?')
        .get(wakeErr.attention_id) as {
        resolved_at: string | null;
        suppressed_reason: string | null;
      };
      expect(pendingRowAfterDismiss.resolved_at).toBeNull();
      expect(pendingRowAfterDismiss.suppressed_reason).toBe(ATTENTION_PENDING_MAIN_DECISION_REASON);
      expect(
        db
          .prepare(
            "SELECT seq FROM event_log WHERE event_type = 'capsule.updated' AND entity_id = ?",
          )
          .all(wakeErr.attention_id),
      ).toHaveLength(0);

      // 3. Main turn hits a model stream failure (500) -> silently resolves `pending_main_decision`
      //    as `main_turn_failed` with ZERO `capsule.updated` so `dedupe_key` is NEVER blackholed.
      const redactor = new SecretRedactor();
      const vault = new SealedVault(join(dir, 'vault-err.enc'), redactor);
      vault.create('ws3-err-passphrase-1234');
      vault.setSecret('cred://ws3_err', 'sk-ws3-err-key');
      let failMode: 'throw' | 'abort' = 'throw';
      const failingModel = new MockLanguageModelV4({
        doStream: async ({ abortSignal }) => {
          if (failMode === 'throw') {
            throw new Error('upstream 500 provider unavailable');
          }
          await new Promise<never>((_resolve, reject) => {
            if (abortSignal?.aborted) {
              reject(new Error('Aborted'));
              return;
            }
            abortSignal?.addEventListener('abort', () => reject(new Error('Aborted')), {
              once: true,
            });
          });
          return { stream: chunkedTextStream(['never']) as never };
        },
      });
      const failingGateway = new ModelGateway({
        db,
        vault,
        catalog: {
          balanced: [
            {
              provider: 'openai',
              modelId: 'gpt-5.4',
              credentialHandle: 'cred://ws3_err',
              inputCostPer1M: 2.5,
              outputCostPer1M: 10,
            },
          ],
        },
        resolveLanguageModel: () => failingModel as never,
      });
      const router = new MainTurnRouter(db, runStore, steward, failingGateway, wsHub, undefined, {
        dataDir: dir,
      });

      // 2b. Goals runtime summary (`GET /api/goals/:id`) MUST also exclude `pending_main_decision`
      //     attention rows while the heartbeat wakeup is still waiting on Main Agent.
      const completedGoalRun = runStore.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'ws3:major2-goal-completed-run',
        trace_id: 'tr_ws3_major2_goal',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '目标关联已完成运行',
        intent: '目标关联已完成运行',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 8, max_cost_usd: 0.25, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
      }).run;
      db.prepare(
        `INSERT INTO goals (id, kind, title, status, thread_id, created_at, updated_at)
         VALUES ('goal_major2_pending', 'goal', '季度复盘', 'active', 'thread_main', ?, ?)`,
      ).run(baseIso, baseIso);
      db.prepare(
        "UPDATE runs SET status = 'completed', goal_id = 'goal_major2_pending', updated_at = ? WHERE id = ?",
      ).run(baseIso, completedGoalRun.id);
      const pendingGoalAttention = gate.evaluateAndEnqueue({
        kind: 'run_alert',
        refId: completedGoalRun.id,
        title: '未决主智能体心跳提示',
        urgency: 0.8,
        actionability: 0.8,
        pendingMainDecision: true,
        dedupeKey: 'ws3:goal-pending-main',
        nowIso: baseIso,
      });
      const auth = new AuthAndPairingService(db);
      const projector = new IdentityAndMarkdownProjector(db, steward);
      projector.syncIdentityDocs();
      const { app } = createInteractionApp({
        db,
        auth,
        wsHub,
        router,
        runStore,
        approvalGate: new ApprovalGate(db),
        steward,
        projector,
        attentionGate: gate,
        gateway: failingGateway,
        dataDir: dir,
      });
      const creds = auth.issueDeviceCredentials({ name: 'WS3 Goal Test', platform: 'cli' });
      const goalRes = await app.request('/api/goals/goal_major2_pending/detail', {
        headers: { authorization: `Bearer ${creds.deviceToken}` },
      });
      expect(goalRes.status).toBe(200);
      const goalJson = (await goalRes.json()) as {
        current_state: { code: string; provenance: { source: string; ref_id: string | null } };
      };
      expect(goalJson.current_state.provenance.source).not.toBe('attention');
      expect(goalJson.current_state.provenance.ref_id).not.toBe(pendingGoalAttention.id);

      const batchErr = claimNextPendingBatch(db, 'thread_main', 'claimer_err', 10);
      expect(batchErr).toHaveLength(1);
      await router.executeInboxTurn('thread_main', batchErr, {
        threadId: 'thread_main',
        claimerId: 'claimer_err',
        signal: new AbortController().signal,
        drainStepInbox: () => [],
      });
      for (const item of batchErr) {
        markInboxItemFailed(db, item.id, 'upstream_500');
      }

      const errRowAfterFail = db
        .prepare('SELECT resolved_at, suppressed_reason FROM attention_queue WHERE id = ?')
        .get(wakeErr.attention_id) as {
        resolved_at: string | null;
        suppressed_reason: string | null;
      };
      expect(errRowAfterFail.resolved_at).toBeTruthy();
      expect(errRowAfterFail.suppressed_reason).toBe('main_turn_failed');
      expect(
        db
          .prepare(
            "SELECT seq FROM event_log WHERE event_type = 'capsule.updated' AND entity_id = ?",
          )
          .all(wakeErr.attention_id),
      ).toHaveLength(0);

      // 4. After candidate cooldown elapses, the SAME failed_run dedupe_key is NOT permanently
      //    blackholed — heartbeat wakes again cleanly!
      const laterMs = baseMs + HEARTBEAT_CANDIDATE_COOLDOWN_MS + 60 * 60_000;
      const laterIso = new Date(laterMs).toISOString();
      db.prepare('UPDATE runs SET updated_at = ? WHERE id = ?').run(laterIso, failedRun.id);
      const wakeAbort = await runHeartbeatWake({
        db,
        gateway: judgeGateway,
        gate,
        nowMs: laterMs,
        dataDir: dir,
      });
      expect(wakeAbort.decision).toBe('notify');
      expect(wakeAbort.candidate_key).toBe(wakeErr.candidate_key);
      expect(wakeAbort.attention_id).toBeTruthy();
      expect(wakeAbort.attention_id).not.toBe(wakeErr.attention_id);

      // 5. Aborting the heartbeat turn via externalSignal silently resolves `pending_main_decision`
      //    as `main_turn_aborted` with ZERO `capsule.updated` and leaves zero permanent blackhole!
      failMode = 'abort';
      const batchAbort = claimNextPendingBatch(db, 'thread_main', 'claimer_abort', 10);
      expect(batchAbort).toHaveLength(1);
      const ac = new AbortController();
      ac.abort();
      await router.executeInboxTurn('thread_main', batchAbort, {
        threadId: 'thread_main',
        claimerId: 'claimer_abort',
        signal: ac.signal,
        drainStepInbox: () => [],
      });

      const abortRowAfterStop = db
        .prepare('SELECT resolved_at, suppressed_reason FROM attention_queue WHERE id = ?')
        .get(wakeAbort.attention_id) as {
        resolved_at: string | null;
        suppressed_reason: string | null;
      };
      expect(abortRowAfterStop.resolved_at).toBeTruthy();
      expect(abortRowAfterStop.suppressed_reason).toBe('main_turn_aborted');
      expect(
        db
          .prepare(
            "SELECT seq FROM event_log WHERE event_type = 'capsule.updated' AND entity_id = ?",
          )
          .all(wakeAbort.attention_id),
      ).toHaveLength(0);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
