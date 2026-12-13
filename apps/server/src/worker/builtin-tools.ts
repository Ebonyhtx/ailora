import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import { InteractionQuestionSchema } from '@ailora/protocol';
import { guessMimeType, isBlockedFsPath, resolveSafeDataPath } from '../config/workspace-fs.js';
import { appendAuditLog, withImmediateTx } from '../db/index.js';
import type { WorkerDeliverable, WorkerExecutionContext, WorkerTaskSpec } from './adapter.js';
import { spillLargeToolOutput } from './tool-contracts.js';
import { sanitizeBoardHtml, verifyInteractiveAppHtml } from './skills/interactive-app.js';

const execFileAsync = promisify(execFile);
const SKIP_WALK_DIRS = new Set(['node_modules', '.git', 'dist', 'vault', 'logs']);
const SENSITIVE_ENV_KEY_RE =
  /(?:KEY|TOKEN|SECRET|PASS|CREDENTIAL|AUTH|COOKIE|PRIVATE|DATABASE|MASTER)/i;

export interface ApplyPatchHunk {
  readonly target: string;
  readonly replacement: string;
}

export interface FuzzyMatchResult {
  readonly content: string;
  readonly matchTier: 1 | 2 | 3 | 4;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function findAllOccurrences(haystack: string, needle: string): number[] {
  const offsets: number[] = [];
  if (!needle) return offsets;
  let pos = 0;
  for (;;) {
    const idx = haystack.indexOf(needle, pos);
    if (idx < 0) break;
    offsets.push(idx);
    pos = idx + Math.max(1, needle.length);
  }
  return offsets;
}

function splitLinesPreserve(text: string): {
  readonly eol: '\r\n' | '\n';
  readonly lines: string[];
} {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  return { eol, lines: text.split(/\r?\n/) };
}

function normalizeIndent(lines: readonly string[]): string[] {
  const indents = lines
    .filter((l) => l.trim().length > 0)
    .map((l) => /^[\t ]*/.exec(l)?.[0].length ?? 0);
  const minIndent = indents.length > 0 ? Math.min(...indents) : 0;
  return lines.map((l) => (l.length >= minIndent ? l.slice(minIndent).trimEnd() : l.trimEnd()));
}

/**
 * Four-tier fuzzy block matcher with strict ambiguity rejection:
 * Tier 1: Exact substring match
 * Tier 2: Line-trimmed match
 * Tier 3: Relative indentation-normalized match
 * Tier 4: Anchored head/tail line match (for >= 3-line hunks)
 */
export function applyFuzzyPatchHunk(
  sourceText: string,
  hunk: ApplyPatchHunk,
):
  | { readonly ok: true; readonly result: FuzzyMatchResult }
  | { readonly ok: false; readonly error: string } {
  const { target, replacement } = hunk;
  if (!target) {
    return { ok: false, error: 'Patch target cannot be empty.' };
  }

  // Tier 1: Exact substring match
  const exactOffsets = findAllOccurrences(sourceText, target);
  if (exactOffsets.length === 1) {
    const start = exactOffsets[0]!;
    return {
      ok: true,
      result: {
        content: sourceText.slice(0, start) + replacement + sourceText.slice(start + target.length),
        matchTier: 1,
      },
    };
  }
  if (exactOffsets.length > 1) {
    return {
      ok: false,
      error: `Patch target matched ${exactOffsets.length} locations; include more surrounding context.`,
    };
  }

  const src = splitLinesPreserve(sourceText);
  const tgt = splitLinesPreserve(target);
  const repLines = replacement.split(/\r?\n/);
  const n = tgt.lines.length;
  if (n === 0 || src.lines.length < n) {
    return { ok: false, error: 'Patch target not found in file.' };
  }

  // Tier 2: Line-trimmed match
  const trimmedTarget = tgt.lines.map((l) => l.trim());
  const tier2Hits: number[] = [];
  for (let i = 0; i <= src.lines.length - n; i += 1) {
    let matched = true;
    for (let j = 0; j < n; j += 1) {
      if (src.lines[i + j]!.trim() !== trimmedTarget[j]) {
        matched = false;
        break;
      }
    }
    if (matched) tier2Hits.push(i);
  }
  if (tier2Hits.length === 1) {
    const idx = tier2Hits[0]!;
    const nextLines = [...src.lines.slice(0, idx), ...repLines, ...src.lines.slice(idx + n)];
    return {
      ok: true,
      result: { content: nextLines.join(src.eol), matchTier: 2 },
    };
  }

  // Tier 3: Relative indentation-normalized match (also disambiguates multiple Tier-2 hits)
  const normTarget = normalizeIndent(tgt.lines);
  const tier3Hits: number[] = [];
  for (let i = 0; i <= src.lines.length - n; i += 1) {
    const slice = normalizeIndent(src.lines.slice(i, i + n));
    if (slice.every((line, idx) => line === normTarget[idx])) {
      tier3Hits.push(i);
    }
  }
  if (tier3Hits.length === 1) {
    const idx = tier3Hits[0]!;
    const baseIndent = /^[\t ]*/.exec(src.lines[idx] ?? '')?.[0] ?? '';
    const repNorm = normalizeIndent(repLines).map((l) => (l ? `${baseIndent}${l}` : l));
    const nextLines = [...src.lines.slice(0, idx), ...repNorm, ...src.lines.slice(idx + n)];
    return {
      ok: true,
      result: { content: nextLines.join(src.eol), matchTier: 3 },
    };
  }
  if (tier3Hits.length > 1) {
    return {
      ok: false,
      error: `Patch target matched ${tier3Hits.length} blocks after indent normalization.`,
    };
  }
  if (tier2Hits.length > 1) {
    return {
      ok: false,
      error: `Patch target matched ${tier2Hits.length} blocks after whitespace trimming.`,
    };
  }

  // Tier 4: Anchored first/last line match for multi-line blocks (>= 3 lines)
  if (n >= 3) {
    const firstTrim = trimmedTarget[0]!;
    const lastTrim = trimmedTarget[n - 1]!;
    if (firstTrim && lastTrim) {
      const tier4Hits: number[] = [];
      for (let i = 0; i <= src.lines.length - n; i += 1) {
        if (src.lines[i]!.trim() === firstTrim && src.lines[i + n - 1]!.trim() === lastTrim) {
          tier4Hits.push(i);
        }
      }
      if (tier4Hits.length === 1) {
        const idx = tier4Hits[0]!;
        const nextLines = [...src.lines.slice(0, idx), ...repLines, ...src.lines.slice(idx + n)];
        return {
          ok: true,
          result: { content: nextLines.join(src.eol), matchTier: 4 },
        };
      }
    }
  }

  return { ok: false, error: 'Patch target did not match any block in file.' };
}

export function resolveWorkerFile(
  dataDir: string,
  workspaceSubdir: string,
  rawPath: string,
): { readonly absPath: string; readonly relPosix: string } {
  const trimmed = rawPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!trimmed || trimmed === '.') {
    return resolveSafeDataPath(dataDir, workspaceSubdir);
  }
  if (
    trimmed.startsWith('tasks/') ||
    trimmed.startsWith('library/') ||
    trimmed.startsWith('memory/') ||
    trimmed.startsWith('notes/')
  ) {
    return resolveSafeDataPath(dataDir, trimmed);
  }
  return resolveSafeDataPath(dataDir, `${workspaceSubdir}/${trimmed}`);
}

function atomicWriteUtf8(absPath: string, content: string): void {
  mkdirSync(dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.tmp-${randomUUID().slice(0, 6)}`;
  writeFileSync(tmpPath, content, 'utf8');
  renameSync(tmpPath, absPath);
}

function globToRegExp(pattern: string): RegExp {
  const esc = pattern
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/[.+^${}()|[\]]/g, '\\$&')
    .replace(/\*\*/g, '<<GLOBSTAR>>')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/<<GLOBSTAR>>/g, '.*');
  return new RegExp(`^/?${esc}$`, 'i');
}

function walkSafeFiles(rootDir: string, startSubdir: string, limit = 400): string[] {
  const base = resolveSafeDataPath(rootDir, startSubdir);
  if (!existsSync(base.absPath)) return [];
  const results: string[] = [];

  const visit = (absDir: string, relDir: string) => {
    if (results.length >= limit) return;
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (results.length >= limit) break;
      if (SKIP_WALK_DIRS.has(ent.name) || isBlockedFsPath(ent.name)) continue;
      const childRel = relDir ? `${relDir}/${ent.name}` : ent.name;
      const childAbs = join(absDir, ent.name);
      if (ent.isDirectory()) {
        visit(childAbs, childRel);
      } else if (ent.isFile()) {
        results.push(childRel);
      }
    }
  };

  const st = statSync(base.absPath);
  if (st.isFile()) {
    results.push(base.relPosix.replace(/^\//, ''));
  } else if (st.isDirectory()) {
    visit(base.absPath, base.relPosix.replace(/^\//, ''));
  }
  return results;
}

function isSandboxShellAllowed(db: DatabaseSync): boolean {
  const row = db.prepare("SELECT value FROM system_meta WHERE key = 'approval_policy_v1'").get() as
    { value: string } | undefined;
  if (!row) return false;
  try {
    const parsed = JSON.parse(row.value) as { sandbox_exec?: string };
    return parsed.sandbox_exec === 'allow';
  } catch {
    return false;
  }
}

function buildScrubbedEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || SENSITIVE_ENV_KEY_RE.test(k)) continue;
    env[k] = v;
  }
  env['CI'] = '1';
  return env;
}

function isPrivateOrLocalHostname(urlStr: string): boolean {
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return true;
    const h = u.hostname.toLowerCase();
    return (
      h === 'localhost' ||
      h === '127.0.0.1' ||
      h === '::1' ||
      h.startsWith('10.') ||
      h.startsWith('192.168.') ||
      h.startsWith('169.254.') ||
      /^172\.(?:1[6-9]|2\d|3[01])\./.test(h) ||
      h.endsWith('.local') ||
      h.endsWith('.internal')
    );
  } catch {
    return true;
  }
}

export interface WorkerToolsSessionState {
  readonly readHashes: Map<string, string>;
  readonly writtenPaths: Set<string>;
  readonly deliverables: WorkerDeliverable[];
  finishSummary: string | null;
  finishAccepted: boolean;
}

/**
 * Constructs the 12 universal core tools + `finish` for Ailora's built-in General Worker Agent.
 */
export function createBuiltinWorkerTools(
  spec: WorkerTaskSpec,
  ctx: WorkerExecutionContext,
): { readonly tools: ToolSet; readonly state: WorkerToolsSessionState } {
  const workspaceDir = resolveSafeDataPath(ctx.dataDir, spec.workspaceSubdir).absPath;
  mkdirSync(workspaceDir, { recursive: true });

  const state: WorkerToolsSessionState = {
    readHashes: new Map<string, string>(),
    writtenPaths: new Set<string>(),
    deliverables: [],
    finishSummary: null,
    finishAccepted: false,
  };

  const trackStep = (name: string, capability: string, ok: boolean, keyInput?: unknown) => {
    const toolHash =
      keyInput !== undefined
        ? sha256Hex(`${capability}:${JSON.stringify(keyInput)}`).slice(0, 16)
        : undefined;
    ctx.onStepProgress?.({ name, capability, ok, ...(toolHash ? { toolHash } : {}) });
  };

  const tools: ToolSet = {
    read: tool({
      description: 'Read a file inside task workspace or library with optional 1-based line range.',
      inputSchema: z.object({
        path: z.string().min(1),
        start_line: z.number().int().min(1).optional(),
        end_line: z.number().int().min(1).optional(),
      }),
      execute: async ({ path, start_line, end_line }) => {
        const resolved = resolveWorkerFile(ctx.dataDir, spec.workspaceSubdir, path);
        if (!existsSync(resolved.absPath) || !statSync(resolved.absPath).isFile()) {
          trackStep(`读取 ${path}`, 'worker.read', false, { path });
          return { ok: false, error: `File "${resolved.relPosix}" not found.` };
        }
        const mime = guessMimeType(resolved.absPath);
        const buf = readFileSync(resolved.absPath);
        if (mime.startsWith('image/') || mime.startsWith('video/') || mime.startsWith('audio/')) {
          trackStep(`查看媒体 ${path}`, 'worker.read', true, { path });
          return {
            ok: true,
            path: resolved.relPosix,
            mime_type: mime,
            bytes: buf.byteLength,
          };
        }
        const rawText = buf.toString('utf8');
        const hash = sha256Hex(rawText);
        state.readHashes.set(resolved.relPosix, hash);

        const allLines = rawText.split(/\r?\n/);
        const s = Math.max(1, start_line ?? 1);
        const e = Math.min(allLines.length, end_line ?? Math.min(allLines.length, s + 400));
        const sliced = allLines
          .slice(s - 1, e)
          .map((line, idx) => `${s + idx}| ${line}`)
          .join('\n');

        const budgeted = spillLargeToolOutput({
          dataDir: ctx.dataDir,
          runId: spec.runId,
          toolName: 'read',
          content: sliced,
        });
        trackStep(`读取 ${path}`, 'worker.read', true, { path, s, e });
        return {
          ok: true,
          path: resolved.relPosix,
          total_lines: allLines.length,
          content_hash: hash,
          spilled: budgeted.spilled,
          ...(budgeted.spillRelPath ? { spill_path: budgeted.spillRelPath } : {}),
          content: budgeted.text,
        };
      },
    }),

    write: tool({
      description:
        'Write or overwrite a file atomically inside the task workspace or deliverables.',
      inputSchema: z.object({
        path: z.string().min(1),
        content: z.string(),
        artifact_title: z.string().max(160).optional(),
        publish_to_collection: z.boolean().optional(),
      }),
      execute: async ({ path, content, artifact_title, publish_to_collection }) => {
        const resolved = resolveWorkerFile(ctx.dataDir, spec.workspaceSubdir, path);
        atomicWriteUtf8(resolved.absPath, content);
        const newHash = sha256Hex(content);
        state.readHashes.set(resolved.relPosix, newHash);
        state.writtenPaths.add(resolved.relPosix);

        const mimeType = guessMimeType(resolved.absPath);
        const bytes = Buffer.byteLength(content, 'utf8');
        const artifactKind: WorkerDeliverable['artifactKind'] = resolved.absPath.endsWith('.html')
          ? 'html_preview'
          : resolved.absPath.endsWith('.md')
            ? 'markdown'
            : 'file';
        let publishedLibItemId: string | undefined;
        if (publish_to_collection || resolved.relPosix.startsWith('/library/')) {
          const itemTitle = artifact_title ?? path.split('/').at(-1) ?? path;
          if (ctx.deskBridge) {
            const pub = ctx.deskBridge.publishLibraryItem({
              runId: spec.runId,
              title: itemTitle,
              artifactKind,
              mimeType,
              bytes: Buffer.from(content, 'utf8'),
              tags: ['worker_deliverable'],
            });
            ctx.deskBridge.flushEvents();
            publishedLibItemId = pub.libraryItemId;
          }
          state.deliverables.push({
            path: resolved.relPosix.replace(/^\//, ''),
            title: itemTitle,
            artifactKind,
            mimeType,
            bytes,
            ...(publishedLibItemId ? { libraryItemId: publishedLibItemId } : {}),
          });
        }
        trackStep(`写入 ${path}`, 'worker.write', true, { path });
        return {
          ok: true,
          path: resolved.relPosix,
          bytes,
          content_hash: newHash,
          ...(publishedLibItemId ? { published_library_item_id: publishedLibItemId } : {}),
        };
      },
    }),

    edit: tool({
      description:
        'Apply surgical multi-hunk edits (`apply_patch` 4-tier fuzzy matching) with preflight checks and atomic rollback.',
      inputSchema: z.object({
        path: z.string().min(1),
        expected_hash: z.string().optional(),
        hunks: z
          .array(
            z.object({
              target: z.string().min(1),
              replacement: z.string(),
            }),
          )
          .min(1)
          .max(24),
      }),
      execute: async ({ path, expected_hash, hunks }) => {
        const resolved = resolveWorkerFile(ctx.dataDir, spec.workspaceSubdir, path);
        if (!existsSync(resolved.absPath)) {
          trackStep(`编辑 ${path}`, 'worker.edit', false, { path });
          return { ok: false, error: `File "${resolved.relPosix}" does not exist.` };
        }
        const originalText = readFileSync(resolved.absPath, 'utf8');
        const actualHash = sha256Hex(originalText);
        if (expected_hash && expected_hash !== actualHash) {
          trackStep(`编辑 ${path}`, 'worker.edit', false, { path, stale: true });
          return {
            ok: false,
            error: `Content hash mismatch on ${resolved.relPosix}. Read latest file before editing.`,
          };
        }

        // Preflight & apply in memory first; roll back cleanly if any hunk fails
        let working = originalText;
        const tiersUsed: number[] = [];
        for (let idx = 0; idx < hunks.length; idx += 1) {
          const applied = applyFuzzyPatchHunk(working, hunks[idx]!);
          if (!applied.ok) {
            trackStep(`编辑 ${path}`, 'worker.edit', false, { path, failedHunk: idx });
            return { ok: false, error: `Hunk #${idx + 1} failed: ${applied.error}` };
          }
          working = applied.result.content;
          tiersUsed.push(applied.result.matchTier);
        }

        try {
          atomicWriteUtf8(resolved.absPath, working);
        } catch (err) {
          atomicWriteUtf8(resolved.absPath, originalText);
          trackStep(`编辑 ${path}`, 'worker.edit', false, { path });
          return {
            ok: false,
            error: err instanceof Error ? err.message : 'Atomic write failed; rolled back.',
          };
        }

        const newHash = sha256Hex(working);
        state.readHashes.set(resolved.relPosix, newHash);
        state.writtenPaths.add(resolved.relPosix);
        trackStep(`编辑 ${path}`, 'worker.edit', true, { path, hunks: hunks.length });
        return {
          ok: true,
          path: resolved.relPosix,
          hunks_applied: hunks.length,
          match_tiers: tiersUsed,
          content_hash: newHash,
        };
      },
    }),

    glob: tool({
      description: 'List workspace files matching a glob pattern safely.',
      inputSchema: z.object({
        pattern: z.string().default('*'),
        scope: z.enum(['task', 'library', 'all']).default('task'),
      }),
      execute: async ({ pattern, scope }) => {
        const roots =
          scope === 'all'
            ? [spec.workspaceSubdir, 'library', 'notes']
            : scope === 'library'
              ? ['library']
              : [spec.workspaceSubdir];
        const rx = globToRegExp(pattern);
        const matches: string[] = [];
        for (const r of roots) {
          for (const rel of walkSafeFiles(ctx.dataDir, r, 300)) {
            if (rx.test(rel) || rx.test(rel.split('/').at(-1) ?? rel)) {
              matches.push(`/${rel}`);
            }
          }
        }
        const budgeted = spillLargeToolOutput({
          dataDir: ctx.dataDir,
          runId: spec.runId,
          toolName: 'glob',
          content: matches.join('\n'),
        });
        trackStep(`检索文件 ${pattern}`, 'worker.glob', true, { pattern, scope });
        return {
          ok: true,
          count: matches.length,
          files: budgeted.spilled ? budgeted.text.split('\n') : matches,
          ...(budgeted.spillRelPath ? { spill_path: budgeted.spillRelPath } : {}),
        };
      },
    }),

    grep: tool({
      description: 'Search text or regex inside task workspace files cleanly.',
      inputSchema: z.object({
        query: z.string().min(1).max(200),
        is_regex: z.boolean().default(false),
        scope: z.enum(['task', 'library', 'all']).default('task'),
      }),
      execute: async ({ query, is_regex, scope }) => {
        const roots =
          scope === 'all'
            ? [spec.workspaceSubdir, 'library', 'notes']
            : scope === 'library'
              ? ['library']
              : [spec.workspaceSubdir];
        let rx: RegExp;
        try {
          rx = is_regex
            ? new RegExp(query, 'i')
            : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : 'Invalid regex' };
        }

        const hits: string[] = [];
        for (const r of roots) {
          for (const rel of walkSafeFiles(ctx.dataDir, r, 250)) {
            const abs = resolve(ctx.dataDir, rel);
            if (!existsSync(abs) || statSync(abs).size > 512 * 1024) continue;
            const lines = readFileSync(abs, 'utf8').split(/\r?\n/);
            lines.forEach((line, idx) => {
              if (hits.length < 300 && rx.test(line)) {
                hits.push(`/${rel}:${idx + 1}: ${line.slice(0, 220)}`);
              }
            });
          }
        }

        const budgeted = spillLargeToolOutput({
          dataDir: ctx.dataDir,
          runId: spec.runId,
          toolName: 'grep',
          content: hits.join('\n'),
        });
        trackStep(`搜索 ${query}`, 'worker.grep', true, { query });
        return {
          ok: true,
          count: hits.length,
          output: budgeted.text,
          ...(budgeted.spillRelPath ? { spill_path: budgeted.spillRelPath } : {}),
        };
      },
    }),

    shell: tool({
      description:
        'Execute a non-interactive shell command inside the isolated task workspace via sandbox-broker or approved local sandbox.',
      inputSchema: z.object({
        command: z.string().min(1).max(4000),
        timeout_sec: z.number().int().min(1).max(120).default(30),
        approval_id: z.string().optional(),
      }),
      execute: async ({ command, timeout_sec, approval_id }) => {
        if (ctx.sandboxClient) {
          try {
            const job = await ctx.sandboxClient.execJob(
              {
                job_id: `job_${randomUUID().slice(0, 12)}`,
                run_id: spec.runId,
                image: 'alpine:3.20',
                command: ['/bin/sh', '-lc', command],
                env_safe: {},
                timeout_ms: timeout_sec * 1000,
                memory_mb: 512,
                cpus: 1,
                pids_limit: 64,
                workspace_subdir: spec.workspaceSubdir,
              },
              approval_id
                ? { approvalId: approval_id, useCase: 'worker_shell_exec', actor: 'worker:builtin' }
                : undefined,
            );
            const combined = [job.stdout, job.stderr].filter(Boolean).join('\n');
            const budgeted = spillLargeToolOutput({
              dataDir: ctx.dataDir,
              runId: spec.runId,
              toolName: 'shell',
              content: combined,
            });
            const ok = job.exit_code === 0 && !job.timed_out && !job.oom_killed;
            trackStep(`运行命令`, 'worker.shell', ok, { command });
            return {
              ok,
              exit_code: job.exit_code,
              output: budgeted.text,
              ...(budgeted.spillRelPath ? { spill_path: budgeted.spillRelPath } : {}),
            };
          } catch (err) {
            trackStep(`运行命令`, 'worker.shell', false, { command });
            return { ok: false, error: err instanceof Error ? err.message : 'Sandbox exec failed' };
          }
        }

        const policyAllowed = isSandboxShellAllowed(ctx.db);
        if (!policyAllowed) {
          if (!approval_id) {
            trackStep(`运行命令(需请示)`, 'worker.shell', false, { command });
            return {
              ok: false,
              error:
                'Shell execution requires explicit approval or configuring AILORA_SANDBOX_BROKER_URL.',
            };
          }
          ctx.approvalGate.verifyAndConsumeGrant(approval_id, {
            connector: 'sandbox',
            destination: spec.workspaceSubdir,
            use_case: 'worker_shell_exec',
            run_id: spec.runId,
            actor: 'worker:builtin',
          });
        }

        try {
          const isWin = process.platform === 'win32';
          const shellBin = isWin ? 'cmd.exe' : '/bin/sh';
          const shellArgs = isWin ? ['/d', '/c', command] : ['-lc', command];
          const res = await execFileAsync(shellBin, shellArgs, {
            cwd: workspaceDir,
            timeout: timeout_sec * 1000,
            maxBuffer: 2 * 1024 * 1024,
            env: buildScrubbedEnv(),
          });
          const combined = [res.stdout, res.stderr].filter(Boolean).join('\n');
          const budgeted = spillLargeToolOutput({
            dataDir: ctx.dataDir,
            runId: spec.runId,
            toolName: 'shell',
            content: combined,
          });
          trackStep(`运行命令`, 'worker.shell', true, { command });
          return {
            ok: true,
            exit_code: 0,
            output: budgeted.text,
            ...(budgeted.spillRelPath ? { spill_path: budgeted.spillRelPath } : {}),
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Command execution failed';
          trackStep(`运行命令`, 'worker.shell', false, { command });
          return { ok: false, error: msg };
        }
      },
    }),

    web_fetch: tool({
      description: 'Fetch a public web page safely with SSRF guard and untrusted data wrapping.',
      inputSchema: z.object({
        url: z.string().url(),
        max_chars: z.number().int().min(500).max(50_000).default(12_000),
      }),
      execute: async ({ url, max_chars }) => {
        if (!ctx.httpConnector) {
          return { ok: false, error: 'HTTP egress connector unavailable.' };
        }
        try {
          const res = await ctx.httpConnector.execute({
            url,
            method: 'GET',
            runId: spec.runId,
            useCase: 'worker_web_fetch',
          });
          const plain = res.untrustedWrappedBody.slice(0, max_chars);
          trackStep(`读取网页 ${url}`, 'worker.web_fetch', res.status < 400, { url });
          return {
            ok: res.status < 400,
            status: res.status,
            final_url: res.finalUrl,
            content: plain,
          };
        } catch (err) {
          trackStep(`读取网页 ${url}`, 'worker.web_fetch', false, { url });
          return { ok: false, error: err instanceof Error ? err.message : 'Web fetch failed' };
        }
      },
    }),

    web_search: tool({
      description: 'Search public web results via guarded HTTP connector.',
      inputSchema: z.object({
        query: z.string().min(1).max(240),
        limit: z.number().int().min(1).max(10).default(5),
      }),
      execute: async ({ query, limit }) => {
        if (!ctx.httpConnector) {
          return { ok: false, error: 'Web search connector unavailable.' };
        }
        try {
          const searchUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
          const res = await ctx.httpConnector.execute({
            url: searchUrl,
            method: 'GET',
            runId: spec.runId,
            useCase: 'worker_web_search',
          });
          const matches = [
            ...res.bodyText.matchAll(
              /<a[^>]+class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi,
            ),
          ]
            .slice(0, limit)
            .map((m) => ({
              url: m[1] ?? '',
              title: (m[2] ?? '').replace(/<[^>]+>/g, '').trim(),
            }));
          trackStep(`搜索网络 ${query}`, 'worker.web_search', true, { query });
          return { ok: true, results: matches };
        } catch (err) {
          trackStep(`搜索网络 ${query}`, 'worker.web_search', false, { query });
          return { ok: false, error: err instanceof Error ? err.message : 'Web search failed' };
        }
      },
    }),

    browser: tool({
      description:
        'Open a public URL or verify a generated local HTML deliverable in a lazy headless Chromium browser.',
      inputSchema: z.object({
        action: z.enum(['inspect_url', 'smoke_test_html']),
        url: z.string().url().optional(),
        html_path: z.string().optional(),
      }),
      execute: async ({ action, url, html_path }) => {
        if (action === 'smoke_test_html' && html_path) {
          const resolved = resolveWorkerFile(ctx.dataDir, spec.workspaceSubdir, html_path);
          if (!existsSync(resolved.absPath)) {
            return { ok: false, error: `HTML file "${resolved.relPosix}" not found.` };
          }
          const html = readFileSync(resolved.absPath, 'utf8');
          const verified = await verifyInteractiveAppHtml(html, { runBrowserSmoke: true });
          trackStep(`浏览器烟测 ${html_path}`, 'worker.browser', verified.ok, { html_path });
          return verified;
        }
        if (action === 'inspect_url' && url) {
          if (isPrivateOrLocalHostname(url)) {
            return { ok: false, error: 'Browser inspection of private/local URLs is blocked.' };
          }
          try {
            const pw = await import('playwright-core');
            const browser = await pw.chromium.launch({ headless: true });
            try {
              const page = await browser.newPage();
              await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15_000 });
              const title = await page.title();
              const text = (await page.locator('body').innerText()).slice(0, 8_000);
              trackStep(`浏览网页 ${url}`, 'worker.browser', true, { url });
              return { ok: true, title, text };
            } finally {
              await browser.close();
            }
          } catch (err) {
            trackStep(`浏览网页 ${url}`, 'worker.browser', false, { url });
            return {
              ok: false,
              error: err instanceof Error ? err.message : 'Headless browser unavailable.',
            };
          }
        }
        return { ok: false, error: 'Invalid browser action or missing target.' };
      },
    }),

    mcp_call: tool({
      description: 'Invoke a pinned MCP server tool configured on the desk.',
      inputSchema: z.object({
        server_name: z.string().min(1),
        tool_name: z.string().min(1),
        args: z.record(z.unknown()).default({}),
        approval_id: z.string().optional(),
      }),
      execute: async ({ server_name, tool_name, args, approval_id }) => {
        const srv = ctx.db
          .prepare('SELECT id, name, enabled FROM mcp_servers WHERE name = ? AND enabled = 1')
          .get(server_name) as { id: string; name: string; enabled: number } | undefined;
        if (!srv) {
          return { ok: false, error: `Enabled MCP server "${server_name}" not found.` };
        }
        if (!ctx.mcpManager) {
          return { ok: false, error: 'MCP manager runtime is not attached in this worker.' };
        }
        try {
          const out = await ctx.mcpManager.callTool({
            serverId: srv.id,
            toolName: tool_name,
            arguments: args,
            runId: spec.runId,
            ...(approval_id ? { approvalId: approval_id } : {}),
          });
          trackStep(`调用 ${server_name}.${tool_name}`, 'worker.mcp_call', true, {
            server_name,
            tool_name,
          });
          return { ok: true, result: out };
        } catch (err) {
          trackStep(`调用 ${server_name}.${tool_name}`, 'worker.mcp_call', false, {
            server_name,
            tool_name,
          });
          return { ok: false, error: err instanceof Error ? err.message : 'MCP call failed' };
        }
      },
    }),

    spawn_subagent: tool({
      description:
        'Spawn a bounded child subtask (max nesting depth 2) and return immediately with its run handle.',
      inputSchema: z.object({
        title: z.string().min(1).max(120),
        intent: z.string().min(1).max(2000),
        acceptance_criteria: z.array(z.string().min(1).max(300)).max(8).optional(),
      }),
      execute: async ({ title, intent, acceptance_criteria }) => {
        if (!ctx.spawnChildTask) {
          return {
            ok: false,
            error: 'Subagent spawning is not enabled in this execution context.',
          };
        }
        // Enforce depth <= 2 cleanly via parent_run_id lookup
        let depth = 0;
        let cursor: string | null = spec.runId;
        while (cursor && depth < 4) {
          const row = ctx.db.prepare('SELECT parent_run_id FROM runs WHERE id = ?').get(cursor) as
            { parent_run_id: string | null } | undefined;
          if (!row?.parent_run_id) break;
          depth += 1;
          cursor = row.parent_run_id;
        }
        if (depth >= 2) {
          return { ok: false, error: 'Subagent maximum nesting depth (2) exceeded.' };
        }
        const child = await ctx.spawnChildTask({
          parentRunId: spec.runId,
          threadId: spec.threadId,
          title,
          intent,
          acceptanceCriteria: acceptance_criteria,
        });
        trackStep(`委派子任务 ${title}`, 'worker.spawn_subagent', true, { title });
        return {
          ok: true,
          background_result: `<background-result status="${child.status}" run_id="${child.runId}" />`,
          run_id: child.runId,
        };
      },
    }),

    ask_user: tool({
      description: 'Send a structured multi-question slip or approval request to the user.',
      inputSchema: z.object({
        title: z.string().max(120).optional(),
        questions: z.array(InteractionQuestionSchema).min(1).max(4),
      }),
      execute: async ({ title, questions }) => {
        if (!ctx.deskBridge) {
          return { ok: false, error: 'Desk interaction bridge unavailable.' };
        }
        const emitted = ctx.deskBridge.emitInteractionCard({
          threadId: spec.threadId,
          runId: spec.runId,
          cardKind: questions.length > 1 ? 'form' : 'question',
          ...(title ? { title } : {}),
          questions,
          blocksPresence: false,
        });
        ctx.deskBridge.flushEvents();
        trackStep(`向用户确认`, 'worker.ask_user', true, { title });
        return { ok: true, card_id: emitted.cardId, message_id: emitted.messageId };
      },
    }),

    finish: tool({
      description:
        'Finalize task deliverables, write RESULT.md, run acceptance self-check, and mark the run ready to conclude.',
      inputSchema: z.object({
        summary: z.string().min(1).max(2000),
        deliverable_paths: z.array(z.string().min(1)).max(12).optional(),
        publish_board: z
          .object({
            html_path: z.string().min(1),
            title: z.string().min(1).max(60),
            summary: z.string().max(300),
            app_mode: z.enum(['static', 'interactive']).default('interactive'),
          })
          .optional(),
      }),
      execute: async ({ summary, deliverable_paths, publish_board }) => {
        const resultMdPath = resolveWorkerFile(ctx.dataDir, spec.workspaceSubdir, 'RESULT.md');
        const lines = [
          `# ${spec.title}`,
          '',
          summary.trim(),
          '',
          '## Deliverables',
          ...(deliverable_paths ?? []).map((p) => `- ${p}`),
        ].join('\n');
        atomicWriteUtf8(resultMdPath.absPath, lines);

        if (publish_board && ctx.deskBridge) {
          const htmlRes = resolveWorkerFile(
            ctx.dataDir,
            spec.workspaceSubdir,
            publish_board.html_path,
          );
          if (!existsSync(htmlRes.absPath)) {
            return { ok: false, error: `Board HTML "${publish_board.html_path}" not found.` };
          }
          const rawHtml = readFileSync(htmlRes.absPath, 'utf8');
          const verification = await verifyInteractiveAppHtml(rawHtml, { runBrowserSmoke: true });
          if (!verification.ok) {
            return {
              ok: false,
              error: `Board verification failed: ${verification.errors.join('; ')}`,
            };
          }
          const published = ctx.deskBridge.publishBoard({
            runId: spec.runId,
            title: publish_board.title,
            summary: publish_board.summary,
            appMode: publish_board.app_mode,
            html: sanitizeBoardHtml(rawHtml),
          });
          state.deliverables.push({
            path: publish_board.html_path,
            title: publish_board.title,
            artifactKind: 'html_preview',
            mimeType: 'text/html',
            bytes: Buffer.byteLength(rawHtml, 'utf8'),
            isBoard: true,
            boardId: published.boardId,
            libraryItemId: published.libraryItemId,
          });
          ctx.deskBridge.flushEvents();
        }

        if (deliverable_paths && ctx.deskBridge) {
          for (const relPath of deliverable_paths) {
            if (publish_board && relPath === publish_board.html_path) continue;
            const resolved = resolveWorkerFile(ctx.dataDir, spec.workspaceSubdir, relPath);
            if (!existsSync(resolved.absPath) || !statSync(resolved.absPath).isFile()) continue;
            const normRel = resolved.relPosix.replace(/^\//, '');
            if (
              state.deliverables.some(
                (d) => Boolean(d.libraryItemId) && (d.path === relPath || d.path === normRel),
              )
            ) {
              continue;
            }
            const bytes = readFileSync(resolved.absPath);
            const mime = guessMimeType(resolved.absPath);
            const kind = mime.includes('html')
              ? 'html_preview'
              : mime.includes('markdown') || resolved.absPath.endsWith('.md')
                ? 'markdown'
                : mime.startsWith('image/') || mime.startsWith('video/')
                  ? 'media'
                  : 'file';
            const pub = ctx.deskBridge.publishLibraryItem({
              runId: spec.runId,
              title: relPath.split('/').at(-1) ?? relPath,
              artifactKind: kind,
              mimeType: mime,
              bytes,
              tags: ['worker_deliverable'],
            });
            state.deliverables.push({
              path: pub.storagePath,
              title: relPath.split('/').at(-1) ?? relPath,
              artifactKind: kind,
              mimeType: mime,
              bytes: bytes.byteLength,
              libraryItemId: pub.libraryItemId,
            });
          }
          ctx.deskBridge.flushEvents();
        }

        state.finishSummary = summary.trim();
        state.finishAccepted = true;
        withImmediateTx(ctx.db, () => {
          appendAuditLog(ctx.db, {
            actor: 'worker:builtin',
            plane: 'capabilities',
            action: 'worker.finish',
            targetRef: spec.runId,
            metadata: { deliverables: state.deliverables.length },
          });
        });
        trackStep(`完成并核验`, 'worker.finish', true, { summary: summary.slice(0, 60) });
        return {
          ok: true,
          accepted: true,
          deliverables: state.deliverables.map((d) => ({
            title: d.title,
            path: d.path,
            board_id: d.boardId,
            library_item_id: d.libraryItemId,
          })),
        };
      },
    }),
  };

  return { tools, state };
}
