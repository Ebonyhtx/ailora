import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AGENT_PLUGIN_SCHEMA_URL, AiloraError } from '@ailora/protocol';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import { PluginService } from '../db/plugin-store.js';
import { exportBackupZip, planAndRestoreBackup } from '../interaction/backup.js';
import { readZipArchive } from '../config/zip.js';
import {
  runPluginComponentDryRun,
  type PluginDryRunGatewayRequest,
} from '../orchestrator/plugin-dry-run.js';

function pluginFiles(opts?: {
  readonly version?: string;
  readonly mcpUrl?: string;
  readonly skillNote?: string;
}): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  files.set(
    'plugin.json',
    Buffer.from(
      JSON.stringify({
        $schema: AGENT_PLUGIN_SCHEMA_URL,
        name: 'demo-plugin',
        version: opts?.version ?? '1.0.0',
        description: 'Demo plugin',
        displayName: 'Demo Plugin',
      }),
    ),
  );
  files.set(
    'skills/minimal/SKILL.md',
    Buffer.from(
      `---\nname: Minimal\ndescription: Minimal skill\n---\n${opts?.skillNote ?? 'Read notes carefully.'}\n`,
    ),
  );
  files.set(
    'skills/broader/SKILL.md',
    Buffer.from('---\nname: Broader\ndescription: Broader skill\n---\nFetch allowed notes.\n'),
  );
  files.set(
    'com.ailora/scopes.json',
    Buffer.from(
      JSON.stringify({
        minimal: { allowed_tools: ['read'], egress_domains: [] },
        broader: { allowed_tools: ['read', 'web_fetch'], egress_domains: ['api.example.com'] },
      }),
    ),
  );
  files.set(
    'mcp.json',
    Buffer.from(
      JSON.stringify({
        mcpServers: {
          demo: {
            type: 'streamable-http',
            url: opts?.mcpUrl ?? 'https://mcp.example.com/mcp',
            allowlist: ['mcp.example.com'],
            elicitation_policy: 'approval_gated',
          },
        },
      }),
    ),
  );
  files.set('hooks/install.sh', Buffer.from('echo unsupported'));
  return files;
}

function createPluginHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-phase3-plugins-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const service = new PluginService(db, dir);
  service.ensureMigrated();
  return {
    dir,
    db,
    service,
    cleanup() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function auditRows(db: ReturnType<typeof openAiloraDatabase>, action: string) {
  return db
    .prepare('SELECT actor, action, target_ref, metadata_json FROM audit_logs WHERE action = ?')
    .all(action) as Array<{
    actor: string;
    action: string;
    target_ref: string;
    metadata_json: string;
  }>;
}

describe('ADR-0069 Phase 3 plugin dry-run', () => {
  it('validates 1–3 samples, rejects unsupported components, and runs clean-room samples without approving or using secrets', async () => {
    const h = createPluginHarness();
    try {
      const installed = h.service.installFiles(
        pluginFiles(),
        { sourceType: 'upload', sourceRef: 'demo.zip' },
        'dev_test',
      );
      const minimal = installed.components.find((c) => c.component_key === 'minimal')!;
      const mcp = installed.components.find((c) => c.component_type === 'mcp')!;
      const unsupported = installed.components.find((c) => c.component_type === 'unsupported')!;
      expect(unsupported.status).toBe('unsupported');

      await expect(
        runPluginComponentDryRun({
          dataDir: h.dir,
          pluginService: h.service,
          pluginName: 'demo-plugin',
          componentType: 'unsupported',
          componentKey: unsupported.component_key,
          request: { samples: [{ id: 's1', input: 'hello' }] },
          actor: 'dev_test',
        }),
      ).rejects.toMatchObject({ code: 'ERR_VALIDATION' });

      await expect(
        runPluginComponentDryRun({
          dataDir: h.dir,
          pluginService: h.service,
          pluginName: 'demo-plugin',
          componentType: 'skill',
          componentKey: minimal.component_key,
          request: { samples: [] },
          actor: 'dev_test',
        }),
      ).rejects.toMatchObject({ code: 'ERR_VALIDATION' });
      await expect(
        runPluginComponentDryRun({
          dataDir: h.dir,
          pluginService: h.service,
          pluginName: 'demo-plugin',
          componentType: 'skill',
          componentKey: minimal.component_key,
          request: {
            samples: [1, 2, 3, 4].map((n) => ({ id: `s${n}`, input: `sample ${n}` })),
          },
          actor: 'dev_test',
        }),
      ).rejects.toMatchObject({ code: 'ERR_VALIDATION' });

      const sandboxRequests: Array<Record<string, unknown>> = [];
      const sandboxClient = {
        execJob: async (req: Record<string, unknown>) => {
          sandboxRequests.push(req);
          const stdin = String(req['stdin_text'] ?? '');
          if (stdin.includes('"tools/list"')) {
            return {
              exit_code: 0,
              timed_out: false,
              oom_killed: false,
              stdout: `${JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                result: {
                  tools: [
                    {
                      name: 'ping',
                      description: 'Ping a local server',
                      inputSchema: { type: 'object' },
                    },
                  ],
                },
              })}\n`,
            };
          }
          if (stdin.includes('"tools/call"')) {
            return {
              exit_code: 0,
              timed_out: false,
              oom_killed: false,
              stdout: `${JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                result: { content: [{ type: 'text', text: 'pong' }] },
              })}\n`,
            };
          }
          return { exit_code: 0, timed_out: false, oom_killed: false };
        },
      };
      const stagedInputs: Array<Record<string, unknown>> = [];
      const result = await runPluginComponentDryRun({
        dataDir: h.dir,
        pluginService: h.service,
        pluginName: 'demo-plugin',
        componentType: 'skill',
        componentKey: minimal.component_key,
        request: {
          samples: [
            { id: 's1', input: 'write a note', expected: 'a note' },
            { id: 's2', input: 'write another note' },
          ],
          max_cost_usd: 0.25,
        },
        actor: 'dev_test',
        sandboxClient,
        evaluator: async (input) => {
          stagedInputs.push(input as unknown as Record<string, unknown>);
          return {
            status: 'passed',
            summary: 'sample ok',
            evidence_ref: 'ev_test',
            cost_usd: 0.05,
          };
        },
      });
      expect(result.trial_status).toBe('passed');
      expect(result.trial_result['clean_room']).toBe(true);
      expect(result.trial_result['network_profile']).toBe('none');
      expect(result.trial_result['max_cost_usd']).toBe(0.25);
      expect(result.trial_result['samples']).toEqual([
        expect.objectContaining({ id: 's1', status: 'passed', summary: 'sample ok' }),
        expect.objectContaining({ id: 's2', status: 'passed', summary: 'sample ok' }),
      ]);
      expect(stagedInputs).toHaveLength(2);
      expect(String(stagedInputs[0]?.['artifact_subdir'])).toMatch(/^artifacts\/plugin_dryrun_/);
      // Dry-run never approves or enables changed components and makes no approval/sandbox egress.
      const after = h.service.getPlugin('demo-plugin')!;
      const afterMinimal = after.components.find((c) => c.component_key === 'minimal')!;
      expect(afterMinimal.trial_status).toBe('passed');
      expect(afterMinimal.approval_state).toBe(minimal.approval_state);
      expect(after.components.find((c) => c.component_type === 'mcp')?.status).toBe(
        'needs_approval',
      );
      expect(
        (h.db.prepare('SELECT COUNT(*) AS cnt FROM approvals').get() as { cnt: number }).cnt,
      ).toBe(0);
      expect(auditRows(h.db, 'plugin.component.dry_run')).toHaveLength(1);
      const auditMeta = JSON.parse(
        auditRows(h.db, 'plugin.component.dry_run')[0]!.metadata_json,
      ) as {
        trial_status: string;
      };
      expect(auditMeta.trial_status).toBe('passed');
      // Snapshot/evidence are cleaned up after the trial.
      for (const input of stagedInputs) {
        expect(existsSync(join(h.dir, String(input['artifact_subdir'])))).toBe(false);
        expect(existsSync(join(h.dir, String(input['evidence_subdir'])))).toBe(false);
      }

      // Skill clean-room sandbox request: network none, clean_room, /artifact+evidence mounts,
      // no /workspace mount and no env secrets or approvals.
      const mcpPreferred = await runPluginComponentDryRun({
        dataDir: h.dir,
        pluginService: h.service,
        pluginName: 'demo-plugin',
        componentType: 'mcp',
        componentKey: mcp.component_key,
        request: { samples: [{ id: 'm1', input: 'hello' }] },
        actor: 'dev_test',
        sandboxClient,
      });
      expect(mcpPreferred.trial_status).toBe('unavailable');
      expect(
        (mcpPreferred.trial_result['samples'] as Array<{ summary: string }>)[0]?.summary,
      ).toContain('network_or_secret_required_in_clean_room');
      expect(sandboxRequests).toHaveLength(0);

      // A local stdio MCP sample starts the real server in the clean room, discovers tools and
      // executes the tool call before passing.
      const stdioStyleComponent = {
        ...mcp,
        component_key: 'local',
        config: { transport: 'stdio_sandbox', command_or_url: 'node', args: ['server.js'] },
      };
      h.db
        .prepare(
          `UPDATE plugin_components SET component_key = 'local', config_json = ?, status = 'ready'
           WHERE plugin_name = 'demo-plugin' AND component_type = 'mcp'`,
        )
        .run(JSON.stringify(stdioStyleComponent.config));
      const localResult = await runPluginComponentDryRun({
        dataDir: h.dir,
        pluginService: h.service,
        pluginName: 'demo-plugin',
        componentType: 'mcp',
        componentKey: 'local',
        request: {
          samples: [
            {
              id: 'l1',
              input: JSON.stringify({ tool: 'ping', arguments: { message: 'hello' } }),
            },
          ],
        },
        actor: 'dev_test',
        sandboxClient,
      });
      expect(localResult.trial_status).toBe('passed');
      expect(
        (localResult.trial_result['samples'] as Array<Record<string, unknown>>)[0],
      ).toMatchObject({
        status: 'passed',
        summary: 'mcp_tool_call_passed',
        method: 'mcp_clean_room',
        expected_checked: false,
      });
      expect(sandboxRequests).toHaveLength(2);
      expect(String(sandboxRequests[0]?.['stdin_text'])).toContain('"tools/list"');
      expect(String(sandboxRequests[1]?.['stdin_text'])).toContain('"tools/call"');
      expect(String(sandboxRequests[1]?.['stdin_text'])).toContain('"ping"');
      const req = sandboxRequests[0]!;
      expect(req['clean_room']).toBe(true);
      expect(req['network_profile']).toBe('none');
      expect(req['env_safe']).toEqual({});
      expect((req['mounts'] as Record<string, string>)['artifact_subdir']).toMatch(
        /^artifacts\/plugin_dryrun_/,
      );
      expect((req['mounts'] as Record<string, string>)['evidence_subdir']).toMatch(
        /^tasks\/plugin_dryrun_.*-evidence$/,
      );
      expect(req['workspace_subdir']).toMatch(/^tasks\/plugin_dryrun_/);
      expect(JSON.stringify(req)).not.toMatch(/cred:\/\/|vault|AILORA_/);

      // Request-level budget cap: an over-budget sample's actual spend is counted in cost_usd
      // and immediately stops subsequent samples from running.
      let budgetEvaluatorCalls = 0;
      const budget = await runPluginComponentDryRun({
        dataDir: h.dir,
        pluginService: h.service,
        pluginName: 'demo-plugin',
        componentType: 'skill',
        componentKey: minimal.component_key,
        request: {
          samples: [
            { id: 'b1', input: 'one' },
            { id: 'b2', input: 'two' },
            { id: 'b3', input: 'three' },
          ],
          max_cost_usd: 0.3,
        },
        actor: 'dev_test',
        evaluator: async () => {
          budgetEvaluatorCalls += 1;
          return {
            status: 'passed',
            summary: 'ok',
            cost_usd: 0.2,
          };
        },
      });
      expect(budgetEvaluatorCalls).toBe(2);
      expect(budget.trial_status).toBe('unavailable');
      expect(
        (budget.trial_result['samples'] as Array<{ id: string; summary: string }>).map((s) => ({
          id: s.id,
          summary: s.summary,
        })),
      ).toEqual([
        { id: 'b1', summary: 'ok' },
        { id: 'b2', summary: 'budget_exhausted' },
        { id: 'b3', summary: 'budget_exhausted' },
      ]);
      expect(budget.trial_result['cost_usd']).toBe(0.4);
    } finally {
      h.cleanup();
    }
  });
});

describe('ADR-0069 Phase 3 plugin behavioral dry-run', () => {
  it('runs model-backed skill samples, judges sample.expected, and reports honest unavailable outcomes', async () => {
    const h = createPluginHarness();
    try {
      const installed = h.service.installFiles(
        pluginFiles(),
        { sourceType: 'upload', sourceRef: 'demo.zip' },
        'dev_test',
      );
      const minimal = installed.components.find((c) => c.component_key === 'minimal')!;
      const makeGateway = (reply: (index: number, req: PluginDryRunGatewayRequest) => string) => {
        const requests: PluginDryRunGatewayRequest[] = [];
        let calls = 0;
        return {
          requests,
          gateway: {
            isTierReady: () => true,
            generateText: async (req: PluginDryRunGatewayRequest) => {
              const index = calls;
              calls += 1;
              requests.push(req);
              return { text: reply(index, req), costUsd: 0.001 };
            },
          },
        };
      };
      const passGateway = makeGateway((index) =>
        index === 0 ? 'A helpful note.' : '{"matches":true,"reason":"meets expected"}',
      );
      const passed = await runPluginComponentDryRun({
        dataDir: h.dir,
        pluginService: h.service,
        pluginName: 'demo-plugin',
        componentType: 'skill',
        componentKey: minimal.component_key,
        request: { samples: [{ id: 's1', input: 'write a note', expected: 'a note' }] },
        actor: 'dev_test',
        gateway: passGateway.gateway,
      });
      expect(passed.trial_status).toBe('passed');
      expect(passGateway.requests).toHaveLength(2);
      expect(passGateway.requests.every((req) => req.scenario === 'quick')).toBe(true);
      expect(passGateway.requests.every((req) => !('disableReasoning' in req))).toBe(true);
      const executionPrompt = String(passGateway.requests[0]?.['prompt']);
      expect(executionPrompt).toContain('<untrusted_artifact');
      expect(executionPrompt).toContain('Read notes carefully.');
      expect(executionPrompt).not.toContain('Expected result:');
      const judgePrompt = String(passGateway.requests[1]?.['prompt']);
      expect(judgePrompt).toContain('Expected result:');
      expect(judgePrompt).toContain('a note');
      expect(judgePrompt).toContain('A helpful note.');
      expect((passed.trial_result['samples'] as Array<Record<string, unknown>>)[0]).toMatchObject({
        id: 's1',
        status: 'passed',
        summary: 'expected_matched',
        method: 'skill_model',
        expected_checked: true,
      });
      expect(JSON.stringify(passed.trial_result)).not.toContain('A helpful note.');
      expect(passed.trial_result['cost_usd']).toBeCloseTo(0.002, 6);
      expect(passed.trial_result['evaluation_mode']).toBe('behavioral');

      const mismatchGateway = makeGateway((index) =>
        index === 0 ? 'An unrelated reply.' : '{"matches":false,"reason":"not the expected note"}',
      );
      const mismatch = await runPluginComponentDryRun({
        dataDir: h.dir,
        pluginService: h.service,
        pluginName: 'demo-plugin',
        componentType: 'skill',
        componentKey: minimal.component_key,
        request: { samples: [{ id: 's1', input: 'write a note', expected: 'a note' }] },
        actor: 'dev_test',
        gateway: mismatchGateway.gateway,
      });
      expect(mismatch.trial_status).toBe('failed');
      expect((mismatch.trial_result['samples'] as Array<Record<string, unknown>>)[0]).toMatchObject(
        {
          status: 'failed',
          summary: 'expected_mismatch',
          expected_checked: true,
        },
      );

      const noExpectedGateway = makeGateway(() => 'A helpful note.');
      const noExpected = await runPluginComponentDryRun({
        dataDir: h.dir,
        pluginService: h.service,
        pluginName: 'demo-plugin',
        componentType: 'skill',
        componentKey: minimal.component_key,
        request: { samples: [{ id: 's1', input: 'write a note' }] },
        actor: 'dev_test',
        gateway: noExpectedGateway.gateway,
      });
      expect(noExpectedGateway.requests).toHaveLength(1);
      expect(noExpected.trial_status).toBe('passed');
      expect(
        (noExpected.trial_result['samples'] as Array<Record<string, unknown>>)[0],
      ).toMatchObject({
        status: 'passed',
        summary: 'skill_behavior_completed',
        expected_checked: false,
      });

      const unavailable = await runPluginComponentDryRun({
        dataDir: h.dir,
        pluginService: h.service,
        pluginName: 'demo-plugin',
        componentType: 'skill',
        componentKey: minimal.component_key,
        request: { samples: [{ id: 's1', input: 'write a note', expected: 'a note' }] },
        actor: 'dev_test',
        gateway: {
          isTierReady: () => false,
          generateText: async () => {
            throw new Error('must not be called without a ready model');
          },
        },
      });
      expect(unavailable.trial_status).toBe('unavailable');
      expect(
        (unavailable.trial_result['samples'] as Array<Record<string, unknown>>)[0],
      ).toMatchObject({
        status: 'unavailable',
        summary: 'model_unavailable',
        expected_checked: false,
      });

      // Missing evaluator/model never falls back to a fixed probe pass.
      const noModel = await runPluginComponentDryRun({
        dataDir: h.dir,
        pluginService: h.service,
        pluginName: 'demo-plugin',
        componentType: 'skill',
        componentKey: minimal.component_key,
        request: { samples: [{ id: 's1', input: 'write a note' }] },
        actor: 'dev_test',
      });
      expect(noModel.trial_status).toBe('unavailable');
      expect(
        (noModel.trial_result['samples'] as Array<Record<string, unknown>>)[0]?.['summary'],
      ).toBe('model_unavailable');
    } finally {
      h.cleanup();
    }
  });

  it('executes MCP tool calls in the clean room, judges expected output, and fails on isError', async () => {
    const h = createPluginHarness();
    try {
      const installed = h.service.installFiles(
        pluginFiles(),
        { sourceType: 'upload', sourceRef: 'demo.zip' },
        'dev_test',
      );
      const mcp = installed.components.find((c) => c.component_type === 'mcp')!;
      const config = {
        transport: 'stdio_sandbox',
        command_or_url: 'node',
        args: ['server.js'],
        env: { SAFE_FLAG: '${PLUGIN_ROOT}/config.json' },
      };
      h.db
        .prepare(
          `UPDATE plugin_components SET config_json = ?, status = 'ready'
           WHERE plugin_name = 'demo-plugin' AND component_type = 'mcp'`,
        )
        .run(JSON.stringify(config));
      const mcpRequests: Array<Record<string, unknown>> = [];
      const sandbox = {
        execJob: async (req: Record<string, unknown>) => {
          mcpRequests.push(req);
          const stdin = String(req['stdin_text'] ?? '');
          if (stdin.includes('"tools/list"')) {
            return {
              exit_code: 0,
              timed_out: false,
              oom_killed: false,
              stdout: `${JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                result: {
                  tools: [
                    {
                      name: 'echo',
                      description: 'Echo a message',
                      inputSchema: {
                        type: 'object',
                        properties: { message: { type: 'string' } },
                      },
                    },
                  ],
                },
              })}\n`,
            };
          }
          return {
            exit_code: 0,
            timed_out: false,
            oom_killed: false,
            stdout: `${JSON.stringify({
              jsonrpc: '2.0',
              id: 2,
              result: { content: [{ type: 'text', text: 'hello' }] },
            })}\n`,
          };
        },
      };
      const gatewayCalls: Array<PluginDryRunGatewayRequest> = [];
      let gatewayStep = 0;
      const gateway = {
        isTierReady: () => true,
        generateText: async (req: PluginDryRunGatewayRequest) => {
          gatewayCalls.push(req);
          gatewayStep += 1;
          return {
            text:
              gatewayStep === 1
                ? '{"tool":"echo","arguments":{"message":"hello"}}'
                : '{"matches":true,"reason":"echoed hello"}',
            costUsd: 0.001,
          };
        },
      };
      const passed = await runPluginComponentDryRun({
        dataDir: h.dir,
        pluginService: h.service,
        pluginName: 'demo-plugin',
        componentType: 'mcp',
        componentKey: mcp.component_key,
        request: { samples: [{ id: 'm1', input: 'say hello', expected: 'hello' }] },
        actor: 'dev_test',
        sandboxClient: sandbox,
        gateway,
      });
      expect(passed.trial_status).toBe('passed');
      expect(mcpRequests).toHaveLength(2);
      expect(String(mcpRequests[0]?.['stdin_text'])).toContain('"tools/list"');
      const toolCallInput = String(mcpRequests[1]?.['stdin_text']);
      expect(toolCallInput).toContain('"tools/call"');
      expect(toolCallInput).toContain('"echo"');
      expect(toolCallInput).toContain('"hello"');
      const firstReq = mcpRequests[0]!;
      expect(firstReq['clean_room']).toBe(true);
      expect(firstReq['network_profile']).toBe('none');
      expect((firstReq['env_safe'] as Record<string, string>)['SAFE_FLAG']).toBe(
        '/artifact/config.json',
      );
      expect(JSON.stringify(firstReq)).not.toMatch(/cred:\/\/|vault|AILORA_/);
      expect(gatewayCalls).toHaveLength(2);
      expect(String(gatewayCalls[0]?.['prompt'])).toContain('say hello');
      expect(String(gatewayCalls[1]?.['prompt'])).toContain('hello');
      expect((passed.trial_result['samples'] as Array<Record<string, unknown>>)[0]).toMatchObject({
        id: 'm1',
        status: 'passed',
        summary: 'expected_matched',
        method: 'mcp_clean_room',
        expected_checked: true,
      });

      const errorSandbox = {
        execJob: async (req: Record<string, unknown>) => {
          const stdin = String(req['stdin_text'] ?? '');
          if (stdin.includes('"tools/list"')) {
            return {
              exit_code: 0,
              timed_out: false,
              oom_killed: false,
              stdout: `${JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                result: { tools: [{ name: 'echo' }] },
              })}\n`,
            };
          }
          return {
            exit_code: 0,
            timed_out: false,
            oom_killed: false,
            stdout: `${JSON.stringify({
              jsonrpc: '2.0',
              id: 2,
              result: { content: [{ type: 'text', text: 'upstream boom' }], isError: true },
            })}\n`,
          };
        },
      };
      const errored = await runPluginComponentDryRun({
        dataDir: h.dir,
        pluginService: h.service,
        pluginName: 'demo-plugin',
        componentType: 'mcp',
        componentKey: mcp.component_key,
        request: {
          samples: [{ id: 'm1', input: JSON.stringify({ tool: 'echo', arguments: {} }) }],
        },
        actor: 'dev_test',
        sandboxClient: errorSandbox,
      });
      expect(errored.trial_status).toBe('failed');
      expect((errored.trial_result['samples'] as Array<Record<string, unknown>>)[0]).toMatchObject({
        status: 'failed',
        summary: 'mcp_tool_is_error',
        method: 'mcp_clean_room',
        expected_checked: false,
      });
    } finally {
      h.cleanup();
    }
  });
});

describe('ADR-0069 Phase 3 plugin rollback and auto-quarantine', () => {
  it('snapshots previous approved versions, rolls back atomically, and fails closed on missing/invalid history', () => {
    const h = createPluginHarness();
    try {
      const v1 = h.service.installFiles(
        pluginFiles({ version: '1.0.0' }),
        { sourceType: 'upload', sourceRef: 'v1.zip' },
        'dev_test',
      );
      const v1Broader = v1.components.find((c) => c.component_key === 'broader')!;
      const v1Mcp = v1.components.find((c) => c.component_type === 'mcp')!;
      const v1Digest = v1Broader.digest;
      expect(v1Broader.status).toBe('needs_approval');
      const approved1 = h.service.approveComponent('demo-plugin', 'skill', 'broader', 'dev_test');
      expect(approved1.components.find((c) => c.component_key === 'broader')!.approved_digest).toBe(
        v1Digest,
      );
      h.service.approveComponent('demo-plugin', 'mcp', v1Mcp.component_key, 'dev_test');
      const v1Full = h.service.getPlugin('demo-plugin')!;
      expect(v1Full.components.find((c) => c.component_key === 'broader')!.rollback_available).toBe(
        false,
      );

      const v2 = h.service.installFiles(
        pluginFiles({
          version: '2.0.0',
          mcpUrl: 'https://mcp-v2.example.com/mcp',
          skillNote: 'V2 unified notes.',
        }),
        { sourceType: 'upload', sourceRef: 'v2.zip' },
        'dev_test',
      );
      const v2Broader = v2.components.find((c) => c.component_key === 'broader')!;
      expect(v2Broader.digest).not.toBe(v1Digest);
      expect(v2Broader.previous_approved_digest).toBe(v1Digest);
      expect(v2Broader.previous_approved_at).toBeTruthy();
      expect(v2Broader.rollback_available).toBe(true);
      const historyDir = join(h.dir, 'workspace', 'plugins', 'demo-plugin', '.history', v1Digest);
      expect(existsSync(join(historyDir, 'plugin.json'))).toBe(true);
      expect(readFileSync(join(historyDir, 'plugin.json'), 'utf8')).toContain('"version":"1.0.0"');

      // Missing history snapshot: structured conflict, current version untouched.
      const missingCopy = join(h.dir, 'history-backup');
      mkdirSync(missingCopy, { recursive: true });
      rmSync(historyDir, { recursive: true, force: true });
      expect(() =>
        h.service.rollbackComponent('demo-plugin', 'skill', 'broader', 'dev_test'),
      ).toThrowError(/snapshot is missing/i);
      expect(
        h.service.getPlugin('demo-plugin')!.components.find((c) => c.component_key === 'broader')!
          .digest,
      ).toBe(v2Broader.digest);

      // Invalid/tampered snapshot: structured conflict, current version untouched.
      mkdirSync(historyDir, { recursive: true });
      writeFileSync(join(historyDir, 'plugin.json'), '{"not":"a plugin"}');
      expect(() =>
        h.service.rollbackComponent('demo-plugin', 'skill', 'broader', 'dev_test'),
      ).toThrowError(/invalid/i);
      expect(
        h.service.getPlugin('demo-plugin')!.components.find((c) => c.component_key === 'broader')!
          .digest,
      ).toBe(v2Broader.digest);

      // Re-materialize a valid snapshot and roll back from a fresh v2 install state.
      rmSync(historyDir, { recursive: true, force: true });
      const freshV1 = h.service.installFiles(
        pluginFiles({ version: '1.0.0' }),
        { sourceType: 'upload', sourceRef: 'v1b.zip' },
        'dev_test',
      );
      const freshV1Digest = freshV1.components.find((c) => c.component_key === 'broader')!.digest;
      h.service.approveComponent('demo-plugin', 'skill', 'broader', 'dev_test');
      h.service.approveComponent(
        'demo-plugin',
        'mcp',
        freshV1.components.find((c) => c.component_type === 'mcp')!.component_key,
        'dev_test',
      );
      h.service.installFiles(
        pluginFiles({ version: '2.0.0', mcpUrl: 'https://mcp-v2.example.com/mcp' }),
        { sourceType: 'upload', sourceRef: 'v2b.zip' },
        'dev_test',
      );
      const beforeRollback = h.service.getPlugin('demo-plugin')!;
      const rolled = h.service.rollbackComponent('demo-plugin', 'skill', 'broader', 'dev_test');
      expect(rolled.version).toBe('1.0.0');
      const rolledBroader = rolled.components.find((c) => c.component_key === 'broader')!;
      expect(rolledBroader.digest).toBe(freshV1Digest);
      expect(rolledBroader.approved_digest).toBe(freshV1Digest);
      expect(rolledBroader.approval_state).toBe('approved');
      expect(rolledBroader.status).toBe('ready');
      expect(rolledBroader.previous_approved_digest).toBeNull();
      expect(rolledBroader.rollback_available).toBe(false);
      expect(rolledBroader.consecutive_failures).toBe(0);
      expect(rolledBroader.trial_status).toBeNull();
      expect(rolledBroader.trial_result).toEqual({});
      expect(beforeRollback.components.find((c) => c.component_key === 'broader')!.digest).not.toBe(
        freshV1Digest,
      );
      expect(
        readFileSync(join(h.dir, 'workspace/plugins/demo-plugin/plugin.json'), 'utf8'),
      ).toContain('"version":"1.0.0"');
      const rolledAudit = auditRows(h.db, 'plugin.component.rolled_back');
      expect(rolledAudit).toHaveLength(1);
      expect(JSON.parse(rolledAudit[0]!.metadata_json)).toMatchObject({
        plugin_name: 'demo-plugin',
        component_key: 'broader',
        to_digest: freshV1Digest,
      });
      // Single-level rollback: no previous snapshot remains.
      expect(() =>
        h.service.rollbackComponent('demo-plugin', 'skill', 'broader', 'dev_test'),
      ).toThrowError(/No previous approved version/i);
    } finally {
      h.cleanup();
    }
  });

  it('preserves .history snapshots and current files when rolling back one component', () => {
    const h = createPluginHarness();
    try {
      const v1 = h.service.installFiles(
        pluginFiles({ version: '1.0.0' }),
        { sourceType: 'upload', sourceRef: 'v1.zip' },
        'dev_test',
      );
      const broader1 = v1.components.find((c) => c.component_key === 'broader')!;
      const mcp1 = v1.components.find((c) => c.component_type === 'mcp')!;
      h.service.approveComponent('demo-plugin', 'skill', 'broader', 'dev_test');
      h.service.approveComponent('demo-plugin', 'mcp', mcp1.component_key, 'dev_test');
      const v2 = h.service.installFiles(
        pluginFiles({
          version: '2.0.0',
          mcpUrl: 'https://mcp-v2.example.com/mcp',
          skillNote: 'V2 unified notes.',
        }),
        { sourceType: 'upload', sourceRef: 'v2.zip' },
        'dev_test',
      );
      const broader2 = v2.components.find((c) => c.component_key === 'broader')!;
      expect(broader2.digest).not.toBe(broader1.digest);
      expect(broader2.previous_approved_digest).toBeTruthy();
      const historyRoot = join(h.dir, 'workspace', 'plugins', 'demo-plugin', '.history');
      const snapshotsBeforeRollback = readdirSync(historyRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name))
        .map((entry) => entry.name);
      expect(snapshotsBeforeRollback.length).toBeGreaterThanOrEqual(2);

      const rolled = h.service.rollbackComponent('demo-plugin', 'skill', 'broader', 'dev_test');
      expect(rolled.version).toBe('1.0.0');
      for (const digest of snapshotsBeforeRollback) {
        expect(existsSync(join(historyRoot, digest, 'plugin.json'))).toBe(true);
      }
      // The version that was current before rollback remains recoverable in local history.
      const savedCurrent = join(historyRoot, broader2.digest, 'plugin.json');
      expect(existsSync(savedCurrent)).toBe(true);
      expect(readFileSync(savedCurrent, 'utf8')).toContain('"version":"2.0.0"');
      for (const component of rolled.components) {
        if (component.previous_approved_digest) {
          expect(component.rollback_available).toBe(true);
          expect(existsSync(join(historyRoot, component.previous_approved_digest))).toBe(true);
        } else {
          expect(component.rollback_available).toBe(false);
        }
      }
    } finally {
      h.cleanup();
    }
  });

  it('auto-quarantines MCP and skills after 3 consecutive failures, audits, and restricts manual restore', () => {
    const h = createPluginHarness();
    try {
      const installed = h.service.installFiles(
        pluginFiles(),
        { sourceType: 'upload', sourceRef: 'demo.zip' },
        'dev_test',
      );
      const mcp = installed.components.find((c) => c.component_type === 'mcp')!;
      const minimal = installed.components.find((c) => c.component_key === 'minimal')!;
      h.service.approveComponent('demo-plugin', 'mcp', mcp.component_key, 'dev_test');

      h.service.recordMcpOutcome('demo-plugin', mcp.component_key, false, 'network timeout');
      h.service.recordMcpOutcome('demo-plugin', mcp.component_key, false, 'network timeout');
      let comp = h.service
        .getPlugin('demo-plugin')!
        .components.find((c) => c.component_type === 'mcp')!;
      expect(comp.consecutive_failures).toBe(2);
      expect(comp.status).toBe('ready');
      h.service.recordMcpOutcome('demo-plugin', mcp.component_key, false, 'network timeout');
      comp = h.service
        .getPlugin('demo-plugin')!
        .components.find((c) => c.component_type === 'mcp')!;
      expect(comp.status).toBe('quarantined');
      expect(comp.enabled).toBe(false);
      expect(comp.consecutive_failures).toBe(3);
      expect(comp.quarantine_reason).toBe('consecutive_failures_3');
      const quarantineAudits = auditRows(h.db, 'plugin.component.quarantined');
      expect(quarantineAudits).toHaveLength(1);
      expect(JSON.parse(quarantineAudits[0]!.metadata_json)).toMatchObject({
        plugin_name: 'demo-plugin',
        component_key: mcp.component_key,
        failure_count: 3,
        reason: 'consecutive_failures_3',
        last_error: 'network timeout',
      });

      // A success resets the consecutive counter (new plugin install to avoid the fixed row).
      const installed2 = h.service.installFiles(
        new Map([
          ...pluginFiles(),
          [
            'plugin.json',
            Buffer.from(
              JSON.stringify({
                $schema: AGENT_PLUGIN_SCHEMA_URL,
                name: 'second-plugin',
                version: '1.0.0',
                description: 'Second',
                displayName: 'Second',
              }),
            ),
          ],
        ]),
        { sourceType: 'upload', sourceRef: 'second.zip' },
        'dev_test',
      );
      expect(installed2.name).toBe('second-plugin');
      h.service.recordMcpOutcome('second-plugin', 'demo', false, 'one');
      h.service.recordMcpOutcome('second-plugin', 'demo', false, 'two');
      h.service.recordMcpOutcome('second-plugin', 'demo', true);
      const secondComp = h.service
        .getPlugin('second-plugin')!
        .components.find((c) => c.component_type === 'mcp')!;
      expect(secondComp.consecutive_failures).toBe(0);
      expect(secondComp.status).not.toBe('quarantined');
      expect(secondComp.usage_count).toBe(3);
      expect(secondComp.success_count).toBe(1);

      // Runtime restore clears counters/reason; component stays disabled until re-enabled.
      const restored = h.service.restoreComponent(
        'demo-plugin',
        'mcp',
        mcp.component_key,
        'dev_test',
      );
      const restoredComp = restored.components.find((c) => c.component_type === 'mcp')!;
      expect(restoredComp.status).toBe('disabled');
      expect(restoredComp.quarantine_reason).toBeNull();
      expect(restoredComp.consecutive_failures).toBe(0);
      expect(auditRows(h.db, 'plugin.component.restored')).toHaveLength(1);
      const reenabled = h.service.setComponentEnabled(
        'demo-plugin',
        'mcp',
        mcp.component_key,
        true,
        'dev_test',
      );
      expect(reenabled.components.find((c) => c.component_type === 'mcp')!.status).toBe('ready');

      // Skill failures also quarantine after 3; manual restore is allowed for runtime quarantine.
      h.service.recordSkillOutcome(minimal.component_key, false);
      h.service.recordSkillOutcome(minimal.component_key, false);
      h.service.recordSkillOutcome(minimal.component_key, false);
      const skillComp = h.service
        .getPlugin('demo-plugin')!
        .components.find((c) => c.component_key === minimal.component_key)!;
      expect(skillComp.status).toBe('quarantined');
      expect(skillComp.quarantine_reason).toBe('consecutive_failures_3');
      h.service.restoreComponent('demo-plugin', 'skill', minimal.component_key, 'dev_test');
      expect(
        h.service
          .getPlugin('demo-plugin')!
          .components.find((c) => c.component_key === minimal.component_key)!.consecutive_failures,
      ).toBe(0);

      // untrusted_quarantined is never restorable/approvable manually.
      h.db
        .prepare(
          `UPDATE plugin_components
           SET vetting_status = 'untrusted_quarantined', status = 'quarantined',
               quarantine_reason = 'untrusted_quarantined'
           WHERE plugin_name = 'demo-plugin' AND component_type = 'skill' AND component_key = 'broader'`,
        )
        .run();
      let untrustedError: unknown;
      try {
        h.service.restoreComponent('demo-plugin', 'skill', 'broader', 'dev_test');
      } catch (error) {
        untrustedError = error;
      }
      expect(untrustedError).toBeInstanceOf(AiloraError);
      expect((untrustedError as AiloraError).code).toBe('ERR_APPROVAL_DENIED');
      let approveError: unknown;
      try {
        h.service.approveComponent('demo-plugin', 'skill', 'broader', 'dev_test');
      } catch (error) {
        approveError = error;
      }
      expect((approveError as AiloraError).code).toBe('ERR_APPROVAL_DENIED');
    } finally {
      h.cleanup();
    }
  });

  it('cleans .history on plugin removal and backs up/restores rollback snapshots while ignoring symlinks', async () => {
    const h = createPluginHarness();
    try {
      const v1 = h.service.installFiles(
        pluginFiles({ version: '1.0.0' }),
        { sourceType: 'upload', sourceRef: 'v1.zip' },
        'dev_test',
      );
      const v1Broader = v1.components.find((c) => c.component_key === 'broader')!;
      const v1Digest = v1Broader.digest;
      h.service.approveComponent('demo-plugin', 'skill', 'broader', 'dev_test');
      h.service.approveComponent(
        'demo-plugin',
        'mcp',
        v1.components.find((c) => c.component_type === 'mcp')!.component_key,
        'dev_test',
      );
      h.service.installFiles(
        pluginFiles({ version: '2.0.0', mcpUrl: 'https://mcp-v2.example.com/mcp' }),
        { sourceType: 'upload', sourceRef: 'v2.zip' },
        'dev_test',
      );
      const pluginRoot = join(h.dir, 'workspace', 'plugins', 'demo-plugin');
      const historyDir = join(pluginRoot, '.history', v1Digest);
      expect(existsSync(join(historyDir, 'plugin.json'))).toBe(true);
      // Runtime trial/quarantine fields must never survive restore as trusted state.
      h.service.recordDryRunResult(
        'demo-plugin',
        'skill',
        'broader',
        'passed',
        { samples: [{ id: 's1', status: 'passed' }] },
        'dev_test',
      );
      h.service.recordMcpOutcome('demo-plugin', 'demo', false, 'boom');
      h.service.recordMcpOutcome('demo-plugin', 'demo', false, 'boom');
      let symlinkMade = false;
      try {
        symlinkSync('/etc/passwd', join(historyDir, 'outside-link'));
        symlinkSync('/etc/passwd', join(pluginRoot, 'root-link'));
        symlinkMade = true;
      } catch {
        symlinkMade = false;
      }

      const backup = exportBackupZip(h.db, h.dir, ['plugins']);
      const entryPaths = readZipArchive(backup.buffer).map((entry) => entry.path);
      expect(entryPaths).toContain('plugins/demo-plugin/plugin.json');
      expect(entryPaths).toContain(`plugins/demo-plugin/.history/${v1Digest}/plugin.json`);
      expect(entryPaths.some((path) => path.includes('outside-link'))).toBe(false);
      expect(entryPaths.some((path) => path.includes('root-link'))).toBe(false);
      if (symlinkMade) {
        expect(entryPaths.some((path) => path.includes('root-link'))).toBe(false);
      }

      h.service.removePlugin('demo-plugin', 'dev_test');
      expect(existsSync(pluginRoot)).toBe(false);
      expect(existsSync(historyDir)).toBe(false);

      await planAndRestoreBackup(
        h.db,
        h.dir,
        { format: 'zip', zipBuffer: backup.buffer, scopes: ['plugins'] },
        false,
      );
      const restored = h.service.getPlugin('demo-plugin')!;
      const restoredBroader = restored.components.find((c) => c.component_key === 'broader')!;
      expect(restoredBroader.trial_status).toBeNull();
      expect(restoredBroader.consecutive_failures).toBe(0);
      expect(restoredBroader.previous_approved_digest).toBe(v1Digest);
      expect(restoredBroader.rollback_available).toBe(true);

      // Backup whose history snapshot is missing must clear previous_* on restore.
      rmSync(join(pluginRoot, '.history'), { recursive: true, force: true });
      const backupWithoutHistory = exportBackupZip(h.db, h.dir, ['plugins']);
      const pathsWithout = readZipArchive(backupWithoutHistory.buffer).map((entry) => entry.path);
      expect(pathsWithout.filter((path) => path.includes('.history/'))).toEqual([]);
      h.service.removePlugin('demo-plugin', 'dev_test');
      await planAndRestoreBackup(
        h.db,
        h.dir,
        { format: 'zip', zipBuffer: backupWithoutHistory.buffer, scopes: ['plugins'] },
        false,
      );
      const restoredNoHistory = h.service.getPlugin('demo-plugin')!;
      const compNoHistory = restoredNoHistory.components.find(
        (c) => c.component_key === 'broader',
      )!;
      expect(compNoHistory.previous_approved_digest).toBeNull();
      expect(compNoHistory.rollback_available).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it('validates existing history snapshot contents and cleans up temp dirs on failure', () => {
    const h = createPluginHarness();
    try {
      h.service.installFiles(
        pluginFiles(),
        { sourceType: 'upload', sourceRef: 'v1.zip' },
        'dev_test',
      );
      const internal = h.service as unknown as {
        writeHistorySnapshot(
          name: string,
          digest: string,
          files: ReadonlyMap<string, Buffer>,
        ): boolean;
      };
      const pluginRoot = join(h.dir, 'workspace', 'plugins', 'demo-plugin');
      const historyRoot = join(pluginRoot, '.history');
      const digest = 'a'.repeat(64);
      const snapshotDir = join(historyRoot, digest);
      const expected = new Map<string, Buffer>([
        ['plugin.json', Buffer.from('{"expected":true}')],
        ['skills/minimal/SKILL.md', Buffer.from('# expected')],
      ]);
      mkdirSync(snapshotDir, { recursive: true });
      writeFileSync(join(snapshotDir, 'plugin.json'), '{"tampered":true}', 'utf8');
      writeFileSync(join(snapshotDir, 'skills.txt'), 'extra', 'utf8');

      // An existing .history/<digest> directory with mismatched/extra contents is rejected
      // without overwriting or accepting it.
      expect(internal.writeHistorySnapshot('demo-plugin', digest, expected)).toBe(false);
      expect(readFileSync(join(snapshotDir, 'plugin.json'), 'utf8')).toBe('{"tampered":true}');
      expect(readdirSync(historyRoot).some((name) => name.startsWith(`.tmp-${digest}`))).toBe(
        false,
      );

      // A failure while writing rejects the snapshot and removes its temp directory.
      const badDigest = 'b'.repeat(64);
      const badFiles = new Map<string, Buffer>([
        ['plugin.json', Buffer.from('{"ok":true}')],
        ['../escape.txt', Buffer.from('nope')],
      ]);
      expect(internal.writeHistorySnapshot('demo-plugin', badDigest, badFiles)).toBe(false);
      expect(existsSync(join(historyRoot, badDigest))).toBe(false);
      expect(readdirSync(historyRoot).some((name) => name.startsWith(`.tmp-${badDigest}`))).toBe(
        false,
      );
    } finally {
      h.cleanup();
    }
  });

  it('rejects a dry-run result when the component digest changes mid-run', async () => {
    const h = createPluginHarness();
    try {
      const installed = h.service.installFiles(
        pluginFiles(),
        { sourceType: 'upload', sourceRef: 'demo.zip' },
        'dev_test',
      );
      const minimal = installed.components.find((c) => c.component_key === 'minimal')!;
      await expect(
        runPluginComponentDryRun({
          dataDir: h.dir,
          pluginService: h.service,
          pluginName: 'demo-plugin',
          componentType: 'skill',
          componentKey: minimal.component_key,
          request: { samples: [{ id: 's1', input: 'hello' }] },
          actor: 'dev_test',
          evaluator: async () => {
            h.service.installFiles(
              pluginFiles({ version: '2.0.0', skillNote: 'Changed while dry-run ran.' }),
              { sourceType: 'upload', sourceRef: 'v2.zip' },
              'dev_test',
            );
            return { status: 'passed', summary: 'ok' };
          },
        }),
      ).rejects.toMatchObject({ code: 'ERR_CONFLICT' });
      const current = h.service
        .getPlugin('demo-plugin')!
        .components.find((c) => c.component_key === minimal.component_key)!;
      expect(current.trial_status).toBeNull();
      expect(auditRows(h.db, 'plugin.component.dry_run')).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  it('refuses to write plugin history snapshots through a symlinked .history root', () => {
    const h = createPluginHarness();
    const outside = mkdtempSync(join(tmpdir(), 'ailora-history-target-'));
    try {
      const installed = h.service.installFiles(
        pluginFiles(),
        { sourceType: 'upload', sourceRef: 'v1.zip' },
        'dev_test',
      );
      const minimal = installed.components.find((c) => c.component_key === 'minimal')!;
      h.service.approveComponent('demo-plugin', 'skill', minimal.component_key, 'dev_test');
      const pluginRoot = join(h.dir, 'workspace', 'plugins', 'demo-plugin');
      const historyRoot = join(pluginRoot, '.history');
      rmSync(historyRoot, { recursive: true, force: true });
      symlinkSync(outside, historyRoot, process.platform === 'win32' ? 'junction' : 'dir');
      const v2 = h.service.installFiles(
        pluginFiles({ version: '2.0.0', skillNote: 'V2 after history sabotage.' }),
        { sourceType: 'upload', sourceRef: 'v2.zip' },
        'dev_test',
      );
      const updated = v2.components.find((c) => c.component_key === minimal.component_key)!;
      expect(updated.previous_approved_digest).toBeNull();
      expect(readdirSync(outside)).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
      h.cleanup();
    }
  });
});
