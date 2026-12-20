import type { DatabaseSync } from 'node:sqlite';
import { isKnownArtifactKind, type BrowserSessionPort, type RouteDecision } from '@ailora/protocol';
import type { WatchObserver } from '../../watch/index.js';
import type { CarrierCheckTarget } from '../../watch/carrier-floor.js';
import type { RunRow } from '../checkpointer.js';
import {
  checkTargetKind,
  missingManifestInspection,
  validateExpectedManifest,
  type BriefJson,
  type CollectedArtifact,
} from './artifacts.js';
import { normalizeInspectionResult, type NormalizedInspection } from './evidence.js';

export interface CarrierFloorStageInput {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly run: RunRow;
  readonly brief: BriefJson;
  readonly routeDecision: RouteDecision;
  readonly artifacts: readonly CollectedArtifact[];
  readonly watchObserver: Pick<WatchObserver, 'inspectCarrierFloor'>;
  readonly browserPort?: Pick<BrowserSessionPort, 'verifyHtml' | 'verifyBundle'> | undefined;
}

export function artifactToCarrierTarget(
  artifact: CollectedArtifact,
  routeDecision: RouteDecision,
): CarrierCheckTarget {
  return {
    artifactId: artifact.artifactId,
    title: artifact.title,
    kind: checkTargetKind(artifact, routeDecision),
    ...(artifact.storagePath ? { storagePath: artifact.storagePath } : {}),
    ...(artifact.mimeType ? { mimeType: artifact.mimeType } : {}),
    ...(artifact.sha256 ? { sha256: artifact.sha256 } : {}),
    ...(artifact.presentationSurface ? { presentationSurface: artifact.presentationSurface } : {}),
    ...(artifact.bundleManifestJson ? { bundleManifestJson: artifact.bundleManifestJson } : {}),
  };
}

/**
 * Layer 0 carrier floor stage for the acceptance pipeline. Delegates fact-only inspection to
 * `watch.inspectCarrierFloor` (no LLM, read-only) after validating the expected manifest.
 */
export async function inspectCarrierFloorStage(
  input: CarrierFloorStageInput,
): Promise<NormalizedInspection> {
  const manifest = validateExpectedManifest(input.brief, input.routeDecision, input.artifacts);
  if (!manifest.valid) {
    return normalizeInspectionResult(
      missingManifestInspection(input.brief, input.routeDecision, manifest),
    );
  }
  const targets = input.artifacts.map((artifact) =>
    artifactToCarrierTarget(artifact, input.routeDecision),
  );
  const expectedKind =
    input.routeDecision.artifact_kind ??
    input.brief.artifact_kind ??
    (input.brief.artifact_kinds && input.brief.artifact_kinds.length === 1
      ? input.brief.artifact_kinds[0]
      : undefined);
  const raw = await input.watchObserver.inspectCarrierFloor(input.run.id, input.run.trace_id, {
    ...(targets.length > 0 ? { artifacts: targets } : {}),
    ...(expectedKind && isKnownArtifactKind(expectedKind)
      ? { expectedArtifactKind: expectedKind }
      : {}),
    dataDir: input.dataDir,
    ...(input.browserPort ? { browserPort: input.browserPort } : {}),
  });
  return normalizeInspectionResult(raw);
}
