import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildOpaqueBundleCsp } from '@ailora/protocol';
import { chromium } from 'playwright-core';
import { describe, expect, it } from 'vitest';
import { HOST_SESSION_COOKIE_NAME, sessionCookieName } from '../interaction/routes/shared.js';

function resolveOpensslBinary(): string {
  if (process.platform === 'win32') {
    for (const candidate of [
      'C:\\Program Files\\Git\\usr\\bin\\openssl.exe',
      'C:\\Program Files\\OpenSSL-Win64\\bin\\openssl.exe',
    ]) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return 'openssl';
}

function makeSelfSignedCert(dir: string): { key: Buffer; cert: Buffer } | null {
  try {
    execFileSync(
      resolveOpensslBinary(),
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        join(dir, 'key.pem'),
        '-out',
        join(dir, 'cert.pem'),
        '-days',
        '1',
        '-subj',
        '//CN=*.example.test',
        '-addext',
        'subjectAltName=DNS:example.test,DNS:*.example.test,DNS:*.bundle.example.test',
      ],
      { stdio: 'ignore', timeout: 15_000 },
    );
    return {
      key: readFileSync(join(dir, 'key.pem')),
      cert: readFileSync(join(dir, 'cert.pem')),
    };
  } catch {
    return null;
  }
}

async function launchProbeBrowser(): Promise<Awaited<ReturnType<typeof chromium.launch>> | null> {
  const args = [
    '--host-resolver-rules=MAP *.example.test 127.0.0.1',
    // The local self-signed test server is reached directly; inherited system/Env proxies would
    // intercept and close the connection for this synthetic hostname.
    '--no-proxy-server',
  ];
  for (const channel of [undefined, 'chrome', 'msedge'] as const) {
    try {
      return await chromium.launch({
        headless: true,
        args,
        ...(channel ? { channel } : {}),
      });
    } catch {
      // Try the next installed Chromium channel.
    }
  }
  return null;
}

describe('Probe B3 browser cookie-tossing boundary', () => {
  it('keeps the __Host- main session cookie unshadowed and local storage isolated across bundle origins', async (ctx) => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-cookie-probe-'));
    const cert = makeSelfSignedCert(dir);
    if (!cert) {
      rmSync(dir, { recursive: true, force: true });
      ctx.skip('openssl is unavailable for the local HTTPS probe certificate');
      return;
    }
    const browser = await launchProbeBrowser();
    if (!browser) {
      rmSync(dir, { recursive: true, force: true });
      ctx.skip('no Chromium/Chrome/Edge channel is installed for the browser probe');
      return;
    }
    const server = createHttpsServer({ key: cert.key, cert: cert.cert }, (req, res) => {
      const host = (req.headers.host ?? '').split(':')[0] ?? '';
      const path = new URL(req.url ?? '/', 'https://localhost').pathname;
      res.setHeader('content-type', 'text/html; charset=utf-8');
      if (host === 'main.example.test' && path === '/login') {
        res.setHeader(
          'set-cookie',
          `${HOST_SESSION_COOKIE_NAME}=real; HttpOnly; Secure; SameSite=Strict; Path=/`,
        );
        res.end('<html><body>login</body></html>');
        return;
      }
      if (host === 'a.bundle.example.test' && path === '/run') {
        res.end(`<html><body><script>
            try { document.cookie = 'ailora_session=evil-main; Domain=example.test; Path=/'; } catch (e) {}
            try { document.cookie = 'peer_cookie=from-a; Domain=bundle.example.test; Path=/'; } catch (e) {}
            try { document.cookie = '__Host-ailora_session=evil; Domain=example.test; Path=/'; } catch (e) {}
            try { localStorage.setItem('bundle_secret', 'from-a'); } catch (e) {}
            document.body.textContent = 'A_COOKIE=' + document.cookie;
          </script></body></html>`);
        return;
      }
      if (host === 'b.bundle.example.test' && path === '/run') {
        res.end(`<html><body><script>
            let ls = null;
            try { ls = localStorage.getItem('bundle_secret'); } catch (e) { ls = 'error'; }
            document.body.textContent = 'B_COOKIE=' + document.cookie + '|B_LS=' + String(ls);
          </script></body></html>`);
        return;
      }
      if (host === 'main.example.test' && path === '/read') {
        res.end(`<html><body><script>
            document.body.textContent = 'MAIN_JS_COOKIE=' + document.cookie;
          </script></body></html>`);
        return;
      }
      res.end(`<html><body>ECHO=${req.headers.cookie ?? ''}</body></html>`);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      expect(sessionCookieName(true)).toBe(HOST_SESSION_COOKIE_NAME);
      const context = await browser.newContext({ ignoreHTTPSErrors: true });
      const page = await context.newPage();
      await page.goto(`https://main.example.test:${port}/login`);
      await page.goto(`https://main.example.test:${port}/echo`);
      expect(await page.textContent('body')).toContain(`${HOST_SESSION_COOKIE_NAME}=real`);

      await page.goto(`https://a.bundle.example.test:${port}/run`);
      expect(await page.textContent('body')).toContain('ailora_session=evil-main');
      await page.goto(`https://a.bundle.example.test:${port}/echo`);
      const aCookieHeader = (await page.textContent('body')) ?? '';
      expect(aCookieHeader).toContain('ailora_session=evil-main');
      expect(aCookieHeader).toContain('peer_cookie=from-a');
      expect(aCookieHeader).not.toContain(`${HOST_SESSION_COOKIE_NAME}=evil`);

      await page.goto(`https://b.bundle.example.test:${port}/run`);
      const bBody = (await page.textContent('body')) ?? '';
      expect(bBody).toContain('B_LS=null');
      expect(bBody).toContain('peer_cookie=from-a');

      await page.goto(`https://main.example.test:${port}/read`);
      const mainJsCookie = (await page.textContent('body')) ?? '';
      expect(mainJsCookie).toContain('ailora_session=evil-main');
      expect(mainJsCookie).not.toContain(HOST_SESSION_COOKIE_NAME);
      await page.goto(`https://main.example.test:${port}/echo`);
      const mainCookieHeader = (await page.textContent('body')) ?? '';
      expect(mainCookieHeader).toContain(`${HOST_SESSION_COOKIE_NAME}=real`);
      expect(mainCookieHeader).toContain('ailora_session=evil-main');
      expect(mainCookieHeader).not.toMatch(/__Host-ailora_session=evil/);
      await context.close();
    } finally {
      await browser.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  }, 45_000);

  it('enforces an opaque origin via CSP sandbox when a fallback URL is opened top-level', async (ctx) => {
    let port = 0;
    const server = createHttpServer((req, res) => {
      const tokenPrefix = `http://127.0.0.1:${port}/bundle-preview/tok/`;
      const csp = buildOpaqueBundleCsp(tokenPrefix, 'http://main.example.test');
      if (req.url === '/bundle-preview/tok/index.html') {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-security-policy': csp,
        });
        res.end(
          '<!doctype html><html><body><script src="/bundle-preview/tok/app.js"></script></body></html>',
        );
        return;
      }
      if (req.url === '/bundle-preview/tok/app.js') {
        res.writeHead(200, {
          'content-type': 'application/javascript; charset=utf-8',
          'content-security-policy': csp,
        });
        res.end(`document.body.dataset.ran = '1';
          document.body.dataset.origin = String(window.origin);
          try { localStorage.getItem('x'); document.body.dataset.storage = 'allowed'; }
          catch (error) { document.body.dataset.storage = 'blocked'; }`);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    port = typeof address === 'object' && address ? address.port : 0;
    const browser = await launchProbeBrowser();
    if (!browser) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      ctx.skip('no Chromium/Chrome/Edge channel is installed for the browser probe');
      return;
    }
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(`http://127.0.0.1:${port}/bundle-preview/tok/index.html`);
      await page.waitForSelector('body[data-ran="1"]', {
        state: 'attached',
        timeout: 5_000,
      });
      const sandbox = (await page.evaluate(
        '({ origin: document.body.dataset.origin, storage: document.body.dataset.storage })',
      )) as { origin: string | undefined; storage: string | undefined };
      expect(sandbox.origin).toBe('null');
      expect(sandbox.storage).toBe('blocked');
      await context.close();
    } finally {
      await browser.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 30_000);
});
