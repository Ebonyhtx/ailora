import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  APP_BUNDLE_MAX_BYTES,
  APP_BUNDLE_MAX_FILES,
  APP_BUNDLE_MAX_FILE_BYTES,
  BUNDLE_MANIFEST_SCHEMA_VERSION,
  BundleManifestSchema,
  BundleRelativePathSchema,
  containsCspBlockedEval,
  safeJsonParse,
  type BundleManifest,
} from '@ailora/protocol';
import { isModuleScriptOpenTag, parseScriptSyntax } from './script-syntax.js';
import { guessMimeType, resolveSafeDataPath } from './workspace-fs.js';

export const BUNDLE_ENTRY_PATH = 'index.html';
export const BUNDLE_OPAQUE_SHIM_FILENAME = '__ailora_storage_shim.js';
const BUNDLE_ID_RE = /^bnd-[a-f0-9]{24}$/;
const BUNDLE_STORAGE_PATH_RE = /^bundles\/([a-z0-9][a-z0-9-]{6,46}[a-z0-9])$/;
const BUNDLE_SYNTAX_PARSE_MAX_BYTES = APP_BUNDLE_MAX_FILE_BYTES;
const MAX_BUNDLE_SCAN_DEPTH = 64;
const MAX_BUNDLE_SCAN_DIRECTORIES = 1000;
const MAX_BUNDLE_SCAN_ENTRIES = 5000;

export interface ScannedBundleFile {
  readonly path: string;
  readonly absPath: string;
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly mime_type: string;
}

export interface BundleScanResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
  readonly manifest?: BundleManifest | undefined;
  readonly bundleId?: string | undefined;
  readonly manifestJson?: string | undefined;
  readonly files: readonly ScannedBundleFile[];
}

export interface StoredBundleFile {
  readonly path: string;
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly mime_type: string;
  readonly absPath: string;
}

export interface VerifiedBundle {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly bundleId: string;
  readonly storagePath: string;
  readonly manifest: BundleManifest;
  readonly files: readonly StoredBundleFile[];
  readonly manifestJson: string;
}

function sha256Buffer(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export type BundleFileReadFailureReason =
  'symlink' | 'not_regular' | 'too_large' | 'changed' | 'unreadable';

export type BundleFileReadResult =
  | { readonly ok: true; readonly bytes: Buffer }
  | {
      readonly ok: false;
      readonly reason: BundleFileReadFailureReason;
      readonly size?: number | undefined;
    };

/**
 * Reads a regular-file descriptor with `fstat` and a bounded read. The caller owns `fd` and
 * closes it; this helper only reads from the already-open descriptor, so a concurrent path swap
 * cannot redirect the read to a different inode.
 */
function readBundleFdNoFollow(
  fd: number,
  maxBytes: number = APP_BUNDLE_MAX_FILE_BYTES,
): BundleFileReadResult {
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'not_regular' };
    if (st.size > maxBytes) return { ok: false, reason: 'too_large', size: st.size };
    const buf = Buffer.allocUnsafe(st.size + 1);
    let offset = 0;
    while (offset < buf.length) {
      const read = readSync(fd, buf, offset, buf.length - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    if (offset !== st.size) return { ok: false, reason: 'changed' };
    return { ok: true, bytes: buf.subarray(0, offset) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ELOOP') return { ok: false, reason: 'symlink' };
    if (code === 'EISDIR') return { ok: false, reason: 'not_regular' };
    return { ok: false, reason: 'unreadable' };
  }
}

/**
 * Reads a bundle source file through a no-follow descriptor with `fstat` and a bounded read.
 * Rejects regular-file/symlink swaps after path validation (O_NOFOLLOW where available) and
 * refuses to allocate beyond `maxBytes` even if the file grows during the read.
 */
export function readBundleFileNoFollow(
  absPath: string,
  maxBytes: number = APP_BUNDLE_MAX_FILE_BYTES,
): BundleFileReadResult {
  let fd: number | undefined;
  try {
    let linkStat;
    try {
      linkStat = lstatSync(absPath);
    } catch {
      return { ok: false, reason: 'unreadable' };
    }
    if (linkStat.isSymbolicLink()) return { ok: false, reason: 'symlink' };
    if (!linkStat.isFile()) return { ok: false, reason: 'not_regular' };
    if (linkStat.size > maxBytes) return { ok: false, reason: 'too_large', size: linkStat.size };
    const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
    fd = openSync(absPath, constants.O_RDONLY | noFollow);
    return readBundleFdNoFollow(fd, maxBytes);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ELOOP') return { ok: false, reason: 'symlink' };
    if (code === 'EISDIR') return { ok: false, reason: 'not_regular' };
    return { ok: false, reason: 'unreadable' };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort close; the descriptor is already unusable if this fails.
      }
    }
  }
}

function compareBundlePaths(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function canonicalManifest(manifest: BundleManifest): BundleManifest {
  const files = [...manifest.files]
    .sort((left, right) => compareBundlePaths(left.path, right.path))
    .map((file) => ({
      path: file.path,
      bytes: file.bytes,
      sha256: file.sha256,
      ...(file.mime_type !== undefined ? { mime_type: file.mime_type } : {}),
    }));
  const total = files.reduce((sum, file) => sum + file.bytes, 0);
  return {
    schema_version: BUNDLE_MANIFEST_SCHEMA_VERSION,
    entry: manifest.entry,
    files,
    total_bytes: total,
  };
}

export function bundleIdForManifest(manifest: BundleManifest): string {
  const canonical = canonicalManifest(manifest);
  const digest = createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
  return `bnd-${digest.slice(0, 24)}`;
}

/**
 * Deterministic digest of a verified stored bundle: canonical manifest content plus every
 * verified file's path, SHA-256 and byte length. Used as the artifact snapshot hash so the
 * human-gate fingerprint and carrier snapshot comparison track bundle contents, not only a
 * directory's size or id.
 */
export function bundleSnapshotDigest(
  verification: Pick<VerifiedBundle, 'manifestJson' | 'files'>,
): string {
  const hash = createHash('sha256');
  hash.update(Buffer.from(verification.manifestJson, 'utf8'));
  hash.update('\n');
  for (const file of [...verification.files].sort((a, b) => compareBundlePaths(a.path, b.path))) {
    hash.update(`${file.path}\0${file.sha256}\0${file.bytes.byteLength}\n`);
  }
  return hash.digest('hex');
}

export function parseBundleManifestJson(raw: string): {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly manifest?: BundleManifest | undefined;
} {
  const parsed = safeJsonParse<unknown>(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, errors: ['Bundle manifest is not a JSON object'] };
  }
  const validated = BundleManifestSchema.safeParse(parsed);
  if (!validated.success) {
    return {
      ok: false,
      errors: validated.error.issues.map(
        (issue) => `${issue.path.join('.') || 'manifest'}: ${issue.message}`,
      ),
    };
  }
  return { ok: true, errors: [], manifest: validated.data };
}

export function isBundleId(value: string): boolean {
  return BUNDLE_ID_RE.test(value);
}

function parseTagAttributes(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  let i = 0;
  while (i < rawAttrs.length) {
    while (i < rawAttrs.length && /[\s/]/.test(rawAttrs[i] ?? '')) i += 1;
    if (i >= rawAttrs.length || rawAttrs[i] === '>') break;
    const nameStart = i;
    while (i < rawAttrs.length && !/[\s=/>]/.test(rawAttrs[i] ?? '')) i += 1;
    if (i === nameStart) {
      i += 1;
      continue;
    }
    const name = rawAttrs.slice(nameStart, i).toLowerCase();
    while (i < rawAttrs.length && /\s/.test(rawAttrs[i] ?? '')) i += 1;
    let value = '';
    if (rawAttrs[i] === '=') {
      i += 1;
      while (i < rawAttrs.length && /\s/.test(rawAttrs[i] ?? '')) i += 1;
      const quote = rawAttrs[i];
      if (quote === '"' || quote === "'") {
        i += 1;
        const valueStart = i;
        const close = rawAttrs.indexOf(quote, i);
        if (close < 0) {
          value = rawAttrs.slice(valueStart);
          i = rawAttrs.length;
        } else {
          value = rawAttrs.slice(valueStart, close);
          i = close + 1;
        }
      } else {
        const valueStart = i;
        while (i < rawAttrs.length && !/[\s>]/.test(rawAttrs[i] ?? '')) i += 1;
        value = rawAttrs.slice(valueStart, i);
      }
    }
    if (!(name in attrs)) attrs[name] = value;
  }
  return attrs;
}

function isExecutableScriptType(type: string): boolean {
  return (
    type === '' ||
    type === 'module' ||
    type === 'text/javascript' ||
    type === 'application/javascript' ||
    type === 'text/ecmascript' ||
    type === 'application/ecmascript'
  );
}

function stripHtmlComments(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, '');
}

interface ScannedHtmlTag {
  readonly tag: string;
  readonly attrsRaw: string;
  readonly start: number;
  readonly openEnd: number;
}

/** Quote-aware opening-tag scanner; `>` inside quoted attribute values does not end a tag. */
function scanHtmlOpeningTags(html: string): ScannedHtmlTag[] {
  const tags: ScannedHtmlTag[] = [];
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;
    const first = html[lt + 1];
    if (!first || !/[a-zA-Z]/.test(first)) {
      i = lt + 1;
      continue;
    }
    let j = lt + 1;
    while (j < html.length && /[a-zA-Z0-9:-]/.test(html[j] ?? '')) j += 1;
    const tag = html.slice(lt + 1, j).toLowerCase();
    let k = j;
    let quote: string | null = null;
    let closed = false;
    while (k < html.length) {
      const ch = html[k] ?? '';
      if (quote) {
        if (ch === quote) quote = null;
        k += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        k += 1;
        continue;
      }
      if (ch === '>') {
        closed = true;
        break;
      }
      k += 1;
    }
    if (!closed) break;
    tags.push({ tag, attrsRaw: html.slice(j, k), start: lt, openEnd: k + 1 });
    i = k + 1;
  }
  return tags;
}

function removeHtmlRanges(
  html: string,
  ranges: readonly { readonly start: number; readonly end: number }[],
): string {
  if (ranges.length === 0) return html;
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  let out = '';
  let cursor = 0;
  for (const range of sorted) {
    if (range.start < cursor) continue;
    out += html.slice(cursor, range.start);
    cursor = range.end;
  }
  out += html.slice(cursor);
  return out;
}

function extractHtmlTagBlocks(
  html: string,
  tagName: string,
): {
  readonly blocks: ReadonlyArray<{ readonly attrsRaw: string; readonly code: string }>;
  readonly without: string;
} {
  const lower = tagName.toLowerCase();
  const blocks: Array<{ attrsRaw: string; code: string }> = [];
  const ranges: Array<{ start: number; end: number }> = [];
  let skipUntil = -1;
  for (const hit of scanHtmlOpeningTags(html)) {
    if (hit.start < skipUntil || hit.tag !== lower) continue;
    const closeRe = new RegExp(`</${lower}\\s*>`, 'ig');
    closeRe.lastIndex = hit.openEnd;
    const close = closeRe.exec(html);
    const contentEnd = close ? close.index : html.length;
    const end = close ? close.index + close[0].length : html.length;
    blocks.push({ attrsRaw: hit.attrsRaw, code: html.slice(hit.openEnd, contentEnd) });
    ranges.push({ start: hit.start, end });
    skipUntil = end;
  }
  return { blocks, without: removeHtmlRanges(html, ranges) };
}

function resolveBundleReference(fromPath: string, rawRef: string): string | null {
  const cleaned = rawRef.trim().split('#')[0]!.split('?')[0]!;
  if (!cleaned || cleaned.startsWith('//')) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(cleaned);
  } catch {
    return null;
  }
  const baseDir = fromPath.includes('/') ? fromPath.slice(0, fromPath.lastIndexOf('/')) : '';
  const combined = decoded.startsWith('/')
    ? decoded.slice(1)
    : baseDir
      ? `${baseDir}/${decoded}`
      : decoded;
  const out: string[] = [];
  for (const segment of combined.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (out.length === 0) return null;
      out.pop();
      continue;
    }
    out.push(segment);
  }
  return out.join('/');
}

function hasUrlScheme(value: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value.trim());
}

function checkBundleAssetReference(input: {
  readonly errors: string[];
  readonly fromPath: string;
  readonly rawRef: string;
  readonly fileSet: ReadonlySet<string>;
  readonly label: string;
  readonly allowDataBlob?: boolean | undefined;
}): void {
  const trimmed = input.rawRef.trim();
  if (!trimmed) {
    input.errors.push(`Bundle HTML "${input.fromPath}" has an empty ${input.label}`);
    return;
  }
  if (input.allowDataBlob && /^(?:data:|blob:)/i.test(trimmed)) return;
  if (/^javascript:/i.test(trimmed) || trimmed.startsWith('//') || hasUrlScheme(trimmed)) {
    input.errors.push(
      `Bundle HTML "${input.fromPath}" references an external ${input.label} blocked by bundle CSP`,
    );
    return;
  }
  const resolved = resolveBundleReference(input.fromPath, trimmed);
  if (!resolved || !input.fileSet.has(resolved)) {
    input.errors.push(
      `Bundle HTML "${input.fromPath}" references missing bundled ${input.label} "${trimmed}"`,
    );
  }
}

function checkCssReferences(input: {
  readonly errors: string[];
  readonly fromPath: string;
  readonly css: string;
  readonly fileSet: ReadonlySet<string>;
}): void {
  const scanValue = (rawValue: string) => {
    const value = rawValue.trim();
    if (!value || /^(?:data:|blob:|#)/i.test(value)) return;
    if (value.startsWith('//') || hasUrlScheme(value)) {
      input.errors.push(
        `Bundle CSS "${input.fromPath}" references an external URL blocked by bundle CSP`,
      );
      return;
    }
    const resolved = resolveBundleReference(input.fromPath, value);
    if (!resolved || !input.fileSet.has(resolved)) {
      input.errors.push(
        `Bundle CSS "${input.fromPath}" references missing bundled asset "${value}"`,
      );
    }
  };
  for (const match of input.css.matchAll(/url\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi)) {
    scanValue(match[1] ?? match[2] ?? match[3] ?? '');
  }
  for (const match of input.css.matchAll(/@import\s+(?:"([^"]*)"|'([^']*)')/gi)) {
    scanValue(match[1] ?? match[2] ?? '');
  }
}

/**
 * Static bundle syntax floor shared by publish, restoration validation, acceptance, and
 * backup checks. JavaScript files are parsed (module first for `.js`, then classic) and
 * inline HTML scripts are parsed according to their declared script type. Nothing executes.
 */
export function validateBundleStaticFiles(
  files: ReadonlyArray<{ readonly path: string; readonly bytes: Uint8Array }>,
): string[] {
  const errors: string[] = [];
  for (const file of files) {
    const pathLower = file.path.toLowerCase();
    if (pathLower.endsWith('.js') || pathLower.endsWith('.mjs') || pathLower.endsWith('.cjs')) {
      if (file.bytes.byteLength > BUNDLE_SYNTAX_PARSE_MAX_BYTES) {
        errors.push(`Bundle script "${file.path}" exceeds the static parser limit`);
        continue;
      }
      const code = Buffer.from(file.bytes).toString('utf8');
      if (pathLower.endsWith('.mjs')) {
        const diagnostics = parseScriptSyntax(code, { module: true });
        if (diagnostics.length > 0) {
          errors.push(
            `Bundle script "${file.path}" syntax error: ${diagnostics[0]?.message ?? 'invalid JavaScript'}`,
          );
        }
      } else if (pathLower.endsWith('.cjs')) {
        const diagnostics = parseScriptSyntax(code, { module: false });
        if (diagnostics.length > 0) {
          errors.push(
            `Bundle script "${file.path}" syntax error: ${diagnostics[0]?.message ?? 'invalid JavaScript'}`,
          );
        }
      } else {
        const moduleDiagnostics = parseScriptSyntax(code, { module: true });
        if (moduleDiagnostics.length > 0) {
          const classicDiagnostics = parseScriptSyntax(code, { module: false });
          if (classicDiagnostics.length > 0) {
            errors.push(
              `Bundle script "${file.path}" syntax error: ${
                moduleDiagnostics[0]?.message ?? 'invalid JavaScript'
              }`,
            );
          }
        }
      }
    }
    if (pathLower.endsWith('.html') || pathLower.endsWith('.htm')) {
      if (file.bytes.byteLength > BUNDLE_SYNTAX_PARSE_MAX_BYTES) {
        errors.push(`Bundle HTML "${file.path}" exceeds the static parser limit`);
        continue;
      }
      const html = Buffer.from(file.bytes).toString('utf8');
      for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
        const attrs = parseTagAttributes(match[1] ?? '');
        if (attrs['src'] !== undefined) continue;
        const type = (attrs['type'] ?? '').trim().toLowerCase();
        if (!isExecutableScriptType(type)) continue;
        const code = (match[2] ?? '').trim();
        if (!code) continue;
        const module = type === 'module' || isModuleScriptOpenTag(`<script${match[1] ?? ''}>`);
        const diagnostics = parseScriptSyntax(code, { module });
        if (diagnostics.length > 0) {
          errors.push(
            `Bundle HTML "${file.path}" inline script syntax error: ${
              diagnostics[0]?.message ?? 'invalid JavaScript'
            }`,
          );
          break;
        }
      }
    }
  }
  return errors;
}

/**
 * Verifies bundle files are compatible with the strict primary/fallback bundle CSP:
 * no inline executable scripts or event handlers, no external scheme URLs, local asset
 * references exist in the manifest, and no CSP-blocked dynamic evaluation in JS/HTML.
 */
export function validateBundleSurfaceCompatibility(
  files: ReadonlyArray<{ readonly path: string; readonly bytes: Uint8Array }>,
): string[] {
  const errors: string[] = [];
  const fileSet = new Set(files.map((file) => file.path));
  for (const file of files) {
    const pathLower = file.path.toLowerCase();
    const text =
      pathLower.endsWith('.js') ||
      pathLower.endsWith('.mjs') ||
      pathLower.endsWith('.cjs') ||
      pathLower.endsWith('.html') ||
      pathLower.endsWith('.htm') ||
      pathLower.endsWith('.css')
        ? Buffer.from(file.bytes).toString('utf8')
        : null;
    if (text === null) continue;
    if (
      (pathLower.endsWith('.js') ||
        pathLower.endsWith('.mjs') ||
        pathLower.endsWith('.cjs') ||
        pathLower.endsWith('.html') ||
        pathLower.endsWith('.htm')) &&
      containsCspBlockedEval(text)
    ) {
      errors.push(
        `Bundle CSP violation in "${file.path}": eval(), Function(), or string timers are forbidden`,
      );
    }
    if (pathLower.endsWith('.css')) {
      checkCssReferences({ errors, fromPath: file.path, css: text, fileSet });
      continue;
    }
    if (!pathLower.endsWith('.html') && !pathLower.endsWith('.htm')) continue;
    const htmlWithComments = stripHtmlComments(text);
    const scriptExtraction = extractHtmlTagBlocks(htmlWithComments, 'script');
    for (const script of scriptExtraction.blocks) {
      const attrs = parseTagAttributes(script.attrsRaw);
      const src = attrs['src'];
      const type = (attrs['type'] ?? '').trim().toLowerCase();
      if (src !== undefined) {
        checkBundleAssetReference({
          errors,
          fromPath: file.path,
          rawRef: src,
          fileSet,
          label: 'script reference',
        });
      } else if (script.code.trim() && isExecutableScriptType(type)) {
        errors.push(
          `Bundle HTML "${file.path}" contains an inline executable script blocked by bundle CSP`,
        );
      }
    }
    const styleExtraction = extractHtmlTagBlocks(scriptExtraction.without, 'style');
    for (const style of styleExtraction.blocks) {
      checkCssReferences({ errors, fromPath: file.path, css: style.code, fileSet });
    }
    const htmlNoScriptsStyles = styleExtraction.without;
    for (const tagHit of scanHtmlOpeningTags(htmlNoScriptsStyles)) {
      const tag = tagHit.tag;
      const attrs = parseTagAttributes(tagHit.attrsRaw);
      if (tag === 'base') {
        errors.push(`Bundle HTML "${file.path}" uses <base>, blocked by bundle CSP`);
      }
      if (tag === 'meta' && (attrs['http-equiv'] ?? '').trim().toLowerCase() === 'refresh') {
        errors.push(`Bundle HTML "${file.path}" uses meta refresh, blocked by bundle CSP`);
      }
      if (['iframe', 'frame', 'object', 'embed', 'applet', 'portal'].includes(tag)) {
        errors.push(`Bundle HTML "${file.path}" uses <${tag}>, blocked by bundle CSP`);
      }
      for (const attrName of Object.keys(attrs)) {
        if (/^on[a-z]+$/.test(attrName)) {
          errors.push(
            `Bundle HTML "${file.path}" uses inline event handler "${attrName}", blocked by bundle CSP`,
          );
        }
      }
      const src = attrs['src'];
      const href = attrs['href'];
      const poster = attrs['poster'];
      if (tag === 'link' && href !== undefined) {
        checkBundleAssetReference({
          errors,
          fromPath: file.path,
          rawRef: href,
          fileSet,
          label: 'link reference',
        });
      } else if (
        tag === 'img' ||
        tag === 'source' ||
        tag === 'video' ||
        tag === 'audio' ||
        tag === 'track'
      ) {
        if (src !== undefined) {
          checkBundleAssetReference({
            errors,
            fromPath: file.path,
            rawRef: src,
            fileSet,
            label: `${tag} source`,
            allowDataBlob: true,
          });
        }
        if (poster !== undefined) {
          checkBundleAssetReference({
            errors,
            fromPath: file.path,
            rawRef: poster,
            fileSet,
            label: 'video poster',
            allowDataBlob: true,
          });
        }
        const srcset = attrs['srcset'];
        if (srcset !== undefined) {
          for (const candidate of srcset.split(',')) {
            const url = candidate.trim().split(/\s+/)[0] ?? '';
            if (url) {
              checkBundleAssetReference({
                errors,
                fromPath: file.path,
                rawRef: url,
                fileSet,
                label: `${tag} srcset`,
                allowDataBlob: true,
              });
            }
          }
        }
      } else if (
        tag === 'input' &&
        (attrs['type'] ?? '').toLowerCase() === 'image' &&
        src !== undefined
      ) {
        checkBundleAssetReference({
          errors,
          fromPath: file.path,
          rawRef: src,
          fileSet,
          label: 'input image',
          allowDataBlob: true,
        });
      }
      if (attrs['style'] !== undefined) {
        checkCssReferences({ errors, fromPath: file.path, css: attrs['style'], fileSet });
      }
    }
  }
  return [...new Set(errors)];
}

/**
 * Scans a built multi-file bundle directory. Rejects symlinks/special files, path escapes,
 * per-file/total/count overflows, missing `index.html`, invalid JavaScript syntax, and
 * manifests outside the shared Zod contract. Returns a deterministic content-addressed id.
 */
export function scanBundleDirectory(sourceDir: string): BundleScanResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const files: ScannedBundleFile[] = [];
  let rootStat;
  try {
    rootStat = lstatSync(sourceDir);
  } catch {
    return { ok: false, errors: ['Bundle directory does not exist'], warnings, files };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return {
      ok: false,
      errors: ['Bundle source must be a real directory (no symlink)'],
      warnings,
      files,
    };
  }
  const rootResolved = resolve(sourceDir);
  let directoriesVisited = 0;
  let entriesVisited = 0;
  let totalBytes = 0;
  let stopped = false;
  const pushReadFailure = (rel: string, read: BundleFileReadResult): void => {
    if (read.ok) return;
    if (read.reason === 'symlink') {
      errors.push(`Bundle contains a symbolic link: ${rel}`);
    } else if (read.reason === 'not_regular') {
      errors.push(`Bundle contains a non-regular file: ${rel}`);
    } else if (read.reason === 'too_large') {
      errors.push(
        `Bundle file "${rel}" exceeds the ${APP_BUNDLE_MAX_FILE_BYTES}-byte per-file limit`,
      );
    } else if (read.reason === 'changed') {
      errors.push(`Bundle file "${rel}" changed during scan`);
    } else {
      errors.push(`Bundle file "${rel}" is unreadable`);
    }
  };
  // POSIX fd-relative traversal: every directory/file is opened through its parent descriptor
  // with O_NOFOLLOW, then read from that descriptor. Swapping any source path component to a
  // symlink cannot redirect the scan outside the opened root directory.
  const procFdRoot = '/proc/self/fd';
  const fdTraversalAvailable =
    process.platform === 'linux' &&
    typeof constants.O_NOFOLLOW === 'number' &&
    typeof constants.O_DIRECTORY === 'number' &&
    existsSync(procFdRoot);
  if (fdTraversalAvailable) {
    const noFollow = constants.O_NOFOLLOW as number;
    const nonBlock =
      (constants as unknown as Record<string, number | undefined>)['O_NONBLOCK'] ?? 0;
    const openFlags = constants.O_RDONLY | noFollow | nonBlock;
    const dirFlags = openFlags | (constants.O_DIRECTORY as number);
    let rootFd: number | undefined;
    try {
      try {
        rootFd = openSync(rootResolved, dirFlags);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        errors.push(
          code === 'ELOOP'
            ? 'Bundle source must be a real directory (no symlink)'
            : code === 'ENOENT'
              ? 'Bundle directory does not exist'
              : 'Unable to open bundle directory',
        );
      }
      if (rootFd !== undefined) {
        const visitFd = (dirFd: number, relDir: string, depth: number): void => {
          if (stopped) return;
          if (depth > MAX_BUNDLE_SCAN_DEPTH) {
            errors.push(
              `Bundle directory depth exceeds the ${MAX_BUNDLE_SCAN_DEPTH}-level scan limit at "${relDir || '.'}"`,
            );
            stopped = true;
            return;
          }
          directoriesVisited += 1;
          if (directoriesVisited > MAX_BUNDLE_SCAN_DIRECTORIES) {
            errors.push(`Bundle exceeds the ${MAX_BUNDLE_SCAN_DIRECTORIES}-directory scan limit`);
            stopped = true;
            return;
          }
          let entries;
          try {
            entries = readdirSync(`${procFdRoot}/${dirFd}`, { withFileTypes: true }).sort((a, b) =>
              compareBundlePaths(a.name, b.name),
            );
          } catch {
            errors.push(`Unable to read bundle directory "${relDir || '.'}"`);
            return;
          }
          for (const entry of entries) {
            if (stopped) return;
            entriesVisited += 1;
            if (entriesVisited > MAX_BUNDLE_SCAN_ENTRIES) {
              errors.push(`Bundle exceeds the ${MAX_BUNDLE_SCAN_ENTRIES}-entry scan limit`);
              stopped = true;
              return;
            }
            const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
            if (!BundleRelativePathSchema.safeParse(rel).success) {
              errors.push(`Bundle path is not a clean relative path: ${rel}`);
              continue;
            }
            let childFd: number | undefined;
            try {
              childFd = openSync(`${procFdRoot}/${dirFd}/${entry.name}`, openFlags);
              const st = fstatSync(childFd);
              if (st.isDirectory()) {
                visitFd(childFd, rel, depth + 1);
                continue;
              }
              if (!st.isFile()) {
                errors.push(`Bundle contains a non-regular file: ${rel}`);
                continue;
              }
              if (files.length >= APP_BUNDLE_MAX_FILES) {
                errors.push(`Bundle exceeds the ${APP_BUNDLE_MAX_FILES}-file limit`);
                stopped = true;
                return;
              }
              if (st.size > APP_BUNDLE_MAX_FILE_BYTES) {
                errors.push(
                  `Bundle file "${rel}" exceeds the ${APP_BUNDLE_MAX_FILE_BYTES}-byte per-file limit`,
                );
                continue;
              }
              if (totalBytes + st.size > APP_BUNDLE_MAX_BYTES) {
                errors.push(
                  `Bundle exceeds the ${APP_BUNDLE_MAX_BYTES}-byte total limit (${totalBytes + st.size})`,
                );
                stopped = true;
                return;
              }
              const read = readBundleFdNoFollow(childFd);
              if (!read.ok) {
                pushReadFailure(rel, read);
                continue;
              }
              if (read.bytes.byteLength !== st.size) {
                errors.push(`Bundle file "${rel}" changed during scan`);
                continue;
              }
              totalBytes += read.bytes.byteLength;
              files.push({
                path: rel,
                absPath: join(rootResolved, ...rel.split('/')),
                bytes: read.bytes,
                sha256: sha256Buffer(read.bytes),
                mime_type: guessMimeType(rel),
              });
            } catch (error) {
              const code = (error as NodeJS.ErrnoException).code;
              if (code === 'ELOOP') {
                errors.push(`Bundle contains a symbolic link: ${rel}`);
              } else if (code === 'EISDIR') {
                errors.push(`Bundle contains a non-regular file: ${rel}`);
              } else {
                errors.push(`Bundle file "${rel}" is unreadable`);
              }
            } finally {
              if (childFd !== undefined) {
                try {
                  closeSync(childFd);
                } catch {
                  // Best-effort close; the descriptor is already unusable if this fails.
                }
              }
            }
          }
        };
        visitFd(rootFd, '', 0);
      }
    } finally {
      if (rootFd !== undefined) {
        try {
          closeSync(rootFd);
        } catch {
          // Best-effort close; the descriptor is already unusable if this fails.
        }
      }
    }
  } else {
    // Non-Linux fallback: path traversal with lstat + realpath containment checks before and
    // after each read. POSIX deployments use the descriptor-relative branch above.
    let rootReal = rootResolved;
    try {
      rootReal = realpathSync(rootResolved);
    } catch {
      // Keep the checked lstat root; children will still fail containment checks.
    }
    const containedReal = (candidate: string): boolean => {
      try {
        const real = realpathSync(candidate);
        return real === rootReal || real.startsWith(rootReal + sep);
      } catch {
        return false;
      }
    };
    const visit = (absDir: string, depth: number): void => {
      if (stopped) return;
      if (depth > MAX_BUNDLE_SCAN_DEPTH) {
        errors.push(
          `Bundle directory depth exceeds the ${MAX_BUNDLE_SCAN_DEPTH}-level scan limit at "${relative(rootResolved, absDir) || '.'}"`,
        );
        stopped = true;
        return;
      }
      directoriesVisited += 1;
      if (directoriesVisited > MAX_BUNDLE_SCAN_DIRECTORIES) {
        errors.push(`Bundle exceeds the ${MAX_BUNDLE_SCAN_DIRECTORIES}-directory scan limit`);
        stopped = true;
        return;
      }
      if (!containedReal(absDir)) {
        errors.push('Bundle directory path escapes the source root');
        return;
      }
      let entries;
      try {
        entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
          compareBundlePaths(a.name, b.name),
        );
      } catch {
        errors.push(`Unable to read bundle directory "${relative(rootResolved, absDir) || '.'}"`);
        return;
      }
      for (const entry of entries) {
        if (stopped) return;
        entriesVisited += 1;
        if (entriesVisited > MAX_BUNDLE_SCAN_ENTRIES) {
          errors.push(`Bundle exceeds the ${MAX_BUNDLE_SCAN_ENTRIES}-entry scan limit`);
          stopped = true;
          return;
        }
        const abs = join(absDir, entry.name);
        const rel = relative(rootResolved, abs).replace(/\\/g, '/');
        let lstat;
        try {
          lstat = lstatSync(abs);
        } catch {
          errors.push(`Bundle file "${rel}" is unreadable`);
          continue;
        }
        if (lstat.isSymbolicLink()) {
          errors.push(`Bundle contains a symbolic link: ${rel}`);
          continue;
        }
        if (lstat.isDirectory()) {
          visit(abs, depth + 1);
          continue;
        }
        if (!lstat.isFile()) {
          errors.push(`Bundle contains a non-regular file: ${rel}`);
          continue;
        }
        if (!BundleRelativePathSchema.safeParse(rel).success) {
          errors.push(`Bundle path is not a clean relative path: ${rel}`);
          continue;
        }
        if (!containedReal(abs)) {
          errors.push(`Bundle file "${rel}" escapes the source root`);
          continue;
        }
        if (files.length >= APP_BUNDLE_MAX_FILES) {
          errors.push(`Bundle exceeds the ${APP_BUNDLE_MAX_FILES}-file limit`);
          stopped = true;
          return;
        }
        if (lstat.size > APP_BUNDLE_MAX_FILE_BYTES) {
          errors.push(
            `Bundle file "${rel}" exceeds the ${APP_BUNDLE_MAX_FILE_BYTES}-byte per-file limit`,
          );
          continue;
        }
        if (totalBytes + lstat.size > APP_BUNDLE_MAX_BYTES) {
          errors.push(
            `Bundle exceeds the ${APP_BUNDLE_MAX_BYTES}-byte total limit (${totalBytes + lstat.size})`,
          );
          stopped = true;
          return;
        }
        const read = readBundleFileNoFollow(abs);
        if (!read.ok) {
          pushReadFailure(rel, read);
          continue;
        }
        if (read.bytes.byteLength !== lstat.size || !containedReal(abs)) {
          errors.push(`Bundle file "${rel}" changed during scan`);
          continue;
        }
        totalBytes += read.bytes.byteLength;
        files.push({
          path: rel,
          absPath: abs,
          bytes: read.bytes,
          sha256: sha256Buffer(read.bytes),
          mime_type: guessMimeType(rel),
        });
      }
    };
    visit(rootResolved, 0);
  }
  if (totalBytes > APP_BUNDLE_MAX_BYTES) {
    errors.push(`Bundle exceeds the ${APP_BUNDLE_MAX_BYTES}-byte total limit (${totalBytes})`);
  }
  if (!files.some((file) => file.path === BUNDLE_ENTRY_PATH)) {
    errors.push(`Bundle entry "${BUNDLE_ENTRY_PATH}" is missing`);
  }
  errors.push(...validateBundleStaticFiles(files));
  errors.push(...validateBundleSurfaceCompatibility(files));
  if (errors.length > 0) {
    return { ok: false, errors, warnings, files };
  }
  const manifest = canonicalManifest({
    schema_version: BUNDLE_MANIFEST_SCHEMA_VERSION,
    entry: BUNDLE_ENTRY_PATH,
    files: files.map((file) => ({
      path: file.path,
      bytes: file.bytes.byteLength,
      sha256: file.sha256,
      mime_type: file.mime_type,
    })),
    total_bytes: totalBytes,
  });
  const validated = BundleManifestSchema.safeParse(manifest);
  if (!validated.success) {
    return {
      ok: false,
      errors: validated.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
      warnings,
      files,
    };
  }
  return {
    ok: true,
    errors: [],
    warnings,
    manifest: validated.data,
    bundleId: bundleIdForManifest(validated.data),
    manifestJson: JSON.stringify(validated.data),
    files,
  };
}

function writeBlobAtomically(targetAbs: string, bytes: Buffer): void {
  mkdirSync(resolve(targetAbs, '..'), { recursive: true });
  if (existsSync(targetAbs)) {
    try {
      const existing = readFileSync(targetAbs);
      if (
        existing.byteLength === bytes.byteLength &&
        sha256Buffer(existing) === sha256Buffer(bytes)
      ) {
        return;
      }
    } catch {
      // Rewrite invalid existing blob below.
    }
  }
  const tmp = `${targetAbs}.tmp-${randomUUID()}`;
  writeFileSync(tmp, bytes);
  try {
    renameSync(tmp, targetAbs);
  } catch {
    rmSync(targetAbs, { force: true });
    renameSync(tmp, targetAbs);
  }
}

export interface StoredBundleResult {
  readonly bundleId: string;
  readonly storagePath: string;
  readonly manifest: BundleManifest;
  readonly manifestJson: string;
  readonly files: readonly ScannedBundleFile[];
  readonly bundleDirAbs: string;
}

/**
 * Copies a validated source directory into the content-addressed bundle store:
 * `data/bundles/<bundle-id>/blobs/<sha256>`. Identical content is idempotent; manifests
 * live only in `library_items.bundle_manifest_json` (no single-row content blobs).
 */
export function storeBundleDirectory(
  dataDir: string,
  sourceDir: string,
  options: { readonly scan?: BundleScanResult | undefined } = {},
): StoredBundleResult {
  const scan = options.scan ?? scanBundleDirectory(sourceDir);
  if (!scan.ok || !scan.manifest || !scan.bundleId || !scan.manifestJson) {
    throw new AiloraError(
      'ERR_VALIDATION',
      `Invalid app bundle: ${scan.errors.slice(0, 6).join('; ') || 'unknown bundle error'}`,
      { details: { errors: [...scan.errors] } },
    );
  }
  const storagePath = `bundles/${scan.bundleId}`;
  const safeDir = resolveSafeDataPath(dataDir, storagePath);
  mkdirSync(join(safeDir.absPath, 'blobs'), { recursive: true });
  for (const file of scan.files) {
    const blobAbs = join(safeDir.absPath, 'blobs', file.sha256);
    writeBlobAtomically(blobAbs, file.bytes);
  }
  return {
    bundleId: scan.bundleId,
    storagePath,
    manifest: scan.manifest,
    manifestJson: scan.manifestJson,
    files: scan.files,
    bundleDirAbs: safeDir.absPath,
  };
}

export function loadStoredBundleManifest(
  storagePath: string,
  manifestJson: string,
): {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly bundleId?: string | undefined;
  readonly manifest?: BundleManifest | undefined;
} {
  const pathMatch = BUNDLE_STORAGE_PATH_RE.exec(storagePath);
  if (!pathMatch?.[1]) {
    return { ok: false, errors: [`Invalid bundle storage path "${storagePath}"`] };
  }
  const storageBundleId = pathMatch[1];
  const parsed = parseBundleManifestJson(manifestJson);
  if (!parsed.ok || !parsed.manifest) return parsed;
  const derived = bundleIdForManifest(parsed.manifest);
  if (derived !== storageBundleId) {
    return {
      ok: false,
      errors: [
        `Bundle manifest hash (${derived}) does not match storage path (${storageBundleId})`,
      ],
    };
  }
  return { ok: true, errors: [], bundleId: storageBundleId, manifest: parsed.manifest };
}

/**
 * A stored bundle can only be read from a real `bundles/<id>/blobs` directory contained by
 * the data root; intermediate symlinked directories are rejected.
 */
function verifyBundleBlobsDirectory(
  dataDir: string,
  storagePath: string,
): { readonly ok: true } | { readonly ok: false; readonly error: string } {
  try {
    const realDataRoot = realpathSync(resolve(dataDir));
    const safeDir = resolveSafeDataPath(dataDir, storagePath);
    const realBundleDir = realpathSync(safeDir.absPath);
    if (realBundleDir !== realDataRoot && !realBundleDir.startsWith(realDataRoot + sep)) {
      return { ok: false, error: 'Bundle storage path escapes the data root' };
    }
    const blobsDir = join(safeDir.absPath, 'blobs');
    const blobsStat = lstatSync(blobsDir);
    if (blobsStat.isSymbolicLink() || !blobsStat.isDirectory()) {
      return { ok: false, error: 'Bundle blobs directory is not a real directory' };
    }
    const realBlobsDir = realpathSync(blobsDir);
    if (realBlobsDir !== realDataRoot && !realBlobsDir.startsWith(realDataRoot + sep)) {
      return { ok: false, error: 'Bundle blobs directory escapes the data root' };
    }
    return { ok: true };
  } catch {
    return { ok: false, error: 'Bundle storage path could not be inspected safely' };
  }
}

/**
 * Full read-only verification of a stored bundle: manifest contract, content-addressed id,
 * every blob's existence/regular-file type/size/SHA-256, and static JavaScript syntax.
 */
export function verifyStoredBundle(
  dataDir: string,
  storagePath: string,
  manifestJson: string,
  options: { readonly checkSyntax?: boolean | undefined } = {},
): VerifiedBundle {
  const errors: string[] = [];
  const loaded = loadStoredBundleManifest(storagePath, manifestJson);
  if (!loaded.ok || !loaded.manifest || !loaded.bundleId) {
    return {
      ok: false,
      errors: [...loaded.errors],
      bundleId: '',
      storagePath,
      manifest: {
        schema_version: BUNDLE_MANIFEST_SCHEMA_VERSION,
        entry: BUNDLE_ENTRY_PATH,
        files: [],
        total_bytes: 0,
      },
      files: [],
      manifestJson,
    };
  }
  const manifest = loaded.manifest;
  const safeDir = resolveSafeDataPath(dataDir, storagePath);
  let dirStat;
  try {
    dirStat = lstatSync(safeDir.absPath);
  } catch {
    return {
      ok: false,
      errors: ['Bundle directory is missing'],
      bundleId: loaded.bundleId,
      storagePath,
      manifest,
      files: [],
      manifestJson,
    };
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    errors.push('Bundle storage path is not a real directory');
  } else {
    const blobsCheck = verifyBundleBlobsDirectory(dataDir, storagePath);
    if (!blobsCheck.ok) errors.push(blobsCheck.error);
  }
  if (errors.length > 0) {
    return {
      ok: false,
      errors,
      bundleId: loaded.bundleId,
      storagePath,
      manifest,
      files: [],
      manifestJson,
    };
  }
  const files: StoredBundleFile[] = [];
  for (const file of manifest.files) {
    const blobRel = `${storagePath}/blobs/${file.sha256}`;
    const blob = resolveSafeDataPath(dataDir, blobRel);
    let blobStat;
    try {
      blobStat = lstatSync(blob.absPath);
    } catch {
      errors.push(`Bundle blob for "${file.path}" is missing`);
      continue;
    }
    if (blobStat.isSymbolicLink() || !blobStat.isFile()) {
      errors.push(`Bundle blob for "${file.path}" is not a regular file`);
      continue;
    }
    if (blobStat.size !== file.bytes) {
      errors.push(`Bundle blob size mismatch for "${file.path}"`);
      continue;
    }
    const read = readBundleFileNoFollow(blob.absPath);
    if (!read.ok) {
      if (read.reason === 'symlink' || read.reason === 'not_regular') {
        errors.push(`Bundle blob for "${file.path}" is not a regular file`);
      } else if (read.reason === 'too_large') {
        errors.push(`Bundle blob size mismatch for "${file.path}"`);
      } else if (read.reason === 'changed') {
        errors.push(`Bundle blob for "${file.path}" changed during verification`);
      } else {
        errors.push(`Bundle blob for "${file.path}" is unreadable`);
      }
      continue;
    }
    if (read.bytes.byteLength !== file.bytes || sha256Buffer(read.bytes) !== file.sha256) {
      errors.push(`Bundle blob checksum mismatch for "${file.path}"`);
      continue;
    }
    files.push({
      path: file.path,
      bytes: read.bytes,
      sha256: file.sha256,
      mime_type: file.mime_type ?? guessMimeType(file.path),
      absPath: blob.absPath,
    });
  }
  if (files.length === manifest.files.length) {
    errors.push(...validateBundleSurfaceCompatibility(files));
    if (options.checkSyntax !== false) {
      errors.push(...validateBundleStaticFiles(files));
    }
  }
  const canonicalJson = JSON.stringify(canonicalManifest(manifest));
  return {
    ok: errors.length === 0,
    errors,
    bundleId: loaded.bundleId,
    storagePath,
    manifest,
    files,
    manifestJson: canonicalJson,
  };
}

/**
 * Reads and verifies one file from a stored bundle. Used by the read-only preview routes;
 * the requested blob is verified against the manifest SHA-256 before it is served.
 */
export function readStoredBundleFile(
  dataDir: string,
  storagePath: string,
  manifest: BundleManifest,
  requestedPath: string,
): { readonly bytes: Buffer; readonly mime_type: string; readonly sha256: string } {
  const normalized = requestedPath.replace(/^\/+/, '');
  const file = manifest.files.find((candidate) => candidate.path === normalized);
  if (!file) {
    throw new AiloraError('ERR_NOT_FOUND', `Bundle file "${normalized}" not found`);
  }
  const blob = resolveSafeDataPath(dataDir, `${storagePath}/blobs/${file.sha256}`);
  const blobsCheck = verifyBundleBlobsDirectory(dataDir, storagePath);
  if (!blobsCheck.ok) {
    throw new AiloraError('ERR_VALIDATION', blobsCheck.error);
  }
  let st;
  try {
    st = lstatSync(blob.absPath);
  } catch {
    throw new AiloraError('ERR_NOT_FOUND', `Bundle file "${normalized}" not found`);
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size !== file.bytes) {
    throw new AiloraError('ERR_VALIDATION', `Bundle file "${normalized}" failed integrity check`);
  }
  const read = readBundleFileNoFollow(blob.absPath);
  if (
    !read.ok ||
    read.bytes.byteLength !== file.bytes ||
    sha256Buffer(read.bytes) !== file.sha256
  ) {
    throw new AiloraError('ERR_VALIDATION', `Bundle file "${normalized}" failed integrity check`);
  }
  return {
    bytes: read.bytes,
    mime_type: file.mime_type ?? guessMimeType(file.path),
    sha256: file.sha256,
  };
}

/**
 * Removes an unreferenced stored bundle directory or legacy library file after a failed publish
 * or after a board's entry storage path is replaced. Content-addressed bundles are deleted only
 * when no remaining `library_items` row references the same storage_path.
 */
export function purgeUnreferencedLibraryStoragePath(
  db: DatabaseSync,
  dataDir: string,
  storagePath: string | null | undefined,
): void {
  if (!storagePath) return;
  const normalized = storagePath
    .trim()
    .replaceAll(String.fromCharCode(92), '/')
    .replace(/^\/+/, '');
  if (!normalized) return;
  try {
    const refs = db
      .prepare('SELECT COUNT(*) AS cnt FROM library_items WHERE storage_path = ?')
      .get(normalized) as { cnt: number };
    if (refs.cnt > 0) return;
    if (normalized.startsWith('bundles/')) {
      if (!BUNDLE_STORAGE_PATH_RE.test(normalized)) return;
      const safe = resolveSafeDataPath(dataDir, normalized);
      const bundlesRoot = resolve(dataDir, 'bundles');
      if (
        !safe.absPath.startsWith(bundlesRoot + sep) &&
        !safe.absPath.startsWith(bundlesRoot + '/')
      ) {
        return;
      }
      if (!existsSync(safe.absPath)) return;
      const st = lstatSync(safe.absPath);
      if (st.isSymbolicLink() || !st.isDirectory()) return;
      rmSync(safe.absPath, { recursive: true, force: true });
      return;
    }
    if (!normalized.startsWith('library/')) return;
    const safe = resolveSafeDataPath(dataDir, normalized);
    if (!existsSync(safe.absPath)) return;
    const st = lstatSync(safe.absPath);
    if (st.isFile() && !st.isSymbolicLink()) rmSync(safe.absPath, { force: true });
  } catch {
    // Best-effort cleanup; failed cleanup never corrupts a committed DB state.
  }
}

export const BUNDLE_OPAQUE_SHIM_SCRIPT = `(function () {
  if (window.__AILORA_OPAQUE_SHIM__) return;
  window.__AILORA_OPAQUE_SHIM__ = true;
  function createStorage() {
    var data = Object.create(null);
    var order = [];
    function sync() {
      order = Object.keys(data);
    }
    var api = {
      getItem: function (key) {
        var k = String(key);
        return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null;
      },
      setItem: function (key, value) {
        var k = String(key);
        if (!Object.prototype.hasOwnProperty.call(data, k)) order.push(k);
        data[k] = String(value);
      },
      removeItem: function (key) {
        var k = String(key);
        delete data[k];
        sync();
      },
      clear: function () {
        data = Object.create(null);
        order = [];
      },
      key: function (index) {
        var i = Number(index);
        return i >= 0 && i < order.length ? order[i] : null;
      },
      get length() {
        return order.length;
      }
    };
    try {
      return new Proxy(api, {
        get: function (target, prop) {
          if (typeof prop === 'string' && /^[0-9]+$/.test(prop)) {
            return order[Number(prop)] !== undefined ? data[order[Number(prop)]] : undefined;
          }
          return target[prop];
        },
        set: function (target, prop, value) {
          if (typeof prop === 'string' && /^[0-9]+$/.test(prop)) return false;
          if (prop === 'length') return true;
          target.setItem(String(prop), value);
          return true;
        }
      });
    } catch (_proxyError) {
      return api;
    }
  }
  try {
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      enumerable: true,
      get: function () { return localStorageShim; }
    });
  } catch (_lsError) {}
  try {
    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      enumerable: true,
      get: function () { return sessionStorageShim; }
    });
  } catch (_ssError) {}
  var localStorageShim = createStorage();
  var sessionStorageShim = createStorage();
  try {
    Object.defineProperty(document, 'cookie', {
      configurable: true,
      get: function () { return ''; },
      set: function () {}
    });
  } catch (_cookieError) {}
  var NativeWorker = window.Worker;
  if (typeof NativeWorker === 'function') {
    try {
      window.Worker = function (url, options) {
        var opts = options && typeof options === 'object' ? options : {};
        try {
          var resolved = new URL(String(url), document.baseURI);
          if (resolved.protocol === 'blob:' || resolved.protocol === 'data:') {
            return new NativeWorker(url, options);
          }
          var bootstrap = opts.type === 'module'
            ? 'import ' + JSON.stringify(resolved.href) + ';'
            : 'importScripts(' + JSON.stringify(resolved.href) + ');';
          var blobUrl = URL.createObjectURL(new Blob([bootstrap], { type: 'text/javascript' }));
          return new NativeWorker(blobUrl, opts.type === 'module' ? { type: 'module' } : undefined);
        } catch (_workerError) {
          return new NativeWorker(url, options);
        }
      };
      window.Worker.prototype = NativeWorker.prototype;
    } catch (_workerDefineError) {}
  }
})();`;

function normalizeOpaqueBundlePrefix(bundlePathPrefix: string): string {
  const rooted = bundlePathPrefix.startsWith('/') ? bundlePathPrefix : `/${bundlePathPrefix}`;
  return rooted.endsWith('/') ? rooted : `${rooted}/`;
}

/** Rewrites root-absolute CSS `url(/...)` references to the token path prefix. */
export function rewriteOpaqueBundleCss(css: string, bundlePathPrefix: string): string {
  const prefix = normalizeOpaqueBundlePrefix(bundlePathPrefix);
  return css.replace(
    /url\(\s*(["']?)\/(?!\/)/gi,
    (_match, quote: string) => `url(${quote}${prefix}`,
  );
}

/** Rewrites root-absolute asset URLs so Vite default `/assets/...` output also works under the token path. */
export function injectOpaqueBundleEntryHtml(html: string, bundlePathPrefix: string): string {
  const prefix = normalizeOpaqueBundlePrefix(bundlePathPrefix);
  let output = html
    .replace(
      /(\b(?:src|href)\s*=\s*)(["']?)\/(?!\/)/gi,
      (_match, lead: string, quote: string) => `${lead}${quote}${prefix}`,
    )
    .replace(
      /(\bsrcset\s*=\s*)(["'])([\s\S]*?)\2/gi,
      (_match, lead: string, quote: string, value: string) =>
        `${lead}${quote}${value.replace(
          /(^|[\s,])\/(?!\/)/g,
          (_urlMatch, separator: string) => `${separator}${prefix}`,
        )}${quote}`,
    )
    .replace(/(\bsrcset\s*=\s*)(?!["'])(\/)(?!\/)/gi, (_match, lead: string) => `${lead}${prefix}`);
  output = rewriteOpaqueBundleCss(output, prefix);
  // Use a token-root-absolute shim URL so nested HTML documents (pages/about.html) resolve the
  // bridge asset from the single authorized token root instead of a missing sibling path.
  const shimTag = `<script src="${prefix}${BUNDLE_OPAQUE_SHIM_FILENAME}"></script>`;
  if (/<head\b[^>]*>/i.test(output)) {
    output = output.replace(/<head\b[^>]*>/i, (match) => `${match}${shimTag}`);
  } else if (/<html\b[^>]*>/i.test(output)) {
    output = output.replace(/<html\b([^>]*)>/i, (match) => `${match}<head>${shimTag}</head>`);
  } else {
    output = `${shimTag}${output}`;
  }
  return output;
}

/** Lists stored blob paths for backup packaging; rejects symlinks and escapes. */
export function listBundleBlobFiles(
  bundleDirAbs: string,
): Array<{ readonly relPath: string; readonly absPath: string; readonly bytes: number }> {
  const blobsDir = join(bundleDirAbs, 'blobs');
  if (!existsSync(blobsDir)) return [];
  const st = lstatSync(blobsDir);
  if (st.isSymbolicLink() || !st.isDirectory()) return [];
  const out: Array<{ relPath: string; absPath: string; bytes: number }> = [];
  for (const ent of readdirSync(blobsDir, { withFileTypes: true })) {
    const abs = join(blobsDir, ent.name);
    const lst = lstatSync(abs);
    if (lst.isSymbolicLink() || !lst.isFile()) continue;
    if (!/^[a-f0-9]{64}$/.test(ent.name)) continue;
    out.push({ relPath: `blobs/${ent.name}`, absPath: abs, bytes: statSync(abs).size });
  }
  return out;
}

export function bundleBlobRelativeToDataDir(storagePath: string, sha256: string): string {
  return `${storagePath}/blobs/${sha256}`;
}

export function bundleDirIsWithinStorage(storagePath: string): boolean {
  return BUNDLE_STORAGE_PATH_RE.test(storagePath);
}

export function bundleStorageDirAbs(dataDir: string, storagePath: string): string {
  const safe = resolveSafeDataPath(dataDir, storagePath);
  const root = resolve(dataDir, 'bundles');
  if (safe.absPath !== root && !safe.absPath.startsWith(root + sep)) {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Bundle storage path escapes bundles root');
  }
  return safe.absPath;
}
