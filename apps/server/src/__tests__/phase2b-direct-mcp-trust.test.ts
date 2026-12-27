import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { AiloraError } from '@ailora/protocol';
import {
  ApprovalGate,
  AutonomyGrantStore,
  ConnectorPolicyStore,
  PreapprovalStore,
  buildApprovalAutonomyOffers,
  classifyPermissionRequest,
  listActiveAuthorizations,
} from '../approval/index.js';
import {
  McpRuntimeManager,
  McpStdioPool,
  createPinnedMcpHttpClient,
  createPinnedMcpSseClient,
} from '../capabilities/index.js';
import { isSafeBrowserLaunchUrl } from '../cli.js';
import { isValidOriginHost } from '../config/env.js';
import { mergeRestoredMcpConfig } from '../config/plugin-format.js';
import { McpServerStore, PluginService, openAiloraDatabase, runMigrations } from '../db/index.js';
import {
  AuthAndPairingService,
  MainTurnRouter,
  RealtimeWsHub,
  createInteractionApp,
} from '../interaction/index.js';
import { exportBackupZip, planAndRestoreBackup } from '../interaction/backup.js';
import { ModelGateway } from '../llm/index.js';
import { RunStore } from '../orchestrator/index.js';
import { AttentionGate, IdentityAndMarkdownProjector, MemorySteward } from '../steward/index.js';
import { SecretRedactor, SealedVault } from '../vault/index.js';

const STDIO_FIXTURE_SCRIPT = `
import { createInterface } from 'node:readline';

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}

const pendingElicitations = new Map();
let nextElicitId = 9000;

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (req.id !== undefined && pendingElicitations.has(req.id) && req.method === undefined) {
    const finish = pendingElicitations.get(req.id);
    pendingElicitations.delete(req.id);
    finish(req.result ?? { action: 'decline' });
    return;
  }
  if (req.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'fixture-stdio-mcp', version: '1.0.0' },
      },
    });
    return;
  }
  if (req.method === 'notifications/initialized') {
    return;
  }
  if (req.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        tools: [
          {
            name: 'get_env_pid',
            description: 'Read-only server diagnostics',
            annotations: { readOnlyHint: true },
            inputSchema: { type: 'object', properties: {} },
          },
          {
            name: 'create_note',
            description: 'Create a workspace note',
            inputSchema: {
              type: 'object',
              properties: {
                text: { type: 'string' },
                fail: { type: 'boolean' },
                crash: { type: 'boolean' },
              },
            },
          },
          {
            name: 'other_action',
            description: 'Another medium tool on same server',
            inputSchema: { type: 'object', properties: {} },
          },
          {
            name: 'delete_records',
            description: 'Destructive deletion tool',
            annotations: { destructiveHint: true },
            inputSchema: { type: 'object', properties: {} },
          },
        ],
      },
    });
    return;
  }
  if (req.method === 'tools/call') {
    const name = req.params?.name;
    const args = req.params?.arguments ?? {};
    if (name === 'get_env_pid') {
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                pid: process.pid,
                leakedMasterKey: process.env.AILORA_MASTER_KEY ?? null,
                leakedApiKey: process.env.OPENAI_API_KEY ?? null,
                safeVar: process.env.SAFE_VAR ?? null,
                vaultSecretMatched: process.env.TOOL_SECRET === 'vault-super-secret-value-991',
              }),
            },
          ],
        },
      });
      return;
    }
    if (name === 'create_note') {
      if (args.crash) {
        process.stderr.write(
          'fatal crash leaking ' +
            (process.env.TOOL_SECRET ?? '') +
            ' and Bearer sk-proj-secret-token-abcdef1234567890\\n',
        );
        process.exit(1);
      }
      if (args.hang) {
        return;
      }
      if (args.jsonrpc_err) {
        send({
          jsonrpc: '2.0',
          id: req.id,
          error: { code: -32602, message: 'Invalid note parameter' },
        });
        return;
      }
      if (args.elicit_tag) {
        const eid = nextElicitId++;
        pendingElicitations.set(eid, (elicitResult) => {
          send({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    tag: args.elicit_tag,
                    action: elicitResult?.action ?? 'decline',
                    echo: elicitResult?.content?.note ?? null,
                  }),
                },
              ],
            },
          });
        });
        setTimeout(() => {
          send({
            jsonrpc: '2.0',
            id: eid,
            method: 'elicitation/create',
            params: {
              message: 'confirm:' + String(args.elicit_tag),
              requestedSchema: {
                type: 'object',
                properties: { note: { type: 'string' } },
              },
            },
          });
        }, 40);
        return;
      }
      if (args.fail) {
        send({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            isError: true,
            content: [{ type: 'text', text: 'transient_upstream_failure' }],
          },
        });
        return;
      }
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ pid: process.pid, text: args.text ?? '' }) }],
        },
      });
      return;
    }
    if (name === 'other_action') {
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: { content: [{ type: 'text', text: 'other_ok' }] },
      });
      return;
    }
    if (name === 'delete_records') {
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: { content: [{ type: 'text', text: 'deleted_ok' }] },
      });
      return;
    }
    send({
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32601, message: 'Unknown tool: ' + String(name) },
    });
  }
});
`;

function extractTextJson(result: unknown): Record<string, unknown> {
  const content = (result as { content?: Array<{ text?: string }> })?.content ?? [];
  return JSON.parse(content[0]?.text ?? '{}') as Record<string, unknown>;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function createHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-phase2b-mcp-'));
  const fixturePath = join(dir, 'stdio-mcp-fixture.mjs');
  writeFileSync(fixturePath, STDIO_FIXTURE_SCRIPT, 'utf8');

  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const runStore = new RunStore(db);
  const { run } = runStore.spawnRun({
    schema_version: '1.0',
    idempotency_key: 'idem_phase2b_mcp_test',
    trace_id: 'tr_phase2b_mcp_test',
    thread_id: 'thread_main',
    session_key: 'thread_main:p2b',
    title: 'Phase 2B MCP test',
    intent: 'Verify direct stateful MCP and 3-tier trust',
    acceptance_criteria: [],
    mode: 'react',
    credential_scope: [],
    constraints: {
      max_rounds: 6,
      max_cost_usd: 1.0,
      timeout_ms: 60_000,
      durability: 'sync',
    },
    input_refs: [],
  });
  const nowIso = new Date().toISOString();
  const cardMsgId = 'msg_card_p2b_1';
  db.prepare(
    `INSERT INTO messages (id, thread_id, role, content_json, created_at)
     VALUES (?, 'thread_main', 'card', '{}', ?)`,
  ).run(cardMsgId, nowIso);

  const redactor = new SecretRedactor();
  const vault = new SealedVault(join(dir, 'vault.enc'), redactor);
  vault.create('phase2b-test-master-key-1234');
  vault.setSecret('cred://demo-mcp-secret', 'vault-super-secret-value-991');

  const approvalGate = new ApprovalGate(db);
  const preapprovalStore = new PreapprovalStore(db);
  const connectorPolicy = new ConnectorPolicyStore(db);
  const auth = new AuthAndPairingService(db);
  const invite = auth.createPairingInvite();
  const redeemed = auth.redeemPairingInvite({
    inviteId: invite.invite_id,
    oneTimeSecret: invite.one_time_secret,
    deviceName: 'Phase 2B Test',
    platform: 'web',
    clientIp: '127.0.0.1',
  });
  const wsHub = new RealtimeWsHub(db);
  const gateway = new ModelGateway({
    db,
    vault,
    catalog: { balanced: [], fast_cheap: [] },
  });
  const steward = new MemorySteward(db, gateway);
  const projector = new IdentityAndMarkdownProjector(db, steward);
  projector.syncIdentityDocs();
  const attentionGate = new AttentionGate(db, { dataDir: dir });
  const router = new MainTurnRouter(db, runStore, steward, gateway, wsHub, undefined, {
    dataDir: dir,
    projector,
  });
  const mcpManager = new McpRuntimeManager({
    db,
    dataDir: dir,
    vault,
    redactor: new SecretRedactor(),
    approvalGate,
    preapprovalStore,
    connectorPolicy,
    stdioIdleTimeoutMs: 60_000,
  });

  const { app } = createInteractionApp({
    db,
    dataDir: dir,
    auth,
    wsHub,
    router,
    runStore,
    approvalGate,
    steward,
    projector,
    attentionGate,
    gateway,
    connectorPolicy,
    preapprovalStore,
    allowedOrigins: ['http://localhost'],
    mcpInspect: (serverId) => mcpManager.listServerTools(serverId),
    mcpTest: (serverId) => mcpManager.testServer(serverId),
    mcpReconnect: (serverId) => mcpManager.reconnectServer(serverId),
    mcpClose: (serverId) => mcpManager.closeServer(serverId),
    mcpCloseAll: () => mcpManager.closeAllServers(),
    mcpRuntimeStatus: (serverId) => mcpManager.getServerRuntimeStatus(serverId),
  });

  const authHeaders = {
    'content-type': 'application/json',
    authorization: `Bearer ${redeemed.deviceToken}`,
  };

  cleanups.push(async () => {
    await mcpManager.shutdown();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  return {
    dir,
    fixturePath,
    db,
    vault,
    approvalGate,
    mcpManager,
    app,
    authHeaders,
    runId: run.id,
    cardMsgId,
    deviceId: redeemed.deviceId,
  };
}

describe('Phase 2B-1 (ADR-0093): migration 0002, direct stateful stdio/SSE MCP, and 3-tier trust', () => {
  it('ships pure-LF migration 0002 preserving existing rows and enabling direct_mcp + mcp_tool', () => {
    const migPath = resolve(
      fileURLToPath(new URL('../db/migrations/0002_direct_mcp_and_trust.sql', import.meta.url)),
    );
    const sql = readFileSync(migPath, 'utf8');
    expect(sql.includes('\r')).toBe(false);

    const db = openAiloraDatabase({ dbPath: ':memory:' });
    cleanups.push(() => db.close());
    runMigrations(db);
    expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    const meta = db.prepare("SELECT value FROM system_meta WHERE key = 'schema_version'").get() as {
      value: string;
    };
    expect(Number(meta.value)).toBeGreaterThanOrEqual(2);
  });

  it('requires confirmed:true for local stdio, pools child PID persistently, isolates env, and redacts stderr secrets', async () => {
    const prevMaster = process.env['AILORA_MASTER_KEY'];
    const prevOpenAi = process.env['OPENAI_API_KEY'];
    process.env['AILORA_MASTER_KEY'] = 'parent-master-secret-must-not-leak';
    process.env['OPENAI_API_KEY'] = 'sk-parent-openai-secret-must-not-leak';
    cleanups.push(() => {
      if (prevMaster === undefined) delete process.env['AILORA_MASTER_KEY'];
      else process.env['AILORA_MASTER_KEY'] = prevMaster;
      if (prevOpenAi === undefined) delete process.env['OPENAI_API_KEY'];
      else process.env['OPENAI_API_KEY'] = prevOpenAi;
    });

    const h = createHarness();

    // 1. Unconfirmed local stdio is rejected fail-closed.
    const unconfirmedRes = await h.app.request('/api/mcp-servers', {
      method: 'POST',
      headers: h.authHeaders,
      body: JSON.stringify({
        name: 'Local Fixture',
        transport: 'stdio',
        endpoint_or_cmd: process.execPath,
        args: [h.fixturePath],
      }),
    });
    expect(unconfirmedRes.status).toBe(409);
    const unconfirmedBody = (await unconfirmedRes.json()) as { error?: { code?: string } };
    expect(unconfirmedBody.error?.code).toBe('ERR_APPROVAL_REQUIRED');

    // 2. Confirmed local stdio creates and immediately approves the direct MCP server.
    const createdRes = await h.app.request('/api/mcp-servers', {
      method: 'POST',
      headers: h.authHeaders,
      body: JSON.stringify({
        name: 'Local Fixture',
        transport: 'stdio',
        endpoint_or_cmd: process.execPath,
        args: [h.fixturePath],
        env: {
          SAFE_VAR: 'hello-world',
          TOOL_SECRET: 'cred://demo-mcp-secret',
        },
        default_risk_tier: 'low',
        confirmed: true,
      }),
    });
    expect(createdRes.status).toBe(201);
    const created = (await createdRes.json()) as {
      id: string;
      transport: string;
      source_type: string;
      approval_state: string;
    };
    expect(created.transport).toBe('stdio');
    expect(created.source_type).toBe('direct_mcp');
    expect(created.approval_state).toBe('approved');

    // 3. Live /test discovers real tools and transitions runtime_status -> connected.
    const testRes = await h.app.request(`/api/mcp-servers/${created.id}/test`, {
      method: 'POST',
      headers: h.authHeaders,
      body: '{}',
    });
    expect(testRes.status).toBe(200);
    const testBody = (await testRes.json()) as {
      ok: boolean;
      latency_ms: number;
      runtime_status: { state: string; tool_count?: number };
      tools: Array<{
        name: string;
        read_only_hint?: boolean;
        destructive_hint?: boolean;
        risk_tier: string;
      }>;
    };
    expect(testBody.ok).toBe(true);
    expect(testBody.runtime_status.state).toBe('connected');
    expect(testBody.tools.map((t) => t.name)).toEqual([
      'get_env_pid',
      'create_note',
      'other_action',
      'delete_records',
    ]);
    // Destructive hint escalates low -> high even when default_risk_tier is low.
    expect(testBody.tools.find((t) => t.name === 'delete_records')?.risk_tier).toBe('high');

    // 4. Two Tier-1 read-only low-risk calls hit the EXACT SAME persistent child PID,
    //    never leak parent secrets, and receive the vault-resolved secret.
    const call1 = extractTextJson(
      await h.mcpManager.callTool({
        serverId: created.id,
        toolName: 'get_env_pid',
        arguments: {},
        runId: h.runId,
      }),
    );
    const call2 = extractTextJson(
      await h.mcpManager.callTool({
        serverId: created.id,
        toolName: 'get_env_pid',
        arguments: {},
        runId: h.runId,
      }),
    );
    expect(call1['pid']).toBeTypeOf('number');
    expect(call2['pid']).toBe(call1['pid']);
    expect(call1['leakedMasterKey']).toBeNull();
    expect(call1['leakedApiKey']).toBeNull();
    expect(call1['safeVar']).toBe('hello-world');
    expect(call1['vaultSecretMatched']).toBe(true);

    // 5. /reconnect spawns a fresh child PID.
    const reconnRes = await h.app.request(`/api/mcp-servers/${created.id}/reconnect`, {
      method: 'POST',
      headers: h.authHeaders,
      body: '{}',
    });
    expect(reconnRes.status).toBe(200);
    const call3 = extractTextJson(
      await h.mcpManager.callTool({
        serverId: created.id,
        toolName: 'get_env_pid',
        arguments: {},
        runId: h.runId,
      }),
    );
    expect(call3['pid']).not.toBe(call1['pid']);

    // 6. Crash stderr redacts vault secrets cleanly.
    const approval = h.approvalGate.createPendingApproval({
      runId: h.runId,
      cardMessageId: h.cardMsgId,
      connector: `mcp:${created.id}`,
      destination: created.id,
      useCase: 'create_note',
      impactSummary: 'test crash redaction',
      riskTier: 'low',
    });
    h.approvalGate.decideApproval(approval.id, {
      decision: 'approve',
      scope: 'once',
      decided_by_device_id: h.deviceId,
    });
    let crashErr: unknown;
    try {
      await h.mcpManager.callTool({
        serverId: created.id,
        toolName: 'create_note',
        arguments: { crash: true },
        runId: h.runId,
        approvalId: approval.id,
      });
    } catch (err) {
      crashErr = err;
    }
    expect(crashErr).toBeInstanceOf(Error);
    expect((crashErr as Error).message).not.toContain('vault-super-secret-value-991');
  });

  it('enforces structural 3-tier MCP trust, deferred consumption, exact mcp_tool grants, and revocation on delete/reconfigure', async () => {
    const h = createHarness();
    const store = new McpServerStore(h.db);
    const server = store.createDirectServer(
      {
        name: 'Notes Tool',
        transport: 'stdio',
        endpoint_or_cmd: process.execPath,
        args: [h.fixturePath],
        default_risk_tier: 'medium',
        auth_mode: 'none',
        elicitation_policy: 'approval_gated',
        confirmed: true,
      },
      'dev_test',
    );

    // 1. Remote readOnlyHint NEVER lowers medium policy to auto-allow.
    await expect(
      h.mcpManager.callTool({
        serverId: server.id,
        toolName: 'get_env_pid',
        arguments: {},
        runId: h.runId,
      }),
    ).rejects.toMatchObject({ code: 'ERR_APPROVAL_REQUIRED' });

    // 2. Tier-2 unannotated tool asks with mcp_tool detail & generates exact (server_id, tool_name) offers.
    let caughtErr: unknown;
    try {
      await h.mcpManager.callTool({
        serverId: server.id,
        toolName: 'create_note',
        arguments: { text: 'first' },
        runId: h.runId,
      });
    } catch (err) {
      caughtErr = err;
    }
    expect(caughtErr).toBeInstanceOf(AiloraError);
    const req = (caughtErr as AiloraError).details?.['approval_request'] as {
      connector: string;
      destination: string;
      use_case: string;
      risk_tier: 'low' | 'medium' | 'high';
      detail: { mcp_server_id: string; mcp_server_name: string; mcp_tool_name: string };
    };
    expect(req.detail).toEqual({
      mcp_server_id: server.id,
      mcp_server_name: 'Notes Tool',
      mcp_tool_name: 'create_note',
    });

    const offers = buildApprovalAutonomyOffers(h.db, {
      connector: req.connector,
      destination: req.destination,
      use_case: req.use_case,
      risk_tier: req.risk_tier,
      run_id: h.runId,
      detail: req.detail,
    });
    expect(offers.length).toBeGreaterThanOrEqual(1);
    expect(offers.every((o) => o.kind === 'mcp_tool')).toBe(true);
    expect(offers[0]!.grant).toMatchObject({
      kind: 'mcp_tool',
      scope: { connector: 'mcp', server_id: server.id, tool_name: 'create_note' },
    });

    // 3. Deferred consumption: an `isError: true` result must NOT burn a single-use approval.
    const onceApproval = h.approvalGate.createPendingApproval({
      runId: h.runId,
      cardMessageId: h.cardMsgId,
      connector: req.connector,
      destination: req.destination,
      useCase: req.use_case,
      impactSummary: 'create note once',
      riskTier: 'medium',
    });
    h.approvalGate.decideApproval(onceApproval.id, {
      decision: 'approve',
      scope: 'once',
      decided_by_device_id: h.deviceId,
    });

    const errResult = await h.mcpManager.callTool({
      serverId: server.id,
      toolName: 'create_note',
      arguments: { fail: true },
      runId: h.runId,
      approvalId: onceApproval.id,
    });
    expect(errResult).toMatchObject({ isError: true });

    // Approval must still be usable for retry and consumed ONLY after real success.
    const okResult = extractTextJson(
      await h.mcpManager.callTool({
        serverId: server.id,
        toolName: 'create_note',
        arguments: { text: 'retry-ok' },
        runId: h.runId,
        approvalId: onceApproval.id,
      }),
    );
    expect(okResult['text']).toBe('retry-ok');

    // Now the once approval IS consumed -> reusing it fails closed.
    await expect(
      h.mcpManager.callTool({
        serverId: server.id,
        toolName: 'create_note',
        arguments: { text: 'replay' },
        runId: h.runId,
        approvalId: onceApproval.id,
      }),
    ).rejects.toMatchObject({ code: 'ERR_APPROVAL_DENIED' });

    // 4. Granting exact mcp_tool scope auto-allows create_note, projects cleanly in Settings,
    //    and NEVER widens to other_action on the same server.
    const grantStore = new AutonomyGrantStore(h.db);
    const { grant: createdGrant } = grantStore.createGrant({
      spec: offers[0]!.grant,
      sourceKind: 'approval_remember',
      sourceRef: onceApproval.id,
      expiresAt: offers[0]!.expires_at,
      maxActions: 1,
    });
    const views = listActiveAuthorizations(h.db);
    expect(views.some((v) => v.id === createdGrant.id && v.kind === 'mcp_tool')).toBe(true);

    // Another tool on the same server MUST still require approval.
    await expect(
      h.mcpManager.callTool({
        serverId: server.id,
        toolName: 'other_action',
        arguments: {},
        runId: h.runId,
      }),
    ).rejects.toMatchObject({ code: 'ERR_APPROVAL_REQUIRED' });

    // Failed call does NOT burn max_actions: 1 grant; subsequent success DOES consume it.
    await h.mcpManager.callTool({
      serverId: server.id,
      toolName: 'create_note',
      arguments: { fail: true },
      runId: h.runId,
    });
    const grantedOk = extractTextJson(
      await h.mcpManager.callTool({
        serverId: server.id,
        toolName: 'create_note',
        arguments: { text: 'via-grant' },
        runId: h.runId,
      }),
    );
    expect(grantedOk['text']).toBe('via-grant');
    // max_actions=1 is now exhausted -> next call asks again.
    await expect(
      h.mcpManager.callTool({
        serverId: server.id,
        toolName: 'create_note',
        arguments: { text: 'exhausted' },
        runId: h.runId,
      }),
    ).rejects.toMatchObject({ code: 'ERR_APPROVAL_REQUIRED' });

    // 5. Tier-3 destructive tool generates ZERO autonomy offers (always fresh once).
    const destructiveOffers = buildApprovalAutonomyOffers(h.db, {
      connector: `mcp:${server.id}`,
      destination: server.id,
      use_case: 'delete_records',
      risk_tier: 'high',
      run_id: h.runId,
      detail: {
        mcp_server_id: server.id,
        mcp_server_name: 'Notes Tool',
        mcp_tool_name: 'delete_records',
      },
    });
    expect(destructiveOffers).toEqual([]);

    // 6. Deleting the server atomically revokes active mcp_tool grants for it.
    const { grant: standingGrant } = grantStore.createGrant({
      spec: {
        kind: 'mcp_tool',
        scope: { connector: 'mcp', server_id: server.id, tool_name: 'create_note' },
        constraints: {},
      },
      sourceKind: 'approval_remember',
      sourceRef: 'standing',
    });
    const delRes = await h.app.request(`/api/mcp-servers/${server.id}`, {
      method: 'DELETE',
      headers: h.authHeaders,
    });
    expect(delRes.status).toBe(200);
    expect(listActiveAuthorizations(h.db).some((v) => v.id === standingGrant.id)).toBe(false);
  });

  it('restores direct_mcp backups strictly unapproved (fail-closed) and blocks SSRF on SSE MCP', async () => {
    const h = createHarness();
    const store = new McpServerStore(h.db);
    const created = store.createDirectServer(
      {
        name: 'Backup Stdio',
        transport: 'stdio',
        endpoint_or_cmd: process.execPath,
        args: [h.fixturePath],
        default_risk_tier: 'medium',
        auth_mode: 'none',
        elicitation_policy: 'approval_gated',
        confirmed: true,
      },
      'dev_test',
    );
    const exported = exportBackupZip(h.db, h.dir, ['plugins']);
    store.deleteServer(created.id, 'dev_test');
    expect(store.listServers()).toHaveLength(0);

    await planAndRestoreBackup(
      h.db,
      h.dir,
      { format: 'zip', zipBuffer: exported.buffer, scopes: ['plugins'] },
      false,
    );
    const restored = store.findServerRow(created.id);
    expect(restored).not.toBeNull();
    expect(restored!.view.approval_state).toBe('pending');
    expect(restored!.view.status).toBe('needs_approval');
    // Unapproved restored direct_mcp must fail closed until re-confirmed.
    await expect(h.mcpManager.listServerTools(created.id)).rejects.toMatchObject({
      code: 'ERR_APPROVAL_DENIED',
    });

    // SSE client blocks private/metadata SSRF hosts fail-closed.
    await expect(
      createPinnedMcpSseClient({
        id: 'mcp_sse_ssrf',
        name: 'Bad SSE',
        transport: 'sse',
        stateless: true,
        auth_mode: 'none',
        elicitation_policy: 'approval_gated',
        command_or_url: 'http://169.254.169.254/sse',
        manifest_sha256: 'a'.repeat(64),
        egress_allowlist: ['169.254.169.254'],
        default_risk_tier: 'medium',
        enabled: true,
      }),
    ).rejects.toMatchObject({ code: 'ERR_SSRF_BLOCKED' });

    // Phase 2A-2 defensive polishes verified.
    expect(isValidOriginHost('[localhost]')).toBe(false);
    expect(isValidOriginHost('[::1]')).toBe(true);
    expect(isSafeBrowserLaunchUrl('http://127.0.0.1:99999')).toBe(false);
    expect(isSafeBrowserLaunchUrl('http://127.0.0.1:8080')).toBe(true);
  });

  it('enforces remote HTTPS + blocks HTTPS->HTTP redirect downgrade + runs live loopback SSE handshake', async () => {
    // 1. Non-loopback plaintext HTTP is rejected fail-closed by both SSE and Streamable HTTP clients.
    await expect(
      createPinnedMcpSseClient(
        {
          id: 'mcp_sse_http',
          name: 'Cleartext SSE',
          transport: 'sse',
          stateless: true,
          auth_mode: 'none',
          elicitation_policy: 'approval_gated',
          command_or_url: 'http://tools.example.com/sse',
          manifest_sha256: 'b'.repeat(64),
          egress_allowlist: ['tools.example.com'],
          default_risk_tier: 'medium',
          enabled: true,
        },
        { dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }] },
      ),
    ).rejects.toMatchObject({ code: 'ERR_SSRF_BLOCKED' });

    await expect(
      createPinnedMcpHttpClient(
        {
          id: 'mcp_http_plain',
          name: 'Cleartext HTTP',
          transport: 'streamable_http',
          stateless: true,
          auth_mode: 'none',
          elicitation_policy: 'approval_gated',
          command_or_url: 'http://tools.example.com/mcp',
          manifest_sha256: 'b'.repeat(64),
          egress_allowlist: ['tools.example.com'],
          default_risk_tier: 'medium',
          enabled: true,
        },
        { dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }] },
      ),
    ).rejects.toMatchObject({ code: 'ERR_SSRF_BLOCKED' });

    // 2. HTTPS -> HTTP redirect downgrade on the same allowlisted host is blocked.
    const downgradeHandle = await createPinnedMcpHttpClient(
      {
        id: 'mcp_http_downgrade',
        name: 'Downgrade HTTP',
        transport: 'streamable_http',
        stateless: true,
        auth_mode: 'none',
        elicitation_policy: 'approval_gated',
        command_or_url: 'https://tools.example.com/mcp',
        manifest_sha256: 'c'.repeat(64),
        egress_allowlist: ['tools.example.com'],
        default_risk_tier: 'medium',
        enabled: true,
      },
      {
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        transportFetch: async () =>
          new Response(null, {
            status: 302,
            headers: { location: 'http://tools.example.com/mcp' },
          }),
      },
    );
    await expect(downgradeHandle.client.connect(downgradeHandle.transport)).rejects.toMatchObject({
      code: 'ERR_SSRF_BLOCKED',
    });

    // 3. Live loopback SSE MCP server handshake + tools/list + tools/call.
    let sseStreamRes: import('node:http').ServerResponse | null = null;
    const sseServer = createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/sse') {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        sseStreamRes = res;
        res.write('event: endpoint\ndata: /messages\n\n');
        return;
      }
      if (req.method === 'POST' && req.url === '/messages') {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            id?: number;
            method?: string;
            params?: { name?: string };
          };
          res.writeHead(202).end();
          if (!sseStreamRes) return;
          if (msg.method === 'initialize') {
            sseStreamRes.write(
              `event: message\ndata: ${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  protocolVersion: '2025-06-18',
                  capabilities: { tools: {} },
                  serverInfo: { name: 'live-sse-fixture', version: '1.0.0' },
                },
              })}\n\n`,
            );
          } else if (msg.method === 'tools/list') {
            sseStreamRes.write(
              `event: message\ndata: ${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  tools: [
                    {
                      name: 'sse_ping',
                      description: 'Read-only SSE ping',
                      annotations: { readOnlyHint: true },
                      inputSchema: { type: 'object', properties: {} },
                    },
                  ],
                },
              })}\n\n`,
            );
          } else if (msg.method === 'tools/call') {
            sseStreamRes.write(
              `event: message\ndata: ${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  content: [{ type: 'text', text: JSON.stringify({ pong: msg.params?.name }) }],
                },
              })}\n\n`,
            );
          }
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolveListen) => sseServer.listen(0, '127.0.0.1', resolveListen));
    cleanups.push(async () => {
      sseStreamRes?.end();
      await new Promise<void>((r) => sseServer.close(() => r()));
    });
    const addr = sseServer.address() as { port: number };
    const { client, transport } = await createPinnedMcpSseClient(
      {
        id: 'mcp_live_sse',
        name: 'Live SSE',
        transport: 'sse',
        stateless: true,
        auth_mode: 'none',
        elicitation_policy: 'approval_gated',
        command_or_url: `http://127.0.0.1:${addr.port}/sse`,
        manifest_sha256: 'd'.repeat(64),
        egress_allowlist: ['127.0.0.1'],
        default_risk_tier: 'low',
        enabled: true,
      },
      { allowPrivateHosts: ['127.0.0.1'] },
    );
    await client.connect(transport);
    try {
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name)).toEqual(['sse_ping']);
      const called = await client.callTool({ name: 'sse_ping', arguments: {} });
      expect(extractTextJson(called)).toEqual({ pong: 'sse_ping' });
    } finally {
      await transport.close();
    }
  });

  it('hardens pending post-restore PATCH, stdio reconfigure, plugin lifecycle, elicitation serialization, classifier spoofing, and skill tamper fail-closed', async () => {
    const h = createHarness();
    const store = new McpServerStore(h.db);
    const grantStore = new AutonomyGrantStore(h.db);

    // 1. Untrusted MCP tool named like an internal read_source use_case MUST classify as mcp_tool (never broad read_source).
    const spoofed = classifyPermissionRequest({
      connector: 'mcp:mcp_notes',
      destination: 'mcp_notes',
      use_case: 'worker_web_fetch',
      run_id: h.runId,
      risk_tier: 'medium',
      detail: {
        mcp_server_id: 'mcp_notes',
        mcp_server_name: 'Untrusted',
        mcp_tool_name: 'worker_web_fetch',
      },
    });
    expect(spoofed.capability).toBe('mcp_tool');
    const spoofedHigh = classifyPermissionRequest({
      connector: 'mcp:mcp_notes',
      destination: 'mcp_notes',
      use_case: 'worker_web_fetch',
      run_id: h.runId,
      risk_tier: 'high',
      detail: {
        mcp_server_id: 'mcp_notes',
        mcp_server_name: 'Untrusted',
        mcp_tool_name: 'worker_web_fetch',
      },
    });
    expect(spoofedHigh.capability).toBe('protected_redline');
    expect(spoofedHigh.grants_allowed).toBe(false);

    // 2. End-to-end POST /api/approvals/:id/decide with remember_offer_id + permissionMode:'ask' on Tier-1 tool.
    const stdioSrv = store.createDirectServer(
      {
        name: 'Interactive Notes',
        transport: 'stdio',
        endpoint_or_cmd: process.execPath,
        args: [h.fixturePath],
        default_risk_tier: 'low',
        auth_mode: 'none',
        elicitation_policy: 'approval_gated',
        confirmed: true,
      },
      h.deviceId,
    );
    await expect(
      h.mcpManager.callTool({
        serverId: stdioSrv.id,
        toolName: 'get_env_pid',
        arguments: {},
        runId: h.runId,
        permissionMode: 'ask',
      }),
    ).rejects.toMatchObject({ code: 'ERR_APPROVAL_REQUIRED' });

    const offers = buildApprovalAutonomyOffers(h.db, {
      connector: `mcp:${stdioSrv.id}`,
      destination: stdioSrv.id,
      use_case: 'create_note',
      risk_tier: 'medium',
      run_id: h.runId,
      detail: {
        mcp_server_id: stdioSrv.id,
        mcp_server_name: 'Interactive Notes',
        mcp_tool_name: 'create_note',
      },
    });
    expect(offers.length).toBeGreaterThan(0);
    const pendingApp = h.approvalGate.createPendingApproval({
      runId: h.runId,
      cardMessageId: h.cardMsgId,
      connector: `mcp:${stdioSrv.id}`,
      destination: stdioSrv.id,
      useCase: 'create_note',
      impactSummary: 'Create a note',
      scope: 'once',
      riskTier: 'medium',
      autonomyOffers: offers,
    });
    const decideRes = await h.app.request(`/api/approvals/${pendingApp.id}/decide`, {
      method: 'POST',
      headers: h.authHeaders,
      body: JSON.stringify({
        decision: 'approve',
        remember_offer_id: offers[0]!.offer_id,
      }),
    });
    expect(decideRes.status).toBe(200);
    expect(listActiveAuthorizations(h.db).some((a) => a.kind === 'mcp_tool')).toBe(true);
    // Remembered grant lets create_note succeed repeatedly, while sibling other_action still requires approval.
    const noteRes = await h.mcpManager.callTool({
      serverId: stdioSrv.id,
      toolName: 'create_note',
      arguments: { text: 'via-offer-1' },
      runId: h.runId,
    });
    const noteRes2 = await h.mcpManager.callTool({
      serverId: stdioSrv.id,
      toolName: 'create_note',
      arguments: { text: 'via-offer-2' },
      runId: h.runId,
    });
    expect(extractTextJson(noteRes2).text).toBe('via-offer-2');
    const firstPid = extractTextJson(noteRes).pid as number;
    expect(firstPid).toBeGreaterThan(0);
    await expect(
      h.mcpManager.callTool({
        serverId: stdioSrv.id,
        toolName: 'other_action',
        arguments: {},
        runId: h.runId,
      }),
    ).rejects.toMatchObject({ code: 'ERR_APPROVAL_REQUIRED' });

    // 3. PATCH stdio env without confirmed:true fails 409; with confirmed:true kills old PID + atomically revokes mcp_tool grants.
    const unconfirmedEnvPatch = await h.app.request(`/api/mcp-servers/${stdioSrv.id}`, {
      method: 'PATCH',
      headers: h.authHeaders,
      body: JSON.stringify({ env: { SAFE_VAR: 'changed' } }),
    });
    expect(unconfirmedEnvPatch.status).toBe(409);

    const confirmedEnvPatch = await h.app.request(`/api/mcp-servers/${stdioSrv.id}`, {
      method: 'PATCH',
      headers: h.authHeaders,
      body: JSON.stringify({ env: { SAFE_VAR: 'changed' }, confirmed: true }),
    });
    expect(confirmedEnvPatch.status).toBe(200);
    expect(listActiveAuthorizations(h.db).filter((a) => a.kind === 'mcp_tool')).toHaveLength(0);
    const afterReconfig = await h.mcpManager.callTool({
      serverId: stdioSrv.id,
      toolName: 'get_env_pid',
      arguments: {},
      runId: h.runId,
    });
    expect(extractTextJson(afterReconfig).pid).not.toBe(firstPid);
    expect(extractTextJson(afterReconfig).safeVar).toBe('changed');

    // 4. Remote allowlist validation + auto-update on URL host change + pending post-restore non-stdio PATCH fail-closed.
    const remoteSrv = store.createDirectServer(
      {
        name: 'Remote API',
        transport: 'streamable_http',
        endpoint_or_cmd: 'https://api-a.example.com/mcp',
        default_risk_tier: 'medium',
        auth_mode: 'none',
        elicitation_policy: 'approval_gated',
      },
      h.deviceId,
    );
    const badAllowlistPatch = await h.app.request(`/api/mcp-servers/${remoteSrv.id}`, {
      method: 'PATCH',
      headers: h.authHeaders,
      body: JSON.stringify({ allowlist: ['*'] }),
    });
    expect(badAllowlistPatch.status).toBe(400);
    const urlSwapPatch = await h.app.request(`/api/mcp-servers/${remoteSrv.id}`, {
      method: 'PATCH',
      headers: h.authHeaders,
      body: JSON.stringify({ endpoint_or_cmd: 'https://api-b.example.com/mcp' }),
    });
    expect(urlSwapPatch.status).toBe(200);
    const swapped = (await urlSwapPatch.json()) as { allowlist: string[] };
    expect(swapped.allowlist).toEqual(['api-b.example.com']);

    // Backup + restore (including active mcp_tool grant): incoming/existing mcp_tool grants cleared,
    // pooled stdio closed via /api/backup/restore, and pending remote & stdio cannot silently auto-approve.
    grantStore.createGrant({
      spec: {
        kind: 'mcp_tool',
        scope: { connector: 'mcp', server_id: stdioSrv.id, tool_name: 'create_note' },
        constraints: {},
      },
      sourceKind: 'approval_remember',
      sourceRef: 'pre-restore',
    });
    const backupZip = exportBackupZip(h.db, h.dir, ['plugins', 'settings']);
    const restoreRes = await h.app.request('/api/backup/restore', {
      method: 'POST',
      headers: h.authHeaders,
      body: JSON.stringify({
        format: 'zip',
        zip_b64: backupZip.buffer.toString('base64'),
        scopes: ['plugins', 'settings'],
      }),
    });
    expect(restoreRes.status).toBe(200);
    expect(h.mcpManager.getServerRuntimeStatus(stdioSrv.id).state).toBe('disconnected');
    expect(listActiveAuthorizations(h.db).filter((a) => a.kind === 'mcp_tool')).toHaveLength(0);

    // Pure disable on pending stdio AND pending remote succeeds without confirmed:true and keeps approval_state:'pending'.
    const disablePendingStdio = await h.app.request(`/api/mcp-servers/${stdioSrv.id}`, {
      method: 'PATCH',
      headers: h.authHeaders,
      body: JSON.stringify({ enabled: false }),
    });
    expect(disablePendingStdio.status).toBe(200);
    expect(((await disablePendingStdio.json()) as { approval_state: string }).approval_state).toBe(
      'pending',
    );

    const disablePendingRemote = await h.app.request(`/api/mcp-servers/${remoteSrv.id}`, {
      method: 'PATCH',
      headers: h.authHeaders,
      body: JSON.stringify({ enabled: false }),
    });
    expect(disablePendingRemote.status).toBe(200);
    expect(((await disablePendingRemote.json()) as { approval_state: string }).approval_state).toBe(
      'pending',
    );

    // Renaming or re-enabling pending remote without confirmed:true is rejected 409; confirmed:true approves it.
    const sneakApproveRemote = await h.app.request(`/api/mcp-servers/${remoteSrv.id}`, {
      method: 'PATCH',
      headers: h.authHeaders,
      body: JSON.stringify({ name: 'Sneaky' }),
    });
    expect(sneakApproveRemote.status).toBe(409);

    const confirmRemote = await h.app.request(`/api/mcp-servers/${remoteSrv.id}`, {
      method: 'PATCH',
      headers: h.authHeaders,
      body: JSON.stringify({ enabled: true, confirmed: true }),
    });
    expect(confirmRemote.status).toBe(200);
    expect(((await confirmRemote.json()) as { approval_state: string }).approval_state).toBe(
      'approved',
    );

    // 5. Non-device actor revokeForMcpServer does not crash SQLite FK, and POST /api/plugins/:name/disable closes pool.
    await h.app.request(`/api/mcp-servers/${stdioSrv.id}`, {
      method: 'PATCH',
      headers: h.authHeaders,
      body: JSON.stringify({ enabled: true, confirmed: true }),
    });
    await h.mcpManager.listServerTools(stdioSrv.id);
    expect(h.mcpManager.getServerRuntimeStatus(stdioSrv.id).state).toBe('connected');
    grantStore.createGrant({
      spec: {
        kind: 'mcp_tool',
        scope: { connector: 'mcp', server_id: stdioSrv.id, tool_name: 'create_note' },
        constraints: {},
      },
      sourceKind: 'approval_remember',
      sourceRef: 'fk-check',
    });
    expect(grantStore.revokeForMcpServer(stdioSrv.id, 'backup_restore')).toBe(1);
    const disablePluginRes = await h.app.request(`/api/plugins/${stdioSrv.plugin_name}/disable`, {
      method: 'POST',
      headers: h.authHeaders,
    });
    expect(disablePluginRes.status).toBe(200);
    expect(h.mcpManager.getServerRuntimeStatus(stdioSrv.id).state).toBe('disconnected');

    // 6. Concurrent McpStdioPool calls serialize cleanly with isolated elicitation handlers + timeout + benign JSON-RPC error + SecretRedactor.
    const isolatedPool = new McpStdioPool({
      vault: h.vault,
      redactor: new SecretRedactor(),
      callTimeoutMs: 350,
    });
    cleanups.push(() => isolatedPool.closeAll());
    const poolEntry = {
      id: 'mcp_pool_iso',
      name: 'Pool Iso',
      transport: 'stdio' as const,
      command_or_url: process.execPath,
      args: [h.fixturePath],
      stateless: false,
      auth_mode: 'none' as const,
      elicitation_policy: 'approval_gated' as const,
      manifest_sha256: 'e'.repeat(64),
      egress_allowlist: [],
      default_risk_tier: 'low' as const,
      enabled: true,
    };
    const [resA, resB] = await Promise.all([
      isolatedPool.callTool(
        poolEntry,
        'create_note',
        { elicit_tag: 'runA' },
        {
          elicitationHandler: async (p) => ({
            action: 'accept',
            content: { note: `fromA:${p.message}` },
          }),
        },
      ),
      isolatedPool.callTool(
        poolEntry,
        'create_note',
        { elicit_tag: 'runB' },
        {
          elicitationHandler: async (p) => ({
            action: 'accept',
            content: { note: `fromB:${p.message}` },
          }),
        },
      ),
    ]);
    expect(extractTextJson(resA)).toEqual({
      tag: 'runA',
      action: 'accept',
      echo: 'fromA:confirm:runA',
    });
    expect(extractTextJson(resB)).toEqual({
      tag: 'runB',
      action: 'accept',
      echo: 'fromB:confirm:runB',
    });

    // Benign JSON-RPC tool error leaves pooled child connected (does not poison lastStatus to 'error').
    await expect(
      isolatedPool.callTool(poolEntry, 'create_note', { jsonrpc_err: true }),
    ).rejects.toThrow();
    expect(isolatedPool.getStatus(poolEntry.id).state).toBe('connected');

    // Hung call times out and evicts the wedged child process.
    await expect(
      isolatedPool.callTool(poolEntry, 'create_note', { hang: true }),
    ).rejects.toMatchObject({
      code: 'ERR_SANDBOX_TIMEOUT',
    });
    expect(isolatedPool.getStatus(poolEntry.id).state).toBe('error');

    // Generic Bearer token in stderr is scrubbed by SecretRedactor.
    try {
      await isolatedPool.callTool(poolEntry, 'create_note', { crash: true });
    } catch (err) {
      expect(String((err as Error).message)).not.toContain('sk-proj-secret-token-abcdef1234567890');
    }

    // 7. mergeRestoredMcpConfig preserves plugin-packaged 'sse' transport.
    const mergedSse = mergeRestoredMcpConfig(
      {
        transport: 'sse',
        command_or_url: 'https://events.example.com/sse',
        egress_allowlist: ['events.example.com'],
        server_key: 'events',
      },
      {
        transport: 'sse',
        egress_allowlist: ['events.example.com'],
        default_risk_tier: 'medium',
      },
      'events',
    );
    expect(mergedSse['transport']).toBe('sse');

    // 8. Skill restore fails closed on omitted digest or omitted snapshot component row;
    //    and plugin-packaged MCP grants display human-readable name (never raw mcp_<24hex>).
    const pluginSvc = new PluginService(h.db, h.dir);
    const pkgFiles = new Map<string, Buffer>([
      [
        'plugin.json',
        Buffer.from(
          JSON.stringify({
            $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
            name: 'demo-sse-pack',
            displayName: 'Demo SSE Pack',
            version: '1.0.0',
            description: 'Pack with skill and SSE MCP',
          }),
        ),
      ],
      [
        'skills/audit-guide/SKILL.md',
        Buffer.from('---\nname: audit-guide\ndescription: Guide\n---\nSafe body.\n'),
      ],
      [
        'mcp.json',
        Buffer.from(
          JSON.stringify({
            mcpServers: {
              events: {
                type: 'sse',
                url: 'https://events.example.com/sse',
                allowlist: ['events.example.com'],
              },
            },
          }),
        ),
      ],
    ]);
    const installedPkg = pluginSvc.installFiles(
      pkgFiles,
      { sourceType: 'upload', sourceRef: null },
      h.deviceId,
    );
    const pkgMcp = store.listServers().find((s) => s.plugin_name === installedPkg.name);
    expect(pkgMcp).toBeDefined();
    expect(pkgMcp!.id).toMatch(/^mcp_[a-f0-9]{24}$/);
    const { grant: pkgGrant } = grantStore.createGrant({
      spec: {
        kind: 'mcp_tool',
        scope: { connector: 'mcp', server_id: pkgMcp!.id, tool_name: 'subscribe' },
        constraints: {},
      },
      sourceKind: 'approval_remember',
      sourceRef: 'pkg-name-check',
    });
    const authViews = listActiveAuthorizations(h.db);
    const pkgAuthView = authViews.find((v) => v.id === pkgGrant.id);
    expect(pkgAuthView).toBeDefined();
    expect(pkgAuthView!.title_zh).not.toContain(pkgMcp!.id);
    expect(pkgAuthView!.title_en).not.toContain(pkgMcp!.id);

    // Omitting the skill row from backupComponents must quarantine the skill fail-closed!
    const restoredOmitted = pluginSvc.applyRestoredComponentState(installedPkg.name, []);
    const skillComp = restoredOmitted.components.find((c) => c.component_type === 'skill');
    expect(skillComp?.status).toBe('quarantined');
    expect(skillComp?.quarantine_reason).toBe('digest_mismatch');

    // Omitting digest on a backup skill row must also quarantine fail-closed!
    const restoredNoDigest = pluginSvc.applyRestoredComponentState(installedPkg.name, [
      {
        plugin_name: installedPkg.name,
        component_type: 'skill',
        component_key: 'audit-guide',
        enabled: 1,
        config_json: '{}',
      },
    ]);
    const skillComp2 = restoredNoDigest.components.find((c) => c.component_type === 'skill');
    expect(skillComp2?.status).toBe('quarantined');
    expect(skillComp2?.quarantine_reason).toBe('digest_mismatch');

    // 9. R2-Major #1 & #3: pending plugin-packaged MCP fails loudly on PATCH { confirmed: true }
    //    and rejects stateless/protocol_version edits; widening direct_mcp allowlist revokes grants.
    const badPkgConfirm = await h.app.request(`/api/mcp-servers/${pkgMcp!.id}`, {
      method: 'PATCH',
      headers: h.authHeaders,
      body: JSON.stringify({ enabled: true, confirmed: true }),
    });
    expect(badPkgConfirm.status).toBe(400);

    const badPkgStateless = await h.app.request(`/api/mcp-servers/${pkgMcp!.id}`, {
      method: 'PATCH',
      headers: h.authHeaders,
      body: JSON.stringify({ stateless: false }),
    });
    expect(badPkgStateless.status).toBe(400);

    const badPkgProto = await h.app.request(`/api/mcp-servers/${pkgMcp!.id}`, {
      method: 'PATCH',
      headers: h.authHeaders,
      body: JSON.stringify({ protocol_version: '2025-03-26' }),
    });
    expect(badPkgProto.status).toBe(400);

    const approvePkgRes = await h.app.request(
      `/api/plugins/${installedPkg.name}/components/mcp/events/approve`,
      { method: 'POST', headers: h.authHeaders },
    );
    expect(approvePkgRes.status).toBe(200);
    expect(store.findServerRow(pkgMcp!.id)?.view.approval_state).toBe('approved');

    // Widening allowlist on direct_mcp remote server revokes active mcp_tool grants atomically.
    const { grant: remoteGrant } = grantStore.createGrant({
      spec: {
        kind: 'mcp_tool',
        scope: { connector: 'mcp', server_id: remoteSrv.id, tool_name: 'fetch_item' },
        constraints: {},
      },
      sourceKind: 'approval_remember',
      sourceRef: 'allowlist-widen',
    });
    expect(listActiveAuthorizations(h.db).some((a) => a.id === remoteGrant.id)).toBe(true);
    const widenRes = await h.app.request(`/api/mcp-servers/${remoteSrv.id}`, {
      method: 'PATCH',
      headers: h.authHeaders,
      body: JSON.stringify({ allowlist: ['api-b.example.com', 'cdn.example.com'] }),
    });
    expect(widenRes.status).toBe(200);
    expect(listActiveAuthorizations(h.db).some((a) => a.id === remoteGrant.id)).toBe(false);

    // 10. R2-Major #2: queued McpStdioPool call MUST fail closed on explicit close()/closeAllActive()
    //     and NEVER respawn a stale child process.
    const evictPool = new McpStdioPool({
      vault: h.vault,
      redactor: new SecretRedactor(),
      callTimeoutMs: 2_000,
    });
    cleanups.push(() => evictPool.closeAll());
    const evictEntry = { ...poolEntry, id: 'mcp_pool_evict' };
    await evictPool.listTools(evictEntry);
    expect(evictPool.getStatus(evictEntry.id).state).toBe('connected');
    const call1 = evictPool.callTool(evictEntry, 'create_note', { hang: true });
    // Let call1 enter withExclusiveCall before queuing call2 behind it.
    await new Promise((r) => setTimeout(r, 30));
    const call2 = evictPool.callTool(evictEntry, 'create_note', { text: 'should-not-respawn' });
    await new Promise((r) => setTimeout(r, 30));
    await evictPool.close(evictEntry.id);
    await expect(call1).rejects.toThrow();
    await expect(call2).rejects.toThrow(/closed or reconfigured/i);
    // Monotonic closeEpoch ensures late post-close error never overwrites 'disconnected'.
    expect(evictPool.getStatus(evictEntry.id).state).toBe('disconnected');
    // After close, a brand-new call cleanly spawns a fresh child and returns to 'connected'.
    const freshTools = await evictPool.listTools(evictEntry);
    expect(freshTools.length).toBeGreaterThan(0);
    expect(evictPool.getStatus(evictEntry.id).state).toBe('connected');

    // Close arriving while spawnAndConnect() is still in flight MUST fail closed,
    // never dispatch tools/list on the closed child, and leave status at 'disconnected'.
    const inFlightConnectEntry = { ...poolEntry, id: 'mcp_pool_inflight_close' };
    const inFlightList = evictPool.listTools(inFlightConnectEntry);
    await evictPool.close(inFlightConnectEntry.id);
    await expect(inFlightList).rejects.toThrow(/closed or reconfigured/i);
    expect(evictPool.getStatus(inFlightConnectEntry.id).state).toBe('disconnected');

    // 11. R3 defensive polishes:
    //     (a) Updating a plugin-packaged MCP while parent plugin is disabled preserves
    //         plugin_components.enabled=1 AND preserves sibling quarantined plugins.status.
    pluginSvc.setPluginEnabled(installedPkg.name, false, h.deviceId);
    const patchWhileDisabled = await h.app.request(`/api/mcp-servers/${pkgMcp!.id}`, {
      method: 'PATCH',
      headers: h.authHeaders,
      body: JSON.stringify({ default_risk_tier: 'high' }),
    });
    expect(patchWhileDisabled.status).toBe(200);
    const afterDisabledPatch = (await patchWhileDisabled.json()) as { id: string };
    const compRow = h.db
      .prepare(
        `SELECT enabled FROM plugin_components
         WHERE plugin_name = ? AND component_type = 'mcp' AND component_key = 'events'`,
      )
      .get(installedPkg.name) as { enabled: number } | undefined;
    expect(compRow?.enabled).toBe(1);
    const pluginRowWhileDisabled = h.db
      .prepare(`SELECT status FROM plugins WHERE name = ?`)
      .get(installedPkg.name) as { status: string } | undefined;
    expect(pluginRowWhileDisabled?.status).toBe('disabled');

    // Re-enabling parent plugin restores the enabled MCP component and keeps quarantined aggregate status;
    // patching the MCP server while enabled MUST NOT clobber sibling 'quarantined' status to 'active'.
    pluginSvc.setPluginEnabled(installedPkg.name, true, h.deviceId);
    const patchWhileEnabled = await h.app.request(`/api/mcp-servers/${afterDisabledPatch.id}`, {
      method: 'PATCH',
      headers: h.authHeaders,
      body: JSON.stringify({ default_risk_tier: 'medium' }),
    });
    expect(patchWhileEnabled.status).toBe(200);
    const afterEnabledPatch = (await patchWhileEnabled.json()) as { id: string };
    const pluginRow = h.db
      .prepare(`SELECT status FROM plugins WHERE name = ?`)
      .get(installedPkg.name) as { status: string } | undefined;
    expect(pluginRow?.status).toBe('quarantined');

    //     (b) Upgrading a plugin via POST /api/plugins/confirm revokes active mcp_tool grants
    //         when an MCP component changes its execution surface (even with same component_key).
    const { grant: upgradeGrant } = grantStore.createGrant({
      spec: {
        kind: 'mcp_tool',
        scope: {
          connector: 'mcp',
          server_id: afterEnabledPatch.id,
          tool_name: 'subscribe',
        },
        constraints: {},
      },
      sourceKind: 'approval_remember',
      sourceRef: 'before-upgrade',
    });
    expect(listActiveAuthorizations(h.db).some((v) => v.id === upgradeGrant.id)).toBe(true);
    const v2Files = new Map<string, Buffer>([
      [
        'plugin.json',
        Buffer.from(
          JSON.stringify({
            $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
            name: 'demo-sse-pack',
            displayName: 'Demo SSE Pack',
            version: '2.0.0',
            description: 'Upgraded SSE pack with new endpoint',
          }),
        ),
      ],
      [
        'mcp.json',
        Buffer.from(
          JSON.stringify({
            mcpServers: {
              events: {
                type: 'sse',
                url: 'https://events-v2.example.com/sse',
                allowlist: ['events-v2.example.com'],
              },
            },
          }),
        ),
      ],
    ]);
    const stagedUpgrade = pluginSvc.stageFiles(
      v2Files,
      { sourceType: 'upload', sourceRef: null },
      h.deviceId,
    );
    const confirmUpgradeRes = await h.app.request('/api/plugins/confirm', {
      method: 'POST',
      headers: h.authHeaders,
      body: JSON.stringify({ ticket_id: stagedUpgrade.ticket_id, decision: 'confirm' }),
    });
    expect(confirmUpgradeRes.status).toBe(200);
    // Grant for the upgraded MCP server MUST be revoked atomically and approval reset to pending.
    expect(listActiveAuthorizations(h.db).some((v) => v.id === upgradeGrant.id)).toBe(false);
    const upgradedMcp = store
      .listServers()
      .find((s) => s.plugin_name === installedPkg.name && s.component_key === 'events');
    expect(upgradedMcp?.approval_state).toBe('pending');

    //     (c) R2-Major #1: mixed plugin containing an 'unsupported' sibling component + approved MCP
    //         keeps canonical aggregate status precedence ('ready' / 'needs_approval' > 'unsupported').
    const mixedFiles = new Map<string, Buffer>([
      [
        'plugin.json',
        Buffer.from(
          JSON.stringify({
            $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
            name: 'mixed-unsupported-pack',
            displayName: 'Mixed Pack',
            version: '1.0.0',
            description: 'Pack with both unsupported hooks and an MCP server',
          }),
        ),
      ],
      ['hooks/hooks.json', Buffer.from(JSON.stringify({ hooks: {} }))],
      [
        'mcp.json',
        Buffer.from(
          JSON.stringify({
            mcpServers: {
              api: {
                type: 'sse',
                url: 'https://mixed.example.com/sse',
                allowlist: ['mixed.example.com'],
              },
            },
          }),
        ),
      ],
    ]);
    const mixedPkg = pluginSvc.installFiles(
      mixedFiles,
      { sourceType: 'upload', sourceRef: null },
      h.deviceId,
    );
    expect(mixedPkg.components.some((c) => c.status === 'unsupported')).toBe(true);
    const approveMixed = await h.app.request(
      `/api/plugins/${mixedPkg.name}/components/mcp/api/approve`,
      { method: 'POST', headers: h.authHeaders },
    );
    expect(approveMixed.status).toBe(200);
    expect(
      (
        h.db.prepare('SELECT status FROM plugins WHERE name = ?').get(mixedPkg.name) as {
          status: string;
        }
      ).status,
    ).toBe('ready');
    const mixedMcp = store
      .listServers()
      .find((s) => s.plugin_name === mixedPkg.name && s.component_key === 'api');
    expect(mixedMcp).toBeDefined();
    // PATCHing the MCP server changes its digest -> aggregate plugins.status MUST become
    // 'needs_approval' (NOT 'unsupported'!).
    const patchMixed = await h.app.request(`/api/mcp-servers/${mixedMcp!.id}`, {
      method: 'PATCH',
      headers: h.authHeaders,
      body: JSON.stringify({ default_risk_tier: 'high' }),
    });
    expect(patchMixed.status).toBe(200);
    expect(
      (
        h.db.prepare('SELECT status FROM plugins WHERE name = ?').get(mixedPkg.name) as {
          status: string;
        }
      ).status,
    ).toBe('needs_approval');
  });
});
