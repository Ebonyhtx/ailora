import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AiloraError } from '@ailora/protocol';
import {
  isLocalLoopbackDeployment,
  isLoopbackHost,
  isValidOriginHost,
  loadServerConfig,
} from '../config/env.js';
import { buildBrowserChildEnv, buildWorkerChildEnv } from '../config/child-env.js';
import { configureOutboundProxy, normalizeProxyEnvironment } from '../config/network-proxy.js';
import {
  buildCliEffectiveEnv,
  isDirectCliInvocation,
  isPathInsideDir,
  isSafeBrowserLaunchUrl,
  parseCliArgs,
  resolveDefaultUserDataDir,
} from '../cli.js';
import { resolveVaultSealKeyPath } from '../vault/index.js';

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
    expect(cfg.browserBrokerManaged).toBe(true);
    expect(
      loadServerConfig({ NODE_ENV: 'test', AILORA_BROWSER_BROKER_MANAGED: 'false' })
        .browserBrokerManaged,
    ).toBe(false);
  });

  it('derives public origin from environment/domain and distinguishes loopback vs non-loopback production', () => {
    expect(loadServerConfig({ NODE_ENV: 'test' }).publicOrigin).toBe('http://localhost:8080');

    // Zero-Docker loopback production requires neither AILORA_MASTER_KEY nor AILORA_BROKER_SECRET,
    // defaults to http://localhost:<port>, http://bundle.localhost:<port>, and allows loopback runner.
    const zeroDockerLocal = loadServerConfig({
      NODE_ENV: 'production',
      AILORA_PORT: '9090',
      AILORA_RUNNER_ENABLED: 'true',
    });
    expect(zeroDockerLocal.isLocalLoopback).toBe(true);
    expect(zeroDockerLocal.sandboxEnabled).toBe(false);
    expect(zeroDockerLocal.publicOrigin).toBe('http://localhost:9090');
    expect(zeroDockerLocal.bundleOrigin?.origin).toBe('http://bundle.localhost:9090');
    expect(zeroDockerLocal.browserIdleTimeoutMs).toBe(300_000);
    expect(zeroDockerLocal.browserNoSandbox).toBe(false);
    expect(zeroDockerLocal.runnerEnabled).toBe(true);

    // Non-loopback Docker Compose production (AILORA_HOST=0.0.0.0) retains strict https + secret gates.
    const productionDockerLocal = loadServerConfig({
      NODE_ENV: 'production',
      AILORA_HOST: '0.0.0.0',
      AILORA_MASTER_KEY: 'm'.repeat(32),
      AILORA_SANDBOX_BROKER_URL: 'http://sandbox-broker:9000',
      AILORA_BROKER_SECRET: 'b'.repeat(32),
    });
    expect(productionDockerLocal.isLocalLoopback).toBe(false);
    expect(productionDockerLocal.sandboxEnabled).toBe(true);
    expect(productionDockerLocal.publicOrigin).toBe('https://localhost');

    const productionDomain = loadServerConfig({
      NODE_ENV: 'production',
      AILORA_DOMAIN: 'ailora.example',
      AILORA_MASTER_KEY: 'm'.repeat(32),
    });
    expect(productionDomain.isLocalLoopback).toBe(false);
    expect(productionDomain.publicOrigin).toBe('https://ailora.example');
    expect(
      loadServerConfig({
        NODE_ENV: 'test',
        AILORA_PUBLIC_ORIGIN: 'http://127.0.0.1:5173',
      }).publicOrigin,
    ).toBe('http://127.0.0.1:5173');
  });

  it('rejects a public main origin under the bundle preview host namespace', () => {
    expect(() =>
      loadServerConfig({
        NODE_ENV: 'production',
        AILORA_DOMAIN: 'ailora.example',
        AILORA_BUNDLE_ORIGIN: 'https://bundle.ailora.example',
        AILORA_PUBLIC_ORIGIN: 'https://x.bundle.ailora.example',
        AILORA_MASTER_KEY: 'm'.repeat(32),
        AILORA_BROKER_SECRET: 'b'.repeat(32),
      }),
    ).toThrowError(/under AILORA_BUNDLE_ORIGIN/);
    const cfg = loadServerConfig({
      NODE_ENV: 'production',
      AILORA_DOMAIN: 'ailora.example',
      AILORA_PUBLIC_ORIGIN: 'https://app.ailora.example',
      AILORA_MASTER_KEY: 'm'.repeat(32),
      AILORA_BROKER_SECRET: 'b'.repeat(32),
    });
    expect(cfg.bundleOrigin?.hostname).toBe('bundle.ailora.example');
    expect(cfg.publicOrigin).toBe('https://app.ailora.example');
  });

  it('rejects weak or missing production keys, broker secret when broker URL is active, and invalid ports', () => {
    // Explicit weak master key is rejected even on loopback.
    expect(() =>
      loadServerConfig({
        NODE_ENV: 'production',
        AILORA_MASTER_KEY: 'too-short',
      }),
    ).toThrowError(AiloraError);

    // Non-loopback production requires AILORA_MASTER_KEY even without broker.
    expect(() =>
      loadServerConfig({
        NODE_ENV: 'production',
        AILORA_HOST: '0.0.0.0',
      }),
    ).toThrowError(/AILORA_MASTER_KEY/);

    // Broker URL in production requires AILORA_BROKER_SECRET (>=32 chars).
    expect(() =>
      loadServerConfig({
        NODE_ENV: 'production',
        AILORA_SANDBOX_BROKER_URL: 'http://sandbox-broker:9000',
      }),
    ).toThrowError(/AILORA_BROKER_SECRET/);

    // Explicit AILORA_SANDBOX_ENABLED=true without AILORA_SANDBOX_BROKER_URL fails closed.
    expect(() =>
      loadServerConfig({
        NODE_ENV: 'production',
        AILORA_SANDBOX_ENABLED: 'true',
      }),
    ).toThrowError(/AILORA_SANDBOX_ENABLED=true requires AILORA_SANDBOX_BROKER_URL/);

    // Explicit weak AILORA_BROKER_SECRET is rejected even on loopback production.
    expect(() =>
      loadServerConfig({
        NODE_ENV: 'production',
        AILORA_BROKER_SECRET: 'too-short',
      }),
    ).toThrowError(/AILORA_BROKER_SECRET/);

    // Non-loopback AILORA_PUBLIC_ORIGIN disables isLocalLoopback even when bind host/domain are loopback.
    expect(() =>
      loadServerConfig({
        NODE_ENV: 'production',
        AILORA_HOST: '127.0.0.1',
        AILORA_DOMAIN: 'localhost',
        AILORA_PUBLIC_ORIGIN: 'https://ailora.example',
      }),
    ).toThrowError(/AILORA_MASTER_KEY/);

    const behindProxy = loadServerConfig({
      NODE_ENV: 'production',
      AILORA_HOST: '127.0.0.1',
      AILORA_DOMAIN: 'localhost',
      AILORA_PUBLIC_ORIGIN: 'https://ailora.example',
      AILORA_MASTER_KEY: 'm'.repeat(32),
    });
    expect(behindProxy.isLocalLoopback).toBe(false);
    expect(behindProxy.bundleOrigin).toBeUndefined();

    expect(() =>
      loadServerConfig({
        NODE_ENV: 'production',
        AILORA_HOST: '127.0.0.1',
        AILORA_DOMAIN: 'localhost',
        AILORA_PUBLIC_ORIGIN: 'https://ailora.example',
        AILORA_BUNDLE_ORIGIN: 'http://bundle.localhost:8080',
        AILORA_MASTER_KEY: 'm'.repeat(32),
      }),
    ).toThrowError(/must use https/);

    expect(() =>
      loadServerConfig({
        NODE_ENV: 'production',
        AILORA_HOST: '127.0.0.1',
        AILORA_DOMAIN: 'localhost',
        AILORA_BUNDLE_ORIGIN: 'http://bundle.evil.example',
      }),
    ).toThrowError(/must use https/);

    expect(() =>
      loadServerConfig({
        NODE_ENV: 'production',
        AILORA_HOST: '127.0.0.1',
        AILORA_DOMAIN: 'localhost',
        AILORA_PUBLIC_ORIGIN: 'http://evil.example',
        AILORA_MASTER_KEY: 'm'.repeat(32),
        AILORA_RUNNER_ENABLED: 'true',
      }),
    ).toThrowError(/https public origin/);

    // Reject shell/CSP metacharacters in AILORA_PUBLIC_ORIGIN and AILORA_DOMAIN (B1).
    for (const badOrigin of [
      'http://a&calc.exe',
      'http://a%26calc.exe',
      'http://a;script-src.example',
      'http://a(b).example',
    ]) {
      expect(() => loadServerConfig({ AILORA_PUBLIC_ORIGIN: badOrigin })).toThrowError(AiloraError);
    }
    expect(() => loadServerConfig({ AILORA_DOMAIN: 'a&calc.exe' })).toThrowError(AiloraError);
    expect(() => loadServerConfig({ AILORA_DOMAIN: 'a;evil.example' })).toThrowError(AiloraError);
    expect(isValidOriginHost('localhost')).toBe(true);
    expect(isValidOriginHost('[::1]')).toBe(true);
    expect(isValidOriginHost('a&calc.exe')).toBe(false);
    expect(isSafeBrowserLaunchUrl('http://localhost:8080')).toBe(true);
    expect(isSafeBrowserLaunchUrl('http://[::1]:8080')).toBe(true);
    expect(isSafeBrowserLaunchUrl('http://a&calc.exe')).toBe(false);
    expect(isSafeBrowserLaunchUrl('http://localhost:8080/path?a=1&b=2')).toBe(false);

    // Explicit AILORA_SANDBOX_ENABLED=false disables sandbox even if broker URL is set.
    const disabledSandbox = loadServerConfig({
      NODE_ENV: 'production',
      AILORA_SANDBOX_ENABLED: 'false',
      AILORA_SANDBOX_BROKER_URL: 'http://sandbox-broker:9000',
    });
    expect(disabledSandbox.sandboxEnabled).toBe(false);

    // Non-loopback production rejects http:// runner origin and http:// bundle origin.
    expect(() =>
      loadServerConfig({
        NODE_ENV: 'production',
        AILORA_DOMAIN: 'ailora.example',
        AILORA_MASTER_KEY: 'm'.repeat(32),
        AILORA_PUBLIC_ORIGIN: 'http://ailora.example',
        AILORA_RUNNER_ENABLED: 'true',
      }),
    ).toThrowError(/https public origin/);

    expect(() =>
      loadServerConfig({
        NODE_ENV: 'production',
        AILORA_MASTER_KEY: 'm'.repeat(32),
        AILORA_BROKER_SECRET: 'b'.repeat(32),
        AILORA_PORT: '99999',
      }),
    ).toThrowError(AiloraError);
  });

  it('classifies loopback hosts, strips secrets in child envs, and keeps CLI data dir separated from seal.key (ADR-0092)', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('127.42.0.1')).toBe(true);
    expect(isLoopbackHost('::1')).toBe(true);
    expect(isLoopbackHost('[::1]')).toBe(true);
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('0.0.0.0')).toBe(false);
    expect(isLoopbackHost('ailora.example')).toBe(false);
    expect(isLocalLoopbackDeployment('127.0.0.1', 'localhost')).toBe(true);
    expect(isLocalLoopbackDeployment('0.0.0.0', 'localhost')).toBe(false);
    expect(isLocalLoopbackDeployment('127.0.0.1', 'ailora.example')).toBe(false);

    const dirtyEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      HOME: '/var/tmp/ailora-home',
      DISPLAY: ':0',
      AILORA_MASTER_KEY: 'secret-master',
      AILORA_BROKER_SECRET: 'secret-broker',
      OPENAI_API_KEY: 'sk-12345',
      HTTPS_PROXY: 'http://user:pass@proxy:8080',
    };
    const workerEnv = buildWorkerChildEnv(dirtyEnv);
    expect(workerEnv['PATH']).toBe('/usr/bin');
    expect(workerEnv['DISPLAY']).toBeUndefined();
    expect(workerEnv['AILORA_MASTER_KEY']).toBeUndefined();
    expect(workerEnv['OPENAI_API_KEY']).toBeUndefined();
    expect(workerEnv['HTTPS_PROXY']).toBeUndefined();

    const browserEnv = buildBrowserChildEnv(dirtyEnv);
    expect(browserEnv['PATH']).toBe('/usr/bin');
    expect(browserEnv['DISPLAY']).toBe(':0');
    expect(browserEnv['AILORA_MASTER_KEY']).toBeUndefined();
    expect(browserEnv['AILORA_BROKER_SECRET']).toBeUndefined();
    expect(browserEnv['OPENAI_API_KEY']).toBeUndefined();
    expect(browserEnv['HTTPS_PROXY']).toBeUndefined();

    expect(
      parseCliArgs(['--port', '8899', '--host', '127.0.0.1', '--data-dir', './d', '--open']),
    ).toEqual({
      port: 8899,
      host: '127.0.0.1',
      dataDir: './d',
      open: true,
      help: false,
      version: false,
    });
    expect(() => parseCliArgs(['--port', '70000'])).toThrow(/Invalid port/);
    expect(() => parseCliArgs(['--port', '8080abc'])).toThrow(/Invalid port/);
    expect(() => parseCliArgs(['--host', '   '])).toThrow(/Missing value for --host/);
    expect(() => parseCliArgs(['--data-dir', '   '])).toThrow(/Missing value for --data-dir/);
    expect(() => parseCliArgs(['--unknown'])).toThrow(/Unknown option/);

    // Default user data directories never contain the default vault seal.key path on any OS.
    for (const [platform, env] of [
      [
        'win32',
        {
          LOCALAPPDATA: 'C:\\AiloraFixture\\Local',
          APPDATA: 'C:\\AiloraFixture\\Roaming',
        },
      ],
      ['darwin', { HOME: '/var/tmp/ailora-macos-home' }],
      ['linux', { HOME: '/var/tmp/ailora-linux-home' }],
    ] as const) {
      const dataDir = resolveDefaultUserDataDir(platform, env);
      const sealKey = resolveVaultSealKeyPath({ platform, env });
      expect(isPathInsideDir(sealKey, dataDir, platform)).toBe(false);
    }

    // Fail closed if operator puts AILORA_SEAL_KEY_PATH inside dataDir, including `..`-prefixed names (M4).
    expect(isPathInsideDir('/tmp/ailora-custody/..seal.key', '/tmp/ailora-custody', 'linux')).toBe(
      true,
    );
    expect(
      isPathInsideDir('/tmp/ailora-custody/..vault/seal.key', '/tmp/ailora-custody', 'linux'),
    ).toBe(true);
    expect(isPathInsideDir('/tmp/..other/seal.key', '/tmp/ailora-custody', 'linux')).toBe(false);
    expect(() =>
      buildCliEffectiveEnv(
        { dataDir: '/tmp/ailora-custody', open: false, help: false, version: false },
        { AILORA_SEAL_KEY_PATH: '/tmp/ailora-custody/vault/seal.key' },
        'linux',
      ),
    ).toThrow(/must not reside inside Ailora data directory/);
    expect(() =>
      buildCliEffectiveEnv(
        { dataDir: '/tmp/ailora-custody', open: false, help: false, version: false },
        { AILORA_SEAL_KEY_PATH: '/tmp/ailora-custody/..seal.key' },
        'linux',
      ),
    ).toThrow(/must not reside inside Ailora data directory/);

    // Direct CLI invocation check resolves symlinks (npm/pnpm .bin shim, M3).
    const linkDir = mkdtempSync(join(tmpdir(), 'ailora-cli-link-'));
    try {
      const targetScript = join(linkDir, 'cli.js');
      const binLink = join(linkDir, 'ailora-bin');
      writeFileSync(targetScript, '// cli\n', 'utf8');
      symlinkSync(targetScript, binLink);
      expect(isDirectCliInvocation(pathToFileURL(targetScript).href, binLink)).toBe(true);
      expect(
        isDirectCliInvocation(pathToFileURL(targetScript).href, join(linkDir, 'other.js')),
      ).toBe(false);
    } finally {
      rmSync(linkDir, { recursive: true, force: true });
    }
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
