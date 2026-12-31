import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { afterEach, describe, expect, it } from 'vitest';
import { PresentInputSchema, assertToolAllowedForRole } from '@ailora/protocol';
import { ApprovalGate, ConnectorPolicyStore, PreapprovalStore } from '../approval/index.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import {
  AuthAndPairingService,
  MainTurnRouter,
  RealtimeWsHub,
  createInteractionApp,
} from '../interaction/index.js';
import { createInteractionAgentTools, type DeferredTurnCard } from '../interaction/tools.js';
import { ModelGateway } from '../llm/index.js';
import { RunStore } from '../orchestrator/index.js';
import { AttentionGate, IdentityAndMarkdownProjector, MemorySteward } from '../steward/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../db/migrations', import.meta.url));

function simpleTextStream(text: string): ReadableStream {
  return simulateReadableStream({
    chunks: [
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', delta: text },
      { type: 'text-end', id: 't1' },
      {
        type: 'finish',
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: 40, noCache: 40, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 10, text: 10, reasoning: 0 },
        },
      },
    ] as never,
  }) as unknown as ReadableStream;
}

describe('ADR-0103: chat-first conversational setup cards (email_setup & external_agent_setup)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // best effort cleanup
      }
    }
  });

  it('rejects secret keys, mismatched prefills, and smtp inbound in PresentInputSchema(kind="setup") and blocks non-main roles', () => {
    const validEmail = PresentInputSchema.safeParse({
      kind: 'setup',
      setup_kind: 'email_setup',
      title: '配置 Resend 专属邮箱',
      email_prefill: {
        provider: 'resend',
        address: 'assistant@example.com',
        display_name: 'Ailora',
        bound_owner_emails: ['owner@example.com'],
        inbound_enabled: true,
      },
    });
    expect(validEmail.success).toBe(true);

    const validAgent = PresentInputSchema.safeParse({
      kind: 'setup',
      setup_kind: 'external_agent_setup',
      agent_id: 'codex',
    });
    expect(validAgent.success).toBe(true);

    // Secrets are structurally absent and rejected by .strict()
    for (const secretField of ['auth_code', 'api_key', 'webhook_secret', 'password']) {
      const bad = PresentInputSchema.safeParse({
        kind: 'setup',
        setup_kind: 'email_setup',
        email_prefill: {
          provider: 'resend',
          address: 'assistant@example.com',
          [secretField]: 'should-be-rejected',
        },
      });
      expect(bad.success, `expected secret field "${secretField}" to be rejected`).toBe(false);
    }

    // Mismatched prefill combinations are rejected
    expect(
      PresentInputSchema.safeParse({
        kind: 'setup',
        setup_kind: 'email_setup',
        agent_id: 'codex',
      }).success,
    ).toBe(false);
    expect(
      PresentInputSchema.safeParse({
        kind: 'setup',
        setup_kind: 'external_agent_setup',
        email_prefill: { provider: 'resend', address: 'assistant@example.com' },
      }).success,
    ).toBe(false);

    // SMTP + inbound_enabled=true is rejected
    expect(
      PresentInputSchema.safeParse({
        kind: 'setup',
        setup_kind: 'email_setup',
        email_prefill: { provider: 'smtp', inbound_enabled: true },
      }).success,
    ).toBe(false);

    // Role boundaries: worker and verifier must NEVER be allowed present
    expect(() => assertToolAllowedForRole('main', 'present')).not.toThrow();
    expect(() => assertToolAllowedForRole('worker', 'present')).toThrow();
    expect(() => assertToolAllowedForRole('verifier', 'present')).toThrow();
  });

  it('upgrades live 0004 DB to 0005 preserving interaction_cards rows, FKs, answers_json, and indexes', () => {
    const migDir = mkdtempSync(join(tmpdir(), 'ailora-mig-0005-'));
    tempDirs.push(migDir);
    const preUpgradeFiles = readdirSync(MIGRATIONS_DIR)
      .filter((name) => /^\d{4}_.+\.sql$/.test(name) && name < '0005_')
      .sort();
    for (const name of preUpgradeFiles) {
      copyFileSync(join(MIGRATIONS_DIR, name), join(migDir, name));
    }

    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      const firstRun = runMigrations(db, migDir);
      expect(firstRun.map((m) => m.version)).toEqual(['0001', '0002', '0003', '0004']);

      const nowIso = '2026-12-27T05:00:00.000Z';
      db.prepare(
        `INSERT INTO runs (
           id, thread_id, idempotency_key, trace_id, title, mode, status, agent_role, created_at, updated_at
         ) VALUES ('run_mig_1', 'thread_main', 'idem_mig_1', 'tr_mig_1', 'Test', 'react', 'running', 'worker', ?, ?)`,
      ).run(nowIso, nowIso);
      db.prepare(
        `INSERT INTO approvals (
           id, run_id, card_message_id, connector, destination, use_case, impact_summary,
           scope, risk_tier, status, created_at
         ) VALUES ('apr_mig_1', 'run_mig_1', 'msg_a_1', 'email', 'example.com', 'send', 'Send mail', 'once', 'medium', 'pending', ?)`,
      ).run(nowIso);

      db.prepare(
        `INSERT INTO interaction_cards (
           id, thread_id, message_id, run_id, approval_id, card_kind, title,
           questions_json, answers_json, status, blocks_presence, expires_at, resolved_at, created_at, updated_at
         ) VALUES
         ('crd_q_1', 'thread_main', 'msg_q_1', 'run_mig_1', NULL, 'question', 'Pick one',
          '[{"id":"q1","prompt":"Pick","kind":"text"}]', '{"q1":"yes"}', 'answered', 0, NULL, ?, ?, ?),
         ('crd_a_1', 'thread_main', 'msg_a_1', 'run_mig_1', 'apr_mig_1', 'approval', 'Approve send',
          '[]', NULL, 'pending', 1, '2026-12-28T05:00:00.000Z', NULL, ?, ?)`,
      ).run(nowIso, nowIso, nowIso, nowIso, nowIso);

      // Copy 0005 and upgrade in place
      copyFileSync(
        join(MIGRATIONS_DIR, '0005_setup_interaction_cards.sql'),
        join(migDir, '0005_setup_interaction_cards.sql'),
      );
      const secondRun = runMigrations(db, migDir);
      expect(secondRun.map((m) => m.version)).toEqual(['0005']);

      const rows = db
        .prepare(
          `SELECT id, thread_id, run_id, approval_id, card_kind, title, answers_json, status, blocks_presence
           FROM interaction_cards ORDER BY id`,
        )
        .all() as Array<Record<string, unknown>>;
      expect(rows).toEqual([
        {
          id: 'crd_a_1',
          thread_id: 'thread_main',
          run_id: 'run_mig_1',
          approval_id: 'apr_mig_1',
          card_kind: 'approval',
          title: 'Approve send',
          answers_json: null,
          status: 'pending',
          blocks_presence: 1,
        },
        {
          id: 'crd_q_1',
          thread_id: 'thread_main',
          run_id: 'run_mig_1',
          approval_id: null,
          card_kind: 'question',
          title: 'Pick one',
          answers_json: '{"q1":"yes"}',
          status: 'answered',
          blocks_presence: 0,
        },
      ]);

      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

      const indexes = (
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'interaction_cards' ORDER BY name",
          )
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(indexes).toContain('idx_interaction_cards_status_expires');
      expect(indexes).toContain('idx_interaction_cards_thread');

      // New setup card kinds are accepted cleanly after upgrade
      db.prepare(
        `INSERT INTO interaction_cards (
           id, thread_id, message_id, card_kind, title, questions_json, status, created_at, updated_at
         ) VALUES ('crd_email_new', 'thread_main', 'msg_e_1', 'email_setup', '', '[]', 'pending', ?, ?)`,
      ).run(nowIso, nowIso);
      db.prepare(
        `INSERT INTO interaction_cards (
           id, thread_id, message_id, card_kind, title, questions_json, status, created_at, updated_at
         ) VALUES ('crd_agent_new', 'thread_main', 'msg_ag_1', 'external_agent_setup', '', '[]', 'pending', ?, ?)`,
      ).run(nowIso, nowIso);
    } finally {
      db.close();
    }
  });

  it('omits present_setup_card on MainTurnRouter inbound-email tainted branches end-to-end', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'ailora-adr0103-router-'));
    tempDirs.push(dataDir);
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);

    const redactor = new SecretRedactor();
    const vault = new SealedVault(join(dataDir, 'vault.enc'), redactor);
    vault.create('adr0103-router-master-key-123456');

    const seenToolNamesByCall: string[][] = [];
    const mockModel = new MockLanguageModelV4({
      doStream: async (options) => {
        const names = (options.tools ?? []).map((t) => t.name).sort();
        seenToolNamesByCall.push(names);
        return { stream: simpleTextStream('收到。') as never };
      },
    });

    const gateway = new ModelGateway({
      db,
      vault,
      catalog: {
        balanced: [
          {
            provider: 'openai',
            modelId: 'gpt-4o-mini',
            credentialHandle: 'cred://test-openai',
            baseUrl: 'https://api.openai.com/v1',
            inputCostPer1M: 0.15,
            outputCostPer1M: 0.6,
          },
        ],
        deep: [],
      },
      resolveLanguageModel: () => mockModel,
    });
    vault.setSecret('cred://test-openai', 'sk-test-router-key');

    const runStore = new RunStore(db);
    const steward = new MemorySteward(db, gateway);
    const wsHub = new RealtimeWsHub(db);
    const router = new MainTurnRouter(db, runStore, steward, gateway, wsHub, undefined, {
      dataDir,
    });

    try {
      const nowIso = new Date().toISOString();
      db.prepare(
        `INSERT INTO threads (id, kind, title, pinned, created_at, updated_at)
         VALUES ('thr_email_branch', 'branch', 'Inbound Chain', 0, ?, ?)`,
      ).run(nowIso, nowIso);
      db.prepare(
        `INSERT INTO email_accounts (
           id, provider, address, display_name, smtp_host, smtp_port, secure, username,
           vault_handle, inbound_enabled, bound_owner_emails_json, owner_auto_route, created_at, updated_at
         ) VALUES ('eml_taint_1', 'resend', 'bot@example.com', 'Ailora', '', 465, 1, '', 'cred://email-1', 1, '["owner@example.com"]', 1, ?, ?)`,
      ).run(nowIso, nowIso);
      db.prepare(
        `INSERT INTO inbound_emails (
           id, account_id, provider, provider_event_id, from_address, to_addresses_json,
           subject, snippet, body_text, sender_trust, disposition, routed_thread_id, received_at, created_at
         ) VALUES ('inb_1', 'eml_taint_1', 'resend', 'evt_1', 'owner@example.com', '["bot@example.com"]',
           'Hello', 'Snippet', 'Body', 'owner_verified', 'routed_branch', 'thr_email_branch', ?, ?)`,
      ).run(nowIso, nowIso);

      // Turn 1: tainted email branch -> unified `present` is mounted, while `present(kind:'setup')`
      // is strictly blocked fail-closed by both interaction tool guard & unified AgentLoop!
      await router.handleUserTurn({
        threadId: 'thr_email_branch',
        text: '帮我配置专属邮箱',
      });
      expect(seenToolNamesByCall).toHaveLength(1);
      expect(seenToolNamesByCall[0]).not.toContain('present_setup_card');
      expect(seenToolNamesByCall[0]).toContain('present');

      // Turn 2: clean main thread -> unified `present` is mounted
      await router.handleUserTurn({
        threadId: 'thread_main',
        text: '帮我配置专属邮箱',
      });
      expect(seenToolNamesByCall).toHaveLength(2);
      expect(seenToolNamesByCall[1]).toContain('present');
    } finally {
      db.close();
    }
  });

  it('sanitizes prefill, avoids hardcoded locale titles, blocks answers payloads, and enforces atomic pending/expiry resolution', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'ailora-adr0103-'));
    tempDirs.push(dataDir);
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);

    const redactor = new SecretRedactor();
    const vault = new SealedVault(join(dataDir, 'vault.enc'), redactor);
    vault.create('adr0103-test-master-key-123456');

    const auth = new AuthAndPairingService(db);
    const invite = auth.createPairingInvite({ ttlSeconds: 180 });
    const paired = auth.redeemPairingInvite({
      inviteId: invite.invite_id,
      oneTimeSecret: invite.one_time_secret,
      deviceName: 'ADR-0103 Test',
      platform: 'web',
      clientIp: '127.0.0.1',
    });
    const authHeaders = {
      authorization: `Bearer ${paired.deviceToken}`,
      'content-type': 'application/json',
    };

    const gateway = new ModelGateway({ db, vault, catalog: { balanced: [], deep: [] } });
    const approvalGate = new ApprovalGate(db);
    const attentionGate = new AttentionGate(db);
    const runStore = new RunStore(db);
    const steward = new MemorySteward(db, gateway);
    const projector = new IdentityAndMarkdownProjector(db, steward);
    const wsHub = new RealtimeWsHub(db);
    const router = new MainTurnRouter(db, runStore, steward, gateway, wsHub);

    try {
      // 1. Tainted inbound_email turn MUST NOT expose present_setup_card
      const taintedTools = createInteractionAgentTools({
        db,
        runStore,
        threadId: 'thread_main',
        traceId: 'tr_tainted',
        originChannel: 'inbound_email',
        dataDir,
        flushEvents: () => wsHub.flushPendingEvents(),
      });
      expect('present_setup_card' in taintedTools).toBe(false);
      const taintedSetupRes = (await taintedTools['present']!.execute!(
        {
          kind: 'setup',
          setup_kind: 'email_setup',
        },
        { toolCallId: 'tc_taint_setup', messages: [], context: {} },
      )) as { ok: boolean; error_code?: string };
      expect(taintedSetupRes.ok).toBe(false);
      expect(taintedSetupRes.error_code).toBe('ERR_POLICY_DENIED');

      // 2. Normal main turn: sanitizes invalid address, strips SMTP inbound, omits hardcoded locale title/prompt
      const sanitizeTools = createInteractionAgentTools({
        db,
        runStore,
        threadId: 'thread_main',
        traceId: 'tr_sanitize',
        dataDir,
        flushEvents: () => wsHub.flushPendingEvents(),
      });
      const sanitizedRes = (await sanitizeTools['present']!.execute!(
        {
          kind: 'setup',
          setup_kind: 'email_setup',
          email_prefill: {
            provider: 'smtp',
            address: 'not-a-valid-email-or-leaked-secret',
            inbound_enabled: false,
          },
        },
        { toolCallId: 'tc_san', messages: [], context: {} },
      )) as { ok: boolean; card_id: string; message_id: string };
      expect(sanitizedRes.ok).toBe(true);
      const sanitizedMsg = db
        .prepare('SELECT content_json FROM messages WHERE id = ?')
        .get(sanitizedRes.message_id) as { content_json: string };
      const sanitizedJson = JSON.parse(sanitizedMsg.content_json) as {
        title?: string;
        prompt?: string;
        setup_email: { provider: string; address?: string; inbound_enabled: boolean };
      };
      expect(sanitizedJson.title).toBeUndefined();
      expect(sanitizedJson.prompt).toBeUndefined();
      expect(sanitizedJson.setup_email.address).toBeUndefined();
      expect(sanitizedJson.setup_email.inbound_enabled).toBe(false);

      // 3. Valid email prefill + same-turn single-card deduplication
      const emailTools = createInteractionAgentTools({
        db,
        runStore,
        threadId: 'thread_main',
        traceId: 'tr_email_setup',
        dataDir,
        flushEvents: () => wsHub.flushPendingEvents(),
      });
      const emailExec = emailTools['present']!.execute!;
      const emailRes = (await emailExec(
        {
          kind: 'setup',
          setup_kind: 'email_setup',
          title: '配置专属邮箱',
          email_prefill: {
            provider: 'resend',
            address: 'Assistant@Example.com',
            display_name: 'Ailora',
            bound_owner_emails: ['Owner@Example.com', 'not-an-email'],
            inbound_enabled: true,
          },
        },
        { toolCallId: 'tc_1', messages: [], context: {} },
      )) as { ok: boolean; card_id: string; message_id: string; setup_kind: string };
      expect(emailRes.ok).toBe(true);
      expect(emailRes.setup_kind).toBe('email_setup');

      const dupRes = (await emailExec(
        {
          kind: 'setup',
          setup_kind: 'external_agent_setup',
          agent_id: 'codex',
        },
        { toolCallId: 'tc_2', messages: [], context: {} },
      )) as { ok: boolean; deduplicated?: boolean };
      expect(dupRes.ok).toBe(false);
      expect(dupRes.deduplicated).toBe(true);

      const msgRow = db
        .prepare('SELECT role, content_json FROM messages WHERE id = ?')
        .get(emailRes.message_id) as { role: string; content_json: string };
      const parsedContent = JSON.parse(msgRow.content_json) as {
        kind: string;
        setup_email: { provider: string; address: string; bound_owner_emails: string[] };
      };
      expect(parsedContent.setup_email.address).toBe('assistant@example.com');
      expect(parsedContent.setup_email.bound_owner_emails).toEqual(['owner@example.com']);

      // 4. Deferred persistence path works cleanly for external_agent_setup
      const deferredCards: DeferredTurnCard[] = [];
      const agentTools = createInteractionAgentTools({
        db,
        runStore,
        threadId: 'thread_main',
        traceId: 'tr_agent_setup',
        dataDir,
        deferCardPersistence: true,
        onDeferredCard: (card) => deferredCards.push(card),
        flushEvents: () => wsHub.flushPendingEvents(),
      });
      const agentRes = (await agentTools['present']!.execute!(
        {
          kind: 'setup',
          setup_kind: 'external_agent_setup',
          agent_id: 'codex',
        },
        { toolCallId: 'tc_3', messages: [], context: {} },
      )) as { ok: boolean; card_id: string; setup_kind: string };
      expect(agentRes.ok).toBe(true);
      expect(deferredCards).toHaveLength(1);
      expect(deferredCards[0]!.cardKind).toBe('external_agent_setup');
      expect(deferredCards[0]!.contentPayload['setup_external_agent']).toEqual({
        agent_id: 'codex',
      });
      expect(deferredCards[0]!.contentPayload['title']).toBeUndefined();

      // 5. HTTP resolve route hardening: rejects ANY answers payload (nested, renamed, or plain)
      const { app } = createInteractionApp({
        db,
        auth,
        gateway,
        router,
        approvalGate,
        attentionGate,
        steward,
        projector,
        runStore,
        wsHub,
        dataDir,
        connectorPolicy: new ConnectorPolicyStore(db),
        preapprovalStore: new PreapprovalStore(db),
      });

      for (const badAnswers of [
        { api_key: 'sk-should-never-enter-db' },
        { form: { api_key: 're_nested', webhook_secret: 'whsec_nested' } },
        { key: 're_renamed', pass: 'secret_renamed', whsec: 'whsec_renamed' },
        { ok: true },
      ]) {
        const res = await app.request(`/api/cards/${emailRes.card_id}/resolve`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            status: 'answered',
            answers: badAnswers,
          }),
        });
        expect(res.status).toBe(400);
        expect(res.headers.get('cache-control')).toContain('no-store');
      }

      // Rejects mismatched selected_value
      const badValueRes = await app.request(`/api/cards/${emailRes.card_id}/resolve`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          status: 'answered',
          selected_value: 'dismissed',
        }),
      });
      expect(badValueRes.status).toBe(400);
      expect(badValueRes.headers.get('cache-control')).toContain('no-store');

      // Valid completion succeeds cleanly with zero answers persisted
      const okResolve = await app.request(`/api/cards/${emailRes.card_id}/resolve`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          status: 'answered',
          selected_value: 'configured',
          selected_label: 'assistant@example.com',
        }),
      });
      expect(okResolve.status).toBe(200);
      expect(okResolve.headers.get('cache-control')).toContain('no-store');

      // Stale tab replay / cross-session dismiss MUST fail with 409 ERR_CONFLICT and NOT clobber DB
      const replayDismiss = await app.request(`/api/cards/${emailRes.card_id}/resolve`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          status: 'denied',
          selected_value: 'dismissed',
        }),
      });
      expect(replayDismiss.status).toBe(409);
      expect(replayDismiss.headers.get('cache-control')).toContain('no-store');

      const afterCard = db
        .prepare('SELECT status, answers_json FROM interaction_cards WHERE id = ?')
        .get(emailRes.card_id) as { status: string; answers_json: string | null };
      expect(afterCard.status).toBe('answered');
      expect(afterCard.answers_json).toBeNull();
      const afterMsg = JSON.parse(
        (
          db.prepare('SELECT content_json FROM messages WHERE id = ?').get(emailRes.message_id) as {
            content_json: string;
          }
        ).content_json,
      ) as { status: string; selected_value: string; selected_label: string; answers?: unknown };
      expect(afterMsg.status).toBe('answered');
      expect(afterMsg.selected_value).toBe('configured');
      expect(afterMsg.selected_label).toBe('assistant@example.com');
      expect(afterMsg.answers).toBeUndefined();

      // Untitled setup card detail returns empty title (not hardcoded Chinese) so locale fallback applies cleanly
      const untitledDetailRes = await app.request(`/api/requests/${sanitizedRes.message_id}`, {
        headers: authHeaders,
      });
      expect(untitledDetailRes.status).toBe(200);
      const untitledDetail = (await untitledDetailRes.json()) as {
        card_kind: string;
        title: string;
      };
      expect(untitledDetail.card_kind).toBe('email_setup');
      expect(untitledDetail.title).toBe('');

      // Expired setup card returns 409 ERR_CONFLICT
      const pastIso = new Date(Date.now() - 60_000).toISOString();
      db.prepare('UPDATE interaction_cards SET expires_at = ? WHERE id = ?').run(
        pastIso,
        sanitizedRes.card_id,
      );
      const expiredResolve = await app.request(`/api/cards/${sanitizedRes.card_id}/resolve`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          status: 'answered',
          selected_value: 'configured',
        }),
      });
      expect(expiredResolve.status).toBe(409);
      expect(expiredResolve.headers.get('cache-control')).toContain('no-store');

      // Direct external_agent_setup dismiss resolution works cleanly
      const agentDirectTools = createInteractionAgentTools({
        db,
        runStore,
        threadId: 'thread_main',
        traceId: 'tr_agent_direct',
        dataDir,
        flushEvents: () => wsHub.flushPendingEvents(),
      });
      const agentDirectRes = (await agentDirectTools['present']!.execute!(
        {
          kind: 'setup',
          setup_kind: 'external_agent_setup',
          agent_id: 'claude-code',
        },
        { toolCallId: 'tc_4', messages: [], context: {} },
      )) as { ok: boolean; card_id: string };
      expect(agentDirectRes.ok).toBe(true);

      const dismissRes = await app.request(`/api/cards/${agentDirectRes.card_id}/resolve`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          status: 'denied',
          selected_value: 'dismissed',
        }),
      });
      expect(dismissRes.status).toBe(200);
      const dismissedRow = db
        .prepare('SELECT status FROM interaction_cards WHERE id = ?')
        .get(agentDirectRes.card_id) as { status: string };
      expect(dismissedRow.status).toBe('dismissed');

      // Prefilling bound_owner_emails on a non-SMTP provider enables inbound_enabled so the
      // webhook secret field stays visible, while SMTP always keeps inbound_enabled=false.
      const resendTools = createInteractionAgentTools({
        db,
        runStore,
        threadId: 'thread_main',
        traceId: 'tr_resend_bound',
        dataDir,
        flushEvents: () => wsHub.flushPendingEvents(),
      });
      const resendBoundRes = (await resendTools['present']!.execute!(
        {
          kind: 'setup',
          setup_kind: 'email_setup',
          email_prefill: {
            provider: 'resend',
            address: 'bot@example.com',
            inbound_enabled: false,
            bound_owner_emails: ['owner@example.com'],
          },
        },
        { toolCallId: 'tc_5', messages: [], context: {} },
      )) as { ok: boolean; card_id: string; message_id: string };
      expect(resendBoundRes.ok).toBe(true);
      const resendPayload = JSON.parse(
        (
          db
            .prepare('SELECT content_json FROM messages WHERE id = ?')
            .get(resendBoundRes.message_id) as { content_json: string }
        ).content_json,
      ) as { setup_email?: { inbound_enabled?: boolean } };
      expect(resendPayload.setup_email?.inbound_enabled).toBe(true);

      const smtpTools = createInteractionAgentTools({
        db,
        runStore,
        threadId: 'thread_main',
        traceId: 'tr_smtp_bound',
        dataDir,
        flushEvents: () => wsHub.flushPendingEvents(),
      });
      const smtpBoundRes = (await smtpTools['present']!.execute!(
        {
          kind: 'setup',
          setup_kind: 'email_setup',
          email_prefill: {
            provider: 'smtp',
            address: 'bot@example.com',
            inbound_enabled: false,
            bound_owner_emails: ['owner@example.com'],
          },
        },
        { toolCallId: 'tc_6', messages: [], context: {} },
      )) as { ok: boolean; card_id: string; message_id: string };
      expect(smtpBoundRes.ok).toBe(true);
      const smtpPayload = JSON.parse(
        (
          db
            .prepare('SELECT content_json FROM messages WHERE id = ?')
            .get(smtpBoundRes.message_id) as { content_json: string }
        ).content_json,
      ) as { setup_email?: { inbound_enabled?: boolean } };
      expect(smtpPayload.setup_email?.inbound_enabled).toBe(false);
    } finally {
      db.close();
    }
  });
});
