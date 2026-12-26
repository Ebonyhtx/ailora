import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { ApprovalGate } from '../approval/index.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import {
  AuthAndPairingService,
  MainTurnRouter,
  RealtimeWsHub,
  createInteractionApp,
} from '../interaction/index.js';
import { ModelGateway } from '../llm/index.js';
import { RunStore } from '../orchestrator/index.js';
import { AttentionGate, IdentityAndMarkdownProjector, MemorySteward } from '../steward/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';

function createStaticServedApp(opts?: { staticDirTransform?: (dir: string) => string }) {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-static-'));
  const staticDir = join(dir, 'public');
  mkdirSync(join(staticDir, 'assets'), { recursive: true });
  const largeHtml = `<!doctype html><html><body>Ailora<!-- ${'pad-'.repeat(400)} --></body></html>`;
  writeFileSync(join(staticDir, 'index.html'), largeHtml);
  writeFileSync(join(staticDir, 'sw.js'), 'self.addEventListener("fetch", () => {});');
  writeFileSync(join(staticDir, 'assets', 'main.js'), 'console.log("ailora");');
  const largeBundle = `export const payload = ${JSON.stringify('ailora-bundle-chunk-'.repeat(400))};\n`;
  writeFileSync(join(staticDir, 'assets', 'large.js'), largeBundle);
  const incompressibleJs = randomBytes(2048);
  writeFileSync(join(staticDir, 'assets', 'incompressible.js'), incompressibleJs);
  const pngBytes = Buffer.alloc(4096, 0x89);
  writeFileSync(join(staticDir, 'assets', 'icon.png'), pngBytes);
  writeFileSync(join(dir, 'secret.txt'), 'TOP_SECRET');
  symlinkSync(
    dir,
    join(staticDir, 'assets', 'escape-dir'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const configuredStaticDir = opts?.staticDirTransform
    ? opts.staticDirTransform(staticDir)
    : staticDir;

  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const redactor = new SecretRedactor();
  const vault = new SealedVault(join(dir, 'vault.enc'), redactor);
  vault.create('static-test-master-key');

  const gateway = new ModelGateway({
    db,
    vault,
    catalog: {
      balanced: [
        {
          provider: 'openai',
          modelId: 'm',
          credentialHandle: 'cred://openai',
          inputCostPer1M: 0,
          outputCostPer1M: 0,
        },
      ],
    },
    resolveLanguageModel: () =>
      new MockLanguageModelV4({
        doGenerate: async () => ({
          content: [{ type: 'text', text: '[]' }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 1, text: 1, reasoning: 0 },
          },
          warnings: [],
        }),
        doStream: async () => ({
          stream: simulateReadableStream({ chunks: [] }),
        }),
      }),
  });

  const wsHub = new RealtimeWsHub(db);
  const steward = new MemorySteward(db, gateway);
  const runStore = new RunStore(db);
  const { app } = createInteractionApp({
    db,
    auth: new AuthAndPairingService(db),
    wsHub,
    router: new MainTurnRouter(db, runStore, steward, gateway, wsHub),
    runStore,
    approvalGate: new ApprovalGate(db),
    steward,
    projector: new IdentityAndMarkdownProjector(db, steward),
    attentionGate: new AttentionGate(db),
    gateway,
    staticDir: configuredStaticDir,
  });

  return {
    app,
    dir,
    staticDir,
    largeHtml,
    largeBundle,
    incompressibleJs,
    pngBytes,
    cleanup() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('Interaction app static PWA serving & security headers', () => {
  it('serves index.html, immutable assets, SPA fallback, 404 missing files, and traversal defense', async () => {
    const ctx = createStaticServedApp();
    try {
      const homeRes = await ctx.app.request('/');
      expect(homeRes.status).toBe(200);
      expect(await homeRes.text()).toContain('Ailora');
      expect(homeRes.headers.get('cache-control')).toContain('no-cache');
      expect(homeRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(homeRes.headers.get('x-frame-options')).toBe('DENY');
      expect(homeRes.headers.get('cross-origin-opener-policy')).toBe('same-origin-allow-popups');

      const assetRes = await ctx.app.request('/assets/main.js');
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get('content-type')).toContain('text/javascript');
      expect(assetRes.headers.get('cache-control')).toContain('immutable');

      const spaRes = await ctx.app.request('/threads/branch-1');
      expect(spaRes.status).toBe(200);
      expect(await spaRes.text()).toContain('Ailora');

      const missingAsset = await ctx.app.request('/assets/nonexistent.js');
      expect(missingAsset.status).toBe(404);

      const traversalRes = await ctx.app.request('/..%2Fsecret.txt');
      expect([403, 404]).toContain(traversalRes.status);

      const healthRes = await ctx.app.request('/healthz');
      expect(healthRes.status).toBe(200);
      const healthBody = (await healthRes.json()) as { ok: boolean };
      expect(healthBody.ok).toBe(true);
    } finally {
      ctx.cleanup();
    }
  });

  it('negotiates Brotli and Gzip compression for compressible static assets with Vary and safe q-value handling', async () => {
    const ctx = createStaticServedApp();
    try {
      // Prefers Brotli when both br and gzip are equally acceptable (standard browser header).
      const brRes = await ctx.app.request('/assets/large.js', {
        headers: { 'accept-encoding': 'gzip, deflate, br, zstd' },
      });
      expect(brRes.status).toBe(200);
      expect(brRes.headers.get('content-encoding')).toBe('br');
      expect(brRes.headers.get('vary')).toBe('Accept-Encoding');
      const brBytes = Buffer.from(await brRes.arrayBuffer());
      expect(brBytes.byteLength).toBeLessThan(Buffer.byteLength(ctx.largeBundle));
      expect(Number(brRes.headers.get('content-length'))).toBe(brBytes.byteLength);
      expect(brotliDecompressSync(brBytes).toString('utf8')).toBe(ctx.largeBundle);

      // Repeat request hits the in-memory compressed cache and produces identical bytes.
      const brCachedRes = await ctx.app.request('/assets/large.js', {
        headers: { 'accept-encoding': 'br' },
      });
      expect(brCachedRes.headers.get('content-encoding')).toBe('br');
      expect(
        brotliDecompressSync(Buffer.from(await brCachedRes.arrayBuffer())).toString('utf8'),
      ).toBe(ctx.largeBundle);

      // Respects explicit q=0 rejection and q-value priority (RFC 9110).
      const gzipRes = await ctx.app.request('/assets/large.js', {
        headers: { 'accept-encoding': 'br;q=0, gzip;q=1' },
      });
      expect(gzipRes.status).toBe(200);
      expect(gzipRes.headers.get('content-encoding')).toBe('gzip');
      expect(gzipRes.headers.get('vary')).toBe('Accept-Encoding');
      expect(gunzipSync(Buffer.from(await gzipRes.arrayBuffer())).toString('utf8')).toBe(
        ctx.largeBundle,
      );

      const qPriorityRes = await ctx.app.request('/assets/large.js', {
        headers: { 'accept-encoding': 'br;q=0.4, x-gzip;q=0.9' },
      });
      expect(qPriorityRes.headers.get('content-encoding')).toBe('gzip');

      // Serves uncompressed identity when client disables compression, ranks identity higher,
      // or omits Accept-Encoding, while still advertising Vary: Accept-Encoding on compressible assets.
      const identityRes = await ctx.app.request('/assets/large.js', {
        headers: { 'accept-encoding': 'br;q=0, gzip;q=0, *;q=0' },
      });
      expect(identityRes.headers.get('content-encoding')).toBeNull();
      expect(identityRes.headers.get('vary')).toBe('Accept-Encoding');
      expect(await identityRes.text()).toBe(ctx.largeBundle);

      const identityPreferredRes = await ctx.app.request('/assets/large.js', {
        headers: { 'accept-encoding': 'identity;q=1, br;q=0.5, gzip;q=0.5' },
      });
      expect(identityPreferredRes.headers.get('content-encoding')).toBeNull();
      expect(identityPreferredRes.headers.get('vary')).toBe('Accept-Encoding');

      const wildcardIdentityPreferredRes = await ctx.app.request('/assets/large.js', {
        headers: { 'accept-encoding': 'br;q=0.5, gzip;q=0.5, *;q=1' },
      });
      expect(wildcardIdentityPreferredRes.headers.get('content-encoding')).toBeNull();

      const omittedAcceptRes = await ctx.app.request('/assets/large.js');
      expect(omittedAcceptRes.headers.get('content-encoding')).toBeNull();
      expect(omittedAcceptRes.headers.get('vary')).toBe('Accept-Encoding');
      expect(await omittedAcceptRes.text()).toBe(ctx.largeBundle);

      // Wildcard positive negotiation, case/whitespace insensitivity, and malformed parameter rejection.
      const wildcardBrRes = await ctx.app.request('/assets/large.js', {
        headers: { 'accept-encoding': '*' },
      });
      expect(wildcardBrRes.headers.get('content-encoding')).toBe('br');

      const wildcardFallbackGzipRes = await ctx.app.request('/assets/large.js', {
        headers: { 'accept-encoding': 'br;q=0, *' },
      });
      expect(wildcardFallbackGzipRes.headers.get('content-encoding')).toBe('gzip');

      const malformedParamsRes = await ctx.app.request('/assets/large.js', {
        headers: {
          'accept-encoding': 'br;q=1.5, br;q=0.0001, br;q=0;q=1, br;bad, GZIP ; Q = 0.8',
        },
      });
      expect(malformedParamsRes.headers.get('content-encoding')).toBe('gzip');

      // HEAD preserves headers and matching Content-Length with empty body.
      const headRes = await ctx.app.request('/assets/large.js', {
        method: 'HEAD',
        headers: { 'accept-encoding': 'br' },
      });
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get('content-encoding')).toBe('br');
      expect(headRes.headers.get('vary')).toBe('Accept-Encoding');
      expect(Number(headRes.headers.get('content-length'))).toBe(brBytes.byteLength);
      expect((await headRes.arrayBuffer()).byteLength).toBe(0);

      // Compresses >= 1 KB index.html while preserving no-cache and CSP headers.
      const htmlBrRes = await ctx.app.request('/', {
        headers: { 'accept-encoding': 'br, gzip' },
      });
      expect(htmlBrRes.status).toBe(200);
      expect(htmlBrRes.headers.get('content-encoding')).toBe('br');
      expect(htmlBrRes.headers.get('vary')).toBe('Accept-Encoding');
      expect(htmlBrRes.headers.get('cache-control')).toContain('no-cache');
      expect(htmlBrRes.headers.get('content-security-policy')).toContain("default-src 'self'");
      expect(
        brotliDecompressSync(Buffer.from(await htmlBrRes.arrayBuffer())).toString('utf8'),
      ).toBe(ctx.largeHtml);

      // Concurrent cold requests against an uncached asset coalesce via inFlightCompressions.
      const coldBundle = `export const cold = ${JSON.stringify('cold-inflight-chunk-'.repeat(400))};\n`;
      writeFileSync(join(ctx.staticDir, 'assets', 'cold.js'), coldBundle);
      const [concA, concB] = await Promise.all([
        ctx.app.request('/assets/cold.js', { headers: { 'accept-encoding': 'gzip' } }),
        ctx.app.request('/assets/cold.js', { headers: { 'accept-encoding': 'gzip' } }),
      ]);
      expect(concA.headers.get('content-encoding')).toBe('gzip');
      expect(concB.headers.get('content-encoding')).toBe('gzip');
      expect(gunzipSync(Buffer.from(await concA.arrayBuffer())).toString('utf8')).toBe(coldBundle);
      expect(gunzipSync(Buffer.from(await concB.arrayBuffer())).toString('utf8')).toBe(coldBundle);

      // Incompressible >= 1 KB asset falls back to uncompressed identity and stays consistent on repeat (negative cache).
      const incFirst = await ctx.app.request('/assets/incompressible.js', {
        headers: { 'accept-encoding': 'br, gzip' },
      });
      expect(incFirst.status).toBe(200);
      expect(incFirst.headers.get('content-encoding')).toBeNull();
      expect(incFirst.headers.get('vary')).toBe('Accept-Encoding');
      expect(Buffer.from(await incFirst.arrayBuffer())).toEqual(ctx.incompressibleJs);

      const incSecond = await ctx.app.request('/assets/incompressible.js', {
        headers: { 'accept-encoding': 'br, gzip' },
      });
      expect(incSecond.headers.get('content-encoding')).toBeNull();
      expect(Buffer.from(await incSecond.arrayBuffer())).toEqual(ctx.incompressibleJs);

      // Case-variant path on case-insensitive filesystems resolves cleanly.
      if (process.platform === 'win32' || process.platform === 'darwin') {
        const upperRes = await ctx.app.request('/assets/LARGE.JS', {
          headers: { 'accept-encoding': 'br' },
        });
        expect(upperRes.status).toBe(200);
        expect(upperRes.headers.get('content-encoding')).toBe('br');
        expect(
          brotliDecompressSync(Buffer.from(await upperRes.arrayBuffer())).toString('utf8'),
        ).toBe(ctx.largeBundle);
      }

      // Symlink / Windows junction inside staticDir pointing outside staticDir is blocked on every OS.
      const symlinkRes = await ctx.app.request('/assets/escape-dir/secret.txt');
      expect(symlinkRes.status).toBe(403);

      // Never compresses pre-compressed binary formats like PNG.
      const pngRes = await ctx.app.request('/assets/icon.png', {
        headers: { 'accept-encoding': 'gzip, br' },
      });
      expect(pngRes.status).toBe(200);
      expect(pngRes.headers.get('content-encoding')).toBeNull();
      expect(pngRes.headers.get('vary')).toBeNull();
      expect(Buffer.from(await pngRes.arrayBuffer())).toEqual(ctx.pngBytes);

      // Skips compression below threshold (< 1 KB).
      const smallRes = await ctx.app.request('/assets/main.js', {
        headers: { 'accept-encoding': 'br, gzip' },
      });
      expect(smallRes.headers.get('content-encoding')).toBeNull();
      expect(smallRes.headers.get('vary')).toBe('Accept-Encoding');

      // Invalidates compressed cache when file changes on disk.
      const updatedBundle = `export const payload = ${JSON.stringify('updated-bundle-data-'.repeat(450))};\n`;
      writeFileSync(join(ctx.staticDir, 'assets', 'large.js'), updatedBundle);
      const updatedRes = await ctx.app.request('/assets/large.js', {
        headers: { 'accept-encoding': 'br' },
      });
      expect(updatedRes.headers.get('content-encoding')).toBe('br');
      expect(
        brotliDecompressSync(Buffer.from(await updatedRes.arrayBuffer())).toString('utf8'),
      ).toBe(updatedBundle);
    } finally {
      ctx.cleanup();
    }
  });

  it('serves static assets cleanly when staticDir is configured via symlink/junction or alternate casing', async () => {
    const linkCtx = createStaticServedApp({
      staticDirTransform: (realStaticDir) => {
        const linkedDir = `${realStaticDir}-link`;
        symlinkSync(realStaticDir, linkedDir, process.platform === 'win32' ? 'junction' : 'dir');
        return process.platform === 'win32' || process.platform === 'darwin'
          ? linkedDir.toUpperCase()
          : linkedDir;
      },
    });
    try {
      const rootRes = await linkCtx.app.request('/', {
        headers: { 'accept-encoding': 'br' },
      });
      expect(rootRes.status).toBe(200);
      expect(rootRes.headers.get('content-encoding')).toBe('br');
      expect(brotliDecompressSync(Buffer.from(await rootRes.arrayBuffer())).toString('utf8')).toBe(
        linkCtx.largeHtml,
      );

      const assetRes = await linkCtx.app.request('/assets/large.js', {
        headers: { 'accept-encoding': 'gzip' },
      });
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get('content-encoding')).toBe('gzip');

      const escapeRes = await linkCtx.app.request('/assets/escape-dir/secret.txt');
      expect(escapeRes.status).toBe(403);
    } finally {
      linkCtx.cleanup();
    }
  });
});
