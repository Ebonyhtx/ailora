import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it, vi } from 'vitest';
import { DecisionPortConfigSchema, type DecisionPortConfig } from '@ailora/protocol';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import {
  AuthAndPairingService,
  MainTurnRouter,
  RealtimeWsHub,
  createInteractionApp,
} from '../interaction/index.js';
import { buildScopedSnapshot, planAndRestoreBackup } from '../interaction/backup.js';
import { ModelGateway, createDecisionPort } from '../llm/index.js';
import { ApprovalGate } from '../approval/index.js';
import { RunStore } from '../orchestrator/index.js';
import {
  AttentionGate,
  IdentityAndMarkdownProjector,
  MemorySteward,
  computeEpisodeHash,
  insertEpisode,
  parseEpisodeSummaryJson,
} from '../steward/index.js';
import { SealedVault } from '../vault/index.js';
import type { DnsLookupFn, TransportFetchFn } from '../vault/index.js';

const NOW = '2026-12-19T10:00:00.000Z';

function validDecisionConfig(overrides: Record<string, unknown> = {}): DecisionPortConfig {
  return DecisionPortConfigSchema.parse({
    mode: 'compatible_http',
    base_url: 'https://decision.example.com/v1/select',
    model: 'dom-mini',
    api_key_ref: 'cred://decision',
    timeout_ms: 2000,
    ...overrides,
  });
}

describe('ADR-0070 thin DecisionPort', () => {
  it('enforces strict protocol config: HTTPS-only, cred:// handle, bounded timeout', () => {
    expect(DecisionPortConfigSchema.parse({ mode: 'off' })).toEqual({
      mode: 'off',
      timeout_ms: 5000,
    });
    expect(DecisionPortConfigSchema.safeParse({ mode: 'compatible_http' }).success).toBe(false);
    expect(
      DecisionPortConfigSchema.safeParse({
        mode: 'compatible_http',
        base_url: 'http://decision.example.com/v1/select',
        model: 'dom-mini',
      }).success,
    ).toBe(false);
    expect(
      DecisionPortConfigSchema.safeParse({
        mode: 'compatible_http',
        base_url: 'https://decision.example.com/v1/select',
      }).success,
    ).toBe(false);
    expect(
      DecisionPortConfigSchema.safeParse({
        mode: 'compatible_http',
        base_url: 'https://decision.example.com/v1/select',
        model: 'dom-mini',
        api_key_ref: 'sk-raw-secret',
      }).success,
    ).toBe(false);
    expect(
      DecisionPortConfigSchema.safeParse({
        mode: 'off',
        timeout_ms: 100,
      }).success,
    ).toBe(false);
    expect(
      DecisionPortConfigSchema.safeParse({
        mode: 'unknown',
      }).success,
    ).toBe(false);
    expect(validDecisionConfig()).toMatchObject({
      mode: 'compatible_http',
      api_key_ref: 'cred://decision',
    });
  });

  it('sends only pruned candidates/task text through SSRF guard, returns validated id, and fails open', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-decision-port-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const vault = new SealedVault(join(dir, 'vault.enc'));
      vault.create('decision-port-master-key-1234');
      vault.setSecret('cred://decision', 'sk-decision-secret-value', { namespace: 'model' });

      expect(createDecisionPort({ db, vault })).toBeNull();

      const calls: Array<{
        readonly url: string;
        readonly init: RequestInit;
        readonly pinnedAddress: string;
      }> = [];
      const dnsLookup: DnsLookupFn = async () => [{ address: '93.184.216.34', family: 4 }];
      const transport: TransportFetchFn = async (target, init) => {
        calls.push({
          url: target.url.toString(),
          init,
          pinnedAddress: target.pinnedAddress,
        });
        return new Response(JSON.stringify({ selected_id: 'cand_b' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      };

      const metaBefore = JSON.stringify(db.prepare('SELECT * FROM system_meta').all());
      const auditBefore = JSON.stringify(db.prepare('SELECT * FROM audit_logs').all());
      const port = createDecisionPort({
        db,
        vault,
        config: validDecisionConfig(),
        transport,
        dnsLookup,
      });
      expect(port).not.toBeNull();
      const input = {
        task_sentence: '把这份晨报整理到收藏还是只留在对话里？',
        candidates: [
          { id: 'cand_a', label: '整理到收藏' },
          { id: 'cand_b', label: '只留在对话里' },
        ],
      };
      const result = await port!.select(input);
      expect(result).toEqual({ selected_id: 'cand_b' });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        url: 'https://decision.example.com/v1/select',
        pinnedAddress: '93.184.216.34',
      });
      const headers = calls[0]?.init.headers as Record<string, string>;
      expect(headers['authorization']).toBe('Bearer sk-decision-secret-value');
      expect(headers['content-type']).toBe('application/json');
      const body = JSON.parse(String(calls[0]?.init.body)) as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(['candidates', 'model', 'task_sentence']);
      expect(body).toEqual({
        model: 'dom-mini',
        task_sentence: input.task_sentence,
        candidates: input.candidates,
      });
      // Request/response bodies are never persisted, audited, or written into meta.
      expect(JSON.stringify(db.prepare('SELECT * FROM system_meta').all())).toBe(metaBefore);
      expect(JSON.stringify(db.prepare('SELECT * FROM audit_logs').all())).toBe(auditBefore);
      const dbDump = JSON.stringify([
        ...db.prepare('SELECT * FROM system_meta').all(),
        ...db.prepare('SELECT * FROM audit_logs').all(),
      ]);
      expect(dbDump).not.toContain(input.task_sentence);
      expect(dbDump).not.toContain('只留在对话里');
      expect(dbDump).not.toContain('sk-decision-secret-value');

      // Unknown candidate id, non-OK status, oversized/invalid responses all fail open.
      const respondWith = async (response: Response): Promise<string | null> => {
        const failPort = createDecisionPort({
          db,
          vault,
          config: validDecisionConfig(),
          transport: async () => response,
          dnsLookup,
        });
        const selected = await failPort!.select(input);
        return selected.selected_id;
      };
      expect(
        await respondWith(new Response(JSON.stringify({ selected_id: 'not_a_candidate' }))),
      ).toBeNull();
      expect(await respondWith(new Response('{}', { status: 500 }))).toBeNull();
      expect(await respondWith(new Response('not-json'))).toBeNull();
      expect(await respondWith(new Response(`{"selected_id":"${'a'.repeat(70_000)}"}`))).toBeNull();
      // A throwing transport never throws out of select().
      const throwingPort = createDecisionPort({
        db,
        vault,
        config: validDecisionConfig(),
        transport: async () => {
          throw new Error('network down');
        },
        dnsLookup,
      });
      expect(await throwingPort!.select(input)).toEqual({ selected_id: null });

      // Missing vault secret fails closed without making any outbound request.
      const missingSecretCalls: string[] = [];
      const missingSecretPort = createDecisionPort({
        db,
        vault,
        config: validDecisionConfig({ api_key_ref: 'cred://missing' }),
        transport: async (target) => {
          missingSecretCalls.push(target.url.toString());
          return new Response('{}');
        },
        dnsLookup,
      });
      expect(await missingSecretPort!.select(input)).toEqual({ selected_id: null });
      expect(missingSecretCalls).toEqual([]);

      // No credential handle also works without Authorization header.
      const noAuthCalls: Array<Record<string, string>> = [];
      const noAuthPort = createDecisionPort({
        db,
        vault,
        config: validDecisionConfig({ api_key_ref: undefined, timeout_ms: 500 }),
        transport: async (_target, init) => {
          noAuthCalls.push(init.headers as Record<string, string>);
          return new Response(JSON.stringify({ selected_id: 'cand_a' }));
        },
        dnsLookup,
      });
      expect(await noAuthPort!.select(input)).toEqual({ selected_id: 'cand_a' });
      expect(noAuthCalls[0]?.['authorization']).toBeUndefined();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('blocks loopback/private/DNS-private endpoints through the shared SSRF guard (production HTTPS-only)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-decision-ssrf-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const vault = new SealedVault(join(dir, 'vault.enc'));
      vault.create('decision-port-master-key-1234');
      const input = {
        task_sentence: 'choose',
        candidates: [{ id: 'a', label: 'A' }],
      };

      // Plain HTTP is rejected by schema before any port can be built.
      expect(
        DecisionPortConfigSchema.safeParse({
          mode: 'compatible_http',
          base_url: 'http://127.0.0.1:8080/select',
          model: 'm',
        }).success,
      ).toBe(false);

      let transportCalls = 0;
      const transport: TransportFetchFn = async () => {
        transportCalls += 1;
        return new Response(JSON.stringify({ selected_id: 'a' }));
      };
      const publicDns: DnsLookupFn = async () => [{ address: '93.184.216.34', family: 4 }];

      const loopback = createDecisionPort({
        db,
        vault,
        config: validDecisionConfig({
          base_url: 'https://127.0.0.1/select',
          api_key_ref: undefined,
        }),
        transport,
        dnsLookup: publicDns,
      });
      expect(await loopback!.select(input)).toEqual({ selected_id: null });

      const localhost = createDecisionPort({
        db,
        vault,
        config: validDecisionConfig({
          base_url: 'https://localhost/select',
          api_key_ref: undefined,
        }),
        transport,
        dnsLookup: publicDns,
      });
      expect(await localhost!.select(input)).toEqual({ selected_id: null });

      const privateDns = createDecisionPort({
        db,
        vault,
        config: validDecisionConfig({
          base_url: 'https://internal.example.com/select',
          api_key_ref: undefined,
        }),
        transport,
        dnsLookup: async () => [{ address: '10.0.0.8', family: 4 }],
      });
      expect(await privateDns!.select(input)).toEqual({ selected_id: null });

      const metadata = createDecisionPort({
        db,
        vault,
        config: validDecisionConfig({
          base_url: 'https://metadata.example.com/select',
          api_key_ref: undefined,
        }),
        transport,
        dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }],
      });
      expect(await metadata!.select(input)).toEqual({ selected_id: null });
      expect(transportCalls).toBe(0);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never follows redirects (HTTPS downgrade/cross-origin secret replay blocked)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-decision-redirect-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const vault = new SealedVault(join(dir, 'vault.enc'));
      vault.create('decision-port-master-key-1234');
      vault.setSecret('cred://decision', 'sk-redirect-secret-value', { namespace: 'model' });
      const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
      let redirectBodyCancelled = 0;
      const transport: TransportFetchFn = async (target, init) => {
        calls.push({ url: target.url.toString(), init });
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([1]));
            },
            cancel() {
              redirectBodyCancelled += 1;
            },
          }),
          {
            status: 302,
            headers: { location: 'http://evil.example.com/steal' },
          },
        );
      };
      const port = createDecisionPort({
        db,
        vault,
        config: validDecisionConfig(),
        transport,
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      });
      expect(
        await port!.select({
          task_sentence: 'redirect leak check',
          candidates: [{ id: 'cand_a', label: 'A' }],
        }),
      ).toEqual({ selected_id: null });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe('https://decision.example.com/v1/select');
      const headers = calls[0]?.init.headers as Record<string, string>;
      expect(headers['authorization']).toBe('Bearer sk-redirect-secret-value');
      expect(redirectBodyCancelled).toBeGreaterThanOrEqual(1);

      // Cross-origin HTTPS redirect is also rejected before a second request is made.
      const crossOriginCalls: string[] = [];
      const crossOriginPort = createDecisionPort({
        db,
        vault,
        config: validDecisionConfig(),
        transport: async (target) => {
          crossOriginCalls.push(target.url.toString());
          return new Response(null, {
            status: 307,
            headers: { location: 'https://attacker.example.org/capture' },
          });
        },
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      });
      expect(
        await crossOriginPort!.select({
          task_sentence: 'cross origin redirect',
          candidates: [{ id: 'cand_a', label: 'A' }],
        }),
      ).toEqual({ selected_id: null });
      expect(crossOriginCalls).toEqual(['https://decision.example.com/v1/select']);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('bounds DNS validation with the configured timeout and fails open', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-decision-dns-timeout-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const vault = new SealedVault(join(dir, 'vault.enc'));
      vault.create('decision-port-master-key-1234');
      let transportCalls = 0;
      const port = createDecisionPort({
        db,
        vault,
        config: validDecisionConfig({ timeout_ms: 500 }),
        dnsLookup: () => new Promise<never>(() => undefined),
        transport: async () => {
          transportCalls += 1;
          return new Response('{"selected_id":"cand_a"}');
        },
      });
      const startedAt = Date.now();
      expect(
        await port!.select({
          task_sentence: 'dns timeout check',
          candidates: [{ id: 'cand_a', label: 'A' }],
        }),
      ).toEqual({ selected_id: null });
      expect(Date.now() - startedAt).toBeLessThan(2_000);
      expect(transportCalls).toBe(0);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('caps response bodies at 64 KiB incrementally and cancels oversized streams early', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-decision-stream-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const vault = new SealedVault(join(dir, 'vault.enc'));
      vault.create('decision-port-master-key-1234');
      const input = {
        task_sentence: 'stream cap',
        candidates: [{ id: 'cand_a', label: 'A' }],
      };
      // No Content-Length: stream 70 KiB in chunks; reader must cancel once the cap is crossed.
      const encoder = new TextEncoder();
      const payload = encoder.encode(`{"selected_id":"${'a'.repeat(70_000)}"}`);
      let chunksPulled = 0;
      const streamedResponse = new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            chunksPulled += 1;
            const offset = (chunksPulled - 1) * 20_000;
            if (offset < payload.byteLength) {
              controller.enqueue(payload.slice(offset, offset + 20_000));
            } else {
              controller.close();
            }
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
      const streamedPort = createDecisionPort({
        db,
        vault,
        config: validDecisionConfig({ api_key_ref: undefined }),
        transport: async () => streamedResponse,
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      });
      expect(await streamedPort!.select(input)).toEqual({ selected_id: null });
      // Four 20 KB chunks exceed 64 KiB; the reader cancels and never drains the rest of the
      // 70 KB payload (an unbounded response.text() would have pulled/cloned all of it).
      expect(chunksPulled).toBeLessThanOrEqual(6);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(chunksPulled).toBeLessThanOrEqual(6);

      // Declared Content-Length above the cap is rejected without reading any body chunk.
      let declaredPulls = 0;
      const declaredResponse = new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            declaredPulls += 1;
            controller.enqueue(new Uint8Array(10));
          },
        }),
        { status: 200, headers: { 'content-length': '70000' } },
      );
      const declaredPort = createDecisionPort({
        db,
        vault,
        config: validDecisionConfig({ api_key_ref: undefined }),
        transport: async () => declaredResponse,
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      });
      expect(await declaredPort!.select(input)).toEqual({ selected_id: null });
      await new Promise((resolve) => setTimeout(resolve, 10));
      // At most the stream's initial prefetch; the body is cancelled without draining.
      expect(declaredPulls).toBeLessThanOrEqual(1);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function createAppHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-phase1-routes-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const vault = new SealedVault(join(dir, 'vault.enc'));
  vault.create('phase1-routes-master-key-1234');
  vault.setSecret('cred://decision', 'sk-routes-secret', { namespace: 'model' });
  let streamCalls = 0;
  const gateway = new ModelGateway({
    db,
    vault,
    catalog: {
      balanced: [
        {
          provider: 'openai',
          modelId: 'phase1-mock',
          credentialHandle: 'cred://decision',
          inputCostPer1M: 0.5,
          outputCostPer1M: 1,
        },
      ],
      fast_cheap: [
        {
          provider: 'openai',
          modelId: 'phase1-mock-mini',
          credentialHandle: 'cred://decision',
          inputCostPer1M: 0.1,
          outputCostPer1M: 0.2,
        },
      ],
    },
    resolveLanguageModel: () =>
      new MockLanguageModelV4({
        doGenerate: async () => ({
          content: [{ type: 'text', text: '好的。' }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 4, text: 4, reasoning: 0 },
          },
          warnings: [],
        }),
        doStream: async () => {
          streamCalls += 1;
          throw new Error('unused');
        },
      }),
  });
  const auth = new AuthAndPairingService(db);
  const creds = auth.issueDeviceCredentials({ name: 'Phase 1 Desk', platform: 'web' });
  const wsHub = new RealtimeWsHub(db);
  const runStore = new RunStore(db);
  const steward = new MemorySteward(db, gateway);
  const projector = new IdentityAndMarkdownProjector(db, steward);
  const router = new MainTurnRouter(db, runStore, steward, gateway, wsHub, undefined, {
    dataDir: dir,
    projector,
  });
  const { app } = createInteractionApp({
    db,
    auth,
    wsHub,
    router,
    runStore,
    approvalGate: new ApprovalGate(db),
    steward,
    projector,
    attentionGate: new AttentionGate(db, { dataDir: dir }),
    gateway,
    dataDir: dir,
  });
  return {
    dir,
    db,
    app,
    router,
    gateway,
    wsHub,
    streamCalls: () => streamCalls,
    headers: {
      authorization: `Bearer ${creds.deviceToken}`,
      'content-type': 'application/json',
    },
    cleanup() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('ADR-0070 route wiring: decision port, context-status, reset', () => {
  it('persists single decision-port setting with safe audit metadata and validation errors', async () => {
    const ctx = createAppHarness();
    try {
      const initial = await ctx.app.request('/api/settings/decision-port', {
        headers: ctx.headers,
      });
      expect(initial.status).toBe(200);
      expect(await initial.json()).toEqual({
        config: { mode: 'off', timeout_ms: 5000 },
        vault_unlocked: true,
      });

      const saved = await ctx.app.request('/api/settings/decision-port', {
        method: 'PUT',
        headers: ctx.headers,
        body: JSON.stringify({
          mode: 'compatible_http',
          base_url: 'https://decision.example.com/v1/select',
          model: 'dom-mini',
          api_key_ref: 'cred://decision',
          timeout_ms: 4000,
        }),
      });
      expect(saved.status).toBe(200);
      const savedJson = (await saved.json()) as {
        config: DecisionPortConfig;
        vault_unlocked: boolean;
      };
      expect(savedJson.config).toEqual({
        mode: 'compatible_http',
        base_url: 'https://decision.example.com/v1/select',
        model: 'dom-mini',
        api_key_ref: 'cred://decision',
        timeout_ms: 4000,
      });
      const metaRow = ctx.db
        .prepare("SELECT value FROM system_meta WHERE key = 'decision_port_v1'")
        .get() as { value: string };
      expect(JSON.parse(metaRow.value)).toMatchObject({
        mode: 'compatible_http',
        api_key_ref: 'cred://decision',
      });
      const audit = ctx.db
        .prepare(
          "SELECT metadata_json FROM audit_logs WHERE action = 'settings.decision_port.updated'",
        )
        .get() as { metadata_json: string };
      expect(JSON.parse(audit.metadata_json)).toEqual({
        mode: 'compatible_http',
        has_api_key_ref: true,
        timeout_ms: 4000,
      });
      expect(JSON.stringify(ctx.db.prepare('SELECT * FROM audit_logs').all())).not.toContain(
        'sk-routes-secret',
      );

      const readBack = await ctx.app.request('/api/settings/decision-port', {
        headers: ctx.headers,
      });
      expect(((await readBack.json()) as { config: DecisionPortConfig }).config).toEqual(
        savedJson.config,
      );

      const invalidHttp = await ctx.app.request('/api/settings/decision-port', {
        method: 'PUT',
        headers: ctx.headers,
        body: JSON.stringify({
          mode: 'compatible_http',
          base_url: 'http://decision.example.com/select',
          model: 'dom-mini',
        }),
      });
      expect(invalidHttp.status).toBe(400);
      const invalidRef = await ctx.app.request('/api/settings/decision-port', {
        method: 'PUT',
        headers: ctx.headers,
        body: JSON.stringify({
          mode: 'compatible_http',
          base_url: 'https://decision.example.com/select',
          model: 'dom-mini',
          api_key_ref: 'plain-secret',
        }),
      });
      expect(invalidRef.status).toBe(400);

      // Turning it off stores the single switch off again.
      const off = await ctx.app.request('/api/settings/decision-port', {
        method: 'PUT',
        headers: ctx.headers,
        body: JSON.stringify({ mode: 'off', timeout_ms: 5000 }),
      });
      expect(off.status).toBe(200);
      expect(((await off.json()) as { config: DecisionPortConfig }).config.mode).toBe('off');
    } finally {
      ctx.cleanup();
    }
  });

  it('exposes read-only thread context-status and clears 0037 tables on Day-0 reset', async () => {
    const ctx = createAppHarness();
    try {
      withImmediateTx(ctx.db, () => {
        ctx.db
          .prepare(
            `INSERT INTO threads (id, kind, title, created_at, updated_at)
             VALUES ('thr_status', 'branch', '上下文状态', ?, ?)`,
          )
          .run(NOW, NOW);
        ctx.db
          .prepare(
            `INSERT INTO messages (id, thread_id, role, content_json, created_at)
             VALUES ('m_status_1', 'thr_status', 'user', '{"text":"第一句"}', ?)`,
          )
          .run(NOW);
        ctx.db
          .prepare(
            `INSERT INTO claims (
               id, topic, tier, text, salience, sensitivity, source_message_id, source_quote,
               source_uri, supersedes_claim_id, version, status, valid_at, invalid_at,
               last_accessed_at, created_at, updated_at
             ) VALUES ('clm_status', 'fact', 'core', '贴着的偏好', 0.9, 'normal', NULL, '原话',
                       NULL, NULL, 1, 'active', ?, NULL, ?, ?, ?)`,
          )
          .run('2026-01-01T00:00:00.000Z', NOW, NOW, NOW);
        ctx.db
          .prepare(
            `INSERT INTO thread_pinned_facts (thread_id, entity_kind, entity_id, created_at)
             VALUES ('thr_status', 'claim', 'clm_status', ?)`,
          )
          .run(NOW);
      });
      insertEpisode(ctx.db, {
        id: 'eps_status_1',
        thread_id: 'thr_status',
        seq: 0,
        from_message_id: 'm_status_1',
        to_message_id: 'm_status_1',
        from_rowid: 1,
        to_rowid: 1,
        summary_md: '## 约束\n- 保留原样',
        summary_json: JSON.stringify({
          schema_version: 1,
          structured: true,
          sections: {
            constraints: '- 保留原样',
            decisions: '',
            facts: '',
            timeline: '- 10:00 第一句',
          },
          coverage: {
            from_message_id: 'm_status_1',
            to_message_id: 'm_status_1',
            from_rowid: 1,
            to_rowid: 1,
            from_created_at: NOW,
            to_created_at: NOW,
          },
        }),
        entities_json: JSON.stringify({ schema_version: 1, status: 'verified', entities: [] }),
        source: 'model',
        created_at: NOW,
      });

      ctx.db
        .prepare(
          `INSERT INTO messages (id, thread_id, role, content_json, created_at)
           VALUES ('m_status_2', 'thr_status', 'user', '{"text":"整理后的新一句"}', ?)`,
        )
        .run('2026-12-19T10:01:00.000Z');
      const statusRes = await ctx.app.request('/api/threads/thr_status/context-status', {
        headers: ctx.headers,
      });
      expect(statusRes.status).toBe(200);
      const status = (await statusRes.json()) as {
        thread_id: string;
        episode_count: number;
        pinned_count: number;
        level: string;
        last_compacted_at: string | null;
        latest_episode: { id: string; seq: number; source: string; summary_preview: string };
        recent_episodes: Array<{ id: string; seq: number; summary_md: string }>;
        budget: {
          contextWindowTokens: number;
          level: string;
          frozenPrefixTokens: number;
          directContractTokens: number;
          toolSchemaTokens: number;
          pinnedFactTokens: number;
          episodeTokens: number;
          historyMessageTokens: number;
        };
      };
      expect(status).toMatchObject({
        thread_id: 'thr_status',
        episode_count: 1,
        pinned_count: 1,
        last_compacted_at: NOW,
        latest_episode: {
          id: 'eps_status_1',
          seq: 0,
          source: 'model',
          summary_preview: '## 约束 - 保留原样',
        },
      });
      expect(status.recent_episodes).toHaveLength(1);
      expect(status.budget.contextWindowTokens).toBeGreaterThanOrEqual(8_192);
      expect(status.budget.frozenPrefixTokens).toBeGreaterThan(0);
      expect(status.budget.directContractTokens).toBe(0);
      expect(status.budget.toolSchemaTokens).toBeGreaterThan(0);
      expect(status.budget.pinnedFactTokens).toBeGreaterThan(0);
      expect(status.budget.episodeTokens).toBeGreaterThan(0);
      expect(status.budget.historyMessageTokens).toBeGreaterThan(0);

      const missing = await ctx.app.request('/api/threads/thr_missing/context-status', {
        headers: ctx.headers,
      });
      expect(missing.status).toBe(404);

      // Seed decision-port setting too, then verify Day-0 reset clears 0037 tables and setting.
      await ctx.app.request('/api/settings/decision-port', {
        method: 'PUT',
        headers: ctx.headers,
        body: JSON.stringify({
          mode: 'compatible_http',
          base_url: 'https://decision.example.com/v1/select',
          model: 'dom-mini',
          timeout_ms: 3000,
        }),
      });
      const reset = await ctx.app.request('/api/system/reset', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({ confirm: 'RESET', keep_models: true, keep_vault: true }),
      });
      expect(reset.status).toBe(200);
      expect(ctx.db.prepare('SELECT COUNT(*) AS cnt FROM thread_episodes').get()).toEqual({
        cnt: 0,
      });
      expect(ctx.db.prepare('SELECT COUNT(*) AS cnt FROM thread_pinned_facts').get()).toEqual({
        cnt: 0,
      });
      expect(ctx.db.prepare('SELECT id FROM threads ORDER BY id').all()).toEqual([
        { id: 'thread_main' },
      ]);
      const decisionMeta = ctx.db
        .prepare("SELECT value FROM system_meta WHERE key = 'decision_port_v1'")
        .get() as { value?: string } | undefined;
      expect(decisionMeta).toBeUndefined();
    } finally {
      ctx.cleanup();
    }
  });

  it('fails closed with turn_error without streamText or an assistant bubble when the hard limit remains exceeded', async () => {
    const ctx = createAppHarness();
    try {
      // Immutable persona (SOUL.md is not capped like MEMORY.md) alone exceeds the 90%
      // hard limit even at the 128k default window and cannot be reduced by compacting history.
      const hugeSoul = '长期人格记录。'.repeat(20_000);
      ctx.db
        .prepare(
          `INSERT INTO identity_docs (doc_key, content_md, sha256, version, last_edited_by, updated_at)
           VALUES ('SOUL.md', ?, 'huge-soul-hash', 1, 'steward', ?)
           ON CONFLICT(doc_key) DO UPDATE SET content_md = excluded.content_md, updated_at = excluded.updated_at`,
        )
        .run(hugeSoul, NOW);
      const streamSpy = vi.spyOn(ctx.gateway, 'streamText');
      const broadcastSpy = vi.spyOn(ctx.wsHub, 'broadcastFrame');
      const outcome = await ctx.router.handleUserTurn({
        threadId: 'thread_main',
        text: '你好',
      });
      expect(outcome.kind).toBe('turn_error');
      expect(outcome.error).toEqual({ code: 'model_context_overflow', retryable: false });
      expect(outcome.replyMessage).toBeUndefined();
      expect(streamSpy).not.toHaveBeenCalled();
      expect(ctx.streamCalls()).toBe(0);
      expect(
        broadcastSpy.mock.calls.some(
          ([frame]) => (frame as { kind?: unknown } | undefined)?.kind === 'chat.error',
        ),
      ).toBe(true);
      expect(
        ctx.db.prepare("SELECT COUNT(*) AS cnt FROM messages WHERE role = 'ailora'").get(),
      ).toEqual({ cnt: 0 });
      expect(
        ctx.db.prepare("SELECT COUNT(*) AS cnt FROM messages WHERE role = 'user'").get(),
      ).toEqual({ cnt: 1 });
      const active = ctx.db
        .prepare('SELECT status, error_code FROM active_streams ORDER BY rowid DESC LIMIT 1')
        .get() as { status: string; error_code: string | null };
      expect(active).toMatchObject({ status: 'failed', error_code: 'ERR_LLM_INVALID' });
    } finally {
      ctx.cleanup();
    }
  });
});

describe('ADR-0070 backup restore compatibility with immutable episodes', () => {
  function seedSource() {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    withImmediateTx(db, () => {
      db.prepare(
        `INSERT INTO threads (id, kind, title, created_at, updated_at)
         VALUES ('thr_bak', 'branch', '备份线程', ?, ?)`,
      ).run(NOW, NOW);
      db.prepare(
        `INSERT INTO messages (id, thread_id, role, content_json, created_at)
         VALUES ('msg_bak_1', 'thr_bak', 'user', '{"text":"备份消息一"}', ?),
                ('msg_bak_2', 'thr_bak', 'ailora', '{"text":"备份消息二"}', ?)`,
      ).run(NOW, NOW);
    });
    const episode = insertEpisode(db, {
      id: 'eps_bak_1',
      thread_id: 'thr_bak',
      seq: 0,
      from_message_id: 'msg_bak_1',
      to_message_id: 'msg_bak_2',
      from_rowid: 1,
      to_rowid: 2,
      summary_md: '## 约束\n- 备份摘要保留',
      summary_json: JSON.stringify({
        schema_version: 1,
        structured: true,
        sections: {
          constraints: '- 备份摘要保留',
          decisions: '',
          facts: '',
          timeline: '- 10:00 消息',
        },
        coverage: {
          from_message_id: 'msg_bak_1',
          to_message_id: 'msg_bak_2',
          from_rowid: 1,
          to_rowid: 2,
          from_created_at: NOW,
          to_created_at: NOW,
        },
      }),
      entities_json: JSON.stringify({ schema_version: 1, status: 'verified', entities: [] }),
      source: 'model',
      created_at: NOW,
    });
    db.prepare(
      `INSERT INTO thread_pinned_facts (thread_id, entity_kind, entity_id, created_at)
       VALUES ('thr_bak', 'claim', 'clm_bak', ?), ('thr_bak', 'routine', 'rtn_bak', ?)`,
    ).run(NOW, NOW);
    const snapshot = buildScopedSnapshot(db, ['conversations', 'memories']);
    const conv = snapshot.conversations!;
    const mem = snapshot.memories!;
    return {
      db,
      episode,
      data: {
        threads: conv.threads,
        messages: conv.messages,
        thread_summaries: conv.thread_summaries,
        thread_episodes: conv.thread_episodes,
        thread_pinned_facts: conv.thread_pinned_facts,
        goals: mem.goals,
        claims: mem.claims,
        identity_docs: mem.identity_docs,
      } as Record<string, unknown>,
    };
  }

  it('merges episodes/pinned facts with INSERT OR IGNORE (no forbidden direct delete) and validates hashes', async () => {
    const source = seedSource();
    const dir = mkdtempSync(join(tmpdir(), 'ailora-restore-phase1-'));
    const target = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(target);
      const first = await planAndRestoreBackup(
        target,
        dir,
        { format: 'legacy_json', data: source.data },
        false,
      );
      expect(first.counts).toMatchObject({
        threads: expect.any(Number),
        thread_episodes: 1,
        thread_pinned_facts: 2,
      });
      const restored = target
        .prepare("SELECT * FROM thread_episodes WHERE id = 'eps_bak_1'")
        .get() as Record<string, unknown>;
      expect(restored['episode_hash']).toBe(source.episode.episode_hash);
      expect(parseEpisodeSummaryJson(String(restored['summary_json']))?.structured).toBe(true);
      expect(
        target
          .prepare("SELECT COUNT(*) AS cnt FROM thread_pinned_facts WHERE thread_id = 'thr_bak'")
          .get(),
      ).toEqual({ cnt: 2 });

      // Repeated merge restore must not fail on immutable triggers or duplicate rows.
      const second = await planAndRestoreBackup(
        target,
        dir,
        { format: 'legacy_json', data: source.data },
        false,
      );
      expect(second.ok).toBe(true);
      expect(target.prepare('SELECT COUNT(*) AS cnt FROM thread_episodes').get()).toEqual({
        cnt: 1,
      });
      expect(target.prepare('SELECT COUNT(*) AS cnt FROM thread_pinned_facts').get()).toEqual({
        cnt: 2,
      });
      expect(target.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

      // Tampered immutable hash is rejected and never silently rewritten.
      const badDir = mkdtempSync(join(tmpdir(), 'ailora-restore-bad-'));
      const badTarget = openAiloraDatabase({ dbPath: ':memory:' });
      try {
        runMigrations(badTarget);
        const tampered = {
          ...source.data,
          thread_episodes: [
            {
              ...(source.data['thread_episodes'] as Array<Record<string, unknown>>)[0],
              summary_md: '篡改后的摘要',
            },
          ],
        };
        await expect(
          planAndRestoreBackup(badTarget, badDir, { format: 'legacy_json', data: tampered }, false),
        ).rejects.toThrow(/immutable hash verification/i);
        expect(badTarget.prepare('SELECT COUNT(*) AS cnt FROM thread_episodes').get()).toEqual({
          cnt: 0,
        });
      } finally {
        badTarget.close();
        rmSync(badDir, { recursive: true, force: true });
      }
    } finally {
      source.db.close();
      target.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('converts legacy summary-only backups into seq=0 legacy_import episodes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-restore-legacy-'));
    const target = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(target);
      const data: Record<string, unknown> = {
        threads: [
          {
            id: 'thr_old',
            kind: 'branch',
            title: '旧备份',
            pinned: 0,
            created_at: NOW,
            updated_at: NOW,
          },
        ],
        messages: [
          {
            id: 'msg_old_1',
            thread_id: 'thr_old',
            role: 'user',
            content_json: '{"text":"旧消息"}',
            created_at: NOW,
          },
        ],
        thread_summaries: [
          {
            id: 'sum_old_1',
            thread_id: 'thr_old',
            up_to_message_id: 'msg_old_1',
            summary_md: '旧版摘要正文',
            token_count: 5,
            created_at: '2026-12-19T10:05:00.000Z',
          },
        ],
        thread_pinned_facts: [
          { thread_id: 'thr_old', entity_kind: 'bogus', entity_id: 'x', created_at: NOW },
          { thread_id: 'thr_old', entity_kind: 'claim', entity_id: 'clm_old', created_at: NOW },
        ],
      };
      const result = await planAndRestoreBackup(
        target,
        dir,
        { format: 'legacy_json', data },
        false,
      );
      expect(result.ok).toBe(true);
      const rows = target
        .prepare("SELECT * FROM thread_episodes WHERE thread_id = 'thr_old'")
        .all() as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      expect(row).toMatchObject({
        id: 'eps_legacy_sum_old_1',
        seq: 0,
        from_message_id: null,
        to_message_id: 'msg_old_1',
        to_rowid: 1,
        summary_md: '旧版摘要正文',
        source: 'legacy_import',
      });
      expect(row['episode_hash']).toBe(
        computeEpisodeHash({
          id: String(row['id']),
          thread_id: String(row['thread_id']),
          seq: Number(row['seq']),
          from_message_id: null,
          to_message_id: String(row['to_message_id']),
          from_rowid: null,
          to_rowid: Number(row['to_rowid']),
          summary_md: String(row['summary_md']),
          summary_json: String(row['summary_json']),
          entities_json: String(row['entities_json']),
          source: 'legacy_import',
          created_at: String(row['created_at']),
        }),
      );
      expect(parseEpisodeSummaryJson(String(row['summary_json']))).toMatchObject({
        structured: false,
        legacy_summary_id: 'sum_old_1',
        coverage: { to_rowid: 1, to_created_at: NOW },
      });
      expect(
        target
          .prepare(
            "SELECT entity_kind, entity_id FROM thread_pinned_facts WHERE thread_id = 'thr_old'",
          )
          .all(),
      ).toEqual([{ entity_kind: 'claim', entity_id: 'clm_old' }]);
    } finally {
      target.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
