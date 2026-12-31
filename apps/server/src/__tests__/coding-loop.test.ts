import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { ApprovalGate } from '../approval/index.js';
import type { SandboxBrokerClient } from '../capabilities/index.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import { ModelGateway } from '../llm/index.js';
import { RunWorker, RunStore, createSqliteFallbackDeskBridge } from '../orchestrator/index.js';
import type { AcceptancePresentationCallback } from '../orchestrator/acceptance/index.js';
import { testPresentationText } from './presentation-fixture.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';
import {
  BuiltinGeneralWorkerAdapter,
  WorkerRegistry,
  buildWorkspaceRepoMap,
  createBuiltinWorkerTools,
  findDeclaredWorkspaceChecks,
  readRunContextJson,
  runWorkspaceChecks,
  type WorkerAdapter,
} from '../worker/index.js';

type MockResponse = Awaited<ReturnType<MockLanguageModelV4['doGenerate']>>;

const USAGE = {
  inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 8, text: 8, reasoning: 0 },
};

function textResponse(text: string): MockResponse {
  return {
    content: [{ type: 'text', text }],
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: USAGE,
    warnings: [],
  };
}

function toolResponse(toolName: string, input: unknown, id = `tc_${toolName}`): MockResponse {
  return {
    content: [
      {
        type: 'tool-call',
        toolCallId: id,
        toolName,
        input: JSON.stringify(input),
      },
    ],
    finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
    usage: USAGE,
    warnings: [],
  };
}

function createHarness(
  script: MockResponse[] = [],
  harnessOptions: {
    readonly evaluatorResponder?: ((raw: string) => MockResponse | null) | undefined;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-wave3-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
  vault.create('wave3-test-master-key-32-bytes');
  vault.setSecret('cred://openai', 'sk-wave3-test');

  const reversed = [...script];
  const captured: unknown[] = [];
  const mockModel = new MockLanguageModelV4({
    doGenerate: async (options) => {
      const rawOptions = JSON.stringify(options);
      if (rawOptions.includes('Ailora Clean-Room Evaluator')) {
        if (harnessOptions.evaluatorResponder) {
          const custom = harnessOptions.evaluatorResponder(rawOptions);
          if (custom) return custom;
        }
        const refs = [
          ...rawOptions
            .replace(
              /<evaluator_artifact_preview_index[^>]*>[\s\S]*?<\/evaluator_artifact_preview_index>/g,
              '',
            )
            .matchAll(/ev_[0-9a-f]{24}/g),
        ].map((match) => match[0]);
        if (refs.length === 0) {
          return {
            content: [
              {
                type: 'tool-call',
                toolCallId: 'tc_evaluator_glob_default',
                toolName: 'artifact_glob',
                input: JSON.stringify({ pattern: '*' }),
              },
            ],
            finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
            usage: USAGE,
            warnings: [],
          };
        }
        const ref = refs[refs.length - 1]!;
        return {
          content: [
            {
              type: 'tool-call',
              toolCallId: 'tc_evaluator_verdict_default',
              toolName: 'submit_verdict',
              input: JSON.stringify({
                verdict: 'pass',
                summary: '交付物满足客观要求。',
                evidence_refs: [ref],
                criteria: [
                  { criterion: '满足当前要求', status: 'satisfied', evidence_refs: [ref] },
                ],
              }),
            },
          ],
          finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
          usage: USAGE,
          warnings: [],
        };
      }
      captured.push(options);
      return reversed.shift() ?? textResponse('done');
    },
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.close();
        },
      }),
    }),
  });

  const gateway = new ModelGateway({
    db,
    vault,
    catalog: {
      balanced: [
        {
          provider: 'openai',
          modelId: 'wave3-mock',
          credentialHandle: 'cred://openai',
          inputCostPer1M: 0.5,
          outputCostPer1M: 1.0,
        },
      ],
    },
    resolveLanguageModel: () => mockModel,
  });

  const runStore = new RunStore(db);
  const approvalGate = new ApprovalGate(db);

  const spawnRun = (input: {
    key: string;
    title?: string;
    intent?: string;
    criteria?: string[];
    workerAdapter?: 'builtin' | 'codex';
  }) => {
    const run = runStore.spawnRun({
      schema_version: '1.0',
      idempotency_key: input.key,
      trace_id: `tr_${input.key}`,
      thread_id: 'thread_main',
      session_key: 'ailora:web:thread_main',
      title: input.title ?? 'coding task',
      intent: input.intent ?? 'Edit project and verify tests',
      acceptance_criteria: input.criteria ?? [],
      mode: 'react',
      credential_scope: [],
      constraints: { max_rounds: 6, max_cost_usd: 1.0, timeout_ms: 120_000, durability: 'async' },
      input_refs: [],
    }).run;
    if (input.workerAdapter && input.workerAdapter !== 'builtin') {
      db.prepare('UPDATE runs SET worker_adapter = ? WHERE id = ?').run(
        input.workerAdapter,
        run.id,
      );
    }
    return run;
  };

  const specFor = (
    runId: string,
    options: { criteria?: string[]; title?: string; intent?: string } = {},
  ) => ({
    runId,
    threadId: 'thread_main',
    traceId: 'tr_wave3',
    title: options.title ?? 'coding task',
    intent: options.intent ?? 'Edit project and verify tests',
    mode: 'react' as const,
    adapter: 'builtin' as const,
    acceptanceCriteria: options.criteria ?? [],
    workspaceSubdir: `tasks/${runId}`,
    maxRounds: 6,
    maxCostUsd: 1.0,
    timeoutMs: 120_000,
    inputRefs: [],
  });

  const makeTools = (
    runId: string,
    overrides: {
      criteria?: string[];
      sandboxClient?: SandboxBrokerClient | undefined;
      sandboxImage?: string | undefined;
      deskBridge?: ReturnType<typeof createSqliteFallbackDeskBridge> | undefined;
    } = {},
  ) => {
    const spec = specFor(runId, { criteria: overrides.criteria ?? [] });
    return createBuiltinWorkerTools(spec, {
      db,
      dataDir: dir,
      gateway,
      approvalGate,
      abortSignal: new AbortController().signal,
      drainSteers: () => [],
      ...(overrides.sandboxClient ? { sandboxClient: overrides.sandboxClient } : {}),
      ...(overrides.sandboxImage ? { sandboxImage: overrides.sandboxImage } : {}),
      ...(overrides.deskBridge ? { deskBridge: overrides.deskBridge } : {}),
    });
  };

  return {
    dir,
    db,
    vault,
    gateway,
    runStore,
    approvalGate,
    spawnRun,
    specFor,
    makeTools,
    captured,
    cleanup: () => {
      vault.lock();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function execTool(tools: Record<string, unknown>, name: string, input: unknown): Promise<unknown> {
  const t = tools[name] as { execute?: (args: unknown) => Promise<unknown> } | undefined;
  if (!t?.execute) throw new Error(`Tool ${name} not found`);
  return t.execute(input);
}

const deliverWithFallback: AcceptancePresentationCallback = async (request) => ({
  deliverToChat: true,
  action: request.runtimeAction,
  safeSummaryKey: request.runtimeSafeSummaryKey,
  includeDeliverables: request.includeDeliverables,
  presentationText: testPresentationText({
    safeSummaryKey: request.runtimeSafeSummaryKey,
    title: request.handoff.presentation_context.title,
    hasDeliverables: request.handoff.presentation_context.has_deliverables,
    isInteractiveApp: request.handoff.presentation_context.is_interactive_app,
    userSafeNotes: request.handoff.presentation_context.user_safe_notes,
    ...(request.reminderDetail ? { reminderDetail: request.reminderDetail } : {}),
  }),
});

describe('Wave 3 — coding quality loop, repo map, structured patches & acceptance gate', () => {
  it('defaults edit to exact/line-level matching and requires explicit fuzzy opt-in with a diff preview', async () => {
    const h = createHarness();
    try {
      const run = h.spawnRun({ key: 'w3:fuzzy' });
      const workspace = join(h.dir, `tasks/${run.id}`);
      mkdirSync(join(workspace, 'src'), { recursive: true });
      writeFileSync(
        join(workspace, 'src/nested.ts'),
        'export function compute() {\n  if (ready) {\n    runSlow();\n  }\n}\n',
        'utf8',
      );
      const { tools } = h.makeTools(run.id);
      await execTool(tools, 'read', { path: 'src/nested.ts' });

      const rejectedFuzzy = (await execTool(tools, 'edit', {
        path: 'src/nested.ts',
        hunks: [
          {
            target: 'if (ready) {\n  runSlow();\n}',
            replacement: 'if (ready) {\n  runFast();\n}',
          },
        ],
      })) as { ok: boolean; error?: string };
      expect(rejectedFuzzy.ok).toBe(false);
      expect(rejectedFuzzy.error).toContain('fuzzy=true');
      expect(readFileSync(join(workspace, 'src/nested.ts'), 'utf8')).toContain('runSlow');

      const staleHunk = (await execTool(tools, 'edit', {
        path: 'src/nested.ts',
        hunks: [
          {
            target: 'if (stale) {\n  runOld();\n}',
            replacement: 'if (stale) {\n  runNew();\n}',
          },
        ],
      })) as { ok: boolean; error?: string };
      expect(staleHunk.ok).toBe(false);
      expect(staleHunk.error).toContain('Re-read the current relevant lines');
      expect(staleHunk.error).not.toContain('Set fuzzy=true');

      const acceptedFuzzy = (await execTool(tools, 'edit', {
        path: 'src/nested.ts',
        fuzzy: true,
        hunks: [
          {
            target: 'if (ready) {\n  runSlow();\n}',
            replacement: 'if (ready) {\n  runFast();\n}',
          },
        ],
      })) as { ok: boolean; fuzzy_used: boolean; diff: string; match_tiers: number[] };
      expect(acceptedFuzzy.ok).toBe(true);
      expect(acceptedFuzzy.fuzzy_used).toBe(true);
      expect(acceptedFuzzy.match_tiers.some((tier) => tier >= 3)).toBe(true);
      expect(acceptedFuzzy.diff).toContain('--- a/src/nested.ts');
      expect(acceptedFuzzy.diff).toContain('-  runSlow();');
      expect(acceptedFuzzy.diff).toContain('+  runFast();');
      expect(readFileSync(join(workspace, 'src/nested.ts'), 'utf8')).toContain('runFast');

      // Exact matches continue to work without fuzzy opt-in.
      const exactEdit = (await execTool(tools, 'edit', {
        path: 'src/nested.ts',
        hunks: [{ target: 'runFast();', replacement: 'runClean();' }],
      })) as { ok: boolean; fuzzy_used: boolean };
      expect(exactEdit.ok).toBe(true);
      expect(exactEdit.fuzzy_used).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it('exposes a unified read-only git status/diff action and atomic apply_patch with dry-run, rollback and replay', async () => {
    const h = createHarness();
    try {
      const run = h.spawnRun({ key: 'w3:git' });
      const workspace = join(h.dir, `tasks/${run.id}`);
      mkdirSync(join(workspace, 'src'), { recursive: true });
      writeFileSync(
        join(workspace, 'src/a.ts'),
        'export const a = 1;\nexport const oldName = 2;\n',
        'utf8',
      );
      writeFileSync(join(workspace, 'src/b.ts'), 'export const b = 1;\n', 'utf8');
      execFileSync('git', ['init', '-q'], { cwd: workspace });
      execFileSync('git', ['config', 'user.email', 'wave3@example.test'], { cwd: workspace });
      execFileSync('git', ['config', 'user.name', 'Wave3 Test'], { cwd: workspace });
      execFileSync('git', ['add', '.'], { cwd: workspace });
      execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: workspace });

      const { tools } = h.makeTools(run.id);
      const cleanStatus = (await execTool(tools, 'git', { action: 'status' })) as {
        ok: boolean;
        data?: {
          clean: boolean;
          branch: string | null;
          changes: Array<{ status: string; path: string }>;
        };
      };
      expect(cleanStatus.ok).toBe(true);
      expect(cleanStatus.data?.clean).toBe(true);
      expect(cleanStatus.data?.branch).toMatch(/main|master/);
      expect(cleanStatus.data?.changes).toEqual([]);

      writeFileSync(
        join(workspace, 'src/a.ts'),
        'export const a = 1;\nexport const pending = 9;\n',
        'utf8',
      );
      const dirtyStatus = (await execTool(tools, 'git', { action: 'status' })) as {
        ok: boolean;
        data?: {
          clean: boolean;
          changes: Array<{ status: string; path: string }>;
        };
      };
      expect(dirtyStatus.ok).toBe(true);
      expect(dirtyStatus.data?.clean).toBe(false);
      expect(dirtyStatus.data?.changes.some((c) => c.path.includes('src/a.ts'))).toBe(true);
      const diffRes = (await execTool(tools, 'git', { action: 'diff', path: 'src/a.ts' })) as {
        ok: boolean;
        stdout: string;
        data?: { path: string | null; empty: boolean };
      };
      expect(diffRes.ok).toBe(true);
      expect(diffRes.stdout).toContain('+export const pending = 9;');
      expect(diffRes.data?.path).toBe('src/a.ts');
      expect(diffRes.data?.empty).toBe(false);

      // Reset working file to committed content before patching.
      writeFileSync(
        join(workspace, 'src/a.ts'),
        'export const a = 1;\nexport const oldName = 2;\n',
        'utf8',
      );
      await execTool(tools, 'read', { path: 'src/a.ts' });
      await execTool(tools, 'read', { path: 'src/b.ts' });

      const patch = [
        '--- a/src/a.ts',
        '+++ b/src/a.ts',
        '@@ -1,2 +1,2 @@',
        ' export const a = 1;',
        '-export const oldName = 2;',
        '+export const freshName = 2;',
        '--- a/src/b.ts',
        '+++ b/src/b.ts',
        '@@ -1,1 +1,1 @@',
        '-export const b = 1;',
        '+export const b = 2;',
        '',
      ].join('\n');

      const dry = (await execTool(tools, 'apply_patch', { patch, dry_run: true })) as {
        ok: boolean;
        dry_run: boolean;
        files: unknown[];
      };
      expect(dry.ok).toBe(true);
      expect(dry.dry_run).toBe(true);
      expect(dry.files).toHaveLength(2);
      expect(readFileSync(join(workspace, 'src/a.ts'), 'utf8')).toContain('oldName');

      const badPatch = [
        '--- a/src/a.ts',
        '+++ b/src/a.ts',
        '@@ -1,2 +1,2 @@',
        ' export const a = 1;',
        '-export const missingContext = 99;',
        '+export const broken = 99;',
        '',
      ].join('\n');
      const bad = (await execTool(tools, 'apply_patch', { patch: badPatch })) as {
        ok: boolean;
        error?: string;
      };
      expect(bad.ok).toBe(false);
      expect(readFileSync(join(workspace, 'src/a.ts'), 'utf8')).toContain('oldName');

      const applied = (await execTool(tools, 'apply_patch', { patch })) as {
        ok: boolean;
        idempotent_replay?: boolean;
        files: Array<{ workspace_path: string; content_hash: string }>;
      };
      expect(applied.ok).toBe(true);
      expect(applied.idempotent_replay).toBeUndefined();
      expect(readFileSync(join(workspace, 'src/a.ts'), 'utf8')).toContain('freshName');
      expect(readFileSync(join(workspace, 'src/b.ts'), 'utf8')).toContain('export const b = 2;');

      const replayed = (await execTool(tools, 'apply_patch', { patch })) as {
        ok: boolean;
        idempotent_replay?: boolean;
      };
      expect(replayed.ok).toBe(true);
      expect(replayed.idempotent_replay).toBe(true);

      // Patch without prior read (and without expected_hashes) is rejected.
      const run2 = h.spawnRun({ key: 'w3:git-guard' });
      const ws2 = join(h.dir, `tasks/${run2.id}`);
      mkdirSync(join(ws2, 'src'), { recursive: true });
      writeFileSync(join(ws2, 'src/c.ts'), 'export const c = 1;\n', 'utf8');
      const guardTools = h.makeTools(run2.id);
      const unread = (await execTool(guardTools.tools, 'apply_patch', {
        patch:
          '--- a/src/c.ts\n+++ b/src/c.ts\n@@ -1,1 +1,1 @@\n-export const c = 1;\n+export const c = 2;\n',
      })) as { ok: boolean; error?: string };
      expect(unread.ok).toBe(false);
      expect(unread.error).toContain('Read-before-apply');
    } finally {
      h.cleanup();
    }
  });

  it('builds an mtime-cached repo map with scripts, tests and exported symbols that refreshes on change', () => {
    const h = createHarness();
    try {
      const workspaceSubdir = 'tasks/repo-map-fixture';
      const workspace = join(h.dir, workspaceSubdir);
      mkdirSync(join(workspace, 'src'), { recursive: true });
      writeFileSync(
        join(workspace, 'package.json'),
        JSON.stringify({
          name: 'wave3-fixture',
          scripts: { test: 'node --test', typecheck: 'tsc --noEmit', lint: 'eslint .' },
        }),
        'utf8',
      );
      writeFileSync(
        join(workspace, 'src/math.ts'),
        'export function add(a: number, b: number) { return a + b; }\nexport interface Pair { a: number }\n',
        'utf8',
      );
      writeFileSync(
        join(workspace, 'src/math.test.ts'),
        "import { add } from './math';\nconsole.log(add(1, 2));\n",
        'utf8',
      );

      const first = buildWorkspaceRepoMap({ dataDir: h.dir, workspaceSubdir });
      expect(first.refreshed).toBe(true);
      expect(first.text).toContain('src/math.ts');
      expect(first.text).toContain('Package scripts:');
      expect(first.text).toContain('test: node --test');
      expect(first.text).toContain('typecheck: tsc --noEmit');
      expect(first.text).toContain('lint: eslint .');
      expect(first.text).toContain('Test files:');
      expect(first.text).toContain('src/math.test.ts');
      expect(first.text).toContain('Exported symbols:');
      expect(first.text).toContain('add');
      expect(first.text).toContain('Pair');

      const cached = buildWorkspaceRepoMap({ dataDir: h.dir, workspaceSubdir });
      expect(cached.refreshed).toBe(false);
      expect(cached.text).toBe(first.text);

      const mathPath = join(workspace, 'src/math.ts');
      writeFileSync(
        mathPath,
        'export function add(a: number, b: number) { return a + b; }\nexport function multiply(a: number, b: number) { return a * b; }\n',
        'utf8',
      );
      const future = new Date(Date.now() + 5_000);
      utimesSync(mathPath, future, future);
      const refreshed = buildWorkspaceRepoMap({ dataDir: h.dir, workspaceSubdir });
      expect(refreshed.refreshed).toBe(true);
      expect(refreshed.text).toContain('multiply');
      expect(refreshed.fingerprint).not.toBe(first.fingerprint);
    } finally {
      h.cleanup();
    }
  });

  it('persists read hashes, loop state and deterministic idempotency across restarts/replays', async () => {
    const h = createHarness();
    try {
      const run = h.spawnRun({ key: 'w3:state' });
      const workspace = join(h.dir, `tasks/${run.id}`);
      mkdirSync(workspace, { recursive: true });
      writeFileSync(join(workspace, 'notes.md'), '# Notes\n\ninitial line\n', 'utf8');

      const first = h.makeTools(run.id);
      await execTool(first.tools, 'read', { path: 'notes.md' });
      const persistedHashes = readRunContextJson<Record<string, string>>(
        h.db,
        run.id,
        'worker_read_hashes',
      );
      expect(persistedHashes).toBeTruthy();
      expect(Object.values(persistedHashes ?? {}).some((hval) => /^[a-f0-9]{64}$/.test(hval))).toBe(
        true,
      );

      // Reconstruct tools (simulating process restart): edit should still pass read-guard.
      const second = h.makeTools(run.id);
      const edited = (await execTool(second.tools, 'edit', {
        path: 'notes.md',
        hunks: [{ target: 'initial line', replacement: 'persisted edit' }],
      })) as { ok: boolean };
      expect(edited.ok).toBe(true);
      expect(readFileSync(join(workspace, 'notes.md'), 'utf8')).toContain('persisted edit');

      // Create-only write refuses to clobber unread existing file; expected_hash/overwrite work.
      const hashBefore = (await execTool(second.tools, 'write', {
        path: 'notes.md',
        content: '# Notes\n\nexpected hash overwrite\n',
        expected_hash: '0'.repeat(64),
      })) as { ok: boolean; error?: string };
      expect(hashBefore.ok).toBe(false);
      expect(hashBefore.error).toContain('Content hash mismatch');

      const expectedHash = (await execTool(second.tools, 'read', { path: 'notes.md' })) as {
        content_hash: string;
      };
      const byExpected = (await execTool(second.tools, 'write', {
        path: 'notes.md',
        content: '# Notes\n\nvia expected hash\n',
        expected_hash: expectedHash.content_hash,
      })) as { ok: boolean };
      expect(byExpected.ok).toBe(true);
      expect(readFileSync(join(workspace, 'notes.md'), 'utf8')).toContain('via expected hash');

      // A fresh file existing on disk that this run has never read is protected.
      const runGuard = h.spawnRun({ key: 'w3:write-guard' });
      const guardWs = join(h.dir, `tasks/${runGuard.id}`);
      mkdirSync(guardWs, { recursive: true });
      writeFileSync(join(guardWs, 'unread.md'), '# Unread\n\nkeep me\n', 'utf8');
      const third = h.makeTools(runGuard.id);
      const blind = (await execTool(third.tools, 'write', {
        path: 'unread.md',
        content: '# Unread\n\nblind\n',
      })) as { ok: boolean; error?: string };
      expect(blind.ok).toBe(false);
      expect(blind.error).toContain('Read-before-overwrite');

      const explicitOverwrite = (await execTool(third.tools, 'write', {
        path: 'unread.md',
        content: '# Unread\n\nexplicit overwrite\n',
        overwrite: true,
      })) as { ok: boolean };
      expect(explicitOverwrite.ok).toBe(true);

      // Idempotent write replays without duplicating side effects.
      const payload = { path: 'out.txt', content: 'idempotent content\n' };
      const w1 = (await execTool(third.tools, 'write', payload)) as { ok: boolean };
      const w2 = (await execTool(third.tools, 'write', payload)) as {
        ok: boolean;
        idempotent_replay?: boolean;
      };
      expect(w1.ok).toBe(true);
      expect(w2.ok).toBe(true);
      expect(w2.idempotent_replay).toBe(true);

      // Shell uses the unified sandbox image and replays until workspace mutation bumps version.
      const sandboxRequests: Array<{ image: string; command: string[] }> = [];
      const fakeSandbox = {
        async execJob(request: { image: string; command: string[] }) {
          sandboxRequests.push({ image: request.image, command: request.command });
          return {
            job_id: 'job_fake',
            exit_code: 0,
            timed_out: false,
            oom_killed: false,
            stdout: 'ok',
            stderr: '',
            truncated: false,
            duration_ms: 2,
          };
        },
      } as unknown as SandboxBrokerClient;
      const shellTools = h.makeTools(run.id, {
        sandboxClient: fakeSandbox,
        sandboxImage: 'custom/ailora-sandbox:test',
      });
      const s1 = (await execTool(shellTools.tools, 'shell', { command: 'echo hi' })) as {
        ok: boolean;
      };
      const s2 = (await execTool(shellTools.tools, 'shell', { command: 'echo hi' })) as {
        ok: boolean;
        idempotent_replay?: boolean;
      };
      expect(s1.ok).toBe(true);
      expect(s2.idempotent_replay).toBe(true);
      expect(sandboxRequests).toHaveLength(1);
      expect(sandboxRequests[0]?.image).toBe('custom/ailora-sandbox:test');
      expect(sandboxRequests[0]?.command.join(' ')).not.toContain('alpine');

      // Mutating the workspace bumps its version so the same command runs fresh afterwards.
      await execTool(shellTools.tools, 'write', { path: 'extra.txt', content: 'v2\n' });
      const s3 = (await execTool(shellTools.tools, 'shell', { command: 'echo hi' })) as {
        ok: boolean;
        idempotent_replay?: boolean;
      };
      expect(s3.ok).toBe(true);
      expect(s3.idempotent_replay).toBeUndefined();
      expect(sandboxRequests).toHaveLength(2);
    } finally {
      h.cleanup();
    }
  });

  it('projects durable run_steps back into the next round, injects repo map and persists loop position', async () => {
    const h = createHarness([
      toolResponse('read', { path: 'readme.md' }),
      textResponse('I have read the readme file.'),
      toolResponse('finish', { summary: '已核对 readme 内容。', deliverable_paths: ['readme.md'] }),
      textResponse('done'),
    ]);
    try {
      const run = h.spawnRun({ key: 'w3:transcript', criteria: [] });
      const workspace = join(h.dir, `tasks/${run.id}`);
      mkdirSync(workspace, { recursive: true });
      writeFileSync(join(workspace, 'readme.md'), '# Readme\n\nUNIQUE_TRANSCRIPT_MARKER\n', 'utf8');
      writeFileSync(
        join(workspace, 'package.json'),
        JSON.stringify({ scripts: { test: 'node --test' } }),
        'utf8',
      );

      const adapter = new BuiltinGeneralWorkerAdapter();
      const fakeSandbox = {
        async execJob() {
          return {
            job_id: 'job_transcript_chk',
            exit_code: 0,
            timed_out: false,
            oom_killed: false,
            stdout: 'ok',
            stderr: '',
            truncated: false,
            duration_ms: 1,
          };
        },
      } as unknown as SandboxBrokerClient;
      const result = await adapter.execute(h.specFor(run.id, { criteria: [] }), {
        db: h.db,
        dataDir: h.dir,
        gateway: h.gateway,
        approvalGate: h.approvalGate,
        sandboxClient: fakeSandbox,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      });
      expect(result.status).toBe('completed');

      const promptDump = JSON.stringify(h.captured);
      // Tool results stay in the provider conversation across rounds (no re-read loop); the
      // exact read content is carried forward and the initial repo map is still present.
      expect(promptDump).toContain('UNIQUE_TRANSCRIPT_MARKER');
      expect(promptDump).toContain('read');
      expect(promptDump).toContain('readme.md');
      expect(promptDump).toContain('Workspace Repo Map');
      expect(promptDump).toContain('test: node --test');
      expect(promptDump).toContain('readme.md [md]');

      const loopState = readRunContextJson<{ round?: number; step_index?: number }>(
        h.db,
        run.id,
        'worker_loop_state',
      );
      expect(loopState?.step_index).toBeGreaterThan(0);
      const acceptance = readRunContextJson<{ checks_run?: number; passed?: boolean }>(
        h.db,
        run.id,
        'acceptance_result',
      );
      expect(acceptance?.checks_run).toBeGreaterThanOrEqual(0);
      expect(acceptance?.passed).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it('repairs a failing fixture repo test across one evaluator-driven acceptance repair', async () => {
    let evaluatorSessions = 0;
    const h = createHarness(
      [
        toolResponse('finish', { summary: '已完成初版代码。', deliverable_paths: ['src.js'] }),
        textResponse('done'),
        toolResponse('read', { path: 'src.js' }),
        toolResponse('edit', {
          path: 'src.js',
          hunks: [{ target: 'value = 1', replacement: 'value = 2' }],
        }),
        toolResponse('finish', {
          summary: '已修复测试失败的逻辑。',
          deliverable_paths: ['src.js'],
        }),
        textResponse('done'),
      ],
      {
        evaluatorResponder: (raw) => {
          const refs = [
            ...raw
              .replace(
                /<evaluator_artifact_preview_index[^>]*>[\s\S]*?<\/evaluator_artifact_preview_index>/g,
                '',
              )
              .matchAll(/ev_[0-9a-f]{24}/g),
          ].map((match) => match[0]);
          if (refs.length === 0) {
            evaluatorSessions += 1;
            return toolResponse(
              'verify_exec',
              { argv: ['sh', '-c', 'npm test'] },
              `tc_fixture_eval_exec_${evaluatorSessions}`,
            );
          }
          const ref = refs[refs.length - 1]!;
          if (evaluatorSessions === 1) {
            return toolResponse(
              'submit_verdict',
              {
                verdict: 'needs_fix',
                summary: '测试未通过，需要修复 src.js 的逻辑。',
                evidence_refs: [ref],
                required_changes: ['修复 src.js 的逻辑并重新运行检查。'],
                criteria: [
                  { criterion: 'npm test passes', status: 'failed', evidence_refs: [ref] },
                ],
              },
              'tc_fixture_eval_needs_fix',
            );
          }
          return toolResponse(
            'submit_verdict',
            {
              verdict: 'pass',
              summary: '修复后的代码满足要求。',
              evidence_refs: [ref],
              criteria: [
                { criterion: 'npm test passes', status: 'satisfied', evidence_refs: [ref] },
              ],
            },
            'tc_fixture_eval_pass',
          );
        },
      },
    );
    try {
      const run = h.spawnRun({ key: 'w3:fixture-fix', criteria: ['npm test passes'] });
      const workspace = join(h.dir, `tasks/${run.id}`);
      mkdirSync(workspace, { recursive: true });
      writeFileSync(
        join(workspace, 'package.json'),
        JSON.stringify({ scripts: { test: 'node check.js' } }),
        'utf8',
      );
      writeFileSync(join(workspace, 'src.js'), 'export const value = 1;\n', 'utf8');
      const sandboxRequests: Array<{ command: string[]; workspace_subdir: string }> = [];
      const fakeSandbox = {
        async execJob(request: {
          command: string[];
          workspace_subdir: string;
          clean_room?: boolean;
        }) {
          if (request.clean_room !== true) {
            sandboxRequests.push({
              command: request.command,
              workspace_subdir: request.workspace_subdir,
            });
          }
          const source = readFileSync(
            join(
              h.dir,
              request.clean_room === true ? `tasks/${run.id}` : request.workspace_subdir,
              'src.js',
            ),
            'utf8',
          );
          const passed = source.includes('value = 2');
          return {
            job_id: 'job_fixture_test',
            exit_code: passed ? 0 : 1,
            timed_out: false,
            oom_killed: false,
            stdout: passed ? 'tests passed' : 'AssertionError: expected value to be 2',
            stderr: '',
            truncated: false,
            duration_ms: 3,
          };
        },
      } as unknown as SandboxBrokerClient;

      const registry = new WorkerRegistry();
      registry.register(new BuiltinGeneralWorkerAdapter());
      const worker = new RunWorker(h.db, h.runStore, h.gateway, undefined, {
        onPresentation: deliverWithFallback,
        dataDir: h.dir,
        workerRegistry: registry,
        sandboxClient: fakeSandbox,
      });
      await worker.drainQueuedRuns(3);
      const row = h.db
        .prepare('SELECT status, acceptance_status, summary_md FROM runs WHERE id = ?')
        .get(run.id) as { status: string; acceptance_status: string; summary_md: string };
      expect(row.status).toBe('completed');
      expect(row.acceptance_status).toBe('verified_pass');
      // Main presentation replaces raw worker prose with the runtime-safe fallback.
      expect(row.summary_md).toBe('「coding task」已经重新整理好，成品放在下面的卡片里。');
      expect(readFileSync(join(workspace, 'src.js'), 'utf8')).toContain('value = 2');
      expect(sandboxRequests).toHaveLength(2);
      expect(JSON.stringify(h.captured)).toContain('<acceptance_feedback');
      const reopenCount = (
        h.db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM run_checkpoints WHERE run_id = ? AND next_step = 'reopen'",
          )
          .get(run.id) as { cnt: number }
      ).cnt;
      expect(reopenCount).toBe(1);
    } finally {
      h.cleanup();
    }
  });

  it('runs declared package.json checks in the unified sandbox image and records evidence on finish', async () => {
    const h = createHarness([
      toolResponse('finish', { summary: '已完成代码修改。' }),
      textResponse('done'),
    ]);
    try {
      const run = h.spawnRun({ key: 'w3:worker-checks', criteria: ['tests pass'] });
      const workspace = join(h.dir, `tasks/${run.id}`);
      mkdirSync(workspace, { recursive: true });
      writeFileSync(
        join(workspace, 'package.json'),
        JSON.stringify({
          scripts: {
            test: 'node --test',
            typecheck: 'tsc --noEmit',
            lint: 'eslint .',
            build: 'vite build',
          },
        }),
        'utf8',
      );
      const requests: Array<{ image: string; command: string[]; timeout_ms: number }> = [];
      const fakeSandbox = {
        async execJob(request: { image: string; command: string[]; timeout_ms: number }) {
          requests.push({
            image: request.image,
            command: request.command,
            timeout_ms: request.timeout_ms,
          });
          const cmd = request.command.join(' ');
          const isTest = cmd.includes('npm run --silent test');
          return {
            job_id: 'job_chk',
            exit_code: isTest ? 1 : 0,
            timed_out: false,
            oom_killed: false,
            stdout: isTest ? 'AssertionError: expected 2 to equal 3' : 'ok',
            stderr: '',
            truncated: false,
            duration_ms: 4,
          };
        },
      } as unknown as SandboxBrokerClient;

      const adapter = new BuiltinGeneralWorkerAdapter();
      const result = await adapter.execute(h.specFor(run.id, { criteria: ['tests pass'] }), {
        db: h.db,
        dataDir: h.dir,
        gateway: h.gateway,
        approvalGate: h.approvalGate,
        sandboxClient: fakeSandbox,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
      });
      expect(result.status).toBe('completed');
      expect(result.acceptancePassed).toBe(false);
      expect(requests).toHaveLength(4);
      expect(requests.map((r) => r.command.join(' ').split('\n').at(-1)?.trim() ?? '')).toEqual([
        'npm run --silent test',
        'npm run --silent typecheck',
        'npm run --silent lint',
        'npm run --silent build',
      ]);
      expect(requests.every((r) => r.image === 'ghcr.io/ebonyhtx/ailora-sandbox:latest')).toBe(
        true,
      );
      expect(requests[0]?.timeout_ms).toBe(45_000);
      expect(requests[1]?.timeout_ms).toBe(45_000);
      expect(requests[2]?.timeout_ms).toBe(45_000);
      expect(requests[3]?.timeout_ms).toBe(120_000);
      const acceptance = readRunContextJson<{
        checks_run: number;
        passed: boolean;
        checks: Array<{ name: string; ok: boolean; timed_out: boolean }>;
      }>(h.db, run.id, 'acceptance_result');
      expect(acceptance?.checks_run).toBe(4);
      expect(acceptance?.passed).toBe(false);
      expect(acceptance?.checks.map((c) => c.name)).toEqual(['test', 'typecheck', 'lint', 'build']);
      expect(acceptance?.checks.find((c) => c.name === 'test')?.ok).toBe(false);
      expect(acceptance?.checks.find((c) => c.name === 'build')?.ok).toBe(true);
      const failedEvidence = h.db
        .prepare(
          "SELECT name, status FROM run_steps WHERE run_id = ? AND capability = 'worker.acceptance'",
        )
        .all(run.id) as Array<{ name: string; status: string }>;
      expect(failedEvidence.some((s) => s.name === '检查：test' && s.status === 'failed')).toBe(
        true,
      );

      // Without a sandbox broker, declared checks fail closed instead of silently passing.
      const runNoSandbox = h.spawnRun({ key: 'w3:no-sandbox', criteria: ['tests pass'] });
      const wsNo = join(h.dir, `tasks/${runNoSandbox.id}`);
      mkdirSync(wsNo, { recursive: true });
      writeFileSync(
        join(wsNo, 'package.json'),
        JSON.stringify({ scripts: { test: 'node --test' } }),
        'utf8',
      );
      const checks = findDeclaredWorkspaceChecks(wsNo);
      expect(checks.map((c) => c.name)).toEqual(['test']);
      const failClosed = await runWorkspaceChecks({
        dataDir: h.dir,
        workspaceSubdir: `tasks/${runNoSandbox.id}`,
        runId: runNoSandbox.id,
        checks,
        mode: 'hard',
      });
      expect(failClosed.passed).toBe(false);
      expect(failClosed.note).toContain('沙箱不可用');
    } finally {
      h.cleanup();
    }
  });

  it('runs declared build checks with an independent 120s timeout and reports build timeouts', async () => {
    const h = createHarness();
    try {
      const run = h.spawnRun({ key: 'w3:build-timeout' });
      const workspace = join(h.dir, `tasks/${run.id}`);
      mkdirSync(workspace, { recursive: true });
      writeFileSync(
        join(workspace, 'package.json'),
        JSON.stringify({ scripts: { test: 'node --test', build: 'vite build' } }),
        'utf8',
      );
      const checks = findDeclaredWorkspaceChecks(workspace);
      expect(checks.map((c) => c.name)).toEqual(['test', 'build']);
      const timeouts: Array<{
        command: string;
        timeout_ms: number;
        profile: string | null;
        memory_mb: number | null;
      }> = [];
      const fakeSandbox = {
        async execJob(request: {
          command: string[];
          timeout_ms: number;
          sandbox_profile?: string;
          memory_mb?: number;
        }) {
          const normalized = request.command.join(' ').split('\n').at(-1)?.trim() ?? '';
          timeouts.push({
            command: normalized,
            timeout_ms: request.timeout_ms,
            profile: request.sandbox_profile ?? null,
            memory_mb: request.memory_mb ?? null,
          });
          const isBuild = normalized.includes('build');
          return {
            job_id: 'job_build_timeout',
            exit_code: isBuild ? null : 0,
            timed_out: isBuild,
            oom_killed: false,
            stdout: isBuild ? '' : 'tests ok',
            stderr: isBuild ? 'timed out after 120000ms' : '',
            truncated: false,
            duration_ms: isBuild ? 120_000 : 5,
          };
        },
      } as unknown as SandboxBrokerClient;
      const result = await runWorkspaceChecks({
        dataDir: h.dir,
        workspaceSubdir: `tasks/${run.id}`,
        runId: run.id,
        checks,
        sandboxClient: fakeSandbox,
        mode: 'hard',
      });
      expect(timeouts).toEqual([
        {
          command: 'npm run --silent test',
          timeout_ms: 45_000,
          profile: null,
          memory_mb: 512,
        },
        {
          command: 'npm run --silent build',
          timeout_ms: 120_000,
          profile: 'build',
          memory_mb: null,
        },
      ]);
      expect(result.passed).toBe(false);
      expect(result.checks.map((c) => c.name)).toEqual(['test', 'build']);
      const buildCheck = result.checks.find((c) => c.name === 'build');
      expect(buildCheck?.ok).toBe(false);
      expect(buildCheck?.timed_out).toBe(true);

      // Explicit per-check overrides still apply to build and clamp to the 5..180 s bounds.
      const overrideTimeouts: number[] = [];
      const overrideProfiles: Array<string | null> = [];
      await runWorkspaceChecks({
        dataDir: h.dir,
        workspaceSubdir: `tasks/${run.id}`,
        runId: run.id,
        checks: checks.filter((c) => c.name === 'build'),
        sandboxClient: {
          async execJob(request: { timeout_ms: number; sandbox_profile?: string }) {
            overrideTimeouts.push(request.timeout_ms);
            overrideProfiles.push(request.sandbox_profile ?? null);
            return {
              job_id: 'job_override',
              exit_code: 0,
              timed_out: false,
              oom_killed: false,
              stdout: 'ok',
              stderr: '',
              truncated: false,
              duration_ms: 5,
            };
          },
        } as unknown as SandboxBrokerClient,
        timeoutMsPerCheck: 300_000,
        mode: 'hard',
      });
      expect(overrideTimeouts).toEqual([180_000]);
      expect(overrideProfiles).toEqual(['build']);
    } finally {
      h.cleanup();
    }
  });

  it('honors worker maxRounds beyond the retired 12-loop ceiling', async () => {
    const script: MockResponse[] = [];
    for (let i = 0; i < 12; i += 1) {
      script.push(
        toolResponse(
          'write',
          { path: `note-${i + 1}.md`, content: `# 第 ${i + 1} 份笔记\n\n内容。\n` },
          `tc_long_loop_write_${i + 1}`,
        ),
      );
    }
    script.push(toolResponse('finish', { summary: '已完成。' }, 'tc_long_loop_finish'));
    script.push(textResponse('done'));
    const h = createHarness(script);
    try {
      const run = h.spawnRun({ key: 'w3:maxloops-15', criteria: [] });
      const adapter = new BuiltinGeneralWorkerAdapter();
      const result = await adapter.execute(
        { ...h.specFor(run.id, { criteria: [] }), maxRounds: 15 },
        {
          db: h.db,
          dataDir: h.dir,
          gateway: h.gateway,
          approvalGate: h.approvalGate,
          abortSignal: new AbortController().signal,
          drainSteers: () => [],
        },
      );
      expect(result.status).toBe('completed');
      expect(h.captured.length).toBeGreaterThanOrEqual(13);
    } finally {
      h.cleanup();
    }
  });

  it('delivers ten files, dedupes repeated publications, and shows boards without a library item', async () => {
    const h = createHarness();
    try {
      const run = h.spawnRun({ key: 'w3:delivery10' });
      const workspace = join(h.dir, `tasks/${run.id}`);
      mkdirSync(workspace, { recursive: true });
      const bridge = createSqliteFallbackDeskBridge(h.db, h.dir, () => undefined);

      const deliverablePaths: string[] = [];
      for (let i = 1; i <= 10; i += 1) {
        const filename = `章${i}.md`;
        writeFileSync(join(workspace, filename), `# 第 ${i} 章\n\n正文 ${i}。\n`, 'utf8');
        deliverablePaths.push(filename);
      }
      // ADR-0122: explicit publication via finish.deliverable_paths publishes all 10 declared
      // deliverables into Collection (replacing heuristic workspace auto-publishing).
      const session = createBuiltinWorkerTools(
        h.specFor(run.id, { title: '十份稿件', intent: '写十份 Markdown 文档并收进收藏' }),
        {
          db: h.db,
          dataDir: h.dir,
          gateway: h.gateway,
          approvalGate: h.approvalGate,
          abortSignal: new AbortController().signal,
          drainSteers: () => [],
          deskBridge: bridge,
        },
      );
      const finishRes = (await (
        session.tools.finish!.execute as unknown as (input: unknown) => Promise<{ ok: boolean }>
      )({
        summary: '十份稿件已完成。',
        deliverable_paths: deliverablePaths,
      })) as { ok: boolean };
      expect(finishRes.ok).toBe(true);
      const published = session.state.deliverables.filter((d) => Boolean(d.libraryItemId));
      expect(published).toHaveLength(10);
      const countRow = h.db
        .prepare('SELECT COUNT(*) AS cnt FROM library_items WHERE source_run_id = ?')
        .get(run.id) as { cnt: number };
      expect(countRow.cnt).toBe(10);

      // Repeated publish of identical content within the same run returns the same item.
      const a = bridge.publishLibraryItem({
        runId: run.id,
        title: '重复.md',
        artifactKind: 'markdown',
        mimeType: 'text/markdown',
        bytes: Buffer.from('# 同一内容\n', 'utf8'),
      });
      const b = bridge.publishLibraryItem({
        runId: run.id,
        title: '重复.md',
        artifactKind: 'markdown',
        mimeType: 'text/markdown',
        bytes: Buffer.from('# 同一内容\n', 'utf8'),
      });
      expect(b.libraryItemId).toBe(a.libraryItemId);

      // Overwriting the same workspace path within a run updates the existing library item
      // in place instead of creating duplicate Collection cards with the same title.
      const firstVersion = bridge.publishLibraryItem({
        runId: run.id,
        title: '三篇随笔.md',
        artifactKind: 'markdown',
        mimeType: 'text/markdown',
        bytes: Buffer.from('# 初稿\n', 'utf8'),
        tags: ['worker_deliverable'],
        sourcePath: '三篇随笔.md',
      });
      const secondVersion = bridge.publishLibraryItem({
        runId: run.id,
        title: '三篇随笔.md',
        artifactKind: 'markdown',
        mimeType: 'text/markdown',
        bytes: Buffer.from('# 定稿\n', 'utf8'),
        tags: ['worker_deliverable'],
        sourcePath: '三篇随笔.md',
      });
      expect(secondVersion.libraryItemId).toBe(firstVersion.libraryItemId);
      const samePathRows = h.db
        .prepare(
          "SELECT COUNT(*) AS cnt, MAX(bytes) AS bytes FROM library_items WHERE source_run_id = ? AND title = '三篇随笔.md'",
        )
        .get(run.id) as { cnt: number; bytes: number };
      expect(samePathRows.cnt).toBe(1);
      expect(samePathRows.bytes).toBe(Buffer.from('# 定稿\n', 'utf8').byteLength);
      expect(readFileSync(join(h.dir, firstVersion.storagePath), 'utf8')).toBe('# 定稿\n');

      // Board with null entry_library_item_id still surfaces a board_preview block on reply.
      let finishBoardRunId = '';
      const boardAdapter: WorkerAdapter = {
        kind: 'builtin',
        label: 'Board Adapter',
        isAvailable: () => true,
        execute: async (spec) => {
          finishBoardRunId = spec.runId;
          return {
            status: 'completed',
            summary: '应用已更新。',
            artifacts: [],
            acceptancePassed: true,
          };
        },
      };
      const registry = new WorkerRegistry();
      registry.register(boardAdapter);
      const worker = new RunWorker(h.db, h.runStore, h.gateway, undefined, {
        onPresentation: deliverWithFallback,
        dataDir: h.dir,
        workerRegistry: registry,
      });
      const boardRun = h.spawnRun({ key: 'w3:board-nolib', criteria: [] });
      const nowIso = new Date().toISOString();
      h.db
        .prepare(
          `INSERT INTO boards (
             id, slug, title, icon, kind, pinned_to_rail, sort_order, entry_library_item_id,
             config_json, source_run_id, created_at, updated_at
           ) VALUES (?, ?, ?, 'layout-grid', 'html_app', 0, 0, NULL, ?, ?, ?, ?)`,
        )
        .run(
          'brd_nolib',
          'board-nolib',
          '无条目应用',
          JSON.stringify({ summary: '无库条目预览' }),
          boardRun.id,
          nowIso,
          nowIso,
        );
      await worker.drainQueuedRuns(3);
      expect(finishBoardRunId).toBe(boardRun.id);
      const msgRow = h.db
        .prepare(
          "SELECT content_json FROM messages WHERE role = 'ailora' AND run_id = ? ORDER BY created_at DESC LIMIT 1",
        )
        .get(boardRun.id) as { content_json: string } | undefined;
      expect(msgRow).toBeTruthy();
      const payload = JSON.parse(msgRow!.content_json) as {
        blocks?: Array<{ type: string; board_id?: string; items?: unknown[] }>;
      };
      const preview = payload.blocks?.find((b) => b.type === 'board_preview');
      expect(preview?.board_id).toBe('brd_nolib');
      expect((preview as { summary?: string } | undefined)?.summary).toBe('无库条目预览');
    } finally {
      h.cleanup();
    }
  });

  it('attaches no delivery bubble or partial-success summary when an interactive-app run fails', async () => {
    const h = createHarness();
    try {
      const bridge = createSqliteFallbackDeskBridge(h.db, h.dir, () => undefined);
      const adapter: WorkerAdapter = {
        kind: 'builtin',
        label: 'Failing App Worker',
        isAvailable: () => true,
        execute: async (spec, ctx) => {
          const pub = ctx.deskBridge?.publishLibraryItem({
            runId: spec.runId,
            title: '失败的应用产物',
            artifactKind: 'html_preview',
            mimeType: 'text/html',
            bytes: Buffer.from('<html><body>partial</body></html>', 'utf8'),
          });
          ctx.deskBridge?.flushEvents();
          return {
            status: 'failed',
            summary: '这次没能把应用做好：自检没有通过。',
            artifacts: pub
              ? [
                  {
                    path: 'library/failed.html',
                    title: '失败的应用产物',
                    artifactKind: 'html_preview' as const,
                    mimeType: 'text/html',
                    bytes: 37,
                    libraryItemId: pub.libraryItemId,
                  },
                ]
              : [],
            acceptancePassed: false,
            errorCode: 'ERR_ACCEPTANCE_FAILED',
            errorMessage: '自检没有通过',
          };
        },
      };
      const registry = new WorkerRegistry();
      registry.register(adapter);
      const worker = new RunWorker(h.db, h.runStore, h.gateway, undefined, {
        onPresentation: deliverWithFallback,
        dataDir: h.dir,
        workerRegistry: registry,
        deskBridge: bridge,
      });
      const run = h.spawnRun({ key: 'w3:app-fail', title: '做一个应用', criteria: ['通过自检'] });
      h.db
        .prepare(
          "INSERT INTO run_context (run_id, key, value_json, updated_at) VALUES (?, 'task_meta', ?, ?)",
        )
        .run(
          run.id,
          JSON.stringify({
            task_kind: 'interactive_app',
            intent: '做一个应用',
            delegate: { goal: '做一个应用', constraints: [], deliverables: [] },
          }),
          new Date().toISOString(),
        );
      await worker.drainQueuedRuns(3);
      const failRow = h.db
        .prepare('SELECT status, summary_md FROM runs WHERE id = ?')
        .get(run.id) as { status: string; summary_md: string };
      expect(failRow.status).toBe('failed');
      expect(failRow.summary_md).toBe(
        '这次「做一个应用」我还没能稳妥地做完，不想把没整理好的东西直接塞给你。我先停在这里；你说一声，我再重新整理一版。',
      );
      expect(failRow.summary_md).not.toContain('已经完成的部分');
      const chatRows = h.db
        .prepare(
          "SELECT content_json FROM messages WHERE role = 'ailora' AND run_id = ? ORDER BY created_at ASC",
        )
        .all(run.id) as Array<{ content_json: string }>;
      expect(chatRows.length).toBeGreaterThanOrEqual(1);
      for (const row of chatRows) {
        const parsed = JSON.parse(row.content_json) as { blocks?: unknown };
        expect(parsed.blocks).toBeUndefined();
        expect(row.content_json).not.toContain('delivery_group');
        expect(row.content_json).not.toContain('board_preview');
      }
    } finally {
      h.cleanup();
    }
  });

  it('refuses historical external adapters with read-only failure and no delivery', async () => {
    const h = createHarness();
    try {
      let executed = false;
      const adapter: WorkerAdapter = {
        kind: 'codex',
        label: 'Codex',
        isAvailable: () => true,
        execute: async () => {
          executed = true;
          return {
            status: 'completed',
            summary: '外部适配器已完成。',
            artifacts: [],
            acceptancePassed: true,
          };
        },
      };
      const registry = new WorkerRegistry();
      registry.register(adapter);
      const worker = new RunWorker(h.db, h.runStore, h.gateway, undefined, {
        onPresentation: deliverWithFallback,
        dataDir: h.dir,
        workerRegistry: registry,
      });
      const run = h.spawnRun({ key: 'w3:external-artifact', workerAdapter: 'codex' });
      await worker.drainQueuedRuns(3);
      expect(executed).toBe(false);
      const row = h.db.prepare('SELECT status FROM runs WHERE id = ?').get(run.id) as {
        status: string;
      };
      expect(row.status).toBe('failed');
      const audit = h.db
        .prepare(
          "SELECT metadata_json FROM audit_logs WHERE action = 'run.status.failed' AND target_ref = ? ORDER BY rowid DESC LIMIT 1",
        )
        .get(run.id) as { metadata_json: string } | undefined;
      expect(audit?.metadata_json ?? '').toContain('historical_adapter_read_only:codex');
      const rows = h.db
        .prepare('SELECT id FROM library_items WHERE source_run_id = ?')
        .all(run.id) as Array<{ id: string }>;
      expect(rows).toHaveLength(0);
      const msg = h.db
        .prepare(
          "SELECT content_json FROM messages WHERE role = 'ailora' AND run_id = ? ORDER BY created_at DESC LIMIT 1",
        )
        .get(run.id) as { content_json: string } | undefined;
      expect(msg?.content_json ?? '').not.toContain('delivery_group');
    } finally {
      h.cleanup();
    }
  });
});
