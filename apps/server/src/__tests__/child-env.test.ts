import { describe, expect, it } from 'vitest';
import { buildWorkerChildEnv } from '../worker/child-env.js';

describe('apps/server worker child-process environment allowlist', () => {
  it('keeps platform basics but strips secrets, tokens, proxies and unrelated variables', () => {
    const env = buildWorkerChildEnv({
      PATH: 'bin',
      HOME: 'home',
      SystemRoot: 'sys',
      PATHEXT: '.EXE',
      LANG: 'zh_CN.UTF-8',
      AILORA_MASTER_KEY: 'master-key',
      AILORA_BROKER_SECRET: 'broker-secret',
      OPENAI_API_KEY: 'sk-test',
      GITHUB_TOKEN: 'ghp_test',
      AWS_SECRET_ACCESS_KEY: 'aws',
      HTTP_PROXY: 'http://proxy',
      DATABASE_URL: 'sqlite://x',
      RANDOM_UNRELATED: 'value',
    });
    expect(env).toEqual({
      PATH: 'bin',
      HOME: 'home',
      SystemRoot: 'sys',
      PATHEXT: '.EXE',
      LANG: 'zh_CN.UTF-8',
    });
    expect(Object.keys(env)).not.toContain('AILORA_MASTER_KEY');
    expect(Object.keys(env)).not.toContain('OPENAI_API_KEY');
    expect(Object.keys(env)).not.toContain('HTTP_PROXY');
  });

  it('ignores entries whose value is undefined', () => {
    const env = buildWorkerChildEnv({ PATH: 'bin', HOME: undefined });
    expect(env).toEqual({ PATH: 'bin' });
  });
});
