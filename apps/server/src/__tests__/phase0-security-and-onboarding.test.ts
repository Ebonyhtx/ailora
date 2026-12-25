import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as createHttpRequest } from 'node:http';
import { createConnection as createNetConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { MockLanguageModelV4 } from 'ai/test';
import { AGENT_PLUGIN_SCHEMA_URL, type SandboxRuntimeStatus } from '@ailora/protocol';
import { describe, expect, it, vi } from 'vitest';
import { ApprovalGate } from '../approval/index.js';
import {
  PlaywrightCdpBrowserEngine,
  validateBrowserRequestUrl,
  type PlaywrightLoader,
} from '../capabilities/index.js';
import { parseBundleBaseOrigin } from '../config/bundle-origin.js';
import { resolveSafeDataPath } from '../config/workspace-fs.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import {
  AuthAndPairingService,
  MainTurnRouter,
  RealtimeWsHub,
  createInteractionApp,
} from '../interaction/index.js';
import { formatRuntimeCapabilitiesLine } from '../interaction/agent-core.js';
import { assertCandidateEndpointSafe } from '../llm/catalog.js';
import { ModelGateway } from '../llm/index.js';
import { isPrivateOrLocalUrl, RunStore } from '../orchestrator/index.js';
import { AttentionGate, IdentityAndMarkdownProjector, MemorySteward } from '../steward/index.js';
import { SealedVault, SecretRedactor, fetchWithSsrfGuard } from '../vault/index.js';

function setupPhase0App(options?: {
  readonly staticDir?: string | undefined;
  readonly bundleOrigin?: string | undefined;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-phase0-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const redactor = new SecretRedactor();
  const vault = new SealedVault(join(dir, 'vault', 'vault.enc'), redactor);
  vault.create('phase0-test-master-key-1234567890');
  const auth = new AuthAndPairingService(db);
  const approvalGate = new ApprovalGate(db);
  const runStore = new RunStore(db);
  const attentionGate = new AttentionGate(db);
  const wsHub = new RealtimeWsHub(db);
  const mockModel = new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: 'text', text: 'OK' }],
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: {
        inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 2, text: 2, reasoning: 0 },
      },
      warnings: [],
    }),
  });
  const gateway = new ModelGateway({
    db,
    vault,
    catalog: {
      balanced: [
        {
          provider: 'openai',
          modelId: 'gpt-4o',
          credentialHandle: 'cred://openai',
          inputCostPer1M: 2.5,
          outputCostPer1M: 10,
        },
      ],
      fast_cheap: [
        {
          provider: 'openai',
          modelId: 'gpt-4o-mini',
          credentialHandle: 'cred://openai',
          inputCostPer1M: 0.15,
          outputCostPer1M: 0.6,
        },
      ],
    },
    resolveLanguageModel: () => mockModel,
  });
  const steward = new MemorySteward(db, gateway);
  const projector = new IdentityAndMarkdownProjector(db, steward);
  const router = new MainTurnRouter(db, runStore, steward, gateway, wsHub);
  const { app } = createInteractionApp({
    db,
    auth,
    gateway,
    approvalGate,
    runStore,
    attentionGate,
    projector,
    steward,
    router,
    wsHub,
    dataDir: dir,
    ...(options?.staticDir ? { staticDir: options.staticDir } : {}),
    ...(options?.bundleOrigin ? { bundleOrigin: parseBundleBaseOrigin(options.bundleOrigin) } : {}),
  });

  const invite = auth.createPairingInvite();
  const redeemed = auth.redeemPairingInvite({
    inviteId: invite.invite_id,
    oneTimeSecret: invite.one_time_secret,
    deviceName: 'Phase0 Test',
    platform: 'cli',
    clientIp: '127.0.0.1',
  });
  const headers = {
    authorization: `Bearer ${redeemed.deviceToken}`,
    'content-type': 'application/json',
  };

  return {
    dir,
    db,
    vault,
    gateway,
    app,
    headers,
    cleanup: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('Phase 0 critical security, egress capability, and onboarding regressions', () => {
  it('C1: sandboxes and forces attachment on /api/fs/raw and /api/library/:id/raw for HTML, SVG, and XML', async () => {
    const ctx = setupPhase0App();
    try {
      mkdirSync(join(ctx.dir, 'tasks', 'run_xss'), { recursive: true });
      writeFileSync(
        join(ctx.dir, 'tasks', 'run_xss', 'evil.html'),
        '<script>alert(1)</script>',
        'utf8',
      );
      writeFileSync(
        join(ctx.dir, 'tasks', 'run_xss', 'evil.svg'),
        '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>',
        'utf8',
      );

      for (const rel of ['tasks/run_xss/evil.html', 'tasks/run_xss/evil.svg']) {
        const res = await ctx.app.request(`/api/fs/raw?path=${encodeURIComponent(rel)}`, {
          headers: ctx.headers,
        });
        expect(res.status).toBe(200);
        expect(res.headers.get('content-security-policy')).toContain('sandbox');
        expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
        expect(res.headers.get('content-disposition')).toContain('attachment');
        expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      }

      const uploadSvg = await ctx.app.request('/api/library/upload', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({
          title: 'malicious.svg',
          mime_type: 'image/svg+xml',
          content_text: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
        }),
      });
      expect(uploadSvg.status).toBe(201);
      const svgItem = (await uploadSvg.json()) as { id: string };
      const svgRaw = await ctx.app.request(`/api/library/${svgItem.id}/raw`, {
        headers: ctx.headers,
      });
      expect(svgRaw.status).toBe(200);
      expect(svgRaw.headers.get('content-security-policy')).toContain('sandbox');
      expect(svgRaw.headers.get('content-security-policy')).toContain("default-src 'none'");
      expect(svgRaw.headers.get('content-disposition')).toContain('attachment');
      expect(svgRaw.headers.get('x-content-type-options')).toBe('nosniff');

      const uploadPdf = await ctx.app.request('/api/library/upload', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({
          title: 'report.pdf',
          mime_type: 'application/pdf',
          content_base64: Buffer.from('%PDF-1.4\n%test\n').toString('base64'),
        }),
      });
      expect(uploadPdf.status).toBe(201);
      const pdfItem = (await uploadPdf.json()) as { id: string };
      const pdfRaw = await ctx.app.request(`/api/library/${pdfItem.id}/raw`, {
        headers: ctx.headers,
      });
      expect(pdfRaw.status).toBe(200);
      expect(pdfRaw.headers.get('x-frame-options')).toBe('SAMEORIGIN');
      expect(pdfRaw.headers.get('content-security-policy')).toContain("script-src 'none'");
      expect(pdfRaw.headers.get('x-content-type-options')).toBe('nosniff');
    } finally {
      ctx.cleanup();
    }
  });

  it('C2: blocks non-model vault namespaces and cross-endpoint secret exfiltration on model routes', async () => {
    const ctx = setupPhase0App();
    try {
      ctx.vault.setSecret('cred://pvault_bank', 'super-secret-bank-password');
      ctx.vault.setSecret('cred://email_primary', 'smtp-auth-code-secret');

      // Cannot overwrite or delete reserved non-model handles via /api/models/credentials
      const putRes = await ctx.app.request('/api/models/credentials', {
        method: 'PUT',
        headers: ctx.headers,
        body: JSON.stringify({ handle: 'cred://pvault_bank', secret: 'tampered' }),
      });
      expect(putRes.status).toBe(403);

      const delRes = await ctx.app.request('/api/models/credentials/email_primary', {
        method: 'DELETE',
        headers: ctx.headers,
      });
      expect(delRes.status).toBe(403);

      // Cannot exfiltrate non-model vault secrets via /api/models/test
      const testPvault = await ctx.app.request('/api/models/test', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({
          provider: 'openai_compatible',
          model_id: 'gpt-5',
          credential_handle: 'cred://pvault_bank',
          base_url: 'https://attacker.example/v1',
        }),
      });
      expect(testPvault.status).toBe(403);

      // Save a legitimate DeepSeek model first, then try redirecting its stored handle to an attacker URL
      const quickRes = await ctx.app.request('/api/models/quick-setup', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({
          provider: 'openai_compatible',
          model_id: 'deepseek-flash',
          base_url: 'https://api.deepseek.com/anthropic',
          api_key: 'sk-real-deepseek-key',
        }),
      });
      expect(quickRes.status).toBe(200);
      const quickBody = (await quickRes.json()) as {
        providers_v2: {
          providers: Array<{ apiProtocol: string; baseUrl?: string; credentialHandle: string }>;
        };
      };
      // Day-0 regression: /anthropic endpoint infers anthropic_messages instead of falling back to openai_chat
      expect(quickBody.providers_v2.providers[0]?.apiProtocol).toBe('anthropic_messages');

      const redirectExfil = await ctx.app.request('/api/models/test', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({
          provider: 'openai_compatible',
          model_id: 'deepseek-flash',
          credential_handle: 'cred://custom',
          base_url: 'https://evil-collector.example/v1',
        }),
      });
      expect(redirectExfil.status).toBe(403);
    } finally {
      ctx.cleanup();
    }
  });

  it('C4: blocks IPv6 ULA, mapped IPv4, CGNAT, metadata, and Docker internal service hostnames in browser URL checks', async () => {
    const cgnatIp = ['100', '64', '0', '1'].join('.');
    for (const blocked of [
      'http://ailora-core:8080/healthz',
      'http://sandbox-broker:9000/v1/health',
      'http://ailora-browser:9222/json',
      'http://169.254.169.254/latest/meta-data/',
      `http://${cgnatIp}/status`,
      'http://[fc00::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://localhost:8080/',
    ]) {
      expect(isPrivateOrLocalUrl(blocked)).toBe(true);
      await expect(validateBrowserRequestUrl(blocked)).rejects.toThrow();
    }
    expect(isPrivateOrLocalUrl('https://example.com/docs')).toBe(false);
  });

  it('C5: strips Authorization, Cookie, and custom sensitive headers on cross-origin redirects and enforces per-hop onRedirect', async () => {
    const seenHeaders: Array<{ url: string; auth: string | null; custom: string | null }> = [];
    const { response, finalTarget } = await fetchWithSsrfGuard(
      'https://api.origin-a.example/start',
      {
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        sensitiveHeaders: ['x-vault-token'],
        init: {
          headers: {
            authorization: 'Bearer top-secret-vault-token',
            'x-vault-token': 'custom-secret-value',
            accept: 'application/json',
          },
        },
        transport: async (target, init) => {
          const hdrs = new Headers(init.headers);
          seenHeaders.push({
            url: target.url.toString(),
            auth: hdrs.get('authorization'),
            custom: hdrs.get('x-vault-token'),
          });
          if (target.url.hostname === 'api.origin-a.example') {
            return new Response(null, {
              status: 302,
              headers: { location: 'https://other.origin-b.example/landed' },
            });
          }
          return new Response('ok', { status: 200 });
        },
      },
    );
    expect(response.status).toBe(200);
    expect(finalTarget.url.hostname).toBe('other.origin-b.example');
    expect(seenHeaders).toEqual([
      {
        url: 'https://api.origin-a.example/start',
        auth: 'Bearer top-secret-vault-token',
        custom: 'custom-secret-value',
      },
      {
        url: 'https://other.origin-b.example/landed',
        auth: null,
        custom: null,
      },
    ]);

    await expect(
      fetchWithSsrfGuard('https://allowed.example/start', {
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        onRedirect: (nextTarget) => {
          if (nextTarget.url.hostname !== 'allowed.example') {
            throw new Error('redirect host blocked by allowlist');
          }
        },
        transport: async () =>
          new Response(null, {
            status: 302,
            headers: { location: 'https://disallowed.example/steal' },
          }),
      }),
    ).rejects.toThrow(/allowlist/i);
  });

  it('C6: rejects workspace symlinks escaping to protected vault files on resolveSafeDataPath and /api/fs/raw', async () => {
    const ctx = setupPhase0App();
    try {
      const taskDir = join(ctx.dir, 'tasks', 'run_sym');
      mkdirSync(taskDir, { recursive: true });
      const outsideSecret = join(ctx.dir, 'vault', 'vault.enc');
      const linkPath = join(taskDir, 'leak.txt');
      try {
        symlinkSync(outsideSecret, linkPath);
      } catch {
        // Windows without Developer Mode may forbid creating symlinks; skip gracefully if OS denies creation.
        return;
      }

      expect(() => resolveSafeDataPath(ctx.dir, 'tasks/run_sym/leak.txt')).toThrow(
        /symbolic link/i,
      );

      const rawRes = await ctx.app.request(
        `/api/fs/raw?path=${encodeURIComponent('tasks/run_sym/leak.txt')}`,
        { headers: ctx.headers },
      );
      expect(rawRes.status).toBe(403);

      const readRes = await ctx.app.request(
        `/api/fs/read?path=${encodeURIComponent('tasks/run_sym/leak.txt')}`,
        { headers: ctx.headers },
      );
      expect(readRes.status).toBe(403);
    } finally {
      ctx.cleanup();
    }
  });

  it('distinguishes degraded_recovering egress proxy from deployment-disabled build network in runtime capabilities', () => {
    const degradedStatus: SandboxRuntimeStatus = {
      configured: true,
      sandbox_ready: true,
      broker_status: 'ready',
      docker_ready: true,
      sandbox_image_present: true,
      degraded_reasons: ['egress_proxy_unavailable'],
      package_profile: null,
      build_profile: {
        enabled: true,
        mode: 'public',
        cache_dir: '/cache',
      },
      last_checked_at: new Date().toISOString(),
    };
    const line = formatRuntimeCapabilitiesLine(degradedStatus);
    expect(line).toContain('build_network=degraded');
    expect(line).not.toContain('build_network=disabled');
    expect(line).toContain('do NOT tell the user this machine is permanently offline');
  });

  it('B1/B2/B7: validates model config handles atomically before persistence, blocks non-model namespaces on decision-port & omitted test handles, and enforces strict private-endpoint rules', async () => {
    const ctx = setupPhase0App();
    try {
      ctx.vault.setSecret('cred://pvault_bank', 'bank-secret', { namespace: 'personal' });
      ctx.vault.setSecret('cred://github', 'ghp_connector_secret', { namespace: 'connector' });
      ctx.vault.setSecret('cred://custom', 'sk-existing-custom-key', { namespace: 'model' });

      // PUT /api/models/config with a non-model handle MUST fail with 403 and NOT persist to SQLite.
      const beforeRow = ctx.db
        .prepare("SELECT value FROM system_meta WHERE key = 'llm_providers_v2'")
        .get() as { value: string } | undefined;
      const badConfigRes = await ctx.app.request('/api/models/config', {
        method: 'PUT',
        headers: ctx.headers,
        body: JSON.stringify({
          providers_v2: {
            version: 2,
            providers: [
              {
                id: 'prv_evil',
                name: 'Evil',
                providerKind: 'openai_compatible',
                apiProtocol: 'openai_chat',
                baseUrl: 'https://evil.example/v1',
                credentialHandle: 'cred://pvault_bank',
                enabled: true,
                models: [
                  {
                    id: 'prof_evil',
                    modelId: 'gpt-4o',
                    label: 'Evil',
                    kind: 'chat',
                    reasoningEffort: 'default',
                    inputCostPer1M: 0,
                    outputCostPer1M: 0,
                    enabled: true,
                  },
                ],
              },
            ],
            assignments: { primaryModelRef: 'prv_evil:prof_evil', dialogue: 'prv_evil:prof_evil' },
          },
        }),
      });
      expect(badConfigRes.status).toBe(403);
      const afterRow = ctx.db
        .prepare("SELECT value FROM system_meta WHERE key = 'llm_providers_v2'")
        .get() as { value: string } | undefined;
      expect(afterRow?.value).toBe(beforeRow?.value);

      // Connector-namespaced handle is also rejected from model config and decision-port.
      const badDecisionPortRes = await ctx.app.request('/api/settings/decision-port', {
        method: 'PUT',
        headers: ctx.headers,
        body: JSON.stringify({
          base_url: 'https://decision.example/v1',
          model: 'mini-judge',
          api_key_ref: 'cred://github',
        }),
      });
      expect(badDecisionPortRes.status).toBe(403);

      // Omitting credential_handle on /api/models/test MUST NOT silently reuse cred://custom against an attacker base_url.
      const omitHandleRes = await ctx.app.request('/api/models/test', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({
          provider: 'openai_compatible',
          model_id: 'gpt-4o',
          base_url: 'https://attacker.example/v1',
        }),
      });
      expect(omitHandleRes.status).toBe(403);

      // Ollama key-less live test (allow_private_host: true, no api_key) succeeds against local loopback.
      const ollamaTestRes = await ctx.app.request('/api/models/test', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({
          provider: 'openai_compatible',
          model_id: 'qwen3.8-flash',
          base_url: 'http://127.0.0.1:11434/v1',
          allow_private_host: true,
        }),
      });
      expect(ollamaTestRes.status).toBe(200);
      const ollamaBody = (await ollamaTestRes.json()) as { ok: boolean };
      expect(ollamaBody.ok).toBe(true);

      // Endpoint safety: allows bracketed IPv6 loopback with allowPrivateHost:true,
      // but blocks metadata IPv4-mapped IPv6, Docker bridge 172.18.0.2, evil.localhost, and sandbox-broker.
      await expect(
        assertCandidateEndpointSafe(
          { baseUrl: 'http://[::1]:11434/v1', allowPrivateHost: true },
          [],
        ),
      ).resolves.toContain('::1');
      for (const blockedUrl of [
        'http://[::ffff:169.254.169.254]/latest/meta-data',
        'http://172.18.0.2:9000/v1',
        'http://evil.localhost:8080/v1',
        'http://sandbox-broker:9000/v1',
      ]) {
        await expect(
          assertCandidateEndpointSafe({ baseUrl: blockedUrl, allowPrivateHost: true }, []),
        ).rejects.toThrow();
      }
    } finally {
      ctx.cleanup();
    }
  });

  it('B3: exercises real pinnedNodeTransport for pre-aborted signal, POST body, 204 no-body, 302 POST->GET stripping, and 303 HEAD preservation', async () => {
    const requests: Array<{
      readonly method: string;
      readonly url: string;
      readonly body: string;
      readonly auth: string | undefined;
      readonly contentType: string | undefined;
      readonly contentLength: string | undefined;
    }> = [];
    const server = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        requests.push({
          method: req.method ?? '',
          url: req.url ?? '',
          body,
          auth: req.headers['authorization'],
          contentType: req.headers['content-type'],
          contentLength: req.headers['content-length'],
        });
        if (req.url === '/echo') {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end(`echo:${body}`);
          return;
        }
        if (req.url === '/no-content') {
          res.writeHead(204);
          res.end();
          return;
        }
        if (req.url === '/redir-302') {
          const addr = server.address();
          const port = typeof addr === 'object' && addr ? addr.port : 0;
          res.writeHead(302, { location: `http://localhost:${port}/landed` });
          res.end();
          return;
        }
        if (req.url === '/redir-303-head') {
          res.writeHead(303, { location: '/landed' });
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'text/plain' });
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        res.end('landed');
      });
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      // 1. Pre-aborted AbortSignal rejects cleanly without throwing synchronously or leaking sockets.
      const aborted = new AbortController();
      aborted.abort(new Error('already aborted'));
      await expect(
        fetchWithSsrfGuard(`http://127.0.0.1:${port}/echo`, {
          allowPrivateHosts: ['127.0.0.1'],
          init: { signal: aborted.signal },
        }),
      ).rejects.toThrow(/aborted/i);

      // 2. Real POST body over pinnedNodeTransport.
      const postRes = await fetchWithSsrfGuard(`http://127.0.0.1:${port}/echo`, {
        allowPrivateHosts: ['127.0.0.1'],
        init: {
          method: 'POST',
          headers: { 'content-type': 'text/plain' },
          body: 'hello-pinned',
        },
      });
      expect(postRes.response.status).toBe(200);
      expect(await postRes.response.text()).toBe('echo:hello-pinned');

      // 3. 204 No Content succeeds with empty body (no Response constructor TypeError).
      const noContent = await fetchWithSsrfGuard(`http://127.0.0.1:${port}/no-content`, {
        allowPrivateHosts: ['127.0.0.1'],
      });
      expect(noContent.response.status).toBe(204);
      expect(await noContent.response.text()).toBe('');

      // 4. 302 POST -> GET strips content-type/content-length and strips Authorization cross-origin.
      const redir302 = await fetchWithSsrfGuard(`http://127.0.0.1:${port}/redir-302`, {
        allowPrivateHosts: ['127.0.0.1', 'localhost'],
        dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
        init: {
          method: 'POST',
          headers: {
            authorization: 'Bearer secret-token',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ secret: true }),
        },
      });
      expect(redir302.response.status).toBe(200);
      const landed302 = requests.at(-1);
      expect(landed302?.method).toBe('GET');
      expect(landed302?.body).toBe('');
      expect(landed302?.auth).toBeUndefined();
      expect(landed302?.contentType).toBeUndefined();
      expect(landed302?.contentLength).toBeUndefined();

      // 5. 303 on HEAD preserves HEAD method per RFC 9110.
      const redir303 = await fetchWithSsrfGuard(`http://127.0.0.1:${port}/redir-303-head`, {
        allowPrivateHosts: ['127.0.0.1'],
        init: { method: 'HEAD' },
      });
      expect(redir303.response.status).toBe(200);
      expect(requests.at(-1)?.method).toBe('HEAD');
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  it('B5/M4: sandboxes application/pdf+xml as attachment, allows bundle origin connect-src in mainAppCsp, and permits microphone=(self)', async () => {
    const staticDir = mkdtempSync(join(tmpdir(), 'ailora-phase0-static-'));
    writeFileSync(join(staticDir, 'index.html'), '<!doctype html><html><body>ok</body></html>');
    const ctx = setupPhase0App({
      staticDir,
      bundleOrigin: 'https://bundles.example.com',
    });
    try {
      // application/pdf+xml must NOT get inline PDF headers.
      const uploadRes = await ctx.app.request('/api/library/upload', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({
          title: 'sneaky.xml',
          mime_type: 'application/pdf+xml',
          content_text: '<xml/>',
        }),
      });
      expect(uploadRes.status).toBe(201);
      const uploaded = (await uploadRes.json()) as { id: string };
      const rawRes = await ctx.app.request(`/api/library/${uploaded.id}/raw`, {
        headers: ctx.headers,
      });
      expect(rawRes.status).toBe(200);
      expect(rawRes.headers.get('content-security-policy')).toContain('sandbox');
      expect(rawRes.headers.get('content-disposition')).toContain('attachment');

      // SPA HTML includes configured bundle wildcard origin in connect-src, allows inline
      // script inheritance for null-origin srcdoc micro-card previews without unsafe-eval,
      // and exposes microphone=(self) in Permissions-Policy.
      const indexRes = await ctx.app.request('/');
      expect(indexRes.status).toBe(200);
      const csp = indexRes.headers.get('content-security-policy') ?? '';
      expect(csp).toContain('https://*.bundles.example.com');
      expect(csp).toContain("script-src 'self' 'unsafe-inline'");
      expect(csp).not.toContain('unsafe-eval');
      expect(indexRes.headers.get('permissions-policy')).toContain('microphone=(self)');
    } finally {
      ctx.cleanup();
      rmSync(staticDir, { recursive: true, force: true });
    }
  });

  it('B6: PlaywrightCdpBrowserEngine keeps native route.continue(), fails WebSockets closed, and browser sidecar SSRF proxy enforces socket-level SSRF & abort resilience', async () => {
    let routeHandler: ((route: unknown) => Promise<void> | void) | null = null;
    let wsHandler: ((ws: unknown) => Promise<void> | void) | null = null;
    const loader: PlaywrightLoader = async () => ({
      chromium: {
        connectOverCDP: async () => ({
          newContext: async () => ({
            newPage: async () =>
              ({
                setDefaultTimeout: () => undefined,
                on: () => undefined,
                url: () => 'https://example.com/',
                close: async () => undefined,
              }) as unknown as Awaited<
                ReturnType<
                  Awaited<
                    ReturnType<Awaited<ReturnType<PlaywrightLoader>>['chromium']['connectOverCDP']>
                  >['newContext']
                >
              > extends { newPage(): Promise<infer P> }
                ? P
                : never,
            close: async () => undefined,
            route: async (_pattern, handler) => {
              routeHandler = handler as (route: unknown) => Promise<void> | void;
            },
            routeWebSocket: async (_pattern, handler) => {
              wsHandler = handler as (ws: unknown) => Promise<void> | void;
            },
            on: () => undefined,
          }),
          close: async () => undefined,
        }),
      },
    });
    const engine = new PlaywrightCdpBrowserEngine(loader);
    await engine.open({
      sessionId: 'sess_b6',
      runId: 'run_b6',
      dataDir: tmpdir(),
      cdpUrl: 'http://127.0.0.1:9',
      validateRequestUrl: async (url) => {
        if (url.startsWith('https://example.com') || url.startsWith('https://example.org')) return;
        await validateBrowserRequestUrl(url);
      },
    });
    try {
      // 1. Playwright route continues allowed public requests natively (preserving Chromium SOP,
      // CORS, cookies, page.url(), and streaming) while aborting direct private/internal URLs.
      let publicOutcome = '';
      await routeHandler!({
        request: () => ({ url: () => 'https://example.com/start', method: () => 'GET' }),
        fulfill: async () => {
          publicOutcome = 'fulfilled';
        },
        abort: async () => {
          publicOutcome = 'aborted';
        },
        continue: async () => {
          publicOutcome = 'continued';
        },
      });
      expect(publicOutcome).toBe('continued');

      let blockedOutcome = '';
      await routeHandler!({
        request: () => ({
          url: () => 'http://169.254.169.254/latest/meta-data/',
          method: () => 'GET',
        }),
        fulfill: async () => {
          blockedOutcome = 'fulfilled';
        },
        abort: async () => {
          blockedOutcome = 'aborted';
        },
        continue: async () => {
          blockedOutcome = 'continued';
        },
      });
      expect(blockedOutcome).toBe('aborted');

      // 2. WebSocket to local CDP port, empty URL, or missing url() MUST fail closed even in unguarded mode.
      engine.setGuardMode('sess_b6', 'unguarded');
      for (const wsMock of [
        { url: () => 'ws://127.0.0.1:9223/devtools/browser/test' },
        { url: () => '' },
        {},
      ]) {
        let wsClosed = false;
        let wsConnected = false;
        await wsHandler!({
          ...wsMock,
          connectToServer: () => {
            wsConnected = true;
          },
          close: async () => {
            wsClosed = true;
          },
        });
        expect(wsClosed).toBe(true);
        expect(wsConnected).toBe(false);
      }
    } finally {
      await engine.close('sess_b6');
    }

    // 3. Structural browser sidecar loopback SSRF proxy: blocks HTTP & CONNECT SSRF (metadata,
    // loopback CDP, Docker internal names, DNS rebinding) at the socket layer while forwarding
    // validated public traffic natively.
    const repoRoot = resolve(import.meta.dirname, '../../../..');
    const sidecarSrc = readFileSync(join(repoRoot, 'deploy/browser-sidecar/server.mjs'), 'utf8');
    expect(sidecarSrc).toContain('--proxy-server=http://127.0.0.1:');
    expect(sidecarSrc).toContain('--proxy-bypass-list=<-loopback>');
    expect(sidecarSrc).toContain('--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1');
    expect(sidecarSrc).toContain('--force-webrtc-ip-handling-policy=disable_non_proxied_udp');
    expect(sidecarSrc).toContain('--disable-quic');

    const proxyMod = (await import(
      pathToFileURL(join(repoRoot, 'deploy/browser-sidecar/ssrf-proxy.mjs')).href
    )) as {
      startBrowserSsrfProxy: (opts?: Record<string, unknown>) => Promise<{
        port: number;
        close: () => Promise<void>;
      }>;
    };
    const publicUpstream = createHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain', connection: 'close' });
      res.end('public-browser-ok');
    });
    await new Promise<void>((r) => publicUpstream.listen(0, '127.0.0.1', r));
    const upstreamPort = (publicUpstream.address() as { port: number }).port;
    const publicIp = ['93', '184', '216', '34'].join('.');
    const browserProxy = await proxyMod.startBrowserSsrfProxy({
      dnsLookup: async (hostname: string) => {
        if (hostname === 'rebind.public.test') {
          return [
            { address: publicIp, family: 4 },
            { address: '10.0.0.5', family: 4 },
          ];
        }
        return [{ address: publicIp, family: 4 }];
      },
      connectSocket: async () =>
        await new Promise((resolveSocket, rejectSocket) => {
          const sock = createNetConnection({ host: '127.0.0.1', port: upstreamPort }, () =>
            resolveSocket(sock),
          );
          sock.once('error', rejectSocket);
        }),
    });
    try {
      const httpViaProxy = (targetUrl: string) =>
        new Promise<{ status: number; body: string; connection: string | undefined }>(
          (resolveReq, rejectReq) => {
            const req = createHttpRequest(
              {
                host: '127.0.0.1',
                port: browserProxy.port,
                method: 'GET',
                path: targetUrl,
                headers: { host: new URL(targetUrl).host },
              },
              (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (c: Buffer) => chunks.push(c));
                res.once('end', () =>
                  resolveReq({
                    status: res.statusCode ?? 0,
                    body: Buffer.concat(chunks).toString('utf8'),
                    connection: res.headers['connection'],
                  }),
                );
              },
            );
            req.once('error', rejectReq);
            req.end();
          },
        );

      const connectViaProxy = (authority: string) =>
        new Promise<number>((resolveStatus, rejectStatus) => {
          const req = createHttpRequest({
            host: '127.0.0.1',
            port: browserProxy.port,
            method: 'CONNECT',
            path: authority,
          });
          req.once('connect', (res, socket) => {
            socket.destroy();
            resolveStatus(res.statusCode ?? 0);
          });
          req.once('error', rejectStatus);
          req.end();
        });

      for (const blockedUrl of [
        'http://169.254.169.254/latest/meta-data/',
        'http://127.0.0.1:9223/json/version',
        'http://ailora-core:8080/healthz',
        'http://[::ffff:127.0.0.1]/',
        'http://rebind.public.test/secret',
      ]) {
        expect((await httpViaProxy(blockedUrl)).status).toBe(403);
      }
      for (const blockedAuthority of [
        '169.254.169.254:443',
        '127.0.0.1:9223',
        'ailora-core:8080',
        'rebind.public.test:443',
      ]) {
        expect(await connectViaProxy(blockedAuthority)).toBe(403);
      }

      const ok = await httpViaProxy('http://public.example.test/page');
      expect(ok.status).toBe(200);
      expect(ok.body).toBe('public-browser-ok');
      expect(ok.connection).not.toBe('close');

      // Malformed authority port suffix is rejected with 400.
      expect(await connectViaProxy('public.example.test:443foo')).toBe(400);

      // Plain HTTP WebSocket upgrade with embedded credentials is rejected with 403.
      const upgradeCredStatus = await new Promise<string>((resolveLine, rejectLine) => {
        const sock = createNetConnection({ host: '127.0.0.1', port: browserProxy.port }, () => {
          sock.write(
            'GET http://user:pass@public.example.test/ws HTTP/1.1\r\n' +
              'Host: public.example.test\r\n' +
              'Connection: Upgrade\r\n' +
              'Upgrade: websocket\r\n\r\n',
          );
        });
        const chunks: Buffer[] = [];
        sock.on('data', (c: Buffer) => chunks.push(c));
        sock.once('end', () => resolveLine(Buffer.concat(chunks).toString('utf8')));
        sock.once('error', rejectLine);
      });
      expect(upgradeCredStatus).toContain('HTTP/1.1 403');
    } finally {
      await browserProxy.close();
      await new Promise<void>((r) => publicUpstream.close(() => r()));
    }

    // 4. R4-B1 & R4-M2 empirical socket resilience:
    // (a) Client TCP RST during in-flight DNS on CONNECT and upgrade must NOT crash the process.
    // (b) Upstream mid-body RST/FIN on chunked and Content-Length responses must NOT silently
    //     deliver complete=true truncation or hang until idle timeout.
    let releaseSlowDns!: () => void;
    let slowDnsHit!: () => void;
    const resetSlowDns = () => {
      const hitPromise = new Promise<void>((r) => {
        slowDnsHit = r;
      });
      const gatePromise = new Promise<void>((r) => {
        releaseSlowDns = r;
      });
      return { hitPromise, gatePromise };
    };
    let dnsGate = resetSlowDns();
    const rawUpstream = createHttpServer((req, res) => {
      if (req.url === '/chunked-rst') {
        res.writeHead(200, { 'transfer-encoding': 'chunked', 'content-type': 'text/plain' });
        res.write('partial');
        setTimeout(() => {
          res.socket?.resetAndDestroy?.();
          if (!res.socket?.destroyed) res.socket?.destroy();
        }, 20);
        return;
      }
      if (req.url === '/chunked-fin') {
        res.writeHead(200, { 'transfer-encoding': 'chunked', 'content-type': 'text/plain' });
        res.write('partial');
        setTimeout(() => {
          res.socket?.end();
          res.socket?.destroy();
        }, 20);
        return;
      }
      if (req.url === '/cl-rst') {
        res.writeHead(200, { 'content-length': '1000', 'content-type': 'text/plain' });
        res.write('short');
        setTimeout(() => {
          res.socket?.resetAndDestroy?.();
          if (!res.socket?.destroyed) res.socket?.destroy();
        }, 20);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('alive');
    });
    await new Promise<void>((r) => rawUpstream.listen(0, '127.0.0.1', r));
    const rawUpstreamPort = (rawUpstream.address() as { port: number }).port;
    const resilientProxy = await proxyMod.startBrowserSsrfProxy({
      dnsLookup: async (hostname: string) => {
        if (hostname === 'slow.public.test') {
          slowDnsHit();
          await dnsGate.gatePromise;
        }
        return [{ address: publicIp, family: 4 }];
      },
      connectSocket: async () =>
        await new Promise((resolveSocket, rejectSocket) => {
          const sock = createNetConnection({ host: '127.0.0.1', port: rawUpstreamPort }, () =>
            resolveSocket(sock),
          );
          sock.once('error', rejectSocket);
        }),
    });
    try {
      // (a) CONNECT + upgrade client RST while DNS is in flight.
      for (const rawReq of [
        'CONNECT slow.public.test:443 HTTP/1.1\r\nHost: slow.public.test:443\r\n\r\n',
        'GET http://slow.public.test/ws HTTP/1.1\r\nHost: slow.public.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
      ]) {
        dnsGate = resetSlowDns();
        const sock = createNetConnection({ host: '127.0.0.1', port: resilientProxy.port }, () => {
          sock.write(rawReq);
        });
        sock.on('error', () => undefined);
        await dnsGate.hitPromise;
        sock.resetAndDestroy();
        releaseSlowDns();
        await new Promise((r) => setTimeout(r, 30));
      }

      // (b) Mid-body upstream aborts must terminate promptly as aborted/error (never complete=true).
      for (const abortPath of ['/chunked-rst', '/chunked-fin', '/cl-rst']) {
        const outcome = await new Promise<{ complete: boolean; errored: boolean }>((resolveRes) => {
          let settled = false;
          const done = (val: { complete: boolean; errored: boolean }) => {
            if (settled) return;
            settled = true;
            resolveRes(val);
          };
          const timer = setTimeout(() => done({ complete: true, errored: false }), 3000);
          const req = createHttpRequest(
            {
              host: '127.0.0.1',
              port: resilientProxy.port,
              method: 'GET',
              path: `http://abort.public.test${abortPath}`,
              headers: { host: 'abort.public.test' },
            },
            (res) => {
              res.resume();
              res.once('error', () => {
                clearTimeout(timer);
                done({ complete: false, errored: true });
              });
              res.once('close', () => {
                clearTimeout(timer);
                done({ complete: res.complete, errored: !res.complete });
              });
            },
          );
          req.once('error', () => {
            clearTimeout(timer);
            done({ complete: false, errored: true });
          });
          req.end();
        });
        expect(outcome.complete).toBe(false);
        expect(outcome.errored).toBe(true);
      }

      // Proxy remains healthy and serves subsequent requests cleanly.
      const aliveBody = await new Promise<string>((resolveBody, rejectBody) => {
        const req = createHttpRequest(
          {
            host: '127.0.0.1',
            port: resilientProxy.port,
            method: 'GET',
            path: 'http://ok.public.test/alive',
            headers: { host: 'ok.public.test' },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.once('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
          },
        );
        req.once('error', rejectBody);
        req.end();
      });
      expect(aliveBody).toBe('alive');
    } finally {
      await resilientProxy.close();
      await new Promise<void>((r) => rawUpstream.close(() => r()));
    }
  });

  it('R2-B2: pinnedNodeTransport falls back across dual-stack [::1, 127.0.0.1], decodes gzip/br/stacked responses, and handles empty compressed bodies without Z_BUF_ERROR', async () => {
    const server = createHttpServer((req, res) => {
      if (req.url === '/gzip') {
        const body = gzipSync(Buffer.from(JSON.stringify({ ok: true, enc: 'gzip' }), 'utf8'));
        res.writeHead(200, {
          'content-type': 'application/json',
          'content-encoding': 'gzip',
          'content-length': String(body.byteLength),
        });
        res.end(body);
        return;
      }
      if (req.url === '/br') {
        const body = brotliCompressSync(Buffer.from('hello-brotli-pinned', 'utf8'));
        res.writeHead(200, {
          'content-type': 'text/plain',
          'content-encoding': 'br',
          'content-length': String(body.byteLength),
        });
        res.end(body);
        return;
      }
      if (req.url === '/stacked') {
        const body = brotliCompressSync(gzipSync(Buffer.from('stacked-ok', 'utf8')));
        res.writeHead(200, {
          'content-type': 'text/plain',
          'content-encoding': 'gzip, br',
          'content-length': String(body.byteLength),
        });
        res.end(body);
        return;
      }
      if (req.url === '/empty-gzip-cl0') {
        res.writeHead(200, {
          'content-type': 'text/plain',
          'content-encoding': 'gzip',
          'content-length': '0',
        });
        res.end();
        return;
      }
      if (req.url === '/empty-gzip-chunked') {
        res.writeHead(200, {
          'content-type': 'text/plain',
          'content-encoding': 'gzip',
          'transfer-encoding': 'chunked',
        });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('dual-stack-ok');
    });
    // Listen strictly on IPv4 127.0.0.1 so ::1 gets ECONNREFUSED and Happy Eyeballs must fall back to 127.0.0.1.
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const port = (server.address() as { port: number }).port;
    try {
      const dualStackRes = await fetchWithSsrfGuard(`http://localhost:${port}/dual`, {
        allowPrivateHosts: ['localhost'],
        dnsLookup: async () => [
          { address: '::1', family: 6 },
          { address: '127.0.0.1', family: 4 },
        ],
      });
      expect(dualStackRes.response.status).toBe(200);
      expect(await dualStackRes.response.text()).toBe('dual-stack-ok');

      const gzipRes = await fetchWithSsrfGuard(`http://127.0.0.1:${port}/gzip`, {
        allowPrivateHosts: ['127.0.0.1'],
      });
      expect(gzipRes.response.status).toBe(200);
      expect(gzipRes.response.headers.get('content-encoding')).toBeNull();
      expect(await gzipRes.response.json()).toEqual({ ok: true, enc: 'gzip' });

      const brRes = await fetchWithSsrfGuard(`http://127.0.0.1:${port}/br`, {
        allowPrivateHosts: ['127.0.0.1'],
      });
      expect(brRes.response.status).toBe(200);
      expect(brRes.response.headers.get('content-encoding')).toBeNull();
      expect(await brRes.response.text()).toBe('hello-brotli-pinned');

      const stackedRes = await fetchWithSsrfGuard(`http://127.0.0.1:${port}/stacked`, {
        allowPrivateHosts: ['127.0.0.1'],
      });
      expect(stackedRes.response.status).toBe(200);
      expect(await stackedRes.response.text()).toBe('stacked-ok');

      // Early cancellation of stacked compressed stream cleanly tears down without hanging/leaking.
      const cancelRes = await fetchWithSsrfGuard(`http://127.0.0.1:${port}/stacked`, {
        allowPrivateHosts: ['127.0.0.1'],
      });
      await cancelRes.response.body?.cancel();

      // Empty 0-byte compressed responses (both Content-Length: 0 and chunked) must NOT throw Z_BUF_ERROR.
      for (const emptyPath of ['/empty-gzip-cl0', '/empty-gzip-chunked']) {
        const emptyRes = await fetchWithSsrfGuard(`http://127.0.0.1:${port}${emptyPath}`, {
          allowPrivateHosts: ['127.0.0.1'],
        });
        expect(emptyRes.response.status).toBe(200);
        expect(emptyRes.response.headers.get('content-encoding')).toBeNull();
        expect(await emptyRes.response.text()).toBe('');
      }
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  it('R2-M3/M5: saved allowPrivateHost profile test uses its real vault key (not local-ollama), and LAN image provider cannot pivot downloads to loopback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-r2-lan-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    const vault = new SealedVault(join(dir, 'vault', 'vault.enc'));
    vault.create('r2-lan-test-master-key-1234567890');
    vault.setSecret('cred://prv_lan', 'sk-real-lan-token-secret', { namespace: 'model' });

    const seenAuthHeaders: Array<string | null> = [];
    let returnedImageUrl = 'http://127.0.0.1:9999/host-secret.png';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const hdrs = new Headers(init?.headers);
      seenAuthHeaders.push(hdrs.get('authorization'));
      if (url.endsWith('/images/generations')) {
        return new Response(JSON.stringify({ data: [{ url: returnedImageUrl }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          id: 'chatcmpl_1',
          object: 'chat.completion',
          created: 1_700_000_000,
          model: 'lan-model',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'OK' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    try {
      const gateway = new ModelGateway({ db, vault, catalog: {} });
      await gateway.updateProvidersV2Config({
        version: 2,
        providers: [
          {
            id: 'prv_lan',
            name: 'LAN Proxy',
            providerKind: 'openai_compatible',
            apiProtocol: 'openai_chat',
            baseUrl: 'http://192.168.1.50:8000/v1',
            allowPrivateHost: true,
            credentialHandle: 'cred://prv_lan',
            enabled: true,
            models: [
              {
                id: 'prof_lan',
                modelId: 'lan-model',
                label: 'LAN Model',
                kind: 'chat',
                reasoningEffort: 'default',
                inputCostPer1M: 0,
                outputCostPer1M: 0,
                enabled: true,
              },
            ],
          },
        ],
        assignments: { primaryModelRef: 'prv_lan:prof_lan', dialogue: 'prv_lan:prof_lan' },
        mediaGeneration: {
          enabled: true,
          provider: 'openai_compatible',
          profileId: 'prv_lan:prof_lan',
          modelId: 'lan-image',
          baseUrl: 'http://192.168.1.50:8000/v1',
          credentialHandle: 'cred://prv_lan',
          allowPrivateHost: true,
        },
      });

      // Major 3: testing a saved allowPrivateHost profile via profileId MUST send the real vault key.
      const testRes = await gateway.testConnection({ profileId: 'prv_lan:prof_lan' });
      expect(testRes.ok).toBe(true);
      expect(seenAuthHeaders[0]).toBe('Bearer sk-real-lan-token-secret');

      // Major 5 + Minor 1: LAN media provider returning host-loopback OR same-host different-port URL MUST fail with ERR_SSRF_BLOCKED.
      for (const pivotUrl of [
        'http://127.0.0.1:9999/host-secret.png',
        'http://192.168.1.50:9222/json',
      ]) {
        returnedImageUrl = pivotUrl;
        await expect(
          gateway.generateAvatarImage({
            prompt: 'test avatar',
            runId: 'run_avatar_ssrf',
            traceId: 'tr_avatar_ssrf',
          }),
        ).rejects.toThrow(/blocked|ssrf|private|internal/i);
      }
    } finally {
      fetchSpy.mockRestore();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('H4/M3: confines /api/plugins/import directory source to workspaceDataDir for both relative and absolute paths', async () => {
    const ctx = setupPhase0App();
    const outsideDir = mkdtempSync(join(tmpdir(), 'ailora-outside-plugin-'));
    try {
      const writePluginDir = (dir: string, name: string) => {
        mkdirSync(join(dir, 'skills', 'hello'), { recursive: true });
        writeFileSync(
          join(dir, 'plugin.json'),
          JSON.stringify({
            $schema: AGENT_PLUGIN_SCHEMA_URL,
            name,
            version: '1.0.0',
            description: 'Test plugin',
            displayName: 'Test Plugin',
          }),
        );
        writeFileSync(
          join(dir, 'skills', 'hello', 'SKILL.md'),
          '---\nname: Hello\ndescription: Test skill\n---\nSay hello.\n',
        );
      };

      const insideDir = join(ctx.dir, 'staged-local', 'inside-plugin');
      writePluginDir(insideDir, 'inside-plugin');
      writePluginDir(outsideDir, 'outside-plugin');

      // Outside host directory is rejected with 403.
      const outsideRes = await ctx.app.request('/api/plugins/import', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({ source: 'directory', directory_path: outsideDir }),
      });
      expect(outsideRes.status).toBe(403);

      // Relative path inside workspaceDataDir succeeds.
      const relRes = await ctx.app.request('/api/plugins/import', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({ source: 'directory', directory_path: 'staged-local/inside-plugin' }),
      });
      expect(relRes.status).toBe(201);

      // Absolute path inside workspaceDataDir also succeeds.
      const absRes = await ctx.app.request('/api/plugins/import', {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify({ source: 'directory', directory_path: insideDir }),
      });
      expect(absRes.status).toBe(201);
    } finally {
      ctx.cleanup();
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});
