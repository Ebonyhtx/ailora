import { homedir } from 'node:os';
import type { DatabaseSync } from 'node:sqlite';
import {
  RECALL_RUN_LOGS_DEFAULT_LIMIT,
  RECALL_RUN_LOGS_MAX_LIMIT,
  RECALL_RUN_LOGS_MAX_OUTPUT_BYTES,
  clipUntrustedText,
  safeJsonParse,
  wrapUntrustedExternalContent,
  type RecallRunLogsStatus,
} from '@ailora/protocol';

/**
 * ADR-0078 — bounded read-only run log recall for the `main` dialogue profile.
 *
 * Reads only whitelisted `run_steps` fields (joined to `runs` for thread scoping),
 * redacts credentials and user home paths, truncates per-field with explicit metadata,
 * wraps every free-text body in the shared untrusted delimiter, and keeps the whole
 * serialized result within `RECALL_RUN_LOGS_MAX_OUTPUT_BYTES`.
 */

export const MAX_RECALL_RUN_LOG_DETAIL_CHARS = 1_600;
export const MAX_RECALL_RUN_LOG_META_CHARS = 1_000;
export const MAX_RECALL_RUN_LOG_NAME_CHARS = 240;
export const MAX_RECALL_RUN_LOG_ERROR_CHARS = 160;
export const MAX_RECALL_RUN_LOG_OUTPUT_BYTES = RECALL_RUN_LOGS_MAX_OUTPUT_BYTES;

const REDACTED = '[REDACTED]';
const MAX_META_JSON_PARSE_CHARS = 64_000;

export interface RecallRunLogsOptions {
  readonly db: DatabaseSync;
  readonly threadId: string;
  readonly runId?: string | undefined;
  readonly query?: string | undefined;
  readonly status?: RecallRunLogsStatus | undefined;
  readonly after?: string | undefined;
  readonly before?: string | undefined;
  readonly limit?: number | undefined;
  readonly scope?: 'thread' | 'all' | undefined;
}

export interface RecalledRunLogField {
  readonly text: string;
  readonly truncated: boolean;
  readonly original_chars: number;
}

export interface RecalledRunLog {
  readonly run_id: string;
  readonly step_index: number;
  readonly source_uri: string;
  readonly name: string;
  readonly capability: string;
  readonly status: RecallRunLogsStatus;
  readonly error_code: string | null;
  readonly started_at: string;
  readonly finished_at: string | null;
  readonly detail: RecalledRunLogField;
  readonly meta: RecalledRunLogField | null;
  readonly truncated: boolean;
}

export interface RecallRunLogsResult {
  readonly ok: true;
  readonly count: number;
  readonly has_more: boolean;
  readonly output_truncated: boolean;
  readonly logs: readonly RecalledRunLog[];
}

const PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z ]*-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY[A-Z ]*-----|$)/gi;

const TOKEN_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{8,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/g,
  /\bAIza[0-9A-Za-z_-]{16,}/g,
  /\bya29\.[0-9A-Za-z._-]{12,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[0-9A-Za-z-]{12,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
];

const AUTH_HEADER_RE = /\b(authorization|proxy-authorization)\s*:\s*[^\r\n]+/gi;
// Match keyword suffixes inside env-style or camelCase identifiers (DB_PASSWORD,
// OPENAI_API_KEY, accessToken, export NPM_TOKEN) while preserving the full key name.
const KEY_VALUE_RE =
  /(?<![A-Za-z0-9])([A-Za-z0-9_-]*(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|token))(["']?\s*[:=]\s*["']?)([^\s"',;}{]{4,})/gi;
const CRED_HANDLE_RE = /cred:\/\/[A-Za-z0-9._-]+/g;
const CRED_PLACEHOLDER_RE = /^\uE000CRED\d+\uE001/;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const HOME_PATTERNS: readonly RegExp[] = (() => {
  const patterns: RegExp[] = [];
  try {
    const home = homedir();
    const parts = home.split(/[\\/]+/).filter(Boolean);
    if (parts.length > 0) {
      const drive = /^[A-Za-z]:$/.test(parts[0]!);
      const segments = (drive ? parts.slice(1) : parts).map(escapeRegExp);
      const prefix = drive ? `${escapeRegExp(parts[0]!)}[\\\\/]+` : '[\\\\/]+';
      patterns.push(new RegExp(`${prefix}${segments.join('[\\\\/]+')}`, 'gi'));
    }
  } catch {
    // os.homedir() is unavailable in exotic runtimes; fall back to generic patterns.
  }
  return patterns;
})();

// Unicode/CJK boundaries are allowed before the path; URL-style preceding `/` or word
// characters are rejected so `https://host/home/...` is not mistaken for a local home path.
const GENERIC_HOME_RE =
  /(?<![A-Za-z0-9._/-])(?:(?:[A-Za-z]:)?[\\/]+(?:Users|home)[\\/]+[^\\/\s"'`<>]+|[\\/]+root(?=[\\/\s"'`<>]|$))/gi;

/** Redacts common credential shapes and normalizes absolute user-home paths to `~`. */
export function redactRunLogText(input: string): string {
  let output = String(input);
  const credHandles: string[] = [];
  output = output.replace(CRED_HANDLE_RE, (match) => {
    const placeholder = `\uE000CRED${credHandles.length}\uE001`;
    credHandles.push(match);
    return placeholder;
  });
  output = output.replace(PRIVATE_KEY_RE, REDACTED);
  for (const pattern of TOKEN_PATTERNS) {
    output = output.replace(pattern, REDACTED);
  }
  output = output.replace(AUTH_HEADER_RE, (_match, key: string) => `${key}: ${REDACTED}`);
  output = output.replace(KEY_VALUE_RE, (match, key: string, separator: string, value: string) => {
    if (value.startsWith('cred://') || CRED_PLACEHOLDER_RE.test(value)) return match;
    return `${key}${separator}${REDACTED}`;
  });
  for (const pattern of HOME_PATTERNS) {
    output = output.replace(pattern, '~');
  }
  output = output.replace(GENERIC_HOME_RE, '~');
  for (let index = 0; index < credHandles.length; index += 1) {
    output = output.replace(`\uE000CRED${index}\uE001`, credHandles[index]!);
  }
  return output;
}

const SAFE_STEP_META_KEYS = new Set([
  'command',
  'exitCode',
  'exit_code',
  'timedOut',
  'timed_out',
  'oomKilled',
  'oom_killed',
  'approval_state',
  'output_ref',
  'path',
  'paths',
  'output_bytes',
  'output_truncated',
  'stdout',
  'stderr',
  'stdout_excerpt',
  'stderr_excerpt',
  'output_excerpt',
  'output_summary',
  'summary',
  'tool_name',
  'toolName',
  'bytes',
  'duration_ms',
  'error',
]);

function summarizeSafeMeta(rawMetaJson: string | null): string | null {
  if (!rawMetaJson || rawMetaJson.length > MAX_META_JSON_PARSE_CHARS) return null;
  const parsed = safeJsonParse<unknown>(rawMetaJson);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const picked: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (!SAFE_STEP_META_KEYS.has(key)) continue;
    if (typeof value === 'string') {
      picked[key] = value;
    } else if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
      picked[key] = value;
    } else if (Array.isArray(value)) {
      const items = value
        .filter(
          (item) =>
            typeof item === 'string' ||
            typeof item === 'number' ||
            typeof item === 'boolean' ||
            item === null,
        )
        .slice(0, 20);
      if (items.length > 0) picked[key] = items;
    }
  }
  if (Object.keys(picked).length === 0) return null;
  try {
    return JSON.stringify(picked);
  } catch {
    return null;
  }
}

interface RunStepLogRow {
  readonly run_id: string;
  readonly step_index: number;
  readonly name: string;
  readonly capability: string;
  readonly status: string;
  readonly error_code: string | null;
  readonly started_at: string;
  readonly finished_at: string | null;
  readonly detail_md: string | null;
  readonly meta_json: string | null;
}

const RUN_LOG_STATUSES = new Set<RecallRunLogsStatus>([
  'pending',
  'running',
  'succeeded',
  'failed',
  'interrupted',
]);

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function normalizeIso(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function buildRunLogEntry(row: RunStepLogRow): RecalledRunLog {
  const sourceUri = `ailora://runs/${encodeURIComponent(row.run_id)}/steps/${row.step_index}`;

  const nameRedacted = redactRunLogText(row.name ?? '');
  const nameClipped = clipUntrustedText(nameRedacted, MAX_RECALL_RUN_LOG_NAME_CHARS);
  const nameTruncated = nameRedacted.length > nameClipped.length;

  const capabilityRedacted = redactRunLogText(row.capability ?? '');
  const capabilityClipped = clipUntrustedText(capabilityRedacted, 80);
  const capability = wrapUntrustedExternalContent(`${sourceUri}#capability`, capabilityClipped);

  const status: RecallRunLogsStatus = RUN_LOG_STATUSES.has(row.status as RecallRunLogsStatus)
    ? (row.status as RecallRunLogsStatus)
    : 'failed';

  const errorRedacted = row.error_code ? redactRunLogText(row.error_code) : null;
  const errorClipped = errorRedacted
    ? clipUntrustedText(errorRedacted, MAX_RECALL_RUN_LOG_ERROR_CHARS)
    : null;
  const errorTruncated = Boolean(
    errorRedacted && errorClipped && errorRedacted.length > errorClipped.length,
  );

  const detailRedacted = redactRunLogText(row.detail_md ?? '');
  const detailClipped = clipUntrustedText(detailRedacted, MAX_RECALL_RUN_LOG_DETAIL_CHARS);
  const detailTruncated = detailRedacted.length > detailClipped.length;

  const metaRaw = summarizeSafeMeta(row.meta_json);
  const metaRedacted = metaRaw !== null ? redactRunLogText(metaRaw) : null;
  const metaClipped =
    metaRedacted !== null ? clipUntrustedText(metaRedacted, MAX_RECALL_RUN_LOG_META_CHARS) : null;
  const metaTruncated = Boolean(
    metaRedacted !== null && metaClipped !== null && metaRedacted.length > metaClipped.length,
  );

  const entry: RecalledRunLog = {
    run_id: row.run_id,
    step_index: row.step_index,
    source_uri: sourceUri,
    name: wrapUntrustedExternalContent(sourceUri, nameClipped),
    capability,
    status,
    error_code:
      errorClipped !== null
        ? wrapUntrustedExternalContent(`${sourceUri}#error`, errorClipped)
        : null,
    started_at: row.started_at,
    finished_at: row.finished_at,
    detail: {
      text: wrapUntrustedExternalContent(sourceUri, detailClipped),
      truncated: detailTruncated,
      original_chars: detailRedacted.length,
    },
    meta:
      metaClipped !== null
        ? {
            text: wrapUntrustedExternalContent(`${sourceUri}#meta`, metaClipped),
            truncated: metaTruncated,
            original_chars: metaRedacted?.length ?? 0,
          }
        : null,
    truncated: nameTruncated || errorTruncated || detailTruncated || metaTruncated,
  };
  return entry;
}

/**
 * Reads bounded historical step logs, scoped to the current thread by default.
 * Returns an empty list for unknown `run_id`, filters, or thread mismatches.
 */
export function recallRunLogs(input: RecallRunLogsOptions): RecallRunLogsResult {
  const scopeAll = input.scope === 'all';
  const limit = Math.max(
    1,
    Math.min(RECALL_RUN_LOGS_MAX_LIMIT, Math.floor(input.limit ?? RECALL_RUN_LOGS_DEFAULT_LIMIT)),
  );
  const afterIso = normalizeIso(input.after);
  const beforeIso = normalizeIso(input.before);
  if (
    (input.after !== undefined && afterIso === undefined) ||
    (input.before !== undefined && beforeIso === undefined)
  ) {
    return { ok: true, count: 0, has_more: false, output_truncated: false, logs: [] };
  }

  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (!scopeAll) {
    clauses.push('r.thread_id = ?');
    params.push(input.threadId);
  } else {
    clauses.push(
      "NOT EXISTS (SELECT 1 FROM threads t WHERE t.id = r.thread_id AND t.kind = 'workspace')",
    );
  }
  if (input.runId) {
    clauses.push('rs.run_id = ?');
    params.push(input.runId);
  }
  if (input.status) {
    clauses.push('rs.status = ?');
    params.push(input.status);
  }
  if (afterIso) {
    clauses.push('rs.started_at >= ?');
    params.push(afterIso);
  }
  if (beforeIso) {
    clauses.push('rs.started_at <= ?');
    params.push(beforeIso);
  }
  const query = input.query?.trim();
  if (query) {
    const like = `%${escapeLike(query)}%`;
    clauses.push(
      `(rs.name LIKE ? ESCAPE '\\' OR rs.capability LIKE ? ESCAPE '\\' OR COALESCE(rs.error_code, '') LIKE ? ESCAPE '\\' OR COALESCE(rs.detail_md, '') LIKE ? ESCAPE '\\' OR COALESCE(rs.meta_json, '') LIKE ? ESCAPE '\\')`,
    );
    params.push(like, like, like, like, like);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = input.db
    .prepare(
      `SELECT rs.run_id, rs.step_index, rs.name, rs.capability, rs.status,
              rs.error_code, rs.started_at, rs.finished_at, rs.detail_md, rs.meta_json
       FROM run_steps rs
       JOIN runs r ON r.id = rs.run_id
       ${where}
       ORDER BY rs.started_at DESC, rs.run_id ASC, rs.step_index DESC, rs.id ASC
       LIMIT ?`,
    )
    .all(...params, limit + 1) as unknown as RunStepLogRow[];

  let hasMore = rows.length > limit;
  const logs: RecalledRunLog[] = [];
  let outputTruncated = false;
  const makeResult = (): RecallRunLogsResult => ({
    ok: true,
    count: logs.length,
    has_more: hasMore,
    output_truncated: outputTruncated,
    logs: [...logs],
  });

  for (const row of rows.slice(0, limit)) {
    const entry = buildRunLogEntry(row);
    const previousCount = logs.length;
    logs.push(entry);
    while (
      logs.length > 0 &&
      Buffer.byteLength(JSON.stringify(makeResult()), 'utf8') > MAX_RECALL_RUN_LOG_OUTPUT_BYTES
    ) {
      logs.pop();
      hasMore = true;
      outputTruncated = true;
    }
    if (logs.length === previousCount) break;
  }

  return makeResult();
}
