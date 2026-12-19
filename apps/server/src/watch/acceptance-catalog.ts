import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import {
  APP_BUNDLE_MAX_BYTES,
  MAX_BOARD_HTML_BYTES,
  WARN_BROWSER_SMOKE_UNAVAILABLE,
  allowedCheckIdsForArtifactKind,
  containsCspBlockedEval,
  isKnownCheckId,
  sanitizeBoardHtml,
  validateCheckCriterionParams,
  type AcceptanceEvidence,
  type BrowserSessionPort,
  type CheckStatus,
} from '@ailora/protocol';
import { validateExternalHtmlResources } from '../config/board-static.js';
import { isModuleScriptOpenTag, parseScriptSyntax } from '../config/script-syntax.js';
import { resolveSafeDataPath } from '../config/workspace-fs.js';
import { verifyStoredBundle, type VerifiedBundle } from '../config/bundle-static.js';
import {
  runImageBinaryCheck,
  runMediaBinaryCheck,
  runPdfBinaryCheck,
  type BinaryCheckContext,
} from './acceptance-binary.js';

/**
 * ADR-0042 deterministic acceptance check catalog. Fact-only, read-only, no LLM calls, no
 * artifact mutation. Every check is keyed by a closed check_id from the ADR catalog.
 */

export interface AcceptanceCheckTarget {
  readonly artifactId?: string | undefined;
  readonly title: string;
  /** Canonical artifact kind (`static_html`, `markdown_document`, ...) or an undeclared kind. */
  readonly kind: string;
  /** Path relative to the Ailora data dir (library/... or tasks/<run>/...). */
  readonly storagePath?: string | undefined;
  /** Inline text content for unit tests/check harnesses. */
  readonly content?: string | undefined;
  /** Inline raw bytes (base64) for binary unit tests/check harnesses. */
  readonly contentBase64?: string | undefined;
  readonly mimeType?: string | undefined;
  /** Optional explicit structured predicates for this target. */
  readonly checks?: readonly unknown[] | undefined;
  /** ADR-0069 presentation surface; app_bundle routes to bundle manifest/blob checks. */
  readonly presentationSurface?: 'micro_card' | 'app_bundle' | undefined;
  readonly bundleManifestJson?: string | undefined;
}

export interface LinkCheckResult {
  readonly ok: boolean;
  readonly status?: number | undefined;
  readonly error?: string | undefined;
  readonly unavailable?: boolean | undefined;
}

export type LinkChecker = (url: string) => Promise<LinkCheckResult>;

export interface CheckExecutionResult {
  readonly check_id: string;
  readonly kind: 'deterministic' | 'sandbox' | 'browser' | 'static';
  readonly status: CheckStatus;
  readonly summary_ref: string;
  readonly evidence_ref?: string | undefined;
  readonly warning_code?: string | undefined;
  readonly failure_class?: 'missing_artifact' | 'deliverable_defect' | undefined;
  readonly smoke_tested_in_browser?: boolean | undefined;
}

export interface DeterministicAcceptanceResult {
  readonly passed: boolean;
  readonly status: 'passed' | 'failed' | 'unavailable' | 'not_applicable';
  readonly note: string;
  readonly acceptance_evidence: readonly AcceptanceEvidence[];
  readonly checks: readonly CheckExecutionResult[];
  readonly failure_class?:
    'missing_artifact' | 'deliverable_defect' | 'verifier_unavailable' | undefined;
  readonly static_floor_used: boolean;
  readonly smoke_tested_in_browser: boolean;
}

export interface DeterministicCheckOptions {
  readonly runId: string;
  readonly dataDir?: string | undefined;
  readonly targets: readonly AcceptanceCheckTarget[];
  readonly expectedArtifactKind?: string | undefined;
  readonly checkCriteria?: readonly unknown[] | undefined;
  readonly browserPort?: Pick<BrowserSessionPort, 'verifyHtml' | 'verifyBundle'> | undefined;
  readonly linkChecker?: LinkChecker | undefined;
}

function result(
  check_id: string,
  kind: CheckExecutionResult['kind'],
  status: CheckStatus,
  summary_ref: string,
  extra: Partial<CheckExecutionResult> = {},
): CheckExecutionResult {
  return {
    check_id,
    kind,
    status,
    summary_ref,
    ...extra,
  };
}

interface LoadedTarget {
  readonly target: AcceptanceCheckTarget;
  readonly exists: boolean;
  readonly rawBuffer: Buffer;
  readonly rawText: string;
  readonly tailBuffer: Buffer;
  readonly rawBytes: number;
  readonly truncated: boolean;
  readonly absolutePath?: string | undefined;
  readonly bundleVerification?: VerifiedBundle | undefined;
}

const BINARY_SCAN_LIMIT_BYTES = 16 * 1024 * 1024;
const BINARY_TAIL_BYTES = 64 * 1024;

function isBinaryArtifactKind(kind: string): boolean {
  return (
    kind.startsWith('image_') ||
    kind === 'pdf_document' ||
    kind === 'audio_file' ||
    kind === 'video_file'
  );
}

function loadTarget(target: AcceptanceCheckTarget, dataDir: string | undefined): LoadedTarget {
  const binaryKind = isBinaryArtifactKind(target.kind);
  if (target.contentBase64 !== undefined) {
    const rawBuffer = Buffer.from(target.contentBase64, 'base64');
    return {
      target,
      exists: true,
      rawBuffer,
      rawText: binaryKind ? '' : rawBuffer.toString('utf8'),
      tailBuffer:
        rawBuffer.length > BINARY_TAIL_BYTES
          ? rawBuffer.subarray(rawBuffer.length - BINARY_TAIL_BYTES)
          : rawBuffer,
      rawBytes: rawBuffer.byteLength,
      truncated: false,
    };
  }
  if (target.content !== undefined) {
    const rawBuffer = Buffer.from(target.content, 'utf8');
    return {
      target,
      exists: true,
      rawBuffer,
      rawText: binaryKind ? '' : target.content,
      tailBuffer:
        rawBuffer.length > BINARY_TAIL_BYTES
          ? rawBuffer.subarray(rawBuffer.length - BINARY_TAIL_BYTES)
          : rawBuffer,
      rawBytes: rawBuffer.byteLength,
      truncated: false,
    };
  }
  if (!target.storagePath || !dataDir) {
    return {
      target,
      exists: false,
      rawBuffer: Buffer.alloc(0),
      rawText: '',
      tailBuffer: Buffer.alloc(0),
      rawBytes: 0,
      truncated: false,
    };
  }
  if (target.presentationSurface === 'app_bundle') {
    try {
      const resolved = resolveSafeDataPath(dataDir, target.storagePath);
      if (!existsSync(resolved.absPath) || !statSync(resolved.absPath).isDirectory()) {
        return {
          target,
          exists: false,
          rawBuffer: Buffer.alloc(0),
          rawText: '',
          tailBuffer: Buffer.alloc(0),
          rawBytes: 0,
          truncated: false,
          absolutePath: resolved.absPath,
        };
      }
      const verification = verifyStoredBundle(
        dataDir,
        target.storagePath,
        target.bundleManifestJson ?? '{}',
        { checkSyntax: true },
      );
      const entry = verification.files.find((file) => file.path === verification.manifest.entry);
      const entryBytes = entry?.bytes ?? Buffer.alloc(0);
      return {
        target,
        exists: true,
        rawBuffer: entryBytes,
        rawText: entryBytes.toString('utf8'),
        tailBuffer:
          entryBytes.length > BINARY_TAIL_BYTES
            ? entryBytes.subarray(entryBytes.length - BINARY_TAIL_BYTES)
            : entryBytes,
        rawBytes: verification.manifest.total_bytes,
        truncated: false,
        absolutePath: resolved.absPath,
        bundleVerification: verification,
      };
    } catch {
      return {
        target,
        exists: false,
        rawBuffer: Buffer.alloc(0),
        rawText: '',
        tailBuffer: Buffer.alloc(0),
        rawBytes: 0,
        truncated: false,
      };
    }
  }
  try {
    const resolved = resolveSafeDataPath(dataDir, target.storagePath);
    if (!existsSync(resolved.absPath) || !statSync(resolved.absPath).isFile()) {
      return {
        target,
        exists: false,
        rawBuffer: Buffer.alloc(0),
        rawText: '',
        tailBuffer: Buffer.alloc(0),
        rawBytes: 0,
        truncated: false,
        absolutePath: resolved.absPath,
      };
    }
    if (binaryKind) {
      const stat = statSync(resolved.absPath);
      const rawBytes = stat.size;
      const headLength = Math.min(rawBytes, BINARY_SCAN_LIMIT_BYTES);
      const fd = openSync(resolved.absPath, 'r');
      try {
        const rawBuffer = Buffer.alloc(headLength);
        if (headLength > 0) readSync(fd, rawBuffer, 0, headLength, 0);
        let tailBuffer = rawBuffer;
        if (headLength < rawBytes) {
          const tailLength = Math.min(rawBytes - headLength, BINARY_TAIL_BYTES);
          tailBuffer = Buffer.alloc(tailLength);
          if (tailLength > 0) readSync(fd, tailBuffer, 0, tailLength, rawBytes - tailLength);
        } else if (rawBuffer.length > BINARY_TAIL_BYTES) {
          tailBuffer = rawBuffer.subarray(rawBuffer.length - BINARY_TAIL_BYTES);
        }
        return {
          target,
          exists: true,
          rawBuffer,
          rawText: '',
          tailBuffer,
          rawBytes,
          truncated: rawBytes > headLength,
          absolutePath: resolved.absPath,
        };
      } finally {
        closeSync(fd);
      }
    }
    const bytes = readFileSync(resolved.absPath);
    return {
      target,
      exists: true,
      rawBuffer: bytes,
      rawText: bytes.toString('utf8'),
      tailBuffer:
        bytes.length > BINARY_TAIL_BYTES ? bytes.subarray(bytes.length - BINARY_TAIL_BYTES) : bytes,
      rawBytes: bytes.byteLength,
      truncated: false,
      absolutePath: resolved.absPath,
    };
  } catch {
    return {
      target,
      exists: false,
      rawBuffer: Buffer.alloc(0),
      rawText: '',
      tailBuffer: Buffer.alloc(0),
      rawBytes: 0,
      truncated: false,
    };
  }
}

function parseCriteriaForTarget(
  target: AcceptanceCheckTarget,
  fallbackCriteria: readonly unknown[] | undefined,
  singleTarget: boolean,
): {
  readonly criteria: Array<{ check_id: string; params?: Record<string, unknown> }>;
  readonly invalid: boolean;
} {
  const allowed = new Set<string>(allowedCheckIdsForArtifactKind(target.kind));
  const raw: readonly unknown[] =
    target.checks ??
    (singleTarget && fallbackCriteria && fallbackCriteria.length > 0 ? fallbackCriteria : []);
  if (raw.length === 0) {
    // Data schema/field/range predicates are undecidable without explicit brief params; when
    // no criteria were supplied only the parse check is auto-derived (never a silent pass of a
    // parameter-dependent predicate).
    const defaults =
      target.kind === 'json_data' || target.kind === 'csv_data'
        ? (['data.parse_ok'] as const)
        : allowedCheckIdsForArtifactKind(target.kind);
    return {
      criteria: defaults.map((check_id) => ({ check_id })),
      invalid: false,
    };
  }
  const out: Array<{ check_id: string; params?: Record<string, unknown> }> = [];
  let invalid = false;
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      invalid = true;
      continue;
    }
    const obj = item as Record<string, unknown>;
    const checkId = typeof obj['check_id'] === 'string' ? obj['check_id'].trim() : '';
    const params = obj['params'];
    if (
      !checkId ||
      !isKnownCheckId(checkId) ||
      !allowed.has(checkId) ||
      (params !== undefined &&
        (params === null || typeof params !== 'object' || Array.isArray(params))) ||
      validateCheckCriterionParams(checkId, params) !== null
    ) {
      invalid = true;
      continue;
    }
    out.push({
      check_id: checkId,
      ...(params !== undefined ? { params: params as Record<string, unknown> } : {}),
    });
  }
  return { criteria: out, invalid };
}

function validateWebSyntax(content: string): string[] {
  const errors: string[] = [];
  if (!content.trim()) {
    errors.push('HTML content is empty');
    return errors;
  }
  const sanitized = sanitizeBoardHtml(content);
  if (sanitized.length < 24) errors.push('HTML content is unexpectedly short');
  const scriptOpens = (content.match(/<script\b[^>]*>/gi) ?? []).length;
  const scriptCloses = (content.match(/<\/script\s*>/gi) ?? []).length;
  if (scriptOpens !== scriptCloses) errors.push('Unbalanced <script> tags');
  const styleOpens = (content.match(/<style\b[^>]*>/gi) ?? []).length;
  const styleCloses = (content.match(/<\/style\s*>/gi) ?? []).length;
  if (styleOpens !== styleCloses) errors.push('Unbalanced <style> tags');
  if (/^(?:<!doctype|<html\b)/i.test(content.trim()) && !/<\/html\s*>/i.test(content)) {
    errors.push('Missing </html> closing tag');
  }
  const scripts = [...sanitized.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  scripts.forEach((match, index) => {
    const code = match[2]?.trim() ?? '';
    if (!code) return;
    const module = isModuleScriptOpenTag(`<script${match[1] ?? ''}>`);
    const diagnostics = parseScriptSyntax(code, { module });
    if (diagnostics.length > 0) {
      errors.push(
        `Script block #${index + 1} syntax error: ${
          diagnostics[0]?.message ?? 'invalid JavaScript'
        }`,
      );
    }
  });
  return errors;
}

function validateStaticSelfContainedCsp(content: string): string[] {
  const errors: string[] = [];
  const sanitized = sanitizeBoardHtml(content);
  if (containsCspBlockedEval(sanitized)) {
    errors.push('CSP violation: eval(), Function(), or string timers are forbidden');
  }
  errors.push(...validateExternalHtmlResources(content));
  return errors;
}

function extractDocumentLinks(content: string): string[] {
  const links = new Set<string>();
  const markdownPattern = /\[[^\]]*\]\(\s*(https?:\/\/[^)\s]+)(?:\s+["'][^"']*["'])?\s*\)/gi;
  for (const match of content.matchAll(markdownPattern)) {
    if (match[1]) links.add(match[1]);
  }
  for (const match of content.matchAll(/<(https?:\/\/[^>\s]+)>/gi)) {
    if (match[1]) links.add(match[1]);
  }
  for (const match of content.matchAll(/\bhttps?:\/\/[^\s)<>"']+/gi)) {
    if (match[0]) links.add(match[0].replace(/[.,;:!?。，；：！？]+$/g, ''));
  }
  return [...links];
}

async function defaultLinkChecker(): Promise<LinkCheckResult> {
  // ADR-0042 checks are read-only and must not open ungated host-network egress (SSRF/approval
  // bypass). Without an injected, SSRF-guarded link checker the check reports unavailable and
  // never silently passes.
  return { ok: false, unavailable: true, error: 'link_checker_unavailable' };
}
function parseCsvRows(content: string): Array<Record<string, string>> {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < content.length; i += 1) {
    const char = content[i]!;
    if (inQuotes) {
      if (char === '"') {
        if (content[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
    } else if (char === '"') {
      inQuotes = true;
    } else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && content[i + 1] === '\n') i += 1;
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
    } else {
      field += char;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  const nonEmpty = rows.filter((r) => !(r.length === 1 && r[0]!.trim() === ''));
  if (inQuotes) throw new Error('Unterminated quoted CSV field');
  if (nonEmpty.length === 0) return [];
  const header = nonEmpty[0]!.map((h) => h.trim());
  if (header.some((h) => !h) || new Set(header).size !== header.length) {
    throw new Error('CSV header is empty or contains duplicate columns');
  }
  return nonEmpty.slice(1).map((cells) => {
    if (cells.length !== header.length) {
      throw new Error(`CSV row has ${cells.length} columns; expected ${header.length}`);
    }
    const obj: Record<string, string> = {};
    header.forEach((key, index) => {
      obj[key] = cells[index] ?? '';
    });
    return obj;
  });
}

function typeMatches(value: unknown, expected: string): boolean {
  switch (expected) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    case 'null':
      return value === null;
    default:
      return false;
  }
}

function validateJsonSchema(
  value: unknown,
  schema: unknown,
  path = '$',
  errors: string[] = [],
): string[] {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    errors.push(`${path}: schema must be a non-empty JSON object`);
    return errors;
  }
  const s = schema as Record<string, unknown>;
  if (Object.keys(s).length === 0) {
    errors.push(`${path}: schema must be a non-empty JSON object`);
    return errors;
  }
  const type = typeof s['type'] === 'string' ? s['type'] : undefined;
  if (type && !typeMatches(value, type)) {
    errors.push(`${path}: expected ${type}`);
    return errors;
  }
  if (Array.isArray(s['enum']) && !s['enum'].some((candidate) => candidate === value)) {
    errors.push(`${path}: value not in enum`);
  }
  if (typeof s['minimum'] === 'number' && typeof value === 'number' && value < s['minimum']) {
    errors.push(`${path}: below minimum`);
  }
  if (typeof s['maximum'] === 'number' && typeof value === 'number' && value > s['maximum']) {
    errors.push(`${path}: above maximum`);
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const required = Array.isArray(s['required']) ? s['required'].map(String) : [];
    for (const key of required) {
      if (!(key in obj)) errors.push(`${path}.${key}: required field missing`);
    }
    const properties =
      s['properties'] && typeof s['properties'] === 'object' && !Array.isArray(s['properties'])
        ? (s['properties'] as Record<string, unknown>)
        : {};
    for (const [key, propSchema] of Object.entries(properties)) {
      if (key in obj) validateJsonSchema(obj[key], propSchema, `${path}.${key}`, errors);
    }
    if (s['additionalProperties'] === false) {
      for (const key of Object.keys(obj)) {
        if (!(key in properties)) errors.push(`${path}.${key}: unexpected field`);
      }
    }
  }
  if (Array.isArray(value) && s['items'] && typeof s['items'] === 'object') {
    value.forEach((item, index) =>
      validateJsonSchema(item, s['items'], `${path}[${index}]`, errors),
    );
  }
  return errors;
}

function valueAtPath(value: unknown, path: string): unknown {
  let cursor: unknown = value;
  for (const part of path.split('.').filter(Boolean)) {
    if (cursor === null || cursor === undefined || typeof cursor !== 'object') return undefined;
    if (Array.isArray(cursor)) {
      const index = Number(part);
      cursor = Number.isInteger(index) ? cursor[index] : undefined;
    } else {
      cursor = (cursor as Record<string, unknown>)[part];
    }
  }
  return cursor;
}

function checkRequiredFieldsAndTypes(
  parsed: unknown,
  csvRows: Array<Record<string, string>> | null,
  params: Record<string, unknown> | undefined,
): string[] {
  const errors: string[] = [];
  const rows = csvRows ?? (Array.isArray(parsed) ? parsed : [parsed]);
  const required = Array.isArray(params?.['required_fields'])
    ? (params!['required_fields'] as unknown[]).map(String)
    : Array.isArray(params?.['required'])
      ? (params!['required'] as unknown[]).map(String)
      : [];
  const rawFields = params?.['fields'];
  const rawRequiredFields = params?.['required_fields'];
  const fieldsObj =
    rawFields && typeof rawFields === 'object' && !Array.isArray(rawFields)
      ? (rawFields as Record<string, unknown>)
      : rawRequiredFields &&
          typeof rawRequiredFields === 'object' &&
          !Array.isArray(rawRequiredFields)
        ? (rawRequiredFields as Record<string, unknown>)
        : {};
  if (required.length === 0 && Object.keys(fieldsObj).length === 0) {
    return ['required_fields_constraint_missing'];
  }
  const fieldTypes: Array<[string, string]> = [];
  for (const [field, spec] of Object.entries(fieldsObj)) {
    if (typeof spec === 'string') {
      if (!['string', 'number', 'integer', 'boolean', 'array', 'object', 'null'].includes(spec)) {
        return [`invalid_field_type:${field}`];
      }
      fieldTypes.push([field, spec]);
    } else if (
      spec &&
      typeof spec === 'object' &&
      !Array.isArray(spec) &&
      typeof (spec as Record<string, unknown>)['type'] === 'string'
    ) {
      const type = String((spec as Record<string, unknown>)['type']);
      if (!['string', 'number', 'integer', 'boolean', 'array', 'object', 'null'].includes(type)) {
        return [`invalid_field_type:${field}`];
      }
      fieldTypes.push([field, type]);
    } else {
      return [`invalid_fields_constraint:${field}`];
    }
  }
  for (const field of required) fieldTypes.push([field, '']);
  const seen = new Set<string>();
  for (const [field, type] of fieldTypes) {
    const marker = `${field}:${type}`;
    if (seen.has(marker)) continue;
    seen.add(marker);
    for (const [index, row] of rows.entries()) {
      if (row === null || typeof row !== 'object' || Array.isArray(row)) {
        errors.push(`row ${index + 1}: expected object`);
        continue;
      }
      const obj = row as Record<string, unknown>;
      const value = field.includes('.') ? valueAtPath(obj, field) : obj[field];
      if (value === undefined || value === null || value === '') {
        if (required.includes(field) || type || fieldsObj[field]) {
          errors.push(`row ${index + 1}.${field}: required field missing`);
        }
        continue;
      }
      if (type) {
        const candidate =
          csvRows && (type === 'number' || type === 'integer') && typeof value === 'string'
            ? Number(value)
            : value;
        if (!typeMatches(candidate, type)) {
          errors.push(`row ${index + 1}.${field}: expected ${type}`);
        }
      }
    }
  }
  if (rows.length === 0) errors.push('no data rows/entries');
  return errors;
}

function checkValueRanges(
  parsed: unknown,
  csvRows: Array<Record<string, string>> | null,
  params: Record<string, unknown> | undefined,
): string[] {
  const errors: string[] = [];
  const constraints: Array<Record<string, unknown>> = [];
  const rawRanges = params?.['value_ranges'] ?? params?.['ranges'];
  if (rawRanges !== undefined) {
    if (!rawRanges || typeof rawRanges !== 'object' || Array.isArray(rawRanges)) {
      return ['invalid_value_range_constraint'];
    }
    for (const [field, spec] of Object.entries(rawRanges as Record<string, unknown>)) {
      if (!field.trim()) return ['invalid_value_range_constraint'];
      if (typeof spec === 'number' && Number.isFinite(spec)) {
        constraints.push({ field, min: spec, max: spec });
      } else if (
        Array.isArray(spec) &&
        spec.length === 2 &&
        spec.every((bound) => typeof bound === 'number' && Number.isFinite(bound))
      ) {
        constraints.push({ field, min: spec[0], max: spec[1] });
      } else if (
        spec &&
        typeof spec === 'object' &&
        !Array.isArray(spec) &&
        ['min', 'max', 'gt', 'lt', 'gte', 'lte'].some(
          (key) =>
            typeof (spec as Record<string, unknown>)[key] === 'number' &&
            Number.isFinite((spec as Record<string, unknown>)[key]),
        )
      ) {
        constraints.push({ field, ...(spec as Record<string, unknown>) });
      } else {
        return [`invalid_value_range_constraint:${field}`];
      }
    }
  }
  if (params?.['constraints'] !== undefined) {
    if (!Array.isArray(params['constraints']) || params['constraints'].length === 0) {
      return ['invalid_value_range_constraint'];
    }
    for (const item of params['constraints']) {
      if (
        !item ||
        typeof item !== 'object' ||
        Array.isArray(item) ||
        typeof (item as Record<string, unknown>)['field'] !== 'string' ||
        !(item as Record<string, unknown>)['field'] ||
        !['min', 'max', 'gt', 'lt', 'gte', 'lte'].some(
          (key) => typeof (item as Record<string, unknown>)[key] === 'number',
        )
      ) {
        return ['invalid_value_range_constraint'];
      }
      constraints.push({ ...(item as Record<string, unknown>) });
    }
  }
  if (constraints.length === 0) return ['value_range_constraint_missing'];
  const rows = csvRows ?? (Array.isArray(parsed) ? parsed : [parsed]);
  for (const constraint of constraints) {
    const field = typeof constraint['field'] === 'string' ? constraint['field'] : '';
    if (!field) continue;
    for (const [index, row] of rows.entries()) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      const raw = valueAtPath(row, field);
      const numeric =
        typeof raw === 'number'
          ? raw
          : csvRows && typeof raw === 'string' && raw.trim() !== ''
            ? Number(raw)
            : NaN;
      if (!Number.isFinite(numeric)) {
        errors.push(`row ${index + 1}.${field}: expected numeric value`);
        continue;
      }
      const min = typeof constraint['min'] === 'number' ? constraint['min'] : constraint['gte'];
      const max = typeof constraint['max'] === 'number' ? constraint['max'] : constraint['lte'];
      if (typeof min === 'number' && numeric < min) {
        errors.push(`row ${index + 1}.${field}: below minimum ${min}`);
      }
      if (typeof max === 'number' && numeric > max) {
        errors.push(`row ${index + 1}.${field}: above maximum ${max}`);
      }
      if (typeof constraint['gt'] === 'number' && numeric <= constraint['gt']) {
        errors.push(`row ${index + 1}.${field}: must be > ${constraint['gt']}`);
      }
      if (typeof constraint['lt'] === 'number' && numeric >= constraint['lt']) {
        errors.push(`row ${index + 1}.${field}: must be < ${constraint['lt']}`);
      }
    }
  }
  return errors;
}

interface ParsedData {
  readonly parsed: unknown;
  readonly csvRows: Array<Record<string, string>> | null;
  readonly parseError?: string | undefined;
}

function parseDataTarget(target: AcceptanceCheckTarget, content: string): ParsedData {
  try {
    if (target.kind === 'csv_data') {
      const csvRows = parseCsvRows(content);
      return { parsed: csvRows, csvRows };
    }
    if (target.kind === 'json_data') {
      return { parsed: JSON.parse(content), csvRows: null };
    }
    return { parsed: JSON.parse(content), csvRows: null };
  } catch (err) {
    return {
      parsed: undefined,
      csvRows: null,
      parseError: err instanceof Error ? err.message : 'parse failed',
    };
  }
}

export async function runDeterministicAcceptance(
  options: DeterministicCheckOptions,
): Promise<DeterministicAcceptanceResult> {
  const targets: AcceptanceCheckTarget[] = [...options.targets];
  if (targets.length === 0 && options.expectedArtifactKind && options.expectedArtifactKind.trim()) {
    targets.push({
      title: `expected:${options.expectedArtifactKind}`,
      kind: options.expectedArtifactKind,
    });
  }
  const checks: CheckExecutionResult[] = [];
  const singleTarget = targets.length === 1;
  let browserSmokeTested = false;
  let staticFloorUsed = false;
  let invalidCriteriaSeen = false;
  let invalidCriteriaTarget: AcceptanceCheckTarget | undefined;

  for (const target of targets) {
    const kind = target.kind;
    if (
      !allowedCheckIdsForArtifactKind(kind).length &&
      !(target.checks && target.checks.length > 0) &&
      !(singleTarget && options.checkCriteria && options.checkCriteria.length > 0)
    ) {
      // Unknown or non-whitelisted artifact kinds have no deterministic family checks; semantic
      // verification handles them (route R-COMPLEX-02 / R-COMPLEX-FC-01).
      continue;
    }
    const loaded = loadTarget(target, options.dataDir);
    const parsedCriteria = parseCriteriaForTarget(target, options.checkCriteria, singleTarget);
    if (parsedCriteria.invalid) {
      // Invalid/unknown declared check ids are brief defects (route R-COMPLEX-FC-01), not
      // worker-repairable artifact defects. Never synthesize an id outside the ADR-0042 catalog;
      // fail closed below instead of turning an invalid criterion into not_applicable/passed.
      invalidCriteriaSeen = true;
      invalidCriteriaTarget ??= target;
      continue;
    }
    const criteria: Array<{ check_id: string; params?: Record<string, unknown> }> =
      parsedCriteria.criteria.length > 0 ? parsedCriteria.criteria : [];
    if (criteria.length === 0) continue;

    if (!loaded.exists) {
      for (const criterion of criteria) {
        checks.push(
          result(
            criterion.check_id,
            'deterministic',
            'failed',
            `artifact_missing:${target.title}`,
            {
              evidence_ref: target.artifactId ?? target.storagePath ?? target.title,
              failure_class: 'missing_artifact',
            },
          ),
        );
      }
      continue;
    }

    const content = loaded.rawText;
    let webSyntaxErrors: string[] = [];
    let webStaticErrors: string[] = [];
    let parsedData: ParsedData | null = null;

    for (const criterion of criteria) {
      const checkId = criterion.check_id;
      const params = criterion.params;
      const evidenceRef = target.artifactId ?? target.storagePath ?? target.title;
      try {
        if (checkId.startsWith('web.')) {
          const isBundleTarget = target.presentationSurface === 'app_bundle';
          const bundleVerification = loaded.bundleVerification;
          const bundleErrors =
            isBundleTarget && bundleVerification && !bundleVerification.ok
              ? [...bundleVerification.errors]
              : isBundleTarget && !bundleVerification
                ? ['Bundle manifest verification unavailable']
                : [];
          if (checkId === 'web.file_exists_readable') {
            if (isBundleTarget) {
              const ok = bundleErrors.length === 0;
              checks.push(
                result(
                  checkId,
                  'deterministic',
                  ok ? 'passed' : 'failed',
                  ok
                    ? `bundle_readable:${loaded.rawBytes}bytes`
                    : `bundle_invalid:${bundleErrors.join('; ').slice(0, 300)}`,
                  {
                    evidence_ref: evidenceRef,
                    ...(ok ? {} : { failure_class: 'deliverable_defect' as const }),
                  },
                ),
              );
            } else {
              checks.push(
                result(checkId, 'deterministic', 'passed', `readable:${loaded.rawBytes}bytes`, {
                  evidence_ref: evidenceRef,
                }),
              );
            }
          } else if (checkId === 'web.size_within_limit') {
            if (isBundleTarget) {
              const manifest = bundleVerification?.manifest;
              const ok =
                bundleErrors.length === 0 &&
                manifest !== undefined &&
                manifest.total_bytes <= APP_BUNDLE_MAX_BYTES &&
                manifest.files.length > 0;
              checks.push(
                result(
                  checkId,
                  'deterministic',
                  ok ? 'passed' : 'failed',
                  ok && manifest
                    ? `bundle_size_ok:${manifest.total_bytes}/${manifest.files.length}files`
                    : `bundle_invalid:${bundleErrors.join('; ').slice(0, 300) || 'bundle_limit_exceeded'}`,
                  {
                    evidence_ref: evidenceRef,
                    ...(ok ? {} : { failure_class: 'deliverable_defect' as const }),
                  },
                ),
              );
            } else {
              const sanitizedBytes = Buffer.byteLength(sanitizeBoardHtml(content), 'utf8');
              const ok =
                loaded.rawBytes <= MAX_BOARD_HTML_BYTES && sanitizedBytes <= MAX_BOARD_HTML_BYTES;
              checks.push(
                result(
                  checkId,
                  'deterministic',
                  ok ? 'passed' : 'failed',
                  ok
                    ? `size_ok:${loaded.rawBytes}/${sanitizedBytes}`
                    : `size_exceeded:${loaded.rawBytes}/${sanitizedBytes}`,
                  {
                    evidence_ref: evidenceRef,
                    ...(ok ? {} : { failure_class: 'deliverable_defect' as const }),
                  },
                ),
              );
            }
          } else if (checkId === 'web.syntax_parse') {
            webSyntaxErrors = isBundleTarget ? [...bundleErrors] : validateWebSyntax(content);
            checks.push(
              result(
                checkId,
                'deterministic',
                webSyntaxErrors.length === 0 ? 'passed' : 'failed',
                webSyntaxErrors.length === 0
                  ? isBundleTarget
                    ? 'bundle_static_syntax_ok'
                    : 'html_js_syntax_ok'
                  : `${isBundleTarget ? 'bundle_invalid' : 'html_js_syntax_failed'}:${webSyntaxErrors.join('; ').slice(0, 300)}`,
                {
                  evidence_ref: evidenceRef,
                  ...(webSyntaxErrors.length === 0
                    ? {}
                    : { failure_class: 'deliverable_defect' as const }),
                },
              ),
            );
          } else if (checkId === 'web.static_self_contained_csp') {
            webStaticErrors = isBundleTarget
              ? [...bundleErrors]
              : validateStaticSelfContainedCsp(content);
            checks.push(
              result(
                checkId,
                'deterministic',
                webStaticErrors.length === 0 ? 'passed' : 'failed',
                webStaticErrors.length === 0
                  ? isBundleTarget
                    ? 'bundle_surface_compatible'
                    : 'static_self_contained_csp_ok'
                  : `${isBundleTarget ? 'bundle_invalid' : 'static_csp_failed'}:${webStaticErrors.join('; ').slice(0, 300)}`,
                {
                  evidence_ref: evidenceRef,
                  ...(webStaticErrors.length === 0
                    ? {}
                    : { failure_class: 'deliverable_defect' as const }),
                },
              ),
            );
          } else if (checkId === 'web.browser_render_smoke') {
            if (isBundleTarget) {
              if (
                !bundleVerification ||
                !bundleVerification.ok ||
                bundleErrors.length > 0 ||
                webSyntaxErrors.length > 0 ||
                webStaticErrors.length > 0
              ) {
                checks.push(
                  result(
                    checkId,
                    'deterministic',
                    'failed',
                    'browser_smoke_not_run_static_checks_failed',
                    {
                      evidence_ref: evidenceRef,
                      failure_class: 'deliverable_defect',
                      smoke_tested_in_browser: false,
                    },
                  ),
                );
                continue;
              }
              if (typeof options.browserPort?.verifyBundle === 'function') {
                let browserResult;
                try {
                  browserResult = await options.browserPort.verifyBundle({
                    runId: options.runId,
                    bundleId: bundleVerification.bundleId,
                    entry: bundleVerification.manifest.entry,
                    files: bundleVerification.files.map((file) => ({
                      path: file.path,
                      mime_type: file.mime_type,
                      bytes: file.bytes,
                      sha256: file.sha256,
                    })),
                  });
                } catch (err) {
                  checks.push(
                    result(
                      checkId,
                      'browser',
                      'failed',
                      `browser_verification_threw:${
                        err instanceof Error ? err.message.slice(0, 240) : 'error'
                      }`,
                      {
                        evidence_ref: evidenceRef,
                        failure_class: 'deliverable_defect',
                        smoke_tested_in_browser: true,
                      },
                    ),
                  );
                  continue;
                }
                if (!browserResult.verifiable) {
                  staticFloorUsed = true;
                  checks.push(
                    result(checkId, 'static', 'unavailable', 'browser_smoke_unavailable', {
                      evidence_ref: evidenceRef,
                      warning_code: WARN_BROWSER_SMOKE_UNAVAILABLE,
                      smoke_tested_in_browser: false,
                    }),
                  );
                } else {
                  browserSmokeTested = browserResult.smoke_tested_in_browser;
                  const ok = browserResult.ok && browserResult.errors.length === 0;
                  checks.push(
                    result(
                      checkId,
                      'browser',
                      ok ? 'passed' : 'failed',
                      ok
                        ? 'browser_smoke_passed'
                        : `browser_smoke_failed:${browserResult.errors.join('; ').slice(0, 300)}`,
                      {
                        evidence_ref: evidenceRef,
                        smoke_tested_in_browser: browserResult.smoke_tested_in_browser,
                        ...(ok ? {} : { failure_class: 'deliverable_defect' as const }),
                      },
                    ),
                  );
                }
              } else {
                staticFloorUsed = true;
                checks.push(
                  result(checkId, 'static', 'unavailable', 'browser_smoke_unavailable', {
                    evidence_ref: evidenceRef,
                    warning_code: WARN_BROWSER_SMOKE_UNAVAILABLE,
                    smoke_tested_in_browser: false,
                  }),
                );
              }
              continue;
            }
            if (webSyntaxErrors.length > 0 || webStaticErrors.length > 0) {
              checks.push(
                result(
                  checkId,
                  'deterministic',
                  'failed',
                  'browser_smoke_not_run_static_checks_failed',
                  {
                    evidence_ref: evidenceRef,
                    failure_class: 'deliverable_defect',
                    smoke_tested_in_browser: false,
                  },
                ),
              );
            } else if (typeof options.browserPort?.verifyHtml === 'function') {
              let browserResult;
              try {
                browserResult = await options.browserPort.verifyHtml({
                  runId: options.runId,
                  html: sanitizeBoardHtml(content),
                });
              } catch (err) {
                checks.push(
                  result(
                    checkId,
                    'browser',
                    'failed',
                    `browser_verification_threw:${
                      err instanceof Error ? err.message.slice(0, 240) : 'error'
                    }`,
                    {
                      evidence_ref: evidenceRef,
                      failure_class: 'deliverable_defect',
                      smoke_tested_in_browser: true,
                    },
                  ),
                );
                continue;
              }
              if (!browserResult.verifiable) {
                staticFloorUsed = true;
                checks.push(
                  result(checkId, 'static', 'unavailable', 'browser_smoke_unavailable', {
                    evidence_ref: evidenceRef,
                    warning_code: WARN_BROWSER_SMOKE_UNAVAILABLE,
                    smoke_tested_in_browser: false,
                  }),
                );
              } else {
                browserSmokeTested = browserResult.smoke_tested_in_browser;
                const ok = browserResult.ok && browserResult.errors.length === 0;
                checks.push(
                  result(
                    checkId,
                    'browser',
                    ok ? 'passed' : 'failed',
                    ok
                      ? 'browser_smoke_passed'
                      : `browser_smoke_failed:${browserResult.errors.join('; ').slice(0, 300)}`,
                    {
                      evidence_ref: evidenceRef,
                      smoke_tested_in_browser: browserResult.smoke_tested_in_browser,
                      ...(ok ? {} : { failure_class: 'deliverable_defect' as const }),
                    },
                  ),
                );
              }
            } else {
              staticFloorUsed = true;
              checks.push(
                result(checkId, 'static', 'unavailable', 'browser_smoke_unavailable', {
                  evidence_ref: evidenceRef,
                  warning_code: WARN_BROWSER_SMOKE_UNAVAILABLE,
                  smoke_tested_in_browser: false,
                }),
              );
            }
          } else {
            checks.push(
              result(checkId, 'deterministic', 'failed', 'check_id_kind_mismatch', {
                evidence_ref: evidenceRef,
                failure_class: 'deliverable_defect',
              }),
            );
          }
        } else if (checkId.startsWith('doc.')) {
          if (checkId === 'doc.file_exists') {
            checks.push(
              result(checkId, 'deterministic', 'passed', `exists:${target.title}`, {
                evidence_ref: evidenceRef,
              }),
            );
          } else if (checkId === 'doc.non_empty') {
            const ok = content.trim().length > 0;
            checks.push(
              result(
                checkId,
                'deterministic',
                ok ? 'passed' : 'failed',
                ok ? 'non_empty' : 'empty_document',
                {
                  evidence_ref: evidenceRef,
                  ...(ok ? {} : { failure_class: 'deliverable_defect' as const }),
                },
              ),
            );
          } else if (checkId === 'doc.encoding_format_parseable') {
            let errors: string[] = [];
            try {
              new TextDecoder('utf-8', { fatal: true }).decode(loaded.rawBuffer);
            } catch {
              errors = ['invalid UTF-8 encoding'];
            }
            if (content.includes('\u0000')) errors.push('binary NUL byte in document');
            checks.push(
              result(
                checkId,
                'deterministic',
                errors.length === 0 ? 'passed' : 'failed',
                errors.length === 0
                  ? 'utf8_format_parseable'
                  : `format_parse_failed:${errors.join('; ')}`,
                {
                  evidence_ref: evidenceRef,
                  ...(errors.length === 0 ? {} : { failure_class: 'deliverable_defect' as const }),
                },
              ),
            );
          } else if (checkId === 'doc.links_reachable') {
            const links = extractDocumentLinks(content);
            if (links.length === 0) {
              checks.push(
                result(checkId, 'deterministic', 'passed', 'no_links_to_check', {
                  evidence_ref: evidenceRef,
                }),
              );
            } else {
              const checker = options.linkChecker ?? defaultLinkChecker;
              let failedCount = 0;
              let unavailableCount = 0;
              const reasons: string[] = [];
              const MAX_LINKS_TO_CHECK = 100;
              const linksToCheck = links.slice(0, MAX_LINKS_TO_CHECK);
              for (const url of linksToCheck) {
                const linkRes = await checker(url);
                if (!linkRes.ok) {
                  if (linkRes.unavailable) unavailableCount += 1;
                  else failedCount += 1;
                  reasons.push(`${url}:${linkRes.status ?? linkRes.error ?? 'unreachable'}`);
                }
              }
              if (failedCount > 0) {
                checks.push(
                  result(
                    checkId,
                    'deterministic',
                    'failed',
                    `links_failed:${reasons.join('; ').slice(0, 300)}`,
                    {
                      evidence_ref: evidenceRef,
                      failure_class: 'deliverable_defect',
                    },
                  ),
                );
              } else if (unavailableCount > 0) {
                checks.push(
                  result(
                    checkId,
                    'deterministic',
                    'unavailable',
                    `links_unavailable:${reasons.join('; ').slice(0, 300)}`,
                    {
                      evidence_ref: evidenceRef,
                    },
                  ),
                );
              } else if (links.length > MAX_LINKS_TO_CHECK) {
                // Never report passed when links beyond the check cap were not inspected.
                checks.push(
                  result(
                    checkId,
                    'deterministic',
                    'unavailable',
                    `links_check_limit_exceeded:${linksToCheck.length}/${links.length}`,
                    { evidence_ref: evidenceRef },
                  ),
                );
              } else {
                checks.push(
                  result(
                    checkId,
                    'deterministic',
                    'passed',
                    `links_reachable:${linksToCheck.length}`,
                    {
                      evidence_ref: evidenceRef,
                    },
                  ),
                );
              }
            }
          } else {
            checks.push(
              result(checkId, 'deterministic', 'failed', 'check_id_kind_mismatch', {
                evidence_ref: evidenceRef,
                failure_class: 'deliverable_defect',
              }),
            );
          }
        } else if (checkId.startsWith('data.')) {
          parsedData ??= parseDataTarget(target, content);
          const parseFailed = parsedData.parseError !== undefined;
          const parseSummary = parseFailed
            ? `data_parse_failed:${parsedData.parseError!.slice(0, 240)}`
            : 'data_parse_ok';
          if (checkId === 'data.parse_ok') {
            checks.push(
              result(checkId, 'deterministic', parseFailed ? 'failed' : 'passed', parseSummary, {
                evidence_ref: evidenceRef,
                ...(parseFailed ? { failure_class: 'deliverable_defect' as const } : {}),
              }),
            );
          } else if (parseFailed) {
            checks.push(
              result(checkId, 'deterministic', 'failed', 'data_parse_failed_dependency', {
                evidence_ref: evidenceRef,
                failure_class: 'deliverable_defect',
              }),
            );
          } else if (checkId === 'data.schema_valid') {
            const schema = params?.['schema'];
            if (
              schema === undefined ||
              schema === null ||
              typeof schema !== 'object' ||
              Array.isArray(schema) ||
              Object.keys(schema as Record<string, unknown>).length === 0
            ) {
              checks.push(
                result(checkId, 'deterministic', 'failed', 'schema_constraint_missing', {
                  evidence_ref: evidenceRef,
                  failure_class: 'deliverable_defect',
                }),
              );
            } else {
              const rows =
                parsedData.csvRows ??
                (Array.isArray(parsedData.parsed) ? parsedData.parsed : [parsedData.parsed]);
              const allErrors: string[] = [];
              for (const [index, row] of rows.entries()) {
                validateJsonSchema(row, schema, `$[${index}]`, allErrors);
              }
              checks.push(
                result(
                  checkId,
                  'deterministic',
                  allErrors.length === 0 ? 'passed' : 'failed',
                  allErrors.length === 0
                    ? 'schema_valid'
                    : `schema_invalid:${allErrors.join('; ').slice(0, 300)}`,
                  {
                    evidence_ref: evidenceRef,
                    ...(allErrors.length === 0
                      ? {}
                      : { failure_class: 'deliverable_defect' as const }),
                  },
                ),
              );
            }
          } else if (checkId === 'data.required_fields_types') {
            const errors = checkRequiredFieldsAndTypes(
              parsedData.parsed,
              parsedData.csvRows,
              params,
            );
            checks.push(
              result(
                checkId,
                'deterministic',
                errors.length === 0 ? 'passed' : 'failed',
                errors.length === 0
                  ? 'required_fields_types_ok'
                  : `required_fields_types_failed:${errors.join('; ').slice(0, 300)}`,
                {
                  evidence_ref: evidenceRef,
                  ...(errors.length === 0 ? {} : { failure_class: 'deliverable_defect' as const }),
                },
              ),
            );
          } else if (checkId === 'data.value_ranges_constraints') {
            const errors = checkValueRanges(parsedData.parsed, parsedData.csvRows, params);
            checks.push(
              result(
                checkId,
                'deterministic',
                errors.length === 0 ? 'passed' : 'failed',
                errors.length === 0
                  ? 'value_ranges_ok'
                  : `value_ranges_failed:${errors.join('; ').slice(0, 300)}`,
                {
                  evidence_ref: evidenceRef,
                  ...(errors.length === 0 ? {} : { failure_class: 'deliverable_defect' as const }),
                },
              ),
            );
          } else {
            checks.push(
              result(checkId, 'deterministic', 'failed', 'check_id_kind_mismatch', {
                evidence_ref: evidenceRef,
                failure_class: 'deliverable_defect',
              }),
            );
          }
        } else if (
          checkId.startsWith('image.') ||
          checkId.startsWith('pdf.') ||
          checkId.startsWith('media.')
        ) {
          const binaryContext: BinaryCheckContext = {
            buffer: loaded.rawBuffer,
            rawBytes: loaded.rawBytes,
            truncated: loaded.truncated,
            kind: target.kind,
            mimeType: target.mimeType,
            title: target.title,
            path: target.storagePath,
            params,
          };
          const outcome = checkId.startsWith('image.')
            ? runImageBinaryCheck(checkId, binaryContext)
            : checkId.startsWith('pdf.')
              ? runPdfBinaryCheck(checkId, binaryContext)
              : runMediaBinaryCheck(checkId, binaryContext);
          checks.push(
            result(checkId, 'deterministic', outcome.status, outcome.summary_ref, {
              evidence_ref: evidenceRef,
              ...(outcome.failure_class ? { failure_class: outcome.failure_class } : {}),
            }),
          );
        } else {
          checks.push(
            result(checkId, 'deterministic', 'failed', 'unknown_check_id', {
              evidence_ref: evidenceRef,
              failure_class: 'deliverable_defect',
            }),
          );
        }
      } catch (err) {
        checks.push(
          result(
            checkId,
            'deterministic',
            'failed',
            `check_threw:${err instanceof Error ? err.message.slice(0, 200) : 'error'}`,
            {
              evidence_ref: evidenceRef,
              failure_class: 'deliverable_defect',
            },
          ),
        );
      }
    }
  }

  const failed = checks.filter((c) => c.status === 'failed');
  const requiredWebStaticFloor = [
    'web.file_exists_readable',
    'web.size_within_limit',
    'web.syntax_parse',
    'web.static_self_contained_csp',
  ] as const;
  const staticFloorPassedFor = (c: CheckExecutionResult): boolean => {
    if (!c.evidence_ref) return false;
    return requiredWebStaticFloor.every((checkId) =>
      checks.some(
        (other) =>
          other.evidence_ref === c.evidence_ref &&
          other.check_id === checkId &&
          other.status === 'passed',
      ),
    );
  };
  // The offline browser-smoke warning only permits passing when the full web static floor was
  // actually evaluated and passed for that artifact. A brief that only declares
  // web.browser_render_smoke (without the floor checks) fails closed as unavailable.
  const permittedUnavailable = (c: CheckExecutionResult): boolean =>
    c.status === 'unavailable' &&
    c.warning_code === WARN_BROWSER_SMOKE_UNAVAILABLE &&
    staticFloorPassedFor(c);
  const blockingUnavailable = checks.filter(
    (c) => c.status === 'unavailable' && !permittedUnavailable(c),
  );
  if (invalidCriteriaSeen && failed.length === 0) {
    const fallbackTarget = invalidCriteriaTarget ?? targets[0];
    const fallbackId =
      (fallbackTarget ? allowedCheckIdsForArtifactKind(fallbackTarget.kind)[0] : undefined) ??
      'web.file_exists_readable';
    checks.push(
      result(fallbackId, 'deterministic', 'failed', 'invalid_check_criteria', {
        ...(fallbackTarget
          ? {
              evidence_ref:
                fallbackTarget.artifactId ?? fallbackTarget.storagePath ?? fallbackTarget.title,
            }
          : {}),
        failure_class: 'deliverable_defect',
      }),
    );
  }
  const failedAfterCriteria = checks.filter((c) => c.status === 'failed');
  const missing = failedAfterCriteria.some((c) => c.failure_class === 'missing_artifact');
  let overallStatus: DeterministicAcceptanceResult['status'];
  let passed = false;
  let failureClass: DeterministicAcceptanceResult['failure_class'];
  let note: string;
  if (failedAfterCriteria.length > 0) {
    overallStatus = 'failed';
    failureClass = missing ? 'missing_artifact' : 'deliverable_defect';
    note = `deterministic_checks_failed:${failedAfterCriteria
      .map((c) => c.check_id)
      .join(',')
      .slice(0, 240)}`;
  } else if (blockingUnavailable.length > 0) {
    overallStatus = 'unavailable';
    failureClass = 'verifier_unavailable';
    note = `deterministic_checks_unavailable:${blockingUnavailable
      .map((c) => c.check_id)
      .join(',')
      .slice(0, 240)}`;
  } else if (checks.length === 0) {
    overallStatus = 'not_applicable';
    passed = true;
    note = 'no_applicable_deterministic_checks';
  } else {
    overallStatus = 'passed';
    passed = true;
    note = 'OK';
  }
  const evidence: AcceptanceEvidence[] = checks.map((c) => ({
    check_id: c.check_id,
    kind: c.kind,
    status: c.status,
    summary_ref: c.summary_ref,
    ...(c.evidence_ref ? { evidence_ref: c.evidence_ref } : {}),
    ...(c.warning_code ? { warning_code: c.warning_code } : {}),
  }));
  return {
    passed,
    status: overallStatus,
    note,
    acceptance_evidence: evidence,
    checks,
    ...(failureClass ? { failure_class: failureClass } : {}),
    static_floor_used:
      staticFloorUsed &&
      checks
        .filter(
          (c) => c.status === 'unavailable' && c.warning_code === WARN_BROWSER_SMOKE_UNAVAILABLE,
        )
        .every(staticFloorPassedFor) &&
      !failed.some((c) => c.check_id.startsWith('web.')),
    smoke_tested_in_browser: browserSmokeTested,
  };
}
