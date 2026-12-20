import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOutboundHttpGuard } from '../capabilities/outbound-guard.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

describe('ADR-0071 OutboundHttpGuard SSRF, redirect, caps and credential injection', () => {
  it('blocks non-HTTPS, credentials, private/loopback/metadata literals and private DNS answers', async () => {
    const guard = createOutboundHttpGuard({
      dnsLookup: async (hostname) => {
        if (hostname === 'rebind.test') return [{ address: '127.0.0.1', family: 4 }];
        if (hostname === 'private-v6.test') return [{ address: 'fe80::1', family: 6 }];
        if (hostname === 'public.test') return [{ address: '93.184.216.34', family: 4 }];
        return [{ address: '10.0.0.5', family: 4 }];
      },
    });
    const blocked = [
      'http://example.com/',
      'ftp://example.com/',
      'https://user:pass@example.com/',
      'https://localhost/',
      'https://sub.localhost/',
      'https://127.0.0.1/',
      'https://10.0.0.5/',
      'https://192.168.1.20/',
      'https://169.254.169.254/latest/meta-data/',
      'https://[::1]/',
      'https://[fe80::1]/',
      'https://rebind.test/',
      'https://private-v6.test/',
      'https://unknown-private.test/',
    ];
    for (const url of blocked) {
      await expect(guard.validate(url), url).rejects.toThrow(
        /blocked|forbidden|disallowed|https|credentials/i,
      );
    }
    const ok = await guard.validate('https://public.test/a');
    expect(ok).toMatchObject({ pinnedAddress: '93.184.216.34', family: 4 });
  });

  it('resolves DNS once per request, pins the validated address, strips sensitive headers and caps bytes', async () => {
    let lookups = 0;
    const observed: Array<{ url: string; pinnedAddress: string; headers: Record<string, string> }> =
      [];
    const guard = createOutboundHttpGuard({
      dnsLookup: async () => {
        lookups += 1;
        // A rebinding resolver would swap to loopback on a second lookup; the guard must pin
        // the single validated answer and never consult DNS again.
        return lookups === 1
          ? [{ address: '93.184.216.34', family: 4 }]
          : [{ address: '127.0.0.1', family: 4 }];
      },
      transport: async (req) => {
        observed.push({
          url: req.url.toString(),
          pinnedAddress: req.pinnedAddress,
          headers: { ...req.headers },
        });
        return {
          status: 200,
          headers: {
            'content-type': 'text/plain',
            'set-cookie': 'session=secret',
            authorization: 'Bearer secret',
            'x-trace': 'ok',
          },
          body: 'A'.repeat(200),
        };
      },
    });
    const res = await guard.fetch({
      url: 'https://pinned.test/path?q=1',
      maxBytes: 32,
      headers: {
        'X-Custom': 'yes',
        Host: 'evil.test',
        Cookie: 'sid=secret',
        Authorization: 'Bearer input-secret',
        'Content-Type': 'application/json',
      },
    });
    expect(lookups).toBe(1);
    expect(observed[0]).toBeDefined();
    expect(observed[0]!.pinnedAddress).toBe('93.184.216.34');
    expect(observed[0]!.url).toBe('https://pinned.test/path?q=1');
    expect(observed[0]!.headers['x-custom']).toBeUndefined();
    expect(observed[0]!.headers['cookie']).toBeUndefined();
    expect(observed[0]!.headers['authorization']).toBeUndefined();
    expect(observed[0]!.headers['host']).toBeUndefined();
    expect(observed[0]!.headers['content-type']).toBe('application/json');
    expect(res).toMatchObject({
      status: 200,
      bytes: 200,
      truncated: true,
      pinnedAddress: '93.184.216.34',
    });
    expect(res.bodyText).toHaveLength(32);
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(res.headers['authorization']).toBeUndefined();
    expect(res.headers['x-trace']).toBe('ok');
  });

  it('rejects redirects and aborts oversized/slow transports fail-closed', async () => {
    const redirectGuard = createOutboundHttpGuard({
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      transport: async () => ({
        status: 302,
        headers: { location: 'https://evil.test/' },
        body: '',
      }),
    });
    await expect(redirectGuard.fetch({ url: 'https://public.test/' })).rejects.toThrow(
      /Redirects are disabled/i,
    );

    const slowGuard = createOutboundHttpGuard({
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      transport: async (req) =>
        await new Promise((_resolve, reject) => {
          req.signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    });
    await expect(slowGuard.fetch({ url: 'https://public.test/', timeoutMs: 1000 })).rejects.toThrow(
      /timed out|timeout|ERR_TIMEOUT/i,
    );
    await expect(
      slowGuard.fetch({ url: 'https://public.test/', timeoutMs: 1000 }),
    ).rejects.toMatchObject({ code: 'ERR_TIMEOUT' });

    // Outer cancellation is reported as ERR_CANCELLED, not timeout.
    const abortController = new AbortController();
    const aborted = slowGuard.fetch({
      url: 'https://public.test/',
      timeoutMs: 5000,
      signal: abortController.signal,
    });
    setTimeout(() => abortController.abort(), 20);
    await expect(aborted).rejects.toMatchObject({ code: 'ERR_CANCELLED' });
  });

  it('injects injected cred:// only inside the guard and redacts the secret', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-p5-guard-vault-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
    vault.create('phase5-outbound-guard-master-key');
    cleanups.push(() => vault.lock());
    vault.setSecret('cred://a2a', 'sk-a2a-secret-value');
    const redactor = new SecretRedactor();
    let capturedHeaders: Record<string, string> = {};
    const guard = createOutboundHttpGuard({
      vault,
      redactor,
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      transport: async (req) => {
        capturedHeaders = { ...req.headers };
        return {
          status: 200,
          headers: { 'x-echo': 'sk-a2a-secret-value' },
          body: 'ok sk-a2a-secret-value',
        };
      },
    });
    const credentialRes = await guard.fetch({
      url: 'https://public.test/',
      credentialHandle: 'cred://a2a',
      credentialHeader: 'x-api-key',
      credentialPrefix: '',
    });
    expect(capturedHeaders['x-api-key']).toBe('sk-a2a-secret-value');
    expect(credentialRes.bodyText).not.toContain('sk-a2a-secret-value');
    expect(credentialRes.headers['x-echo']).not.toContain('sk-a2a-secret-value');
    const stripped = redactor.redactString('token sk-a2a-secret-value leaked');
    expect(stripped).not.toContain('sk-a2a-secret-value');

    // Locked vault / missing credential fails closed.
    vault.lock();
    await expect(
      guard.fetch({ url: 'https://public.test/', credentialHandle: 'cred://a2a' }),
    ).rejects.toThrow();
  });
});
