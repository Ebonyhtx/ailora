import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import {
  AiloraError,
  DEFAULT_SANDBOX_IMAGE,
  InteractionQuestionSchema,
  type BrowserActionName,
} from '@ailora/protocol';
import {
  guessMimeType,
  isBlockedFsPath,
  prepareSandboxWorkspaceDir,
  relaxSandboxWorkspacePath,
  resolveSafeDataPath,
  sandboxShellCommand,
} from '../config/workspace-fs.js';
import { ActionAuthorizer, isWebFetchAllowed } from '../approval/index.js';
import { appendAuditLog, applyWorkerPlanUpdate, withImmediateTx } from '../db/index.js';
import type {
  WorkerApprovalRequest,
  WorkerDeliverable,
  WorkerExecutionContext,
  WorkerTaskSpec,
} from './adapter.js';
import {
  bumpWorkspaceVersion,
  computeToolIdempotencyKey,
  getWorkspaceVersion,
  loadReadHashes,
  lookupToolIdempotency,
  rememberToolIdempotency,
  saveReadHashes,
  sha256Hex,
} from './run-state.js';
import { readSkillFullText, saveCustomSkillPlaybook } from './skill-catalog.js';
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
 * Tier 3: Relative indentation-normalized match (fuzzy, requires explicit opt-in in edit)
 * Tier 4: Anchored head/tail line match for >= 3-line hunks (fuzzy, explicit opt-in)
 */
export function applyFuzzyPatchHunk(
  sourceText: string,
  hunk: ApplyPatchHunk,
  options: { readonly allowFuzzy?: boolean | undefined } = {},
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

  // Tier 2: Line-level match (whole lines, trailing whitespace tolerant, indentation exact)
  const trimmedTarget = tgt.lines.map((l) => l.trimEnd());
  const tier2Hits: number[] = [];
  for (let i = 0; i <= src.lines.length - n; i += 1) {
    let matched = true;
    for (let j = 0; j < n; j += 1) {
      if (src.lines[i + j]!.trimEnd() !== trimmedTarget[j]) {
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

  if (options.allowFuzzy === false) {
    if (tier2Hits.length > 1) {
      return {
        ok: false,
        error: `Patch target matched ${tier2Hits.length} blocks after line-level trimming; include more surrounding context.`,
      };
    }
    return {
      ok: false,
      error:
        'Patch target did not match exact or line-level text. Set fuzzy=true to enable indentation-normalized/anchored fuzzy matching (returns a visible diff preview).',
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

export interface WorkspaceTextStats {
  readonly chars: number;
  readonly non_whitespace_chars: number;
  readonly cjk_chars: number;
  readonly words: number;
  readonly lines: number;
  readonly paragraphs: number;
}

/**
 * Deterministic text statistics returned by `read` so writing/editing tasks can check
 * length, paragraphs, or CJK counts without invoking a shell just to run a script.
 */
export function computeWorkspaceTextStats(rawText: string): WorkspaceTextStats {
  const chars = [...rawText].length;
  const nonWhitespace = rawText.replace(/\s+/gu, '');
  const cjk = rawText.match(/\p{Script=Han}/gu) ?? [];
  const words = rawText.match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/gu) ?? [];
  const paragraphs = rawText.trim()
    ? rawText
        .trim()
        .split(/\n\s*\n/u)
        .filter((block) => block.trim().length > 0).length
    : 0;
  return {
    chars,
    non_whitespace_chars: [...nonWhitespace].length,
    cjk_chars: cjk.length,
    words: words.length,
    lines: rawText.split(/\r?\n/u).length,
    paragraphs,
  };
}

export function resolveWorkerFile(
  dataDir: string,
  workspaceSubdir: string,
  rawPath: string,
  options: { readonly access?: 'read' | 'write' } = {},
): { readonly absPath: string; readonly relPosix: string } {
  const access = options.access ?? 'read';
  const workspaceRoot = resolveSafeDataPath(dataDir, workspaceSubdir);
  const requireInWorkspace = (
    candidate: { readonly absPath: string; readonly relPosix: string },
    message: string,
  ) => {
    const rel = relative(workspaceRoot.absPath, candidate.absPath).replace(/\\/g, '/');
    if (!rel || rel.startsWith('..') || rel.split('/').includes('..')) {
      throw new AiloraError('ERR_AUTH_FORBIDDEN', message);
    }
    return candidate;
  };
  const trimmed = rawPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!trimmed || trimmed === '.') {
    return workspaceRoot;
  }
  if (trimmed.startsWith('tasks/')) {
    return requireInWorkspace(
      resolveSafeDataPath(dataDir, trimmed),
      'Worker file access is limited to the current task workspace (cross-task paths are forbidden).',
    );
  }
  if (trimmed.startsWith('library/')) {
    if (access === 'write') {
      throw new AiloraError(
        'ERR_AUTH_FORBIDDEN',
        'Worker writes are limited to the current task workspace; publish deliverables through finish or publish_to_collection.',
      );
    }
    return resolveSafeDataPath(dataDir, trimmed);
  }
  if (trimmed.startsWith('memory/') || trimmed.startsWith('notes/')) {
    throw new AiloraError(
      'ERR_AUTH_FORBIDDEN',
      'Worker file tools cannot access memory/ or notes/ directly; use the task workspace or read-only library.',
    );
  }
  return requireInWorkspace(
    resolveSafeDataPath(dataDir, `${workspaceSubdir}/${trimmed}`),
    'Worker file path escapes the current task workspace.',
  );
}

function atomicWriteUtf8(absPath: string, content: string, sharedWorkspaceRoot?: string): void {
  mkdirSync(dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.tmp-${randomUUID().slice(0, 6)}`;
  writeFileSync(tmpPath, content, 'utf8');
  if (sharedWorkspaceRoot) {
    try {
      chmodSync(tmpPath, 0o666);
    } catch {
      // Non-POSIX platforms ignore mode bits.
    }
  }
  renameSync(tmpPath, absPath);
  if (sharedWorkspaceRoot) {
    relaxSandboxWorkspacePath(dirname(absPath), sharedWorkspaceRoot);
  }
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

export interface ParsedUnifiedHunk {
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
  readonly lines: readonly { readonly kind: ' ' | '-' | '+'; readonly text: string }[];
}

export interface ParsedUnifiedFile {
  readonly oldPath: string | null;
  readonly newPath: string | null;
  readonly hunks: readonly ParsedUnifiedHunk[];
}

function parseDiffPathHeader(raw: string): string | null {
  const first = raw.trim().split(/\t/)[0]?.trim() ?? '';
  if (!first) return null;
  if (first === '/dev/null') return null;
  const stripped = first.replace(/^(?:a|b)\//, '');
  return stripped;
}

export function parseUnifiedDiff(
  patch: string,
  maxFiles = 16,
):
  | { readonly ok: true; readonly files: ParsedUnifiedFile[] }
  | { readonly ok: false; readonly error: string } {
  const rawLines = patch.replace(/\r\n/g, '\n').split('\n');
  const files: Array<{
    oldPath: string | null;
    newPath: string | null;
    hunks: ParsedUnifiedHunk[];
  }> = [];
  let currentFile: {
    oldPath: string | null;
    newPath: string | null;
    hunks: ParsedUnifiedHunk[];
  } | null = null;
  let currentHunk: {
    oldStart: number;
    oldCount: number;
    newStart: number;
    newCount: number;
    lines: Array<{ kind: ' ' | '-' | '+'; text: string }>;
    oldSeen: number;
    newSeen: number;
  } | null = null;

  const finalizeHunk = (): string | null => {
    if (!currentHunk) return null;
    const h = currentHunk;
    currentHunk = null;
    if (h.oldSeen !== h.oldCount || h.newSeen !== h.newCount) {
      return `Hunk header counts mismatch (expected -${h.oldCount}/+${h.newCount}, got -${h.oldSeen}/+${h.newSeen}).`;
    }
    currentFile?.hunks.push({
      oldStart: h.oldStart,
      oldCount: h.oldCount,
      newStart: h.newStart,
      newCount: h.newCount,
      lines: h.lines,
    });
    return null;
  };

  let idx = 0;
  while (idx < rawLines.length) {
    const line = rawLines[idx] ?? '';
    if (line.startsWith('--- ') && (rawLines[idx + 1] ?? '').startsWith('+++ ')) {
      const hunkErr = finalizeHunk();
      if (hunkErr) return { ok: false, error: hunkErr };
      const oldPath = parseDiffPathHeader(line.slice(4));
      const newPath = parseDiffPathHeader((rawLines[idx + 1] ?? '').slice(4));
      if (!oldPath && !newPath) {
        return { ok: false, error: 'Patch file header has neither old nor new path.' };
      }
      if (files.length >= maxFiles) {
        return { ok: false, error: `Patch exceeds maximum ${maxFiles} files.` };
      }
      currentFile = { oldPath, newPath, hunks: [] };
      files.push(currentFile);
      idx += 2;
      continue;
    }
    if (line.startsWith('diff --git ')) {
      const hunkErr = finalizeHunk();
      if (hunkErr) return { ok: false, error: hunkErr };
      currentFile = null;
      idx += 1;
      continue;
    }
    const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunkHeader) {
      const hunkErr = finalizeHunk();
      if (hunkErr) return { ok: false, error: hunkErr };
      if (!currentFile) {
        return { ok: false, error: 'Patch hunk appeared before any ---/+++ file header.' };
      }
      currentHunk = {
        oldStart: Number(hunkHeader[1]),
        oldCount: hunkHeader[2] !== undefined ? Number(hunkHeader[2]) : 1,
        newStart: Number(hunkHeader[3]),
        newCount: hunkHeader[4] !== undefined ? Number(hunkHeader[4]) : 1,
        lines: [],
        oldSeen: 0,
        newSeen: 0,
      };
      idx += 1;
      continue;
    }
    if (!currentHunk) {
      idx += 1;
      continue;
    }
    if (line.startsWith('\\')) {
      idx += 1;
      continue;
    }
    if (line.startsWith(' ')) {
      currentHunk.lines.push({ kind: ' ', text: line.slice(1) });
      currentHunk.oldSeen += 1;
      currentHunk.newSeen += 1;
      idx += 1;
      continue;
    }
    if (line.startsWith('-')) {
      currentHunk.lines.push({ kind: '-', text: line.slice(1) });
      currentHunk.oldSeen += 1;
      idx += 1;
      continue;
    }
    if (line.startsWith('+')) {
      currentHunk.lines.push({ kind: '+', text: line.slice(1) });
      currentHunk.newSeen += 1;
      idx += 1;
      continue;
    }
    if (line === '' && idx === rawLines.length - 1) {
      const hunkErr = finalizeHunk();
      if (hunkErr) return { ok: false, error: hunkErr };
      idx += 1;
      continue;
    }
    if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
      return { ok: false, error: 'Binary patches are not supported by apply_patch.' };
    }
    return { ok: false, error: `Unexpected patch line: "${line.slice(0, 120)}"` };
  }
  const hunkErr = finalizeHunk();
  if (hunkErr) return { ok: false, error: hunkErr };
  if (files.length === 0) return { ok: false, error: 'Patch contained no file hunks.' };
  for (const file of files) {
    if (file.hunks.length === 0) {
      return { ok: false, error: 'Patch file header contained no hunks.' };
    }
    if (file.oldPath && !file.newPath) {
      return {
        ok: false,
        error: 'File deletion patches are not supported; edit the file instead.',
      };
    }
  }
  return { ok: true, files };
}

export function applyUnifiedHunksToContent(
  originalText: string,
  hunks: readonly ParsedUnifiedHunk[],
):
  { readonly ok: true; readonly content: string } | { readonly ok: false; readonly error: string } {
  const eol = originalText.includes('\r\n') ? '\r\n' : '\n';
  const hasTrailingNewline = originalText.endsWith('\n');
  const working =
    originalText.length === 0 ? [] : originalText.replace(/\r?\n$/, '').split(/\r?\n/);
  let offset = 0;
  for (let hunkIdx = 0; hunkIdx < hunks.length; hunkIdx += 1) {
    const hunk = hunks[hunkIdx]!;
    const oldBlock = hunk.lines.filter((l) => l.kind !== '+').map((l) => l.text);
    const newBlock = hunk.lines.filter((l) => l.kind !== '-').map((l) => l.text);
    if (oldBlock.length !== hunk.oldCount) {
      return { ok: false, error: `Hunk #${hunkIdx + 1} old line count mismatch.` };
    }
    const expectedStart = Math.max(0, hunk.oldStart <= 0 ? 0 : hunk.oldStart - 1 + offset);
    let hit = -1;
    if (oldBlock.length === 0) {
      hit = Math.min(expectedStart, working.length);
    } else {
      const matchesAt = (pos: number): boolean =>
        pos >= 0 &&
        pos + oldBlock.length <= working.length &&
        oldBlock.every((line, i) => working[pos + i] === line);
      if (matchesAt(expectedStart)) {
        hit = expectedStart;
      } else {
        const hits: number[] = [];
        for (let pos = 0; pos + oldBlock.length <= working.length; pos += 1) {
          if (matchesAt(pos)) hits.push(pos);
        }
        if (hits.length === 1) {
          hit = hits[0]!;
        } else if (hits.length > 1) {
          return {
            ok: false,
            error: `Hunk #${hunkIdx + 1} matched ${hits.length} locations; include more context.`,
          };
        } else {
          return {
            ok: false,
            error: `Hunk #${hunkIdx + 1} context did not match the file exactly.`,
          };
        }
      }
    }
    working.splice(hit, oldBlock.length, ...newBlock);
    offset += newBlock.length - oldBlock.length;
  }
  if (working.length === 0) return { ok: true, content: '' };
  const joining = working.join(eol);
  const content = hasTrailingNewline || originalText.length === 0 ? `${joining}${eol}` : joining;
  return { ok: true, content };
}

function buildEditDiffPreview(
  relPath: string,
  hunks: readonly ApplyPatchHunk[],
  tiers: readonly number[],
): string {
  const normalized = relPath.replace(/^\/+/, '');
  const lines = [`--- a/${normalized}`, `+++ b/${normalized}`];
  hunks.forEach((hunk, idx) => {
    const tier = tiers[idx] ?? 1;
    lines.push(`@@ hunk ${idx + 1} (tier ${tier}) @@`);
    for (const line of hunk.target.split(/\r?\n/)) lines.push(`-${line}`);
    for (const line of hunk.replacement.split(/\r?\n/)) lines.push(`+${line}`);
  });
  return lines.join('\n');
}

function resolveWorkspaceFileStrict(
  workspaceDir: string,
  dataDir: string,
  workspaceSubdir: string,
  rawPath: string,
):
  | {
      readonly ok: true;
      readonly absPath: string;
      readonly relToWorkspace: string;
      readonly relPosix: string;
    }
  | { readonly ok: false; readonly error: string } {
  const cleaned = rawPath.replace(/\\/g, '/').trim();
  if (!cleaned || cleaned.startsWith('/') || /^[a-zA-Z]:/.test(cleaned)) {
    return { ok: false, error: 'Patch paths must be workspace-relative.' };
  }
  if (cleaned.split('/').includes('..')) {
    return { ok: false, error: 'Patch paths must not traverse outside the workspace.' };
  }
  const resolved = resolveWorkerFile(dataDir, workspaceSubdir, cleaned);
  const rel = relative(workspaceDir, resolved.absPath).replace(/\\/g, '/');
  if (!rel || rel.startsWith('..') || rel.split('/').includes('..')) {
    return { ok: false, error: 'Patch path escapes the task workspace.' };
  }
  return { ok: true, absPath: resolved.absPath, relToWorkspace: rel, relPosix: resolved.relPosix };
}

async function runGitCommand(
  cwd: string,
  args: readonly string[],
  timeoutMs = 15_000,
): Promise<
  | { readonly ok: true; readonly stdout: string; readonly stderr: string }
  | { readonly ok: false; readonly error: string; readonly stdout: string; readonly stderr: string }
> {
  try {
    const res = await execFileAsync('git', ['-C', cwd, ...args], {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      env: { ...buildScrubbedEnv(), GIT_TERMINAL_PROMPT: '0' },
    });
    return { ok: true, stdout: res.stdout, stderr: res.stderr };
  } catch (err) {
    const errObj = err as {
      stdout?: string;
      stderr?: string;
      message?: string;
      code?: number | string;
    };
    const stdout = typeof errObj.stdout === 'string' ? errObj.stdout : '';
    const stderr = typeof errObj.stderr === 'string' ? errObj.stderr : '';
    const detail = stderr.trim() || errObj.message || 'git command failed';
    return { ok: false, error: detail, stdout, stderr };
  }
}

export interface WorkerToolsSessionState {
  readonly readHashes: Map<string, string>;
  readonly writtenPaths: Set<string>;
  readonly deliverables: WorkerDeliverable[];
  finishSummary: string | null;
  finishAccepted: boolean;
  pendingApproval: WorkerApprovalRequest | null;
}

/**
 * Constructs Ailora's canonical built-in worker toolset: workspace file tools,
 * structured code tools (`git_status` / `git_diff` / `apply_patch`), sandbox shell,
 * web/MCP/browser tools, plan/steering coordination and `finish`.
 */
export function createBuiltinWorkerTools(
  spec: WorkerTaskSpec,
  ctx: WorkerExecutionContext,
): { readonly tools: ToolSet; readonly state: WorkerToolsSessionState } {
  const workspaceDir = prepareSandboxWorkspaceDir(ctx.dataDir, spec.workspaceSubdir);

  const state: WorkerToolsSessionState = {
    readHashes: loadReadHashes(ctx.db, spec.runId),
    writtenPaths: new Set<string>(),
    deliverables: [],
    finishSummary: null,
    finishAccepted: false,
    pendingApproval: null,
  };

  const authorizer = new ActionAuthorizer({
    approvalGate: ctx.approvalGate,
    preapprovalStore: ctx.preapprovalStore,
  });

  const suspendForApproval = (request: WorkerApprovalRequest): Record<string, unknown> => {
    if (!state.pendingApproval) state.pendingApproval = request;
    ctx.onApprovalRequired?.(request);
    return {
      ok: false,
      needs_approval: true,
      approval_required: true,
      requires_confirmation: true,
      error: `Waiting for your confirmation: ${request.impact_summary}`,
    };
  };

  const authorizeOrSetApproval = (request: {
    readonly connector: string;
    readonly destination: string;
    readonly use_case: string;
    readonly impact_summary: string;
    readonly risk_tier: 'low' | 'medium' | 'high';
  }): Record<string, unknown> | null => {
    try {
      authorizer.authorize({
        connector: request.connector,
        destination: request.destination,
        use_case: request.use_case,
        run_id: spec.runId,
        ...(ctx.routineId ? { routine_id: ctx.routineId } : {}),
        ...(ctx.permissionMode ? { permission_mode: ctx.permissionMode } : {}),
        risk_tier: request.risk_tier,
        impact_summary: request.impact_summary,
        actor: 'worker:builtin',
      });
      return null;
    } catch (err) {
      if (err instanceof AiloraError && err.code === 'ERR_APPROVAL_REQUIRED') {
        const approvalRequest = err.details?.['approval_request'];
        if (approvalRequest && typeof approvalRequest === 'object') {
          return suspendForApproval(approvalRequest as WorkerApprovalRequest);
        }
      }
      throw err;
    }
  };

  const persistReadHashes = (): void => {
    saveReadHashes(ctx.db, spec.runId, state.readHashes);
  };

  const toolIdemKey = (
    toolName: string,
    explicitKey: string | undefined,
    material: unknown,
  ): string =>
    computeToolIdempotencyKey({
      runId: spec.runId,
      tool: toolName,
      ...(explicitKey ? { explicitKey } : {}),
      material,
    });

  const cachedIdempotentResult = (
    key: string,
    stillValid: (cached: Record<string, unknown>) => boolean = () => true,
  ): Record<string, unknown> | null => {
    const lookup = lookupToolIdempotency(ctx.db, spec.runId, key);
    if (!lookup.hit || !lookup.result || typeof lookup.result !== 'object') return null;
    const cached = lookup.result as Record<string, unknown>;
    if (!stillValid(cached)) return null;
    return { ...cached, idempotent_replay: true };
  };

  const rememberIdempotentResult = (
    key: string,
    toolName: string,
    result: Record<string, unknown>,
  ): void => {
    rememberToolIdempotency(ctx.db, spec.runId, key, toolName, result);
  };

  const startStep = (
    name: string,
    capability: string,
    detailMd?: string,
    meta?: Record<string, unknown>,
  ): string | undefined => {
    return ctx.onStepStart?.({
      name,
      capability,
      ...(detailMd ? { detailMd } : {}),
      ...(meta ? { meta } : {}),
    });
  };

  const endStep = (
    stepId: string | undefined,
    name: string,
    capability: string,
    ok: boolean,
    detailMd?: string,
    meta?: Record<string, unknown>,
    keyInput?: unknown,
  ) => {
    const toolHash =
      keyInput !== undefined
        ? sha256Hex(`${capability}:${JSON.stringify(keyInput)}`).slice(0, 16)
        : undefined;
    if (ctx.onStepFinish) {
      ctx.onStepFinish({
        ...(stepId ? { stepId } : {}),
        name,
        capability,
        ok,
        ...(detailMd ? { detailMd } : {}),
        ...(meta ? { meta } : {}),
        ...(toolHash ? { toolHash } : {}),
      });
      return;
    }
    ctx.onStepProgress?.({
      name,
      capability,
      ok,
      ...(detailMd ? { detailMd } : {}),
      ...(meta ? { meta } : {}),
      ...(toolHash ? { toolHash } : {}),
    });
  };

  const tools: ToolSet = {
    read: tool({
      description:
        'Read a file inside task workspace or library with optional 1-based line range. Returns deterministic whole-file `stats` (chars, non_whitespace_chars, cjk_chars, words, lines, paragraphs) so length/paragraph checks never require shell scripts.',
      inputSchema: z.object({
        path: z.string().min(1),
        start_line: z.number().int().min(1).optional(),
        end_line: z.number().int().min(1).optional(),
      }),
      execute: async ({ path, start_line, end_line }) => {
        if (path.trim().toLowerCase().startsWith('skill:')) {
          const slug = path.trim().slice('skill:'.length).trim();
          const skillRes = readSkillFullText(ctx.dataDir, slug, ctx.db);
          if (!skillRes.ok || !skillRes.content || !skillRes.entry) {
            return { ok: false, error: skillRes.error ?? `Skill "${slug}" not found.` };
          }
          const sSid = startStep(
            `查阅方法：${skillRes.entry.name}`,
            'worker.read',
            `读取 \`skill:${slug}\``,
          );
          endStep(
            sSid,
            `查阅方法：${skillRes.entry.name}`,
            'worker.read',
            true,
            `已载入 \`${slug}\` 指引。`,
          );
          return {
            ok: true,
            path: `skill:${slug}`,
            source: skillRes.entry.source,
            content: skillRes.content,
          };
        }
        const sid = startStep(`正在读取 ${path}`, 'worker.read', `目标路径：\`${path}\``, { path });
        let resolved: ReturnType<typeof resolveWorkerFile>;
        try {
          resolved = resolveWorkerFile(ctx.dataDir, spec.workspaceSubdir, path);
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Path is not allowed.';
          endStep(sid, `读取 ${path} 被拒绝`, 'worker.read', false, message, { path }, { path });
          return { ok: false, error: message };
        }
        if (!existsSync(resolved.absPath) || !statSync(resolved.absPath).isFile()) {
          endStep(
            sid,
            `读取 ${path} 未找到`,
            'worker.read',
            false,
            `未能找到文件 \`${resolved.relPosix}\`。`,
            { path },
            { path },
          );
          return { ok: false, error: `File "${resolved.relPosix}" not found.` };
        }
        const mime = guessMimeType(resolved.absPath);
        const buf = readFileSync(resolved.absPath);
        if (mime.startsWith('image/') || mime.startsWith('video/') || mime.startsWith('audio/')) {
          endStep(
            sid,
            `查看媒体 ${path}`,
            'worker.read',
            true,
            `已查看媒体文件 \`${resolved.relPosix}\`（${mime}，${buf.byteLength} 字节）。`,
            { path, mime },
            { path },
          );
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
        persistReadHashes();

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
        endStep(
          sid,
          `读取 ${path}`,
          'worker.read',
          true,
          `已读取 \`${resolved.relPosix}\` 第 ${s}–${e} 行（共 ${allLines.length} 行）。`,
          { path, s, e },
          { path, s, e },
        );
        return {
          ok: true,
          path: resolved.relPosix,
          total_lines: allLines.length,
          stats: computeWorkspaceTextStats(rawText),
          content_hash: hash,
          spilled: budgeted.spilled,
          ...(budgeted.spillRelPath ? { spill_path: budgeted.spillRelPath } : {}),
          content: budgeted.text,
        };
      },
    }),

    write: tool({
      description:
        'Write or overwrite a file atomically inside the task workspace or deliverables. Existing files require a prior read unless `expected_hash` matches the current disk hash or `overwrite: true` is explicit.',
      inputSchema: z.object({
        path: z.string().min(1),
        content: z.string(),
        artifact_title: z.string().max(160).optional(),
        publish_to_collection: z.boolean().optional(),
        expected_hash: z.string().optional(),
        overwrite: z.boolean().optional(),
        idempotency_key: z.string().min(1).max(128).optional(),
      }),
      execute: async ({
        path,
        content,
        artifact_title,
        publish_to_collection,
        expected_hash,
        overwrite,
        idempotency_key,
      }) => {
        if (path.trim().toLowerCase().startsWith('skill:')) {
          const slug = path.trim().slice('skill:'.length).trim();
          const saved = saveCustomSkillPlaybook({
            dataDir: ctx.dataDir,
            slug,
            name: artifact_title ?? slug,
            description: (artifact_title ?? slug).slice(0, 140),
            instructionsMd: content,
            db: ctx.db,
          });
          if (!saved.ok) {
            return { ok: false, error: saved.error ?? 'Failed to save skill playbook.' };
          }
          const sSid = startStep(
            `沉淀工作手则：${slug}`,
            'worker.write',
            `已保存至 \`custom-skills/${slug}/SKILL.md\``,
          );
          endStep(
            sSid,
            `沉淀工作手则：${slug}`,
            'worker.write',
            true,
            `已存入自定工作手则 \`${slug}\`。`,
          );
          return { ok: true, path: `skill:${slug}`, saved: true };
        }
        let resolved: ReturnType<typeof resolveWorkerFile>;
        try {
          resolved = resolveWorkerFile(ctx.dataDir, spec.workspaceSubdir, path, {
            access: 'write',
          });
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : 'Path is not allowed.' };
        }
        const newHash = sha256Hex(content);
        const idemKey = toolIdemKey('write', idempotency_key, {
          path: resolved.relPosix,
          content_hash: newHash,
        });
        const replayed = cachedIdempotentResult(idemKey, (cached) => {
          if (!existsSync(resolved.absPath)) return false;
          if (typeof cached['content_hash'] !== 'string') return true;
          return sha256Hex(readFileSync(resolved.absPath, 'utf8')) === cached['content_hash'];
        });
        if (replayed) return replayed;

        const sid = startStep(`正在写入 ${path}`, 'worker.write', `正在写入 \`${path}\`…`, {
          path,
        });
        if (existsSync(resolved.absPath) && statSync(resolved.absPath).isFile()) {
          const priorHash = state.readHashes.get(resolved.relPosix);
          const diskHash = sha256Hex(readFileSync(resolved.absPath, 'utf8'));
          const expectedMatches = Boolean(expected_hash && expected_hash === diskHash);
          if (expected_hash && !expectedMatches) {
            endStep(
              sid,
              `写入 ${path}`,
              'worker.write',
              false,
              `expected_hash 与 \`${resolved.relPosix}\` 当前内容不一致，已中止写入。`,
              { path, stale: true },
              { path, stale: true },
            );
            return {
              ok: false,
              error: `expected_hash mismatch on "${resolved.relPosix}". Re-read the latest file before overwriting.`,
            };
          }
          if (priorHash !== undefined && priorHash !== diskHash && !expectedMatches) {
            endStep(
              sid,
              `写入 ${path}`,
              'worker.write',
              false,
              `文件内容已更新（与上次读取不一致），请先重新 \`read\` 最新版再写入。`,
              { path, stale: true },
              { path, stale: true },
            );
            return {
              ok: false,
              error: `Stale-read guard: "${resolved.relPosix}" changed on disk since you last read it. Re-read the latest file before overwriting.`,
            };
          }
          const readable = priorHash !== undefined && priorHash === diskHash;
          if (!readable && !expectedMatches && overwrite !== true) {
            endStep(
              sid,
              `写入 ${path}`,
              'worker.write',
              false,
              `安全防误写：请先用 \`read\` 读取 \`${resolved.relPosix}\` 最新内容，再决定覆写（或提供匹配的 expected_hash / explicit overwrite）。`,
              { path, unread: true },
              { path, unread: true },
            );
            return {
              ok: false,
              error: `Read-before-overwrite guard: "${resolved.relPosix}" already exists. Read it with \`read\` first before overwriting.`,
            };
          }
        }
        atomicWriteUtf8(resolved.absPath, content, workspaceDir);
        state.readHashes.set(resolved.relPosix, newHash);
        state.writtenPaths.add(resolved.relPosix);
        persistReadHashes();
        bumpWorkspaceVersion(ctx.db, spec.runId);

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
          const relPath = resolved.relPosix.replace(/^\//, '');
          if (ctx.deskBridge) {
            const pub = ctx.deskBridge.publishLibraryItem({
              runId: spec.runId,
              title: itemTitle,
              artifactKind,
              mimeType,
              bytes: Buffer.from(content, 'utf8'),
              tags: ['worker_deliverable'],
              sourcePath: relPath,
            });
            ctx.deskBridge.flushEvents();
            publishedLibItemId = pub.libraryItemId;
          }
          const deliverable: WorkerDeliverable = {
            path: relPath,
            title: itemTitle,
            artifactKind,
            mimeType,
            bytes,
            ...(publishedLibItemId ? { libraryItemId: publishedLibItemId } : {}),
          };
          const existingIndex = state.deliverables.findIndex((d) => d.path === relPath);
          if (existingIndex >= 0) {
            state.deliverables[existingIndex] = deliverable;
          } else {
            state.deliverables.push(deliverable);
          }
        }
        endStep(
          sid,
          `写入 ${path}`,
          'worker.write',
          true,
          `已写入 \`${resolved.relPosix}\`（${bytes} 字节）${publishedLibItemId ? '，并同步收进收藏。' : '。'}`,
          { path, bytes, libraryItemId: publishedLibItemId },
          { path },
        );
        const result = {
          ok: true,
          path: resolved.relPosix,
          bytes,
          content_hash: newHash,
          ...(publishedLibItemId ? { published_library_item_id: publishedLibItemId } : {}),
        };
        rememberIdempotentResult(idemKey, 'write', result);
        return result;
      },
    }),

    edit: tool({
      description:
        'Apply surgical multi-hunk edits with preflight checks and atomic rollback. Defaults to exact/line-level matching; set `fuzzy: true` to allow indentation-normalized/anchored fuzzy matching (returns a visible diff preview).',
      inputSchema: z.object({
        path: z.string().min(1),
        expected_hash: z.string().optional(),
        fuzzy: z.boolean().default(false),
        idempotency_key: z.string().min(1).max(128).optional(),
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
      execute: async ({ path, expected_hash, fuzzy = false, idempotency_key, hunks }) => {
        let resolved: ReturnType<typeof resolveWorkerFile>;
        try {
          resolved = resolveWorkerFile(ctx.dataDir, spec.workspaceSubdir, path, {
            access: 'write',
          });
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : 'Path is not allowed.' };
        }
        const idemKey = toolIdemKey('edit', idempotency_key, {
          path: resolved.relPosix,
          ...(expected_hash ? { expected_hash } : {}),
          fuzzy,
          hunks,
        });
        const replayed = cachedIdempotentResult(idemKey, (cached) => {
          if (!existsSync(resolved.absPath)) return false;
          if (typeof cached['content_hash'] !== 'string') return true;
          return sha256Hex(readFileSync(resolved.absPath, 'utf8')) === cached['content_hash'];
        });
        if (replayed) return replayed;

        const sid = startStep(
          `正在编辑 ${path}`,
          'worker.edit',
          `计划修订 \`${path}\`（${hunks.length} 处）。`,
          { path },
        );
        if (!existsSync(resolved.absPath)) {
          endStep(
            sid,
            `编辑 ${path}`,
            'worker.edit',
            false,
            `文件 \`${resolved.relPosix}\` 不存在。`,
            { path },
            { path },
          );
          return { ok: false, error: `File "${resolved.relPosix}" does not exist.` };
        }
        const originalText = readFileSync(resolved.absPath, 'utf8');
        const actualHash = sha256Hex(originalText);
        const priorHash = state.readHashes.get(resolved.relPosix);
        const expectedMatches = Boolean(expected_hash && expected_hash === actualHash);
        if (expected_hash && !expectedMatches) {
          endStep(
            sid,
            `编辑 ${path}`,
            'worker.edit',
            false,
            `文件内容已发生变化，已中止覆写以确保安全。`,
            { path, stale: true },
            { path, stale: true },
          );
          return {
            ok: false,
            error: `Content hash mismatch on ${resolved.relPosix}. Read latest file before editing.`,
          };
        }
        if (!priorHash && !expectedMatches) {
          endStep(
            sid,
            `编辑 ${path}`,
            'worker.edit',
            false,
            `安全防误写：请先用 \`read\` 查看 \`${resolved.relPosix}\` 最新内容，再执行局部修订。`,
            { path, unread: true },
            { path, unread: true },
          );
          return {
            ok: false,
            error: `Read-before-edit guard: "${resolved.relPosix}" has not been read in this task yet. Read the latest file first.`,
          };
        }
        if (priorHash && priorHash !== actualHash) {
          endStep(
            sid,
            `编辑 ${path}`,
            'worker.edit',
            false,
            `文件内容已发生变化，已中止覆写以确保安全。`,
            { path, stale: true },
            { path, stale: true },
          );
          return {
            ok: false,
            error: `Content hash mismatch on ${resolved.relPosix}. Read latest file before editing.`,
          };
        }

        // Preflight & apply in memory first; roll back cleanly if any hunk fails
        let working = originalText;
        const tiersUsed: number[] = [];
        for (let idx = 0; idx < hunks.length; idx += 1) {
          const applied = applyFuzzyPatchHunk(working, hunks[idx]!, {
            allowFuzzy: fuzzy === true,
          });
          if (!applied.ok) {
            endStep(
              sid,
              `编辑 ${path}`,
              'worker.edit',
              false,
              `第 ${idx + 1} 处修订未能匹配上下文：${applied.error}`,
              { path, failedHunk: idx },
              { path, failedHunk: idx },
            );
            return { ok: false, error: `Hunk #${idx + 1} failed: ${applied.error}` };
          }
          working = applied.result.content;
          tiersUsed.push(applied.result.matchTier);
        }

        try {
          atomicWriteUtf8(resolved.absPath, working, workspaceDir);
        } catch (err) {
          atomicWriteUtf8(resolved.absPath, originalText, workspaceDir);
          endStep(
            sid,
            `编辑 ${path}`,
            'worker.edit',
            false,
            `写入 \`${resolved.relPosix}\` 失败，已回滚原始内容。`,
            { path },
            { path },
          );
          return {
            ok: false,
            error: err instanceof Error ? err.message : 'Atomic write failed; rolled back.',
          };
        }

        const newHash = sha256Hex(working);
        state.readHashes.set(resolved.relPosix, newHash);
        state.writtenPaths.add(resolved.relPosix);
        persistReadHashes();
        bumpWorkspaceVersion(ctx.db, spec.runId);
        const workspaceRelative = relative(workspaceDir, resolved.absPath).replace(/\\/g, '/');
        const diff = buildEditDiffPreview(
          workspaceRelative.startsWith('..') ? resolved.relPosix : workspaceRelative,
          hunks.map((hunk) => ({ target: hunk.target, replacement: hunk.replacement })),
          tiersUsed,
        );
        const fuzzyUsed = tiersUsed.some((tier) => tier >= 3);
        endStep(
          sid,
          `编辑 ${path}`,
          'worker.edit',
          true,
          `已精准完成 \`${resolved.relPosix}\` 的 ${hunks.length} 处修订${fuzzyUsed ? `（fuzzy 匹配层 ${tiersUsed.join('/')}）` : ''}。\n\n\`\`\`diff\n${diff.slice(0, 1200)}\n\`\`\``,
          { path, hunks: hunks.length, fuzzyUsed },
          { path, hunks: hunks.length },
        );
        const result = {
          ok: true,
          path: resolved.relPosix,
          hunks_applied: hunks.length,
          match_tiers: tiersUsed,
          fuzzy_used: fuzzyUsed,
          diff,
          content_hash: newHash,
        };
        rememberIdempotentResult(idemKey, 'edit', result);
        return result;
      },
    }),

    git_status: tool({
      description:
        'Inspect the task workspace git branch and working tree status (read-only). Returns branch, clean flag and changed/untracked paths.',
      inputSchema: z.object({}),
      execute: async () => {
        const sid = startStep('正在查看仓库状态', 'worker.git_status', '读取 git 状态…');
        const res = await runGitCommand(workspaceDir, ['status', '--porcelain=v1', '-b']);
        if (!res.ok) {
          endStep(
            sid,
            '查看仓库状态',
            'worker.git_status',
            false,
            `无法读取 git 状态：${res.error}`,
            {},
            {},
          );
          return { ok: false, error: res.error };
        }
        const lines = res.stdout.split(/\r?\n/).filter((line) => line.length > 0);
        let branch: string | null = null;
        const changes: Array<{ status: string; path: string }> = [];
        for (const line of lines) {
          if (line.startsWith('## ')) {
            branch = line.slice(3).trim();
          } else if (line.length >= 3) {
            changes.push({ status: line.slice(0, 2), path: line.slice(3).trim() });
          }
        }
        endStep(
          sid,
          '查看仓库状态',
          'worker.git_status',
          true,
          `分支：${branch ?? '未知'}，变更 ${changes.length} 项。`,
          { branch, count: changes.length },
          { branch },
        );
        return { ok: true, branch, clean: changes.length === 0, changes };
      },
    }),

    git_diff: tool({
      description:
        'Read a bounded unified git diff for the task workspace (read-only). Optionally filter by workspace-relative path and staged changes.',
      inputSchema: z.object({
        path: z.string().min(1).optional(),
        staged: z.boolean().default(false),
        context_lines: z.number().int().min(0).max(12).default(3),
      }),
      execute: async ({ path, staged = false, context_lines = 3 }) => {
        const sid = startStep('正在读取代码差异', 'worker.git_diff', '生成 git diff…');
        const args = ['diff', '--no-color', `--unified=${context_lines}`];
        if (staged) args.push('--cached');
        if (path) {
          const resolved = resolveWorkspaceFileStrict(
            workspaceDir,
            ctx.dataDir,
            spec.workspaceSubdir,
            path,
          );
          if (!resolved.ok) {
            endStep(
              sid,
              '读取代码差异',
              'worker.git_diff',
              false,
              resolved.error,
              { path },
              { path },
            );
            return { ok: false, error: resolved.error };
          }
          args.push('--', resolved.relToWorkspace);
        }
        const res = await runGitCommand(workspaceDir, args);
        if (!res.ok) {
          endStep(
            sid,
            '读取代码差异',
            'worker.git_diff',
            false,
            `读取差异失败：${res.error}`,
            { path },
            { path },
          );
          return { ok: false, error: res.error };
        }
        const budgeted = spillLargeToolOutput({
          dataDir: ctx.dataDir,
          runId: spec.runId,
          toolName: 'git_diff',
          content: res.stdout,
        });
        endStep(
          sid,
          '读取代码差异',
          'worker.git_diff',
          true,
          budgeted.text.trim()
            ? `已生成差异（${budgeted.text.length} 字符${budgeted.spilled ? '，完整内容已落盘' : ''}）。`
            : '当前没有差异。',
          { staged, context_lines, ...(path ? { path } : {}) },
          { staged, path },
        );
        return {
          ok: true,
          diff: budgeted.text,
          spilled: budgeted.spilled,
          ...(budgeted.spillRelPath ? { spill_path: budgeted.spillRelPath } : {}),
        };
      },
    }),

    apply_patch: tool({
      description:
        'Apply a unified diff patch to files inside the task workspace. Exact/line-level context matching, read-hash guard, atomic multi-file write with rollback, optional dry_run preview.',
      inputSchema: z.object({
        patch: z.string().min(1).max(200_000),
        dry_run: z.boolean().default(false),
        expected_hashes: z.record(z.string()).optional(),
        idempotency_key: z.string().min(1).max(128).optional(),
      }),
      execute: async ({ patch, dry_run = false, expected_hashes, idempotency_key }) => {
        const sid = startStep(
          '正在应用补丁',
          'worker.apply_patch',
          `准备应用补丁（${patch.length} 字符）。`,
        );
        const parsed = parseUnifiedDiff(patch);
        if (!parsed.ok) {
          endStep(sid, '应用补丁', 'worker.apply_patch', false, parsed.error, {}, {});
          return { ok: false, error: parsed.error };
        }

        const targets: Array<{
          readonly relPosix: string;
          readonly relToWorkspace: string;
          readonly absPath: string;
          readonly hunks: ParsedUnifiedHunk[];
          readonly isNewFile: boolean;
          originalText: string;
          nextText: string;
        }> = [];
        const seenPaths = new Set<string>();
        for (const file of parsed.files) {
          const rawPath = file.newPath ?? file.oldPath;
          if (!rawPath) {
            const msg = 'Patch file has no target path.';
            endStep(sid, '应用补丁', 'worker.apply_patch', false, msg, {}, {});
            return { ok: false, error: msg };
          }
          const ws = resolveWorkspaceFileStrict(
            workspaceDir,
            ctx.dataDir,
            spec.workspaceSubdir,
            rawPath,
          );
          if (!ws.ok) {
            endStep(sid, '应用补丁', 'worker.apply_patch', false, ws.error, {}, {});
            return { ok: false, error: ws.error };
          }
          if (seenPaths.has(ws.relPosix)) {
            const msg = `Patch modifies "${ws.relToWorkspace}" more than once.`;
            endStep(sid, '应用补丁', 'worker.apply_patch', false, msg, {}, {});
            return { ok: false, error: msg };
          }
          seenPaths.add(ws.relPosix);
          targets.push({
            relPosix: ws.relPosix,
            relToWorkspace: ws.relToWorkspace,
            absPath: ws.absPath,
            hunks: [...file.hunks],
            isNewFile: file.oldPath === null,
            originalText: '',
            nextText: '',
          });
        }

        const idemKey = toolIdemKey('apply_patch', idempotency_key, {
          patch,
          dry_run,
        });
        if (!dry_run) {
          const replayed = cachedIdempotentResult(idemKey, (cached) => {
            const cachedFiles = Array.isArray(cached['files'])
              ? (cached['files'] as Array<{ path?: unknown; content_hash?: unknown }>)
              : [];
            if (cachedFiles.length === 0) return false;
            for (const item of cachedFiles) {
              if (typeof item.path !== 'string') return false;
              const target = targets.find(
                (t) => t.relPosix === item.path || `/${t.relToWorkspace}` === item.path,
              );
              if (!target || !existsSync(target.absPath)) return false;
              if (
                typeof item.content_hash === 'string' &&
                sha256Hex(readFileSync(target.absPath, 'utf8')) !== item.content_hash
              ) {
                return false;
              }
            }
            return true;
          });
          if (replayed) return replayed;
        }

        // Preflight every file in memory; never partially mutate on error.
        for (const target of targets) {
          const exists = existsSync(target.absPath) && statSync(target.absPath).isFile();
          if (target.isNewFile && exists) {
            const msg = `New-file patch target "${target.relToWorkspace}" already exists.`;
            endStep(sid, '应用补丁', 'worker.apply_patch', false, msg, {}, {});
            return { ok: false, error: msg };
          }
          if (!target.isNewFile && !exists) {
            const msg = `Patch target "${target.relToWorkspace}" does not exist.`;
            endStep(sid, '应用补丁', 'worker.apply_patch', false, msg, {}, {});
            return { ok: false, error: msg };
          }
          target.originalText = exists ? readFileSync(target.absPath, 'utf8') : '';
          if (exists) {
            const actualHash = sha256Hex(target.originalText);
            const expected =
              expected_hashes?.[target.relToWorkspace] ??
              expected_hashes?.[`/${target.relToWorkspace}`] ??
              expected_hashes?.[target.relPosix] ??
              expected_hashes?.[target.relPosix.replace(/^\//, '')];
            if (expected && expected !== actualHash) {
              const msg = `expected_hash mismatch for "${target.relToWorkspace}".`;
              endStep(sid, '应用补丁', 'worker.apply_patch', false, msg, {}, {});
              return { ok: false, error: msg };
            }
            const priorHash = state.readHashes.get(target.relPosix);
            const expectedMatches = Boolean(expected && expected === actualHash);
            if (!priorHash && !expectedMatches) {
              const msg = `Read-before-apply guard: read "${target.relToWorkspace}" first or pass expected_hashes.`;
              endStep(sid, '应用补丁', 'worker.apply_patch', false, msg, {}, {});
              return { ok: false, error: msg };
            }
            if (priorHash && priorHash !== actualHash && !expectedMatches) {
              const msg = `Stale-read guard: "${target.relToWorkspace}" changed on disk since last read.`;
              endStep(sid, '应用补丁', 'worker.apply_patch', false, msg, {}, {});
              return { ok: false, error: msg };
            }
          }
          const applied = applyUnifiedHunksToContent(target.originalText, target.hunks);
          if (!applied.ok) {
            const msg = `${target.relToWorkspace}: ${applied.error}`;
            endStep(sid, '应用补丁', 'worker.apply_patch', false, msg, {}, {});
            return { ok: false, error: msg };
          }
          target.nextText = applied.content;
        }

        const fileSummaries = targets.map((target) => ({
          path: target.relPosix,
          workspace_path: target.relToWorkspace,
          hunks: target.hunks.length,
          bytes: Buffer.byteLength(target.nextText, 'utf8'),
          content_hash: sha256Hex(target.nextText),
        }));

        if (dry_run) {
          endStep(
            sid,
            '预览补丁',
            'worker.apply_patch',
            true,
            `补丁可干净应用（${targets.length} 个文件），本次仅预览未写入。`,
            { dryRun: true, files: targets.map((t) => t.relToWorkspace) },
            { files: targets.length },
          );
          return {
            ok: true,
            dry_run: true,
            files: fileSummaries,
            diff: patch.slice(0, 8_000),
          };
        }

        const written: Array<{ readonly target: (typeof targets)[number] }> = [];
        try {
          for (const target of targets) {
            atomicWriteUtf8(target.absPath, target.nextText, workspaceDir);
            written.push({ target });
          }
        } catch (err) {
          for (const item of written.reverse()) {
            try {
              atomicWriteUtf8(item.target.absPath, item.target.originalText, workspaceDir);
            } catch {
              // Best-effort rollback of earlier files.
            }
          }
          const msg =
            err instanceof Error ? err.message : 'Atomic patch write failed; rolled back.';
          endStep(sid, '应用补丁', 'worker.apply_patch', false, `写入失败，已回滚：${msg}`, {}, {});
          return { ok: false, error: msg };
        }

        for (const target of targets) {
          const hash = sha256Hex(target.nextText);
          state.readHashes.set(target.relPosix, hash);
          state.writtenPaths.add(target.relPosix);
        }
        persistReadHashes();
        bumpWorkspaceVersion(ctx.db, spec.runId);
        endStep(
          sid,
          '应用补丁',
          'worker.apply_patch',
          true,
          `已应用补丁：${targets.length} 个文件（${targets.map((t) => t.relToWorkspace).join('、')}）。`,
          { files: targets.map((t) => t.relToWorkspace) },
          { files: targets.map((t) => t.relToWorkspace) },
        );
        const result = {
          ok: true,
          dry_run: false,
          files: fileSummaries,
          diff: patch.slice(0, 8_000),
        };
        rememberIdempotentResult(idemKey, 'apply_patch', result);
        return result;
      },
    }),

    glob: tool({
      description: 'List workspace files matching a glob pattern safely.',
      inputSchema: z.object({
        pattern: z.string().default('*'),
        scope: z.enum(['task', 'library', 'all']).default('task'),
      }),
      execute: async ({ pattern, scope }) => {
        const sid = startStep(
          `正在检索 ${pattern}`,
          'worker.glob',
          `按模式 \`${pattern}\` 遍历文件…`,
        );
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
        endStep(
          sid,
          `检索文件 ${pattern}`,
          'worker.glob',
          true,
          `共命中 ${matches.length} 个文件。\n\n${matches
            .slice(0, 12)
            .map((m) => `- \`${m}\``)
            .join('\n')}`,
          { pattern, scope, count: matches.length },
          { pattern, scope },
        );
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
        const sid = startStep(`正在搜索 ${query}`, 'worker.grep', `检索关键词：\`${query}\``);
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
          const msg = err instanceof Error ? err.message : 'Invalid regex';
          endStep(
            sid,
            `搜索 ${query}`,
            'worker.grep',
            false,
            `表达式无效：${msg}`,
            { query },
            { query },
          );
          return { ok: false, error: msg };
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
        endStep(
          sid,
          `搜索 ${query}`,
          'worker.grep',
          true,
          `关键词 \`${query}\` 命中 ${hits.length} 处结果。`,
          { query, count: hits.length },
          { query },
        );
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
        'Execute a non-interactive shell command inside the isolated task workspace via sandbox-broker. Reports unavailable when no isolated sandbox is attached.',
      inputSchema: z.object({
        command: z.string().min(1).max(4000),
        timeout_sec: z.number().int().min(1).max(120).default(30),
        approval_id: z.string().optional(),
        idempotency_key: z.string().min(1).max(128).optional(),
      }),
      execute: async ({ command, timeout_sec, approval_id, idempotency_key }) => {
        const idemKey = toolIdemKey('shell', idempotency_key, {
          command,
          timeout_sec,
          workspace_version: getWorkspaceVersion(ctx.db, spec.runId),
        });
        const replayed = cachedIdempotentResult(idemKey);
        if (replayed) return replayed;
        if (!ctx.sandboxClient) {
          // Untrusted compute runs only in the isolated sandbox-broker. Do not record a failed
          // step for an unavailable tool: models may otherwise turn a harmless "can I run
          // Python?" probe into a terminal acceptance failure. File tools + read.stats cover
          // text/count checks.
          return {
            ok: false,
            unavailable: true,
            error:
              'No isolated sandbox is attached on this desk. Continue with read/write/edit/glob/grep directly; read returns chars, cjk_chars, lines, and paragraphs stats. Do not retry shell for text inspection or word counting.',
          };
        }
        const sid = startStep(
          '正在运行命令',
          'worker.shell',
          `\`\`\`sh\n${command.slice(0, 300)}\n\`\`\``,
          { command },
        );
        try {
          const job = await ctx.sandboxClient.execJob(
            {
              job_id: `job_${randomUUID().slice(0, 12)}`,
              run_id: spec.runId,
              image: ctx.sandboxImage ?? DEFAULT_SANDBOX_IMAGE,
              command: sandboxShellCommand(command),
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
          endStep(
            sid,
            `运行命令`,
            'worker.shell',
            ok,
            `退出码：${job.exit_code}\n\n\`\`\`\n${budgeted.text.slice(0, 1600)}\n\`\`\``,
            { command, exitCode: job.exit_code },
            { command },
          );
          const result = {
            ok,
            exit_code: job.exit_code,
            output: budgeted.text,
            ...(budgeted.spillRelPath ? { spill_path: budgeted.spillRelPath } : {}),
          };
          if (ok) rememberIdempotentResult(idemKey, 'shell', result);
          return result;
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Sandbox exec failed';
          endStep(
            sid,
            `运行命令`,
            'worker.shell',
            false,
            `执行异常：${msg}`,
            { command },
            { command },
          );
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
        if (!isWebFetchAllowed(ctx.db)) {
          const host = new URL(url).hostname.toLowerCase();
          const suspended = authorizeOrSetApproval({
            connector: 'http',
            destination: host,
            use_case: 'worker_web_fetch',
            impact_summary: `Read webpage ${host}`,
            risk_tier: 'low',
          });
          if (suspended) return suspended;
        }
        if (!ctx.httpConnector) {
          return { ok: false, error: 'HTTP egress connector unavailable.' };
        }
        const sid = startStep(`正在读取网页 ${url}`, 'worker.web_fetch', `正在读取：${url}`);
        try {
          const res = await ctx.httpConnector.execute({
            url,
            method: 'GET',
            runId: spec.runId,
            useCase: 'worker_web_fetch',
          });
          const plain = res.untrustedWrappedBody.slice(0, max_chars);
          endStep(
            sid,
            `读取网页 ${url}`,
            'worker.web_fetch',
            res.status < 400,
            `地址：${res.finalUrl}（HTTP ${res.status}）`,
            { url, status: res.status },
            { url },
          );
          return {
            ok: res.status < 400,
            status: res.status,
            final_url: res.finalUrl,
            content: plain,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Web fetch failed';
          endStep(
            sid,
            `读取网页 ${url}`,
            'worker.web_fetch',
            false,
            `读取失败：${msg}`,
            { url },
            { url },
          );
          return { ok: false, error: msg };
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
        if (!isWebFetchAllowed(ctx.db)) {
          const suspended = authorizeOrSetApproval({
            connector: 'http',
            destination: 'html.duckduckgo.com',
            use_case: 'worker_web_search',
            impact_summary: 'Search public web results',
            risk_tier: 'low',
          });
          if (suspended) return suspended;
        }
        if (!ctx.httpConnector) {
          return { ok: false, error: 'Web search connector unavailable.' };
        }
        const sid = startStep(`正在搜索：${query}`, 'worker.web_search', `检索主题：${query}`);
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
          endStep(
            sid,
            `找到 ${matches.length} 条网页结果：${query}`,
            'worker.web_search',
            true,
            `搜索了「${query}」，获得 ${matches.length} 条网页结果。\n\n${matches.map((m) => `- [${m.title || m.url}](${m.url})`).join('\n')}`,
            { query, count: matches.length },
            { query },
          );
          return { ok: true, results: matches };
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Web search failed';
          endStep(
            sid,
            `搜索网络 ${query}`,
            'worker.web_search',
            false,
            `检索失败：${msg}`,
            { query },
            { query },
          );
          return { ok: false, error: msg };
        }
      },
    }),

    browser: tool({
      description:
        'Browse public web pages through the managed BrowserBroker (navigate/snapshot/click/type/scroll/screenshot/takeover/handback/close), open the live session card, or verify a local HTML deliverable.',
      inputSchema: z.object({
        action: z.enum([
          'inspect_url',
          'smoke_test_html',
          'navigate',
          'snapshot',
          'click',
          'type',
          'scroll',
          'screenshot',
          'takeover',
          'handback',
          'close',
        ]),
        url: z.string().url().optional(),
        html_path: z.string().optional(),
        session_id: z.string().optional(),
        selector: z.string().max(500).optional(),
        text: z.string().max(4000).optional(),
        direction: z.enum(['up', 'down', 'top', 'bottom']).optional(),
        approval_id: z.string().optional(),
        preapproval_id: z.string().optional(),
      }),
      execute: async ({
        action,
        url,
        html_path,
        session_id,
        selector,
        text,
        direction,
        approval_id,
        preapproval_id,
      }) => {
        if (action === 'smoke_test_html' && html_path) {
          const sid = startStep(
            `正在测试网页 ${html_path}`,
            'worker.browser',
            `校验 \`${html_path}\`…`,
          );
          const resolved = resolveWorkerFile(ctx.dataDir, spec.workspaceSubdir, html_path);
          if (!existsSync(resolved.absPath)) {
            endStep(
              sid,
              `浏览器烟测 ${html_path}`,
              'worker.browser',
              false,
              `未找到 \`${resolved.relPosix}\`。`,
              { html_path },
              { html_path },
            );
            return { ok: false, error: `HTML file "${resolved.relPosix}" not found.` };
          }
          const html = readFileSync(resolved.absPath, 'utf8');
          const verified = await verifyInteractiveAppHtml(html, { runBrowserSmoke: true });
          endStep(
            sid,
            `浏览器烟测 ${html_path}`,
            'worker.browser',
            verified.ok,
            verified.ok ? '无头浏览器自检通过。' : `异常：${verified.errors.join('; ')}`,
            { html_path },
            { html_path },
          );
          return verified;
        }
        if (!ctx.browserBroker) {
          return { ok: false, error: 'Browser runtime is not attached in this worker.' };
        }
        const isInspect = action === 'inspect_url';
        const brokerActionRaw = isInspect ? 'snapshot' : action;
        const brokerActions: readonly BrowserActionName[] = [
          'navigate',
          'snapshot',
          'click',
          'type',
          'scroll',
          'screenshot',
          'takeover',
          'handback',
          'close',
        ];
        if (!brokerActions.includes(brokerActionRaw as BrowserActionName)) {
          return { ok: false, error: `Unsupported browser action "${action}".` };
        }
        const brokerAction = brokerActionRaw as BrowserActionName;
        if (!session_id && !url) {
          return { ok: false, error: 'A browser session_id or url is required.' };
        }
        if (!session_id && url && isPrivateOrLocalHostname(url)) {
          return { ok: false, error: 'Browser access to private/local URLs is blocked.' };
        }
        const sid = startStep(
          `正在浏览网页 ${url ?? session_id ?? ''}`,
          'worker.browser',
          url ? `打开：${url}` : `动作：${action}`,
        );
        try {
          let targetSessionId = session_id;
          if (!targetSessionId) {
            const opened = await ctx.browserBroker.openSession({
              runId: spec.runId,
              threadId: spec.threadId,
              ...(url ? { url } : {}),
            });
            targetSessionId = opened.id;
            const snap = await ctx.browserBroker.performAction({
              session_id: targetSessionId,
              action: 'snapshot',
            });
            const ok = snap.ok && !snap.needs_takeover;
            endStep(
              sid,
              `浏览网页：${snap.title || url || opened.id}`,
              'worker.browser',
              ok,
              snap.ok
                ? `已打开 **${snap.title || snap.url}**（会话 \`${targetSessionId}\`，状态 \`${snap.session.state}\`）。\n\n${(snap.text ?? '').slice(0, 1000)}`
                : `浏览器操作需要处理：${snap.error ?? snap.reason ?? snap.session.state}`,
              { url: snap.url ?? url, title: snap.title, session_id: targetSessionId },
              { url, action },
            );
            return {
              ok: snap.ok,
              session_id: targetSessionId,
              state: snap.session.state,
              url: snap.url,
              title: snap.title,
              text: snap.text,
              ...(snap.needs_takeover ? { needs_takeover: true, reason: snap.reason } : {}),
              ...(snap.error ? { error: snap.error } : {}),
            };
          }
          const res = await ctx.browserBroker.performAction({
            session_id: targetSessionId,
            action: brokerAction,
            ...(url ? { url } : {}),
            ...(selector ? { selector } : {}),
            ...(text ? { text } : {}),
            ...(direction ? { direction } : {}),
            ...(approval_id ? { approval_id } : {}),
            ...(preapproval_id ? { preapproval_id } : {}),
            ...(ctx.routineId ? { routine_id: ctx.routineId } : {}),
            ...(ctx.permissionMode ? { permission_mode: ctx.permissionMode } : {}),
          });
          const ok = res.ok && !res.needs_takeover && !res.hard_stop;
          endStep(
            sid,
            `浏览网页：${res.title || res.session.title || res.session.site || targetSessionId}`,
            'worker.browser',
            ok,
            res.ok
              ? `浏览器动作 **${action}** 完成（状态 \`${res.session.state}\`，${res.url ?? res.session.url}）。\n\n${(res.text ?? '').slice(0, 1000)}`
              : `浏览器动作 ${action} 未完成：${res.error ?? res.reason ?? res.session.state}`,
            {
              session_id: targetSessionId,
              state: res.session.state,
              url: res.url,
              title: res.title,
              hard_stop: res.hard_stop === true,
            },
            { session_id: targetSessionId, action },
          );
          return {
            ok: res.ok,
            session_id: targetSessionId,
            state: res.session.state,
            url: res.url,
            title: res.title,
            text: res.text,
            ...(res.screenshot_path ? { screenshot_path: res.screenshot_path } : {}),
            ...(res.needs_takeover ? { needs_takeover: true, reason: res.reason } : {}),
            ...(res.hard_stop ? { hard_stop: true, reason: 'rate_limited' } : {}),
            ...(res.error ? { error: res.error } : {}),
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Browser action failed.';
          const code = err instanceof AiloraError ? err.code : undefined;
          const approvalRequest =
            err instanceof AiloraError && err.code === 'ERR_APPROVAL_REQUIRED'
              ? err.details?.['approval_request']
              : undefined;
          endStep(
            sid,
            `浏览网页 ${url ?? session_id ?? ''}`,
            'worker.browser',
            false,
            approvalRequest ? '等待你确认后继续浏览器操作' : `浏览器操作失败：${msg}`,
            { session_id, action, code },
            { url, action },
          );
          if (approvalRequest && typeof approvalRequest === 'object') {
            return suspendForApproval(approvalRequest as WorkerApprovalRequest);
          }
          return {
            ok: false,
            error: msg,
            session_id,
            ...(code === 'ERR_APPROVAL_REQUIRED' ? { needs_approval: true } : {}),
            ...(code === 'ERR_BROWSER_TAKEOVER_REQUIRED' ? { needs_takeover: true } : {}),
            ...(code === 'ERR_CONNECTOR_RATE_LIMITED' ? { hard_stop: true } : {}),
          };
        }
      },
    }),

    mcp_call: tool({
      description: 'Invoke a pinned MCP server tool configured on the desk.',
      inputSchema: z.object({
        server_name: z.string().min(1),
        tool_name: z.string().min(1),
        args: z.record(z.unknown()).default({}),
        approval_id: z.string().optional(),
        idempotency_key: z.string().min(1).max(128).optional(),
      }),
      execute: async ({ server_name, tool_name, args, approval_id, idempotency_key }) => {
        const srv = ctx.db
          .prepare('SELECT id, name, enabled FROM mcp_servers WHERE name = ? AND enabled = 1')
          .get(server_name) as { id: string; name: string; enabled: number } | undefined;
        if (!srv) {
          return { ok: false, error: `Enabled MCP server "${server_name}" not found.` };
        }
        if (!ctx.mcpManager) {
          return { ok: false, error: 'MCP manager runtime is not attached in this worker.' };
        }
        const idemKey = toolIdemKey('mcp_call', idempotency_key, {
          server_name,
          tool_name,
          args,
        });
        const replayed = cachedIdempotentResult(idemKey);
        if (replayed) return replayed;
        const sid = startStep(
          `正在调用 ${server_name}.${tool_name}`,
          'worker.mcp_call',
          `调用工具：${server_name}.${tool_name}`,
        );
        try {
          const out = await ctx.mcpManager.callTool({
            serverId: srv.id,
            toolName: tool_name,
            arguments: args,
            runId: spec.runId,
            ...(approval_id ? { approvalId: approval_id } : {}),
            ...(ctx.routineId ? { routineId: ctx.routineId } : {}),
            ...(ctx.permissionMode ? { permissionMode: ctx.permissionMode } : {}),
          });
          endStep(
            sid,
            `调用 ${server_name}.${tool_name}`,
            'worker.mcp_call',
            true,
            `已完成 \`${server_name}.${tool_name}\` 调用。`,
            { server_name, tool_name },
            { server_name, tool_name },
          );
          const result = { ok: true, result: out };
          rememberIdempotentResult(idemKey, 'mcp_call', result);
          return result;
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'MCP call failed';
          const approvalRequest =
            err instanceof AiloraError && err.code === 'ERR_APPROVAL_REQUIRED'
              ? err.details?.['approval_request']
              : undefined;
          endStep(
            sid,
            `调用 ${server_name}.${tool_name}`,
            'worker.mcp_call',
            false,
            approvalRequest ? '等待你确认后继续调用外部工具' : `调用异常：${msg}`,
            { server_name, tool_name },
            { server_name, tool_name },
          );
          if (approvalRequest && typeof approvalRequest === 'object') {
            return suspendForApproval(approvalRequest as WorkerApprovalRequest);
          }
          return { ok: false, error: msg };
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
        idempotency_key: z.string().min(1).max(128).optional(),
      }),
      execute: async ({ title, intent, acceptance_criteria, idempotency_key }) => {
        if (!ctx.spawnChildTask) {
          return {
            ok: false,
            error: 'Subagent spawning is not enabled in this execution context.',
          };
        }
        const idemKey = toolIdemKey('spawn_subagent', idempotency_key, {
          title,
          intent,
          acceptance_criteria: acceptance_criteria ?? [],
        });
        const replayed = cachedIdempotentResult(idemKey);
        if (replayed) return replayed;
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
        const sid = startStep(
          `正在派发子任务：${title}`,
          'worker.spawn_subagent',
          `任务：${title}\n\n${intent}`,
        );
        const child = await ctx.spawnChildTask({
          parentRunId: spec.runId,
          threadId: spec.threadId,
          title,
          intent,
          acceptanceCriteria: acceptance_criteria,
        });
        endStep(
          sid,
          `已启动子智能体处理：${title}`,
          'worker.spawn_subagent',
          true,
          `已将「${title}」交由子智能体在独立上下文中执行。`,
          { title, childRunId: child.runId },
          { title },
        );
        const result = {
          ok: true,
          background_result: `<background-result status="${child.status}" run_id="${child.runId}" />`,
          run_id: child.runId,
        };
        rememberIdempotentResult(idemKey, 'spawn_subagent', result);
        return result;
      },
    }),

    update_plan: tool({
      description:
        'Maintain the user-facing todo checklist for this task, shown in Footprint. Create it near the start with concrete outcome steps (3-7 for simple work; as many phases/steps as needed for complex or long-running projects, up to 100), then keep it living as reality changes: revise the full ordered list with `steps` (preserve existing `id`s when possible), insert with `add_steps` (`after` accepts a step id/index/title), patch title/summary/status with `update_steps`, or drop obsolete steps with `remove_steps`. Use `complete_current` / `advance_to` while working; statuses support pending, running, done, blocked, failed, skipped (at most one running step). Never put internal cleanup like RESULT.md or self-review in the plan; step titles describe what the user will receive.',
      inputSchema: z.object({
        steps: z
          .array(
            z.object({
              id: z.string().min(1).max(80).optional(),
              title: z.string().min(1).max(160),
              summary: z.string().max(1000).optional(),
              acceptance_criterion: z.string().max(500).optional(),
              status: z
                .enum(['pending', 'running', 'done', 'failed', 'blocked', 'skipped'])
                .optional(),
            }),
          )
          .min(1)
          .max(100)
          .optional(),
        add_steps: z
          .array(
            z.object({
              title: z.string().min(1).max(160),
              summary: z.string().max(1000).optional(),
              acceptance_criterion: z.string().max(500).optional(),
              after: z.string().min(1).max(160).optional(),
            }),
          )
          .min(1)
          .max(100)
          .optional(),
        update_steps: z
          .array(
            z.object({
              step: z.string().min(1).max(160),
              title: z.string().min(1).max(160).optional(),
              summary: z.string().max(1000).optional(),
              acceptance_criterion: z.string().max(500).optional(),
              status: z
                .enum(['pending', 'running', 'done', 'failed', 'blocked', 'skipped'])
                .optional(),
            }),
          )
          .min(1)
          .max(100)
          .optional(),
        remove_steps: z.array(z.string().min(1).max(160)).min(1).max(100).optional(),
        advance_to: z.string().min(1).max(160).optional(),
        complete_current: z.boolean().optional(),
      }),
      execute: async ({
        steps,
        add_steps,
        update_steps,
        remove_steps,
        advance_to,
        complete_current,
      }) => {
        try {
          const res = applyWorkerPlanUpdate(ctx.db, {
            runId: spec.runId,
            workerId: ctx.workerId,
            input: {
              ...(steps !== undefined
                ? {
                    steps: steps.map((step) => ({
                      ...(step.id ? { id: step.id } : {}),
                      title: step.title,
                      ...(step.summary !== undefined ? { summary: step.summary } : {}),
                      ...(step.acceptance_criterion !== undefined
                        ? { acceptance_criterion: step.acceptance_criterion }
                        : {}),
                      ...(step.status !== undefined ? { status: step.status } : {}),
                    })),
                  }
                : {}),
              ...(add_steps !== undefined
                ? {
                    add_steps: add_steps.map((step) => ({
                      title: step.title,
                      ...(step.summary !== undefined ? { summary: step.summary } : {}),
                      ...(step.acceptance_criterion !== undefined
                        ? { acceptance_criterion: step.acceptance_criterion }
                        : {}),
                      ...(step.after !== undefined ? { after: step.after } : {}),
                    })),
                  }
                : {}),
              ...(update_steps !== undefined
                ? {
                    update_steps: update_steps.map((step) => ({
                      step: step.step,
                      ...(step.title !== undefined ? { title: step.title } : {}),
                      ...(step.summary !== undefined ? { summary: step.summary } : {}),
                      ...(step.acceptance_criterion !== undefined
                        ? { acceptance_criterion: step.acceptance_criterion }
                        : {}),
                      ...(step.status !== undefined ? { status: step.status } : {}),
                    })),
                  }
                : {}),
              ...(remove_steps !== undefined ? { remove_steps } : {}),
              ...(advance_to !== undefined ? { advance_to } : {}),
              ...(complete_current !== undefined ? { complete_current } : {}),
            },
          });
          ctx.deskBridge?.flushEvents();
          return {
            ok: true,
            plan_version: res.plan_version,
            steps: res.steps.map((s) => ({
              id: s.id,
              seq: s.seq + 1,
              title: s.title,
              summary: s.summary,
              status: s.status,
            })),
          };
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      },
    }),

    ask_user: tool({
      description: 'Send a structured multi-question slip or approval request to the user.',
      inputSchema: z.object({
        title: z.string().max(120).optional(),
        questions: z.array(InteractionQuestionSchema).min(1).max(4),
        idempotency_key: z.string().min(1).max(128).optional(),
      }),
      execute: async ({ title, questions, idempotency_key }) => {
        if (!ctx.deskBridge) {
          return { ok: false, error: 'Desk interaction bridge unavailable.' };
        }
        const idemKey = toolIdemKey('ask_user', idempotency_key, { title, questions });
        const replayed = cachedIdempotentResult(idemKey);
        if (replayed) return replayed;
        const emitted = ctx.deskBridge.emitInteractionCard({
          threadId: spec.threadId,
          runId: spec.runId,
          cardKind: questions.length > 1 ? 'form' : 'question',
          ...(title ? { title } : {}),
          questions,
          blocksPresence: false,
        });
        ctx.deskBridge.flushEvents();
        endStep(
          undefined,
          `向用户确认`,
          'worker.ask_user',
          true,
          `已递出一张确认单：${title ?? questions[0]?.prompt ?? '请确认'}`,
          { title },
          { title },
        );
        const result = { ok: true, card_id: emitted.cardId, message_id: emitted.messageId };
        rememberIdempotentResult(idemKey, 'ask_user', result);
        return result;
      },
    }),

    finish: tool({
      description:
        'Finalize task deliverables, run acceptance self-check, and mark the run ready to conclude. `summary` is a short natural note to the user (one or two sentences about what is ready and where) — never a report, word count, test summary, or process narration. Deliverable files must contain only the finished content the user asked for.',
      inputSchema: z.object({
        summary: z
          .string()
          .min(1)
          .max(2000)
          .describe(
            'One or two natural sentences for the user about what is ready; no word counts, internal bookkeeping, or engineering report.',
          ),
        deliverable_paths: z.array(z.string().min(1)).max(24).optional(),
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
        atomicWriteUtf8(resultMdPath.absPath, lines, workspaceDir);

        if (publish_board && ctx.deskBridge) {
          const requestedKind = spec.metadata?.['task_kind'];
          const intentHay = `${spec.title} ${spec.intent}`;
          const explicitlyApp =
            requestedKind === 'interactive_app' ||
            /(?:应用|画板|网页|面板|计算器|计时|清单|打卡|图表|看板|转盘|web\b|html\b|app\b|board\b|widget|dashboard|tracker)/i.test(
              intentHay,
            );
          const isDocumentTask =
            requestedKind === 'document' ||
            (!explicitlyApp &&
              /(?:文章|散文|随笔|日记|故事|小说|作文|文档|笔记|报告|摘要|总结|书评|随感|随记|essay|article|report|document|note|markdown)/i.test(
                intentHay,
              ));
          if (isDocumentTask) {
            return {
              ok: false,
              error:
                'Document/essay tasks must save only clean Markdown/document files into Collection (收藏); do NOT create HTML files or call finish.publish_board.',
            };
          }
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
              sourcePath: normRel,
            });
            const deliverable: WorkerDeliverable = {
              path: normRel,
              title: relPath.split('/').at(-1) ?? relPath,
              artifactKind: kind,
              mimeType: mime,
              bytes: bytes.byteLength,
              libraryItemId: pub.libraryItemId,
            };
            const existingIndex = state.deliverables.findIndex((d) => d.path === normRel);
            if (existingIndex >= 0) {
              state.deliverables[existingIndex] = deliverable;
            } else {
              state.deliverables.push(deliverable);
            }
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
        endStep(
          undefined,
          `整理并核验成果`,
          'worker.finish',
          true,
          summary.trim(),
          { deliverables: state.deliverables.length },
          { summary: summary.slice(0, 60) },
        );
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

  if (ctx.onApprovalRequired) {
    const guarded: Record<string, unknown> = {};
    for (const [name, entry] of Object.entries(tools)) {
      const toolEntry = entry as {
        readonly execute?: (...args: unknown[]) => Promise<unknown>;
      };
      if (typeof toolEntry.execute !== 'function') {
        guarded[name] = entry;
        continue;
      }
      const originalExecute = toolEntry.execute.bind(toolEntry);
      guarded[name] = {
        ...toolEntry,
        execute: async (...args: unknown[]) => {
          if (state.pendingApproval) {
            return {
              ok: false,
              skipped: true,
              needs_approval: true,
              error: 'Waiting for user approval before continuing.',
            };
          }
          return originalExecute(...args);
        },
      };
    }
    return { tools: guarded as ToolSet, state };
  }

  return { tools, state };
}
