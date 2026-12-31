import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SANDBOX_IMAGE,
  SANDBOX_SKILLS_ENV_VAR,
  SANDBOX_SKILLS_MOUNT_ROOT,
} from '@ailora/protocol';
import { ApprovalGate, ConnectorPolicyStore, PreapprovalStore } from '../approval/index.js';
import { LocalWorkspaceExecClient } from '../capabilities/local-exec-client.js';
import {
  buildBwrapReadOnlySkillMountArgs,
  buildOsSandboxRuntimeConfig,
  injectBwrapReadOnlyBinds,
  wrapSpawnSpecWithOsSandbox,
} from '../capabilities/os-sandbox.js';
import { fetchSkillFromGitRepo, fetchSkillFromHttpsUrl } from '../capabilities/plugin-fetch.js';
import {
  SKILL_DIR_LIMITS,
  computeDirectoryTreeSha256,
  computeDirectoryTreeSha256FromDisk,
  parseAgentSkillFrontmatter,
  parsePluginFiles,
  readPluginDirectoryToFiles,
} from '../config/plugin-format.js';
import { createZipArchive } from '../config/zip.js';
import { McpServerStore, PluginService, openAiloraDatabase, runMigrations } from '../db/index.js';
import {
  AuthAndPairingService,
  MainTurnRouter,
  RealtimeWsHub,
  createInteractionApp,
} from '../interaction/index.js';
import {
  AILORA_SELF_KNOWLEDGE_CONTRACT,
  buildLiveWorkspaceSnapshot,
  loadTurnAgentContext,
} from '../interaction/agent-core.js';
import { serializeMainToolDefinitionsForBudget } from '../interaction/tool-budget.js';
import { createInteractionAgentTools } from '../interaction/tools.js';
import { ModelGateway } from '../llm/index.js';
import { RunStore } from '../orchestrator/index.js';
import {
  AttentionGate,
  IdentityAndMarkdownProjector,
  MemorySteward,
  estimateTextTokens,
} from '../steward/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';
import { createWorkerToolsContext } from '../worker/tools/context.js';
import { createSandboxTools } from '../worker/tools/sandbox-tools.js';
import { createSkillTools } from '../worker/tools/skill-tools.js';
import type { WorkerToolsSessionState } from '../worker/tools/skill-scope.js';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function createTempHarness(options?: {
  readonly mcpTest?: Parameters<typeof createInteractionApp>[0]['mcpTest'];
}) {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-adr0122-ws-c-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const db = openAiloraDatabase({ dbPath: join(dir, 'ailora.db') });
  runMigrations(db);
  cleanups.push(() => db.close());

  const vault = new SealedVault(join(dir, 'vault', 'vault.enc'), new SecretRedactor());
  vault.create('adr0122-test-master-key-0123456789');
  vault.setSecret('cred://openai', 'sk-adr0122-test');
  const gateway = new ModelGateway({
    db,
    vault,
    catalog: {
      balanced: [
        {
          provider: 'openai',
          modelId: 'chat-mock',
          credentialHandle: 'cred://openai',
          inputCostPer1M: 0.5,
          outputCostPer1M: 1.0,
        },
      ],
      fast_cheap: [
        {
          provider: 'openai',
          modelId: 'mini-mock',
          credentialHandle: 'cred://openai',
          inputCostPer1M: 0.1,
          outputCostPer1M: 0.2,
        },
      ],
    },
    resolveLanguageModel: () =>
      new MockLanguageModelV4({
        doGenerate: async () => ({
          content: [{ type: 'text', text: 'ok' }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 5, text: 5, reasoning: 0 },
          },
          warnings: [],
        }),
        doStream: async () => {
          throw new Error('unused');
        },
      }),
  });
  const auth = new AuthAndPairingService(db);
  const wsHub = new RealtimeWsHub(db);
  const runStore = new RunStore(db);
  const approvalGate = new ApprovalGate(db);
  const preapprovalStore = new PreapprovalStore(db);
  const connectorPolicy = new ConnectorPolicyStore(db);
  const steward = new MemorySteward(db, gateway);
  const projector = new IdentityAndMarkdownProjector(db, steward);
  projector.syncIdentityDocs();
  const attentionGate = new AttentionGate(db, { dataDir: dir });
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
    approvalGate,
    steward,
    projector,
    attentionGate,
    gateway,
    dataDir: dir,
    connectorPolicy,
    preapprovalStore,
    ...(options?.mcpTest ? { mcpTest: options.mcpTest } : {}),
  });

  const device = auth.issueDeviceCredentials({
    name: 'WS-C Test Device',
    platform: 'web',
  });
  const authHeaders = {
    Authorization: `Bearer ${device.deviceToken}`,
    'content-type': 'application/json',
  };

  return {
    dir,
    db,
    vault,
    gateway,
    runStore,
    approvalGate,
    preapprovalStore,
    connectorPolicy,
    steward,
    wsHub,
    app,
    authHeaders,
  };
}

function makeAgentSkillFiles(input?: {
  readonly name?: string;
  readonly description?: string;
  readonly allowedTools?: string;
  readonly egressDomains?: readonly string[];
  readonly scriptContent?: string;
}): Map<string, Buffer> {
  const name = input?.name ?? 'csv-analyzer';
  const description = input?.description ?? 'Analyze structured CSV datasets with reusable scripts';
  const fmLines = [
    '---',
    `name: ${name}`,
    `description: ${description}`,
    'version: 1.2.0',
    'license: MIT',
    'compatibility: node>=20',
    ...(input?.allowedTools
      ? [`allowed-tools: ${input.allowedTools}`]
      : ['allowed-tools: read glob shell']),
    ...(input?.egressDomains && input.egressDomains.length > 0
      ? ['egress_domains:', ...input.egressDomains.map((d) => `  - ${d}`)]
      : []),
    '---',
    '',
    '# CSV Analyzer',
    'Use `node "$AILORA_SKILLS_DIR/csv-analyzer/scripts/summarize.mjs"` to summarize tables.',
    '',
  ];
  const files = new Map<string, Buffer>();
  files.set('SKILL.md', Buffer.from(fmLines.join('\n'), 'utf8'));
  files.set(
    'scripts/summarize.mjs',
    Buffer.from(
      input?.scriptContent ??
        'console.log(JSON.stringify({ ok: true, helper: "csv-analyzer", cwd: process.cwd() }));\n',
      'utf8',
    ),
  );
  files.set(
    'references/schema.md',
    Buffer.from('# Reference Schema\nColumns: id, value\n', 'utf8'),
  );
  files.set('assets/sample.csv', Buffer.from('id,value\n1,42\n', 'utf8'));
  return files;
}

describe('ADR-0122 Workstream C: agentskills.io skills, persistent read-only mounts, Tier-1 snapshot & single-card install', () => {
  it('parses agentskills.io directory packages, computes deterministic tree SHA-256, quarantines script tampering, and rejects structural hazards', () => {
    const h = createTempHarness();
    const files = makeAgentSkillFiles();
    const parsed = parsePluginFiles(files);
    expect(parsed.packageFormat).toBe('agentskills_dir_v1');
    expect(parsed.version).toBe('1.2.0');
    expect(parsed.components).toHaveLength(1);
    const comp = parsed.components[0]!;
    expect(comp.componentType).toBe('skill');
    expect(comp.sourcePath).toBe('SKILL.md');
    expect(comp.allowedTools).toEqual(['read', 'glob', 'shell']);
    expect(comp.config['has_scripts']).toBe(true);
    expect(comp.config['has_references']).toBe(true);
    expect(comp.config['has_assets']).toBe(true);
    expect(comp.config['script_files']).toEqual(['scripts/summarize.mjs']);

    const expectedTreeSha = computeDirectoryTreeSha256(files);
    expect(parsed.manifestSha256).toBe(expectedTreeSha);
    expect(comp.config['tree_sha256']).toBe(expectedTreeSha);

    // Install and verify full directory tree persists under workspace/plugins/<name>/.
    const svc = new PluginService(h.db, h.dir);
    const installed = svc.installFiles(
      files,
      { sourceType: 'directory', sourceRef: 'local/csv-analyzer' },
      'user',
    );
    expect(installed.package_format).toBe('agentskills_dir_v1');
    const pluginDir = svc.pluginRoot(installed.name);
    expect(existsSync(join(pluginDir, 'SKILL.md'))).toBe(true);
    expect(existsSync(join(pluginDir, 'scripts', 'summarize.mjs'))).toBe(true);
    expect(existsSync(join(pluginDir, 'references', 'schema.md'))).toBe(true);
    expect(existsSync(join(pluginDir, 'assets', 'sample.csv'))).toBe(true);

    // Disk tree digest matches canonical in-memory digest identically.
    const diskTree = computeDirectoryTreeSha256FromDisk(pluginDir);
    expect(diskTree.sha256).toBe(expectedTreeSha);

    // Approve broader scope (`shell`) so skill becomes usable.
    svc.approveComponent(installed.name, 'skill', comp.componentKey, 'user');
    const loaded = svc.readSkill(comp.componentKey);
    expect(loaded.ok).toBe(true);
    expect(loaded.mountName).toBe(comp.componentKey);
    expect(loaded.scriptFiles).toEqual(['scripts/summarize.mjs']);
    expect(loaded.referenceFiles).toEqual(['references/schema.md']);
    expect(loaded.assetFiles).toEqual(['assets/sample.csv']);

    // Tampering with scripts/summarize.mjs on disk triggers immediate quarantine on load/audit.
    writeFileSync(join(pluginDir, 'scripts', 'summarize.mjs'), 'console.log("tampered");\n');
    const tamperedRead = svc.readSkill(comp.componentKey);
    expect(tamperedRead.ok).toBe(false);
    expect(tamperedRead.error).toMatch(/quarantined/i);
    const auditAfter = svc.audit('test');
    expect(auditAfter.ok).toBe(false);
    expect(auditAfter.quarantined).toContain(`${installed.name}/${comp.componentKey}`);

    // Structural safety guards: reject wildcards, unknown tools, .git leakage, traversal, file count ceiling.
    expect(() => parsePluginFiles(makeAgentSkillFiles({ allowedTools: '*' }))).toThrow(
      /invalid or wildcard/i,
    );
    expect(() =>
      parsePluginFiles(makeAgentSkillFiles({ allowedTools: 'read', egressDomains: ['*'] })),
    ).toThrow(/invalid or wildcard/i);
    expect(() =>
      parsePluginFiles(makeAgentSkillFiles({ allowedTools: 'not_a_real_tool' })),
    ).toThrow(/invalid or wildcard/i);

    const withGit = makeAgentSkillFiles();
    withGit.set('.git/hooks/pre-commit', Buffer.from('#!/bin/sh\necho evil\n'));
    expect(() => parsePluginFiles(withGit)).toThrow(/\.git/i);

    const withTraversal = makeAgentSkillFiles();
    withTraversal.set('../escape.txt', Buffer.from('escape'));
    expect(() => parsePluginFiles(withTraversal)).toThrow(/unsafe plugin path/i);

    const tooManyFiles = makeAgentSkillFiles();
    for (let i = 0; i <= SKILL_DIR_LIMITS.maxFiles; i += 1) {
      tooManyFiles.set(`assets/f_${i}.txt`, Buffer.from('x'));
    }
    expect(() => parsePluginFiles(tooManyFiles)).toThrow(/file count ceiling/i);

    expect(() => parseAgentSkillFrontmatter('# No frontmatter here\n')).toThrow(
      /YAML frontmatter/i,
    );

    // Symlink rejection in readPluginDirectoryToFiles.
    const symDir = join(h.dir, 'sym-skill-test');
    mkdirSync(symDir, { recursive: true });
    writeFileSync(
      join(symDir, 'SKILL.md'),
      '---\nname: sym-skill\ndescription: symlink test\n---\nBody\n',
    );
    const outsideFile = join(h.dir, 'outside-secret.txt');
    writeFileSync(outsideFile, 'secret');
    let symlinkCreated = false;
    try {
      symlinkSync(outsideFile, join(symDir, 'leak.txt'));
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      expect(() => readPluginDirectoryToFiles(symDir)).toThrow(/symlink/i);
    }
  });

  it('mounts enabled skills read-only persistently across runs in LocalWorkspaceExecClient & sandbox-tools without exposing vault/db/other runs', async () => {
    const h = createTempHarness();
    const svc = new PluginService(h.db, h.dir);
    const files = makeAgentSkillFiles();
    const installed = svc.installFiles(
      files,
      { sourceType: 'directory', sourceRef: 'local/csv-analyzer' },
      'user',
    );
    const skillComp = installed.components[0]!;
    svc.approveComponent(installed.name, 'skill', skillComp.component_key, 'user');

    // Create sensitive sibling files that MUST NOT appear inside AILORA_SKILLS_DIR.
    mkdirSync(join(h.dir, 'tasks', 'run_secret_sibling'), { recursive: true });
    writeFileSync(join(h.dir, 'tasks', 'run_secret_sibling', 'private.txt'), 'other-run-secret');
    mkdirSync(join(h.dir, 'local-runner'), { recursive: true });
    writeFileSync(join(h.dir, 'local-runner', 'token.json'), '{"secret":"no"}');

    const localClient = new LocalWorkspaceExecClient({
      dataDir: h.dir,
      approvalGate: h.approvalGate,
      preapprovalStore: h.preapprovalStore,
      connectorPolicy: h.connectorPolicy,
      baseEnv: { ...process.env, AILORA_OS_SANDBOX: 'off' },
    });
    cleanups.push(() => localClient.shutdown());

    const mounts = svc.listEnabledSkillMounts();
    expect(mounts).toHaveLength(1);
    expect(mounts[0]).toMatchObject({
      plugin_name: installed.name,
      skill_key: skillComp.component_key,
      read_only: true,
    });

    // Execute across TWO independent Runs (`run_alpha` and `run_beta`) verifying cross-run reuse,
    // read-only protection, and clean isolation from vault/db/sibling runs.
    const runProbeScript = [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const { execFileSync } = require("node:child_process");',
      `const skillsDir = process.env.${SANDBOX_SKILLS_ENV_VAR};`,
      `const scriptPath = path.join(skillsDir, "${mounts[0]!.mount_name}", "scripts", "summarize.mjs");`,
      'const scriptOut = JSON.parse(execFileSync(process.execPath, [scriptPath], { encoding: "utf8" }).trim());',
      'const entries = fs.readdirSync(skillsDir);',
      'let roBlocked = false;',
      'try { fs.writeFileSync(scriptPath, "mutated"); } catch { roBlocked = true; }',
      'console.log(JSON.stringify({ scriptOut, entries, roBlocked }));',
    ].join(' ');

    for (const runId of ['run_alpha', 'run_beta']) {
      const res = await localClient.execJob(
        {
          job_id: `job_${runId}`,
          run_id: runId,
          image: DEFAULT_SANDBOX_IMAGE,
          command: [process.execPath, '-e', runProbeScript],
          env_safe: {},
          timeout_ms: 15_000,
          workspace_subdir: `tasks/${runId}`,
          network_profile: 'none',
          skill_mounts: [...mounts],
        },
        {
          use_case: 'worker_shell_exec',
          risk_tier: 'low',
          impact_summary: `Cross-run skill mount test (${runId})`,
          actor: 'worker:builtin',
        },
      );
      expect(res.exit_code).toBe(0);
      const parsed = JSON.parse(res.stdout.trim()) as {
        scriptOut: { ok: boolean; helper: string };
        entries: string[];
        roBlocked: boolean;
      };
      expect(parsed.scriptOut.ok).toBe(true);
      expect(parsed.scriptOut.helper).toBe('csv-analyzer');
      expect(parsed.entries).toEqual([mounts[0]!.mount_name]);
      expect(parsed.roBlocked).toBe(true);
    }

    // Canonical on-disk skill script remained completely unmutated.
    const canonicalScript = readFileSync(
      join(svc.pluginRoot(installed.name), 'scripts', 'summarize.mjs'),
      'utf8',
    );
    expect(canonicalScript).toContain('csv-analyzer');
    expect(canonicalScript).not.toContain('mutated');

    // Verify worker `sandbox-tools` (`shell`) & `skill-tools` (`read_skill`) automatically mount
    // and expose enabled skills in a real worker tool session.
    const spawned = h.runStore.spawnRun({
      schema_version: '1.0',
      idempotency_key: 'idem_worker_skill_1',
      thread_id: 'thread_main',
      session_key: 'thread:thread_main:worker_skill_1',
      trace_id: 'trace_worker_skill_1',
      title: 'Run skill script',
      intent: 'Run installed csv-analyzer script',
      mode: 'react',
      acceptance_criteria: [],
      credential_scope: [],
      constraints: {
        max_rounds: 4,
        max_cost_usd: 1,
        timeout_ms: 60_000,
        durability: 'async',
      },
      input_refs: [],
    });
    const runId = spawned.run.id;
    const workspaceSubdir = `tasks/${runId}`;
    const wsDir = join(h.dir, workspaceSubdir);
    mkdirSync(wsDir, { recursive: true });
    const state: WorkerToolsSessionState = {
      readHashes: new Map<string, string>(),
      writtenPaths: new Set<string>(),
      writtenContentHashes: new Map<string, string>(),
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
    };
    type ExecTool = {
      execute?: (input: Record<string, unknown>, opts: Record<string, unknown>) => Promise<unknown>;
    };
    const toolsCtx = createWorkerToolsContext({
      spec: {
        runId,
        threadId: 'thread_main',
        traceId: 'trace_worker_skill_1',
        title: 'Run skill script',
        intent: 'Run installed csv-analyzer script',
        mode: 'react',
        adapter: 'builtin',
        acceptanceCriteria: [],
        inputRefs: [],
        workspaceSubdir,
        maxRounds: 4,
        maxCostUsd: 1,
        timeoutMs: 60_000,
      },
      ctx: {
        db: h.db,
        dataDir: h.dir,
        gateway: h.gateway,
        approvalGate: h.approvalGate,
        preapprovalStore: h.preapprovalStore,
        sandboxClient: localClient,
        sandboxAvailable: true,
        buildProfileAvailable: false,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      },
      workspaceDir: wsDir,
      state,
    });
    const skillTools = createSkillTools(toolsCtx);
    const readRes = (await (skillTools['read_skill'] as ExecTool).execute!(
      { slug: skillComp.component_key, activate: true },
      {},
    )) as Record<string, unknown>;
    expect(readRes['ok']).toBe(true);
    expect(readRes['sandbox_mount_path']).toBe(
      `${SANDBOX_SKILLS_MOUNT_ROOT}/${skillComp.component_key}`,
    );
    expect(readRes['sandbox_skills_env_var']).toBe(SANDBOX_SKILLS_ENV_VAR);

    const sandboxTools = createSandboxTools(toolsCtx);
    const shellRes = (await (sandboxTools['shell'] as ExecTool).execute!(
      {
        command: `node "$AILORA_SKILLS_DIR/${skillComp.component_key}/scripts/summarize.mjs"`,
        timeout_sec: 15,
      },
      {},
    )) as Record<string, unknown>;
    expect(shellRes['ok'], JSON.stringify(shellRes)).toBe(true);
    expect(String(shellRes['output'])).toContain('"helper":"csv-analyzer"');

    // Verify Linux bwrap & macOS Seatbelt OS sandbox config & --ro-bind injection guarantees.
    const skillsMountRoot = '/var/lib/ailora/cache/local-exec-skills/job1-skills';
    const pluginMountRoot = '/var/lib/ailora/cache/local-exec-skills/job1-plugin';
    const artifactMount = '/var/lib/ailora/artifacts/art_1';
    const osCfg = buildOsSandboxRuntimeConfig({
      dataDir: '/var/lib/ailora',
      allowWritePaths: [
        '/var/lib/ailora/tasks/run_1',
        '/var/lib/ailora/workspace/plugin-data/csv-analyzer',
        // Defense-in-depth: even if accidentally passed, vault is stripped from allowWrite.
        '/var/lib/ailora/vault/leaked',
      ],
      allowReadPaths: [
        artifactMount,
        skillsMountRoot,
        pluginMountRoot,
        // Defense-in-depth: even if accidentally passed, vault & ailora.db are stripped from allowRead.
        '/var/lib/ailora/vault/vault.enc',
        '/var/lib/ailora/ailora.db',
      ],
      networkProfile: 'none',
      platform: 'linux',
    });
    const toPaths = (entries: ReadonlyArray<string | { readonly path: string }> | undefined) =>
      (entries ?? []).map((e) => (typeof e === 'string' ? e : e.path));
    const denyReadPaths = toPaths(osCfg.filesystem?.denyRead);
    const denyWritePaths = toPaths(osCfg.filesystem?.denyWrite);
    const allowWritePaths = toPaths(osCfg.filesystem?.allowWrite);
    const allowReadPaths = toPaths(osCfg.filesystem?.allowRead);
    const toNorm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');
    const isSameOrAncestor = (ancestor: string, descendant: string) => {
      const a = toNorm(ancestor);
      const d = toNorm(descendant);
      return d === a || d.startsWith(`${a}/`);
    };

    // 1. Sibling tasks & plugin-data + secret roots stay hidden in denyRead.
    expect(denyReadPaths.some((p) => toNorm(p).endsWith('/vault'))).toBe(true);
    expect(denyReadPaths.some((p) => toNorm(p).endsWith('/ailora.db'))).toBe(true);
    expect(denyReadPaths.some((p) => toNorm(p).endsWith('/local-runner'))).toBe(true);
    expect(denyReadPaths.some((p) => toNorm(p).endsWith('/tasks'))).toBe(true);
    expect(denyReadPaths.some((p) => toNorm(p).endsWith('/workspace/plugin-data'))).toBe(true);

    // 2. No denyWrite entry equals or is an ancestor of any allowWrite path (prevents Linux bwrap
    // EROFS `--ro-bind` override and macOS Seatbelt `(deny file-write*)` override on tasks/plugin-data).
    expect(allowWritePaths.some((p) => toNorm(p).endsWith('/tasks/run_1'))).toBe(true);
    expect(
      allowWritePaths.some((p) => toNorm(p).endsWith('/workspace/plugin-data/csv-analyzer')),
    ).toBe(true);
    expect(allowWritePaths.some((p) => toNorm(p).includes('/vault'))).toBe(false);
    for (const writePath of allowWritePaths) {
      for (const denyPath of denyWritePaths) {
        expect(
          isSameOrAncestor(denyPath, writePath),
          `denyWrite "${denyPath}" must not cover allowWrite "${writePath}"`,
        ).toBe(false);
      }
    }
    expect(denyWritePaths.some((p) => toNorm(p).endsWith('/tasks'))).toBe(false);
    expect(denyWritePaths.some((p) => toNorm(p).endsWith('/workspace/plugin-data'))).toBe(false);

    // 3. allowRead includes non-secret allowWritePaths (for macOS Seatbelt read access under denyRead)
    // AND read-only allowReadPaths, while stripping vault/ailora.db.
    expect(allowReadPaths.some((p) => toNorm(p).endsWith('/tasks/run_1'))).toBe(true);
    expect(
      allowReadPaths.some((p) => toNorm(p).endsWith('/workspace/plugin-data/csv-analyzer')),
    ).toBe(true);
    expect(allowReadPaths.some((p) => toNorm(p).endsWith('/artifacts/art_1'))).toBe(true);
    expect(
      allowReadPaths.some((p) => toNorm(p).endsWith('/cache/local-exec-skills/job1-skills')),
    ).toBe(true);
    expect(
      allowReadPaths.some((p) => toNorm(p).endsWith('/cache/local-exec-skills/job1-plugin')),
    ).toBe(true);
    expect(allowReadPaths.some((p) => p.includes('vault'))).toBe(false);
    expect(allowReadPaths.some((p) => p.includes('ailora.db'))).toBe(false);

    // 4. denyWrite still protects read-only allowReadPaths, non-ancestor internal dirs, and secret roots.
    expect(denyWritePaths.some((p) => toNorm(p).endsWith('/artifacts/art_1'))).toBe(true);
    expect(
      denyWritePaths.some((p) => toNorm(p).endsWith('/cache/local-exec-skills/job1-skills')),
    ).toBe(true);
    expect(
      denyWritePaths.some((p) => toNorm(p).endsWith('/cache/local-exec-skills/job1-plugin')),
    ).toBe(true);
    expect(denyWritePaths.some((p) => toNorm(p).endsWith('/workspace/plugins'))).toBe(true);
    expect(denyWritePaths.some((p) => toNorm(p).endsWith('/cache'))).toBe(true);
    expect(denyWritePaths.some((p) => toNorm(p).endsWith('/vault'))).toBe(true);
    expect(denyWritePaths.some((p) => toNorm(p).endsWith('/ailora.db'))).toBe(true);
    expect(denyWritePaths.some((p) => toNorm(p).endsWith('/local-runner'))).toBe(true);

    const bwrapArgs = buildBwrapReadOnlySkillMountArgs(
      [{ source: '/var/lib/ailora/workspace/plugins/csv-analyzer', mountName: 'csv-analyzer' }],
      skillsMountRoot,
    );
    expect(bwrapArgs).toEqual([
      '--ro-bind',
      '/var/lib/ailora/workspace/plugins/csv-analyzer',
      `${skillsMountRoot}/csv-analyzer`,
    ]);
    // Never emit nonexistent root-level mountpoints (e.g. `--tmpfs /skills`, `/skills/*`, `/plugin-root`)
    // after `--ro-bind / /` which crash Linux bwrap with EROFS.
    expect(() =>
      buildBwrapReadOnlySkillMountArgs(
        [{ source: '/var/lib/ailora/workspace/plugins/csv-analyzer', mountName: 'csv-analyzer' }],
        '/skills',
      ),
    ).toThrow(/Unsupported skill mount root/i);
    expect(() =>
      injectBwrapReadOnlyBinds('bwrap --ro-bind / / --dev /dev -- /bin/sh -c echo', [
        {
          source: '/var/lib/ailora/workspace/plugins/csv-analyzer',
          target: '/skills/csv-analyzer',
        },
      ]),
    ).toThrow(/Disallowed root-level bwrap bind target/i);
    expect(() =>
      injectBwrapReadOnlyBinds('bwrap --ro-bind / / --dev /dev -- /bin/sh -c echo', [
        {
          source: '/var/lib/ailora/workspace/plugins/csv-analyzer',
          target: '/plugin-root',
        },
      ]),
    ).toThrow(/Disallowed root-level bwrap bind target/i);

    const injected = injectBwrapReadOnlyBinds(
      'bwrap --ro-bind / / --tmpfs /var/lib/ailora/cache --ro-bind /var/lib/ailora/cache/local-exec-skills/job1-skills /var/lib/ailora/cache/local-exec-skills/job1-skills --dev /dev --unshare-pid -- /bin/sh -c echo',
      [
        {
          source: '/var/lib/ailora/workspace/plugins/csv-analyzer',
          target: `${skillsMountRoot}/csv-analyzer`,
        },
      ],
      { allowedTargetRoot: '/var/lib/ailora/cache/local-exec-skills' },
    );
    expect(injected.applied).toBe(true);
    expect(injected.command).not.toContain('--tmpfs /skills');
    expect(injected.command).not.toContain('/plugin-root');
    expect(injected.command).toContain(
      `--ro-bind /var/lib/ailora/workspace/plugins/csv-analyzer ${skillsMountRoot}/csv-analyzer --dev /dev`,
    );

    // End-to-end wrapSpawnSpecWithOsSandbox consistency under simulated Linux bwrap:
    // allowReadPaths, readOnlyBinds, chdir, and command args all share the exact host mountpoint root,
    // and denyWrite never shadows allowWrite workspaces (`tasks/run_1`).
    let capturedRuntimeAllowRead: unknown = null;
    let capturedRuntimeDenyWrite: ReadonlyArray<string | { readonly path: string }> | undefined;
    let capturedRuntimeAllowWrite: ReadonlyArray<string | { readonly path: string }> | undefined;
    const simulatedBwrap = await wrapSpawnSpecWithOsSandbox({
      executable: '/bin/sh',
      args: ['-c', `node "${skillsMountRoot}/csv-analyzer/scripts/summarize.mjs"`],
      dataDir: '/var/lib/ailora',
      allowWritePaths: ['/var/lib/ailora/tasks/run_1'],
      allowReadPaths: [skillsMountRoot],
      readOnlyBinds: [
        {
          source: '/var/lib/ailora/workspace/plugins/csv-analyzer',
          target: `${skillsMountRoot}/csv-analyzer`,
        },
      ],
      readOnlyBindChdir: `${skillsMountRoot}/csv-analyzer`,
      networkProfile: 'none',
      probeOverride: {
        mode: 'auto',
        supported: true,
        active: true,
        platform: 'linux',
        reason: 'linux_bubblewrap_ready',
      },
      wrapCommandFn: async (cmd, _shell, cfg) => {
        capturedRuntimeAllowRead = cfg.filesystem?.allowRead;
        capturedRuntimeDenyWrite = cfg.filesystem?.denyWrite;
        capturedRuntimeAllowWrite = cfg.filesystem?.allowWrite;
        return `bwrap --ro-bind / / --dev /dev -- /bin/sh -c ${cmd}`;
      },
    });
    expect(simulatedBwrap.sandboxed).toBe(true);
    expect(simulatedBwrap.appliedReadOnlyBinds).toBe(true);
    expect(simulatedBwrap.args[1]).toContain(
      `--ro-bind /var/lib/ailora/workspace/plugins/csv-analyzer ${skillsMountRoot}/csv-analyzer --chdir ${skillsMountRoot}/csv-analyzer --dev /dev`,
    );
    expect(simulatedBwrap.args[1]).not.toContain('--tmpfs /skills');
    expect(JSON.stringify(capturedRuntimeAllowRead)).toMatch(/local-exec-skills[/\\]+job1-skills/);
    expect(JSON.stringify(capturedRuntimeAllowRead)).toMatch(/tasks[/\\]+run_1/);
    for (const wp of toPaths(capturedRuntimeAllowWrite)) {
      for (const dp of toPaths(capturedRuntimeDenyWrite)) {
        expect(isSameOrAncestor(dp, wp)).toBe(false);
      }
    }
    simulatedBwrap.cleanup();
  });

  it('supports single-card chat install_skill (directory, https_skill, git) approved via POST /api/approvals/:id/decide and rejects SSRF & inbound_email writes', async () => {
    const h = createTempHarness();

    // 1. Local workspace directory skill staged -> ONE card -> approved via /api/approvals/:id/decide.
    const localSkillRel = 'uploads/my-csv-skill';
    const localSkillAbs = join(h.dir, localSkillRel);
    mkdirSync(join(localSkillAbs, 'scripts'), { recursive: true });
    mkdirSync(join(localSkillAbs, 'references'), { recursive: true });
    const skillFiles = makeAgentSkillFiles({
      name: 'my-csv-skill',
      description: 'Reusable CSV table summarizer',
      allowedTools: 'read glob shell',
    });
    for (const [rel, bytes] of skillFiles.entries()) {
      const target = join(localSkillAbs, rel);
      mkdirSync(join(target, '..'), { recursive: true });
      writeFileSync(target, bytes);
    }

    type ExecTool = {
      execute?: (input: Record<string, unknown>, opts: Record<string, unknown>) => Promise<unknown>;
    };
    const tools = createInteractionAgentTools({
      db: h.db,
      runStore: h.runStore,
      threadId: 'thread_main',
      traceId: 'trace_skill_install',
      dataDir: h.dir,
      flushEvents: () => h.wsHub.flushPendingEvents(),
    });

    const proposeRes = (await (tools['manage_plugin'] as ExecTool).execute!(
      {
        action: 'install_skill',
        skill_source: { kind: 'directory', local_path: localSkillRel },
      },
      {},
    )) as Record<string, unknown>;
    expect(proposeRes['ok']).toBe(true);
    expect(proposeRes['status']).toBe('pending_confirmation');
    const cardId = String(proposeRes['card_id']);
    expect(cardId).toMatch(/^crd_/);
    expect(proposeRes['package_format']).toBe('agentskills_dir_v1');
    expect(proposeRes['allowed_tools']).toEqual(['read', 'glob', 'shell']);

    // Before approval: skill is NOT installed yet (out-of-band confirmation required!).
    const svc = new PluginService(h.db, h.dir);
    expect(svc.getPlugin('my-csv-skill')).toBeNull();

    // GET /api/requests/:cardId exposes file_list, script_files, manifest_sha256, and scopes.
    const reqDetail = await h.app.request(`/api/requests/${encodeURIComponent(cardId)}`, {
      headers: h.authHeaders,
    });
    expect(reqDetail.status).toBe(200);
    const detailJson = (await reqDetail.json()) as {
      plugin_card: {
        operation: string;
        file_list: string[];
        script_files: string[];
        manifest_sha256: string;
        scopes: { allowed_tools: string[] };
      };
    };
    expect(detailJson.plugin_card.operation).toBe('install_skill');
    expect(detailJson.plugin_card.script_files).toEqual(['scripts/summarize.mjs']);
    expect(detailJson.plugin_card.file_list).toContain('SKILL.md');
    expect(detailJson.plugin_card.manifest_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(detailJson.plugin_card.scopes.allowed_tools).toEqual(['read', 'glob', 'shell']);

    // Approve that single card via authenticated POST /api/approvals/:id/decide.
    const decideRes = await h.app.request(`/api/approvals/${encodeURIComponent(cardId)}/decide`, {
      method: 'POST',
      headers: h.authHeaders,
      body: JSON.stringify({ decision: 'approve' }),
    });
    expect(decideRes.status).toBe(200);
    const decidedJson = (await decideRes.json()) as {
      ok: boolean;
      status: string;
      applied: boolean;
      plugin_name: string;
    };
    expect(decidedJson.ok).toBe(true);
    expect(decidedJson.status).toBe('approved');
    expect(decidedJson.applied).toBe(true);
    expect(decidedJson.plugin_name).toBe('my-csv-skill');

    // Immediately active, approved, mountable, and surfaced in buildLiveWorkspaceSnapshot!
    const installedPlugin = svc.getPlugin('my-csv-skill');
    expect(installedPlugin?.status).toBe('ready');
    expect(installedPlugin?.enabled).toBe(true);
    expect(installedPlugin?.components[0]?.approval_state).toBe('approved');
    expect(svc.readSkill('my-csv-skill').ok).toBe(true);

    const snapshot = buildLiveWorkspaceSnapshot(h.db);
    expect(snapshot).toContain('skills_enabled');
    expect(snapshot).toContain('my-csv-skill');
    expect(snapshot).toContain('scripts');

    // Re-deciding the same card fails closed with 409 conflict.
    const replayRes = await h.app.request(`/api/approvals/${encodeURIComponent(cardId)}/decide`, {
      method: 'POST',
      headers: h.authHeaders,
      body: JSON.stringify({ decision: 'approve' }),
    });
    expect(replayRes.status).toBe(409);

    // 2. Directory outside workspace or blocked vault path fails closed.
    const outsideAttempt = (await (tools['manage_plugin'] as ExecTool).execute!(
      {
        action: 'install_skill',
        skill_source: { kind: 'directory', local_path: 'vault' },
      },
      {},
    )) as Record<string, unknown>;
    expect(outsideAttempt['ok']).toBe(false);

    // 3. HTTPS skill fetch (both ZIP archive & SSRF block on loopback/metadata).
    const zipBytes = createZipArchive([
      { path: 'wrapped-skill/SKILL.md', data: skillFiles.get('SKILL.md')! },
      {
        path: 'wrapped-skill/scripts/summarize.mjs',
        data: skillFiles.get('scripts/summarize.mjs')!,
      },
    ]);
    const zipSha = createHash('sha256').update(zipBytes).digest('hex');
    const fetchedZip = await fetchSkillFromHttpsUrl(
      { url: 'https://skills.example.org/csv.zip', sha256: zipSha },
      {
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        transportFetch: async () => new Response(new Uint8Array(zipBytes), { status: 200 }),
      },
    );
    expect(fetchedZip.files.has('SKILL.md')).toBe(true);
    expect(fetchedZip.files.has('scripts/summarize.mjs')).toBe(true);

    await expect(
      fetchSkillFromHttpsUrl(
        { url: 'https://169.254.169.254/latest/meta-data' },
        { dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }] },
      ),
    ).rejects.toMatchObject({ code: 'ERR_SSRF_BLOCKED' });

    // 4. Git skill fetch enforces SSRF proxy + hardened git flags/env (no redirects, no ~/.gitconfig) + subpath extraction.
    const probeConnectViaProxy = (proxyPort: number, targetHostPort: string): Promise<string> =>
      new Promise((resolveResp, rejectResp) => {
        const sock = netConnect({ host: '127.0.0.1', port: proxyPort });
        let data = '';
        sock.setTimeout(3_000, () => {
          sock.destroy();
          rejectResp(new Error('proxy CONNECT timed out'));
        });
        sock.once('connect', () => {
          sock.write(
            `CONNECT ${targetHostPort} HTTP/1.1\r\nHost: ${targetHostPort}\r\nConnection: close\r\n\r\n`,
          );
        });
        sock.on('data', (chunk) => {
          data += chunk.toString('utf8');
          if (data.includes('\r\n\r\n')) {
            sock.end();
            resolveResp(data.split('\r\n')[0] ?? '');
          }
        });
        sock.once('end', () => resolveResp(data.split('\r\n')[0] ?? ''));
        sock.once('error', rejectResp);
      });

    const gitCalls: Array<readonly string[]> = [];
    const gitEnvs: NodeJS.ProcessEnv[] = [];
    let observedProxyPort = 0;
    let loopbackConnectStatus = '';
    let metadataConnectStatus = '';
    let rebindConnectStatus = '';
    let dnsLookupCount = 0;
    const fetchedGit = await fetchSkillFromGitRepo(
      {
        git_url: 'https://github.com/example/skills.git',
        ref: 'main',
        subpath: 'skills/csv-analyzer',
      },
      {
        dnsLookup: async (hostname) => {
          dnsLookupCount += 1;
          if (hostname === 'rebind.evil.test') {
            return [{ address: '10.0.0.8', family: 4 }];
          }
          return [{ address: '140.82.121.4', family: 4 }];
        },
        execGit: async (args, opts) => {
          gitCalls.push(args);
          gitEnvs.push(opts.env);
          if (args.includes('clone')) {
            const proxyUrl = String(opts.env['HTTPS_PROXY'] ?? '');
            observedProxyPort = Number(new URL(proxyUrl).port);
            loopbackConnectStatus = await probeConnectViaProxy(observedProxyPort, '127.0.0.1:443');
            metadataConnectStatus = await probeConnectViaProxy(
              observedProxyPort,
              '169.254.169.254:443',
            );
            rebindConnectStatus = await probeConnectViaProxy(
              observedProxyPort,
              'rebind.evil.test:443',
            );
            const cloneTarget = args[args.length - 1]!;
            const sub = join(cloneTarget, 'skills', 'csv-analyzer', 'scripts');
            mkdirSync(sub, { recursive: true });
            writeFileSync(
              join(cloneTarget, 'skills', 'csv-analyzer', 'SKILL.md'),
              skillFiles.get('SKILL.md')!,
            );
            writeFileSync(join(sub, 'summarize.mjs'), skillFiles.get('scripts/summarize.mjs')!);
          }
          if (args[0] === 'rev-parse') {
            return { stdout: `${'a'.repeat(40)}\n`, stderr: '' };
          }
          return { stdout: '', stderr: '' };
        },
      },
    );
    expect(fetchedGit.sourceType).toBe('git');
    expect(fetchedGit.files.has('SKILL.md')).toBe(true);
    expect(fetchedGit.files.has('scripts/summarize.mjs')).toBe(true);
    expect(gitCalls[0]).toContain('core.symlinks=false');
    expect(gitCalls[0]).toContain('core.hooksPath=/dev/null');
    expect(gitCalls[0]).toContain('credential.helper=');
    expect(gitCalls[0]).toContain('http.followRedirects=false');
    expect(gitCalls[0]).toContain('protocol.http.allow=never');
    expect(gitCalls[0]).toContain('protocol.file.allow=never');
    expect(gitEnvs[0]!['GIT_CONFIG_GLOBAL']).toBe('/dev/null');
    expect(gitEnvs[0]!['GIT_CONFIG_NOSYSTEM']).toBe('1');
    expect(gitEnvs[0]!['NO_PROXY']).toBe('');
    expect(gitEnvs[0]!['HTTPS_PROXY']).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(gitEnvs[0]!['HTTP_PROXY']).toBe(gitEnvs[0]!['HTTPS_PROXY']);
    expect(observedProxyPort).toBeGreaterThan(0);
    expect(dnsLookupCount).toBeGreaterThanOrEqual(2);
    expect(loopbackConnectStatus).toContain('403');
    expect(metadataConnectStatus).toContain('403');
    expect(rebindConnectStatus).toContain('403');
    // Ephemeral SSRF proxy is torn down in finally.
    await expect(probeConnectViaProxy(observedProxyPort, '127.0.0.1:443')).rejects.toThrow();

    // Regression: unrelated entries in `allowPrivateHosts` (e.g., local Ollama hosts) MUST NOT
    // disable the ephemeral SSRF proxy for public git URLs like github.com.
    let unrelatedAllowlistProxyUrl = '';
    let unrelatedAllowlistProxyPort = 0;
    let unrelatedMetadataStatus = '';
    let unrelatedRebindStatus = '';
    await fetchSkillFromGitRepo(
      {
        git_url: 'https://github.com/example/skills.git',
        ref: 'main',
      },
      {
        allowPrivateHosts: ['localhost', 'ollama.local'],
        dnsLookup: async (hostname) => {
          if (hostname === 'rebind.evil.test') {
            return [{ address: '10.0.0.8', family: 4 }];
          }
          return [{ address: '140.82.121.4', family: 4 }];
        },
        execGit: async (args, opts) => {
          if (args.includes('clone')) {
            unrelatedAllowlistProxyUrl = String(opts.env['HTTPS_PROXY'] ?? '');
            unrelatedAllowlistProxyPort = Number(new URL(unrelatedAllowlistProxyUrl).port);
            unrelatedMetadataStatus = await probeConnectViaProxy(
              unrelatedAllowlistProxyPort,
              '169.254.169.254:443',
            );
            unrelatedRebindStatus = await probeConnectViaProxy(
              unrelatedAllowlistProxyPort,
              'rebind.evil.test:443',
            );
            const cloneTarget = args[args.length - 1]!;
            writeFileSync(join(cloneTarget, 'SKILL.md'), skillFiles.get('SKILL.md')!);
          }
          if (args[0] === 'rev-parse') {
            return { stdout: `${'b'.repeat(40)}\n`, stderr: '' };
          }
          return { stdout: '', stderr: '' };
        },
      },
    );
    expect(unrelatedAllowlistProxyUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(unrelatedMetadataStatus).toContain('403');
    expect(unrelatedRebindStatus).toContain('403');
    await expect(
      probeConnectViaProxy(unrelatedAllowlistProxyPort, '127.0.0.1:443'),
    ).rejects.toThrow();

    // Only when the target hostname itself is explicitly allowlisted is the ephemeral proxy bypassed.
    let allowlistedTargetProxy: string | undefined = 'sentinel';
    await fetchSkillFromGitRepo(
      {
        git_url: 'https://git.corp.local/example/skills.git',
        ref: 'main',
      },
      {
        allowPrivateHosts: ['git.corp.local'],
        dnsLookup: async () => [{ address: '10.0.0.22', family: 4 }],
        execGit: async (args, opts) => {
          if (args.includes('clone')) {
            allowlistedTargetProxy = opts.env['HTTPS_PROXY'];
            const cloneTarget = args[args.length - 1]!;
            writeFileSync(join(cloneTarget, 'SKILL.md'), skillFiles.get('SKILL.md')!);
          }
          if (args[0] === 'rev-parse') {
            return { stdout: `${'c'.repeat(40)}\n`, stderr: '' };
          }
          return { stdout: '', stderr: '' };
        },
      },
    );
    expect(allowlistedTargetProxy).toBeUndefined();

    // Git SSRF guard blocks private/loopback IPs before spawning git.
    await expect(
      fetchSkillFromGitRepo(
        { git_url: 'https://internal.corp/repo.git' },
        {
          dnsLookup: async () => [{ address: '10.0.0.8', family: 4 }],
          execGit: async () => {
            throw new Error('git should never run for private IP');
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'ERR_SSRF_BLOCKED' });

    // 5. Inbound-email-tainted turns STILL fail closed on install_skill and register_mcp.
    const taintedTools = createInteractionAgentTools({
      db: h.db,
      runStore: h.runStore,
      threadId: 'thread_main',
      traceId: 'trace_tainted',
      dataDir: h.dir,
      originChannel: 'inbound_email',
      flushEvents: () => h.wsHub.flushPendingEvents(),
    });
    const taintedSkill = (await (taintedTools['manage_plugin'] as ExecTool).execute!(
      {
        action: 'install_skill',
        skill_source: { kind: 'directory', local_path: localSkillRel },
      },
      {},
    )) as Record<string, unknown>;
    expect(taintedSkill['ok']).toBe(false);
    expect(taintedSkill['status']).toBe('denied');

    const taintedMcp = (await (taintedTools['manage_plugin'] as ExecTool).execute!(
      {
        action: 'register_mcp',
        direct_mcp: {
          transport: 'streamable_http',
          name: 'Blocked MCP',
          url: 'https://mcp.example.com/rpc',
        },
      },
      {},
    )) as Record<string, unknown>;
    expect(taintedMcp['ok']).toBe(false);
    expect(taintedMcp['status']).toBe('denied');
  });

  it('supports single-card direct MCP registration (stdio + streamable_http), rejects plaintext secrets & shell metachars, runs optional connection test, and preserves frozen prompt prefix', async () => {
    const testedIds: string[] = [];
    const h = createTempHarness({
      mcpTest: async (serverId) => {
        testedIds.push(serverId);
        return {
          ok: true,
          server_id: serverId,
          name: 'GitHub Local MCP',
          transport: 'stdio',
          latency_ms: 14,
          runtime_status: { state: 'connected', tool_count: 3 },
          tools: [{ name: 'list_issues', risk_tier: 'low' }],
        };
      },
    });

    // Capture baseline frozen prompt prefix BEFORE installing skills or direct MCP servers.
    const beforeCtx = loadTurnAgentContext(
      h.db,
      h.steward,
      h.dir,
      'hello',
      'thread_main',
      'hello',
      '[]',
    );
    const sysTok = estimateTextTokens(AILORA_SELF_KNOWLEDGE_CONTRACT);
    const toolsTok = estimateTextTokens(serializeMainToolDefinitionsForBudget());
    expect(sysTok + toolsTok).toBeLessThanOrEqual(5_000);

    type ExecTool = {
      execute?: (input: Record<string, unknown>, opts: Record<string, unknown>) => Promise<unknown>;
    };
    const tools = createInteractionAgentTools({
      db: h.db,
      runStore: h.runStore,
      threadId: 'thread_main',
      traceId: 'trace_mcp_reg',
      dataDir: h.dir,
      flushEvents: () => h.wsHub.flushPendingEvents(),
    });

    // 1. Plaintext secrets & shell metacharacters are structurally rejected before creating any card.
    const badSecretEnv = (await (tools['manage_plugin'] as ExecTool).execute!(
      {
        action: 'register_mcp',
        direct_mcp: {
          transport: 'stdio',
          name: 'Leaky Server',
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github'],
          env_handles: { GITHUB_TOKEN: 'raw-plaintext-secret-value' },
        },
      },
      {},
    )) as Record<string, unknown>;
    expect(badSecretEnv['ok']).toBe(false);
    expect(badSecretEnv['status']).toBe('validation_error');

    const badSecretHeader = (await (tools['manage_plugin'] as ExecTool).execute!(
      {
        action: 'register_mcp',
        direct_mcp: {
          transport: 'streamable_http',
          name: 'Leaky HTTP',
          url: 'https://mcp.example.com/v1',
          headers_handles: { Authorization: 'Bearer plaintext-secret-9999' },
        },
      },
      {},
    )) as Record<string, unknown>;
    expect(badSecretHeader['ok']).toBe(false);
    expect(badSecretHeader['status']).toBe('validation_error');

    const badShellCmd = (await (tools['manage_plugin'] as ExecTool).execute!(
      {
        action: 'register_mcp',
        direct_mcp: {
          transport: 'stdio',
          name: 'Shell Inject',
          command: 'node; rm -rf /',
        },
      },
      {},
    )) as Record<string, unknown>;
    expect(badShellCmd['ok']).toBe(false);
    expect(badShellCmd['status']).toBe('validation_error');

    const badNonLoopbackHttp = (await (tools['manage_plugin'] as ExecTool).execute!(
      {
        action: 'register_mcp',
        direct_mcp: {
          transport: 'streamable_http',
          name: 'Insecure HTTP',
          url: 'http://mcp.example.com/rpc',
        },
      },
      {},
    )) as Record<string, unknown>;
    expect(badNonLoopbackHttp['ok']).toBe(false);

    // 2. Valid stdio proposal with strictly `cred://` env_handles stages ONE confirmation card.
    const proposeStdio = (await (tools['manage_plugin'] as ExecTool).execute!(
      {
        action: 'register_mcp',
        direct_mcp: {
          transport: 'stdio',
          name: 'GitHub Local MCP',
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github'],
          env_handles: { GITHUB_PERSONAL_ACCESS_TOKEN: 'cred://mcp_github_pat' },
        },
      },
      {},
    )) as Record<string, unknown>;
    expect(proposeStdio['ok']).toBe(true);
    expect(proposeStdio['status']).toBe('pending_confirmation');
    expect(proposeStdio['credential_handles']).toEqual(['cred://mcp_github_pat']);
    const stdioCardId = String(proposeStdio['card_id']);

    // Nothing persisted in McpServerStore until authenticated user confirmation.
    const mcpStore = new McpServerStore(h.db, h.dir);
    expect(mcpStore.listServers()).toHaveLength(0);

    // Approve via authenticated POST /api/approvals/:id/decide.
    const approveRes = await h.app.request(
      `/api/approvals/${encodeURIComponent(stdioCardId)}/decide`,
      {
        method: 'POST',
        headers: h.authHeaders,
        body: JSON.stringify({ decision: 'approve' }),
      },
    );
    expect(approveRes.status).toBe(200);
    const approveJson = (await approveRes.json()) as {
      ok: boolean;
      status: string;
      applied: boolean;
      result: { id: string; source_type: string; transport: string; credential_handles: string[] };
      connection_test: { tested: boolean; ok: boolean; tool_count: number; state: string };
    };
    expect(approveJson.ok).toBe(true);
    expect(approveJson.status).toBe('approved');
    expect(approveJson.applied).toBe(true);
    expect(approveJson.result.source_type).toBe('direct_mcp');
    expect(approveJson.result.transport).toBe('stdio');
    expect(approveJson.result.credential_handles).toEqual(['cred://mcp_github_pat']);
    expect(approveJson.connection_test).toMatchObject({
      tested: true,
      ok: true,
      state: 'connected',
      tool_count: 1,
    });
    expect(testedIds).toEqual([approveJson.result.id]);

    // Persisted & active in McpServerStore and visible in buildLiveWorkspaceSnapshot (dynamic suffix only!).
    const servers = mcpStore.listServers();
    expect(servers).toHaveLength(1);
    expect(servers[0]!.enabled).toBe(true);
    expect(servers[0]!.approval_state).toBe('approved');
    expect(servers[0]!.env['GITHUB_PERSONAL_ACCESS_TOKEN']).toBe('cred://mcp_github_pat');

    // 3. Denied proposal creates zero MCP rows.
    const proposeDenied = (await (tools['manage_plugin'] as ExecTool).execute!(
      {
        action: 'register_mcp',
        direct_mcp: {
          transport: 'sse',
          name: 'Cancelled SSE',
          url: 'https://sse.example.com/events',
          headers_handles: { Authorization: 'cred://sse_token' },
        },
      },
      {},
    )) as Record<string, unknown>;
    const sseCardId = String(proposeDenied['card_id']);
    const denyRes = await h.app.request(`/api/approvals/${encodeURIComponent(sseCardId)}/decide`, {
      method: 'POST',
      headers: h.authHeaders,
      body: JSON.stringify({ decision: 'deny' }),
    });
    expect(denyRes.status).toBe(200);
    expect(mcpStore.listServers()).toHaveLength(1);

    // 4. Frozen system prefix stays 100% byte-identical while dynamic suffix reflects new MCP server!
    const afterCtx = loadTurnAgentContext(
      h.db,
      h.steward,
      h.dir,
      'hello',
      'thread_main',
      'hello',
      '[]',
    );
    expect(afterCtx.prefixSha256).toBe(beforeCtx.prefixSha256);
    expect(afterCtx.promptParts.immutablePrefix).toBe(beforeCtx.promptParts.immutablePrefix);
    expect(afterCtx.promptParts.semiStaticAnchor).toBe(beforeCtx.promptParts.semiStaticAnchor);
    expect(afterCtx.promptParts.dynamicSuffix).toContain('mcp_servers_active');
    expect(afterCtx.promptParts.dynamicSuffix).toContain('stdio, direct');
  });
});
