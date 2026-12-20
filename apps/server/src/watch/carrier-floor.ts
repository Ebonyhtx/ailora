import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import {
  APP_BUNDLE_MAX_BYTES,
  DEFAULT_AUDIO_MAX_BYTES,
  DEFAULT_IMAGE_MAX_BYTES,
  DEFAULT_PDF_MAX_BYTES,
  DEFAULT_VIDEO_MAX_BYTES,
  MAX_BINARY_SIZE_LIMIT_BYTES,
  MAX_BOARD_HTML_BYTES,
  containsCspBlockedEval,
  isKnownArtifactKind,
  sanitizeBoardHtml,
  type AcceptanceEvidence,
  type CarrierCheckId,
  type CheckStatus,
} from '@ailora/protocol';
import { validateExternalHtmlResources } from '../config/board-static.js';
import { isModuleScriptOpenTag, parseScriptSyntax } from '../config/script-syntax.js';
import { resolveSafeDataPath } from '../config/workspace-fs.js';
import {
  bundleSnapshotDigest,
  verifyStoredBundle,
  type VerifiedBundle,
} from '../config/bundle-static.js';

/**
 * ADR-0069 Phase 3 Layer 0 carrier floor. Read-only, fact-only, no LLM: it only determines
 * whether an artifact is safe to save/preview/download. Format-specific correctness checks are
 * intentionally NOT part of this layer; the Clean-Room Evaluator gathers open evidence instead.
 */

export interface CarrierCheckTarget {
  readonly artifactId?: string | undefined;
  readonly title: string;
  readonly kind: string;
  readonly storagePath?: string | undefined;
  readonly content?: string | undefined;
  readonly contentBase64?: string | undefined;
  readonly mimeType?: string | undefined;
  readonly sha256?: string | undefined;
  readonly presentationSurface?: 'micro_card' | 'app_bundle' | undefined;
  readonly bundleManifestJson?: string | undefined;
}

export interface CarrierCheckExecution {
  readonly check_id: CarrierCheckId;
  readonly kind: 'deterministic';
  readonly status: CheckStatus;
  readonly summary_ref: string;
  readonly evidence_ref?: string | undefined;
  readonly warning_code?: string | undefined;
  readonly failure_class?: 'missing_artifact' | 'deliverable_defect' | undefined;
}

export interface CarrierFloorResult {
  readonly passed: boolean;
  readonly status: 'passed' | 'failed' | 'unavailable' | 'not_applicable';
  readonly note: string;
  readonly acceptance_evidence: readonly AcceptanceEvidence[];
  readonly checks: readonly CarrierCheckExecution[];
  readonly failure_class?: 'missing_artifact' | 'deliverable_defect' | undefined;
  readonly carrier_floor_used: true;
}

export interface CarrierFloorOptions {
  readonly runId: string;
  readonly dataDir?: string | undefined;
  readonly targets: readonly CarrierCheckTarget[];
  readonly expectedArtifactKind?: string | undefined;
}

const BINARY_KINDS = new Set([
  'image_png',
  'image_jpeg',
  'image_webp',
  'image_gif',
  'pdf_document',
  'audio_file',
  'video_file',
]);

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function check(
  check_id: CarrierCheckId,
  status: CheckStatus,
  summary_ref: string,
  extra: Partial<CarrierCheckExecution> = {},
): CarrierCheckExecution {
  return {
    check_id,
    kind: 'deterministic',
    status,
    summary_ref: summary_ref.slice(0, 400),
    ...extra,
  };
}

interface LoadedCarrierTarget {
  readonly target: CarrierCheckTarget;
  readonly pathSafe: boolean;
  readonly exists: boolean;
  readonly isDirectory: boolean;
  readonly rawBuffer: Buffer;
  readonly rawBytes: number;
  readonly absolutePath?: string | undefined;
  readonly bundleVerification?: VerifiedBundle | undefined;
  readonly oversized?: boolean | undefined;
  readonly loadError?: string | undefined;
}

function isBinaryKind(kind: string): boolean {
  return BINARY_KINDS.has(kind);
}

function defaultMaxBytesFor(
  kind: string,
  surface: CarrierCheckTarget['presentationSurface'],
): number {
  if (surface === 'app_bundle') return APP_BUNDLE_MAX_BYTES;
  if (kind === 'static_html') return MAX_BOARD_HTML_BYTES;
  if (kind.startsWith('image_')) return DEFAULT_IMAGE_MAX_BYTES;
  if (kind === 'pdf_document') return DEFAULT_PDF_MAX_BYTES;
  if (kind === 'audio_file') return DEFAULT_AUDIO_MAX_BYTES;
  if (kind === 'video_file') return DEFAULT_VIDEO_MAX_BYTES;
  return MAX_BINARY_SIZE_LIMIT_BYTES;
}

function loadTarget(target: CarrierCheckTarget, dataDir: string | undefined): LoadedCarrierTarget {
  if (target.contentBase64 !== undefined) {
    const rawBuffer = Buffer.from(target.contentBase64, 'base64');
    return {
      target,
      pathSafe: true,
      exists: true,
      isDirectory: false,
      rawBuffer,
      rawBytes: rawBuffer.byteLength,
    };
  }
  if (target.content !== undefined) {
    const rawBuffer = Buffer.from(target.content, 'utf8');
    return {
      target,
      pathSafe: true,
      exists: true,
      isDirectory: false,
      rawBuffer,
      rawBytes: rawBuffer.byteLength,
    };
  }
  if (!target.storagePath || !dataDir) {
    return {
      target,
      pathSafe: false,
      exists: false,
      isDirectory: false,
      rawBuffer: Buffer.alloc(0),
      rawBytes: 0,
      loadError: 'missing_storage_path',
    };
  }
  let resolvedAbs: string;
  try {
    resolvedAbs = resolveSafeDataPath(dataDir, target.storagePath).absPath;
  } catch {
    return {
      target,
      pathSafe: false,
      exists: false,
      isDirectory: false,
      rawBuffer: Buffer.alloc(0),
      rawBytes: 0,
      loadError: 'path_unsafe',
    };
  }
  let linkStat;
  try {
    linkStat = lstatSync(resolvedAbs);
  } catch {
    return {
      target,
      pathSafe: true,
      exists: false,
      isDirectory: false,
      rawBuffer: Buffer.alloc(0),
      rawBytes: 0,
      absolutePath: resolvedAbs,
      loadError: 'file_missing',
    };
  }
  if (linkStat.isSymbolicLink()) {
    return {
      target,
      pathSafe: false,
      exists: false,
      isDirectory: false,
      rawBuffer: Buffer.alloc(0),
      rawBytes: 0,
      absolutePath: resolvedAbs,
      loadError: 'symlink_rejected',
    };
  }
  if (!linkStat.isDirectory() && !linkStat.isFile()) {
    return {
      target,
      pathSafe: false,
      exists: false,
      isDirectory: false,
      rawBuffer: Buffer.alloc(0),
      rawBytes: 0,
      absolutePath: resolvedAbs,
      loadError: 'not_a_regular_file',
    };
  }
  if (target.presentationSurface === 'app_bundle') {
    try {
      if (!linkStat.isDirectory()) {
        return {
          target,
          pathSafe: false,
          exists: false,
          isDirectory: false,
          rawBuffer: Buffer.alloc(0),
          rawBytes: 0,
          absolutePath: resolvedAbs,
          loadError: 'bundle_not_directory',
        };
      }
      const verification = verifyStoredBundle(
        dataDir,
        target.storagePath,
        target.bundleManifestJson ?? '{}',
        { checkSyntax: true },
      );
      const entry = verification.files.find((file) => file.path === verification.manifest.entry);
      return {
        target,
        pathSafe: true,
        exists: true,
        isDirectory: true,
        rawBuffer: verification.ok ? (entry?.bytes ?? Buffer.alloc(0)) : Buffer.alloc(0),
        rawBytes: verification.manifest.total_bytes,
        absolutePath: resolvedAbs,
        bundleVerification: verification,
      };
    } catch (err) {
      return {
        target,
        pathSafe: true,
        exists: false,
        isDirectory: true,
        rawBuffer: Buffer.alloc(0),
        rawBytes: 0,
        absolutePath: resolvedAbs,
        loadError: err instanceof Error ? err.message : 'bundle_verification_failed',
      };
    }
  }
  if (!linkStat.isFile()) {
    return {
      target,
      pathSafe: false,
      exists: false,
      isDirectory: false,
      rawBuffer: Buffer.alloc(0),
      rawBytes: 0,
      absolutePath: resolvedAbs,
      loadError: 'not_a_regular_file',
    };
  }
  const maxBytes = defaultMaxBytesFor(target.kind, target.presentationSurface);
  if (linkStat.size > maxBytes) {
    return {
      target,
      pathSafe: true,
      exists: true,
      isDirectory: false,
      rawBuffer: Buffer.alloc(0),
      rawBytes: linkStat.size,
      absolutePath: resolvedAbs,
      oversized: true,
    };
  }
  try {
    const bytes = readFileSync(resolvedAbs);
    return {
      target,
      pathSafe: true,
      exists: true,
      isDirectory: false,
      rawBuffer: bytes,
      rawBytes: bytes.byteLength,
      absolutePath: resolvedAbs,
    };
  } catch {
    return {
      target,
      pathSafe: true,
      exists: false,
      isDirectory: false,
      rawBuffer: Buffer.alloc(0),
      rawBytes: 0,
      absolutePath: resolvedAbs,
      loadError: 'unreadable',
    };
  }
}

function startsWithBytes(buffer: Buffer, bytes: readonly number[]): boolean {
  if (buffer.length < bytes.length) return false;
  for (let i = 0; i < bytes.length; i += 1) {
    if (buffer[i] !== bytes[i]) return false;
  }
  return true;
}

function magicMatches(kind: string, buffer: Buffer): boolean | null {
  if (!isBinaryKind(kind)) return null;
  switch (kind) {
    case 'image_png':
      return startsWithBytes(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case 'image_jpeg':
      return startsWithBytes(buffer, [0xff, 0xd8, 0xff]);
    case 'image_webp':
      return (
        buffer.length >= 12 &&
        buffer.toString('latin1', 0, 4) === 'RIFF' &&
        buffer.toString('latin1', 8, 12) === 'WEBP'
      );
    case 'image_gif': {
      const head = buffer.toString('latin1', 0, 6);
      return head === 'GIF87a' || head === 'GIF89a';
    }
    case 'pdf_document':
      return startsWithBytes(buffer, [0x25, 0x50, 0x44, 0x46, 0x2d]);
    case 'audio_file': {
      if (
        buffer.length >= 12 &&
        buffer.toString('latin1', 0, 4) === 'RIFF' &&
        buffer.toString('latin1', 8, 12) === 'WAVE'
      )
        return true;
      if (startsWithBytes(buffer, [0x49, 0x44, 0x33])) return true; // ID3
      if (buffer.length >= 2 && buffer[0] === 0xff && (buffer[1]! & 0xe0) === 0xe0) return true; // MP3 frame
      if (buffer.toString('latin1', 0, 4) === 'OggS') return true;
      if (buffer.toString('latin1', 0, 4) === 'fLaC') return true;
      if (buffer.length >= 12 && buffer.toString('latin1', 4, 8) === 'ftyp') return true;
      return false;
    }
    case 'video_file': {
      if (buffer.length >= 12 && buffer.toString('latin1', 4, 8) === 'ftyp') return true;
      if (startsWithBytes(buffer, [0x1a, 0x45, 0xdf, 0xa3])) return true; // WebM
      if (buffer.toString('latin1', 0, 4) === 'OggS') return true;
      return false;
    }
    default:
      return null;
  }
}

function validateHtmlSyntax(content: string): string[] {
  const errors: string[] = [];
  if (!content.trim()) return ['HTML content is empty'];
  const sanitized = sanitizeBoardHtml(content);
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
        `Script block #${index + 1} syntax error: ${diagnostics[0]?.message ?? 'invalid JavaScript'}`,
      );
    }
  });
  return errors;
}

function checkSurfaceCompatibility(loaded: LoadedCarrierTarget): {
  readonly compatible: boolean;
  readonly syntax: boolean;
  readonly manifest: boolean;
  readonly summary: string;
} {
  const { target } = loaded;
  if (target.presentationSurface === 'app_bundle') {
    if (!loaded.bundleVerification) {
      const reason = loaded.loadError ?? 'bundle_manifest_invalid';
      return { compatible: false, syntax: false, manifest: false, summary: reason };
    }
    if (!loaded.bundleVerification.ok) {
      const reason =
        loaded.bundleVerification.errors[0] ?? loaded.loadError ?? 'bundle_verification_failed';
      return { compatible: false, syntax: false, manifest: false, summary: reason };
    }
    return {
      compatible: true,
      syntax: true,
      manifest: true,
      summary: `bundle_manifest_ok:${loaded.bundleVerification.files.length}`,
    };
  }
  if (target.kind === 'static_html') {
    const sanitized = sanitizeBoardHtml(loaded.rawBuffer.toString('utf8'));
    const cspErrors = containsCspBlockedEval(sanitized)
      ? ['CSP violation: eval(), Function(), or string timers are forbidden']
      : [];
    cspErrors.push(...validateExternalHtmlResources(loaded.rawBuffer.toString('utf8')));
    const syntaxErrors = validateHtmlSyntax(loaded.rawBuffer.toString('utf8'));
    return {
      compatible: cspErrors.length === 0,
      syntax: syntaxErrors.length === 0,
      manifest: true,
      summary: cspErrors[0] ?? syntaxErrors[0] ?? 'static_html_ok',
    };
  }
  return { compatible: true, syntax: true, manifest: true, summary: 'not_applicable' };
}

function runOneTarget(loaded: LoadedCarrierTarget): CarrierCheckExecution[] {
  const { target } = loaded;
  const checks: CarrierCheckExecution[] = [];
  const fatalFailure = loaded.loadError ?? (!loaded.exists ? 'file_missing' : null);
  const isBundle = target.presentationSurface === 'app_bundle';
  const bundleFailure =
    isBundle && loaded.exists
      ? loaded.bundleVerification
        ? loaded.bundleVerification.ok
          ? null
          : (loaded.bundleVerification.errors[0] ?? 'bundle_verification_failed')
        : 'bundle_verification_missing'
      : null;
  const readableFailures =
    fatalFailure ?? (bundleFailure ? `bundle_invalid:${bundleFailure}` : null);

  checks.push(
    check(
      'carrier.path_safe',
      loaded.pathSafe ? 'passed' : 'failed',
      loaded.pathSafe
        ? `path_ok:${target.storagePath ?? 'inline'}`
        : `path_unsafe:${loaded.loadError ?? 'invalid'}`,
      loaded.pathSafe ? {} : { failure_class: 'deliverable_defect' },
    ),
  );
  checks.push(
    check(
      'carrier.file_readable',
      readableFailures ? 'failed' : 'passed',
      readableFailures ? `readable_failed:${readableFailures}` : `readable_ok:${loaded.rawBytes}`,
      readableFailures
        ? {
            failure_class:
              readableFailures === 'file_missing' || readableFailures === 'missing_storage_path'
                ? 'missing_artifact'
                : 'deliverable_defect',
          }
        : {},
    ),
  );
  if (!loaded.exists || loaded.loadError) {
    // Keep the carrier catalog shape deterministic for missing/unreadable artifacts.
    checks.push(
      check('carrier.size_within_profile', 'not_applicable', `skipped_unreadable:${target.title}`),
      check('carrier.magic_matches', 'not_applicable', `skipped_unreadable:${target.title}`),
      check('carrier.snapshot_frozen', 'not_applicable', `skipped_unreadable:${target.title}`),
      check('carrier.surface_compatible', 'not_applicable', `skipped_unreadable:${target.title}`),
      check(
        'carrier.bundle_manifest_valid',
        'not_applicable',
        `skipped_unreadable:${target.title}`,
      ),
      check('carrier.static_syntax_parse', 'not_applicable', `skipped_unreadable:${target.title}`),
    );
    return checks;
  }

  const maxBytes = defaultMaxBytesFor(target.kind, target.presentationSurface);
  const sizePassed = !loaded.oversized && !bundleFailure && loaded.rawBytes <= maxBytes;
  checks.push(
    check(
      'carrier.size_within_profile',
      sizePassed ? 'passed' : 'failed',
      bundleFailure
        ? `bundle_size_unverified:${bundleFailure}`
        : sizePassed
          ? `size_ok:${loaded.rawBytes}/${maxBytes}`
          : `size_exceeded:${loaded.rawBytes}/${maxBytes}`,
      sizePassed ? {} : { failure_class: 'deliverable_defect' },
    ),
  );
  if (loaded.oversized) {
    checks.push(
      check('carrier.magic_matches', 'not_applicable', `skipped_oversized:${target.title}`),
      check('carrier.snapshot_frozen', 'not_applicable', `skipped_oversized:${target.title}`),
      check('carrier.surface_compatible', 'not_applicable', `skipped_oversized:${target.title}`),
      check('carrier.bundle_manifest_valid', 'not_applicable', `skipped_oversized:${target.title}`),
      check('carrier.static_syntax_parse', 'not_applicable', `skipped_oversized:${target.title}`),
    );
    return checks;
  }

  const magic = magicMatches(target.kind, loaded.rawBuffer);
  checks.push(
    check(
      'carrier.magic_matches',
      magic === null ? 'not_applicable' : magic ? 'passed' : 'failed',
      magic === null
        ? 'not_binary_kind'
        : magic
          ? `magic_ok:${target.kind}`
          : `magic_mismatch:${target.kind}`,
      magic === false ? { failure_class: 'deliverable_defect' } : {},
    ),
  );

  if (isBundle) {
    const verification = loaded.bundleVerification;
    if (bundleFailure || !verification) {
      checks.push(
        check(
          'carrier.snapshot_frozen',
          'failed',
          `snapshot_unverified:${bundleFailure ?? 'bundle_verification_missing'}`,
          { failure_class: 'deliverable_defect' },
        ),
      );
    } else {
      const computedSha = bundleSnapshotDigest(verification);
      const shaMatches = target.sha256 ? computedSha === target.sha256 : true;
      checks.push(
        check(
          'carrier.snapshot_frozen',
          shaMatches ? 'passed' : 'failed',
          shaMatches ? `snapshot_sha256:${computedSha}` : `snapshot_mismatch:${computedSha}`,
          shaMatches ? {} : { failure_class: 'deliverable_defect' },
        ),
      );
    }
  } else {
    const computedSha = sha256Hex(loaded.rawBuffer);
    const shaMatches = target.sha256 ? computedSha === target.sha256 : true;
    checks.push(
      check(
        'carrier.snapshot_frozen',
        shaMatches ? 'passed' : 'failed',
        shaMatches ? `snapshot_sha256:${computedSha}` : `snapshot_mismatch:${computedSha}`,
        shaMatches ? {} : { failure_class: 'deliverable_defect' },
      ),
    );
  }

  const surface = checkSurfaceCompatibility(loaded);
  checks.push(
    check(
      'carrier.surface_compatible',
      isBundle
        ? surface.compatible
          ? 'passed'
          : 'failed'
        : target.kind === 'static_html'
          ? surface.compatible
            ? 'passed'
            : 'failed'
          : 'not_applicable',
      surface.summary,
      (isBundle || target.kind === 'static_html') && !surface.compatible
        ? { failure_class: 'deliverable_defect' }
        : {},
    ),
    check(
      'carrier.bundle_manifest_valid',
      isBundle ? (surface.manifest ? 'passed' : 'failed') : 'not_applicable',
      isBundle ? surface.summary : 'not_app_bundle',
      isBundle && !surface.manifest ? { failure_class: 'deliverable_defect' } : {},
    ),
    check(
      'carrier.static_syntax_parse',
      target.kind === 'static_html' || isBundle
        ? surface.syntax
          ? 'passed'
          : 'failed'
        : 'not_applicable',
      target.kind === 'static_html' || isBundle ? surface.summary : 'not_static_surface',
      (target.kind === 'static_html' || isBundle) && !surface.syntax
        ? { failure_class: 'deliverable_defect' }
        : {},
    ),
  );
  return checks;
}

export async function runCarrierFloor(options: CarrierFloorOptions): Promise<CarrierFloorResult> {
  const targets = [...options.targets];
  if (
    targets.length === 0 &&
    options.expectedArtifactKind &&
    isKnownArtifactKind(options.expectedArtifactKind)
  ) {
    targets.push({
      title: 'expected-deliverable',
      kind: options.expectedArtifactKind,
    });
  }
  if (targets.length === 0) {
    return {
      passed: true,
      status: 'not_applicable',
      note: 'No deliverable carrier targets to check.',
      acceptance_evidence: [],
      checks: [],
      carrier_floor_used: true,
    };
  }
  const checks: CarrierCheckExecution[] = [];
  for (const target of targets) {
    const loaded = loadTarget(target, options.dataDir);
    checks.push(...runOneTarget(loaded));
  }
  const failed = checks.filter((c) => c.status === 'failed');
  const unavailable = checks.filter((c) => c.status === 'unavailable');
  const passed = failed.length === 0 && unavailable.length === 0;
  const status = failed.length > 0 ? 'failed' : unavailable.length > 0 ? 'unavailable' : 'passed';
  const failureClass =
    failed.length > 0
      ? failed.some((c) => c.failure_class === 'missing_artifact')
        ? 'missing_artifact'
        : 'deliverable_defect'
      : undefined;
  const acceptance_evidence: AcceptanceEvidence[] = checks.map((c) => ({
    check_id: c.check_id,
    kind: 'deterministic',
    status: c.status,
    summary_ref: c.summary_ref,
    ...(c.evidence_ref ? { evidence_ref: c.evidence_ref } : {}),
    ...(c.warning_code ? { warning_code: c.warning_code } : {}),
  }));
  return {
    passed,
    status,
    note:
      status === 'passed'
        ? `Carrier floor passed (${checks.filter((c) => c.status === 'passed').length}/${checks.length})`
        : `Carrier floor ${status}: ${failed[0]?.summary_ref ?? unavailable[0]?.summary_ref ?? ''}`,
    acceptance_evidence,
    checks,
    ...(failureClass ? { failure_class: failureClass } : {}),
    carrier_floor_used: true,
  };
}
