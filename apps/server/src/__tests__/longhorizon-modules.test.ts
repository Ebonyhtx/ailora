import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import {
  buildContextCompaction,
  buildResumeContextSection,
  loadRollingContext,
  retrieveRelevantContext,
} from '../worker/context-compaction.js';
import {
  isSafeGitBranchName,
  isSafeGitRef,
  resolveGitWorkspacePath,
  runUnifiedGitAction,
  validateGitMessage,
} from '../worker/git-tool.js';
import { searchWorkspace, searchWorkspaceTypeScript } from '../worker/search-engine.js';
import {
  createWorkspaceSnapshot,
  diffWorkspaceSnapshot,
  findPreMutationSnapshot,
  listWorkspaceSnapshots,
  restoreWorkspaceSnapshot,
} from '../worker/workspace-snapshots.js';

function seedRun(db: DatabaseSync, runId: string): string {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO runs (id, thread_id, idempotency_key, trace_id, title, mode, status, created_at, updated_at)
     VALUES (?, 'thread_main', ?, ?, ?, 'react', 'running', ?, ?)`,
  ).run(runId, `idem_${runId}`, `trace_${runId}`, 'Long-horizon module test', now, now);
  return runId;
}

function tempDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `ailora-${label}-`));
}

describe('ADR-0034 long-horizon primitives', () => {
  it('creates, diffs, lists and restores workspace snapshots with containment', async () => {
    const dataDir = tempDir('snapshots');
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const runId = seedRun(db, 'run_snap_test');
      const workspaceSubdir = `tasks/${runId}`;
      const workspaceDir = join(dataDir, 'tasks', runId);
      mkdirSync(join(workspaceDir, 'src'), { recursive: true });
      mkdirSync(join(workspaceDir, 'node_modules'), { recursive: true });
      mkdirSync(join(workspaceDir, '.git'), { recursive: true });
      mkdirSync(join(workspaceDir, 'tool-outputs'), { recursive: true });
      writeFileSync(join(workspaceDir, 'README.md'), '# Original\n', 'utf8');
      writeFileSync(join(workspaceDir, 'src/a.ts'), 'export const a = 1;\n', 'utf8');
      writeFileSync(join(workspaceDir, 'node_modules/dep.js'), 'module.exports = 1;\n', 'utf8');
      writeFileSync(join(workspaceDir, '.git/config'), '[core]\n', 'utf8');
      writeFileSync(join(workspaceDir, 'tool-outputs/log.txt'), 'runtime log\n', 'utf8');

      const snapshot = createWorkspaceSnapshot({
        db,
        dataDir,
        workspaceSubdir,
        runId,
        label: 'pre-mutation',
      });
      expect(snapshot.id).toMatch(/^wsnap_/);
      expect(snapshot.file_count).toBe(2);
      expect(snapshot.manifest.files.map((file) => file.path)).toEqual(['README.md', 'src/a.ts']);
      expect(snapshot.manifest.files.every((file) => file.sha256.length === 64)).toBe(true);

      const listed = listWorkspaceSnapshots(db, runId);
      expect(listed).toHaveLength(1);
      expect(listed[0]?.id).toBe(snapshot.id);
      expect(listed[0]?.file_count).toBe(2);
      expect(findPreMutationSnapshot(db, runId)?.id).toBe(snapshot.id);

      writeFileSync(join(workspaceDir, 'src/a.ts'), 'export const a = 2;\n', 'utf8');
      unlinkSync(join(workspaceDir, 'README.md'));
      writeFileSync(join(workspaceDir, 'src/new.ts'), 'export const fresh = true;\n', 'utf8');
      writeFileSync(join(workspaceDir, 'tool-outputs/new.txt'), 'after snapshot\n', 'utf8');

      const diff = diffWorkspaceSnapshot({
        db,
        dataDir,
        workspaceSubdir,
        runId,
        snapshotId: snapshot.id,
      });
      expect(diff.added).toEqual(['src/new.ts']);
      expect(diff.removed).toEqual(['README.md']);
      expect(diff.modified).toEqual(['src/a.ts']);

      const restored = restoreWorkspaceSnapshot({
        db,
        dataDir,
        workspaceSubdir,
        runId,
        snapshotId: snapshot.id,
      });
      expect(restored.restored_files).toEqual(['README.md', 'src/a.ts']);
      expect(restored.removed_files).toEqual(['src/new.ts']);
      expect(readFileSync(join(workspaceDir, 'src/a.ts'), 'utf8')).toBe('export const a = 1;\n');
      expect(readFileSync(join(workspaceDir, 'README.md'), 'utf8')).toBe('# Original\n');
      expect(listWorkspaceSnapshots(db, runId)).toHaveLength(1);
    } finally {
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('runs unified git actions with safe argument validation in a temporary workspace', async () => {
    const root = tempDir('git');
    try {
      const workspaceDir = join(root, 'repo');
      const init = await runUnifiedGitAction({
        workspaceDir,
        action: 'init',
        args: { initial_branch: 'main' },
      });
      expect(init.ok).toBe(true);

      writeFileSync(join(workspaceDir, 'a.txt'), 'hello\n', 'utf8');
      const untracked = await runUnifiedGitAction({ workspaceDir, action: 'status' });
      expect(untracked.ok).toBe(true);
      const untrackedData = untracked.data as {
        clean: boolean;
        changes: Array<{ status: string; path: string }>;
      };
      expect(untrackedData.clean).toBe(false);
      expect(untrackedData.changes.map((change) => change.path)).toContain('a.txt');

      const added = await runUnifiedGitAction({
        workspaceDir,
        action: 'add',
        args: { paths: ['a.txt'] },
      });
      expect(added.ok).toBe(true);
      const committed = await runUnifiedGitAction({
        workspaceDir,
        action: 'commit',
        args: { message: 'initial commit' },
      });
      expect(committed.ok).toBe(true);

      const clean = await runUnifiedGitAction({ workspaceDir, action: 'status' });
      const cleanData = clean.data as { clean: boolean; branch: string | null };
      expect(cleanData.clean).toBe(true);
      expect(cleanData.branch ?? '').toContain('main');

      const branchCreated = await runUnifiedGitAction({
        workspaceDir,
        action: 'branch',
        args: { name: 'feature/test' },
      });
      expect(branchCreated.ok).toBe(true);
      const branches = await runUnifiedGitAction({
        workspaceDir,
        action: 'branch',
        args: { list: true },
      });
      const branchData = branches.data as { branches: string[] };
      expect(branchData.branches).toContain('feature/test');

      expect(
        (
          await runUnifiedGitAction({
            workspaceDir,
            action: 'checkout',
            args: { name: 'feature/test' },
          })
        ).ok,
      ).toBe(true);
      writeFileSync(join(workspaceDir, 'b.txt'), 'feature work\n', 'utf8');
      expect(
        (
          await runUnifiedGitAction({
            workspaceDir,
            action: 'add',
            args: { path: 'b.txt' },
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await runUnifiedGitAction({
            workspaceDir,
            action: 'commit',
            args: { message: 'feature commit' },
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await runUnifiedGitAction({
            workspaceDir,
            action: 'checkout',
            args: { name: 'main' },
          })
        ).ok,
      ).toBe(true);
      const merged = await runUnifiedGitAction({
        workspaceDir,
        action: 'merge',
        args: { name: 'feature/test', no_ff: true },
      });
      expect(merged.ok).toBe(true);

      const log = await runUnifiedGitAction({
        workspaceDir,
        action: 'log',
        args: { limit: 10 },
      });
      expect(log.ok).toBe(true);
      const logData = log.data as { commits: Array<{ subject: string }> };
      expect(logData.commits.length).toBeGreaterThanOrEqual(3);
      expect(logData.commits.some((commit) => commit.subject === 'feature commit')).toBe(true);

      writeFileSync(join(workspaceDir, 'a.txt'), 'hello\nworld\n', 'utf8');
      const diff = await runUnifiedGitAction({
        workspaceDir,
        action: 'diff',
        args: { path: 'a.txt' },
      });
      expect(diff.ok).toBe(true);
      expect(diff.stdout ?? '').toContain('+world');

      const show = await runUnifiedGitAction({
        workspaceDir,
        action: 'show',
        args: { ref: 'HEAD', stat: true },
      });
      expect(show.ok).toBe(true);

      // Validation helpers and injection defenses.
      expect(isSafeGitBranchName('feature/ok-1')).toBe(true);
      expect(isSafeGitBranchName('-danger')).toBe(false);
      expect(isSafeGitBranchName('a..b')).toBe(false);
      expect(isSafeGitRef('HEAD~1')).toBe(true);
      expect(isSafeGitRef('--exec=evil')).toBe(false);
      expect(validateGitMessage('')).toMatchObject({ ok: false });
      expect(validateGitMessage('x'.repeat(2001))).toMatchObject({ ok: false });
      expect(resolveGitWorkspacePath(workspaceDir, '../outside.txt').ok).toBe(false);
      expect(resolveGitWorkspacePath(workspaceDir, '.git/config').ok).toBe(false);

      const dangerous = await runUnifiedGitAction({
        workspaceDir,
        action: 'status',
        args: { config: 'core.sshCommand=evil' },
      });
      expect(dangerous.ok).toBe(false);
      const traversal = await runUnifiedGitAction({
        workspaceDir,
        action: 'add',
        args: { path: '../outside.txt' },
      });
      expect(traversal.ok).toBe(false);
      const emptyMessage = await runUnifiedGitAction({
        workspaceDir,
        action: 'commit',
        args: { message: '' },
      });
      expect(emptyMessage.ok).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it('searches workspaces with include/exclude/context/multiline/max hits in both engines', async () => {
    const root = tempDir('search');
    try {
      mkdirSync(join(root, 'src'), { recursive: true });
      mkdirSync(join(root, 'docs'), { recursive: true });
      mkdirSync(join(root, 'node_modules'), { recursive: true });
      mkdirSync(join(root, '.git'), { recursive: true });
      mkdirSync(join(root, '.snapshots'), { recursive: true });
      writeFileSync(
        join(root, 'src/a.ts'),
        ['const alpha = 1;', "const Needle = 'target';", 'const omega = 3;', ''].join('\n'),
        'utf8',
      );
      writeFileSync(join(root, 'src/b.ts'), "const NeedleTwo = 'target';\n", 'utf8');
      writeFileSync(join(root, 'docs/notes.md'), 'Needle in docs\n', 'utf8');
      writeFileSync(join(root, 'node_modules/skip.ts'), 'Needle skipped\n', 'utf8');
      writeFileSync(join(root, '.git/config'), 'Needle hidden\n', 'utf8');
      writeFileSync(join(root, '.snapshots/snap.ts'), 'Needle snapshot\n', 'utf8');
      writeFileSync(
        join(root, 'src/many.ts'),
        ['hit one', 'hit two', 'hit three', ''].join('\n'),
        'utf8',
      );
      writeFileSync(
        join(root, 'src/multi.ts'),
        ['const start = 1;', 'const mid = 2;', 'const end = 3;', ''].join('\n'),
        'utf8',
      );
      writeFileSync(join(root, 'src/literal.ts'), 'a.b[0] + (x)\n', 'utf8');
      writeFileSync(join(root, 'src/binary.ts'), 'Needle\u0000binary\n', 'utf8');

      const basic = await searchWorkspace({
        workspaceDir: root,
        query: 'needle',
        include: ['*.ts'],
        contextLines: 1,
      });
      expect(['ripgrep', 'typescript']).toContain(basic.engine);
      expect(basic.hits.map((hit) => hit.path)).toEqual(['src/a.ts', 'src/b.ts']);
      const firstHit = basic.hits[0];
      expect(firstHit?.line).toBe(2);
      expect(firstHit?.text).toBe("const Needle = 'target';");
      expect(firstHit?.context_before).toEqual(['const alpha = 1;']);
      expect(firstHit?.context_after).toEqual(['const omega = 3;']);

      const excluded = await searchWorkspace({
        workspaceDir: root,
        query: 'needle',
        include: ['*.ts'],
        exclude: ['src/b.ts'],
      });
      expect(excluded.hits.map((hit) => hit.path)).toEqual(['src/a.ts']);

      const fallbackBasic = await searchWorkspaceTypeScript({
        workspaceDir: root,
        query: 'needle',
        include: ['*.ts'],
        contextLines: 1,
      });
      expect(fallbackBasic.engine).toBe('typescript');
      expect(fallbackBasic.hits).toEqual(basic.hits);

      const multiline = await searchWorkspace({
        workspaceDir: root,
        query: 'const start[\\s\\S]*?const end = 3;',
        regex: true,
        multiline: true,
        include: ['src/multi.ts'],
      });
      expect(['ripgrep', 'typescript']).toContain(multiline.engine);
      expect(multiline.hits).toHaveLength(1);
      expect(multiline.hits[0]?.line).toBe(1);
      expect(multiline.hits[0]?.text).toContain('const start = 1;');
      expect(multiline.hits[0]?.text).toContain('const end = 3;');

      const fallbackMultiline = await searchWorkspaceTypeScript({
        workspaceDir: root,
        query: 'const start[\\s\\S]*?const end = 3;',
        regex: true,
        multiline: true,
        include: ['src/multi.ts'],
      });
      expect(fallbackMultiline.engine).toBe('typescript');
      expect(fallbackMultiline.hits).toHaveLength(1);
      expect(fallbackMultiline.hits[0]?.line).toBe(1);
      expect(fallbackMultiline.hits[0]?.text).toContain('const end = 3;');

      const capped = await searchWorkspace({
        workspaceDir: root,
        query: 'hit ',
        include: ['src/many.ts'],
        maxHits: 2,
      });
      expect(capped.hits).toHaveLength(2);
      expect(capped.truncated).toBe(true);

      const fallbackCapped = await searchWorkspaceTypeScript({
        workspaceDir: root,
        query: 'hit ',
        include: ['src/many.ts'],
        maxHits: 2,
      });
      expect(fallbackCapped.hits).toHaveLength(2);
      expect(fallbackCapped.truncated).toBe(true);

      const literal = await searchWorkspaceTypeScript({
        workspaceDir: root,
        query: 'a.b[0]',
        literal: true,
        include: ['src/literal.ts'],
      });
      expect(literal.hits).toHaveLength(1);
      expect(literal.hits[0]?.text).toContain('a.b[0]');

      const limited = await searchWorkspaceTypeScript({
        workspaceDir: root,
        query: 'needle',
        include: ['src/*.ts'],
        maxFiles: 1,
      });
      expect(limited.truncated).toBe(true);
      expect(limited.files_searched).toBe(1);
      expect(limited.hits.every((hit) => hit.path === 'src/a.ts')).toBe(true);

      const missing = await searchWorkspace({
        workspaceDir: join(root, 'does-not-exist'),
        query: 'needle',
      });
      expect(missing.error).toBeTruthy();
      expect(missing.hits).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('compacts rolling context, retrieves document excerpts and builds resume sections', async () => {
    const root = tempDir('context');
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const runId = seedRun(db, 'run_ctx_test');
      const now = new Date().toISOString();
      const insertStep = db.prepare(
        `INSERT INTO run_steps
           (id, run_id, step_index, name, capability, status, idempotency_key,
            detail_md, meta_json, error_code, output_ref, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insertStep.run(
        'step_1',
        runId,
        1,
        'Read source file',
        'worker.read',
        'succeeded',
        'idem_step_1',
        'Read src/a.ts with 12 lines.',
        JSON.stringify({ path: 'src/a.ts' }),
        null,
        null,
        now,
        now,
      );
      insertStep.run(
        'step_2',
        runId,
        2,
        'Write report',
        'worker.write',
        'succeeded',
        'idem_step_2',
        'Wrote output/report.md cleanly.',
        JSON.stringify({ path: 'output/report.md' }),
        null,
        'out/step2.txt',
        now,
        now,
      );
      insertStep.run(
        'step_3',
        runId,
        3,
        'Run build',
        'worker.shell',
        'failed',
        'idem_step_3',
        'tsc failed with error TS1',
        JSON.stringify({ command: 'pnpm build' }),
        'ERR_BUILD',
        'out/step3.txt',
        now,
        now,
      );
      insertStep.run(
        'step_4',
        runId,
        4,
        'Edit source file',
        'worker.edit',
        'succeeded',
        'idem_step_4',
        'Updated src/a.ts after review.',
        JSON.stringify({ path: 'src/a.ts' }),
        null,
        null,
        now,
        now,
      );

      db.prepare(
        `INSERT INTO run_plan_steps
           (id, run_id, seq, title, summary, status, acceptance_criterion, evidence_json,
            depends_on_json, owner_run_id, artifact_refs_json, parallel_group, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, '[]', ?, NULL, ?, ?, ?)`,
      ).run(
        'plan_1',
        runId,
        1,
        'Draft report',
        'Create outline',
        'done',
        null,
        '[]',
        '["art_1"]',
        null,
        now,
      );
      db.prepare(
        `INSERT INTO run_plan_steps
           (id, run_id, seq, title, summary, status, acceptance_criterion, evidence_json,
            depends_on_json, owner_run_id, artifact_refs_json, parallel_group, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, '[]', ?, NULL, ?, ?, ?)`,
      ).run(
        'plan_2',
        runId,
        2,
        'Publish report',
        'Deliver final markdown',
        'pending',
        'Report exists',
        '["plan_1"]',
        '["art_1"]',
        'group-a',
        now,
      );

      db.prepare(
        `INSERT INTO library_items
           (id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path,
            bytes, tags_json, created_at)
         VALUES (?, ?, ?, 'markdown', 'text/markdown', ?, ?, ?, '[]', ?)`,
      ).run('art_1', runId, 'Final Report', 'hash_art_1', 'library/final.md', 512, now);

      db.prepare(
        `INSERT INTO run_checkpoints
           (checkpoint_id, run_id, parent_id, step_index, durability, state_json, next_step, created_at)
         VALUES (?, ?, NULL, ?, 'async', ?, ?, ?)`,
      ).run(
        'chk_resume',
        runId,
        4,
        JSON.stringify({ intent: 'Complete the long horizon task' }),
        'Publish report',
        new Date(Date.now() + 1_000).toISOString(),
      );

      const rolling = buildContextCompaction(db, runId);
      expect(rolling.covered_step_index).toBe(4);
      expect(rolling.summary_md).toContain('Read source file');
      expect(rolling.summary_md).toContain('src/a.ts');
      expect(rolling.summary_md).toContain('out/step2.txt');
      expect(rolling.summary_md).toContain('Final Report');
      expect(rolling.summary_md.length).toBeLessThanOrEqual(6_000);

      const fileEvidence = rolling.evidence.filter(
        (entry) => entry.kind === 'file' && entry.ref === 'src/a.ts',
      );
      expect(fileEvidence).toHaveLength(1);
      expect(fileEvidence[0]?.step_index).toBe(4);
      expect(
        rolling.evidence.some((entry) => entry.kind === 'artifact' && entry.ref === 'art_1'),
      ).toBe(true);
      expect(rolling.evidence.some((entry) => entry.kind === 'command')).toBe(true);

      const loaded = loadRollingContext(db, runId);
      expect(loaded).toEqual(rolling);

      const retrieved = retrieveRelevantContext(db, runId, 'src/a.ts', { limit: 5 });
      expect(retrieved.excerpts.length).toBeGreaterThan(0);
      expect(retrieved.promptSection).toContain('<context_recall');
      expect(retrieved.promptSection.length).toBeLessThanOrEqual(4_000);
      expect(
        retrieved.excerpts.reduce((sum, excerpt) => sum + excerpt.text.length, 0),
      ).toBeLessThanOrEqual(4_000);

      const workspaceDir = join(root, 'ws');
      mkdirSync(join(workspaceDir, 'notes'), { recursive: true });
      writeFileSync(
        join(workspaceDir, 'notes/plan.md'),
        '# Plan\n\nThe zephyr milestone needs a checklist.\n',
        'utf8',
      );
      const workspaceRetrieved = retrieveRelevantContext(db, runId, 'zephyr', {
        workspaceDir,
      });
      expect(workspaceRetrieved.excerpts[0]?.source).toBe('file:notes/plan.md');
      expect(workspaceRetrieved.excerpts[0]?.text).toContain('zephyr');

      const resume = buildResumeContextSection(db, runId);
      expect(resume).toContain('<resume_context');
      expect(resume).toContain('Rolling summary through step 4');
      expect(resume).toContain('Draft report');
      expect(resume).toContain('Publish report');
      expect(resume).toContain('depends_on=[plan_1]');
      expect(resume).toContain('artifacts=[art_1]');
      expect(resume).toContain('parallel_group=group-a');
      expect(resume).toContain('next_step: Publish report');
      expect(resume).toContain('intent: Complete the long horizon task');
      expect(resume.length).toBeLessThanOrEqual(8_000);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps repeated context compaction flat and bounded without nested summaries', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const runId = seedRun(db, 'run_ctx_flat');
      const now = new Date().toISOString();
      const insertStep = db.prepare(
        `INSERT INTO run_steps
           (id, run_id, step_index, name, capability, status, idempotency_key,
            detail_md, meta_json, error_code, output_ref, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, 'succeeded', ?, ?, ?, NULL, NULL, ?, ?)`,
      );
      let summary = '';
      for (let batch = 0; batch < 4; batch += 1) {
        for (let offset = 1; offset <= 20; offset += 1) {
          const index = batch * 20 + offset;
          insertStep.run(
            `step_flat_${index}`,
            runId,
            index,
            `查阅资料 ${index}`,
            'worker.read_library',
            `idem_flat_${index}`,
            `读取第 ${index} 份收藏文件并梳理要点 ${'细节 '.repeat(30)}`,
            JSON.stringify({ item_id: `lib_${index}`, path: `library/file-${index}.md` }),
            now,
            now,
          );
        }
        summary = buildContextCompaction(db, runId).summary_md;
      }
      expect(summary).toContain('Rolling summary through step 80.');
      expect(summary).toContain('查阅资料 80');
      expect(summary).not.toContain('Earlier summary:');
      expect(summary.match(/Rolling summary through step/g)?.length).toBe(1);
      expect(summary.length).toBeLessThanOrEqual(6_000);
    } finally {
      db.close();
    }
  });

  it('extracts declarations across TS/Python/Rust/Go files with symbols-only search', async () => {
    const dir = tempDir('symbols');
    const nl = String.fromCharCode(10);
    try {
      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(
        join(dir, 'src/app.ts'),
        [
          'export interface ComputeOptions { limit: number }',
          'export function computeTotal(values: number[]) { return values.length; }',
          'export const computeLabel = "total";',
          'class ComputeRunner { run() { return 1; } }',
        ].join(nl),
        'utf8',
      );
      writeFileSync(
        join(dir, 'src/tool.py'),
        ['class ComputeEngine:', '    def compute_value(self):', '        return 1'].join(nl),
        'utf8',
      );
      writeFileSync(
        join(dir, 'src/lib.rs'),
        'pub fn compute_sum(xs: &[i32]) -> i32 { xs.len() as i32 }',
        'utf8',
      );
      writeFileSync(join(dir, 'src/main.go'), 'func computeAll() int { return 1 }', 'utf8');
      writeFileSync(
        join(dir, 'notes.txt'),
        'computeTotal should not be parsed as a symbol',
        'utf8',
      );
      const res = await searchWorkspace({
        workspaceDir: dir,
        query: 'compute',
        symbols: true,
        caseSensitive: false,
      });
      expect(res.engine).toBe('typescript');
      const names = res.hits.map((hit) => `${hit.path}:${hit.line}`).sort();
      expect(names).toEqual([
        'src/app.ts:1',
        'src/app.ts:2',
        'src/app.ts:3',
        'src/app.ts:4',
        'src/lib.rs:1',
        'src/main.go:1',
        'src/tool.py:1',
        'src/tool.py:2',
      ]);
      const exact = await searchWorkspace({
        workspaceDir: dir,
        query: '^computeTotal$',
        symbols: true,
        regex: true,
      });
      expect(exact.hits.map((h) => h.path)).toEqual(['src/app.ts']);
      expect(exact.hits[0]?.text).toContain('function computeTotal');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
