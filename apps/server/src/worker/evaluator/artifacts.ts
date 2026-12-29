import { createHash } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { defangUntrustedMarkup } from '@ailora/protocol';
import { verifyStoredBundle } from '../../config/bundle-static.js';
// Note: all evaluator artifact reads are confined under the staged snapshot root.

export interface EvaluatorArtifactSource {
  readonly artifactId: string;
  readonly libraryItemId?: string | undefined;
  readonly title: string;
  readonly kind: string;
  readonly storagePath?: string | undefined;
  readonly pathRef?: string | undefined;
  readonly mimeType?: string | undefined;
  readonly presentationSurface?: 'micro_card' | 'app_bundle' | undefined;
  readonly bundleManifestJson?: string | undefined;
}

export type EvaluatorArtifactSurface = 'micro_card' | 'app_bundle';

export interface StagedEvaluatorArtifactRef {
  readonly artifactId: string;
  readonly libraryItemId?: string | undefined;
  readonly storagePath?: string | undefined;
  /** Snapshot-relative file path or bundle-root directory prefix for this artifact. */
  readonly path: string;
  readonly surface: EvaluatorArtifactSurface;
  readonly directory: boolean;
  /** Verified app-bundle identity/manifest frozen with the snapshot (never re-read live). */
  readonly bundleId?: string | undefined;
  readonly bundleManifestJson?: string | undefined;
}

export interface StagedEvaluatorArtifacts {
  readonly snapshotId: string;
  readonly artifactSubdir: string;
  readonly artifactDirAbs: string;
  readonly artifactSha256: string;
  readonly entryPath: string;
  readonly entrySurface: EvaluatorArtifactSurface;
  readonly files: readonly {
    readonly path: string;
    readonly sha256: string;
    readonly bytes: number;
  }[];
  readonly artifacts: readonly StagedEvaluatorArtifactRef[];
}

export interface EvaluatorArtifactPreviewFile {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly total_chars: number;
  readonly previewed_chars?: number | undefined;
  readonly complete: boolean;
  /** Untrusted-wrapped content safe to place in the evaluator's frozen cold-start prompt. */
  readonly content: string;
  /** Session-issued evidence_ref for this frozen preview (full or bounded [0..previewed_chars]). */
  readonly evidence_ref?: string | undefined;
}

export interface EvaluatorLibraryPreviewFile {
  readonly item_id: string;
  readonly title: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly total_chars: number;
  readonly previewed_chars?: number | undefined;
  readonly complete: boolean;
  /** Untrusted-wrapped context library content for the evaluator's frozen cold-start prompt. */
  readonly content: string;
  /** Set when an identical artifact snapshot file is already previewed; avoids duplicate prompt text. */
  readonly duplicate_of_artifact?: string | undefined;
  /** Session-issued read_library evidence_ref for this frozen preview. */
  readonly evidence_ref?: string | undefined;
}

export interface EvaluatorArtifactPreview {
  readonly files: readonly EvaluatorArtifactPreviewFile[];
  readonly library_items?: readonly EvaluatorLibraryPreviewFile[] | undefined;
  readonly omitted_files: number;
  readonly total_preview_chars: number;
}

const MAX_SNAPSHOT_FILE_BYTES = 100 * 1024 * 1024;
const MAX_SNAPSHOT_TOTAL_BYTES = 512 * 1024 * 1024;
const MAX_PREVIEW_FILE_BYTES = 1024 * 1024;
export const MAX_PREVIEW_FILE_CHARS = 131_072;
const MINIFIED_LINE_ELIDE_MIN_FILE_CHARS = 16_000;
const MINIFIED_LINE_THRESHOLD_CHARS = 4_000;
const MINIFIED_LINE_HEAD_CHARS = 240;
const MINIFIED_LINE_TAIL_CHARS = 120;
export const EVALUATOR_PREVIEW_TOTAL_CHARS = 147_456;

const MINIFIED_ELIDE_PATH_RE = /\.(?:html?|mjs|cjs|js|css|svg)$/i;

/**
 * Elides huge single-line minified JS/CSS/data-URI blobs in cold-start evaluator previews for
 * web/code bundle artifacts (`.html`, `.js`, `.css`, `.svg`) so bundled third-party libraries
 * (Chart.js, Three.js, PapaParse, Vite chunks) do not consume tens of thousands of prompt tokens
 * per verifier step. Normal prose documents (`.md`, `.txt`) and human-formatted code stay
 * byte-identical; when any line is elided, callers mark `complete: false` so the evaluator still
 * relies on `artifact_grep` / `artifact_read` / `verify_browser` against the full frozen file.
 */
export function elideMinifiedPreviewLines(
  raw: string,
  filePath = 'index.html',
): {
  readonly text: string;
  readonly elided: boolean;
} {
  if (!MINIFIED_ELIDE_PATH_RE.test(filePath) || raw.length <= MINIFIED_LINE_ELIDE_MIN_FILE_CHARS) {
    return { text: raw, elided: false };
  }
  const lines = raw.split('\n');
  let elided = false;
  const out = lines.map((line) => {
    if (line.length <= MINIFIED_LINE_THRESHOLD_CHARS) return line;
    elided = true;
    const omitted = line.length - MINIFIED_LINE_HEAD_CHARS - MINIFIED_LINE_TAIL_CHARS;
    return `${line.slice(0, MINIFIED_LINE_HEAD_CHARS)} /* ... [elided ${omitted} chars of minified/bundled line; use artifact_grep or verify_browser to inspect] ... */ ${line.slice(-MINIFIED_LINE_TAIL_CHARS)}`;
  });
  return elided ? { text: out.join('\n'), elided: true } : { text: raw, elided: false };
}

const MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  'text/html': '.html',
  'text/markdown': '.md',
  'text/plain': '.txt',
  'application/json': '.json',
  'text/csv': '.csv',
  'text/javascript': '.js',
  'application/javascript': '.js',
  'text/css': '.css',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
  'application/pdf': '.pdf',
};

function safeRelativePath(raw: string): string {
  const normalized = raw.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.includes('\0')) return 'artifact';
  const parts = normalized.split('/').filter((part) => part && part !== '.');
  if (parts.some((part) => part === '..')) return 'artifact';
  return parts.join('/') || 'artifact';
}

function hasFileExtension(rel: string): boolean {
  const base = rel.split('/').pop() ?? '';
  return /\.[a-zA-Z0-9]{1,8}$/.test(base);
}

function extensionFromMime(mimeType: string | undefined): string {
  if (!mimeType) return '';
  const normalized = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  return MIME_EXTENSIONS[normalized] ?? '';
}

function artifactExtension(input: {
  readonly pathRef?: string | undefined;
  readonly title?: string | undefined;
  readonly storagePath?: string | undefined;
  readonly mimeType?: string | undefined;
}): string {
  for (const candidate of [input.pathRef, input.title, input.storagePath]) {
    if (!candidate) continue;
    const base = candidate.replace(/\\/g, '/').split('/').pop() ?? '';
    const dot = base.lastIndexOf('.');
    if (dot <= 0) continue;
    const ext = base.slice(dot).toLowerCase();
    if (/^\.[a-z0-9]{1,8}$/.test(ext) && ext !== '.bin') return ext;
  }
  return extensionFromMime(input.mimeType);
}

/**
 * Computes the deterministic snapshot-relative path used for one deliverable artifact.
 * Library items whose human title has no extension keep the source extension (e.g. a titled
 * micro-card HTML becomes `<title>.html`) so MIME detection and browser rendering stay honest.
 */
export function evaluatorArtifactSnapshotPath(input: {
  readonly title: string;
  readonly pathRef?: string | undefined;
  readonly storagePath?: string | undefined;
  readonly mimeType?: string | undefined;
  readonly runId?: string | undefined;
  readonly isDirectory?: boolean | undefined;
}): string {
  let raw = input.pathRef ?? input.title ?? input.storagePath ?? 'artifact';
  raw = raw.replace(/\\/g, '/').replace(/^\/+/, '');
  if (input.runId) {
    const taskPrefix = `tasks/${input.runId}/`;
    if (raw.startsWith(taskPrefix)) raw = raw.slice(taskPrefix.length);
  }
  if (raw.startsWith('library/')) raw = raw.slice('library/'.length);
  let rel = safeRelativePath(raw);
  if (!input.isDirectory && !hasFileExtension(rel)) {
    const ext = artifactExtension(input);
    if (ext) rel = `${rel}${ext}`;
  }
  return rel;
}

function targetRelativePath(
  artifact: EvaluatorArtifactSource,
  runId: string,
  used: Set<string>,
  isDirectory: boolean,
): string {
  const rel = evaluatorArtifactSnapshotPath({
    title: artifact.title,
    runId,
    isDirectory,
    ...(artifact.storagePath ? { storagePath: artifact.storagePath } : {}),
    ...(artifact.pathRef ? { pathRef: artifact.pathRef } : {}),
    ...(artifact.mimeType ? { mimeType: artifact.mimeType } : {}),
  });
  let candidate = rel;
  let counter = 2;
  while (used.has(candidate)) {
    const slash = rel.lastIndexOf('/');
    const dot = rel.lastIndexOf('.');
    const hasExt = dot > slash + 1;
    candidate = hasExt ? `${rel.slice(0, dot)}-${counter}${rel.slice(dot)}` : `${rel}-${counter}`;
    counter += 1;
  }
  used.add(candidate);
  return candidate;
}

function walkAndCopy(
  sourcePath: string,
  targetRoot: string,
  rel: string,
  state: { totalBytes: number },
  out: { path: string; sha256: string; bytes: number }[],
): void {
  const stat = lstatSync(sourcePath);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    mkdirSync(join(targetRoot, rel), { recursive: true });
    for (const ent of readdirSync(sourcePath, { withFileTypes: true })) {
      if (ent.isSymbolicLink()) continue;
      walkAndCopy(join(sourcePath, ent.name), targetRoot, `${rel}/${ent.name}`, state, out);
    }
    return;
  }
  if (!stat.isFile()) return;
  if (stat.size > MAX_SNAPSHOT_FILE_BYTES) return;
  if (state.totalBytes + stat.size > MAX_SNAPSHOT_TOTAL_BYTES) return;
  const dest = join(targetRoot, rel);
  mkdirSync(dirname(dest), { recursive: true });
  const bytes = readFileSync(sourcePath);
  copyFileSync(sourcePath, dest);
  state.totalBytes += bytes.byteLength;
  out.push({
    path: rel,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.byteLength,
  });
}

/**
 * Freezes evaluator inputs into a content-addressed artifact snapshot under the broker data
 * root (`artifacts/<snapshotId>`), so the clean-room sandbox mounts only /artifact:ro and never
 * the worker's /workspace:rw. Symlinks and oversized files are skipped fail-closed.
 */
export function stageEvaluatorArtifacts(input: {
  readonly dataDir: string;
  readonly runId: string;
  readonly artifacts: readonly EvaluatorArtifactSource[];
}): StagedEvaluatorArtifacts {
  const snapshotId = `eval_${input.runId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48)}_${Date.now().toString(36)}`;
  const artifactsRoot = resolve(input.dataDir, 'artifacts');
  const artifactDirAbs = resolve(artifactsRoot, snapshotId);
  if (!artifactDirAbs.startsWith(artifactsRoot + sep)) {
    throw new Error('Evaluator snapshot path escaped artifacts root');
  }
  rmSync(artifactDirAbs, { recursive: true, force: true });
  mkdirSync(artifactDirAbs, { recursive: true });
  const used = new Set<string>();
  const files: { path: string; sha256: string; bytes: number }[] = [];
  const artifactRefs: StagedEvaluatorArtifactRef[] = [];
  const surfaceByPath = new Map<string, EvaluatorArtifactSurface>();
  const state = { totalBytes: 0 };
  for (const artifact of input.artifacts) {
    if (!artifact.storagePath) continue;
    const sourceAbs = resolve(input.dataDir, artifact.storagePath);
    if (!sourceAbs.startsWith(resolve(input.dataDir) + sep)) continue;
    if (!existsSync(sourceAbs)) continue;
    const sourceStat = lstatSync(sourceAbs);
    if (sourceStat.isSymbolicLink()) continue;
    if (!sourceStat.isDirectory() && !sourceStat.isFile()) continue;
    const isDirectory = sourceStat.isDirectory();
    const rel = targetRelativePath(artifact, input.runId, used, isDirectory);
    const surface: EvaluatorArtifactSurface =
      artifact.presentationSurface ?? (isDirectory ? 'app_bundle' : 'micro_card');
    const before = files.length;
    let frozenBundleId: string | undefined;
    let frozenBundleManifestJson: string | undefined;
    if (artifact.presentationSurface === 'app_bundle') {
      if (!isDirectory) {
        throw new Error(`App bundle "${artifact.title}" storage path is not a bundle directory.`);
      }
      const verification = verifyStoredBundle(
        input.dataDir,
        artifact.storagePath,
        artifact.bundleManifestJson ?? '{}',
        { checkSyntax: false },
      );
      if (!verification.ok) {
        throw new Error(
          `App bundle "${artifact.title}" failed frozen snapshot staging: ${
            verification.errors[0] ?? 'bundle_verification_failed'
          }`,
        );
      }
      frozenBundleId = verification.bundleId;
      frozenBundleManifestJson = verification.manifestJson;
      const rootAbs = resolve(artifactDirAbs);
      for (const file of verification.files) {
        const manifestRel = safeRelativePath(file.path);
        if (manifestRel !== file.path) {
          throw new Error(`App bundle "${artifact.title}" has an unsafe file path.`);
        }
        if (state.totalBytes + file.bytes.byteLength > MAX_SNAPSHOT_TOTAL_BYTES) {
          throw new Error(`App bundle "${artifact.title}" exceeds the frozen snapshot size cap.`);
        }
        const snapshotRel = `${rel}/${file.path}`;
        const dest = resolve(artifactDirAbs, snapshotRel);
        if (dest !== rootAbs && !dest.startsWith(rootAbs + sep)) {
          throw new Error(`App bundle "${artifact.title}" escaped the snapshot root.`);
        }
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, file.bytes);
        state.totalBytes += file.bytes.byteLength;
        files.push({
          path: snapshotRel,
          sha256: file.sha256,
          bytes: file.bytes.byteLength,
        });
      }
    } else if (isDirectory) {
      walkAndCopy(sourceAbs, artifactDirAbs, rel, state, files);
    } else {
      const stat = statSync(sourceAbs);
      if (stat.size > MAX_SNAPSHOT_FILE_BYTES) continue;
      const dest = join(artifactDirAbs, rel);
      mkdirSync(dirname(dest), { recursive: true });
      const bytes = readFileSync(sourceAbs);
      copyFileSync(sourceAbs, dest);
      state.totalBytes += bytes.byteLength;
      files.push({
        path: rel,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        bytes: bytes.byteLength,
      });
    }
    artifactRefs.push({
      artifactId: artifact.artifactId,
      ...(artifact.libraryItemId ? { libraryItemId: artifact.libraryItemId } : {}),
      ...(artifact.storagePath ? { storagePath: artifact.storagePath } : {}),
      path: rel,
      surface,
      directory: isDirectory,
      ...(frozenBundleId ? { bundleId: frozenBundleId } : {}),
      ...(frozenBundleManifestJson ? { bundleManifestJson: frozenBundleManifestJson } : {}),
    });
    for (const file of files.slice(before)) surfaceByPath.set(file.path, surface);
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  const combined = createHash('sha256');
  for (const file of files) combined.update(`${file.path}:${file.sha256}\n`);
  const artifactSha256 = combined.digest('hex');
  const entryCandidate =
    files.find((file) => file.path === 'index.html')?.path ??
    files.find((file) => file.path.endsWith('/index.html'))?.path ??
    files.find((file) => /\.html?$/i.test(file.path))?.path ??
    files[0]?.path ??
    '/';
  const entrySurface = surfaceByPath.get(entryCandidate) ?? 'micro_card';
  return {
    snapshotId,
    artifactSubdir: `artifacts/${snapshotId}`,
    artifactDirAbs,
    artifactSha256,
    entryPath: entryCandidate.startsWith('/') ? entryCandidate : `/${entryCandidate}`,
    entrySurface,
    files,
    artifacts: artifactRefs,
  };
}

/**
 * Removes an evaluator-only frozen artifact snapshot after the acceptance decision is
 * persisted so repeated runs do not accumulate up to 512 MiB snapshots under data/artifacts.
 */
export function cleanupStagedEvaluatorArtifacts(
  staged: Pick<StagedEvaluatorArtifacts, 'artifactDirAbs'> | null | undefined,
): void {
  if (!staged) return;
  try {
    rmSync(staged.artifactDirAbs, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup; a failed cleanup must not invalidate the recorded decision.
  }
}

function isPreviewableTextPath(rel: string): boolean {
  return /\.(?:html?|md|txt|json|m?js|cjs|jsx|tsx?|css|csv|tsv|ya?ml|xml|svg|py|sh|rb|go|rs|java|c|h|cpp|hpp|sql)$/i.test(
    rel,
  );
}

function boundedReadText(absPath: string, maxBytes: number): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(absPath, 'r');
    const buffer = Buffer.alloc(maxBytes);
    const bytesRead = readSync(fd, buffer, 0, maxBytes, 0);
    const slice = buffer.subarray(0, bytesRead);
    if (slice.includes(0)) return null;
    return slice.toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort close.
      }
    }
  }
}

/**
 * Builds a bounded frozen preview of the snapshot's text artifacts for the evaluator's cold-start
 * prompt. Content stays untrusted-wrapped and enters the provider cache prefix on the first call
 * instead of arriving as a large uncached tool result mid-session. Binary and oversized files
 * are omitted; callers inspect those through focused tools.
 */
export function buildEvaluatorArtifactPreview(
  artifactDirAbs: string,
  snapshotId: string,
  files: readonly { readonly path: string; readonly bytes: number; readonly sha256?: string }[],
  entryPath: string,
  wrap: (
    sourceUri: string,
    content: string,
    options: { readonly maxContentChars?: number },
  ) => string,
): EvaluatorArtifactPreview {
  const entryRel = entryPath.replace(/^\/+/, '');
  const ordered = [...files].sort((left, right) => {
    if (left.path === entryRel) return -1;
    if (right.path === entryRel) return 1;
    const leftText = isPreviewableTextPath(left.path) ? 0 : 1;
    const rightText = isPreviewableTextPath(right.path) ? 0 : 1;
    if (leftText !== rightText) return leftText - rightText;
    return left.path.localeCompare(right.path);
  });
  const previews: EvaluatorArtifactPreviewFile[] = [];
  let remaining = EVALUATOR_PREVIEW_TOTAL_CHARS;
  let previewedChars = 0;
  let omitted = 0;
  for (const file of ordered) {
    if (remaining <= 0) {
      omitted += 1;
      continue;
    }
    if (file.bytes > MAX_PREVIEW_FILE_BYTES || !isPreviewableTextPath(file.path)) {
      omitted += 1;
      continue;
    }
    const abs = resolve(artifactDirAbs, file.path);
    const root = resolve(artifactDirAbs);
    if (abs !== root && !abs.startsWith(root + sep)) {
      omitted += 1;
      continue;
    }
    const raw = boundedReadText(abs, MAX_PREVIEW_FILE_BYTES);
    if (raw === null) {
      omitted += 1;
      continue;
    }
    const totalChars = raw.length;
    const budgetForFile = Math.min(MAX_PREVIEW_FILE_CHARS, remaining);
    const prepared = elideMinifiedPreviewLines(raw, file.path);
    const defangedChars = defangUntrustedMarkup(prepared.text).length;
    const content = wrap(`artifact://${snapshotId}/${file.path}`, prepared.text, {
      maxContentChars: budgetForFile,
    });
    const visibleChars = Math.min(defangedChars, budgetForFile);
    previews.push({
      path: file.path,
      sha256: file.sha256 ?? createHash('sha256').update(raw).digest('hex'),
      bytes: file.bytes,
      total_chars: totalChars,
      previewed_chars: visibleChars,
      complete:
        !prepared.elided &&
        totalChars <= budgetForFile &&
        defangedChars <= budgetForFile &&
        file.bytes <= MAX_PREVIEW_FILE_BYTES,
      content,
    });
    remaining -= visibleChars;
    previewedChars += visibleChars;
  }
  return {
    files: previews,
    omitted_files: omitted,
    total_preview_chars: previewedChars,
  };
}

/**
 * Builds bounded frozen previews for allowlisted context library items so their full text is in
 * the cold-start cached prefix instead of arriving as large uncached read_library results.
 */
export function buildEvaluatorLibraryPreviews(input: {
  readonly items: readonly {
    readonly item_id: string;
    readonly title: string;
    readonly sha256: string;
    readonly bytes: number;
    readonly rawContent: string;
    readonly sourceTruncated?: boolean | undefined;
  }[];
  readonly remainingChars: number;
  readonly dedupeBySha?: ReadonlyMap<string, string> | undefined;
  readonly wrap: (
    sourceUri: string,
    content: string,
    options: { readonly maxContentChars?: number },
  ) => string;
}): readonly EvaluatorLibraryPreviewFile[] {
  const previews: EvaluatorLibraryPreviewFile[] = [];
  let remaining = Math.max(0, input.remainingChars);
  for (const item of input.items) {
    if (remaining <= 0) break;
    if (item.bytes > MAX_PREVIEW_FILE_BYTES || item.rawContent.includes('\0')) continue;
    const totalChars = item.rawContent.length;
    const duplicateOf = input.dedupeBySha?.get(item.sha256);
    if (duplicateOf && !item.sourceTruncated) {
      previews.push({
        item_id: item.item_id,
        title: item.title,
        sha256: item.sha256,
        bytes: item.bytes,
        total_chars: totalChars,
        previewed_chars: totalChars,
        complete: true,
        content: '',
        duplicate_of_artifact: duplicateOf,
      });
      continue;
    }
    const budgetForFile = Math.min(MAX_PREVIEW_FILE_CHARS, remaining);
    const defangedChars = defangUntrustedMarkup(item.rawContent).length;
    const content = input.wrap(`library://${item.item_id}`, item.rawContent, {
      maxContentChars: budgetForFile,
    });
    const visibleChars = Math.min(defangedChars, budgetForFile);
    previews.push({
      item_id: item.item_id,
      title: item.title,
      sha256: item.sha256,
      bytes: item.bytes,
      total_chars: totalChars,
      previewed_chars: visibleChars,
      complete:
        !item.sourceTruncated &&
        totalChars <= budgetForFile &&
        defangedChars <= budgetForFile &&
        item.bytes <= MAX_PREVIEW_FILE_BYTES,
      content,
    });
    remaining -= visibleChars;
  }
  return previews;
}
