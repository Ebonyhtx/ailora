import { spawn } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { hasBlockedFsSegment, isBlockedFsSegment } from '../config/workspace-fs.js';
import { buildWorkerChildEnv } from './child-env.js';

const MAX_TS_FILE_BYTES = 2 * 1024 * 1024;
const MAX_RG_STDOUT_BYTES = 16 * 1024 * 1024;
const RG_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_HITS = 100;
const DEFAULT_MAX_FILES = 1_000;
const DEFAULT_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.snapshots',
  '.scratch',
  'tool-outputs',
]);
export const DEFAULT_BLOCKED_SEARCH_GLOBS: readonly string[] = [
  '!vault',
  '!vault/**',
  '!**/vault',
  '!**/vault/**',
  '!.env',
  '!**/.env',
  '!.env.*',
  '!**/.env.*',
  '!*.enc',
  '!**/*.enc',
  '!*.key',
  '!**/*.key',
  '!*.pem',
  '!**/*.pem',
  '!*.p12',
  '!**/*.p12',
  '!*.pfx',
  '!**/*.pfx',
  '!*.db',
  '!**/*.db',
  '!*.db-wal',
  '!**/*.db-wal',
  '!*.db-shm',
  '!**/*.db-shm',
  '!*.sqlite',
  '!**/*.sqlite',
  '!*.sqlite3',
  '!**/*.sqlite3',
  '!*.sqlite-wal',
  '!**/*.sqlite-wal',
  '!*.sqlite-shm',
  '!**/*.sqlite-shm',
];

export interface SearchWorkspaceInput {
  workspaceDir: string;
  query: string;
  include?: string[];
  exclude?: string[];
  contextLines?: number;
  multiline?: boolean;
  maxHits?: number;
  maxFiles?: number;
  caseSensitive?: boolean;
  regex?: boolean;
  literal?: boolean;
  symbols?: boolean;
}

export interface SearchHit {
  path: string;
  line: number;
  column?: number;
  text: string;
  context_before?: string[];
  context_after?: string[];
}

export interface SearchWorkspaceResult {
  engine: 'ripgrep' | 'typescript';
  hits: SearchHit[];
  truncated: boolean;
  files_searched: number;
  error?: string;
}

interface NormalizedSearchOptions {
  readonly rootAbs: string;
  readonly rootReal: string;
  readonly query: string;
  readonly include: readonly string[];
  readonly exclude: readonly string[];
  readonly contextLines: number;
  readonly multiline: boolean;
  readonly maxHits: number;
  readonly maxFiles: number;
  readonly caseSensitive: boolean;
  readonly regexMode: boolean;
  readonly symbolsOnly: boolean;
}

interface CompiledFilters {
  readonly include: readonly RegExp[];
  readonly exclude: readonly RegExp[];
  readonly excludeDirPrefixes: readonly string[];
}

interface RgRunResult {
  readonly kind: 'ran' | 'unavailable';
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly capped: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function errorResult(error: string): SearchWorkspaceResult {
  return {
    engine: 'typescript',
    hits: [],
    truncated: false,
    files_searched: 0,
    error,
  };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeInput(input: SearchWorkspaceInput):
  | {
      readonly ok: true;
      readonly options: NormalizedSearchOptions;
    }
  | {
      readonly ok: false;
      readonly error: string;
    } {
  if (!input || typeof input !== 'object') {
    return { ok: false, error: 'Search input must be an object' };
  }
  if (typeof input.workspaceDir !== 'string' || !input.workspaceDir.trim()) {
    return { ok: false, error: 'workspaceDir is required' };
  }
  const rootAbs = resolve(input.workspaceDir);
  let rootIsDir = false;
  try {
    rootIsDir = existsSync(rootAbs) && statSync(rootAbs).isDirectory();
  } catch {
    rootIsDir = false;
  }
  if (!rootIsDir) {
    return { ok: false, error: 'Workspace directory does not exist or is not a directory' };
  }
  let rootReal = rootAbs;
  try {
    rootReal = realpathSync(rootAbs);
  } catch {
    rootReal = rootAbs;
  }
  if (typeof input.query !== 'string' || !input.query.trim()) {
    return { ok: false, error: 'query must be a non-empty string' };
  }
  if (input.query.length > 1_000) {
    return { ok: false, error: 'query exceeds 1000 characters' };
  }

  const include: string[] = [];
  const exclude: string[] = [];
  const absorb = (list: string[] | undefined, kind: 'include' | 'exclude'): void => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (typeof item !== 'string') continue;
      let pattern = item.trim().replace(/\\/g, '/');
      if (!pattern) continue;
      let target: 'include' | 'exclude' = kind;
      if (pattern.startsWith('!')) {
        target = 'exclude';
        pattern = pattern.slice(1).trim();
      }
      if (!pattern) continue;
      const bucket = target === 'include' ? include : exclude;
      if (bucket.length < 100 && !bucket.includes(pattern)) bucket.push(pattern);
    }
  };
  absorb(input.include, 'include');
  absorb(input.exclude, 'exclude');

  const contextRaw =
    typeof input.contextLines === 'number' && Number.isFinite(input.contextLines)
      ? input.contextLines
      : 0;
  const contextLines = Math.max(0, Math.min(10, Math.floor(contextRaw)));
  const maxHitsRaw =
    typeof input.maxHits === 'number' && Number.isFinite(input.maxHits)
      ? input.maxHits
      : DEFAULT_MAX_HITS;
  const maxHits = Math.max(1, Math.min(1_000, Math.floor(maxHitsRaw)));
  const maxFilesRaw =
    typeof input.maxFiles === 'number' && Number.isFinite(input.maxFiles)
      ? input.maxFiles
      : DEFAULT_MAX_FILES;
  const maxFiles = Math.max(1, Math.min(5_000, Math.floor(maxFilesRaw)));
  const regexMode =
    input.literal === true ? false : input.regex === true || input.literal === false;

  return {
    ok: true,
    options: {
      rootAbs,
      rootReal,
      query: input.query,
      include,
      exclude,
      contextLines,
      multiline: input.multiline === true,
      maxHits,
      maxFiles,
      caseSensitive: input.caseSensitive === true,
      regexMode,
      symbolsOnly: input.symbols === true,
    },
  };
}

function expandGlobBraces(pattern: string): string[] {
  const open = pattern.indexOf('{');
  if (open === -1) return [pattern];
  const close = pattern.indexOf('}', open + 1);
  if (close === -1) return [pattern];
  const prefix = pattern.slice(0, open);
  const body = pattern.slice(open + 1, close);
  const suffix = pattern.slice(close + 1);
  const parts = body.split(',');
  if (parts.length <= 1) return expandGlobBraces(`${prefix}${body}${suffix}`);
  const expanded: string[] = [];
  for (const part of parts) {
    for (const item of expandGlobBraces(`${prefix}${part}${suffix}`)) {
      expanded.push(item);
    }
  }
  return expanded.length > 0 ? expanded : [pattern];
}

function globBodyToRegex(pattern: string): string {
  let out = '';
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index] ?? '';
    if (char === '*') {
      if (pattern[index + 1] === '*') {
        if (pattern[index + 2] === '/') {
          out += '(?:.*/)?';
          index += 2;
        } else {
          out += '.*';
          index += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (char === '?') {
      out += '[^/]';
    } else if ('\\/.+^$()|[]{}'.includes(char)) {
      out += `\\${char}`;
    } else {
      out += char;
    }
  }
  return out;
}

function compileGlob(pattern: string): RegExp {
  const variants = expandGlobBraces(pattern).map((variant) => {
    const normalized = variant.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
    const body = globBodyToRegex(normalized);
    return normalized.includes('/') ? `^${body}$` : `(?:^|/)${body}$`;
  });
  return new RegExp(`(?:${variants.join('|')})`);
}

function compileFilters(options: NormalizedSearchOptions): CompiledFilters {
  return {
    include: options.include.map(compileGlob),
    exclude: options.exclude.map(compileGlob),
    excludeDirPrefixes: options.exclude
      .map((pattern) => pattern.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, ''))
      .filter((pattern) => pattern.endsWith('/**'))
      .map((pattern) => pattern.slice(0, -3))
      .filter((pattern) => pattern.length > 0),
  };
}

function matchesExclude(relPath: string, filters: CompiledFilters, isDir: boolean): boolean {
  if (filters.exclude.some((rx) => rx.test(relPath))) return true;
  if (isDir) {
    for (const prefix of filters.excludeDirPrefixes) {
      if (relPath === prefix || relPath.startsWith(`${prefix}/`)) return true;
    }
  }
  return false;
}

function matchesInclude(relPath: string, filters: CompiledFilters): boolean {
  if (filters.include.length === 0) return true;
  return filters.include.some((rx) => rx.test(relPath));
}

function buildRipgrepArgs(options: NormalizedSearchOptions): string[] {
  const args = [
    '--json',
    '--sort=path',
    '--no-ignore',
    '--hidden',
    '--color=never',
    '--line-number',
    '--max-filesize=2M',
    `--max-count=${options.maxHits + 1}`,
  ];
  if (!options.caseSensitive) args.push('-i');
  if (!options.regexMode) args.push('-F');
  if (options.multiline) args.push('-U');
  if (options.contextLines > 0) args.push('--context', String(options.contextLines));
  // Positive include globs must come before negative exclusion globs: ripgrep applies
  // glob overrides in order, so later excludes win over an earlier broad include.
  for (const pattern of options.include) {
    args.push('--glob', pattern);
  }
  for (const dir of DEFAULT_SKIP_DIRS) {
    args.push('--iglob', `!**/${dir}/**`, '--iglob', `!${dir}/**`);
  }
  for (const pattern of options.exclude) {
    args.push('--glob', `!${pattern}`);
  }
  for (const pattern of DEFAULT_BLOCKED_SEARCH_GLOBS) {
    args.push('--iglob', pattern);
  }
  args.push('-e', options.query);
  return args;
}

function runRipgrep(cwd: string, args: readonly string[]): Promise<RgRunResult> {
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn('rg', [...args], {
        cwd,
        env: buildWorkerChildEnv(),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      resolvePromise({
        kind: 'unavailable',
        status: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        capped: false,
      });
      return;
    }

    let settled = false;
    let spawnFailed = false;
    let timedOut = false;
    let capped = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timer: NodeJS.Timeout | null = null;

    const finish = (status: number | null): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolvePromise({
        kind: spawnFailed ? 'unavailable' : 'ran',
        status,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
        capped,
      });
    };

    timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // Ignore kill failures; close will settle the promise.
      }
      finish(null);
    }, RG_TIMEOUT_MS);

    child.on('error', () => {
      spawnFailed = true;
      finish(null);
    });
    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > MAX_RG_STDOUT_BYTES) {
        capped = true;
        try {
          child.kill();
        } catch {
          // Ignore kill failures.
        }
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes < 64 * 1024) {
        stderrChunks.push(chunk);
        stderrBytes += chunk.byteLength;
      }
    });
    child.on('close', (code) => {
      finish(typeof code === 'number' ? code : null);
    });
  });
}

function normalizeRgPath(raw: string, rootAbs: string): string | null {
  let value = raw.replace(/\\/g, '/');
  if (isAbsolute(raw) || /^[A-Za-z]:\//.test(value)) {
    const rel = relative(rootAbs, resolve(raw)).replace(/\\/g, '/');
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
    value = rel;
  }
  value = value.replace(/^\.\//, '');
  if (!value || value.startsWith('/') || value.startsWith('..')) return null;
  return value;
}

interface RgMatchTemp {
  readonly path: string;
  readonly line: number;
  readonly column: number | undefined;
  readonly text: string;
  readonly startLine: number;
  readonly endLine: number;
}

function parseRipgrepOutput(
  stdout: string,
  options: NormalizedSearchOptions,
  capped: boolean,
  timedOut: boolean,
): {
  readonly hits: SearchHit[];
  readonly truncated: boolean;
  readonly filesSearched: number;
} {
  const contextByFile = new Map<string, Map<number, string>>();
  const matches: RgMatchTemp[] = [];
  const seenPaths = new Set<string>();
  let rawMatchCount = 0;
  let filesSearched: number | undefined;

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine) as unknown;
    } catch {
      continue;
    }
    const event = asRecord(parsed);
    if (!event) continue;
    const type = event['type'];
    const data = asRecord(event['data']);
    if (typeof type !== 'string' || !data) continue;

    const pathObj = asRecord(data['path']);
    const rawPath = pathObj && typeof pathObj['text'] === 'string' ? pathObj['text'] : null;
    const path = rawPath ? normalizeRgPath(rawPath, options.rootAbs) : null;
    if (path && hasBlockedFsSegment(path)) continue;
    if (path) seenPaths.add(path);

    if (type === 'summary') {
      const stats = asRecord(data['stats']);
      const searches = stats?.['searches'];
      if (typeof searches === 'number' && Number.isFinite(searches) && searches >= 0) {
        filesSearched = Math.floor(searches);
      }
      continue;
    }

    if (type === 'context') {
      if (!path) continue;
      const lineNumber = data['line_number'];
      const linesObj = asRecord(data['lines']);
      const linesText = linesObj && typeof linesObj['text'] === 'string' ? linesObj['text'] : null;
      if (typeof lineNumber !== 'number' || linesText === null) continue;
      const cleaned = linesText.replace(/\r?\n$/, '');
      let map = contextByFile.get(path);
      if (!map) {
        map = new Map<number, string>();
        contextByFile.set(path, map);
      }
      map.set(Math.floor(lineNumber), cleaned);
      continue;
    }

    if (type !== 'match') continue;
    rawMatchCount += 1;
    if (matches.length >= options.maxHits + 50) continue;
    if (!path) continue;
    const lineNumber = data['line_number'];
    const linesObj = asRecord(data['lines']);
    const linesText = linesObj && typeof linesObj['text'] === 'string' ? linesObj['text'] : null;
    if (typeof lineNumber !== 'number' || linesText === null) continue;
    const cleaned = linesText.replace(/\r?\n$/, '');
    const lineParts = cleaned.split(/\r?\n/);
    const lineCount = Math.max(1, lineParts.length);
    const startLine = Math.max(1, Math.floor(lineNumber));
    const endLine = startLine + lineCount - 1;
    const text = cleaned.slice(0, 2_000);

    let matchText = '';
    let submatchStart: number | undefined;
    const submatches = Array.isArray(data['submatches']) ? data['submatches'] : [];
    const firstSub = asRecord(submatches[0]);
    if (firstSub) {
      const matchObj = asRecord(firstSub['match']);
      if (matchObj && typeof matchObj['text'] === 'string') matchText = matchObj['text'];
      if (typeof firstSub['start'] === 'number' && Number.isFinite(firstSub['start'])) {
        submatchStart = Math.floor(firstSub['start']);
      }
    }
    let column: number | undefined;
    const firstLine = lineParts[0] ?? '';
    const firstMatchLine = matchText.split(/\r?\n/)[0] ?? '';
    if (firstMatchLine) {
      const haystack = options.caseSensitive ? firstLine : firstLine.toLowerCase();
      const needle = options.caseSensitive ? firstMatchLine : firstMatchLine.toLowerCase();
      const found = haystack.indexOf(needle);
      if (found >= 0) column = found + 1;
    }
    if (column === undefined && submatchStart !== undefined) {
      column = submatchStart + 1;
    }
    matches.push({
      path,
      line: startLine,
      column,
      text,
      startLine,
      endLine,
    });
  }

  matches.sort((a, b) => {
    if (a.path !== b.path) return a.path.localeCompare(b.path);
    if (a.line !== b.line) return a.line - b.line;
    if ((a.column ?? 0) !== (b.column ?? 0)) return (a.column ?? 0) - (b.column ?? 0);
    return 0;
  });

  const selected = matches.slice(0, options.maxHits);
  const hits: SearchHit[] = selected.map((match) => {
    const before: string[] = [];
    const after: string[] = [];
    if (options.contextLines > 0) {
      const contextMap = contextByFile.get(match.path);
      if (contextMap) {
        for (
          let line = Math.max(1, match.startLine - options.contextLines);
          line < match.startLine;
          line += 1
        ) {
          const value = contextMap.get(line);
          if (value !== undefined) before.push(value);
        }
        for (
          let line = match.endLine + 1;
          line <= match.endLine + options.contextLines;
          line += 1
        ) {
          const value = contextMap.get(line);
          if (value !== undefined) after.push(value);
        }
      }
    }
    const hit: SearchHit = {
      path: match.path,
      line: match.line,
      ...(match.column !== undefined ? { column: match.column } : {}),
      text: match.text,
      ...(before.length > 0 ? { context_before: before } : {}),
      ...(after.length > 0 ? { context_after: after } : {}),
    };
    return hit;
  });

  return {
    hits,
    truncated: rawMatchCount > options.maxHits || capped || timedOut,
    filesSearched: filesSearched ?? seenPaths.size,
  };
}

function walkSearchFiles(
  options: NormalizedSearchOptions,
  filters: CompiledFilters,
): { readonly files: string[]; readonly truncated: boolean } {
  const files: string[] = [];
  let truncated = false;
  const visit = (absDir: string, relDir: string): void => {
    if (truncated) return;
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (truncated) break;
      if (DEFAULT_SKIP_DIRS.has(entry.name.toLowerCase()) || isBlockedFsSegment(entry.name)) {
        continue;
      }
      const abs = join(absDir, entry.name);
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (matchesExclude(rel, filters, true)) continue;
        visit(abs, rel);
      } else if (st.isFile()) {
        if (!matchesInclude(rel, filters)) continue;
        if (matchesExclude(rel, filters, false)) continue;
        if (files.length >= options.maxFiles) {
          truncated = true;
          break;
        }
        files.push(rel);
      }
    }
  };
  visit(options.rootAbs, '');
  files.sort();
  return { files, truncated };
}

function computeLineStarts(content: string): number[] {
  const starts: number[] = [0];
  for (let index = 0; index < content.length; index += 1) {
    if (content.charCodeAt(index) === 10) starts.push(index + 1);
  }
  return starts;
}

function findLineIndex(starts: readonly number[], offset: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const start = starts[mid] ?? 0;
    const next = starts[mid + 1];
    if (offset < start) {
      high = mid - 1;
    } else if (next !== undefined && offset >= next) {
      low = mid + 1;
    } else {
      return mid;
    }
  }
  return Math.max(0, Math.min(starts.length - 1, low));
}

function contextLinesFor(
  lines: readonly string[],
  index: number,
  contextLines: number,
): {
  readonly before: string[];
  readonly after: string[];
} {
  if (contextLines <= 0) return { before: [], after: [] };
  const before = lines.slice(Math.max(0, index - contextLines), index);
  const after = lines.slice(index + 1, Math.min(lines.length, index + 1 + contextLines));
  return { before, after };
}

function runTypeScriptSearch(
  options: NormalizedSearchOptions,
  filters: CompiledFilters,
): SearchWorkspaceResult {
  const source = options.regexMode ? options.query : escapeRegExp(options.query);
  let lineRegex: RegExp;
  let multilineRegex: RegExp | null = null;
  try {
    const baseFlags = options.caseSensitive ? '' : 'i';
    lineRegex = new RegExp(source, baseFlags);
    if (options.multiline) {
      multilineRegex = new RegExp(source, `${baseFlags}g`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Invalid regex';
    return errorResult(message);
  }

  const walked = walkSearchFiles(options, filters);
  let truncated = walked.truncated;
  const hits: SearchHit[] = [];
  let filesSearched = 0;
  let stop = false;

  for (const rel of walked.files) {
    if (stop) break;
    const abs = join(options.rootAbs, rel);
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) continue;
    if (st.size > MAX_TS_FILE_BYTES) continue;
    let buf: Buffer;
    try {
      buf = readFileSync(abs);
    } catch {
      continue;
    }
    if (buf.includes(0)) continue;
    filesSearched += 1;
    const content = buf.toString('utf8');

    if (options.multiline && multilineRegex) {
      const rawLines = content.split(/\r?\n/);
      if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();
      const lineStarts = computeLineStarts(content);
      for (const match of content.matchAll(multilineRegex)) {
        const matchText = match[0];
        if (!matchText) continue;
        if (hits.length >= options.maxHits) {
          truncated = true;
          stop = true;
          break;
        }
        const startOffset = match.index ?? 0;
        const startLineIndex = findLineIndex(lineStarts, startOffset);
        const endOffset = Math.max(startOffset, startOffset + matchText.length - 1);
        const endLineIndex = findLineIndex(lineStarts, endOffset);
        const column = startOffset - (lineStarts[startLineIndex] ?? 0) + 1;
        const before =
          options.contextLines > 0
            ? rawLines.slice(Math.max(0, startLineIndex - options.contextLines), startLineIndex)
            : [];
        const after =
          options.contextLines > 0
            ? rawLines.slice(
                endLineIndex + 1,
                Math.min(rawLines.length, endLineIndex + 1 + options.contextLines),
              )
            : [];
        hits.push({
          path: rel,
          line: startLineIndex + 1,
          column,
          text: matchText.slice(0, 2_000),
          ...(before.length > 0 ? { context_before: before } : {}),
          ...(after.length > 0 ? { context_after: after } : {}),
        });
      }
      continue;
    }

    const lines = content.split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    for (let index = 0; index < lines.length; index += 1) {
      if (stop) break;
      const line = lines[index] ?? '';
      const match = lineRegex.exec(line);
      if (!match) continue;
      if (hits.length >= options.maxHits) {
        truncated = true;
        stop = true;
        break;
      }
      const { before, after } = contextLinesFor(lines, index, options.contextLines);
      hits.push({
        path: rel,
        line: index + 1,
        column: match.index + 1,
        text: line.slice(0, 2_000),
        ...(before.length > 0 ? { context_before: before } : {}),
        ...(after.length > 0 ? { context_after: after } : {}),
      });
    }
  }

  hits.sort((a, b) => {
    if (a.path !== b.path) return a.path.localeCompare(b.path);
    if (a.line !== b.line) return a.line - b.line;
    return (a.column ?? 0) - (b.column ?? 0);
  });

  return {
    engine: 'typescript',
    hits,
    truncated,
    files_searched: filesSearched,
  };
}

function extractLineSymbols(
  line: string,
  relPath: string,
): Array<{ name: string; column: number }> {
  const lower = relPath.toLowerCase();
  const patterns: Array<{ regex: RegExp; kind: string }> = [];
  if (/\.(?:[cm]?[jt]sx?)$/.test(lower)) {
    patterns.push(
      {
        regex:
          /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum|namespace)\s+([A-Za-z_$][\w$]*)/,
        kind: 'ts',
      },
      { regex: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::|=)/, kind: 'ts' },
      {
        regex:
          /^\s*(?:(?:public|private|protected|static|readonly|async|override)\s+)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::[^=;{]+)?\{/,
        kind: 'method',
      },
    );
  } else if (/\.py$/.test(lower)) {
    patterns.push(
      { regex: /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/, kind: 'py' },
      { regex: /^\s*class\s+([A-Za-z_]\w*)/, kind: 'py' },
    );
  } else if (/\.rs$/.test(lower)) {
    patterns.push({
      regex:
        /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:fn|struct|enum|trait|type|const|static)\s+([A-Za-z_]\w*)/,
      kind: 'rs',
    });
  } else if (/\.go$/.test(lower)) {
    patterns.push({
      regex: /^(?:func\s+(?:\([^)]*\)\s*)?|type\s+|var\s+|const\s+)([A-Za-z_]\w*)/,
      kind: 'go',
    });
  } else if (/\.(?:sh|bash|zsh)$/.test(lower)) {
    patterns.push({
      regex: /^(?:function\s+)?([A-Za-z_]\w*)\s*\(\)\s*\{?/,
      kind: 'sh',
    });
  }
  const found: Array<{ name: string; column: number }> = [];
  for (const { regex } of patterns) {
    const match = regex.exec(line);
    const name = match?.[1];
    if (!name) continue;
    if (found.some((item) => item.name === name)) continue;
    found.push({ name, column: (match.index ?? 0) + line.indexOf(name) + 1 });
  }
  return found;
}

function runTypeScriptSymbolSearch(
  options: NormalizedSearchOptions,
  filters: CompiledFilters,
): SearchWorkspaceResult {
  const source = options.regexMode ? options.query : escapeRegExp(options.query);
  let nameRegex: RegExp;
  try {
    nameRegex = new RegExp(source, options.caseSensitive ? '' : 'i');
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Invalid regex';
    return errorResult(message);
  }
  const walked = walkSearchFiles(options, filters);
  let truncated = walked.truncated;
  const hits: SearchHit[] = [];
  let filesSearched = 0;
  let stop = false;
  for (const rel of walked.files) {
    if (stop) break;
    const abs = join(options.rootAbs, rel);
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_TS_FILE_BYTES) continue;
    let buf: Buffer;
    try {
      buf = readFileSync(abs);
    } catch {
      continue;
    }
    if (buf.includes(0)) continue;
    filesSearched += 1;
    const lines = buf.toString('utf8').split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      if (stop) break;
      const line = lines[index] ?? '';
      for (const symbol of extractLineSymbols(line, rel)) {
        if (!nameRegex.test(symbol.name)) continue;
        if (hits.length >= options.maxHits) {
          truncated = true;
          stop = true;
          break;
        }
        const { before, after } = contextLinesFor(lines, index, options.contextLines);
        hits.push({
          path: rel,
          line: index + 1,
          column: symbol.column,
          text: line.slice(0, 2_000),
          ...(before.length > 0 ? { context_before: before } : {}),
          ...(after.length > 0 ? { context_after: after } : {}),
        });
      }
    }
  }
  hits.sort((a, b) => {
    if (a.path !== b.path) return a.path.localeCompare(b.path);
    if (a.line !== b.line) return a.line - b.line;
    return (a.column ?? 0) - (b.column ?? 0);
  });
  return { engine: 'typescript', hits, truncated, files_searched: filesSearched };
}

/**
 * Searches the task workspace using ripgrep when available on PATH, falling back to a
 * deterministic TypeScript walker with identical include/exclude/context/multiline/max options.
 * Symlinks are never followed outside the workspace and default skipped dirs are excluded.
 */
export async function searchWorkspace(input: SearchWorkspaceInput): Promise<SearchWorkspaceResult> {
  const normalized = normalizeInput(input);
  if (!normalized.ok) return errorResult(normalized.error);
  const options = normalized.options;
  const filters = compileFilters(options);
  if (options.symbolsOnly) return runTypeScriptSymbolSearch(options, filters);
  const rg = await runRipgrep(options.rootAbs, buildRipgrepArgs(options));
  if (rg.kind === 'ran' && (rg.status === 0 || rg.status === 1)) {
    const parsed = parseRipgrepOutput(rg.stdout, options, rg.capped, rg.timedOut);
    return {
      engine: 'ripgrep',
      hits: parsed.hits,
      truncated: parsed.truncated,
      files_searched: parsed.filesSearched,
    };
  }
  return runTypeScriptSearch(options, filters);
}

/**
 * Deterministic TypeScript search implementation, exported for environments without ripgrep
 * and for parity tests between the two engines.
 */
export async function searchWorkspaceTypeScript(
  input: SearchWorkspaceInput,
): Promise<SearchWorkspaceResult> {
  const normalized = normalizeInput(input);
  if (!normalized.ok) return errorResult(normalized.error);
  const options = normalized.options;
  const filters = compileFilters(options);
  return runTypeScriptSearch(options, filters);
}
