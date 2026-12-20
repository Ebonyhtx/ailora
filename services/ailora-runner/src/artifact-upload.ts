import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  RUNNER_MAX_ARTIFACTS,
  RUNNER_MAX_ARTIFACT_BYTES,
  RUNNER_MAX_TOTAL_ARTIFACT_BYTES,
  type RunnerArtifact,
} from '@ailora/protocol';
import {
  collectWorkspaceChanges,
  isSensitiveArtifactPath,
  resolveArtifactPath,
  type ScanLimits,
  type WorkspaceFileInfo,
} from './workspace-guard.js';

function mimeAndKind(relPath: string): {
  readonly mimeType: string;
  readonly artifactKind: RunnerArtifact['artifact_kind'];
} {
  const lower = relPath.toLowerCase();
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) {
    return { mimeType: 'text/markdown', artifactKind: 'markdown' };
  }
  if (lower.endsWith('.html') || lower.endsWith('.htm')) {
    return { mimeType: 'text/html', artifactKind: 'html_preview' };
  }
  if (lower.endsWith('.json')) return { mimeType: 'application/json', artifactKind: 'file' };
  if (lower.endsWith('.csv')) return { mimeType: 'text/csv', artifactKind: 'table' };
  if (lower.endsWith('.tsv'))
    return { mimeType: 'text/tab-separated-values', artifactKind: 'table' };
  if (lower.endsWith('.diff') || lower.endsWith('.patch')) {
    return { mimeType: 'text/x-diff', artifactKind: 'code_diff' };
  }
  if (lower.endsWith('.mmd') || lower.endsWith('.mermaid')) {
    return { mimeType: 'text/plain', artifactKind: 'mermaid' };
  }
  if (lower.endsWith('.txt') || lower.endsWith('.log')) {
    return { mimeType: 'text/plain', artifactKind: 'file' };
  }
  if (lower.endsWith('.png')) return { mimeType: 'image/png', artifactKind: 'media' };
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
    return { mimeType: 'image/jpeg', artifactKind: 'media' };
  }
  if (lower.endsWith('.webp')) return { mimeType: 'image/webp', artifactKind: 'media' };
  if (lower.endsWith('.gif')) return { mimeType: 'image/gif', artifactKind: 'media' };
  if (lower.endsWith('.svg')) return { mimeType: 'image/svg+xml', artifactKind: 'media' };
  if (lower.endsWith('.mp4')) return { mimeType: 'video/mp4', artifactKind: 'media' };
  if (lower.endsWith('.mp3')) return { mimeType: 'audio/mpeg', artifactKind: 'media' };
  if (lower.endsWith('.pdf')) return { mimeType: 'application/pdf', artifactKind: 'file' };
  return { mimeType: 'application/octet-stream', artifactKind: 'file' };
}

export interface UploadLimits {
  readonly maxFiles: number;
  readonly maxFileBytes: number;
  readonly maxArtifactBytes: number;
}

export function scanLimitFromUpload(limits: UploadLimits): ScanLimits {
  return { maxFiles: limits.maxFiles, maxFileBytes: limits.maxFileBytes };
}

/**
 * Collects changed workspace files into bounded upload payloads. Symlinks, traversal,
 * credential-looking files and oversize files are excluded so local auth material can never
 * be uploaded to the server.
 */
export function collectChangedArtifactsForUpload(
  workspace: string,
  before: ReadonlyMap<string, WorkspaceFileInfo>,
  limits: UploadLimits,
): RunnerArtifact[] {
  const changed = collectWorkspaceChanges(workspace, before, scanLimitFromUpload(limits));
  const artifacts: RunnerArtifact[] = [];
  let totalBytes = 0;
  for (const info of changed) {
    if (artifacts.length >= RUNNER_MAX_ARTIFACTS) break;
    if (isSensitiveArtifactPath(info.rel)) continue;
    if (info.size > Math.min(limits.maxArtifactBytes, RUNNER_MAX_ARTIFACT_BYTES)) continue;
    if (totalBytes + info.size > RUNNER_MAX_TOTAL_ARTIFACT_BYTES) break;
    let bytes: Buffer;
    try {
      const abs = resolveArtifactPath(workspace, info.rel);
      bytes = readFileSync(abs);
    } catch {
      continue;
    }
    if (bytes.byteLength !== info.size) continue;
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (sha256 !== info.sha256) continue;
    const { mimeType, artifactKind } = mimeAndKind(info.rel);
    artifacts.push({
      path: info.rel,
      title: info.rel.split('/').at(-1) ?? info.rel,
      artifact_kind: artifactKind,
      mime_type: mimeType,
      size: bytes.byteLength,
      sha256,
      data_b64: bytes.toString('base64'),
    });
    totalBytes += bytes.byteLength;
  }
  return artifacts;
}
