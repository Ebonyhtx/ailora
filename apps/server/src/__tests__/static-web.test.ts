import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { ApprovalGate } from '../approval/index.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import {
  AuthAndPairingService,
  DualModeTurnRouter,
  RealtimeWsHub,
  createInteractionApp,
} from '../interaction/index.js';
import { ModelGateway } from '../llm/index.js';
import { RunStore } from '../orchestrator/index.js';
import {
  AttentionTriageEngine,
  IdentityAndMarkdownProjector,
  MemorySteward,
} from '../steward/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';

function createStaticServedApp() {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-static-'));
  const staticDir = join(dir, 'public');
  mkdirSync(join(staticDir, 'assets'), { recursive: true });
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><html><body>Ailora</body></html>');
  writeFileSync(join(staticDir, 'sw.js'), 'self.addEventListener("fetch", () => {});');
  writeFileSync(join(staticDir, 'assets', 'main.js'), 'console.log("ailora");');
  writeFileSync(join(dir, 'secret.txt'), 'TOP_SECRET');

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
    router: new DualModeTurnRouter(db, runStore, steward, gateway, wsHub),
    runStore,
    approvalGate: new ApprovalGate(db),
    steward,
    projector: new IdentityAndMarkdownProjector(db, steward),
    triage: new AttentionTriageEngine(db),
    gateway,
    staticDir,
  });

  return {
    app,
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
});
