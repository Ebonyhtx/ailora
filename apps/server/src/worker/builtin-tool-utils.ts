import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  AiloraError,
  isGitInternalPathSegment,
  stripInlineMarkdownForPlainTitle,
} from '@ailora/protocol';
import {
  isBlockedFsPath,
  isBlockedFsSegment,
  resolveSafeDataPath,
} from '../config/workspace-fs.js';
const SKIP_WALK_DIRS = new Set(['node_modules', '.git', 'dist', 'vault', 'logs']);
/** Keep verifier read-only tool previews small so context/cache tokens stay bounded. */
export const VERIFIER_TOOL_OUTPUT_MAX_CHARS = 2_400;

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

  const tryFuzzyMatch = ():
    | { readonly ok: true; readonly result: FuzzyMatchResult }
    | { readonly ok: false; readonly kind: 'ambiguous' | 'not_found'; readonly error: string } => {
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
        kind: 'ambiguous',
        error: `Patch target matched ${tier3Hits.length} blocks after indent normalization.`,
      };
    }
    if (tier2Hits.length > 1) {
      return {
        ok: false,
        kind: 'ambiguous',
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

    return {
      ok: false,
      kind: 'not_found',
      error: 'Patch target did not match any block in file.',
    };
  };

  if (options.allowFuzzy === false) {
    if (tier2Hits.length > 1) {
      return {
        ok: false,
        error: `Patch target matched ${tier2Hits.length} blocks after line-level trimming; include more surrounding context.`,
      };
    }
    const fuzzyProbe = tryFuzzyMatch();
    if (fuzzyProbe.ok) {
      return {
        ok: false,
        error: `Patch target did not match exact or line-level text, but fuzzy matching found a unique tier ${fuzzyProbe.result.matchTier} match. Call edit again with fuzzy=true and the same hunks (returns a visible diff preview).`,
      };
    }
    if (fuzzyProbe.kind === 'ambiguous') {
      return {
        ok: false,
        error: `Patch target matched multiple blocks even with fuzzy matching (${fuzzyProbe.error}) Include more surrounding context.`,
      };
    }
    return {
      ok: false,
      error:
        'Patch target did not match exact, line-level or fuzzy text in the current file. Re-read the current relevant lines and correct this hunk; do not repeat the same hunks unchanged.',
    };
  }

  const fuzzyResult = tryFuzzyMatch();
  if (fuzzyResult.ok) return { ok: true, result: fuzzyResult.result };
  return { ok: false, error: fuzzyResult.error };
}

export interface WorkspaceTextStats {
  readonly chars: number;
  readonly non_whitespace_chars: number;
  readonly cjk_chars: number;
  readonly words: number;
  readonly lines: number;
  readonly paragraphs: number;
}

export function derivePublishedCollectionTitle(
  path: string,
  content: string,
  artifactTitle: string | undefined,
  artifactKind: string,
): string {
  let explicit = stripInlineMarkdownForPlainTitle(artifactTitle);
  if (explicit && artifactKind === 'markdown') {
    // Models often copy the filename into artifact_title; keep the Collection title clean.
    const withoutExt = explicit.replace(/\.(?:md|markdown|txt)$/i, '').trim();
    if (withoutExt) explicit = withoutExt;
  }
  if (explicit) return explicit.slice(0, 160);
  const fallback = path.split('/').at(-1) ?? path;
  if (artifactKind === 'markdown') {
    const firstHeading = /^\s{0,3}#\s+(.+?)\s*#*\s*$/m.exec(content.slice(0, 4_000));
    const heading = stripInlineMarkdownForPlainTitle(firstHeading?.[1]);
    if (heading) return heading.slice(0, 160);
  }
  return fallback.slice(0, 160);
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

function assertRealPathInsideWorkspace(absPath: string, workspaceRootAbs: string): void {
  const rootReal = existsSync(workspaceRootAbs)
    ? realpathSync(workspaceRootAbs)
    : resolve(workspaceRootAbs);
  let probe = absPath;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (!existsSync(probe)) {
    throw new AiloraError(
      'ERR_AUTH_FORBIDDEN',
      'Worker file path escapes the current task workspace.',
      { details: { reason_code: 'workspace_path_outside' } },
    );
  }
  const probeReal = realpathSync(probe);
  const tail = relative(probe, absPath);
  const resolvedReal = resolve(probeReal, tail);
  const rel = relative(rootReal, resolvedReal).replace(/\\/g, '/');
  if (
    !rel ||
    rel === '.' ||
    rel.startsWith('..') ||
    isAbsolute(rel) ||
    rel.split('/').includes('..')
  ) {
    throw new AiloraError(
      'ERR_AUTH_FORBIDDEN',
      'Worker file access is limited to the current task workspace (symlink/junction escape is forbidden).',
      { details: { reason_code: 'workspace_path_outside' } },
    );
  }
}

/**
 * Resolves worker file paths strictly inside the current task workspace. Workers cannot
 * address other runs, `memory/`, `notes/`, or `library/` through path prefixes; Collection
 * items are exposed only through the explicit read-only `read("library://<item-id>")` URI.
 */
export function resolveWorkerFile(
  dataDir: string,
  workspaceSubdir: string,
  rawPath: string,
  options: { readonly access?: 'read' | 'write' } = {},
): { readonly absPath: string; readonly relPosix: string } {
  void options;
  const workspaceRoot = resolveSafeDataPath(dataDir, workspaceSubdir);
  if (workspaceRoot.relPosix.split('/').some((seg) => isGitInternalPathSegment(seg))) {
    throw new AiloraError(
      'ERR_AUTH_FORBIDDEN',
      'Worker file tools cannot read or modify .git internals.',
      { details: { reason_code: 'git_internals_forbidden' } },
    );
  }
  const rawClean = rawPath.replace(/\\/g, '/').trim();
  if (isAbsolute(rawPath) || /^[a-zA-Z]:/.test(rawClean)) {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Worker file paths must be workspace-relative.', {
      details: { reason_code: 'workspace_path_outside' },
    });
  }
  if (rawClean.split('/').includes('..')) {
    throw new AiloraError(
      'ERR_AUTH_FORBIDDEN',
      'Worker file paths must not traverse outside the task workspace.',
      { details: { reason_code: 'workspace_path_outside' } },
    );
  }
  const trimmed = rawClean.replace(/^\.\//, '').replace(/^\/+/, '');
  if (!trimmed || trimmed === '.') {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', 'A concrete file path is required.', {
      details: { reason_code: 'workspace_path_outside' },
    });
  }
  if (trimmed.includes(':')) {
    throw new AiloraError(
      'ERR_AUTH_FORBIDDEN',
      'Worker file paths must be plain relative paths without drive or stream separators.',
      { details: { reason_code: 'workspace_path_outside' } },
    );
  }
  const trimmedLower = trimmed.toLowerCase();
  if (trimmedLower.startsWith('tasks/') || trimmedLower.includes('/tasks/')) {
    throw new AiloraError(
      'ERR_AUTH_FORBIDDEN',
      'Worker file access is limited to the current task workspace (cross-task paths are forbidden).',
      { details: { reason_code: 'cross_task_path_forbidden' } },
    );
  }
  if (
    trimmedLower.startsWith('library/') ||
    trimmedLower.includes('/library/') ||
    trimmedLower === 'library'
  ) {
    throw new AiloraError(
      'ERR_AUTH_FORBIDDEN',
      'Workers cannot access library/ via file paths; use read("library://<item-id>") with a library item id.',
      { details: { reason_code: 'library_path_forbidden' } },
    );
  }
  if (
    trimmedLower.startsWith('memory/') ||
    trimmedLower.startsWith('notes/') ||
    trimmedLower.includes('/memory/') ||
    trimmedLower.includes('/notes/')
  ) {
    throw new AiloraError(
      'ERR_AUTH_FORBIDDEN',
      'Worker file tools cannot access memory/ or notes/ directly.',
      { details: { reason_code: 'memory_path_forbidden' } },
    );
  }
  if (trimmed.split('/').some((seg) => isGitInternalPathSegment(seg))) {
    throw new AiloraError(
      'ERR_AUTH_FORBIDDEN',
      'Worker file tools cannot read or modify .git internals.',
      { details: { reason_code: 'git_internals_forbidden' } },
    );
  }
  const candidate = resolveSafeDataPath(dataDir, `${workspaceSubdir}/${trimmed}`);
  const rel = relative(workspaceRoot.absPath, candidate.absPath).replace(/\\/g, '/');
  if (!rel || rel.startsWith('..') || isAbsolute(rel) || rel.split('/').includes('..')) {
    throw new AiloraError(
      'ERR_AUTH_FORBIDDEN',
      'Worker file path escapes the current task workspace.',
      { details: { reason_code: 'workspace_path_outside' } },
    );
  }
  if (
    rel.split('/').some((seg) => isGitInternalPathSegment(seg)) ||
    candidate.relPosix.split('/').some((seg) => isGitInternalPathSegment(seg))
  ) {
    throw new AiloraError(
      'ERR_AUTH_FORBIDDEN',
      'Worker file tools cannot read or modify .git internals.',
      { details: { reason_code: 'git_internals_forbidden' } },
    );
  }
  assertRealPathInsideWorkspace(candidate.absPath, workspaceRoot.absPath);
  return candidate;
}

export function globToRegExp(pattern: string): RegExp {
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

export function walkSafeFiles(rootDir: string, startSubdir: string, limit = 400): string[] {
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
      if (SKIP_WALK_DIRS.has(ent.name) || isBlockedFsSegment(ent.name)) continue;
      const childRel = relDir ? `${relDir}/${ent.name}` : ent.name;
      if (ent.isDirectory() && (ent.name === '.scratch' || isBlockedFsPath(childRel))) continue;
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

export function isPrivateOrLocalHostname(urlStr: string): boolean {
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

export function buildEditDiffPreview(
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

export function resolveWorkspaceFileStrict(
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
  | { readonly ok: false; readonly error: string; readonly reasonCode: string } {
  const cleaned = rawPath.replace(/\\/g, '/').trim();
  if (!cleaned || cleaned.startsWith('/') || /^[a-zA-Z]:/.test(cleaned)) {
    return {
      ok: false,
      error: 'Patch paths must be workspace-relative.',
      reasonCode: 'workspace_path_outside',
    };
  }
  if (cleaned.split('/').includes('..')) {
    return {
      ok: false,
      error: 'Patch paths must not traverse outside the workspace.',
      reasonCode: 'workspace_path_outside',
    };
  }
  const resolved = resolveWorkerFile(dataDir, workspaceSubdir, cleaned);
  const rel = relative(workspaceDir, resolved.absPath).replace(/\\/g, '/');
  if (!rel || rel.startsWith('..') || rel.split('/').includes('..')) {
    return {
      ok: false,
      error: 'Patch path escapes the task workspace.',
      reasonCode: 'workspace_path_outside',
    };
  }
  return { ok: true, absPath: resolved.absPath, relToWorkspace: rel, relPosix: resolved.relPosix };
}
