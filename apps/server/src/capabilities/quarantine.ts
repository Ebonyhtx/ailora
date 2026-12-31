import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, extname, resolve, sep } from 'node:path';
import { AiloraError } from '@ailora/protocol';
import {
  assertNoSymlinkPathWithinRoot,
  isSafeSharedWorkspaceSubdir,
} from '../config/shared-workspace.js';
import { wrapUntrustedExternalContent } from './http-connector.js';

const MAX_QUARANTINE_BYTES = 20 * 1024 * 1024;

const ALLOWED_QUARANTINE_MIMES = new Set([
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/json',
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
]);

const FORBIDDEN_EXECUTABLE_EXTENSIONS = new Set([
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bat',
  '.cmd',
  '.ps1',
  '.sh',
  '.msi',
  '.vbs',
  '.scr',
  '.com',
]);

/**
 * Strips scripts, styles, comments, and hidden elements from scraped HTML prior to model ingress
 * (`ADR-0014` Section 3 Semantic DOM Extraction).
 */
export function extractSemanticDom(rawHtml: string, sourceUri: string): string {
  const withoutDangerousBlocks = rawHtml
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(
      /<([a-z0-9-]+)\b[^>]*style\s*=\s*["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?(?:\s*;|\s*$))[^"']*["'][^>]*>[\s\S]*?<\/\1>/gi,
      ' ',
    )
    .replace(/<([a-z0-9-]+)\b[^>]*\bhidden\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');

  const textOnly = withoutDangerousBlocks
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();

  return wrapUntrustedExternalContent(sourceUri, textOnly);
}

/**
 * Confines browser downloads strictly inside either the run's ADR-0123 shared workspace
 * (`$AILORA_DATA_DIR/workspace/.../quarantine/`, e.g. `workspace/runs/<slug>-<id>/quarantine/`)
 * or legacy `$AILORA_DATA_DIR/tasks/<run-id>/quarantine/`, blocking traversal and symlinks.
 */
export function resolveQuarantinedDownloadPath(
  dataDir: string,
  runId: string,
  rawFilename: string,
  options?: { readonly workspaceSubdir?: string | undefined },
): string {
  if (!/^[a-zA-Z0-9_-]{3,64}$/.test(runId)) {
    throw new AiloraError('ERR_SANDBOX_PATH_VIOLATION', `Invalid runId "${runId}"`);
  }
  if (
    !rawFilename ||
    rawFilename.includes('..') ||
    rawFilename.includes('/') ||
    rawFilename.includes('\\') ||
    rawFilename.includes('\0')
  ) {
    throw new AiloraError(
      'ERR_SANDBOX_PATH_VIOLATION',
      `Disallowed download filename "${rawFilename}"`,
    );
  }

  let quarantineDir: string;
  const rawSubdir = options?.workspaceSubdir
    ?.trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  if (rawSubdir) {
    if (!isSafeSharedWorkspaceSubdir(rawSubdir) && rawSubdir !== `tasks/${runId}`) {
      throw new AiloraError(
        'ERR_SANDBOX_PATH_VIOLATION',
        `Disallowed quarantine workspace subdir "${rawSubdir}"`,
      );
    }
    quarantineDir = resolve(dataDir, ...rawSubdir.split('/'), 'quarantine');
  } else {
    quarantineDir = resolve(dataDir, 'tasks', runId, 'quarantine');
  }
  const fullPath = resolve(quarantineDir, rawFilename);
  if (!fullPath.startsWith(`${quarantineDir}${sep}`)) {
    throw new AiloraError(
      'ERR_SANDBOX_PATH_VIOLATION',
      'Resolved download path escaped quarantine boundary',
    );
  }
  assertNoSymlinkPathWithinRoot(resolve(dataDir), fullPath, 'ERR_SANDBOX_PATH_VIOLATION');

  return fullPath;
}

/**
 * Validates downloaded artifact MIME, extension, and byte limits before sandbox flat-text inspection.
 */
export function validateQuarantinedArtifact(input: {
  readonly filename: string;
  readonly mimeType: string;
  readonly bytesSize: number;
}): void {
  const ext = extname(input.filename).toLowerCase();
  if (FORBIDDEN_EXECUTABLE_EXTENSIONS.has(ext)) {
    throw new AiloraError(
      'ERR_SKILL_UNTRUSTED',
      `Executable download extension "${ext}" rejected from quarantine`,
    );
  }

  const normalizedMime = input.mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!ALLOWED_QUARANTINE_MIMES.has(normalizedMime)) {
    throw new AiloraError(
      'ERR_SKILL_UNTRUSTED',
      `Unsupported quarantine MIME type "${normalizedMime}"`,
    );
  }

  if (input.bytesSize < 0 || input.bytesSize > MAX_QUARANTINE_BYTES) {
    throw new AiloraError(
      'ERR_VALIDATION',
      `Quarantined download size ${input.bytesSize} exceeds ${MAX_QUARANTINE_BYTES} byte limit`,
    );
  }
}

/**
 * Validates and writes a browser download into the per-run quarantine folder.
 * Returns the path relative to `dataDir` so it can be shown in Footprint evidence safely.
 */
export function saveQuarantinedDownload(input: {
  readonly dataDir: string;
  readonly runId: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly content: Buffer;
  readonly workspaceSubdir?: string | undefined;
}): {
  readonly filename: string;
  readonly mime_type: string;
  readonly bytes: number;
  readonly quarantine_path: string;
} {
  validateQuarantinedArtifact({
    filename: input.filename,
    mimeType: input.mimeType,
    bytesSize: input.content.length,
  });
  const fullPath = resolveQuarantinedDownloadPath(input.dataDir, input.runId, input.filename, {
    ...(input.workspaceSubdir ? { workspaceSubdir: input.workspaceSubdir } : {}),
  });
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, input.content);
  const normSubdir = input.workspaceSubdir
    ?.trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  const baseRel = normSubdir || `tasks/${input.runId}`;
  return {
    filename: input.filename,
    mime_type: input.mimeType.split(';')[0]!.trim().toLowerCase(),
    bytes: input.content.length,
    quarantine_path: `${baseRel}/quarantine/${input.filename}`,
  };
}
