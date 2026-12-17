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
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import {
  wrapUntrustedExternalContent,
  wrapUntrustedWorkspaceFile,
  wrapUntrustedWorkspaceSearch,
} from '@ailora/protocol';
import { appendAuditLog, withImmediateTx } from '../db/index.js';
import { guessMimeType, isBlockedFsPath, resolveSafeDataPath } from './library-fs.js';

export interface CapabilityBridge {
  readonly fetchWebPage?:
    | ((input: {
        readonly url: string;
        readonly traceId: string;
        readonly maxChars?: number | undefined;
      }) => Promise<{
        readonly ok: boolean;
        readonly status?: number | undefined;
        readonly finalUrl?: string | undefined;
        readonly title?: string | undefined;
        readonly content?: string | undefined;
        readonly truncated?: boolean | undefined;
        readonly error?: string | undefined;
      }>)
    | undefined;
  readonly runSandboxCommand?:
    | ((input: {
        readonly command: string;
        readonly timeoutSec?: number | undefined;
        readonly traceId: string;
      }) => Promise<{
        readonly ok: boolean;
        readonly exitCode?: number | undefined;
        readonly stdout?: string | undefined;
        readonly stderr?: string | undefined;
        readonly error?: string | undefined;
      }>)
    | undefined;
}

export interface WorkspaceToolsContext {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly traceId: string;
  readonly capabilityBridge?: CapabilityBridge | undefined;
  readonly onToolExecuted?:
    | ((info: { readonly name: string; readonly summary: string; readonly ok: boolean }) => void)
    | undefined;
}

const MAX_TEXT_FILE_BYTES = 512 * 1024;
const SKIP_DIR_NAMES = new Set(['node_modules', '.git', 'dist', 'vault']);

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function isReadableTextFile(filePath: string, mimeType: string, buf?: Buffer): boolean {
  const lower = filePath.toLowerCase();
  if (
    mimeType.startsWith('text/') ||
    mimeType.includes('json') ||
    mimeType.includes('xml') ||
    mimeType.includes('javascript') ||
    mimeType.includes('typescript') ||
    mimeType.includes('svg') ||
    /\.(?:md|txt|json|ts|tsx|js|jsx|mjs|cjs|css|html|htm|sql|yml|yaml|toml|ini|log|sh|py|rs|go|csv)$/i.test(
      lower,
    )
  ) {
    if (!buf) return true;
    const probe = buf.subarray(0, 1024);
    for (let i = 0; i < probe.length; i += 1) {
      if (probe[i] === 0) return false;
    }
    return true;
  }
  return false;
}

function computeOneBasedLine(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function atomicWriteTextFile(absPath: string, content: string): void {
  mkdirSync(dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.tmp-${randomUUID().slice(0, 8)}`;
  writeFileSync(tmpPath, content, 'utf8');
  renameSync(tmpPath, absPath);
}

function walkSafeWorkspaceFiles(
  rootDir: string,
  subPath: string,
  maxDepth: number,
  maxEntries: number,
): Array<{
  readonly path: string;
  readonly kind: 'dir' | 'file';
  readonly size: number;
  readonly mime_type: string;
}> {
  mkdirSync(rootDir, { recursive: true });
  const start = resolveSafeDataPath(rootDir, subPath);
  if (!existsSync(start.absPath)) {
    return [];
  }
  const stStart = statSync(start.absPath);
  if (stStart.isFile()) {
    return [
      {
        path: start.relPosix,
        kind: 'file',
        size: stStart.size,
        mime_type: guessMimeType(start.absPath),
      },
    ];
  }

  const results: Array<{
    readonly path: string;
    readonly kind: 'dir' | 'file';
    readonly size: number;
    readonly mime_type: string;
  }> = [];

  const visit = (absDir: string, relDir: string, depth: number) => {
    if (depth > maxDepth || results.length >= maxEntries) return;
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
    } catch {
      return;
    }
    for (const ent of entries) {
      if (results.length >= maxEntries) break;
      if (ent.isDirectory() && SKIP_DIR_NAMES.has(ent.name.toLowerCase())) continue;
      if (isBlockedFsPath(ent.name)) continue;

      const childRel = relDir === '/' ? `/${ent.name}` : `${relDir}/${ent.name}`;
      if (isBlockedFsPath(childRel)) continue;

      const childAbs = join(absDir, ent.name);
      try {
        const cst = statSync(childAbs);
        if (ent.isDirectory()) {
          results.push({
            path: childRel,
            kind: 'dir',
            size: 0,
            mime_type: 'inode/directory',
          });
          visit(childAbs, childRel, depth + 1);
        } else if (ent.isFile()) {
          results.push({
            path: childRel,
            kind: 'file',
            size: cst.size,
            mime_type: guessMimeType(ent.name),
          });
        }
      } catch {
        // Ignore transient entries safely
      }
    }
  };

  visit(start.absPath, start.relPosix, 1);
  return results;
}

export function createWorkspaceTools(ctx: WorkspaceToolsContext): ToolSet {
  const readFileHashes = new Map<string, string>();

  return {
    workspace_list_files: tool({
      description:
        'List files and directories inside the safe user workspace with bounded depth (blocks protected credential and database paths).',
      inputSchema: z.object({
        path: z.string().max(400).optional().describe('Relative workspace directory, default "/".'),
        depth: z
          .number()
          .int()
          .min(1)
          .max(4)
          .optional()
          .describe('Traversal depth 1..4 (default 2).'),
        max_entries: z.number().int().min(10).max(200).optional(),
      }),
      execute: async ({ path = '/', depth = 2, max_entries = 120 }) => {
        try {
          const entries = walkSafeWorkspaceFiles(ctx.dataDir, path, depth, max_entries);
          return { ok: true, path, entries };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : 'Unable to list files' };
        }
      },
    }),

    workspace_read_file: tool({
      description:
        'Read a UTF-8 text file from the safe workspace with 1-based line numbers and content_hash (required before editing with workspace_edit_file).',
      inputSchema: z.object({
        path: z.string().min(1).max(400),
        start_line: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe('1-based starting line (default 1).'),
        end_line: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe('1-based inclusive end line (up to 300 lines per call).'),
      }),
      execute: async ({ path, start_line = 1, end_line }) => {
        try {
          const safe = resolveSafeDataPath(ctx.dataDir, path);
          if (!existsSync(safe.absPath)) {
            return { ok: false, error: `File "${safe.relPosix}" not found.` };
          }
          const st = statSync(safe.absPath);
          if (!st.isFile()) {
            return { ok: false, error: `Path "${safe.relPosix}" is not a file.` };
          }
          if (st.size > MAX_TEXT_FILE_BYTES) {
            return { ok: false, error: `File "${safe.relPosix}" exceeds 512 KB text limit.` };
          }
          const buf = readFileSync(safe.absPath);
          const mime = guessMimeType(safe.absPath);
          if (!isReadableTextFile(safe.absPath, mime, buf)) {
            return { ok: false, error: `File "${safe.relPosix}" is binary (${mime}).` };
          }

          const rawText = buf.toString('utf8');
          const contentHash = sha256Hex(rawText);
          readFileHashes.set(safe.relPosix, contentHash);

          const lines = rawText.replace(/\r\n/g, '\n').split('\n');
          const startIdx = Math.max(0, start_line - 1);
          const maxSliceEnd = startIdx + 300;
          const requestedEnd = end_line ? Math.min(lines.length, end_line) : maxSliceEnd;
          const endIdx = Math.min(lines.length, Math.max(startIdx, requestedEnd), maxSliceEnd);
          const numbered = lines
            .slice(startIdx, endIdx)
            .map((line, i) => `${startIdx + i + 1}: ${line}`)
            .join('\n')
            .slice(0, 48_000);

          return {
            ok: true,
            path: safe.relPosix,
            total_lines: lines.length,
            returned_range: `${startIdx + 1}-${endIdx}`,
            truncated: endIdx < lines.length,
            content_hash: contentHash,
            content: wrapUntrustedWorkspaceFile(safe.relPosix, numbered),
          };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : 'Unable to read file' };
        }
      },
    }),

    workspace_search_text: tool({
      description:
        'Search text or regex patterns across readable files in the safe workspace, returning matching file paths, line numbers, and snippets.',
      inputSchema: z.object({
        query: z.string().min(1).max(300),
        path: z.string().max(400).optional().describe('Subdirectory or file path, default "/".'),
        regex: z.boolean().optional().describe('Treat query as regular expression when true.'),
        case_sensitive: z.boolean().optional(),
        ext: z
          .string()
          .max(24)
          .optional()
          .describe('Optional extension filter like ".md" or ".ts".'),
        context_lines: z.number().int().min(0).max(3).optional(),
        max_results: z.number().int().min(1).max(60).optional(),
      }),
      execute: async ({
        query,
        path = '/',
        regex = false,
        case_sensitive = false,
        ext,
        context_lines = 0,
        max_results = 40,
      }) => {
        try {
          let patternRe: RegExp;
          try {
            const flags = case_sensitive ? '' : 'i';
            patternRe = regex
              ? new RegExp(query, flags)
              : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), flags);
          } catch (e) {
            return {
              ok: false,
              error: `Invalid search pattern: ${e instanceof Error ? e.message : 'regex error'}`,
            };
          }

          const entries = walkSafeWorkspaceFiles(ctx.dataDir, path, 4, 300).filter(
            (e) =>
              e.kind === 'file' &&
              e.size <= MAX_TEXT_FILE_BYTES &&
              (!ext || e.path.toLowerCase().endsWith(ext.toLowerCase())),
          );

          const matches: Array<{
            readonly path: string;
            readonly line: number;
            readonly snippet: string;
          }> = [];

          for (const entry of entries) {
            if (matches.length >= max_results) break;
            if (!isReadableTextFile(entry.path, entry.mime_type)) continue;
            const safe = resolveSafeDataPath(ctx.dataDir, entry.path);
            let buf: Buffer;
            try {
              buf = readFileSync(safe.absPath);
            } catch {
              continue;
            }
            if (!isReadableTextFile(safe.absPath, entry.mime_type, buf)) continue;
            const lines = buf.toString('utf8').replace(/\r\n/g, '\n').split('\n');
            for (let i = 0; i < lines.length && matches.length < max_results; i += 1) {
              const lineText = lines[i] ?? '';
              if (patternRe.test(lineText)) {
                const lo = Math.max(0, i - context_lines);
                const hi = Math.min(lines.length, i + context_lines + 1);
                const snippet = lines
                  .slice(lo, hi)
                  .map((l, off) => `${lo + off + 1}: ${l}`)
                  .join('\n');
                matches.push({
                  path: entry.path,
                  line: i + 1,
                  snippet: wrapUntrustedWorkspaceSearch(entry.path, snippet, {
                    maxContentChars: 600,
                  }),
                });
              }
            }
          }

          return { ok: true, count: matches.length, matches };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : 'Search failed' };
        }
      },
    }),

    workspace_edit_file: tool({
      description:
        'Surgically edit an existing text file inside the safe workspace using exact target blocks. Guards against stale overwrites via content_hash (read the file first) and rejects missing or ambiguous multi-match targets.',
      inputSchema: z.object({
        path: z.string().min(1).max(400),
        expected_hash: z
          .string()
          .optional()
          .describe(
            'Optional content_hash from workspace_read_file (auto-checked if read in this turn).',
          ),
        hunks: z
          .array(
            z.object({
              target: z.string().min(1).max(16_000),
              replacement: z.string().max(16_000),
              replace_all: z.boolean().optional(),
            }),
          )
          .min(1)
          .max(20),
      }),
      execute: async ({ path, expected_hash, hunks }) => {
        try {
          const safe = resolveSafeDataPath(ctx.dataDir, path);
          if (!existsSync(safe.absPath)) {
            return { ok: false, error: `File "${safe.relPosix}" not found.` };
          }
          const st = statSync(safe.absPath);
          if (!st.isFile() || st.size > MAX_TEXT_FILE_BYTES) {
            return { ok: false, error: `File "${safe.relPosix}" cannot be edited.` };
          }
          const buf = readFileSync(safe.absPath);
          const mime = guessMimeType(safe.absPath);
          if (!isReadableTextFile(safe.absPath, mime, buf)) {
            return {
              ok: false,
              error: `Cannot apply text edit to binary file "${safe.relPosix}".`,
            };
          }

          const rawOriginal = buf.toString('utf8');
          const currentHash = sha256Hex(rawOriginal);
          const priorReadHash = readFileHashes.get(safe.relPosix);
          if (expected_hash && expected_hash !== currentHash) {
            return {
              ok: false,
              error:
                'expected_hash does not match current file on disk. Re-read with workspace_read_file.',
              current_hash: currentHash,
            };
          }
          if (!expected_hash && priorReadHash !== currentHash) {
            return {
              ok: false,
              error:
                'Call workspace_read_file first (or supply matching expected_hash) before editing.',
              current_hash: currentHash,
            };
          }

          const usesCrlf = rawOriginal.includes('\r\n');
          let working = rawOriginal.replace(/\r\n/g, '\n');

          for (let hIdx = 0; hIdx < hunks.length; hIdx += 1) {
            const hunk = hunks[hIdx]!;
            const normTarget = hunk.target.replace(/\r\n/g, '\n');
            const normRepl = hunk.replacement.replace(/\r\n/g, '\n');

            const positions: number[] = [];
            let searchFrom = 0;
            while (searchFrom <= working.length) {
              const found = working.indexOf(normTarget, searchFrom);
              if (found === -1) break;
              positions.push(found);
              searchFrom = found + Math.max(1, normTarget.length);
            }

            if (positions.length === 0) {
              return {
                ok: false,
                error: `Hunk #${hIdx + 1} target text was not found in "${safe.relPosix}". Verify exact whitespace/indentation.`,
              };
            }
            if (positions.length > 1 && !hunk.replace_all) {
              const matchedLines = positions.map((pos) => computeOneBasedLine(working, pos));
              return {
                ok: false,
                error: `Hunk #${hIdx + 1} matched ${positions.length} locations (lines ${matchedLines.join(', ')}). Include more surrounding context or set replace_all: true.`,
              };
            }

            if (hunk.replace_all) {
              working = working.split(normTarget).join(normRepl);
            } else {
              const at = positions[0]!;
              working = working.slice(0, at) + normRepl + working.slice(at + normTarget.length);
            }
          }

          const finalDiskText = usesCrlf ? working.replace(/\n/g, '\r\n') : working;
          if (Buffer.byteLength(finalDiskText, 'utf8') > MAX_TEXT_FILE_BYTES) {
            return { ok: false, error: 'Edited file would exceed 512 KB workspace file limit.' };
          }

          atomicWriteTextFile(safe.absPath, finalDiskText);
          const newHash = sha256Hex(finalDiskText);
          readFileHashes.set(safe.relPosix, newHash);

          withImmediateTx(ctx.db, () => {
            appendAuditLog(ctx.db, {
              actor: 'ailora',
              plane: 'interaction',
              action: 'workspace.file_edited',
              targetRef: safe.relPosix,
              metadata: { old_hash: currentHash, new_hash: newHash, hunk_count: hunks.length },
            });
          });
          ctx.onToolExecuted?.({
            name: 'workspace_edit_file',
            summary: `修订文件：${safe.relPosix}`,
            ok: true,
          });

          return {
            ok: true,
            path: safe.relPosix,
            old_hash: currentHash,
            new_hash: newHash,
            hunks_applied: hunks.length,
          };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : 'Edit failed' };
        }
      },
    }),

    workspace_write_file: tool({
      description:
        'Create a new text file inside the safe workspace, or overwrite an existing text file only when overwrite: true and matching expected_hash are provided.',
      inputSchema: z.object({
        path: z.string().min(1).max(400),
        content: z.string().max(MAX_TEXT_FILE_BYTES),
        overwrite: z.boolean().optional(),
        expected_hash: z.string().optional(),
      }),
      execute: async ({ path, content, overwrite = false, expected_hash }) => {
        try {
          const safe = resolveSafeDataPath(ctx.dataDir, path);
          if (Buffer.byteLength(content, 'utf8') > MAX_TEXT_FILE_BYTES) {
            return { ok: false, error: 'Content exceeds 512 KB workspace file limit.' };
          }
          const exists = existsSync(safe.absPath);
          if (exists) {
            if (!overwrite) {
              return {
                ok: false,
                error: `File "${safe.relPosix}" already exists. Use workspace_edit_file or pass overwrite: true with expected_hash.`,
              };
            }
            const existingHash = sha256Hex(readFileSync(safe.absPath, 'utf8'));
            const priorReadHash = readFileHashes.get(safe.relPosix);
            if (
              (expected_hash && expected_hash !== existingHash) ||
              (!expected_hash && priorReadHash !== existingHash)
            ) {
              return {
                ok: false,
                error: 'Overwrite requires matching expected_hash or reading current file first.',
                current_hash: existingHash,
              };
            }
          }

          atomicWriteTextFile(safe.absPath, content);
          const newHash = sha256Hex(content);
          readFileHashes.set(safe.relPosix, newHash);

          withImmediateTx(ctx.db, () => {
            appendAuditLog(ctx.db, {
              actor: 'ailora',
              plane: 'interaction',
              action: exists ? 'workspace.file_overwritten' : 'workspace.file_created',
              targetRef: safe.relPosix,
              metadata: { new_hash: newHash, bytes: Buffer.byteLength(content, 'utf8') },
            });
          });
          ctx.onToolExecuted?.({
            name: 'workspace_write_file',
            summary: `${exists ? '更新' : '新建'}文件：${safe.relPosix}`,
            ok: true,
          });

          return {
            ok: true,
            action: exists ? 'overwritten' : 'created',
            path: safe.relPosix,
            new_hash: newHash,
          };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : 'Write failed' };
        }
      },
    }),

    fetch_web_page: tool({
      description:
        'Fetch a public HTTP/HTTPS web page or JSON endpoint through the SSRF-guarded host egress bridge and return sanitized readable text wrapped in untrusted data delimiters.',
      inputSchema: z.object({
        url: z.string().url().max(2048),
        max_chars: z.number().int().min(500).max(24_000).optional(),
      }),
      execute: async ({ url, max_chars = 12_000 }) => {
        if (!ctx.capabilityBridge?.fetchWebPage) {
          return { ok: false, error: 'Host web fetch bridge is not active.' };
        }
        const fetched = await ctx.capabilityBridge.fetchWebPage({
          url,
          traceId: ctx.traceId,
          maxChars: max_chars,
        });
        if (!fetched.ok) return fetched;
        const finalUrl = fetched.finalUrl ?? url;
        return {
          ...fetched,
          ...(fetched.title
            ? {
                title: wrapUntrustedExternalContent(`${finalUrl}#title`, fetched.title, {
                  maxContentChars: 300,
                }),
              }
            : {}),
          content: wrapUntrustedExternalContent(finalUrl, fetched.content ?? '', {
            maxContentChars: max_chars,
          }),
        };
      },
    }),

    run_workspace_command: tool({
      description:
        'Execute a command inside the isolated sandbox broker container when configured (never runs directly on the host OS).',
      inputSchema: z.object({
        command: z.string().min(1).max(2000),
        timeout_sec: z.number().int().min(1).max(60).optional(),
      }),
      execute: async ({ command, timeout_sec = 20 }) => {
        if (!ctx.capabilityBridge?.runSandboxCommand) {
          return {
            ok: false,
            error:
              'Sandbox command broker is not configured (set AILORA_SANDBOX_BROKER_URL to enable isolated execution). Workspace file tools remain available.',
          };
        }
        const res = await ctx.capabilityBridge.runSandboxCommand({
          command,
          timeoutSec: timeout_sec,
          traceId: ctx.traceId,
        });
        ctx.onToolExecuted?.({
          name: 'run_workspace_command',
          summary: `沙箱执行：${command.slice(0, 32)}`,
          ok: res.ok,
        });
        return res;
      },
    }),
  };
}
