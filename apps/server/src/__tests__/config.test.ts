import { describe, expect, it } from 'vitest';
import { AiloraError } from '@ailora/protocol';
import { loadServerConfig } from '../config/env.js';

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
});
