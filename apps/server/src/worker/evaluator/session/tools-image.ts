import { createHash } from 'node:crypto';
import {
  InspectImageCheckSchema,
  wrapUntrustedArtifact,
  type InspectImageCheck,
} from '@ailora/protocol';
import { guessMimeType, resolveSafeDataPath } from '../../../config/workspace-fs.js';
import { projectModelText } from '../../../llm/projection.js';
import {
  analyzeImage,
  ALL_INSPECT_IMAGE_CHECKS,
  DETERMINISTIC_IMAGE_CHECKS,
  VISION_IMAGE_CHECKS,
  detectImageFormat,
  type ImageVisionAnalyzer,
} from '../image.js';
import { resolveSafeFile, safeReadUnderRoot } from './fs-guard.js';
import {
  MAX_IMAGE_READ_BYTES,
  sha256Buffer,
  wrapEvaluatorText,
  type EvaluatorToolContext,
} from './types.js';

function buildVisionAnalyzer(session: EvaluatorToolContext): ImageVisionAnalyzer | undefined {
  const gateway = session.ctx.gateway;
  const supports = typeof gateway.supportsVision === 'function' ? gateway.supportsVision() : false;
  if (!supports) return undefined;
  return {
    analyze: async ({ mimeType, base64, checks }) => {
      const image = Buffer.from(base64, 'base64');
      const prompt = [
        'You are inspecting a rendered artifact image for OBJECTIVE visible defects only.',
        'Return ONLY a JSON array (no markdown fence, no prose) of findings with shape:',
        '{"kind": <one of the requested check kinds>, "severity": "defect", "region"?: {"x":int,"y":int,"w":int,"h":int}, "description": string}. Report a finding only when the requested defect is visibly present; any finding makes the inspection unusable for a pass.',
        'Requested objective checks: ' + checks.join(', ') + '.',
        'Rules: Only report visible objective defects (visible error text, broken image/icons, clearly missing required region, obvious layout overflow clipped at viewport edges). Never judge aesthetics, style, taste, direction, pricing or subjective quality. If no objective defect is visible, return [].',
      ].join('\n');
      try {
        const visionPrefixSha256 = createHash('sha256')
          .update(`ailora:evaluator:vision:v1:${checks.join(',')}`, 'utf8')
          .digest('hex');
        const response = await gateway.generateText({
          tier: gateway.isTierReady('balanced') ? 'balanced' : 'deep',
          scenario: 'quick',
          plane: 'capabilities',
          layer: 'verifier',
          usageScope: 'verifier',
          traceId: session.spec.traceId,
          runId: session.runId,
          cacheKey: 'ailora:evaluator:vision:v1',
          prefixSha256: visionPrefixSha256,
          requireVision: true,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: prompt },
                { type: 'image', image, mediaType: mimeType },
              ],
            },
          ],
          maxOutputTokens: 900,
          maxSteps: 1,
          abortSignal: session.ctx.abortSignal,
        });
        const text = projectModelText(response.text).trim();
        const withoutFence = text
          .replace(/^```(?:json)?\s*/i, '')
          .replace(/\s*```$/i, '')
          .trim();
        const start = withoutFence.indexOf('[');
        const end = withoutFence.lastIndexOf(']');
        if (start < 0 || end < start) return { ok: false as const, reason: 'model_unavailable' };
        const parsed = JSON.parse(withoutFence.slice(start, end + 1)) as unknown;
        if (!Array.isArray(parsed)) return { ok: false as const, reason: 'model_unavailable' };
        return { ok: true as const, findings: parsed };
      } catch {
        return { ok: false as const, reason: 'model_unavailable' };
      }
    },
  };
}

export async function executeInspectImage(
  session: EvaluatorToolContext,
  input: {
    readonly source: {
      readonly artifact_path?: string | undefined;
      readonly evidence_ref?: string | undefined;
    };
    readonly checks?: readonly InspectImageCheck[] | undefined;
  },
): Promise<Record<string, unknown>> {
  const artifactPath = input.source.artifact_path;
  const evidenceRef = input.source.evidence_ref;
  if ((artifactPath ? 1 : 0) + (evidenceRef ? 1 : 0) !== 1) {
    return {
      ok: false,
      error_code: 'ERR_VALIDATION',
      error: 'Provide exactly one of source.artifact_path or source.evidence_ref.',
    };
  }
  let absPath: string;
  let storagePath: string;
  let displayPath: string;
  let buffer: Buffer;
  if (artifactPath) {
    const resolved = resolveSafeFile(session.snapshot.artifactDirAbs, artifactPath, ['/artifact']);
    if (!resolved.ok) {
      return { ok: false, error_code: 'ERR_PATH_VIOLATION', error: resolved.error };
    }
    try {
      buffer = safeReadUnderRoot(
        session.snapshot.artifactDirAbs,
        resolved.rel,
        MAX_IMAGE_READ_BYTES,
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return {
          ok: false,
          error_code: 'ERR_NOT_FOUND',
          error: `Artifact image ${wrapEvaluatorText(
            `artifact://${session.snapshot.snapshotId}/${resolved.rel}`,
            resolved.rel,
          )} not found.`,
        };
      }
      if (code === 'ERR_FILE_TOO_LARGE') {
        return {
          ok: false,
          error_code: 'ERR_FILE_TOO_LARGE',
          error: 'Image exceeds 50 MiB limit.',
        };
      }
      return {
        ok: false,
        error_code: 'ERR_PATH_VIOLATION',
        error: 'Artifact image path could not be read safely.',
      };
    }
    absPath = resolved.absPath;
    storagePath = `${session.snapshot.artifactSubdir}/${resolved.rel}`;
    displayPath = resolved.rel;
  } else {
    const entry = session.ledger.get(evidenceRef!);
    if (!entry) {
      return {
        ok: false,
        error_code: 'ERR_EVIDENCE_INVALID',
        error: 'Unknown or foreign evidence_ref for image inspection.',
      };
    }
    if (entry.kind !== 'verify_browser' && entry.kind !== 'inspect_image') {
      return {
        ok: false,
        error_code: 'ERR_EVIDENCE_INVALID',
        error: 'Referenced evidence is not a stored browser or image capture.',
      };
    }
    if (
      entry.ok === false ||
      entry.availability === 'partial' ||
      entry.availability === 'unavailable' ||
      (entry.failure_flags && entry.failure_flags.length > 0)
    ) {
      return {
        ok: false,
        error_code: 'ERR_EVIDENCE_INVALID',
        error:
          'Cannot re-inspect failed, partial or unavailable evidence to manufacture a clean image pass; inspect the artifact directly or report the existing failure.',
      };
    }
    if (!entry.storage_path) {
      return {
        ok: false,
        error_code: 'ERR_EVIDENCE_INVALID',
        error: 'Referenced evidence has no stored image file.',
      };
    }
    let safe;
    try {
      safe = resolveSafeDataPath(session.ctx.dataDir, entry.storage_path);
    } catch {
      return {
        ok: false,
        error_code: 'ERR_EVIDENCE_INVALID',
        error: 'Referenced evidence image path is invalid.',
      };
    }
    try {
      buffer = safeReadUnderRoot(session.ctx.dataDir, safe.absPath, MAX_IMAGE_READ_BYTES);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ERR_FILE_TOO_LARGE') {
        return {
          ok: false,
          error_code: 'ERR_FILE_TOO_LARGE',
          error: 'Image exceeds 50 MiB limit.',
        };
      }
      if (code === 'ENOENT') {
        return {
          ok: false,
          error_code: 'ERR_EVIDENCE_INVALID',
          error: 'Referenced evidence image file is missing (stale evidence_ref).',
        };
      }
      return {
        ok: false,
        error_code: 'ERR_EVIDENCE_INVALID',
        error: 'Referenced evidence image path is not safe to read.',
      };
    }
    absPath = safe.absPath;
    storagePath = entry.storage_path;
    displayPath = entry.storage_path;
  }
  const mime = guessMimeType(absPath) || 'application/octet-stream';
  const displayRel = displayPath.startsWith(`${session.evidenceSubdir}/`)
    ? displayPath.slice(session.evidenceSubdir.length + 1)
    : displayPath;
  const imageSourceUri = artifactPath
    ? `artifact://${session.snapshot.snapshotId}/${displayPath}`
    : `evidence://${session.runId}/${displayRel}`;
  if (!mime.startsWith('image/')) {
    return {
      ok: false,
      error_code: 'ERR_VALIDATION',
      error: `File ${wrapEvaluatorText(imageSourceUri, displayPath)} is not an image (${mime}).`,
    };
  }
  // Only PNG pixels can be decoded for the deterministic blank/black/solid checks; defaulting
  // JPEG/WebP/GIF to those checks would force a permanent partial result even when real vision
  // checks succeed. Explicit checks are still honored exactly (and fail honestly if unavailable).
  const defaultChecks =
    detectImageFormat(buffer) === 'png' ? ALL_INSPECT_IMAGE_CHECKS : [...VISION_IMAGE_CHECKS];
  const requestedChecks = input.checks && input.checks.length > 0 ? input.checks : defaultChecks;
  const checks: InspectImageCheck[] = [];
  for (const rawCheck of requestedChecks) {
    const parsedCheck = InspectImageCheckSchema.safeParse(rawCheck);
    if (!parsedCheck.success) {
      return {
        ok: false,
        error_code: 'ERR_VALIDATION',
        error: `Unsupported inspect_image check "${String(rawCheck)}"; only objective visible-defect checks are supported. Aesthetic/subjective judgment belongs to human checkpoints.`,
      };
    }
    if (!checks.includes(parsedCheck.data)) checks.push(parsedCheck.data);
  }
  const sha256 = sha256Buffer(buffer);
  const analyzed = await analyzeImage({
    buffer,
    mimeType: mime,
    requestedChecks: checks,
    visionAnalyzer: buildVisionAnalyzer(session),
  });
  const availability = analyzed.unavailable_reason
    ? analyzed.findings.length > 0 || analyzed.deterministic_checked || analyzed.vision_checked
      ? 'partial'
      : 'unavailable'
    : 'full';
  const wrappedFindings = analyzed.findings.map((finding, index) => ({
    ...finding,
    description: wrapUntrustedArtifact(`${imageSourceUri}#finding/${index}`, finding.description),
  }));
  const payload = {
    mime,
    width: analyzed.width,
    height: analyzed.height,
    sha256,
    checks,
    findings: wrappedFindings,
    deterministic_checked: analyzed.deterministic_checked,
    vision_checked: analyzed.vision_checked,
    available: availability === 'full',
    ...(analyzed.unavailable_reason ? { unavailable_reason: analyzed.unavailable_reason } : {}),
  };
  const completedImageChecks: InspectImageCheck[] = [
    ...(analyzed.deterministic_checked
      ? checks.filter((check) => DETERMINISTIC_IMAGE_CHECKS.has(check))
      : []),
    ...(analyzed.vision_checked ? checks.filter((check) => VISION_IMAGE_CHECKS.has(check)) : []),
  ];
  const imageFailureFlags = [
    ...(availability === 'partial' ? ['partial_evidence'] : []),
    ...(availability === 'unavailable' ? ['unavailable'] : []),
    ...(analyzed.findings.length > 0 ? ['defect_finding'] : []),
  ];
  const usable = availability === 'full' && !imageFailureFlags.includes('defect_finding');
  const entry = session.addEvidence({
    kind: 'inspect_image',
    toolName: 'inspect_image',
    result: payload,
    storagePath,
    availability,
    ok: usable,
    failureFlags: imageFailureFlags,
    imageChecks: completedImageChecks,
  });
  // Top-level ok reports whether the inspection itself completed (full availability); a defect
  // finding is a successful inspection whose ledger entry is marked unusable for pass.
  return {
    ok: availability === 'full',
    ...payload,
    usable_for_pass: usable,
    evidence_ref: entry.evidence_ref,
  };
}
