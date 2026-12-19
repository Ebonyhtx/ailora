import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  APP_BUNDLE_MAX_BYTES,
  APP_BUNDLE_MAX_FILE_BYTES,
  BundleManifestSchema,
  BundleRelativePathSchema,
  PresentationSurfaceSchema,
} from '@ailora/protocol';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import {
  BUNDLE_OPAQUE_SHIM_FILENAME,
  BUNDLE_OPAQUE_SHIM_SCRIPT,
  bundleIdForManifest,
  parseBundleManifestJson,
  purgeUnreferencedLibraryStoragePath,
  readBundleFileNoFollow,
  readStoredBundleFile,
  scanBundleDirectory,
  storeBundleDirectory,
  validateBundleSurfaceCompatibility,
  verifyStoredBundle,
} from '../config/bundle-static.js';
import {
  isBundleHostNamespace,
  matchBundleHost,
  parseBundleBaseOrigin,
  primaryBundleOrigin,
  validateBundleBaseOriginForMain,
} from '../config/bundle-origin.js';
import {
  decodeBundleRequestPath,
  BundlePreviewService,
  redactBundlePreviewPath,
} from '../interaction/bundle-preview.js';
import { exportBackupZip, planAndRestoreBackup } from '../interaction/backup.js';
import { purgeUnreferencedLibraryPaths } from '../interaction/library-fs.js';
import { createZipArchive, readZipArchive } from '../config/zip.js';
import { runDeterministicAcceptance } from '../watch/acceptance-catalog.js';
import { createSqliteFallbackDeskBridge } from '../orchestrator/run-worker.js';

const SECRET = 'bundle-preview-secret-32-bytes-min';

function writeSourceTree(root: string, files: Record<string, string | Buffer>): string {
  const dir = join(root, 'dist');
  mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, ...rel.split('/'));
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
}

function makeBundleFixture(
  root: string,
  extraFiles: Record<string, string | Buffer> = {},
): {
  readonly sourceDir: string;
  readonly stored: ReturnType<typeof storeBundleDirectory>;
} {
  const sourceDir = writeSourceTree(root, {
    'index.html':
      '<!doctype html><html><head><link rel="stylesheet" href="/assets/app.css"></head><body><button id="go">Go</button><script type="module" src="/assets/app.js"></script></body></html>',
    'assets/app.js':
      'export const answer = 42;\ndocument.getElementById("go").addEventListener("click", () => console.log(answer));\n',
    'assets/app.css': 'body { color: #111; }\n',
    ...extraFiles,
  });
  const stored = storeBundleDirectory(root, sourceDir);
  return { sourceDir, stored };
}

function insertBundleItem(
  db: ReturnType<typeof openAiloraDatabase>,
  options: {
    readonly id?: string;
    readonly stored: ReturnType<typeof storeBundleDirectory>;
    readonly deleted?: boolean;
  },
): string {
  const id = options.id ?? 'lib_bundle_1';
  db.prepare(
    `INSERT INTO library_items (
       id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path, bytes,
       tags_json, deleted_at, created_at, presentation_surface, bundle_manifest_json
     ) VALUES (?, NULL, 'Bundle App', 'html_preview', 'text/html', ?, ?, ?, '["board"]', ?, ?, 'app_bundle', ?)`,
  ).run(
    id,
    createHash('sha256').update(options.stored.manifestJson, 'utf8').digest('hex'),
    options.stored.storagePath,
    options.stored.manifest.total_bytes,
    options.deleted ? '2026-12-19T00:00:00.000Z' : null,
    '2026-12-19T00:00:00.000Z',
    options.stored.manifestJson,
  );
  return id;
}

function requestContext(
  url: string,
  options: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
  } = {},
): {
  readonly req: {
    readonly method: string;
    readonly url: string;
    header(name: string): string | undefined;
  };
} {
  const headers = new Map(
    Object.entries(options.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]),
  );
  return {
    req: {
      method: options.method ?? 'GET',
      url,
      header: (name: string) => headers.get(name.toLowerCase()),
    },
  };
}

describe('app bundle origin configuration', () => {
  it('parses concrete base origins, rejects IP/bare localhost/paths, and isolates hosts', () => {
    const base = parseBundleBaseOrigin('http://bundle.localhost:8080');
    expect(base).toMatchObject({
      origin: 'http://bundle.localhost:8080',
      protocol: 'http:',
      hostname: 'bundle.localhost',
      port: '8080',
    });
    expect(primaryBundleOrigin(base, 'bnd-0123456789abcdef01234567')).toBe(
      'http://bnd-0123456789abcdef01234567.bundle.localhost:8080',
    );
    expect(() => parseBundleBaseOrigin('http://localhost:8080')).toThrowError(/DNS hostname/);
    expect(() => parseBundleBaseOrigin('https://127.0.0.1')).toThrowError(/DNS hostname/);
    expect(() => parseBundleBaseOrigin('https://bundles.example.com/path')).toThrowError(/origin/);
    expect(() => parseBundleBaseOrigin('https://user:pass@bundles.example.com')).toThrowError(
      /credentials/,
    );
    expect(() => parseBundleBaseOrigin('ftp://bundles.example.com')).toThrowError(/http or https/);
    expect(() =>
      validateBundleBaseOriginForMain('https://example.com', 'example.com'),
    ).toThrowError(/differ/);
    expect(() =>
      validateBundleBaseOriginForMain('https://example.com', 'app.example.com'),
    ).toThrowError(/parent/);
    expect(
      validateBundleBaseOriginForMain('https://bundle.example.com', 'example.com').hostname,
    ).toBe('bundle.example.com');

    expect(
      matchBundleHost('bnd-0123456789abcdef01234567.bundle.localhost:8080', 'bundle.localhost'),
    ).toBe('bnd-0123456789abcdef01234567');
    expect(matchBundleHost('a.b.bundle.localhost', 'bundle.localhost')).toBeNull();
    expect(matchBundleHost('bundle.localhost', 'bundle.localhost')).toBeNull();
    expect(
      matchBundleHost('bnd-0123456789abcdef01234567.bundle.localhost:8080', 'other.localhost'),
    ).toBeNull();
    expect(
      isBundleHostNamespace(
        'bnd-0123456789abcdef01234567.bundle.localhost:8080',
        'bundle.localhost',
      ),
    ).toBe(true);
    expect(isBundleHostNamespace('www.bundle.localhost:8080', 'bundle.localhost')).toBe(true);
    expect(isBundleHostNamespace('bundle.localhost:8080', 'bundle.localhost')).toBe(true);
    expect(isBundleHostNamespace('notbundle.localhost:8080', 'bundle.localhost')).toBe(false);
    expect(isBundleHostNamespace('app.example.com', 'bundle.example.com')).toBe(false);
  });
});

describe('app bundle static scan, CAS storage and verification', () => {
  it('scans deterministic manifests, stores content-addressed blobs and detects tampering', () => {
    const root = mkdtempSync(join(tmpdir(), 'ailora-bundle-static-'));
    try {
      const { sourceDir, stored } = makeBundleFixture(root);
      const scan = scanBundleDirectory(sourceDir);
      expect(scan.ok).toBe(true);
      expect(scan.manifest?.entry).toBe('index.html');
      expect(scan.manifest?.total_bytes).toBeGreaterThan(0);
      expect(scan.bundleId).toBe(bundleIdForManifest(scan.manifest!));
      expect(stored.storagePath).toBe(`bundles/${scan.bundleId}`);
      expect(existsSync(join(stored.bundleDirAbs, 'blobs', scan.files[0]!.sha256))).toBe(true);

      const verified = verifyStoredBundle(root, stored.storagePath, stored.manifestJson);
      expect(verified.ok).toBe(true);
      expect(verified.files).toHaveLength(3);

      const js = readStoredBundleFile(root, stored.storagePath, stored.manifest, 'assets/app.js');
      expect(js.mime_type).toContain('javascript');
      expect(js.bytes.toString('utf8')).toContain('export const answer');

      // Canonical manifest JSON ignores input file order of manifest entries.
      const reordered = {
        ...stored.manifest,
        files: [...stored.manifest.files].reverse(),
      };
      const parsed = parseBundleManifestJson(JSON.stringify(reordered));
      expect(parsed.ok).toBe(true);
      expect(bundleIdForManifest(parsed.manifest!)).toBe(stored.bundleId);

      // Tampered blob fails size/checksum verification and read integrity check.
      writeFileSync(
        join(stored.bundleDirAbs, 'blobs', scan.files[0]!.sha256),
        Buffer.from('tampered'),
      );
      const tampered = verifyStoredBundle(root, stored.storagePath, stored.manifestJson);
      expect(tampered.ok).toBe(false);
      expect(tampered.errors.join(' ')).toMatch(/size mismatch|checksum mismatch/);
      expect(() =>
        readStoredBundleFile(root, stored.storagePath, stored.manifest, scan.files[0]!.path),
      ).toThrowError();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('computes bundle ids with locale-independent codepoint path ordering', () => {
    const shaA = 'a'.repeat(64);
    const files = [
      { path: 'Z.html', bytes: 1, sha256: shaA },
      { path: 'index.html', bytes: 1, sha256: shaA },
      { path: 'a.html', bytes: 1, sha256: shaA },
      { path: '页面.html', bytes: 1, sha256: shaA },
      { path: 'é.html', bytes: 1, sha256: shaA },
    ];
    const manifest = BundleManifestSchema.parse({
      schema_version: 1,
      entry: 'index.html',
      files,
      total_bytes: files.length,
    });
    const reversed = BundleManifestSchema.parse({
      schema_version: 1,
      entry: 'index.html',
      files: [...files].reverse(),
      total_bytes: files.length,
    });
    expect(bundleIdForManifest(manifest)).toBe(bundleIdForManifest(reversed));
    const expectedCanonical = {
      schema_version: 1,
      entry: 'index.html',
      files: [...files].sort((left, right) =>
        left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
      ),
      total_bytes: files.length,
    };
    const expectedId = `bnd-${createHash('sha256')
      .update(JSON.stringify(expectedCanonical), 'utf8')
      .digest('hex')
      .slice(0, 24)}`;
    expect(bundleIdForManifest(manifest)).toBe(expectedId);
  });

  it('rejects missing entry, syntax errors, oversized files, unclean paths and symlinks', () => {
    const root = mkdtempSync(join(tmpdir(), 'ailora-bundle-invalid-'));
    try {
      const missingEntry = writeSourceTree(join(root, 'a'), { 'main.js': 'export const x = 1;\n' });
      expect(scanBundleDirectory(missingEntry).errors.join(' ')).toContain('index.html');

      const badSyntax = writeSourceTree(join(root, 'b'), {
        'index.html': '<!doctype html><script>const = ;</script>',
        'bad.mjs': 'export const = ;',
      });
      const syntaxScan = scanBundleDirectory(badSyntax);
      expect(syntaxScan.ok).toBe(false);
      expect(syntaxScan.errors.join(' ')).toContain('syntax error');

      const big = writeSourceTree(join(root, 'c'), {
        'index.html': '<!doctype html><p>ok</p>',
        'huge.bin': Buffer.alloc(APP_BUNDLE_MAX_FILE_BYTES + 1),
      });
      expect(scanBundleDirectory(big).errors.join(' ')).toContain('per-file limit');

      expect(BundleRelativePathSchema.safeParse('../escape.js').success).toBe(false);
      expect(BundleRelativePathSchema.safeParse('/abs.js').success).toBe(false);
      expect(BundleRelativePathSchema.safeParse('a/./b.js').success).toBe(false);
      expect(BundleRelativePathSchema.safeParse('bad\u0001.js').success).toBe(false);
      expect(PresentationSurfaceSchema.safeParse('micro_card').success).toBe(true);
      expect(PresentationSurfaceSchema.safeParse('other').success).toBe(false);

      const manifest = scanBundleDirectory(
        writeSourceTree(join(root, 'd'), {
          'index.html': '<!doctype html><p>ok</p>',
        }),
      ).manifest!;
      expect(
        BundleManifestSchema.safeParse({ ...manifest, total_bytes: manifest.total_bytes + 1 })
          .success,
      ).toBe(false);
      expect(
        BundleManifestSchema.safeParse({
          ...manifest,
          files: [...manifest.files, manifest.files[0]],
        }).success,
      ).toBe(false);
      expect(
        BundleManifestSchema.safeParse({
          ...manifest,
          files: manifest.files.map((file, index) =>
            index === 0 ? { ...file, mime_type: 'text/html\r\nX-Evil: 1' } : file,
          ),
        }).success,
      ).toBe(false);
      for (const badMime of [
        'text/html;\r\nX-Evil=1',
        'application/octet-stream;\r\nX-Evil=1',
        'text/html;\r\n X-Evil=1',
        'text/html;\tcharset=utf-8',
      ]) {
        expect(
          BundleManifestSchema.safeParse({
            ...manifest,
            files: manifest.files.map((file, index) =>
              index === 0 ? { ...file, mime_type: badMime } : file,
            ),
          }).success,
          badMime,
        ).toBe(false);
      }

      const symlinkSource = writeSourceTree(join(root, 'e'), {
        'index.html': '<!doctype html><p>ok</p>',
      });
      let created = false;
      try {
        symlinkSync(join(root, 'd', 'index.html'), join(symlinkSource, 'link.html'));
        created = true;
      } catch {
        created = false;
      }
      if (created) {
        expect(scanBundleDirectory(symlinkSource).errors.join(' ')).toContain('symbolic link');
        expect(readBundleFileNoFollow(join(symlinkSource, 'link.html')).ok).toBe(false);
        const outsideDir = join(root, 'outside-dir');
        mkdirSync(outsideDir, { recursive: true });
        writeFileSync(join(outsideDir, 'secret.js'), 'export const secret = 1;\n');
        let dirLinkCreated = false;
        try {
          symlinkSync(outsideDir, join(symlinkSource, 'linked-dir'), 'dir');
          dirLinkCreated = true;
        } catch {
          dirLinkCreated = false;
        }
        if (dirLinkCreated) {
          const linkedScan = scanBundleDirectory(symlinkSource);
          expect(linkedScan.ok).toBe(false);
          expect(linkedScan.errors.join(' ')).toContain('symbolic link');
          expect(linkedScan.files.some((file) => file.path.includes('secret.js'))).toBe(false);
        }
      } else if (process.platform !== 'win32') {
        throw new Error('Expected symlink creation to succeed on POSIX');
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects aggregate size overflow and deep directory trees before unbounded reads', () => {
    const root = mkdtempSync(join(tmpdir(), 'ailora-bundle-scan-limits-'));
    try {
      const perFile = Math.ceil((APP_BUNDLE_MAX_BYTES + 1) / 5);
      expect(perFile).toBeLessThan(APP_BUNDLE_MAX_FILE_BYTES);
      const overflow = writeSourceTree(join(root, 'overflow'), {
        'index.html': '<!doctype html><p>ok</p>',
        'a.bin': Buffer.alloc(perFile),
        'b.bin': Buffer.alloc(perFile),
        'c.bin': Buffer.alloc(perFile),
        'd.bin': Buffer.alloc(perFile),
        'e.bin': Buffer.alloc(perFile),
      });
      const overflowErrors = scanBundleDirectory(overflow).errors.join(' ');
      expect(overflowErrors).toContain('total limit');

      const deep = writeSourceTree(join(root, 'deep'), {
        'index.html': '<!doctype html><p>ok</p>',
      });
      let cursor = deep;
      for (let i = 0; i < 70; i += 1) {
        cursor = join(cursor, 'a');
        mkdirSync(cursor);
      }
      const deepErrors = scanBundleDirectory(deep).errors.join(' ');
      expect(deepErrors).toContain('depth exceeds');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('app bundle static CSP compatibility', () => {
  it('rejects inline scripts, parser bypass attributes, external assets and eval', () => {
    const root = mkdtempSync(join(tmpdir(), 'ailora-bundle-csp-'));
    try {
      const inline = writeSourceTree(join(root, 'inline'), {
        'index.html': '<!doctype html><script>console.log("inline")</script>',
      });
      expect(scanBundleDirectory(inline).errors.join(' ')).toContain(
        'inline executable script blocked by bundle CSP',
      );

      const bypass = writeSourceTree(join(root, 'bypass'), {
        'index.html':
          '<!doctype html><script data-type="text/plain" data-src="./safe.js">console.log("x")</script>',
        'safe.js': 'console.log("ok");\n',
      });
      expect(scanBundleDirectory(bypass).errors.join(' ')).toContain(
        'inline executable script blocked by bundle CSP',
      );

      const quotedBypass = writeSourceTree(join(root, 'quoted-bypass'), {
        'index.html': '<!doctype html><div title=">" onclick="alert(1)">quoted attr</div>',
      });
      expect(scanBundleDirectory(quotedBypass).errors.join(' ')).toContain(
        'inline event handler "onclick"',
      );

      const external = writeSourceTree(join(root, 'external'), {
        'index.html':
          '<!doctype html><script type="module" src="https://cdn.example.test/app.js"></script>',
      });
      expect(scanBundleDirectory(external).errors.join(' ')).toContain(
        'external script reference blocked by bundle CSP',
      );

      const missing = writeSourceTree(join(root, 'missing'), {
        'index.html': '<!doctype html><link rel="stylesheet" href="/assets/missing.css"><p>ok</p>',
      });
      expect(scanBundleDirectory(missing).errors.join(' ')).toContain(
        'missing bundled link reference',
      );

      const evalBundle = writeSourceTree(join(root, 'eval'), {
        'index.html': '<!doctype html><script type="module" src="./app.js"></script>',
        'app.js': 'export const run = () => eval("1 + 1");\n',
      });
      expect(scanBundleDirectory(evalBundle).errors.join(' ')).toContain(
        'eval(), Function(), or string timers are forbidden',
      );

      const valid = writeSourceTree(join(root, 'valid'), {
        'index.html':
          '<!doctype html><html><head><link rel="stylesheet" href="./app.css"></head><body><img src="./pixel.svg"><script type="module" src="./app.js"></script></body></html>',
        'app.css': 'body { background: url("./pixel.svg"); color: #111; }\n',
        'app.js': 'export const ok = 1;\n',
        'pixel.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
      });
      expect(scanBundleDirectory(valid).ok).toBe(true);
      expect(
        validateBundleSurfaceCompatibility([
          { path: 'index.html', bytes: Buffer.from('<!doctype html><p>ok</p>') },
        ]),
      ).toEqual([]);

      const manifest = scanBundleDirectory(
        writeSourceTree(join(root, 'entry'), {
          'index.html': '<!doctype html><p>ok</p>',
          'nested/index.html': '<!doctype html><p>nested</p>',
        }),
      ).manifest!;
      expect(
        BundleManifestSchema.safeParse({ ...manifest, entry: 'nested/index.html' }).success,
      ).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('redacts fallback capability tokens from request log paths', () => {
    expect(redactBundlePreviewPath('/bundle-preview')).toBe('/bundle-preview');
    expect(redactBundlePreviewPath('/bundle-preview/abc.def/index.html')).toBe(
      '/bundle-preview/[redacted]',
    );
    expect(redactBundlePreviewPath('/api/library')).toBe('/api/library');
  });
});

describe('bundle preview service (primary host + opaque fallback)', () => {
  it('rejects traversal and encoded path tricks strictly', () => {
    expect(decodeBundleRequestPath('')).toBe('');
    expect(decodeBundleRequestPath('/')).toBe('');
    expect(decodeBundleRequestPath('/assets/app.js')).toBe('assets/app.js');
    expect(decodeBundleRequestPath('/assets/a%20b.js')).toBe('assets/a b.js');
    for (const bad of [
      '/../secret',
      '/assets/../index.html',
      '/assets/./app.js',
      '/%2e%2e/secret',
      '/assets%2fapp.js',
      '/assets%5capp.js',
      '/assets//app.js',
      '/assets/app.js/',
      '/a%00b',
    ]) {
      expect(decodeBundleRequestPath(bad), bad).toBeNull();
    }
  });

  it('builds descriptors for auto, per_bundle, opaque_fallback and degrades auto without base', () => {
    const root = mkdtempSync(join(tmpdir(), 'ailora-bundle-preview-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const { stored } = makeBundleFixture(root);
      const itemId = insertBundleItem(db, { stored });
      const base = parseBundleBaseOrigin('http://bundle.localhost:8080');
      let nowMs = 1_700_000_000_000;

      const auto = new BundlePreviewService({
        db,
        dataDir: root,
        baseOrigin: base,
        mode: 'auto',
        secret: SECRET,
        now: () => nowMs,
      });
      expect(auto.info()).toEqual({
        mode: 'auto',
        primary_origin_template: 'http://<bundle-id>.bundle.localhost:8080',
        opaque_fallback_available: true,
      });
      const autoDescriptor = auto.buildDescriptor(itemId, 'http://localhost:3000');
      expect(autoDescriptor.mode).toBe('auto');
      expect(autoDescriptor.primary?.entry_url).toBe(
        `http://${stored.bundleId}.bundle.localhost:8080/index.html`,
      );
      expect(autoDescriptor.primary?.probe_url).toBe(
        `http://${stored.bundleId}.bundle.localhost:8080/__ailora_bundle_probe__`,
      );
      expect(autoDescriptor.primary?.sandbox).toBe('allow-scripts allow-same-origin');
      expect(autoDescriptor.fallback?.sandbox).toBe('allow-scripts');
      expect(autoDescriptor.fallback?.entry_url).toMatch(
        /^http:\/\/localhost:3000\/bundle-preview\/[^/]+\/index\.html$/,
      );

      const perBundle = new BundlePreviewService({
        db,
        dataDir: root,
        baseOrigin: base,
        mode: 'per_bundle',
        secret: SECRET,
        now: () => nowMs,
      });
      expect(perBundle.info().opaque_fallback_available).toBe(false);
      const perDescriptor = perBundle.buildDescriptor(itemId, 'http://localhost:3000');
      expect(perDescriptor.mode).toBe('per_bundle');
      expect(perDescriptor.primary?.probe_url).toBeUndefined();
      expect(perDescriptor.fallback).toBeUndefined();

      const forcedPerBundleWithoutBase = new BundlePreviewService({
        db,
        dataDir: root,
        mode: 'per_bundle',
        secret: SECRET,
        now: () => nowMs,
      });
      expect(() =>
        forcedPerBundleWithoutBase.buildDescriptor(itemId, 'http://localhost:3000'),
      ).toThrowError(/AILORA_BUNDLE_ORIGIN/);

      const explicitOpaque = new BundlePreviewService({
        db,
        dataDir: root,
        baseOrigin: base,
        mode: 'opaque_fallback',
        secret: SECRET,
        now: () => nowMs,
      });
      const opaqueDescriptor = explicitOpaque.buildDescriptor(itemId, 'http://localhost:3000');
      expect(opaqueDescriptor.mode).toBe('opaque_fallback');
      expect(opaqueDescriptor.primary).toBeUndefined();
      expect(opaqueDescriptor.fallback?.sandbox).toBe('allow-scripts');

      const degraded = new BundlePreviewService({
        db,
        dataDir: root,
        mode: 'auto',
        secret: SECRET,
        now: () => nowMs,
      });
      const degradedDescriptor = degraded.buildDescriptor(itemId, 'http://localhost:3000');
      expect(degradedDescriptor.mode).toBe('opaque_fallback');
      expect(degradedDescriptor.primary).toBeUndefined();
      expect(degradedDescriptor.fallback?.entry_url).toContain('/bundle-preview/');

      // Tokens expire after 24h.
      const tokenMatch = /\/bundle-preview\/([^/]+)\//.exec(opaqueDescriptor.fallback!.entry_url);
      expect(tokenMatch?.[1]).toBeTruthy();
      nowMs += 24 * 60 * 60 * 1000 + 1;
      const expired = explicitOpaque.handleFallbackRequest(
        requestContext(opaqueDescriptor.fallback!.entry_url),
        tokenMatch![1]!,
        new URL(opaqueDescriptor.fallback!.entry_url).pathname,
      );
      expect(expired.status).toBe(404);

      // Only active app_bundle rows are previewable.
      const deletedId = insertBundleItem(db, { id: 'lib_deleted', stored, deleted: true });
      expect(() => auto.buildDescriptor(deletedId, 'http://localhost:3000')).toThrowError();
      expect(() => auto.buildDescriptor('missing', 'http://localhost:3000')).toThrowError();
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('serves primary host as read-only, cookie-free, /api-free and frame-ancestor-scoped', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ailora-bundle-primary-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const { stored } = makeBundleFixture(root, {
        healthz: 'never-serve-this-healthz-file',
        api: 'api-path-must-not-be-served',
      });
      insertBundleItem(db, { stored });
      const service = new BundlePreviewService({
        db,
        dataDir: root,
        baseOrigin: parseBundleBaseOrigin('http://bundle.localhost:8080'),
        mode: 'per_bundle',
        secret: SECRET,
        configuredMainOrigin: 'https://app.ailora.example',
      });
      const host = `${stored.bundleId}.bundle.localhost:8080`;

      const probe = service.handleHostRequest(
        requestContext(`http://${host}/__ailora_bundle_probe__`, { headers: { host } }),
        stored.bundleId,
      );
      expect(probe.status).toBe(204);
      expect(probe.headers.get('access-control-allow-origin')).toBe('*');
      expect(probe.headers.get('x-ailora-bundle-probe')).toBe('1');
      expect(probe.headers.get('access-control-expose-headers')).toContain('x-ailora-bundle-probe');
      expect(probe.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
      expect(probe.headers.get('set-cookie')).toBeNull();
      expect(probe.headers.get('cache-control')).toBe('no-store');
      expect(probe.headers.get('content-security-policy')).toContain(
        'frame-ancestors https://app.ailora.example;',
      );

      const api = service.handleHostRequest(
        requestContext(`http://${host}/api/library`, { headers: { host } }),
        stored.bundleId,
      );
      expect(api.status).toBe(404);
      expect(api.headers.get('cache-control')).toBe('no-store');
      expect(api.headers.get('content-security-policy')).toContain(
        'frame-ancestors https://app.ailora.example;',
      );
      for (const reservedPath of [
        '/healthz',
        '/%68ealthz',
        '/api',
        '/api/state',
        '/%61pi',
        '/%61pi/state.json',
      ]) {
        const reserved = service.handleHostRequest(
          requestContext(`http://${host}${reservedPath}`, { headers: { host } }),
          stored.bundleId,
        );
        expect(reserved.status, reservedPath).toBe(404);
        expect(reserved.headers.get('cache-control'), reservedPath).toBe('no-store');
        expect(reserved.headers.get('content-security-policy'), reservedPath).toContain(
          'frame-ancestors https://app.ailora.example;',
        );
        const reservedBody = await reserved.text();
        expect(reservedBody, reservedPath).not.toContain('api-path-must-not-be-served');
        expect(reservedBody, reservedPath).not.toContain('never-serve-this-healthz-file');
      }

      const entry = service.handleHostRequest(
        requestContext(`http://${host}/index.html`, {
          headers: { host, cookie: 'ailora_session=abc' },
        }),
        stored.bundleId,
      );
      expect(entry.status).toBe(200);
      expect(entry.headers.get('content-security-policy')).toContain(
        'frame-ancestors https://app.ailora.example;',
      );
      expect(entry.headers.get('access-control-allow-origin')).toBeNull();
      expect(entry.headers.get('set-cookie')).toBeNull();
      expect(entry.headers.get('cross-origin-resource-policy')).toBe('same-origin');
      expect(entry.headers.get('cache-control')).toBe('no-cache');
      const etag = entry.headers.get('etag');
      expect(etag).toMatch(/^"[a-f0-9]{64}"$/);

      const notModified = service.handleHostRequest(
        requestContext(`http://${host}/index.html`, {
          headers: { host, 'if-none-match': etag! },
        }),
        stored.bundleId,
      );
      expect(notModified.status).toBe(304);
      expect(notModified.headers.get('etag')).toBe(etag);
      expect(notModified.headers.get('content-security-policy')).toContain(
        'frame-ancestors https://app.ailora.example;',
      );
      expect(notModified.headers.get('x-content-type-options')).toBe('nosniff');
      expect(notModified.headers.get('cache-control')).toBe('no-cache');

      const asset = service.handleHostRequest(
        requestContext(`http://${host}/assets/app.js`, { headers: { host } }),
        stored.bundleId,
      );
      expect(asset.status).toBe(200);
      expect(asset.headers.get('content-type')).toContain('javascript');
      expect(asset.headers.get('cache-control')).toContain('immutable');

      const head = service.handleHostRequest(
        requestContext(`http://${host}/assets/app.js`, { method: 'HEAD', headers: { host } }),
        stored.bundleId,
      );
      expect(head.status).toBe(200);
      expect(head.body).toBeNull();
      expect(head.headers.get('content-length')).toBeTruthy();

      const method = service.handleHostRequest(
        requestContext(`http://${host}/index.html`, { method: 'POST', headers: { host } }),
        stored.bundleId,
      );
      expect(method.status).toBe(405);
      expect(method.headers.get('allow')).toBe('GET, HEAD');
      expect(method.headers.get('cache-control')).toBe('no-store');
      expect(method.headers.get('content-security-policy')).toContain(
        'frame-ancestors https://app.ailora.example;',
      );

      const traversal = service.handleHostRequest(
        requestContext(`http://${host}/%2e%2e/secret.js`, { headers: { host } }),
        stored.bundleId,
      );
      expect(traversal.status).toBe(404);
      expect(traversal.headers.get('cache-control')).toBe('no-store');
      expect(traversal.headers.get('content-security-policy')).toContain(
        'frame-ancestors https://app.ailora.example;',
      );
      // WHATWG URL normalization collapses encoded dot segments; it may resolve to the
      // in-bundle entry but can never escape the bundle namespace.
      const normalizedRoot = service.handleHostRequest(
        requestContext(`http://${host}/%2e%2e/index.html`, { headers: { host } }),
        stored.bundleId,
      );
      expect(normalizedRoot.status).toBe(200);

      const unknown = service.handleHostRequest(
        requestContext('http://bnd-ffffffffffffffffffffffff.bundle.localhost:8080/index.html'),
        'bnd-ffffffffffffffffffffffff',
      );
      expect(unknown.status).toBe(404);
      expect(unknown.headers.get('cache-control')).toBe('no-store');
      expect(unknown.headers.get('content-security-policy')).toContain(
        'frame-ancestors https://app.ailora.example;',
      );
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('serves opaque fallback with token-scoped CSP, root-asset rewrite, shim and no cookies', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ailora-bundle-opaque-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const { stored } = makeBundleFixture(root);
      insertBundleItem(db, { stored });
      const service = new BundlePreviewService({
        db,
        dataDir: root,
        mode: 'opaque_fallback',
        secret: SECRET,
        configuredMainOrigin: 'http://localhost:3000',
      });
      const descriptor = service.buildDescriptor('lib_bundle_1', 'http://localhost:3000');
      const entryUrl = descriptor.fallback!.entry_url;
      const parsed = new URL(entryUrl);
      const token = parsed.pathname.split('/')[2]!;
      const prefix = `/bundle-preview/${token}/`;

      const entry = service.handleFallbackRequest(
        requestContext(entryUrl, { headers: { cookie: 'ailora_session=abc' } }),
        token,
        parsed.pathname,
      );
      expect(entry.status).toBe(200);
      const html = await entry.text();
      expect(html).toContain(`<script src="${prefix}${BUNDLE_OPAQUE_SHIM_FILENAME}"></script>`);
      expect(html).toContain(`href="${prefix}assets/app.css"`);
      expect(html).toContain(`src="${prefix}assets/app.js"`);
      expect(entry.headers.get('set-cookie')).toBeNull();
      expect(entry.headers.get('access-control-allow-origin')).toBe('*');
      expect(entry.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
      const csp = entry.headers.get('content-security-policy') ?? '';
      expect(csp).toContain('sandbox allow-scripts;');
      expect(csp).toContain(`connect-src http://localhost:3000${prefix};`);
      expect(csp).toContain(`script-src http://localhost:3000${prefix} 'wasm-unsafe-eval';`);
      expect(csp).toContain('frame-ancestors http://localhost:3000;');

      const shim = service.handleFallbackRequest(
        requestContext(`http://localhost:3000${prefix}${BUNDLE_OPAQUE_SHIM_FILENAME}`),
        token,
        `${prefix}${BUNDLE_OPAQUE_SHIM_FILENAME}`,
      );
      expect(shim.status).toBe(200);
      expect(shim.headers.get('cache-control')).toBe('no-store');
      expect(await shim.text()).toBe(BUNDLE_OPAQUE_SHIM_SCRIPT);

      const asset = service.handleFallbackRequest(
        requestContext(`http://localhost:3000${prefix}assets/app.js`),
        token,
        `${prefix}assets/app.js`,
      );
      expect(asset.status).toBe(200);
      expect(asset.headers.get('content-type')).toContain('javascript');
      expect(asset.headers.get('content-security-policy')).toContain(
        `connect-src http://localhost:3000${prefix};`,
      );

      // Secondary HTML pages and other document-capable files keep the same token-scoped
      // CSP, rewrite/shim, and no-store caching rules as the entry document.
      const multiSource = writeSourceTree(join(root, 'multi-src'), {
        'index.html':
          '<!doctype html><html><head><link rel="stylesheet" href="/assets/app.css"></head><body><a href="./page2.html">next</a><img src="./image.svg"><script type="module" src="/assets/app.js"></script></body></html>',
        'page2.html':
          '<!doctype html><html><head><link rel="stylesheet" href="/assets/app.css"></head><body><script type="module" src="/assets/app.js"></script></body></html>',
        'pages/about.html':
          '<!doctype html><html><head><link rel="stylesheet" href="/assets/app.css"></head><body><script type="module" src="/assets/app.js"></script></body></html>',
        'assets/app.js': 'export const page = 2;\n',
        'assets/app.css': 'body { color: #222; background-image: url(/assets/bg.svg); }',
        'assets/bg.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
        'unquoted.html':
          '<!doctype html><html><body><img srcset="/image.svg 1x, /assets/bg.svg 2x"><script src=/assets/app.js></script></body></html>',
        healthz: 'healthz-path-must-not-be-served',
        'image.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
        api: 'api-path-must-not-be-served',
      });
      const multiStored = storeBundleDirectory(root, multiSource);
      insertBundleItem(db, { id: 'lib_bundle_multi', stored: multiStored });
      const multiDescriptor = service.buildDescriptor('lib_bundle_multi', 'http://localhost:3000');
      const multiUrl = new URL(multiDescriptor.fallback!.entry_url);
      const multiToken = multiUrl.pathname.split('/')[2]!;
      const multiPrefix = `/bundle-preview/${multiToken}/`;
      const secondPage = service.handleFallbackRequest(
        requestContext(`http://localhost:3000${multiPrefix}page2.html`),
        multiToken,
        `${multiPrefix}page2.html`,
      );
      expect(secondPage.status).toBe(200);
      const secondHtml = await secondPage.text();
      expect(secondHtml).toContain(`src="${multiPrefix}assets/app.js"`);
      expect(secondHtml).toContain(
        `<script src="${multiPrefix}${BUNDLE_OPAQUE_SHIM_FILENAME}"></script>`,
      );
      expect(secondPage.headers.get('content-security-policy')).toContain(
        `connect-src http://localhost:3000${multiPrefix};`,
      );
      expect(secondPage.headers.get('cache-control')).toBe('no-store');
      const nestedPage = service.handleFallbackRequest(
        requestContext(`http://localhost:3000${multiPrefix}pages/about.html`),
        multiToken,
        `${multiPrefix}pages/about.html`,
      );
      expect(nestedPage.status).toBe(200);
      const nestedHtml = await nestedPage.text();
      expect(nestedHtml).toContain(`href="${multiPrefix}assets/app.css"`);
      expect(nestedHtml).toContain(`src="${multiPrefix}assets/app.js"`);
      // Nested HTML must reference the root token shim, not pages/__ailora_storage_shim.js.
      expect(nestedHtml).toContain(
        `<script src="${multiPrefix}${BUNDLE_OPAQUE_SHIM_FILENAME}"></script>`,
      );
      expect(nestedHtml).not.toContain(`pages/${BUNDLE_OPAQUE_SHIM_FILENAME}`);
      expect(nestedPage.headers.get('content-security-policy')).toContain(
        `connect-src http://localhost:3000${multiPrefix};`,
      );
      expect(nestedPage.headers.get('cache-control')).toBe('no-store');
      const svgDoc = service.handleFallbackRequest(
        requestContext(`http://localhost:3000${multiPrefix}image.svg`),
        multiToken,
        `${multiPrefix}image.svg`,
      );
      expect(svgDoc.status).toBe(200);
      expect(svgDoc.headers.get('content-security-policy')).toContain(
        `connect-src http://localhost:3000${multiPrefix};`,
      );
      expect(svgDoc.headers.get('cache-control')).toBe('no-store');
      const cssAsset = service.handleFallbackRequest(
        requestContext(`http://localhost:3000${multiPrefix}assets/app.css`),
        multiToken,
        `${multiPrefix}assets/app.css`,
      );
      expect(cssAsset.status).toBe(200);
      expect(await cssAsset.text()).toContain(`url(${multiPrefix}assets/bg.svg)`);
      expect(cssAsset.headers.get('cache-control')).toBe('no-store');
      const unquotedPage = service.handleFallbackRequest(
        requestContext(`http://localhost:3000${multiPrefix}unquoted.html`),
        multiToken,
        `${multiPrefix}unquoted.html`,
      );
      expect(unquotedPage.status).toBe(200);
      const unquotedHtml = await unquotedPage.text();
      expect(unquotedHtml).toContain(
        `srcset="${multiPrefix}image.svg 1x, ${multiPrefix}assets/bg.svg 2x"`,
      );
      expect(unquotedHtml).toContain(`<script src=${multiPrefix}assets/app.js></script>`);
      const secondEtag = secondPage.headers.get('etag');
      expect(secondEtag).toBeTruthy();
      const second304 = service.handleFallbackRequest(
        requestContext(`http://localhost:3000${multiPrefix}page2.html`, {
          headers: { 'if-none-match': secondEtag! },
        }),
        multiToken,
        `${multiPrefix}page2.html`,
      );
      expect(second304.status).toBe(304);
      expect(second304.headers.get('cache-control')).toBe('no-store');
      expect(second304.headers.get('content-security-policy')).toContain(
        `connect-src http://localhost:3000${multiPrefix};`,
      );
      const missingAsset = service.handleFallbackRequest(
        requestContext(`http://localhost:3000${multiPrefix}missing.js`),
        multiToken,
        `${multiPrefix}missing.js`,
      );
      expect(missingAsset.status).toBe(404);
      expect(missingAsset.headers.get('cache-control')).toBe('no-store');
      expect(missingAsset.headers.get('content-security-policy')).toContain(
        `connect-src http://localhost:3000${multiPrefix};`,
      );
      for (const reservedPath of ['api', 'api/state.json', '%61pi', 'healthz', '%68ealthz']) {
        const reserved = service.handleFallbackRequest(
          requestContext(`http://localhost:3000${multiPrefix}${reservedPath}`),
          multiToken,
          `${multiPrefix}${reservedPath}`,
        );
        expect(reserved.status, reservedPath).toBe(404);
        expect(reserved.headers.get('cache-control'), reservedPath).toBe('no-store');
        expect(reserved.headers.get('content-security-policy'), reservedPath).toContain(
          `connect-src http://localhost:3000${multiPrefix};`,
        );
        const reservedBody = await reserved.text();
        expect(reservedBody, reservedPath).not.toContain('api-path-must-not-be-served');
        expect(reservedBody, reservedPath).not.toContain('healthz-path-must-not-be-served');
      }

      // Tampered token or mismatched path prefix is rejected.
      const tampered = `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`;
      const tamperedRes = service.handleFallbackRequest(
        requestContext(`http://localhost:3000/bundle-preview/${tampered}/index.html`),
        tampered,
        `/bundle-preview/${tampered}/index.html`,
      );
      expect(tamperedRes.status).toBe(404);
      expect(tamperedRes.headers.get('cache-control')).toBe('no-store');
      expect(tamperedRes.headers.get('content-security-policy')).toContain(
        `connect-src http://localhost:3000/bundle-preview/${tampered}/;`,
      );
      const traversalRes = service.handleFallbackRequest(
        requestContext(`http://localhost:3000${prefix}%2e%2e/index.html`),
        token,
        `${prefix}%2e%2e/index.html`,
      );
      expect(traversalRes.status).toBe(404);
      expect(traversalRes.headers.get('cache-control')).toBe('no-store');
      expect(traversalRes.headers.get('content-security-policy')).toContain(
        `connect-src http://localhost:3000${prefix};`,
      );
      const methodRes = service.handleFallbackRequest(
        requestContext(entryUrl, { method: 'POST' }),
        token,
        parsed.pathname,
      );
      expect(methodRes.status).toBe(405);
      expect(methodRes.headers.get('allow')).toBe('GET, HEAD');
      expect(methodRes.headers.get('cache-control')).toBe('no-store');
      expect(methodRes.headers.get('content-security-policy')).toContain(
        `connect-src http://localhost:3000${prefix};`,
      );

      // Catch-all fallback misses never embed unvalidated path input in CSP headers.
      const missRoot = service.handleFallbackMiss(
        requestContext('http://localhost:3000/bundle-preview'),
        '/bundle-preview',
      );
      expect(missRoot.status).toBe(404);
      expect(missRoot.headers.get('cache-control')).toBe('no-store');
      expect(missRoot.headers.get('content-security-policy')).toContain(
        'connect-src http://localhost:3000/bundle-preview/__invalid__/;',
      );
      const missMalformed = service.handleFallbackMiss(
        requestContext('http://localhost:3000/bundle-preview/bad;token/x'),
        '/bundle-preview/bad;token/x',
      );
      expect(missMalformed.status).toBe(404);
      expect(missMalformed.headers.get('cache-control')).toBe('no-store');
      expect(missMalformed.headers.get('content-security-policy')).toContain(
        'connect-src http://localhost:3000/bundle-preview/__invalid__/;',
      );
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('bundle publication bridge and deterministic acceptance', () => {
  it('persists app_bundle library rows and board configuration through the SQLite desk bridge', () => {
    const root = mkdtempSync(join(tmpdir(), 'ailora-bundle-bridge-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const { stored } = makeBundleFixture(root);
      const bridge = createSqliteFallbackDeskBridge(db, root, () => undefined);

      const micro = bridge.publishBoard({
        title: 'Inline Micro',
        summary: 'micro',
        appMode: 'interactive',
        html: '<!doctype html><button>Hi</button>',
      });
      const microRow = db
        .prepare(
          'SELECT presentation_surface, bundle_manifest_json FROM library_items WHERE id = ?',
        )
        .get(micro.libraryItemId) as { presentation_surface: string; bundle_manifest_json: string };
      expect(microRow).toEqual({ presentation_surface: 'micro_card', bundle_manifest_json: '{}' });
      expect(existsSync(join(root, 'library', `${micro.boardId}.html`))).toBe(true);

      const published = bridge.publishBoard({
        title: 'Bundle App',
        summary: 'bundle',
        appMode: 'interactive',
        presentationSurface: 'app_bundle',
        html: '',
        bundleStoragePath: stored.storagePath,
        bundleManifestJson: stored.manifestJson,
      });
      const row = db
        .prepare(
          `SELECT artifact_kind, mime_type, storage_path, bytes, presentation_surface, bundle_manifest_json
           FROM library_items WHERE id = ?`,
        )
        .get(published.libraryItemId) as {
        artifact_kind: string;
        mime_type: string;
        storage_path: string;
        bytes: number;
        presentation_surface: string;
        bundle_manifest_json: string;
      };
      expect(row.artifact_kind).toBe('html_preview');
      expect(row.mime_type).toBe('text/html');
      expect(row.storage_path).toBe(stored.storagePath);
      expect(row.bytes).toBe(stored.manifest.total_bytes);
      expect(row.presentation_surface).toBe('app_bundle');
      expect(verifyStoredBundle(root, row.storage_path, row.bundle_manifest_json).ok).toBe(true);

      const boardRow = db
        .prepare('SELECT config_json FROM boards WHERE id = ?')
        .get(published.boardId) as { config_json: string };
      const boardConfig = JSON.parse(boardRow.config_json) as Record<string, unknown>;
      expect(boardConfig).toMatchObject({
        presentation_surface: 'app_bundle',
        bundle_id: stored.bundleId,
        entry_path: 'index.html',
      });
      expect(boardConfig['html']).toBeUndefined();

      // Bundle metadata must fail closed if the manifest does not match stored blobs/rows.
      expect(() =>
        bridge.publishBoard({
          title: 'Broken Bundle',
          summary: 'broken',
          appMode: 'interactive',
          presentationSurface: 'app_bundle',
          html: '',
          bundleStoragePath: stored.storagePath,
          bundleManifestJson: '{}',
        }),
      ).toThrowError(/Invalid app bundle/);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('runs deterministic web checks for app_bundle targets and delegates browser smoke to verifyBundle', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ailora-bundle-accept-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      void db;
      runMigrations(db);
      const { stored } = makeBundleFixture(root);
      const verifyBundle = vi.fn(async () => ({
        ok: true,
        verifiable: true,
        errors: [],
        warnings: [],
        smoke_tested_in_browser: true,
        interactive_count: 1,
      }));
      const verifyHtml = vi.fn(async () => {
        throw new Error('verifyHtml must not be used for app_bundle');
      });
      const target = {
        title: 'Bundle App',
        kind: 'static_html',
        storagePath: stored.storagePath,
        presentationSurface: 'app_bundle' as const,
        bundleManifestJson: stored.manifestJson,
      };
      const passed = await runDeterministicAcceptance({
        runId: 'run_bundle_accept',
        dataDir: root,
        targets: [target],
        browserPort: { verifyBundle, verifyHtml },
      });
      expect(passed.passed).toBe(true);
      expect(passed.status).toBe('passed');
      expect(verifyBundle).toHaveBeenCalledTimes(1);
      expect(verifyHtml).not.toHaveBeenCalled();
      expect(passed.checks.map((check) => check.check_id)).toEqual(
        expect.arrayContaining([
          'web.file_exists_readable',
          'web.size_within_limit',
          'web.syntax_parse',
          'web.static_self_contained_csp',
          'web.browser_render_smoke',
        ]),
      );
      expect(
        passed.checks.find((check) => check.check_id === 'web.syntax_parse')?.summary_ref,
      ).toBe('bundle_static_syntax_ok');
      expect(
        passed.checks.find((check) => check.check_id === 'web.static_self_contained_csp')
          ?.summary_ref,
      ).toBe('bundle_surface_compatible');
      expect(
        passed.checks.find((check) => check.check_id === 'web.browser_render_smoke'),
      ).toMatchObject({ status: 'passed', smoke_tested_in_browser: true });

      // Browser failure surfaces honestly and never silently passes.
      const failingBrowser = await runDeterministicAcceptance({
        runId: 'run_bundle_accept_fail',
        dataDir: root,
        targets: [target],
        browserPort: {
          verifyBundle: async () => ({
            ok: false,
            verifiable: true,
            errors: ['Uncaught page error: boom'],
            warnings: [],
            smoke_tested_in_browser: true,
            interactive_count: 0,
          }),
        },
      });
      expect(failingBrowser.passed).toBe(false);
      expect(failingBrowser.status).toBe('failed');
      expect(
        failingBrowser.checks.find((check) => check.check_id === 'web.browser_render_smoke')
          ?.summary_ref,
      ).toContain('boom');

      // Tampered stored blob fails static checks before any browser call.
      writeFileSync(join(stored.bundleDirAbs, 'blobs', stored.files[0]!.sha256), Buffer.from('x'));
      const tamperedBundle = vi.fn(async () => ({
        ok: true,
        verifiable: true,
        errors: [],
        warnings: [],
        smoke_tested_in_browser: true,
        interactive_count: 1,
      }));
      const tampered = await runDeterministicAcceptance({
        runId: 'run_bundle_accept_tamper',
        dataDir: root,
        targets: [target],
        browserPort: { verifyBundle: tamperedBundle },
      });
      expect(tampered.passed).toBe(false);
      expect(tamperedBundle).not.toHaveBeenCalled();

      // Smoke-only criteria must still fail on manifest/blob verification before browser launch.
      const smokeOnlyBundle = vi.fn(async () => ({
        ok: true,
        verifiable: true,
        errors: [],
        warnings: [],
        smoke_tested_in_browser: true,
        interactive_count: 1,
      }));
      const smokeOnlyTampered = await runDeterministicAcceptance({
        runId: 'run_bundle_accept_smoke_only_tamper',
        dataDir: root,
        targets: [target],
        checkCriteria: [{ check_id: 'web.browser_render_smoke' }],
        browserPort: { verifyBundle: smokeOnlyBundle },
      });
      expect(smokeOnlyTampered.passed).toBe(false);
      expect(smokeOnlyBundle).not.toHaveBeenCalled();
      expect(
        smokeOnlyTampered.checks.find((check) => check.check_id === 'web.browser_render_smoke'),
      ).toMatchObject({
        status: 'failed',
        summary_ref: 'browser_smoke_not_run_static_checks_failed',
        smoke_tested_in_browser: false,
      });
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('bundle cleanup and backup/restore', () => {
  it('keeps shared bundle directories until the last referencing row is deleted', () => {
    const root = mkdtempSync(join(tmpdir(), 'ailora-bundle-cleanup-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const { stored } = makeBundleFixture(root);
      insertBundleItem(db, { id: 'lib_a', stored });
      insertBundleItem(db, { id: 'lib_b', stored });

      db.prepare('DELETE FROM library_items WHERE id = ?').run('lib_a');
      purgeUnreferencedLibraryPaths(db, root, [stored.storagePath]);
      expect(existsSync(stored.bundleDirAbs)).toBe(true);
      purgeUnreferencedLibraryStoragePath(db, root, stored.storagePath);
      expect(existsSync(stored.bundleDirAbs)).toBe(true);

      db.prepare('DELETE FROM library_items WHERE id = ?').run('lib_b');
      purgeUnreferencedLibraryPaths(db, root, [stored.storagePath]);
      expect(existsSync(stored.bundleDirAbs)).toBe(false);
      purgeUnreferencedLibraryStoragePath(db, root, stored.storagePath);
      expect(existsSync(stored.bundleDirAbs)).toBe(false);

      mkdirSync(join(root, 'library'), { recursive: true });
      const legacyFile = join(root, 'library', 'old-board.html');
      writeFileSync(legacyFile, '<p>old</p>');
      purgeUnreferencedLibraryStoragePath(db, root, 'library/old-board.html');
      expect(existsSync(legacyFile)).toBe(false);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('exports bundle blobs, validates restore checksums/dry-run, and rejects tampered archives', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ailora-bundle-backup-'));
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const badTargetDir = join(root, 'bad-target');
    mkdirSync(sourceDir, { recursive: true });
    mkdirSync(targetDir, { recursive: true });
    mkdirSync(badTargetDir, { recursive: true });
    const sourceDb = openAiloraDatabase({ dbPath: ':memory:' });
    const targetDb = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(sourceDb);
      runMigrations(targetDb);
      const { stored } = makeBundleFixture(sourceDir);
      insertBundleItem(sourceDb, { stored });

      const exported = exportBackupZip(sourceDb, sourceDir, ['library_files']);
      expect(exported.manifest['counts']).toMatchObject({
        library_items: 1,
        library_bundle_files: 3,
      });

      const dry = await planAndRestoreBackup(
        targetDb,
        targetDir,
        { format: 'zip', zipBuffer: exported.buffer },
        true,
      );
      expect(dry.ok).toBe(true);
      expect(dry.dry_run).toBe(true);
      expect(existsSync(join(targetDir, stored.storagePath))).toBe(false);

      const restored = await planAndRestoreBackup(
        targetDb,
        targetDir,
        { format: 'zip', zipBuffer: exported.buffer },
        false,
      );
      expect(restored.ok).toBe(true);
      const row = targetDb
        .prepare(
          'SELECT presentation_surface, storage_path, bundle_manifest_json FROM library_items WHERE id = ?',
        )
        .get('lib_bundle_1') as {
        presentation_surface: string;
        storage_path: string;
        bundle_manifest_json: string;
      };
      expect(row.presentation_surface).toBe('app_bundle');
      expect(row.storage_path).toBe(stored.storagePath);
      expect(verifyStoredBundle(targetDir, row.storage_path, row.bundle_manifest_json).ok).toBe(
        true,
      );

      // Tamper one blob byte inside the packaged zip; restore must fail closed before writing.
      const entries = readZipArchive(exported.buffer).map((entry) => {
        if (!entry.path.startsWith('files/bundles/')) return entry;
        const copy = Buffer.from(entry.data);
        copy[0] = (copy[0] ?? 0) ^ 0xff;
        return { path: entry.path, data: copy };
      });
      const tamperedZip = createZipArchive(entries);
      await expect(
        planAndRestoreBackup(
          targetDb,
          badTargetDir,
          { format: 'zip', zipBuffer: tamperedZip },
          false,
        ),
      ).rejects.toMatchObject({ code: 'ERR_VALIDATION' });
      expect(existsSync(join(badTargetDir, 'bundles'))).toBe(false);
      expect(
        (
          targetDb
            .prepare("SELECT COUNT(*) AS cnt FROM library_items WHERE id = 'lib_bundle_1'")
            .get() as { cnt: number }
        ).cnt,
      ).toBe(1);
    } finally {
      sourceDb.close();
      targetDb.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects a checksum-valid restored bundle that violates static or surface compatibility', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ailora-bundle-restore-static-'));
    const targetDir = join(root, 'target');
    mkdirSync(targetDir, { recursive: true });
    const targetDb = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(targetDb);
      const html = Buffer.from(
        '<!doctype html><html><body><script>alert(1)</script></body></html>',
        'utf8',
      );
      const sha256 = createHash('sha256').update(html).digest('hex');
      const parsedManifest = parseBundleManifestJson(
        JSON.stringify({
          schema_version: 1,
          entry: 'index.html',
          files: [{ path: 'index.html', bytes: html.byteLength, sha256, mime_type: 'text/html' }],
          total_bytes: html.byteLength,
        }),
      );
      expect(parsedManifest.ok).toBe(true);
      const manifest = parsedManifest.manifest!;
      const manifestJson = JSON.stringify(manifest);
      const storagePath = `bundles/${bundleIdForManifest(manifest)}`;
      const snapshot = {
        library_files: {
          library_items: [
            {
              id: 'lib_bad_static',
              title: 'Bad Bundle',
              artifact_kind: 'html_preview',
              mime_type: 'text/html',
              content_hash: createHash('sha256').update(manifestJson, 'utf8').digest('hex'),
              storage_path: storagePath,
              bytes: manifest.total_bytes,
              tags_json: '["board"]',
              created_at: '2026-12-20T00:00:00.000Z',
              presentation_surface: 'app_bundle',
              bundle_manifest_json: manifestJson,
            },
          ],
        },
      };
      const zip = createZipArchive([
        { path: 'snapshot.json', data: JSON.stringify(snapshot, null, 2) },
        { path: `files/${storagePath}/blobs/${sha256}`, data: html },
      ]);
      await expect(
        planAndRestoreBackup(targetDb, targetDir, { format: 'zip', zipBuffer: zip }, false),
      ).rejects.toMatchObject({
        code: 'ERR_VALIDATION',
        message: expect.stringContaining('failed static/surface validation'),
      });
      expect(existsSync(join(targetDir, 'bundles'))).toBe(false);
    } finally {
      targetDb.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
