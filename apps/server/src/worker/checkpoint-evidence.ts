import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, relative } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  CheckpointEvidenceRefSchema,
  CheckpointSpendSchema,
  HumanCheckpointRequestSchema,
  MAX_CHECKPOINT_EVIDENCE_ITEMS,
  MAX_CHECKPOINT_TEXT_EVIDENCE_CHARS,
  type CheckpointEvidenceKind,
  type CheckpointEvidenceRef,
  type CheckpointSpend,
  type HumanCheckpointRequest,
} from '@ailora/protocol';
import { guessMimeType, resolveSafeDataPath } from '../config/workspace-fs.js';
import type { WorkerDeskBridge } from './adapter.js';

const MAX_EVIDENCE_FILE_BYTES = 50 * 1024 * 1024;

/**
 * Scrubs obvious secrets/card numbers from free-text checkpoint evidence before it is stored
 * or shown on a card (ADR-0050 §4.3). Never intended as a general DLP scanner; fail-closed
 * metadata validation and run-scoped paths remain the primary boundary.
 */
export function scrubCheckpointSensitiveText(raw: string): string {
  return raw
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
      '[已隐去]',
    )
    .replace(
      /\b(?:sk|pk|rk|ghp|gho|ghs|ghu|glpat|xox[baprs])[-_][A-Za-z0-9_-]{10,}\b/gi,
      '[已隐去]',
    )
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[已隐去]')
    .replace(
      /((?:bearer\s+|password\s*[:=]\s*|passwd\s*[:=]\s*|token\s*[:=]\s*|secret\s*[:=]\s*|api[_-]?key\s*[:=]\s*))([^\s,;]+)/gi,
      '$1[已隐去]',
    )
    .replace(/\b(?:\d[ -]*?){13,19}\b/g, (match) => {
      const digits = match.replace(/\D/g, '');
      return digits.length >= 13 && digits.length <= 19 ? '[已隐去]' : match;
    })
    .replace(/\b(?:cred|vault):\/\/[^\s]+/gi, '[已隐去]');
}

function inferEvidenceKindFromMime(mime: string): CheckpointEvidenceKind {
  const clean = mime.split(';')[0]?.trim().toLowerCase() ?? '';
  if (clean.startsWith('image/')) return 'image';
  if (clean.startsWith('video/')) return 'video';
  if (clean.startsWith('audio/')) return 'audio';
  if (clean === 'application/pdf') return 'pdf';
  if (
    clean.startsWith('text/') ||
    clean.includes('json') ||
    clean.includes('xml') ||
    clean.includes('javascript') ||
    clean.includes('wordprocessingml') ||
    clean.includes('presentationml') ||
    clean.includes('spreadsheetml')
  ) {
    return 'document';
  }
  return 'file';
}

function artifactKindForEvidence(
  kind: CheckpointEvidenceKind,
  mime: string,
): 'markdown' | 'media' | 'file' {
  if (kind === 'image' || kind === 'video' || kind === 'audio') return 'media';
  if (mime.toLowerCase().startsWith('text/markdown')) return 'markdown';
  return 'file';
}

type EvidenceMediaMetadata = {
  readonly width?: number;
  readonly height?: number;
  readonly duration_ms?: number;
};

function asciiAt(buffer: Buffer, offset: number, length: number): string | null {
  if (offset < 0 || length <= 0 || offset + length > buffer.length) return null;
  return buffer.toString('latin1', offset, offset + length);
}

function parseProbeImageDimensions(buffer: Buffer): { width: number; height: number } | null {
  try {
    if (
      buffer.length >= 24 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      asciiAt(buffer, 12, 4) === 'IHDR'
    ) {
      const width = buffer.readUInt32BE(16);
      const height = buffer.readUInt32BE(20);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (buffer.length >= 10) {
      const header = asciiAt(buffer, 0, 6);
      if (header === 'GIF87a' || header === 'GIF89a') {
        const width = buffer.readUInt16LE(6);
        const height = buffer.readUInt16LE(8);
        return width > 0 && height > 0 ? { width, height } : null;
      }
    }
    if (
      buffer.length >= 30 &&
      asciiAt(buffer, 0, 4) === 'RIFF' &&
      asciiAt(buffer, 8, 4) === 'WEBP'
    ) {
      const chunkType = asciiAt(buffer, 12, 4);
      if (
        chunkType === 'VP8 ' &&
        buffer[23] === 0x9d &&
        buffer[24] === 0x01 &&
        buffer[25] === 0x2a
      ) {
        const width = buffer.readUInt16LE(26) & 0x3fff;
        const height = buffer.readUInt16LE(28) & 0x3fff;
        return width > 0 && height > 0 ? { width, height } : null;
      }
      if (chunkType === 'VP8L' && buffer[20] === 0x2f) {
        const bits = buffer.readUInt32LE(21);
        return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
      }
      if (chunkType === 'VP8X') {
        return { width: buffer.readUIntLE(24, 3) + 1, height: buffer.readUIntLE(27, 3) + 1 };
      }
    }
    if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
      const sof = new Set([
        0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
      ]);
      let offset = 2;
      let segments = 0;
      while (offset < buffer.length && segments < 2048) {
        segments += 1;
        while (offset < buffer.length && buffer[offset] === 0xff) offset += 1;
        if (offset >= buffer.length) return null;
        const marker = buffer[offset]!;
        offset += 1;
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
        if (marker === 0xd9 || marker === 0xda) return null;
        if (offset + 2 > buffer.length) return null;
        const segmentLength = buffer.readUInt16BE(offset);
        if (segmentLength < 2 || offset + segmentLength > buffer.length) return null;
        if (sof.has(marker)) {
          if (segmentLength < 7) return null;
          const height = buffer.readUInt16BE(offset + 3);
          const width = buffer.readUInt16BE(offset + 5);
          return width > 0 && height > 0 ? { width, height } : null;
        }
        offset += segmentLength;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function parseProbeMediaDurationMs(buffer: Buffer): number | null {
  try {
    if (
      buffer.length >= 44 &&
      asciiAt(buffer, 0, 4) === 'RIFF' &&
      asciiAt(buffer, 8, 4) === 'WAVE'
    ) {
      let offset = 12;
      let byteRate = 0;
      let dataSize = 0;
      let chunks = 0;
      while (offset + 8 <= buffer.length && chunks < 4096) {
        chunks += 1;
        const id = asciiAt(buffer, offset, 4);
        const size = buffer.readUInt32LE(offset + 4);
        const dataStart = offset + 8;
        if (id === 'fmt ' && size >= 16 && dataStart + 12 <= buffer.length) {
          byteRate = buffer.readUInt32LE(dataStart + 8);
        } else if (id === 'data') {
          dataSize = Math.min(size, buffer.length - dataStart);
        }
        offset = dataStart + size + (size % 2);
        if (byteRate > 0 && dataSize > 0) break;
      }
      if (byteRate > 0 && dataSize > 0) {
        const duration = Math.round((dataSize / byteRate) * 1000);
        return Number.isFinite(duration) && duration >= 0 ? duration : null;
      }
    }
    const mvhd = buffer.indexOf('mvhd', 0, 'latin1');
    if (mvhd >= 4 && mvhd + 32 <= buffer.length) {
      const version = buffer[mvhd + 4]!;
      if (version === 0) {
        const timescale = buffer.readUInt32BE(mvhd + 16);
        const duration = buffer.readUInt32BE(mvhd + 20);
        if (timescale > 0 && duration > 0) {
          const ms = Math.round((duration / timescale) * 1000);
          return Number.isFinite(ms) ? ms : null;
        }
      } else if (version === 1 && mvhd + 40 <= buffer.length) {
        const timescale = buffer.readUInt32BE(mvhd + 24);
        const duration = Number(buffer.readBigUInt64BE(mvhd + 28));
        if (timescale > 0 && duration > 0 && Number.isFinite(duration)) {
          const ms = Math.round((duration / timescale) * 1000);
          return Number.isFinite(ms) ? ms : null;
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

function probeEvidenceMediaMetadata(
  kind: CheckpointEvidenceKind,
  bytes: Buffer,
): EvidenceMediaMetadata {
  if (kind === 'image') {
    const dims = parseProbeImageDimensions(bytes);
    return dims ? { width: dims.width, height: dims.height } : {};
  }
  if (kind === 'audio' || kind === 'video') {
    const duration = parseProbeMediaDurationMs(bytes);
    return duration !== null ? { duration_ms: duration } : {};
  }
  return {};
}

function resolveEvidenceFile(params: {
  readonly dataDir: string;
  readonly workspaceSubdir: string;
  readonly runId: string;
  readonly rawPath: string;
}): { readonly absPath: string; readonly pathRef: string; readonly workspaceRel: string } {
  const rawClean = params.rawPath.replace(/\\/g, '/').trim();
  if (!rawClean) throw new AiloraError('ERR_VALIDATION', '证据路径不能为空');
  if (isAbsolute(params.rawPath) || /^[a-zA-Z]:/.test(rawClean) || rawClean.startsWith('/')) {
    throw new AiloraError('ERR_VALIDATION', '证据路径必须是当前任务工作区内的相对路径');
  }
  if (rawClean.split('/').includes('..')) {
    throw new AiloraError('ERR_VALIDATION', '证据路径不能越出当前任务工作区');
  }
  const normalizedSubdir = params.workspaceSubdir.replace(/\\/g, '/').replace(/\/+$/, '');
  let rel = rawClean.replace(/^\.\//, '');
  if (rel.startsWith(`${normalizedSubdir}/`)) {
    rel = rel.slice(normalizedSubdir.length + 1);
  } else if (rel.startsWith('tasks/')) {
    throw new AiloraError('ERR_VALIDATION', '不能引用其他任务的证据文件');
  }
  const lower = rel.toLowerCase();
  if (
    lower.startsWith('library/') ||
    lower.includes('/library/') ||
    lower === 'library' ||
    lower.startsWith('memory/') ||
    lower.includes('/memory/') ||
    lower.startsWith('notes/') ||
    lower.includes('/notes/') ||
    rel.includes(':')
  ) {
    throw new AiloraError('ERR_VALIDATION', '证据路径不在当前任务的可引用工作区内');
  }
  const workspaceRoot = resolveSafeDataPath(params.dataDir, params.workspaceSubdir);
  const candidate = resolveSafeDataPath(params.dataDir, `${params.workspaceSubdir}/${rel}`);
  const relFromRoot = relative(workspaceRoot.absPath, candidate.absPath).replace(/\\/g, '/');
  if (
    !relFromRoot ||
    relFromRoot.startsWith('..') ||
    isAbsolute(relFromRoot) ||
    relFromRoot.split('/').includes('..')
  ) {
    throw new AiloraError('ERR_VALIDATION', '证据路径越出了当前任务工作区');
  }
  if (!existsSync(candidate.absPath)) {
    throw new AiloraError('ERR_VALIDATION', `证据文件不存在：${relFromRoot}`);
  }
  const stat = statSync(candidate.absPath);
  if (!stat.isFile()) {
    throw new AiloraError('ERR_VALIDATION', `证据路径不是文件：${relFromRoot}`);
  }
  const realRoot = realpathSync(workspaceRoot.absPath);
  const realFile = realpathSync(candidate.absPath);
  if (!(
    realFile === realRoot ||
    realFile.startsWith(`${realRoot}/`) ||
    realFile.startsWith(`${realRoot}\\`)
  )) {
    throw new AiloraError('ERR_VALIDATION', '证据文件解析后越出了当前任务工作区');
  }
  if (stat.size > MAX_EVIDENCE_FILE_BYTES) {
    throw new AiloraError('ERR_VALIDATION', '证据文件过大（上限 50 MB）');
  }
  const storedPath = candidate.relPosix.replace(/^\/+/, '');
  return {
    absPath: candidate.absPath,
    pathRef: storedPath.startsWith('tasks/') ? storedPath : `tasks/${params.runId}/${relFromRoot}`,
    workspaceRel: relFromRoot,
  };
}

function libraryItemBelongsToRunTree(
  db: DatabaseSync,
  runId: string,
  libraryItemId: string,
): {
  id: string;
  title: string;
  mime_type: string;
  bytes: number;
  storage_path: string;
} | null {
  const row = db
    .prepare(
      `WITH RECURSIVE run_tree(id) AS (
         SELECT ?
         UNION ALL
         SELECT r.id FROM runs r JOIN run_tree t ON r.parent_run_id = t.id
       )
       SELECT li.id, li.title, li.mime_type, li.bytes, li.storage_path
       FROM library_items li
       WHERE li.id = ? AND li.deleted_at IS NULL
         AND li.source_run_id IN (SELECT id FROM run_tree)
       LIMIT 1`,
    )
    .get(runId, libraryItemId) as
    | {
        id: string;
        title: string;
        mime_type: string;
        bytes: number;
        storage_path: string;
      }
    | undefined;
  return row ?? null;
}

export interface NormalizeCheckpointEvidenceParams {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly workspaceSubdir: string;
  readonly runId: string;
  readonly deskBridge?: WorkerDeskBridge | undefined;
  readonly rawEvidence: unknown;
}

export type NormalizeCheckpointEvidenceResult =
  | { readonly ok: true; readonly evidence: CheckpointEvidenceRef[] }
  | { readonly ok: false; readonly error: string };

export function normalizeCheckpointEvidence(
  params: NormalizeCheckpointEvidenceParams,
): NormalizeCheckpointEvidenceResult {
  if (params.rawEvidence === undefined || params.rawEvidence === null) {
    return { ok: true, evidence: [] };
  }
  if (!Array.isArray(params.rawEvidence)) {
    return { ok: false, error: 'evidence 必须是数组。' };
  }
  if (params.rawEvidence.length > MAX_CHECKPOINT_EVIDENCE_ITEMS) {
    return {
      ok: false,
      error: `证据最多 ${MAX_CHECKPOINT_EVIDENCE_ITEMS} 条，请精简后再试。`,
    };
  }
  const normalized: CheckpointEvidenceRef[] = [];
  try {
    for (const [index, rawItem] of params.rawEvidence.entries()) {
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
        return { ok: false, error: `第 ${index + 1} 条证据格式无效。` };
      }
      const item = rawItem as Record<string, unknown>;
      const kindRaw = typeof item['kind'] === 'string' ? item['kind'] : '';
      const titleRaw = typeof item['title'] === 'string' ? item['title'] : '';
      if (!kindRaw || !titleRaw.trim()) {
        return { ok: false, error: `第 ${index + 1} 条证据缺少 kind 或 title。` };
      }
      const title = scrubCheckpointSensitiveText(titleRaw.trim()).slice(0, 240);
      if (!title) return { ok: false, error: `第 ${index + 1} 条证据标题无效。` };
      const note =
        typeof item['note'] === 'string' && item['note'].trim()
          ? scrubCheckpointSensitiveText(item['note'].trim()).slice(0, 1000)
          : undefined;

      if (kindRaw === 'text') {
        const textRaw = typeof item['text'] === 'string' ? item['text'] : '';
        if (!textRaw.trim()) {
          return { ok: false, error: `第 ${index + 1} 条文本证据不能为空。` };
        }
        const text = scrubCheckpointSensitiveText(textRaw)
          .trim()
          .slice(0, MAX_CHECKPOINT_TEXT_EVIDENCE_CHARS);
        if (!text) return { ok: false, error: `第 ${index + 1} 条文本证据清洗后为空。` };
        normalized.push(
          CheckpointEvidenceRefSchema.parse({
            kind: 'text',
            title,
            text,
            ...(note ? { note } : {}),
          }),
        );
        continue;
      }

      if (kindRaw === 'link') {
        const urlRaw = typeof item['path_ref'] === 'string' ? item['path_ref'].trim() : '';
        if (!urlRaw) return { ok: false, error: `第 ${index + 1} 条链接证据缺少 URL。` };
        let url: URL;
        try {
          url = new URL(urlRaw);
        } catch {
          return { ok: false, error: `第 ${index + 1} 条链接 URL 无效。` };
        }
        if (url.protocol !== 'http:' && url.protocol !== 'https:') {
          return { ok: false, error: `第 ${index + 1} 条链接只支持 http(s)。` };
        }
        if (url.username || url.password) {
          return { ok: false, error: `第 ${index + 1} 条链接不能包含凭据。` };
        }
        normalized.push(
          CheckpointEvidenceRefSchema.parse({
            kind: 'link',
            title,
            path_ref: url.toString().slice(0, 500),
            ...(note ? { note } : {}),
          }),
        );
        continue;
      }

      if (
        kindRaw !== 'file' &&
        kindRaw !== 'image' &&
        kindRaw !== 'video' &&
        kindRaw !== 'audio' &&
        kindRaw !== 'pdf' &&
        kindRaw !== 'document'
      ) {
        return { ok: false, error: `第 ${index + 1} 条证据类型不支持。` };
      }
      const declaredKind = kindRaw as CheckpointEvidenceKind;

      if (typeof item['library_item_id'] === 'string' && item['library_item_id'].trim()) {
        const lib = libraryItemBelongsToRunTree(
          params.db,
          params.runId,
          item['library_item_id'].trim(),
        );
        if (!lib) {
          return { ok: false, error: `第 ${index + 1} 条证据引用的收藏条目不属于当前任务。` };
        }
        const inferred = inferEvidenceKindFromMime(lib.mime_type);
        if (declaredKind !== 'file' && declaredKind !== 'document' && declaredKind !== inferred) {
          return { ok: false, error: `第 ${index + 1} 条证据类型与收藏内容不一致。` };
        }
        const finalKind =
          declaredKind === 'file' || declaredKind === 'document' ? inferred : declaredKind;
        let libraryMetadata: EvidenceMediaMetadata = {};
        if (finalKind === 'image' || finalKind === 'audio' || finalKind === 'video') {
          try {
            const safeStored = resolveSafeDataPath(params.dataDir, lib.storage_path);
            if (
              existsSync(safeStored.absPath) &&
              statSync(safeStored.absPath).isFile() &&
              statSync(safeStored.absPath).size <= MAX_EVIDENCE_FILE_BYTES
            ) {
              libraryMetadata = probeEvidenceMediaMetadata(
                finalKind,
                readFileSync(safeStored.absPath),
              );
            }
          } catch {
            libraryMetadata = {};
          }
        }
        normalized.push(
          CheckpointEvidenceRefSchema.parse({
            kind: finalKind,
            title,
            library_item_id: lib.id,
            mime_type: lib.mime_type,
            bytes: lib.bytes,
            ...libraryMetadata,
            ...(note ? { note } : {}),
          }),
        );
        continue;
      }

      const pathRaw =
        typeof item['path_ref'] === 'string' && item['path_ref'].trim() ? item['path_ref'] : '';
      if (!pathRaw) {
        return { ok: false, error: `第 ${index + 1} 条证据缺少可预览的文件路径或收藏条目。` };
      }
      const resolved = resolveEvidenceFile({
        dataDir: params.dataDir,
        workspaceSubdir: params.workspaceSubdir,
        runId: params.runId,
        rawPath: pathRaw,
      });
      const mime = guessMimeType(resolved.absPath);
      const inferred = inferEvidenceKindFromMime(mime);
      if (declaredKind !== 'file' && declaredKind !== 'document' && declaredKind !== inferred) {
        return { ok: false, error: `第 ${index + 1} 条证据声明类型与文件内容不一致。` };
      }
      const finalKind =
        declaredKind === 'file' || declaredKind === 'document' ? inferred : declaredKind;
      if (!params.deskBridge) {
        return { ok: false, error: '当前任务无法发布证据附件。' };
      }
      const bytes = readFileSync(resolved.absPath);
      if (bytes.byteLength > MAX_EVIDENCE_FILE_BYTES) {
        return { ok: false, error: '证据文件过大（上限 50 MB）。' };
      }
      const published = params.deskBridge.publishLibraryItem({
        runId: params.runId,
        title: title || basename(resolved.workspaceRel),
        artifactKind: artifactKindForEvidence(finalKind, mime),
        mimeType: mime,
        bytes,
        tags: ['checkpoint_evidence', `checkpoint_evidence_kind:${finalKind}`],
        sourcePath: resolved.workspaceRel,
      });
      const mediaMetadata = probeEvidenceMediaMetadata(finalKind, bytes);
      normalized.push(
        CheckpointEvidenceRefSchema.parse({
          kind: finalKind,
          title,
          library_item_id: published.libraryItemId,
          path_ref: resolved.pathRef.slice(0, 500),
          mime_type: mime,
          bytes: bytes.byteLength,
          ...mediaMetadata,
          ...(note ? { note } : {}),
        }),
      );
    }
    return { ok: true, evidence: normalized };
  } catch (err) {
    if (err instanceof AiloraError) return { ok: false, error: err.message };
    return {
      ok: false,
      error: err instanceof Error ? err.message : '证据处理失败，请检查路径与文件内容。',
    };
  }
}

export function sanitizeSpendForCheckpoint(
  rawSpend: unknown,
  options: { readonly requireComplete: boolean },
):
  | { readonly ok: true; readonly spend: CheckpointSpend }
  | { readonly ok: false; readonly error: string } {
  if (!rawSpend || typeof rawSpend !== 'object' || Array.isArray(rawSpend)) {
    return { ok: false, error: 'kind="spend" 的检查点必须提供 spend 金额与来源信息。' };
  }
  const input = rawSpend as Record<string, unknown>;
  const amount = input['amount'];
  if (
    typeof amount !== 'number' ||
    !Number.isFinite(amount) ||
    amount <= 0 ||
    amount > 1_000_000_000
  ) {
    return { ok: false, error: 'spend.amount 必须是大于 0 的有效金额。' };
  }
  const currencyRaw = typeof input['currency'] === 'string' ? input['currency'].trim() : '';
  if (!currencyRaw) return { ok: false, error: 'spend.currency 必填（如 USD / CNY）。' };
  const quoteRaw = typeof input['quote_ref'] === 'string' ? input['quote_ref'].trim() : '';
  if (options.requireComplete && !quoteRaw) {
    return { ok: false, error: 'spend.quote_ref 必填：请附上报价/商品链接或标识。' };
  }
  const cleaned: Record<string, unknown> = { ...input };
  cleaned['amount'] = amount;
  cleaned['currency'] = currencyRaw.toUpperCase().slice(0, 8);
  if (typeof input['balance_text'] === 'string') {
    cleaned['balance_text'] = scrubCheckpointSensitiveText(input['balance_text'].trim()).slice(
      0,
      120,
    );
  }
  if (typeof input['quote_ref'] === 'string') {
    cleaned['quote_ref'] = scrubCheckpointSensitiveText(input['quote_ref'].trim()).slice(0, 240);
  }
  if (typeof input['target'] === 'string') {
    cleaned['target'] = scrubCheckpointSensitiveText(input['target'].trim()).slice(0, 240);
  }
  const parsed = CheckpointSpendSchema.safeParse(cleaned);
  if (!parsed.success) {
    return { ok: false, error: 'spend 字段格式无效（可能包含不允许的字段或过长）。' };
  }
  return { ok: true, spend: parsed.data };
}

export type NormalizeWorkerCheckpointRequestResult =
  | { readonly ok: true; readonly request: HumanCheckpointRequest }
  | { readonly ok: false; readonly error: string };

export function normalizeWorkerCheckpointRequest(
  rawInput: unknown,
  params: Omit<NormalizeCheckpointEvidenceParams, 'rawEvidence'>,
): NormalizeWorkerCheckpointRequestResult {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return { ok: false, error: '检查点参数无效。' };
  }
  const input = rawInput as Record<string, unknown>;
  const evidenceResult = normalizeCheckpointEvidence({
    ...params,
    rawEvidence: input['evidence'] ?? [],
  });
  if (!evidenceResult.ok) return evidenceResult;

  const candidate: Record<string, unknown> = { ...input, evidence: evidenceResult.evidence };
  if (typeof input['title'] === 'string') {
    candidate['title'] = scrubCheckpointSensitiveText(input['title'].trim());
  }
  if (typeof input['prompt'] === 'string') {
    candidate['prompt'] = scrubCheckpointSensitiveText(input['prompt'].trim());
  }
  if (typeof input['checkpoint_key'] === 'string') {
    candidate['checkpoint_key'] = scrubCheckpointSensitiveText(input['checkpoint_key'].trim());
  }
  if (input['kind'] === 'spend') {
    const spendResult = sanitizeSpendForCheckpoint(input['spend'], { requireComplete: true });
    if (!spendResult.ok) return spendResult;
    candidate['spend'] = spendResult.spend;
  } else if (input['spend'] !== undefined) {
    return { ok: false, error: '只有 kind="spend" 的检查点可以携带 spend 字段。' };
  }
  const parsed = HumanCheckpointRequestSchema.safeParse(candidate);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const path = first?.path?.join('.') ?? '检查点';
    return { ok: false, error: `${path} 参数无效：${first?.message ?? '请检查字段长度与格式'}` };
  }
  return { ok: true, request: parsed.data };
}
