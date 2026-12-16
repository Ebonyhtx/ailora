import { describe, expect, it } from 'vitest';
import { AiloraError } from '@ailora/protocol';
import { loadServerConfig } from '../config/env.js';
import { configureOutboundProxy, normalizeProxyEnvironment } from '../config/network-proxy.js';

describe('apps/server loadServerConfig', () => {
  it('loads safe development defaults and private egress allowlist', () => {
    const cfg = loadServerConfig({
      NODE_ENV: 'test',
      AILORA_ALLOW_PRIVATE_EGRESS_HOSTS: 'localhost, ollama.local ',
    });
    expect(cfg.nodeEnv).toBe('test');
    expect(cfg.port).toBe(8080);
    expect(cfg.host).toBe('127.0.0.1');
    expect(cfg.maxConcurrentRuns).toBe(3);
    expect(cfg.allowPrivateEgressHosts).toEqual(['localhost', 'ollama.local']);
  });

  it('rejects weak or missing production keys and invalid ports', () => {
    expect(() =>
      loadServerConfig({
        NODE_ENV: 'production',
        AILORA_MASTER_KEY: 'too-short',
        AILORA_BROKER_SECRET: 'x'.repeat(32),
      }),
    ).toThrowError(AiloraError);

    expect(() =>
      loadServerConfig({
        NODE_ENV: 'production',
        AILORA_MASTER_KEY: 'm'.repeat(32),
        AILORA_BROKER_SECRET: 'b'.repeat(32),
        AILORA_PORT: '99999',
      }),
    ).toThrowError(AiloraError);
  });

  it('normalizes standard proxy env vars and always bypasses loopback services', () => {
    expect(normalizeProxyEnvironment({})).toBeNull();
    const normalized = normalizeProxyEnvironment({
      HTTPS_PROXY: 'http://172.27.80.1:17897',
      NO_PROXY: 'api.deepseek.com',
    });
    expect(normalized?.HTTP_PROXY).toBeUndefined();
    expect(normalized?.HTTPS_PROXY).toBe('http://172.27.80.1:17897');
    expect(normalized?.https_proxy).toBe('http://172.27.80.1:17897');
    expect(normalized?.NO_PROXY).toBe('api.deepseek.com,localhost,127.0.0.1,::1');
    expect(normalized?.no_proxy).toBe('api.deepseek.com,localhost,127.0.0.1,::1');

    const lowercaseFallback = normalizeProxyEnvironment({
      HTTPS_PROXY: '   ',
      https_proxy: 'http://127.0.0.1:7897',
      NO_PROXY: '',
      no_proxy: 'api.example.com',
    });
    expect(lowercaseFallback?.HTTPS_PROXY).toBe('http://127.0.0.1:7897');
    expect(lowercaseFallback?.NO_PROXY).toBe('api.example.com,localhost,127.0.0.1,::1');
  });

  it('applies and cleanly restores Node global outbound proxy configuration', () => {
    const disabled = configureOutboundProxy({});
    expect(disabled.applied).toBe(false);
    expect(() => disabled.restore()).not.toThrow();

    const configured = configureOutboundProxy({
      HTTP_PROXY: 'http://172.27.80.1:17897',
      HTTPS_PROXY: 'http://172.27.80.1:17897',
      NO_PROXY: 'api.deepseek.com',
    });
    try {
      expect(configured.applied).toBe(true);
      expect(configured.error).toBeUndefined();
      expect(typeof configured.restore).toBe('function');
    } finally {
      configured.restore();
    }
  });
});
