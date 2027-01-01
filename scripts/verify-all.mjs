#!/usr/bin/env node
/**
 * Parallelized repository verification runner (`pnpm verify`, ADR-0115).
 *
 * Runs independent static/hygiene/boundary/schema verification scripts concurrently to cut
 * wall-clock time 3-4x while preserving fail-closed nonzero exit and full failure diagnostics.
 *
 * Flags:
 *   --self-tests-only     Run only the 5 `--self-test` fixture suites (`pnpm verify:selftest`).
 *   --skip-self-tests     Run core checks only without the 5 `--self-test` fixture suites.
 *   --concurrency=N       Override parallel worker count (default 6).
 */
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = process.cwd();
const NODE = process.execPath;

const CORE_CHECKS = [
  { name: 'public-repo', cmd: NODE, args: ['scripts/check-public-repo.mjs'] },
  { name: 'adr-index', cmd: NODE, args: ['scripts/check-adr-index.mjs'] },
  { name: 'theme-css', cmd: NODE, args: ['scripts/generate-theme-css.mjs', '--check'] },
  { name: 'boundaries', cmd: NODE, args: ['scripts/check-boundaries.mjs'] },
  { name: 'foundation', cmd: NODE, args: ['scripts/check-foundation.mjs'] },
  { name: 'agents-docs', cmd: NODE, args: ['scripts/check-agents-docs.mjs'] },
  { name: 'self-handbook', cmd: NODE, args: ['scripts/check-self-handbook.mjs'] },
  { name: 'i18n', cmd: NODE, args: ['scripts/check-i18n.mjs'] },
  { name: 'ui-primitives', cmd: NODE, args: ['scripts/check-ui-primitives.mjs'] },
  { name: 'design-tokens', cmd: NODE, args: ['scripts/check-design-tokens.mjs'] },
  { name: 'user-copy', cmd: NODE, args: ['scripts/check-user-copy.mjs'] },
  { name: 'model-reasoning', cmd: NODE, args: ['scripts/check-model-reasoning.mjs'] },
];

const SELF_TESTS = [
  {
    name: 'boundaries:self-test',
    cmd: NODE,
    args: ['scripts/check-boundaries.mjs', '--self-test'],
  },
  {
    name: 'agents-docs:self-test',
    cmd: NODE,
    args: ['scripts/check-agents-docs.mjs', '--self-test'],
  },
  {
    name: 'self-handbook:self-test',
    cmd: NODE,
    args: ['scripts/check-self-handbook.mjs', '--self-test'],
  },
  { name: 'i18n:self-test', cmd: NODE, args: ['scripts/check-i18n.mjs', '--self-test'] },
  {
    name: 'design-tokens:self-test',
    cmd: NODE,
    args: ['scripts/check-design-tokens.mjs', '--self-test'],
  },
  { name: 'user-copy:self-test', cmd: NODE, args: ['scripts/check-user-copy.mjs', '--self-test'] },
];

function runOne(task) {
  return new Promise((resolveRun) => {
    const start = performance.now();
    const child = spawn(task.cmd, task.args, {
      cwd: ROOT,
      shell: task.shell === true,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.once('error', (err) => {
      resolveRun({
        name: task.name,
        ok: false,
        code: 1,
        ms: Math.round(performance.now() - start),
        stdout,
        stderr: `${stderr}\n${err.message}`.trim(),
      });
    });
    child.once('close', (code) => {
      resolveRun({
        name: task.name,
        ok: code === 0,
        code: code ?? 1,
        ms: Math.round(performance.now() - start),
        stdout: stdout.trim(),
        stderr: stderr.trim(),
      });
    });
  });
}

async function runPool(tasks, concurrency) {
  const results = new Array(tasks.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
    while (cursor < tasks.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await runOne(tasks[idx]);
    }
  });
  await Promise.all(workers);
  return results;
}

async function main() {
  const args = process.argv.slice(2);
  const selfTestsOnly = args.includes('--self-tests-only');
  const skipSelfTests = args.includes('--skip-self-tests');
  const concArg = args.find((a) => a.startsWith('--concurrency='));
  const concurrency = Math.max(
    1,
    Math.min(12, Number.parseInt(concArg?.split('=')[1] ?? '6', 10) || 6),
  );

  const startedAt = performance.now();
  const tasks = [];

  if (selfTestsOnly) {
    tasks.push(...SELF_TESTS);
  } else {
    tasks.push(...CORE_CHECKS);
    if (!skipSelfTests) tasks.push(...SELF_TESTS);
    tasks.push(
      process.platform === 'win32'
        ? {
            name: 'schemas',
            cmd: process.env.ComSpec || 'cmd.exe',
            args: ['/d', '/s', '/c', 'pnpm', 'check:schemas'],
          }
        : {
            name: 'schemas',
            cmd: 'pnpm',
            args: ['check:schemas'],
          },
    );
  }

  const results = await runPool(tasks, concurrency);
  const failed = results.filter((r) => !r.ok);
  const totalMs = Math.round(performance.now() - startedAt);

  for (const res of results) {
    const status = res.ok ? 'PASS' : 'FAIL';
    console.log(`[verify] ${status} ${res.name} (${res.ms}ms)`);
    if (!res.ok) {
      if (res.stdout) console.error(res.stdout);
      if (res.stderr) console.error(res.stderr);
    }
  }

  if (failed.length > 0) {
    console.error(
      `[verify] FAILED: ${failed.length}/${results.length} check(s) failed in ${totalMs}ms (${failed.map((f) => f.name).join(', ')}).`,
    );
    process.exitCode = 1;
    return;
  }

  console.log(
    `[verify] OK: ${results.length}/${results.length} check(s) passed in ${totalMs}ms (concurrency=${concurrency}).`,
  );
}

if (resolve(process.argv[1] ?? '') === resolve(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    console.error(`[verify] FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
