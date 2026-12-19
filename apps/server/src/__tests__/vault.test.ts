import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AiloraError } from '@ailora/protocol';
import {
  SealedVault,
  SecretRedactor,
  fetchWithSsrfGuard,
  isBlockedIpAddress,
  validateOutboundUrl,
} from '../vault/index.js';

describe('apps/server SealedVault crypto & redaction', () => {
  it('seals, unlocks, rotates master key, and rejects tampered ciphertext or wrong keys', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-vault-'));
    const vaultPath = join(dir, 'vault.enc');
    const redactor = new SecretRedactor();
    const secretVal = 'secret_github_pat_example_99887766';

    try {
      const vault = new SealedVault(vaultPath, redactor);
      vault.create('initial-strong-master-key-1234');
      vault.setSecret('cred://github-ro', secretVal);
      expect(vault.getSecret('cred://github-ro')).toBe(secretVal);
      expect(redactor.redactString(`Header token ${secretVal}`)).toBe('Header token [REDACTED]');

      // Rotate master key and re-open in fresh instance
      vault.rotateMasterKey('initial-strong-master-key-1234', 'rotated-strong-master-key-5678');
      vault.lock();
      expect(() => vault.getSecret('cred://github-ro')).toThrowError(AiloraError);

      const vault2 = new SealedVault(vaultPath);
      expect(() => vault2.unlock('initial-strong-master-key-1234')).toThrowError(AiloraError);
      vault2.unlock('rotated-strong-master-key-5678');
      expect(vault2.getSecret('cred://github-ro')).toBe(secretVal);
      vault2.lock();

      // Tampering payload auth tag fails closed
      const raw = JSON.parse(readFileSync(vaultPath, 'utf8')) as {
        payload: { tag_b64: string };
      };
      const corruptedTag = Buffer.from(raw.payload.tag_b64, 'base64');
      corruptedTag[0] = (corruptedTag[0] ?? 0) ^ 0xff;
      raw.payload.tag_b64 = corruptedTag.toString('base64');
      writeFileSync(vaultPath, JSON.stringify(raw), 'utf8');

      const vault3 = new SealedVault(vaultPath);
      expect(() => vault3.unlock('rotated-strong-master-key-5678')).toThrowError(AiloraError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('redacts sensitive headers, token prefixes, and circular error objects safely', () => {
    const redactor = new SecretRedactor();
    const synthOpenAi = ['sk-test', '1234567890abcdef'].join('');
    const synthGh = ['ghp_', 'a'.repeat(30)].join('');
    const synthGoogle = ['AIza', 'SyDummyKeyValue123456'].join('');
    const circular: Record<string, unknown> = {
      headers: {
        Authorization: 'Bearer top.secret.jwt.token',
        'x-api-key': synthOpenAi,
      },
      msg: `token ${synthGh} leaked ${synthGoogle}`,
    };
    circular['self'] = circular;

    const clean = redactor.redactValue(circular) as Record<string, unknown>;
    const headers = clean['headers'] as Record<string, unknown>;
    expect(headers['Authorization']).toBe('[REDACTED]');
    expect(headers['x-api-key']).toBe('[REDACTED]');
    expect(clean['msg']).toBe('token [REDACTED] leaked [REDACTED]');
    expect(clean['self']).toBe('[Circular]');
  });
});

describe('apps/server SSRF & DNS rebinding defense', () => {
  it('blocks loopback, RFC1918, metadata IPs, IPv6 ULA/mapped, and bad schemes', async () => {
    for (const ip of [
      '127.0.0.1',
      '10.2.3.4',
      '169.254.169.254',
      '172.16.0.5',
      '192.168.1.10',
      '100.64.1.1',
      '::1',
      'fc00::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::7f00:1',
      '::10.2.3.4',
      '64:ff9b::127.0.0.1',
      '64:ff9b::7f00:1',
      '64:ff9b::10.2.3.4',
    ]) {
      expect(isBlockedIpAddress(ip), `Expected ${ip} blocked`).toBe(true);
    }
    expect(isBlockedIpAddress('93.184.216.34')).toBe(false);
    expect(isBlockedIpAddress('::8.8.8.8')).toBe(false);
    expect(isBlockedIpAddress('64:ff9b::8.8.8.8')).toBe(false);

    await expect(validateOutboundUrl('file:///etc/passwd')).rejects.toThrowError(AiloraError);
    await expect(
      validateOutboundUrl('https://evil.example/api', {
        dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }],
      }),
    ).rejects.toThrowError(AiloraError);
  });

  it('re-validates HTTP redirects and permits explicit local allowlist overrides', async () => {
    await expect(
      fetchWithSsrfGuard('https://public.example/start', {
        dnsLookup: async (host) =>
          host === 'public.example'
            ? [{ address: '93.184.216.34', family: 4 }]
            : [{ address: '127.0.0.1', family: 4 }],
        transport: async () =>
          new Response(null, {
            status: 302,
            headers: { location: 'http://internal.localhost/secret' },
          }),
      }),
    ).rejects.toThrowError(AiloraError);

    const allowed = await validateOutboundUrl('http://localhost:11434/api/tags', {
      allowPrivateHosts: ['localhost'],
      dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
    });
    expect(allowed.pinnedAddress).toBe('127.0.0.1');

    const allowedDirectIp = await validateOutboundUrl('http://127.0.0.1:11434/api/tags', {
      allowPrivateHosts: ['127.0.0.1'],
    });
    expect(allowedDirectIp.pinnedAddress).toBe('127.0.0.1');
  });
});
