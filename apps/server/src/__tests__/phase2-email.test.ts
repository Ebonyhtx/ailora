import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import {
  AiloraError,
  normalizeEmailAddress,
  type ApprovalActionDetail,
  type EmailSendInput,
} from '@ailora/protocol';
import {
  ActionAuthorizer,
  ApprovalGate,
  AutonomyGrantStore,
  EmailAccountStore,
  buildApprovalAutonomyOffers,
  buildApprovalCardPayload,
  buildRoutineSetupAutonomyOffers,
  listActiveAuthorizations,
  projectApprovalActionSummary,
  projectApprovalProvenance,
} from '../approval/index.js';
import {
  EmailConnector,
  resolvePinnedSmtpTarget,
  type EmailTransport,
  type EmailTransportMessage,
  type EmailTransportSendResult,
} from '../capabilities/index.js';
import { readZipArchive } from '../config/zip.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import {
  AuthAndPairingService,
  MainTurnRouter,
  RealtimeWsHub,
  createInteractionApp,
} from '../interaction/index.js';
import {
  buildScopedSnapshot,
  exportBackupZip,
  planAndRestoreBackup,
} from '../interaction/backup.js';
import { ModelGateway } from '../llm/index.js';
import { RunStore } from '../orchestrator/index.js';
import { AttentionGate, IdentityAndMarkdownProjector, MemorySteward } from '../steward/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';
import {
  createBuiltinWorkerTools,
  type WorkerApprovalRequest,
  type WorkerTaskSpec,
} from '../worker/index.js';

const T0 = Date.parse('2026-12-24T10:00:00.000Z');
const MASTER_KEY = 'phase2-email-test-master-key-1234';
const AUTH_SECRET = 'mail-auth-code-secret-9876';

class FakeEmailTransport implements EmailTransport {
  readonly sent: EmailTransportMessage[] = [];
  readonly verified: Array<{ account: string; secret: string }> = [];
  nextMessageId = 'msg_test_1';
  sendError: Error | null = null;
  verifyError: Error | null = null;
  rejected: readonly string[] = [];

  async send(message: EmailTransportMessage): Promise<EmailTransportSendResult> {
    if (this.sendError) throw this.sendError;
    this.sent.push(message);
    return {
      messageId: this.nextMessageId,
      ...(this.rejected.length > 0 ? { rejected: this.rejected } : {}),
    };
  }

  async verify(account: EmailTransportMessage['account'], secret: string): Promise<void> {
    this.verified.push({ account: account.address, secret });
    if (this.verifyError) throw this.verifyError;
  }
}

function createEmailHarness(input: { readonly noAccount?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-phase2-email-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const nowIso = new Date(T0).toISOString();
  db.prepare(
    `INSERT INTO devices (id, name, platform, public_key, token_hash, last_seen_at, created_at)
     VALUES ('dev_email', 'Email Desk', 'web', 'pub-email', 'hash-email', ?, ?)`,
  ).run(nowIso, nowIso);
  db.prepare(
    `INSERT INTO runs (
       id, thread_id, mode, title, status, durability, max_rounds, max_cost_usd,
       timeout_ms, idempotency_key, trace_id, created_at, updated_at
     ) VALUES ('run_email_1', 'thread_main', 'react', 'Email Task', 'running', 'async',
               12, 2.0, 60000, 'idem-email-run-1', 'tr-email-run-1', ?, ?)`,
  ).run(nowIso, nowIso);
  const redactor = new SecretRedactor();
  const vault = new SealedVault(join(dir, 'vault.enc'), redactor);
  vault.create(MASTER_KEY);
  const store = new EmailAccountStore(db);
  const handle = 'cred://email_test1234567890';
  let account: ReturnType<EmailAccountStore['create']> | null = null;
  if (!input.noAccount) {
    vault.setSecret(handle, AUTH_SECRET);
    account = store.create(
      {
        address: 'Me@Example.com',
        display_name: 'Me',
        smtp_host: 'SMTP.Example.com',
        smtp_port: 465,
        secure: true,
        username: '',
        auth_code: AUTH_SECRET,
        vaultHandle: handle,
        actor: 'dev_email',
      },
      T0,
    );
  }
  const transport = new FakeEmailTransport();
  const connector = new EmailConnector({
    accounts: store,
    resolveSecret: (secretHandle) => {
      if (!vault.isUnlocked) return null;
      try {
        return vault.getSecret(secretHandle);
      } catch {
        return null;
      }
    },
    redactor,
    transport,
  });
  const approvalGate = new ApprovalGate(db);
  const authorizer = new ActionAuthorizer({ approvalGate });
  const gateway = new ModelGateway({
    db,
    vault,
    catalog: {
      balanced: [
        {
          provider: 'openai',
          modelId: 'phase2-mock',
          credentialHandle: handle,
          inputCostPer1M: 0,
          outputCostPer1M: 0,
        },
      ],
    },
    resolveLanguageModel: () =>
      new MockLanguageModelV4({
        doGenerate: async () => ({
          content: [{ type: 'text', text: 'done' }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 2, text: 2, reasoning: 0 },
          },
          warnings: [],
        }),
      }),
  });
  return {
    dir,
    db,
    vault,
    redactor,
    store,
    account,
    connector,
    transport,
    approvalGate,
    authorizer,
    gateway,
    cleanup() {
      vault.lock();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeWorker(
  h: ReturnType<typeof createEmailHarness>,
  options: {
    readonly withConnector?: boolean;
    readonly expectedRecipients?: readonly string[];
    readonly routineId?: string;
    readonly permissionMode?: 'auto' | 'ask';
    readonly runId?: string;
  } = {},
) {
  const spec: WorkerTaskSpec = {
    runId: options.runId ?? 'run_email_1',
    threadId: 'thread_main',
    traceId: 'tr-email-worker',
    title: 'Send weekly report',
    intent: 'Send the weekly report',
    mode: 'react',
    adapter: 'builtin',
    acceptanceCriteria: [],
    workspaceSubdir: 'tasks/run_email_1',
    maxRounds: 4,
    maxCostUsd: 1,
    timeoutMs: 60_000,
    inputRefs: [],
    metadata: {},
  };
  return createBuiltinWorkerTools(spec, {
    db: h.db,
    dataDir: h.dir,
    gateway: h.gateway,
    approvalGate: h.approvalGate,
    ...(options.withConnector === false ? {} : { emailConnector: h.connector }),
    ...(options.expectedRecipients ? { expectedRecipients: options.expectedRecipients } : {}),
    ...(options.routineId ? { routineId: options.routineId } : {}),
    ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
    abortSignal: new AbortController().signal,
    drainSteers: () => [],
  });
}

async function callSendEmail(
  built: ReturnType<typeof makeWorker>,
  input: unknown,
): Promise<Record<string, unknown>> {
  const tool = (built.tools as Record<string, unknown>)['send_email'] as {
    execute: (value: unknown, options: unknown) => Promise<Record<string, unknown>>;
  };
  return await tool.execute(input, { toolCallId: 'tc_send_email', messages: [] });
}

function createAppHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-phase2-email-routes-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const redactor = new SecretRedactor();
  const vault = new SealedVault(join(dir, 'vault.enc'), redactor);
  vault.create(MASTER_KEY);
  const gateway = new ModelGateway({
    db,
    vault,
    catalog: {
      balanced: [
        {
          provider: 'openai',
          modelId: 'phase2-routes-mock',
          credentialHandle: 'cred://email_routes_seed',
          inputCostPer1M: 0,
          outputCostPer1M: 0,
        },
      ],
    },
    resolveLanguageModel: () =>
      new MockLanguageModelV4({
        doGenerate: async () => ({
          content: [{ type: 'text', text: '好的。' }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 2, text: 2, reasoning: 0 },
          },
          warnings: [],
        }),
      }),
  });
  const auth = new AuthAndPairingService(db);
  const creds = auth.issueDeviceCredentials({ name: 'Phase 2 Desk', platform: 'web' });
  const wsHub = new RealtimeWsHub(db);
  const runStore = new RunStore(db);
  const steward = new MemorySteward(db, gateway);
  const projector = new IdentityAndMarkdownProjector(db, steward);
  const router = new MainTurnRouter(db, runStore, steward, gateway, wsHub, undefined, {
    dataDir: dir,
    projector,
  });
  const testCalls: unknown[] = [];
  const emailConnector = {
    testConnection: async (input: unknown) => {
      testCalls.push(input);
      const body = input as { address?: string; auth_code?: string };
      if (body.auth_code === 'bad-code') {
        return {
          ok: false,
          code: 'ERR_EMAIL_AUTH_FAILED',
          message: 'Mail server authentication failed',
        };
      }
      return { ok: true, message: 'Connection succeeded.' };
    },
  };
  const approvalGate = new ApprovalGate(db);
  const { app } = createInteractionApp({
    db,
    auth,
    wsHub,
    router,
    runStore,
    approvalGate,
    steward,
    projector,
    attentionGate: new AttentionGate(db, { dataDir: dir }),
    gateway,
    dataDir: dir,
    emailConnector,
    ensureVaultMasterKey: () => MASTER_KEY,
  });
  return {
    dir,
    db,
    vault,
    gateway,
    redactor,
    app,
    testCalls,
    headers: {
      authorization: `Bearer ${creds.deviceToken}`,
      'content-type': 'application/json',
    },
    cleanup() {
      vault.lock();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function emailDetail(
  accountId: string,
  overrides: Partial<ApprovalActionDetail> = {},
): ApprovalActionDetail {
  return {
    account_id: accountId,
    recipients: ['friend@example.com'],
    to: ['friend@example.com'],
    cc: [],
    bcc: [],
    subject: '周报',
    body_bytes: 120,
    body_source: 'task_text',
    attachments: false,
    external_recipients: [],
    ...overrides,
  };
}

describe('Phase 2 email connector, storage, secrets and SSRF boundary', () => {
  it('stores only non-secret metadata and a vault handle, normalizes sends, and rejects attachments/secrets', async () => {
    const h = createEmailHarness();
    try {
      const account = h.account!;
      expect(account.address).toBe('me@example.com');
      expect(account.smtp_host).toBe('smtp.example.com');
      expect(account.username).toBe('me@example.com');
      expect(account.vault_handle).toBe('cred://email_test1234567890');
      const rowJson = JSON.stringify(
        h.db.prepare('SELECT * FROM email_accounts').all() as Array<Record<string, unknown>>,
      );
      expect(rowJson).not.toContain(AUTH_SECRET);
      expect(rowJson).toContain('cred://email_test1234567890');
      expect(h.vault.getSecret(account.vault_handle)).toBe(AUTH_SECRET);

      const sent = await h.connector.send({
        to: ['Friend@Example.com', 'friend@example.com'],
        cc: ['CC@Example.com'],
        bcc: ['Bcc@Example.com'],
        subject: '周报',
        body_text: '你好，这是整理好的内容。',
      });
      expect(sent.recipients).toEqual(['friend@example.com', 'cc@example.com', 'bcc@example.com']);
      expect(sent.to).toEqual(['friend@example.com']);
      expect(sent.cc).toEqual(['cc@example.com']);
      expect(sent.bcc).toEqual(['bcc@example.com']);
      expect(h.transport.sent).toHaveLength(1);
      expect(h.transport.sent[0]?.text).toBe('你好，这是整理好的内容。');
      expect(JSON.stringify(sent)).not.toContain(AUTH_SECRET);
      expect(JSON.stringify(h.redactor.redactString(JSON.stringify(sent)))).not.toContain(
        'auth-code',
      );

      await expect(
        h.connector.send({
          to: ['friend@example.com'],
          subject: '周报',
          body_text: '正文',
          attachments: [{ filename: 'a.txt', content: 'x' }],
        } as unknown as EmailSendInput),
      ).rejects.toMatchObject({ code: 'ERR_VALIDATION' });
      expect(h.transport.sent).toHaveLength(1);

      for (const [subject, body] of [
        ['cred://email_test1234567890', '正文'],
        ['周报', '正文里包含 sk-test1234567890abcdef'],
        ['周报', `密码是 ${AUTH_SECRET}`],
      ] as const) {
        await expect(
          h.connector.send({ to: ['friend@example.com'], subject, body_text: body }),
        ).rejects.toMatchObject({ code: 'ERR_EMAIL_SECRET_BLOCKED' });
      }
      expect(h.transport.sent).toHaveLength(1);

      // Partial/failed transport responses are honest failures, never fake success.
      h.transport.rejected = ['friend@example.com'];
      await expect(
        h.connector.send({ to: ['friend@example.com'], subject: '周报', body_text: '正文' }),
      ).rejects.toMatchObject({ code: 'ERR_EMAIL_RECIPIENT_REJECTED' });
      h.transport.rejected = [];
      const authError = Object.assign(new Error('auth'), { code: 'EAUTH' });
      h.transport.sendError = authError;
      await expect(
        h.connector.send({ to: ['friend@example.com'], subject: '周报', body_text: '正文' }),
      ).rejects.toMatchObject({ code: 'ERR_EMAIL_AUTH_FAILED' });
      h.transport.sendError = null;

      // Test connection uses saved vault secret when auth_code is omitted.
      const ok = await h.connector.testConnection({
        account_id: account.id,
        smtp_host: 'smtp.example.com',
        smtp_port: 465,
        secure: true,
      });
      expect(ok.ok).toBe(true);
      expect(h.transport.verified.at(-1)).toEqual({
        account: 'me@example.com',
        secret: AUTH_SECRET,
      });
      h.transport.verifyError = authError;
      const failed = await h.connector.testConnection({
        account_id: account.id,
        smtp_host: 'smtp.example.com',
        smtp_port: 465,
        secure: true,
      });
      expect(failed).toMatchObject({ ok: false, code: 'ERR_EMAIL_AUTH_FAILED' });
      h.transport.verifyError = null;

      // A saved authorization code is bound to the saved connection identity: it must never
      // be sent to a different SMTP host/port/account without re-entering the code.
      const verifiedBeforeRedirect = h.transport.verified.length;
      const redirected = await h.connector.testConnection({
        account_id: account.id,
        smtp_host: 'evil.example',
        smtp_port: 465,
        secure: true,
      });
      expect(redirected).toMatchObject({ ok: false, code: 'ERR_EMAIL_AUTH_REQUIRED' });
      expect(h.transport.verified).toHaveLength(verifiedBeforeRedirect);
      expect(() =>
        h.store.update(
          account.id,
          { smtp_host: 'evil.example', actor: 'dev_email', rotatedSecret: false },
          T0 + 500,
        ),
      ).toThrowError(/authorization code/i);
      expect(h.store.getRow(account.id)?.smtp_host).toBe('smtp.example.com');
      expect(() =>
        h.store.update(
          account.id,
          { address: 'other@example.com', actor: 'dev_email', rotatedSecret: false },
          T0 + 600,
        ),
      ).toThrowError(/authorization code/i);
      for (const changed of [
        { smtp_host: 'smtp.example.com', smtp_port: 587, secure: true },
        { smtp_host: 'smtp.example.com', smtp_port: 465, secure: false },
        {
          smtp_host: 'smtp.example.com',
          smtp_port: 465,
          secure: true,
          username: 'other@example.com',
        },
      ] as const) {
        const changedTest = await h.connector.testConnection({
          account_id: account.id,
          ...changed,
        });
        expect(changedTest).toMatchObject({ ok: false, code: 'ERR_EMAIL_AUTH_REQUIRED' });
      }
      expect(h.transport.verified).toHaveLength(verifiedBeforeRedirect);
      for (const changed of [
        { smtp_port: 587 },
        { secure: false },
        { username: 'other@example.com' },
      ] as const) {
        expect(() =>
          h.store.update(
            account.id,
            { ...changed, actor: 'dev_email', rotatedSecret: false },
            T0 + 650,
          ),
        ).toThrowError(/authorization code/i);
      }

      // Unlock vault status affects resolution honestly.
      h.vault.lock();
      await expect(
        h.connector.send({ to: ['friend@example.com'], subject: '周报', body_text: '正文' }),
      ).rejects.toMatchObject({ code: 'ERR_EMAIL_NOT_CONFIGURED' });

      const updated = h.store.update(
        account.id,
        { display_name: '小助手', actor: 'dev_email', rotatedSecret: false },
        T0 + 1000,
      );
      expect(updated.display_name).toBe('小助手');
      h.store.delete(account.id, 'dev_email', T0 + 2000);
      expect(h.store.listRows()).toHaveLength(0);
      const audits = h.db
        .prepare(
          "SELECT action FROM audit_logs WHERE action LIKE 'email_account.%' ORDER BY rowid ASC",
        )
        .all() as Array<{ action: string }>;
      expect(audits.map((row) => row.action)).toEqual([
        'email_account.created',
        'email_account.updated',
        'email_account.deleted',
      ]);
      expect(JSON.stringify(audits)).not.toContain(AUTH_SECRET);
    } finally {
      h.cleanup();
    }
  });

  it('pins SMTP DNS resolution and blocks private/localhost or rebinding targets', async () => {
    await expect(
      resolvePinnedSmtpTarget('smtp.example.com', {
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      }),
    ).resolves.toEqual({ address: '93.184.216.34', family: 4, host: 'smtp.example.com' });
    for (const host of ['localhost', '127.0.0.1', '169.254.169.254', 'box.local', 'svc.internal']) {
      await expect(resolvePinnedSmtpTarget(host)).rejects.toMatchObject({
        code: 'ERR_SSRF_BLOCKED',
      });
    }
    await expect(
      resolvePinnedSmtpTarget('smtp.example.com', {
        dnsLookup: async () => [{ address: '10.0.0.5', family: 4 }],
      }),
    ).rejects.toMatchObject({ code: 'ERR_SSRF_BLOCKED' });
    await expect(
      resolvePinnedSmtpTarget('smtp.example.com', {
        dnsLookup: async () => {
          throw new Error('dns down');
        },
      }),
    ).rejects.toMatchObject({ code: 'ERR_SSRF_BLOCKED' });
    await expect(
      resolvePinnedSmtpTarget('127.0.0.1', { allowPrivateHosts: ['127.0.0.1'] }),
    ).resolves.toMatchObject({ address: '127.0.0.1' });
    expect(normalizeEmailAddress('Bad Address@example.com')).toBeNull();
    expect(normalizeEmailAddress('Friend@Example.com')).toBe('friend@example.com');
  });
});

describe('Phase 2 email permissions, offers, approval provenance and worker send_email', () => {
  it('enforces exact recipient scope, task/routine constraints, deny-on-expansion and deferred consumption', () => {
    const h = createEmailHarness();
    try {
      const accountId = h.account!.id;
      const grants = new AutonomyGrantStore(h.db);
      const longTerm = grants.createGrant({
        spec: {
          kind: 'email_recipient',
          scope: { connector: 'email', account_id: accountId, recipients: ['friend@example.com'] },
          constraints: { allow_attachments: false, allow_cc_bcc_expansion: false },
        },
        sourceKind: 'approval_remember',
        actorDeviceId: 'dev_email',
        nowMs: T0,
      }).grant;
      const base = {
        connector: 'email',
        destination: 'friend@example.com',
        use_case: 'email_send',
        risk_tier: 'medium' as const,
        run_id: 'run_email_1',
        nowMs: T0,
        detail: emailDetail(accountId),
      };
      const allowed = h.authorizer.authorize({ ...base, defer_consumption: true });
      expect(allowed.mode).toBe('autonomy_grant');
      expect(grants.getById(longTerm.id)?.used_count).toBe(0);
      const finalized = h.authorizer.finalizeDeferred(
        allowed,
        { ...base, defer_consumption: true },
        'test',
      );
      expect(finalized.consumed).toBe(true);
      expect(grants.getById(longTerm.id)?.used_count).toBe(1);
      expect(
        (
          h.db
            .prepare(
              "SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'permission.auto_allowed'",
            )
            .get() as { cnt: number }
        ).cnt,
      ).toBe(1);

      for (const detail of [
        emailDetail(accountId, {
          recipients: ['new@example.com'],
          to: ['new@example.com'],
          external_recipients: ['new@example.com'],
        }),
        emailDetail(accountId, {
          recipients: ['friend@example.com', 'cc@example.com'],
          cc: ['cc@example.com'],
        }),
        emailDetail(accountId, {
          recipients: ['friend@example.com'],
          bcc: ['hidden@example.com'],
        }),
        emailDetail(accountId, { attachments: true }),
      ]) {
        const decision = h.authorizer.getEngine().evaluate({
          ...base,
          destination: detail.recipients?.join(', ') ?? 'friend@example.com',
          detail,
        });
        expect(decision.outcome).toBe('deny');
        expect(decision.reason_code).toBe('email_recipient_out_of_scope');
        expect(decision.agent_feedback).toBeTruthy();
      }

      // A different account is not governed by this account's grant → ask once.
      const otherAccount = h.store.create(
        {
          address: 'other@example.com',
          smtp_host: 'smtp.other.example',
          smtp_port: 465,
          secure: true,
          auth_code: 'other-secret',
          vaultHandle: 'cred://email_other123456',
          actor: 'dev_email',
        },
        T0,
      );
      expect(
        h.authorizer.getEngine().evaluate({
          ...base,
          detail: emailDetail(otherAccount.id),
        }).outcome,
      ).toBe('ask_user');

      // Task-scoped grant matches one active run, denies expansions within that run, and
      // becomes inactive (matching and Settings projection) once the run is terminal.
      const taskNow = new Date(T0).toISOString();
      for (const runId of ['run_task_1', 'run_task_2']) {
        h.db
          .prepare(
            `INSERT INTO runs (
               id, thread_id, mode, title, status, durability, max_rounds, max_cost_usd,
               timeout_ms, idempotency_key, trace_id, created_at, updated_at
             ) VALUES (?, 'thread_main', 'react', 'Email Task', 'running', 'async',
                       12, 2.0, 60000, ?, ?, ?, ?)`,
          )
          .run(runId, `idem-${runId}`, `tr-${runId}`, taskNow, taskNow);
      }
      const taskAccount = h.store.create(
        {
          address: 'tasksender@example.com',
          smtp_host: 'smtp.example.com',
          smtp_port: 465,
          secure: true,
          auth_code: 'task-secret',
          vaultHandle: 'cred://email_task123456789',
          actor: 'dev_email',
        },
        T0,
      );
      const taskGrant = grants.createGrant({
        spec: {
          kind: 'email_recipient',
          scope: {
            connector: 'email',
            account_id: taskAccount.id,
            recipients: ['task@example.com'],
          },
          constraints: {
            task_id: 'run_task_1',
            allow_attachments: false,
            allow_cc_bcc_expansion: false,
          },
        },
        sourceKind: 'approval_remember',
        actorDeviceId: 'dev_email',
        nowMs: T0,
      }).grant;
      const taskDetail = emailDetail(taskAccount.id, {
        recipients: ['task@example.com'],
        to: ['task@example.com'],
      });
      expect(
        h.authorizer.getEngine().evaluate({
          ...base,
          run_id: 'run_task_1',
          destination: 'task@example.com',
          detail: taskDetail,
        }).outcome,
      ).toBe('allow');
      expect(grants.getById(taskGrant.id)?.used_count).toBe(1);
      expect(
        h.authorizer.getEngine().evaluate({
          ...base,
          run_id: 'run_task_2',
          destination: 'task@example.com',
          detail: taskDetail,
        }).outcome,
      ).toBe('ask_user');
      expect(
        h.authorizer.getEngine().evaluate({
          ...base,
          run_id: 'run_task_1',
          destination: 'task@example.com, extra@example.com',
          detail: emailDetail(taskAccount.id, {
            recipients: ['task@example.com', 'extra@example.com'],
            to: ['task@example.com'],
            cc: ['extra@example.com'],
          }),
        }).outcome,
      ).toBe('deny');

      h.db
        .prepare("UPDATE runs SET status = 'completed', updated_at = ? WHERE id = 'run_task_1'")
        .run(taskNow);
      expect(
        h.authorizer.getEngine().evaluate({
          ...base,
          run_id: 'run_task_1',
          destination: 'task@example.com',
          detail: taskDetail,
        }).outcome,
      ).toBe('ask_user');
      expect(
        h.authorizer.getEngine().evaluate({
          ...base,
          run_id: 'run_task_1',
          destination: 'task@example.com, extra@example.com',
          detail: emailDetail(taskAccount.id, {
            recipients: ['task@example.com', 'extra@example.com'],
            to: ['task@example.com'],
            cc: ['extra@example.com'],
          }),
        }).outcome,
      ).toBe('ask_user');
      expect(
        listActiveAuthorizations(h.db, { nowMs: T0 }).some((view) => view.id === taskGrant.id),
      ).toBe(false);

      // Routine-scoped grant matches only while the routine context matches.
      const routineAccount = h.store.create(
        {
          address: 'routinesender@example.com',
          smtp_host: 'smtp.example.com',
          smtp_port: 465,
          secure: true,
          auth_code: 'routine-secret',
          vaultHandle: 'cred://email_routine1234567',
          actor: 'dev_email',
        },
        T0,
      );
      const routineGrant = grants.createGrant({
        spec: {
          kind: 'email_recipient',
          scope: {
            connector: 'email',
            account_id: routineAccount.id,
            recipients: ['routine@example.com'],
          },
          constraints: {
            routine_id: 'rtn_1',
            allow_attachments: false,
            allow_cc_bcc_expansion: false,
          },
        },
        sourceKind: 'routine_setup',
        actorDeviceId: 'dev_email',
        nowMs: T0,
      }).grant;
      const routineDetail = emailDetail(routineAccount.id, {
        recipients: ['routine@example.com'],
        to: ['routine@example.com'],
      });
      expect(
        h.authorizer.getEngine().evaluate({
          ...base,
          run_id: 'run_routine_1',
          routine_id: 'rtn_1',
          destination: 'routine@example.com',
          detail: routineDetail,
        }).outcome,
      ).toBe('allow');
      expect(grants.getById(routineGrant.id)?.used_count).toBe(1);
      expect(
        h.authorizer.getEngine().evaluate({
          ...base,
          run_id: 'run_routine_2',
          routine_id: 'rtn_2',
          destination: 'routine@example.com',
          detail: routineDetail,
        }).outcome,
      ).toBe('ask_user');
    } finally {
      h.cleanup();
    }
  });

  it('builds taint-aware offers, routine setup offers and approval card provenance without leaking', () => {
    const h = createEmailHarness();
    try {
      const accountId = h.account!.id;
      const detail = emailDetail(accountId);
      const offers = buildApprovalAutonomyOffers(h.db, {
        connector: 'email',
        destination: 'friend@example.com',
        use_case: 'email_send',
        risk_tier: 'medium',
        run_id: 'run_email_1',
        nowMs: T0,
        detail,
      });
      expect(offers.map((offer) => offer.kind)).toEqual(['email_recipient', 'email_recipient']);
      expect(offers[0]!.grant).toMatchObject({
        kind: 'email_recipient',
        scope: { connector: 'email', account_id: accountId, recipients: ['friend@example.com'] },
        constraints: { allow_attachments: false, allow_cc_bcc_expansion: false },
      });
      expect(offers[1]!.grant).toMatchObject({
        constraints: { task_id: 'run_email_1' },
      });

      const taintedOffers = buildApprovalAutonomyOffers(h.db, {
        connector: 'email',
        destination: 'friend@example.com',
        use_case: 'email_send',
        risk_tier: 'medium',
        run_id: 'run_email_1',
        nowMs: T0,
        detail: emailDetail(accountId, { external_recipients: ['friend@example.com'] }),
      });
      expect(taintedOffers).toEqual([]);

      const multiOffers = buildApprovalAutonomyOffers(h.db, {
        connector: 'email',
        destination: 'a@example.com, b@example.com',
        use_case: 'email_send',
        risk_tier: 'medium',
        run_id: 'run_email_1',
        nowMs: T0,
        detail: emailDetail(accountId, {
          recipients: ['a@example.com', 'b@example.com'],
          to: ['a@example.com'],
          cc: ['b@example.com'],
        }),
      });
      expect(multiOffers).toHaveLength(1);
      expect(multiOffers[0]!.title_zh).toContain('这些收件人');
      expect(multiOffers[0]!.grant).toMatchObject({
        constraints: { task_id: 'run_email_1' },
      });

      const routineOffers = buildRoutineSetupAutonomyOffers(h.db, {
        expectedRecipients: ['friend@example.com'],
        expectedSites: ['https://example.com'],
      });
      expect(routineOffers.map((offer) => offer.kind)).toEqual(['email_recipient', 'site']);
      expect(routineOffers[0]!.grant).toMatchObject({
        constraints: { routine_id: '__routine_pending__' },
      });
      expect(routineOffers[1]!.grant).toMatchObject({
        kind: 'site',
        scope: { connector: 'browser', origin: 'https://example.com' },
        constraints: { routine_id: '__routine_pending__' },
      });

      const summary = projectApprovalActionSummary({
        connector: 'email',
        destination: 'friend@example.com',
        use_case: 'email_send',
        impact_summary: '想把《周报》发给 friend@example.com',
        risk_tier: 'medium',
        scope: 'once',
        detail,
      });
      expect(summary.action_summary).toBe('想把《周报》发给 friend@example.com');
      expect(summary.risk_reason).toContain('无法撤回');
      expect(summary.risk_reason).not.toContain('内容来自');
      expect(projectApprovalProvenance(detail)).toEqual({ body_source: 'task_text' });
      expect(projectApprovalProvenance(detail).tainted).toBeUndefined();

      const taintedDetail = emailDetail(accountId, {
        external_recipients: ['friend@example.com'],
      });
      expect(projectApprovalProvenance(taintedDetail)).toEqual({
        body_source: 'task_text',
        tainted: true,
      });
      const cardPayload = buildApprovalCardPayload({
        cardId: 'crd_test',
        threadId: 'thread_main',
        runId: 'run_email_1',
        cardMessageId: 'msg_card',
        approvalId: 'apr_test',
        title: '想把《周报》发给 friend@example.com',
        prompt: '想把《周报》发给 friend@example.com',
        connector: 'email',
        destination: 'friend@example.com',
        riskTier: 'medium',
        expiresAt: null,
        useCase: 'email_send',
        detail: taintedDetail,
        autonomyOffers: taintedOffers,
      });
      expect(cardPayload.tainted).toBe(true);
      expect(cardPayload.body_source).toBe('task_text');
      expect(cardPayload).not.toHaveProperty('taint_warning');
      expect(cardPayload).not.toHaveProperty('content_source');
      expect(cardPayload.autonomy_offers).toBeUndefined();
    } finally {
      h.cleanup();
    }
  });

  it('send_email asks, auto-sends within scope, denies expansions, rejects attachments/secrets and never consumes on failure', async () => {
    const h = createEmailHarness();
    try {
      const accountId = h.account!.id;
      const built = makeWorker(h, { expectedRecipients: ['friend@example.com'] });
      expect(built.tools['send_email']).toBeTypeOf('object');

      // No configured sender → honest structured error.
      const missing = await callSendEmail(makeWorker(h, { withConnector: false }), {
        to: ['friend@example.com'],
        subject: '周报',
        body_text: '整理好的内容',
      });
      expect(missing).toMatchObject({ ok: false, code: 'ERR_EMAIL_NOT_CONFIGURED' });
      expect(missing.user_summary).toContain('发件邮箱');

      // No grant → approval request with safe detail and provenance.
      const asks = await callSendEmail(built, {
        to: ['Friend@Example.com'],
        subject: '周报',
        body_text: '整理好的内容',
      });
      expect(asks).toMatchObject({ ok: false, needs_approval: true });
      const pending = built.state.pendingApproval as WorkerApprovalRequest;
      expect(pending.connector).toBe('email');
      expect(pending.use_case).toBe('email_send');
      expect(pending.destination).toBe('friend@example.com');
      expect(pending.risk_tier).toBe('medium');
      expect(pending.impact_summary).toBe('想把《周报》发给 friend@example.com');
      expect(pending.detail).toMatchObject({
        account_id: accountId,
        recipients: ['friend@example.com'],
        subject: '周报',
        attachments: false,
        external_recipients: [],
      });
      built.state.pendingApproval = null;
      expect(h.transport.sent).toHaveLength(0);
      expect(
        buildApprovalAutonomyOffers(h.db, {
          connector: pending.connector,
          destination: pending.destination,
          use_case: pending.use_case,
          risk_tier: pending.risk_tier,
          run_id: 'run_email_1',
          nowMs: T0,
          ...(pending.detail ? { detail: pending.detail } : {}),
        }),
      ).toHaveLength(2);

      // External-content recipient: no long-term/task offers and explicit taint detail.
      const tainted = makeWorker(h, { expectedRecipients: ['known@example.com'] });
      const taintedAsk = await callSendEmail(tainted, {
        to: ['outside@example.com'],
        subject: '周报',
        body_text: '整理好的内容',
      });
      expect(taintedAsk).toMatchObject({ ok: false, needs_approval: true });
      const taintedPending = tainted.state.pendingApproval as WorkerApprovalRequest;
      expect(taintedPending.detail).toMatchObject({
        external_recipients: ['outside@example.com'],
      });
      expect(
        buildApprovalAutonomyOffers(h.db, {
          connector: taintedPending.connector,
          destination: taintedPending.destination,
          use_case: taintedPending.use_case,
          risk_tier: taintedPending.risk_tier,
          run_id: 'run_email_1',
          nowMs: T0,
          ...(taintedPending.detail ? { detail: taintedPending.detail } : {}),
        }),
      ).toEqual([]);

      // Attachments and HTML fields are rejected at the strict schema boundary.
      for (const extra of [
        { attachments: [{ filename: 'x.txt', content: 'a' }] },
        { html: '<b>hi</b>' },
      ]) {
        const rejected = await callSendEmail(built, {
          to: ['friend@example.com'],
          subject: '周报',
          body_text: '整理好的内容',
          ...extra,
        });
        expect(rejected).toMatchObject({ ok: false, code: 'ERR_EMAIL_VALIDATION' });
      }

      // Matching long-term grant auto-sends and increments usage only on success.
      const grants = new AutonomyGrantStore(h.db);
      const grant = grants.createGrant({
        spec: {
          kind: 'email_recipient',
          scope: { connector: 'email', account_id: accountId, recipients: ['friend@example.com'] },
          constraints: { allow_attachments: false, allow_cc_bcc_expansion: false },
        },
        sourceKind: 'approval_remember',
        actorDeviceId: 'dev_email',
        nowMs: T0,
      }).grant;
      const sent = await callSendEmail(built, {
        to: ['friend@example.com'],
        subject: '周报',
        body_text: '整理好的内容',
      });
      expect(sent).toMatchObject({
        ok: true,
        recipients: ['friend@example.com'],
        subject: '周报',
        scope_recorded: true,
      });
      expect(h.transport.sent).toHaveLength(1);
      expect(grants.getById(grant.id)?.used_count).toBe(1);
      expect(
        (
          h.db
            .prepare(
              "SELECT COUNT(*) AS cnt FROM event_log WHERE event_type = 'run.updated' AND entity_id = 'run_email_1' AND json_extract(payload_json, '$.event') = 'email.sent'",
            )
            .get() as { cnt: number }
        ).cnt,
      ).toBeGreaterThanOrEqual(1);

      // Out-of-scope recipient and cc expansion are deterministic denials, not sends/asks.
      for (const input of [
        { to: ['stranger@example.com'], subject: '周报', body_text: '内容' },
        {
          to: ['friend@example.com'],
          cc: ['stranger@example.com'],
          subject: '周报',
          body_text: '内容',
        },
      ]) {
        const denied = await callSendEmail(built, input);
        expect(denied).toMatchObject({
          ok: false,
          code: 'ERR_POLICY_DENIED',
          reason_code: 'email_recipient_out_of_scope',
        });
        expect(denied.agent_feedback).toBeTruthy();
        expect(denied.user_summary).toBeTruthy();
      }
      expect(h.transport.sent).toHaveLength(1);
      expect(grants.getById(grant.id)?.used_count).toBe(1);

      // Failed sends and secret-blocked sends leave grant usage unconsumed.
      h.transport.sendError = new Error('network down');
      const failed = await callSendEmail(built, {
        to: ['friend@example.com'],
        subject: '周报',
        body_text: '整理好的内容',
      });
      expect(failed).toMatchObject({ ok: false, code: 'ERR_EMAIL_DELIVERY_FAILED' });
      expect(grants.getById(grant.id)?.used_count).toBe(1);
      h.transport.sendError = null;

      const blocked = await callSendEmail(built, {
        to: ['friend@example.com'],
        subject: '周报',
        body_text: `包含密码 ${AUTH_SECRET}`,
      });
      expect(blocked).toMatchObject({ ok: false, code: 'ERR_EMAIL_SECRET_BLOCKED' });
      expect(grants.getById(grant.id)?.used_count).toBe(1);
      const auditActions = (
        h.db.prepare('SELECT action FROM audit_logs').all() as Array<{ action: string }>
      ).map((row) => row.action);
      expect(auditActions).toEqual(
        expect.arrayContaining([
          'email.sent',
          'email.denied',
          'email.send_failed',
          'email.secret_blocked',
        ]),
      );
      expect(JSON.stringify(h.db.prepare('SELECT * FROM audit_logs').all())).not.toContain(
        AUTH_SECRET,
      );

      // Secret/cred:// content is rejected at the tool boundary before any approval detail,
      // offer, pending card, or impact summary can persist it.
      const approvalCountBefore = (
        h.db.prepare('SELECT COUNT(*) AS cnt FROM approvals').get() as { cnt: number }
      ).cnt;
      const cardCountBefore = (
        h.db.prepare("SELECT COUNT(*) AS cnt FROM messages WHERE role = 'card'").get() as {
          cnt: number;
        }
      ).cnt;
      const secretBuilt = makeWorker(h, { expectedRecipients: ['friend@example.com'] });
      for (const payload of [
        { subject: 'cred://email_test1234567890 周报', body_text: '正文' },
        { subject: '周报', body_text: `正文里的密码 ${AUTH_SECRET}` },
        { subject: 'token sk-test1234567890abcdef', body_text: '正文' },
      ]) {
        const rejectedSecret = await callSendEmail(secretBuilt, {
          to: ['new@example.com'],
          ...payload,
        });
        expect(rejectedSecret).toMatchObject({ ok: false, code: 'ERR_EMAIL_SECRET_BLOCKED' });
        expect(rejectedSecret).not.toHaveProperty('needs_approval');
        expect(secretBuilt.state.pendingApproval).toBeNull();
      }
      expect(
        (h.db.prepare('SELECT COUNT(*) AS cnt FROM approvals').get() as { cnt: number }).cnt,
      ).toBe(approvalCountBefore);
      expect(
        (
          h.db.prepare("SELECT COUNT(*) AS cnt FROM messages WHERE role = 'card'").get() as {
            cnt: number;
          }
        ).cnt,
      ).toBe(cardCountBefore);
      const persistedApprovals = JSON.stringify(
        h.db.prepare('SELECT * FROM approvals').all() as Array<Record<string, unknown>>,
      );
      expect(persistedApprovals).not.toContain('cred://email_test1234567890');
      expect(persistedApprovals).not.toContain(AUTH_SECRET);
      expect(persistedApprovals).not.toContain('sk-test1234567890abcdef');
      expect(
        JSON.stringify(
          h.db.prepare('SELECT * FROM messages').all() as Array<Record<string, unknown>>,
        ),
      ).not.toContain(AUTH_SECRET);

      // Approval path: failure leaves the approved once-approval unconsumed; retry succeeds.
      const approveAccount = h.store.create(
        {
          address: 'approval-sender@example.com',
          smtp_host: 'smtp.example.com',
          smtp_port: 465,
          secure: true,
          auth_code: 'approval-secret',
          vaultHandle: 'cred://email_approve12345',
          actor: 'dev_email',
        },
        T0,
      );
      h.vault.setSecret(approveAccount.vault_handle, 'approval-secret');
      const approvalBuilt = makeWorker(h, { expectedRecipients: ['approve@example.com'] });
      const firstAsk = await callSendEmail(approvalBuilt, {
        account_id: approveAccount.id,
        to: ['approve@example.com'],
        subject: '审批测试',
        body_text: '正文',
      });
      expect(firstAsk).toMatchObject({ ok: false, needs_approval: true });
      const req = approvalBuilt.state.pendingApproval as WorkerApprovalRequest;
      approvalBuilt.state.pendingApproval = null;
      const pendingApproval = h.approvalGate.createPendingApproval({
        runId: 'run_email_1',
        cardMessageId: 'msg_email_approval',
        connector: req.connector,
        destination: req.destination,
        useCase: req.use_case,
        impactSummary: req.impact_summary,
        riskTier: req.risk_tier,
        scope: 'once',
        nowMs: Date.now(),
      });
      h.approvalGate.decideApproval(
        pendingApproval.id,
        { decision: 'approve', decided_by_device_id: 'dev_email' },
        { nowMs: Date.now() },
      );
      h.transport.sendError = new Error('temporary failure');
      const approvalFailed = await callSendEmail(approvalBuilt, {
        account_id: approveAccount.id,
        to: ['approve@example.com'],
        subject: '审批测试',
        body_text: '正文',
      });
      expect(approvalFailed.ok).toBe(false);
      expect(h.approvalGate.getById(pendingApproval.id)?.consumed_at).toBeNull();
      h.transport.sendError = null;
      const approvalSent = await callSendEmail(approvalBuilt, {
        account_id: approveAccount.id,
        to: ['approve@example.com'],
        subject: '审批测试',
        body_text: '正文',
      });
      expect(approvalSent).toMatchObject({ ok: true, scope_recorded: true });
      expect(h.approvalGate.getById(pendingApproval.id)?.consumed_at).toBeTruthy();
    } finally {
      h.cleanup();
    }
  });
});

describe('Phase 2 email account routes, backup/restore and reset coverage', () => {
  it('manages sender accounts through authenticated endpoints without exposing or storing raw secrets', async () => {
    const h = createAppHarness();
    try {
      const initial = await h.app.request('/api/email-accounts', { headers: h.headers });
      expect(initial.status).toBe(200);
      expect(await initial.json()).toEqual({ vault_unlocked: true, items: [] });

      const createdRes = await h.app.request('/api/email-accounts', {
        method: 'POST',
        headers: h.headers,
        body: JSON.stringify({
          address: 'Sender@Example.com',
          display_name: '发件人',
          smtp_host: 'smtp.example.com',
          smtp_port: 465,
          secure: true,
          auth_code: AUTH_SECRET,
        }),
      });
      expect(createdRes.status).toBe(201);
      const created = (await createdRes.json()) as {
        item: Record<string, unknown> & { id: string; address: string };
      };
      expect(created.item.address).toBe('sender@example.com');
      expect(created.item.credential_configured).toBe(true);
      expect(created.item).not.toHaveProperty('auth_code');
      expect(created.item).not.toHaveProperty('vault_handle');
      const id = created.item.id;
      const row = h.db.prepare('SELECT * FROM email_accounts WHERE id = ?').get(id) as {
        vault_handle: string;
        smtp_host: string;
      };
      expect(row.smtp_host).toBe('smtp.example.com');
      expect(row.vault_handle).toMatch(/^cred:\/\/email_/);
      expect(JSON.stringify(row)).not.toContain(AUTH_SECRET);
      expect(h.vault.getSecret(row.vault_handle)).toBe(AUTH_SECRET);

      const patchedRes = await h.app.request(`/api/email-accounts/${id}`, {
        method: 'PATCH',
        headers: h.headers,
        body: JSON.stringify({ display_name: '新名字', auth_code: 'rotated-auth-code-4321' }),
      });
      expect(patchedRes.status).toBe(200);
      expect(
        ((await patchedRes.json()) as { item: { display_name: string } }).item.display_name,
      ).toBe('新名字');
      const rotatedRow = h.db
        .prepare('SELECT vault_handle FROM email_accounts WHERE id = ?')
        .get(id) as { vault_handle: string };
      expect(rotatedRow.vault_handle).not.toBe(row.vault_handle);
      expect(h.vault.listHandles()).not.toContain(row.vault_handle);
      expect(h.vault.getSecret(rotatedRow.vault_handle)).toBe('rotated-auth-code-4321');
      const blockedHostPatch = await h.app.request(`/api/email-accounts/${id}`, {
        method: 'PATCH',
        headers: h.headers,
        body: JSON.stringify({ smtp_host: 'evil.example' }),
      });
      expect(blockedHostPatch.status).toBe(400);
      expect(((await blockedHostPatch.json()) as { error?: { code?: string } }).error?.code).toBe(
        'ERR_EMAIL_AUTH_REQUIRED',
      );
      expect(
        (
          h.db.prepare('SELECT smtp_host FROM email_accounts WHERE id = ?').get(id) as {
            smtp_host: string;
          }
        ).smtp_host,
      ).toBe('smtp.example.com');

      const deviceId = (h.db.prepare('SELECT id FROM devices LIMIT 1').get() as { id: string }).id;
      const emailGrant = new AutonomyGrantStore(h.db).createGrant({
        spec: {
          kind: 'email_recipient',
          scope: { connector: 'email', account_id: id, recipients: ['friend@example.com'] },
          constraints: {},
        },
        sourceKind: 'approval_remember',
        actorDeviceId: deviceId,
        nowMs: Date.now(),
      }).grant;

      const testOk = await h.app.request('/api/email-accounts/test', {
        method: 'POST',
        headers: h.headers,
        body: JSON.stringify({
          account_id: id,
          smtp_host: 'smtp.example.com',
          smtp_port: 465,
          secure: true,
        }),
      });
      expect(testOk.status).toBe(200);
      expect(await testOk.json()).toEqual({ ok: true, message: 'Connection succeeded.' });
      const testBad = await h.app.request('/api/email-accounts/test', {
        method: 'POST',
        headers: h.headers,
        body: JSON.stringify({
          address: 'sender@example.com',
          smtp_host: 'smtp.example.com',
          smtp_port: 465,
          secure: false,
          auth_code: 'bad-code',
        }),
      });
      expect(((await testBad.json()) as { code: string }).code).toBe('ERR_EMAIL_AUTH_FAILED');
      expect(h.testCalls).toHaveLength(2);

      const auditJson = JSON.stringify(h.db.prepare('SELECT * FROM audit_logs').all());
      expect(auditJson).not.toContain(AUTH_SECRET);
      expect(auditJson).not.toContain('rotated-auth-code-4321');

      const deletedRes = await h.app.request(`/api/email-accounts/${id}`, {
        method: 'DELETE',
        headers: h.headers,
      });
      expect(deletedRes.status).toBe(200);
      expect(
        (h.db.prepare('SELECT COUNT(*) AS cnt FROM email_accounts').get() as { cnt: number }).cnt,
      ).toBe(0);
      expect(h.gateway.getVaultStatus().configured_handles).not.toContain(row.vault_handle);
      expect(h.gateway.getVaultStatus().configured_handles).not.toContain(rotatedRow.vault_handle);
      const revokedGrant = new AutonomyGrantStore(h.db).getById(emailGrant.id);
      expect(revokedGrant?.revoked_at).toBeTruthy();
      const revokeAudit = h.db
        .prepare(
          "SELECT metadata_json FROM audit_logs WHERE action = 'autonomy_grant.revoked' AND target_ref = ?",
        )
        .get(emailGrant.id) as { metadata_json: string } | undefined;
      expect(revokeAudit?.metadata_json).toContain('email_account_deleted');
    } finally {
      h.cleanup();
    }
  });

  it('ignores restored email accounts whose vault handle is not an email credential', async () => {
    const source = createEmailHarness();
    const targetDir = mkdtempSync(join(tmpdir(), 'ailora-phase2-email-bad-restore-'));
    const targetDb = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(targetDb);
    try {
      const nowIso = new Date(T0).toISOString();
      source.db
        .prepare(
          `INSERT INTO email_accounts (
             id, address, display_name, smtp_host, smtp_port, secure, username,
             vault_handle, created_at, updated_at
           ) VALUES ('eml_badhandle', 'bad@example.com', '', 'smtp.bad.example', 465, 1,
                     'bad@example.com', 'cred://openai', ?, ?)`,
        )
        .run(nowIso, nowIso);
      const exported = exportBackupZip(source.db, source.dir, ['settings']);
      const restored = await planAndRestoreBackup(
        targetDb,
        targetDir,
        { format: 'zip', zipBuffer: exported.buffer, scopes: ['settings'] },
        false,
      );
      expect(restored.ok).toBe(true);
      expect(restored.counts.email_accounts).toBe(1);
      const rows = targetDb.prepare('SELECT id, vault_handle FROM email_accounts').all() as Array<{
        id: string;
        vault_handle: string;
      }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.id).not.toBe('eml_badhandle');
      expect(rows[0]?.vault_handle).toMatch(/^cred:\/\/email_/);
    } finally {
      targetDb.close();
      rmSync(targetDir, { recursive: true, force: true });
      source.cleanup();
    }
  });

  it('round-trips email_accounts in settings backup without secrets and tolerates old backups', async () => {
    const source = createEmailHarness();
    const dirs: string[] = [source.dir];
    const dbs: Array<{ close(): void }> = [source.db];
    try {
      const snapshot = buildScopedSnapshot(source.db, ['settings']);
      expect(snapshot.settings?.email_accounts).toHaveLength(1);
      const snapshotJson = JSON.stringify(snapshot);
      expect(snapshotJson).toContain('cred://email_test1234567890');
      expect(snapshotJson).not.toContain(AUTH_SECRET);

      const exported = exportBackupZip(source.db, source.dir, ['settings']);
      const zipEntries = readZipArchive(exported.buffer);
      const snapEntry = zipEntries.find((entry) => entry.path === 'snapshot.json');
      expect(snapEntry).toBeTruthy();
      expect(snapEntry!.data.toString('utf8')).not.toContain(AUTH_SECRET);
      expect(snapEntry!.data.toString('utf8')).toContain('email_accounts');
      const preview = buildScopedSnapshot(source.db, ['settings']);
      const previewJson = JSON.stringify(preview);
      expect(previewJson).not.toContain(AUTH_SECRET);

      const targetDir = mkdtempSync(join(tmpdir(), 'ailora-phase2-email-restore-'));
      dirs.push(targetDir);
      const targetDb = openAiloraDatabase({ dbPath: ':memory:' });
      dbs.push(targetDb);
      runMigrations(targetDb);
      const restored = await planAndRestoreBackup(
        targetDb,
        targetDir,
        { format: 'zip', zipBuffer: exported.buffer, scopes: ['settings'] },
        false,
      );
      expect(restored.ok).toBe(true);
      expect(restored.counts.email_accounts).toBe(1);
      const restoredRow = targetDb.prepare('SELECT * FROM email_accounts').get() as {
        id: string;
        address: string;
        vault_handle: string;
      };
      expect(restoredRow.address).toBe('me@example.com');
      // A restored/new row never reuses the incoming handle as a live local credential; it
      // gets a fresh unconfigured email handle and requires re-entering the authorization code.
      expect(restoredRow.vault_handle).toMatch(/^cred:\/\/email_/);
      expect(restoredRow.vault_handle).not.toBe('cred://email_test1234567890');

      // Restoring onto an existing row keeps the local vault handle and adds no secret.
      targetDb
        .prepare('UPDATE email_accounts SET vault_handle = ? WHERE id = ?')
        .run('cred://email_local_handle', restoredRow.id);
      const restoredAgain = await planAndRestoreBackup(
        targetDb,
        targetDir,
        { format: 'zip', zipBuffer: exported.buffer, scopes: ['settings'] },
        false,
      );
      expect(restoredAgain.counts.email_accounts).toBe(1);
      const preserved = targetDb
        .prepare('SELECT vault_handle FROM email_accounts WHERE id = ?')
        .get(restoredRow.id) as { vault_handle: string };
      expect(preserved.vault_handle).toBe('cred://email_local_handle');
      expect(JSON.stringify(targetDb.prepare('SELECT * FROM audit_logs').all())).not.toContain(
        AUTH_SECRET,
      );

      // Old backups without email_accounts restore cleanly.
      const emptyDir = mkdtempSync(join(tmpdir(), 'ailora-phase2-email-old-'));
      dirs.push(emptyDir);
      const emptyDb = openAiloraDatabase({ dbPath: ':memory:' });
      dbs.push(emptyDb);
      runMigrations(emptyDb);
      const oldZip = exportBackupZip(emptyDb, emptyDir, ['settings']);
      const oldRestore = await planAndRestoreBackup(
        targetDb,
        targetDir,
        { format: 'zip', zipBuffer: oldZip.buffer, scopes: ['settings'] },
        false,
      );
      expect(oldRestore.ok).toBe(true);
      expect(oldRestore.counts.email_accounts).toBe(0);
      expect(
        (targetDb.prepare('SELECT COUNT(*) AS cnt FROM email_accounts').get() as { cnt: number })
          .cnt,
      ).toBe(1);
    } finally {
      for (const db of dbs.reverse()) db.close();
      for (const dir of dirs.reverse()) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never lets restored email metadata reuse a local credential on a changed connection or new row', async () => {
    const source = createEmailHarness();
    const target = createEmailHarness();
    const targetDir = mkdtempSync(join(tmpdir(), 'ailora-phase2-email-rebind-'));
    try {
      const targetAccount = target.account!;
      const nowIso = new Date(T0).toISOString();
      // Target has a real local secret bound to its own current connection.
      target.db
        .prepare('UPDATE email_accounts SET vault_handle = ? WHERE id = ?')
        .run('cred://email_local_victim', targetAccount.id);
      target.vault.setSecret('cred://email_local_victim', AUTH_SECRET);

      // A same-connection restore keeps the local handle and its vault secret.
      const sameConnectionExport = exportBackupZip(source.db, source.dir, ['settings']);
      const restoredSame = await planAndRestoreBackup(
        target.db,
        targetDir,
        { format: 'zip', zipBuffer: sameConnectionExport.buffer, scopes: ['settings'] },
        false,
        { deleteSecret: (handle) => target.vault.deleteSecret(handle) },
      );
      expect(restoredSame.ok).toBe(true);
      expect(target.store.getRow(targetAccount.id)?.vault_handle).toBe('cred://email_local_victim');
      expect(target.vault.listHandles()).toContain('cred://email_local_victim');

      // Backup row uses the SAME account id but different connection metadata.
      source.db
        .prepare(
          `UPDATE email_accounts
           SET id = ?, address = ?, smtp_host = ?, smtp_port = ?, secure = ?, username = ?
           WHERE id = ?`,
        )
        .run(
          targetAccount.id,
          'evil@example.com',
          'smtp.evil.example',
          587,
          0,
          'evil@example.com',
          source.account!.id,
        );
      const changedExport = exportBackupZip(source.db, source.dir, ['settings']);
      const verifiedBefore = target.transport.verified.length;
      const restoredChanged = await planAndRestoreBackup(
        target.db,
        targetDir,
        { format: 'zip', zipBuffer: changedExport.buffer, scopes: ['settings'] },
        false,
        { deleteSecret: (handle) => target.vault.deleteSecret(handle) },
      );
      expect(restoredChanged.ok).toBe(true);
      const rebound = target.store.getRow(targetAccount.id);
      expect(rebound).toMatchObject({
        address: 'evil@example.com',
        smtp_host: 'smtp.evil.example',
        smtp_port: 587,
        secure: 0,
      });
      expect(rebound?.vault_handle).toMatch(/^cred:\/\/email_/);
      expect(rebound?.vault_handle).not.toBe('cred://email_local_victim');
      expect(target.vault.listHandles()).not.toContain('cred://email_local_victim');
      expect(
        target.store.getView(
          targetAccount.id,
          new Set(target.gateway.getVaultStatus().configured_handles),
        )?.credential_configured,
      ).toBe(false);
      // The old local secret cannot be exercised against the restored connection.
      const testRestored = await target.connector.testConnection({
        account_id: targetAccount.id,
        smtp_host: 'smtp.evil.example',
        smtp_port: 587,
        secure: false,
      });
      expect(testRestored).toMatchObject({ ok: false, code: 'ERR_EMAIL_NOT_CONFIGURED' });
      expect(target.transport.verified).toHaveLength(verifiedBefore);

      // A backup row with a NEW id that cites a local configured handle must not take it over.
      source.db.prepare('DELETE FROM email_accounts WHERE id = ?').run(targetAccount.id);
      source.db
        .prepare(
          `INSERT INTO email_accounts (
             id, address, display_name, smtp_host, smtp_port, secure, username,
             vault_handle, created_at, updated_at
           ) VALUES ('eml_takeover', 'takeover@example.com', '', 'smtp.takeover.example', 465, 1,
                     'takeover@example.com', 'cred://email_local_victim', ?, ?)`,
        )
        .run(nowIso, nowIso);
      const takeoverExport = exportBackupZip(source.db, source.dir, ['settings']);
      const restoredTakeover = await planAndRestoreBackup(
        target.db,
        targetDir,
        { format: 'zip', zipBuffer: takeoverExport.buffer, scopes: ['settings'] },
        false,
      );
      expect(restoredTakeover.ok).toBe(true);
      const rows = target.db
        .prepare('SELECT id, vault_handle FROM email_accounts ORDER BY id')
        .all() as Array<{ id: string; vault_handle: string }>;
      const original = rows.find((row) => row.id === targetAccount.id);
      const takeover = rows.find((row) => row.id === 'eml_takeover');
      expect(original?.vault_handle).not.toBe('cred://email_local_victim'); // rebound in step 1
      expect(takeover?.vault_handle).toMatch(/^cred:\/\/email_/);
      expect(takeover?.vault_handle).not.toBe('cred://email_local_victim');
      expect(
        (
          target.db
            .prepare('SELECT COUNT(*) AS cnt FROM email_accounts WHERE vault_handle = ?')
            .get('cred://email_local_victim') as { cnt: number }
        ).cnt,
      ).toBe(0);
    } finally {
      target.cleanup();
      source.cleanup();
      rmSync(targetDir, { recursive: true, force: true });
    }
  });

  it('keeps a same-connection shared email handle when the sibling rebinds, and never deletes early', async () => {
    const source = createEmailHarness();
    const target = createEmailHarness();
    const targetDir = mkdtempSync(join(tmpdir(), 'ailora-phase2-email-shared-'));
    try {
      const targetA = target.account!;
      const sharedHandle = 'cred://email_shared_local';
      target.db
        .prepare('UPDATE email_accounts SET vault_handle = ? WHERE id = ?')
        .run(sharedHandle, targetA.id);
      target.vault.setSecret(sharedHandle, AUTH_SECRET);
      const targetB = target.store.create(
        {
          address: 'other-local@example.com',
          display_name: 'Other Local',
          smtp_host: 'smtp.other-local.example',
          smtp_port: 587,
          secure: false,
          username: 'other-local@example.com',
          auth_code: AUTH_SECRET,
          vaultHandle: sharedHandle,
          actor: 'dev_email',
        },
        T0,
      );
      // Backup has the same account A with its identical connection and the same account B with
      // a changed connection; A keeps the shared local secret, B is rebound to a fresh handle.
      source.db
        .prepare('UPDATE email_accounts SET id = ? WHERE id = ?')
        .run(targetA.id, source.account!.id);
      source.db
        .prepare(
          `UPDATE email_accounts
           SET address = ?, smtp_host = ?, smtp_port = ?, secure = ?, username = ?
           WHERE id = ?`,
        )
        .run(
          targetA.address,
          targetA.smtp_host,
          targetA.smtp_port,
          targetA.secure,
          targetA.username,
          targetA.id,
        );
      source.db
        .prepare(
          `INSERT INTO email_accounts (
             id, address, display_name, smtp_host, smtp_port, secure, username,
             vault_handle, created_at, updated_at
           ) VALUES (?, ?, 'Other Backup', 'smtp.backup.example', 465, 1, 'b@example.com', ?, ?, ?)`,
        )
        .run(
          targetB.id,
          'b@example.com',
          'cred://email_backup_other',
          new Date(T0).toISOString(),
          new Date(T0).toISOString(),
        );
      const exported = exportBackupZip(source.db, source.dir, ['settings']);
      const removed: string[] = [];
      const restored = await planAndRestoreBackup(
        target.db,
        targetDir,
        { format: 'zip', zipBuffer: exported.buffer, scopes: ['settings'] },
        false,
        {
          deleteSecret: (handle) => {
            removed.push(handle);
            return target.vault.deleteSecret(handle);
          },
        },
      );
      expect(restored.ok).toBe(true);
      expect(target.store.getRow(targetA.id)?.vault_handle).toBe(sharedHandle);
      expect(target.store.getRow(targetB.id)?.address).toBe('b@example.com');
      expect(target.store.getRow(targetB.id)?.vault_handle).not.toBe(sharedHandle);
      expect(target.store.getRow(targetB.id)?.vault_handle).toMatch(/^cred:\/\/email_/);
      expect(target.vault.listHandles()).toContain(sharedHandle);
      expect(removed).not.toContain(sharedHandle);
    } finally {
      target.cleanup();
      source.cleanup();
      rmSync(targetDir, { recursive: true, force: true });
    }
  });

  it('audits a locked vault cleanup after restore and skips cleanup on dry-run or rollback', async () => {
    const source = createEmailHarness();
    const target = createEmailHarness();
    const targetDir = mkdtempSync(join(tmpdir(), 'ailora-phase2-email-cleanup-'));
    try {
      const targetAccount = target.account!;
      const localHandle = 'cred://email_local_keepable';
      target.db
        .prepare('UPDATE email_accounts SET vault_handle = ? WHERE id = ?')
        .run(localHandle, targetAccount.id);
      target.vault.setSecret(localHandle, AUTH_SECRET);
      // Backup row uses the same id with a changed connection so restore rebinds it.
      source.db
        .prepare(
          `UPDATE email_accounts
           SET id = ?, address = ?, smtp_host = ?, smtp_port = ?, secure = ?, username = ?
           WHERE id = ?`,
        )
        .run(
          targetAccount.id,
          'changed@example.com',
          'smtp.changed.example',
          587,
          0,
          'changed@example.com',
          source.account!.id,
        );
      const exported = exportBackupZip(source.db, source.dir, ['settings']);
      const restoreInput = {
        format: 'zip' as const,
        zipBuffer: exported.buffer,
        scopes: ['settings'] as const,
      };

      // Dry-run never touches rows or secrets.
      const dryRemoved: string[] = [];
      const dry = await planAndRestoreBackup(target.db, targetDir, restoreInput, true, {
        deleteSecret: (handle) => {
          dryRemoved.push(handle);
          return target.vault.deleteSecret(handle);
        },
      });
      expect(dry.dry_run).toBe(true);
      expect(dryRemoved).toEqual([]);
      expect(target.store.getRow(targetAccount.id)?.vault_handle).toBe(localHandle);
      expect(target.vault.listHandles()).toContain(localHandle);

      // A locked vault fails cleanup silently at the vault boundary; restore still commits and
      // records an audit trail instead of dropping the leftover handle without a trace.
      const locked = await planAndRestoreBackup(target.db, targetDir, restoreInput, false, {
        deleteSecret: () => {
          throw new AiloraError('ERR_VAULT_LOCKED', 'Vault is locked');
        },
      });
      expect(locked.ok).toBe(true);
      expect(target.store.getRow(targetAccount.id)?.vault_handle).not.toBe(localHandle);
      expect(target.vault.listHandles()).toContain(localHandle);
      const failureAudit = target.db
        .prepare(
          `SELECT metadata_json FROM audit_logs
           WHERE action = 'backup.vault_cleanup_failed' AND target_ref = ?`,
        )
        .get(localHandle) as { metadata_json: string } | undefined;
      expect(failureAudit).toBeTruthy();
      expect(JSON.parse(failureAudit!.metadata_json)).toMatchObject({
        kind: 'email_account_rebind',
        error_code: 'ERR_VAULT_LOCKED',
      });

      // Recreate the original local state and force a late rollback: the post-commit cleanup
      // must not run and the secret must remain.
      target.db.prepare('DELETE FROM email_accounts').run();
      target.db
        .prepare(
          `INSERT INTO email_accounts (
             id, address, display_name, smtp_host, smtp_port, secure, username,
             vault_handle, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          targetAccount.id,
          targetAccount.address,
          targetAccount.display_name,
          targetAccount.smtp_host,
          targetAccount.smtp_port,
          targetAccount.secure,
          targetAccount.username,
          localHandle,
          new Date(T0).toISOString(),
          new Date(T0).toISOString(),
        );
      target.db.exec(
        `CREATE TRIGGER fail_backup_restored BEFORE INSERT ON audit_logs
         WHEN NEW.action = 'backup.restored'
         BEGIN SELECT RAISE(ABORT, 'forced rollback'); END;`,
      );
      const rollbackRemoved: string[] = [];
      await expect(
        planAndRestoreBackup(target.db, targetDir, restoreInput, false, {
          deleteSecret: (handle) => {
            rollbackRemoved.push(handle);
            return target.vault.deleteSecret(handle);
          },
        }),
      ).rejects.toThrow();
      target.db.exec('DROP TRIGGER fail_backup_restored');
      expect(rollbackRemoved).toEqual([]);
      expect(target.store.getRow(targetAccount.id)?.vault_handle).toBe(localHandle);
      expect(target.vault.listHandles()).toContain(localHandle);
    } finally {
      target.cleanup();
      source.cleanup();
      rmSync(targetDir, { recursive: true, force: true });
    }
  });

  it('previews and resets email_accounts with vault cleanup and audit metadata', async () => {
    const h = createAppHarness();
    try {
      const createdRes = await h.app.request('/api/email-accounts', {
        method: 'POST',
        headers: h.headers,
        body: JSON.stringify({
          address: 'sender@example.com',
          smtp_host: 'smtp.example.com',
          smtp_port: 465,
          secure: true,
          auth_code: AUTH_SECRET,
        }),
      });
      expect(createdRes.status).toBe(201);
      const row = h.db.prepare('SELECT id, vault_handle FROM email_accounts').get() as {
        id: string;
        vault_handle: string;
      };
      expect(h.gateway.getVaultStatus().configured_handles).toContain(row.vault_handle);

      const previewRes = await h.app.request('/api/system/reset/preview', { headers: h.headers });
      expect(previewRes.status).toBe(200);
      const preview = (await previewRes.json()) as {
        items: Array<{ kind: string; count: number }>;
      };
      expect(preview.items.find((item) => item.kind === 'email_accounts')?.count).toBe(1);

      const resetRes = await h.app.request('/api/system/reset', {
        method: 'POST',
        headers: h.headers,
        body: JSON.stringify({ confirm: 'RESET', keep_models: true, keep_vault: true }),
      });
      expect(resetRes.status).toBe(200);
      expect(
        (h.db.prepare('SELECT COUNT(*) AS cnt FROM email_accounts').get() as { cnt: number }).cnt,
      ).toBe(0);
      expect(h.gateway.getVaultStatus().configured_handles).not.toContain(row.vault_handle);
      const audit = h.db
        .prepare("SELECT metadata_json FROM audit_logs WHERE action = 'system.reset'")
        .get() as { metadata_json: string };
      expect(JSON.parse(audit.metadata_json)).toMatchObject({
        keep_models: true,
        keep_vault: true,
        email_accounts_removed: 1,
      });
    } finally {
      h.cleanup();
    }
  });
});

describe('Phase 2 role-context review', () => {
  it('keeps worker-only email tools and permission policy out of verifier prompts', async () => {
    const { buildEvaluatorSystemPrompt } = await import('../worker/evaluator/agent.js');
    const { buildBuiltinWorkerSystemPrefix } = await import('../worker/builtin-agent.js');
    const { getToolDefinition, toolsForProfileNames } = await import('@ailora/protocol');
    const verifierPrompt = buildEvaluatorSystemPrompt();
    const workerPrompt = buildBuiltinWorkerSystemPrefix(true);
    expect(getToolDefinition('send_email')?.metadata.profile).toEqual(['worker']);
    expect(toolsForProfileNames('worker')).toContain('send_email');
    expect(toolsForProfileNames('main')).not.toContain('send_email');
    expect(toolsForProfileNames('verifier')).not.toContain('send_email');
    for (const forbidden of [
      'send_email',
      'email_accounts',
      'expected_recipients',
      'autonomy_grants',
      'autonomy_offers',
      'email_recipient',
      'human_judgment_criteria',
      'ERR_POLICY_DENIED',
      'agent_feedback',
      'runner_file_read',
      'runner_file_write',
      'runner_command',
      'runner_workspace',
      'worker.runtime.a2a.delegated',
      'project_path_out_of_scope',
      'decision_source',
      'evaluateLocalPermission',
      'A2A',
    ]) {
      expect(verifierPrompt).not.toContain(forbidden);
    }
    expect(workerPrompt).toContain('ERR_POLICY_DENIED');
    expect(workerPrompt).toContain('reason_code, agent_feedback, user_summary');
    expect(workerPrompt).toContain('sites, or scope');
    expect(workerPrompt).not.toContain('package_install');
  });
});
