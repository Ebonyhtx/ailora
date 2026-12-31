import { clipUntrustedText, wrapUntrustedArtifact } from '@ailora/protocol';
import { guessMimeType } from '../../../config/workspace-fs.js';
import { searchWorkspace } from '../../search-engine.js';
import { globToRegExp } from '../../builtin-tool-utils.js';
import { sha256Text } from '../evidence.js';
import {
  dataRelativeFor,
  resolveSafeFile,
  rootFor,
  safeReadUnderRoot,
  walkArtifactFiles,
} from './fs-guard.js';
import {
  DEFAULT_ARTIFACT_READ_MAX_CHARS,
  MAX_ARTIFACT_READ_BYTES,
  sha256Buffer,
  wrapEvaluatorText,
  type EvaluatorToolContext,
} from './types.js';

export function executeArtifactRead(
  session: EvaluatorToolContext,
  input: {
    readonly root?: 'artifact' | 'evidence' | 'scratch_logs' | undefined;
    readonly path: string;
    readonly start_line?: number | undefined;
    readonly end_line?: number | undefined;
    readonly max_chars?: number | undefined;
  },
): Record<string, unknown> {
  const root = input.root ?? 'artifact';
  let rawPath = input.path;
  if (root === 'scratch_logs') {
    rawPath = rawPath
      .replace(/^\/scratch\/logs\//, '')
      .replace(/^\/evidence\/logs\//, '')
      .replace(/^logs\//, '');
    if (rawPath.startsWith('/scratch/jobs/')) rawPath = rawPath.slice('/scratch/'.length);
  }
  if (root === 'scratch_logs' && rawPath.startsWith('jobs/')) {
    return executeArtifactRead(session, {
      root: 'evidence',
      path: rawPath,
      ...(input.start_line !== undefined ? { start_line: input.start_line } : {}),
      ...(input.end_line !== undefined ? { end_line: input.end_line } : {}),
      ...(input.max_chars !== undefined ? { max_chars: input.max_chars } : {}),
    });
  }
  const { rootAbs, prefixes } = rootFor(
    session.snapshot.artifactDirAbs,
    session.evidenceDirAbs,
    root,
  );
  const resolved = resolveSafeFile(rootAbs, rawPath, prefixes);
  if (!resolved.ok) return { ok: false, error_code: 'ERR_PATH_VIOLATION', error: resolved.error };
  const source = `${root}://${session.snapshot.snapshotId}/${resolved.rel}`;
  const wrappedRel = wrapEvaluatorText(source, resolved.rel);
  let buffer: Buffer;
  try {
    buffer = safeReadUnderRoot(rootAbs, resolved.rel, MAX_ARTIFACT_READ_BYTES);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ERR_FILE_TOO_LARGE') {
      return {
        ok: false,
        error_code: 'ERR_FILE_TOO_LARGE',
        error: 'File exceeds 32 MiB read cap',
      };
    }
    if (code === 'ENOENT') {
      return {
        ok: false,
        error_code: 'ERR_NOT_FOUND',
        error: `File ${wrappedRel} not found`,
      };
    }
    return {
      ok: false,
      error_code: 'ERR_PATH_VIOLATION',
      error: `Path ${wrappedRel} could not be read safely`,
    };
  }
  if (buffer.includes(0)) {
    const mime = guessMimeType(resolved.absPath);
    return {
      ok: false,
      error_code: 'ERR_BINARY_FILE',
      error: `File ${wrappedRel} is binary (${mime}); use inspect_image or verify_browser for images.`,
      bytes: buffer.byteLength,
      mime_type: mime,
    };
  }
  const raw = buffer.toString('utf8');
  const lines = raw.split(/\r?\n/);
  const totalLines = lines.length;
  const startLine = Math.max(1, input.start_line ?? 1);
  const endLine = Math.min(totalLines, input.end_line ?? totalLines);
  if (startLine > endLine && !(input.start_line === undefined && input.end_line === undefined)) {
    return { ok: false, error_code: 'ERR_VALIDATION', error: 'start_line must be <= end_line' };
  }
  const maxChars = input.max_chars ?? DEFAULT_ARTIFACT_READ_MAX_CHARS;
  const selected = lines.slice(startLine - 1, endLine).join('\n');
  const clipped = clipUntrustedText(selected, maxChars);
  const truncated = clipped.length < selected.length || startLine > 1 || endLine < totalLines;
  const sha256 = sha256Buffer(buffer);
  const wrappedPath = wrapEvaluatorText(source, resolved.rel);
  const previewFile =
    root === 'artifact' && input.start_line === undefined && input.end_line === undefined
      ? session
          .artifactPreview()
          .files.find(
            (file) => file.path === resolved.rel && file.complete && file.sha256 === sha256,
          )
      : undefined;
  // A complete frozen preview already delivered the body in the cold-start prompt. When the
  // caller omits max_chars, asks for the default 8,000+ char page, or requests at least the
  // whole body, return a compact receipt instead of resending duplicated HTML/text; explicit
  // smaller ranges and max_chars requests still return content.
  if (
    previewFile &&
    (input.max_chars === undefined || input.max_chars >= 8_000 || raw.length <= maxChars)
  ) {
    const wrappedPreviewPath = wrapEvaluatorText(
      `artifact://${session.snapshot.snapshotId}/${previewFile.path}`,
      previewFile.path,
    );
    const payload = {
      root,
      path: wrappedPath,
      sha256,
      total_chars: raw.length,
      total_lines: totalLines,
      start_line: 1,
      end_line: totalLines,
      truncated: false,
      content_omitted: true,
      content_in_preview: true,
      preview_path: wrappedPreviewPath,
      preview_complete: true,
    };
    const preissued = session.previewArtifactEvidence.get(resolved.rel);
    const evidenceRef =
      previewFile.evidence_ref ??
      (preissued && preissued.sha256 === sha256
        ? preissued.ref
        : session.addEvidence({
            kind: 'artifact_read',
            toolName: 'artifact_read',
            result: { ...payload, content_sha256: sha256 },
            storagePath: dataRelativeFor(
              session.snapshot.artifactSubdir,
              session.evidenceSubdir,
              root,
              resolved.rel,
            ),
          }).evidence_ref);
    return {
      ok: true,
      ...payload,
      evidence_ref: evidenceRef,
    };
  }
  const payload = {
    root,
    path: wrappedPath,
    sha256,
    total_chars: raw.length,
    total_lines: totalLines,
    start_line: startLine,
    end_line: endLine,
    truncated,
    content: wrapUntrustedArtifact(source, clipped),
  };
  const entry = session.addEvidence({
    kind: 'artifact_read',
    toolName: 'artifact_read',
    result: { ...payload, content_sha256: sha256Text(payload.content) },
    storagePath: dataRelativeFor(
      session.snapshot.artifactSubdir,
      session.evidenceSubdir,
      root,
      resolved.rel,
    ),
  });
  return { ok: true, ...payload, evidence_ref: entry.evidence_ref };
}

export function executeArtifactGlob(
  session: EvaluatorToolContext,
  input: {
    readonly pattern?: string | undefined;
    readonly limit?: number | undefined;
  },
): Record<string, unknown> {
  const pattern = input.pattern ?? '*';
  const limit = input.limit ?? 120;
  const all = walkArtifactFiles(session.snapshot.artifactDirAbs);
  let matched: string[];
  if (pattern === '*' || pattern === '**' || pattern === '**/*') {
    matched = all;
  } else {
    let regex: RegExp;
    try {
      regex = globToRegExp(pattern);
    } catch {
      return { ok: false, error_code: 'ERR_VALIDATION', error: 'Invalid glob pattern' };
    }
    matched = all.filter((rel) => regex.test(rel) || regex.test(`/${rel}`));
  }
  matched.sort();
  const truncated = matched.length > limit;
  const matches = matched.slice(0, limit).map((rel) => {
    let bytes = 0;
    let sha256 = '';
    try {
      const buffer = safeReadUnderRoot(
        session.snapshot.artifactDirAbs,
        rel,
        MAX_ARTIFACT_READ_BYTES,
      );
      bytes = buffer.byteLength;
      sha256 = sha256Buffer(buffer);
    } catch {
      // Snapshot files were staged synchronously; unreadable entries stay zeroed.
    }
    return {
      path: wrapUntrustedArtifact(`artifact://${session.snapshot.snapshotId}/${rel}`, rel),
      bytes,
      sha256,
    };
  });
  const payload = { pattern, matches, truncated };
  const entry = session.addEvidence({
    kind: 'artifact_glob',
    toolName: 'artifact_glob',
    result: payload,
    storagePath: session.snapshot.artifactSubdir,
  });
  return { ok: true, ...payload, evidence_ref: entry.evidence_ref };
}

export async function executeArtifactGrep(
  session: EvaluatorToolContext,
  input: {
    readonly query: string;
    readonly is_regex?: boolean | undefined;
    readonly include?: readonly string[] | undefined;
    readonly exclude?: readonly string[] | undefined;
    readonly context_lines?: number | undefined;
    readonly case_sensitive?: boolean | undefined;
    readonly multiline?: boolean | undefined;
    readonly max_hits?: number | undefined;
  },
): Promise<Record<string, unknown>> {
  const maxHits = input.max_hits ?? 120;
  const result = await searchWorkspace({
    workspaceDir: session.snapshot.artifactDirAbs,
    query: input.query,
    ...(input.include ? { include: [...input.include] } : {}),
    ...(input.exclude ? { exclude: [...input.exclude] } : {}),
    contextLines: input.context_lines ?? 0,
    multiline: input.multiline ?? false,
    maxHits,
    maxFiles: 2_000,
    caseSensitive: input.case_sensitive ?? false,
    regex: input.is_regex ?? false,
    literal: !(input.is_regex ?? false),
  });
  if (result.error) {
    return {
      ok: false,
      error_code: 'ERR_SEARCH',
      error: wrapEvaluatorText(
        `artifact://${session.snapshot.snapshotId}#grep-error`,
        result.error,
        1000,
      ),
    };
  }
  const hits = result.hits.slice(0, maxHits).map((hit) => {
    const hitSource = `artifact://${session.snapshot.snapshotId}/${hit.path}:${hit.line}`;
    return {
      path: wrapUntrustedArtifact(hitSource, hit.path),
      line: hit.line,
      column: hit.column ?? 1,
      preview: wrapUntrustedArtifact(`${hitSource}#preview`, hit.text, {
        maxContentChars: 500,
      }),
      ...(hit.context_before
        ? {
            context_before: hit.context_before.map((line, index) =>
              wrapUntrustedArtifact(`${hitSource}#before${index}`, line, {
                maxContentChars: 300,
              }),
            ),
          }
        : {}),
      ...(hit.context_after
        ? {
            context_after: hit.context_after.map((line, index) =>
              wrapUntrustedArtifact(`${hitSource}#after${index}`, line, {
                maxContentChars: 300,
              }),
            ),
          }
        : {}),
    };
  });
  const payload = {
    query: input.query,
    hits,
    hit_count: hits.length,
    truncated: result.truncated || result.hits.length > maxHits,
    engine: result.engine,
  };
  const entry = session.addEvidence({
    kind: 'artifact_grep',
    toolName: 'artifact_grep',
    result: payload,
    storagePath: session.snapshot.artifactSubdir,
  });
  return { ok: true, ...payload, evidence_ref: entry.evidence_ref };
}
