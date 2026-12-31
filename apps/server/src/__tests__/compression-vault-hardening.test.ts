import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AiloraError } from '@ailora/protocol';
import { ApprovalGate } from '../approval/index.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import {
  AuthAndPairingService,
  MainTurnRouter,
  RealtimeWsHub,
  appendNoTransformCacheControl,
  createAiloraLogger,
  createInteractionApp,
  isCompressionExcludedApiPath,
} from '../interaction/index.js';
import { ModelGateway } from '../llm/index.js';
import { RunStore } from '../orchestrator/index.js';
import { AttentionGate, IdentityAndMarkdownProjector, MemorySteward } from '../steward/index.js';
import { SealedVault, SecretRedactor, type SecretObserver } from '../vault/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'ailora-task1e-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore best-effort temp cleanup failures on Windows.
    }
  }
});

function createHardeningAppHarness() {
  const dir = makeTempDir();
  const dataDir = join(dir, 'data');
  const staticDir = join(dir, 'static');
  mkdirSync(join(dataDir, 'workspace'), { recursive: true });
  mkdirSync(join(staticDir, 'assets'), { recursive: true });

  const sensitiveFileBody = 'sensitive-workspace-payload-line\n'.repeat(120);
  writeFileSync(join(dataDir, 'workspace', 'sensitive.txt'), sensitiveFileBody, 'utf8');

  const staticJsBody = `export const payload = ${JSON.stringify('static-bundle-chunk-'.repeat(140))};\n`;
  writeFileSync(join(staticDir, 'assets', 'app.js'), staticJsBody, 'utf8');
  const staticHtmlBody = `<!doctype html><html><body>${'<p>Ailora desk shell</p>'.repeat(80)}</body></html>`;
  writeFileSync(join(staticDir, 'index.html'), staticHtmlBody, 'utf8');

  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const redactor = new SecretRedactor();
  const vault = new SealedVault(join(dir, 'vault.enc'), redactor);
  vault.create('task1e-hardening-master-key-32-ok');
  for (let i = 0; i < 30; i += 1) {
    vault.setSecret(`cred://svc_handle_${i}`, `secret-value-for-handle-${i}-padding`, {
      namespace: 'general',
    });
  }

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

  const auth = new AuthAndPairingService(db);
  const wsHub = new RealtimeWsHub(db);
  const steward = new MemorySteward(db, gateway);
  const runStore = new RunStore(db);
  const { app, closeWebSockets } = createInteractionApp({
    db,
    auth,
    wsHub,
    router: new MainTurnRouter(db, runStore, steward, gateway, wsHub),
    runStore,
    approvalGate: new ApprovalGate(db),
    steward,
    projector: new IdentityAndMarkdownProjector(db, steward),
    attentionGate: new AttentionGate(db),
    gateway,
    dataDir,
    staticDir,
    allowedOrigins: ['https://ailora.example'],
  });

  const invite = auth.createPairingInvite({ ttlSeconds: 180 });
  const paired = auth.redeemPairingInvite({
    inviteId: invite.invite_id,
    oneTimeSecret: invite.one_time_secret,
    deviceName: 'Task 1E Test',
    platform: 'web',
    clientIp: '127.0.0.1',
    createWebSession: true,
  });

  return {
    app,
    db,
    vault,
    redactor,
    paired,
    authHeaders: {
      authorization: `Bearer ${paired.deviceToken}`,
      'accept-encoding': 'gzip, br',
    },
    staticJsBody,
    staticHtmlBody,
    sensitiveFileBody,
    cleanup() {
      closeWebSockets();
      vault.lock();
      db.close();
    },
  };
}

describe('Task 1E: Cache-Control no-transform on compression-excluded API routes', () => {
  it('appends no-transform cleanly, preserves existing directives, and avoids case-insensitive duplicates', () => {
    expect(appendNoTransformCacheControl(null)).toBe('no-transform');
    expect(appendNoTransformCacheControl('')).toBe('no-transform');
    expect(appendNoTransformCacheControl('   ')).toBe('no-transform');
    expect(appendNoTransformCacheControl(', ')).toBe('no-transform');
    expect(appendNoTransformCacheControl('no-store')).toBe('no-store, no-transform');
    expect(appendNoTransformCacheControl('private, no-cache')).toBe(
      'private, no-cache, no-transform',
    );
    expect(appendNoTransformCacheControl('no-store, ')).toBe('no-store, no-transform');

    // Already present (case-insensitive directive token match): never duplicate
    expect(appendNoTransformCacheControl('no-transform')).toBe('no-transform');
    expect(appendNoTransformCacheControl('no-store, no-transform')).toBe('no-store, no-transform');
    expect(appendNoTransformCacheControl('private, NO-TRANSFORM')).toBe('private, NO-TRANSFORM');
    expect(appendNoTransformCacheControl('no-store, No-Transform, max-age=0')).toBe(
      'no-store, No-Transform, max-age=0',
    );

    // Distinct tokens or quoted parameter text containing "no-transform" still append real directive
    expect(appendNoTransformCacheControl('x-no-transform')).toBe('x-no-transform, no-transform');
    expect(appendNoTransformCacheControl('private="foo, no-transform", max-age=0')).toBe(
      'private="foo, no-transform", max-age=0, no-transform',
    );

    // Path classification checks
    expect(isCompressionExcludedApiPath('/api/auth/session')).toBe(true);
    expect(isCompressionExcludedApiPath('/api/vault/credentials/')).toBe(true);
    expect(isCompressionExcludedApiPath('/api/personal-vault')).toBe(true);
    expect(isCompressionExcludedApiPath('/api/backup/export')).toBe(true);
    expect(isCompressionExcludedApiPath('/api/fs/read')).toBe(true);
    expect(isCompressionExcludedApiPath('/api/mailbox')).toBe(true);
    expect(isCompressionExcludedApiPath('/api/library/lib_1/bundle-preview')).toBe(true);
    expect(isCompressionExcludedApiPath('/api/threads/thread_main/messages')).toBe(false);
    expect(isCompressionExcludedApiPath('/api/desk/bootstrap')).toBe(false);
  });

  it('sets Cache-Control: no-transform and skips compression across sensitive excluded routes', async () => {
    const ctx = createHardeningAppHarness();
    try {
      const nowIso = new Date().toISOString();
      for (let i = 0; i < 20; i += 1) {
        ctx.db
          .prepare(
            `INSERT INTO personal_vault_items (id, name, site_url, origin, username, credential_handle, notes, created_at, updated_at)
             VALUES (?, ?, 'https://example.com', 'https://example.com', 'user@example.com', ?, ?, ?, ?)`,
          )
          .run(
            `pv_h_${i}`,
            `Vault Item ${i} `.repeat(5),
            `cred://pv_h_${i}`,
            'padding-notes '.repeat(15),
            nowIso,
            nowIso,
          );
      }

      // 1. Auth routes (GET /api/auth/session & POST /api/ws-ticket)
      const authRes = await ctx.app.request('/api/auth/session', { headers: ctx.authHeaders });
      expect(authRes.status).toBe(200);
      expect(authRes.headers.get('cache-control')).toBe('no-transform');
      expect(authRes.headers.get('content-encoding')).toBeNull();

      const ticketRes = await ctx.app.request('/api/ws-ticket', {
        method: 'POST',
        headers: { ...ctx.authHeaders, 'content-type': 'application/json' },
        body: '{}',
      });
      expect(ticketRes.status).toBe(200);
      expect(ticketRes.headers.get('cache-control')).toBe('no-transform');
      expect(ticketRes.headers.get('content-encoding')).toBeNull();

      // 2. Vault & personal-vault routes (> 1 KiB payloads must stay uncompressed with no-transform)
      const vaultCredsRes = await ctx.app.request('/api/vault/credentials', {
        headers: ctx.authHeaders,
      });
      expect(vaultCredsRes.status).toBe(200);
      expect(vaultCredsRes.headers.get('cache-control')).toBe('no-transform');
      expect(vaultCredsRes.headers.get('content-encoding')).toBeNull();
      expect(Buffer.byteLength(await vaultCredsRes.text())).toBeGreaterThan(1024);

      const personalVaultRes = await ctx.app.request('/api/personal-vault', {
        headers: ctx.authHeaders,
      });
      expect(personalVaultRes.status).toBe(200);
      expect(personalVaultRes.headers.get('cache-control')).toBe('no-transform');
      expect(personalVaultRes.headers.get('content-encoding')).toBeNull();
      expect(Buffer.byteLength(await personalVaultRes.text())).toBeGreaterThan(1024);

      // Unauthenticated 401 on excluded path also receives no-transform
      const unauthVaultRes = await ctx.app.request('/api/vault/credentials', {
        headers: { 'accept-encoding': 'gzip, br' },
      });
      expect(unauthVaultRes.status).toBe(401);
      expect(unauthVaultRes.headers.get('cache-control')).toContain('no-transform');
      expect(unauthVaultRes.headers.get('content-encoding')).toBeNull();

      // 3. Backup routes (GET JSON & POST ZIP new Response with existing no-store)
      const backupGetRes = await ctx.app.request('/api/backup/export', {
        headers: ctx.authHeaders,
      });
      expect(backupGetRes.status).toBe(200);
      expect(backupGetRes.headers.get('cache-control')).toBe('no-transform');
      expect(backupGetRes.headers.get('content-encoding')).toBeNull();

      const backupZipRes = await ctx.app.request('/api/backup/export', {
        method: 'POST',
        headers: { ...ctx.authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ format: 'zip', scopes: ['settings'] }),
      });
      expect(backupZipRes.status).toBe(200);
      expect(backupZipRes.headers.get('cache-control')).toBe('no-store, no-transform');
      expect(backupZipRes.headers.get('content-encoding')).toBeNull();

      // 4. FS routes (/api/fs/tree, /api/fs/read > 2 KiB, /api/fs/raw preserving no-cache)
      const fsTreeRes = await ctx.app.request('/api/fs/tree?path=/', { headers: ctx.authHeaders });
      expect(fsTreeRes.status).toBe(200);
      expect(fsTreeRes.headers.get('cache-control')).toBe('no-transform');
      expect(fsTreeRes.headers.get('content-encoding')).toBeNull();

      const fsReadRes = await ctx.app.request('/api/fs/read?path=/workspace/sensitive.txt', {
        headers: ctx.authHeaders,
      });
      expect(fsReadRes.status).toBe(200);
      expect(fsReadRes.headers.get('cache-control')).toBe('no-transform');
      expect(fsReadRes.headers.get('content-encoding')).toBeNull();
      expect(Buffer.byteLength(await fsReadRes.text())).toBeGreaterThan(2048);

      const fsRawRes = await ctx.app.request('/api/fs/raw?path=/workspace/sensitive.txt', {
        headers: ctx.authHeaders,
      });
      expect(fsRawRes.status).toBe(200);
      expect(fsRawRes.headers.get('cache-control')).toBe('no-cache, no-transform');
      expect(fsRawRes.headers.get('content-encoding')).toBeNull();
      expect(await fsRawRes.text()).toBe(ctx.sensitiveFileBody);

      // 5. Mailbox route (preserves existing no-store)
      const mailboxRes = await ctx.app.request('/api/mailbox', { headers: ctx.authHeaders });
      expect(mailboxRes.status).toBe(200);
      expect(mailboxRes.headers.get('cache-control')).toBe('no-store, no-transform');
      expect(mailboxRes.headers.get('content-encoding')).toBeNull();

      // 6. Capability-token bundle-preview routes
      const previewInfoRes = await ctx.app.request('/api/bundle-preview/info', {
        headers: ctx.authHeaders,
      });
      expect(previewInfoRes.status).toBe(200);
      expect(previewInfoRes.headers.get('cache-control')).toBe('no-transform');
      expect(previewInfoRes.headers.get('content-encoding')).toBeNull();

      const bundlePreviewRes = await ctx.app.request('/api/library/lib_missing/bundle-preview', {
        headers: ctx.authHeaders,
      });
      expect(bundlePreviewRes.headers.get('cache-control')).toBe('no-transform');
      expect(bundlePreviewRes.headers.get('content-encoding')).toBeNull();
      expect(bundlePreviewRes.headers.get('vary')).toBeNull();
    } finally {
      ctx.cleanup();
    }
  });

  it('preserves private/no-store directives, avoids duplicate no-transform, and handles immutable Response headers', async () => {
    const ctx = createHardeningAppHarness();
    try {
      ctx.app.get('/api/vault/test-private-nocache', (c) => {
        c.header('Cache-Control', 'private, no-cache');
        return c.json({ payload: 'x'.repeat(2048) });
      });
      ctx.app.get('/api/vault/test-existing-notransform', (c) => {
        c.header('Cache-Control', 'no-store, NO-TRANSFORM');
        return c.json({ payload: 'y'.repeat(2048) });
      });
      ctx.app.get('/api/auth/test-immutable-redirect', () =>
        Response.redirect('https://ailora.example/after-auth', 302),
      );
      ctx.app.get('/api/vault/test-immutable-headers', () => {
        const res = new Response(JSON.stringify({ secret: 'z'.repeat(2048) }), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'cache-control': 'private, no-store',
          },
        });
        Object.defineProperty(res.headers, 'set', {
          value: () => {
            throw new TypeError('Headers are immutable');
          },
        });
        return res;
      });

      const privateRes = await ctx.app.request('/api/vault/test-private-nocache', {
        headers: ctx.authHeaders,
      });
      expect(privateRes.status).toBe(200);
      expect(privateRes.headers.get('cache-control')).toBe('private, no-cache, no-transform');
      expect(privateRes.headers.get('content-encoding')).toBeNull();

      const dedupRes = await ctx.app.request('/api/vault/test-existing-notransform', {
        headers: ctx.authHeaders,
      });
      expect(dedupRes.status).toBe(200);
      expect(dedupRes.headers.get('cache-control')).toBe('no-store, NO-TRANSFORM');
      expect(dedupRes.headers.get('cache-control')?.match(/no-transform/gi)).toHaveLength(1);
      expect(dedupRes.headers.get('content-encoding')).toBeNull();

      const redirectRes = await ctx.app.request('/api/auth/test-immutable-redirect', {
        headers: ctx.authHeaders,
      });
      expect(redirectRes.status).toBe(302);
      expect(redirectRes.headers.get('location')).toBe('https://ailora.example/after-auth');
      expect(redirectRes.headers.get('cache-control')).toBe('no-transform');
      expect(redirectRes.headers.get('content-encoding')).toBeNull();

      const immutableRes = await ctx.app.request('/api/vault/test-immutable-headers', {
        headers: ctx.authHeaders,
      });
      expect(immutableRes.status).toBe(200);
      expect(immutableRes.headers.get('cache-control')).toBe('private, no-store, no-transform');
      expect(immutableRes.headers.get('content-encoding')).toBeNull();
      const parsed = (await immutableRes.json()) as { secret: string };
      expect(parsed.secret).toHaveLength(2048);
    } finally {
      ctx.cleanup();
    }
  });

  it('keeps ordinary non-excluded JSON and static assets compressed with gzip and without spurious no-transform', async () => {
    const ctx = createHardeningAppHarness();
    try {
      const nowIso = new Date().toISOString();
      ctx.db
        .prepare(
          `INSERT INTO messages (id, thread_id, role, content_json, created_at)
           VALUES ('msg_comp_1', 'thread_main', 'ailora', ?, ?)`,
        )
        .run(JSON.stringify({ text: 'Compressible JSON payload content. '.repeat(90) }), nowIso);

      // Non-excluded JSON route: /api/threads/thread_main/messages
      const msgRes = await ctx.app.request('/api/threads/thread_main/messages', {
        headers: {
          authorization: `Bearer ${ctx.paired.deviceToken}`,
          'accept-encoding': 'gzip',
        },
      });
      expect(msgRes.status).toBe(200);
      expect(msgRes.headers.get('content-encoding')).toBe('gzip');
      expect(msgRes.headers.get('vary')).toContain('Accept-Encoding');
      expect((msgRes.headers.get('cache-control') ?? '').toLowerCase()).not.toContain(
        'no-transform',
      );
      const msgBody = JSON.parse(
        gunzipSync(Buffer.from(await msgRes.arrayBuffer())).toString('utf8'),
      ) as { items: Array<{ id: string }> };
      expect(msgBody.items.some((m) => m.id === 'msg_comp_1')).toBe(true);

      // Non-excluded JSON route with existing Cache-Control: /api/desk/bootstrap
      const bootRes = await ctx.app.request('/api/desk/bootstrap', {
        headers: {
          authorization: `Bearer ${ctx.paired.deviceToken}`,
          'accept-encoding': 'gzip',
        },
      });
      expect(bootRes.status).toBe(200);
      expect(bootRes.headers.get('content-encoding')).toBe('gzip');
      expect(bootRes.headers.get('cache-control')).toBe('no-store, private');
      expect((bootRes.headers.get('cache-control') ?? '').toLowerCase()).not.toContain(
        'no-transform',
      );
      const bootBody = JSON.parse(
        gunzipSync(Buffer.from(await bootRes.arrayBuffer())).toString('utf8'),
      ) as { paired: boolean };
      expect(bootBody.paired).toBe(true);

      // Ordinary static assets (JS + HTML)
      const jsRes = await ctx.app.request('/assets/app.js', {
        headers: { 'accept-encoding': 'gzip' },
      });
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get('content-encoding')).toBe('gzip');
      expect(jsRes.headers.get('cache-control')).toContain('immutable');
      expect((jsRes.headers.get('cache-control') ?? '').toLowerCase()).not.toContain(
        'no-transform',
      );
      expect(gunzipSync(Buffer.from(await jsRes.arrayBuffer())).toString('utf8')).toBe(
        ctx.staticJsBody,
      );

      const htmlRes = await ctx.app.request('/', {
        headers: { 'accept-encoding': 'gzip' },
      });
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get('content-encoding')).toBe('gzip');
      expect((htmlRes.headers.get('cache-control') ?? '').toLowerCase()).not.toContain(
        'no-transform',
      );
      expect(gunzipSync(Buffer.from(await htmlRes.arrayBuffer())).toString('utf8')).toBe(
        ctx.staticHtmlBody,
      );
    } finally {
      ctx.cleanup();
    }
  });
});

describe('Task 1E: SealedVault.lock() clears log-redactor in-memory secrets immediately', () => {
  it('invokes observer.clearSecrets() reliably on lock, repeated lock, and unlock transitions without failing when absent', () => {
    const dir = makeTempDir();
    const vaultPath = join(dir, 'vault-spy.enc');
    const masterKey = 'vault-spy-master-key-32-chars-ok';

    const registerSpy = vi.fn<(secret: string) => void>();
    const clearSpy = vi.fn<() => void>();
    const observer: SecretObserver = {
      registerSecret: registerSpy,
      clearSecrets: clearSpy,
    };

    const vault = new SealedVault(vaultPath, observer);
    vault.create(masterKey);
    const clearsAfterCreate = clearSpy.mock.calls.length;
    expect(clearsAfterCreate).toBe(1);

    vault.setSecret('cred://custom_api', 'vault-spy-secret-alpha-123456');
    expect(registerSpy).toHaveBeenCalledWith('vault-spy-secret-alpha-123456');

    // Active lock clears observer immediately
    vault.lock();
    expect(vault.isUnlocked).toBe(false);
    expect(clearSpy).toHaveBeenCalledTimes(clearsAfterCreate + 1);
    expect(() => vault.getSecret('cred://custom_api')).toThrowError(AiloraError);

    // Repeated lock remains safe and clears again
    vault.lock();
    expect(clearSpy).toHaveBeenCalledTimes(clearsAfterCreate + 2);

    // Re-unlock clears stale state and re-registers current secrets
    registerSpy.mockClear();
    vault.unlock(masterKey);
    expect(clearSpy).toHaveBeenCalledTimes(clearsAfterCreate + 3);
    expect(registerSpy).toHaveBeenCalledWith('vault-spy-secret-alpha-123456');
    vault.lock();
    expect(clearSpy).toHaveBeenCalledTimes(clearsAfterCreate + 4);

    // Vault without observer or without optional clearSecrets() never throws on lock()
    const vaultNoObserver = new SealedVault(vaultPath);
    vaultNoObserver.unlock(masterKey);
    expect(() => vaultNoObserver.lock()).not.toThrow();

    const partialObserver: SecretObserver = {
      registerSecret: vi.fn(),
    };
    const vaultPartialObserver = new SealedVault(vaultPath, partialObserver);
    vaultPartialObserver.unlock(masterKey);
    expect(() => vaultPartialObserver.lock()).not.toThrow();
  });

  it('immediately purges tracked secrets from real SecretRedactor and logger on SealedVault.lock()', () => {
    const dir = makeTempDir();
    const vaultPath = join(dir, 'vault-redactor.enc');
    const masterKey = 'vault-redactor-master-key-32-ok!';
    // Non-token-prefix secrets so redaction relies strictly on SecretRedactor.dynamicSecrets
    const secretA = 'custom-vault-secret-alpha-99887766';
    const secretB = 'custom-vault-secret-beta-55443322';

    const redactor = new SecretRedactor();
    const logLines: string[] = [];
    const logger = createAiloraLogger({
      level: 'info',
      redactValue: (value) => redactor.redactValue(value),
      destination: {
        write(chunk: string): boolean {
          logLines.push(chunk);
          return true;
        },
      },
    });

    const vault = new SealedVault(vaultPath, redactor);
    vault.create(masterKey);
    vault.setSecret('cred://alpha', secretA);
    vault.setSecret('cred://beta', secretB);

    // Before lock: SecretRedactor and logger redact both dynamic vault secrets
    expect(redactor.redactString(`token=${secretA} backup=${secretB}`)).toBe(
      'token=[REDACTED] backup=[REDACTED]',
    );
    logger.info({ detail: `unlocked ${secretA} and ${secretB}` }, 'before_lock');
    expect(logLines[logLines.length - 1]).not.toContain(secretA);
    expect(logLines[logLines.length - 1]).not.toContain(secretB);
    expect(logLines[logLines.length - 1]).toContain('[REDACTED]');

    // Lock vault: in-memory dynamic secrets are cleared from SecretRedactor immediately
    vault.lock();
    expect(vault.isUnlocked).toBe(false);
    expect(redactor.redactString(`probe ${secretA} and ${secretB}`)).toBe(
      `probe ${secretA} and ${secretB}`,
    );
    // Static token patterns remain active after clearSecrets()
    expect(redactor.redactString('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig')).toBe(
      'Authorization: [REDACTED]',
    );

    // Re-unlock re-registers vault secrets into SecretRedactor; subsequent lock clears them again
    vault.unlock(masterKey);
    expect(redactor.redactString(`reloaded ${secretA}`)).toBe('reloaded [REDACTED]');
    logger.info({ detail: `reunlocked ${secretB}` }, 'after_reunlock');
    expect(logLines[logLines.length - 1]).not.toContain(secretB);
    expect(logLines[logLines.length - 1]).toContain('[REDACTED]');

    vault.lock();
    expect(redactor.redactString(`cleared-again ${secretA}`)).toBe(`cleared-again ${secretA}`);
  });
});
