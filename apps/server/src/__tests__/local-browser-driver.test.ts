import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { connect as netConnect } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApprovalGate, ConnectorPolicyStore } from '../approval/index.js';
import {
  LocalPlaywrightBrowserDriver,
  PlaywrightCdpBrowserEngine,
  buildLocalChromiumLaunchArgs,
  buildXauthorityRecord,
  listSystemBrowserCandidates,
  resolveBrowserUpstreamProxyUrl,
  resolveLocalBrowserExecutable,
  resolveXvfbExecutable,
  startLocalBrowserSsrfProxy,
  validateBrowserProxyTarget,
  validateBrowserRequestUrl,
  type LocalPlaywrightBrowser,
  type XvfbStartOptions,
} from '../capabilities/index.js';
import {
  loadServerConfig,
  normalizeBrowserLocale,
  normalizeBrowserTimezone,
} from '../config/env.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import { startAiloraServer } from '../main.js';
import { BrowserSessionManager, isPrivateOrLocalUrl } from '../orchestrator/index.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function rawProxyHttpRequest(
  proxyPort: number,
  targetUrl: string,
): Promise<{ readonly status: number; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: proxyPort,
        method: 'GET',
        path: targetUrl,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.once('error', reject);
    req.end();
  });
}

function rawProxyConnect(proxyPort: number, authority: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = netConnect({ host: '127.0.0.1', port: proxyPort });
    let data = '';
    sock.once('connect', () => {
      sock.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    sock.on('data', (chunk) => {
      data += chunk.toString('utf8');
      if (data.includes('\r\n\r\n')) {
        sock.destroy();
        resolve(data);
      }
    });
    sock.once('close', () => resolve(data));
    sock.once('error', reject);
  });
}

describe('ADR-0092 in-process browser SSRF proxy', () => {
  it('blocks loopback, RFC1918, metadata, internal hostnames, NAT64/6to4, and mixed-answer DNS', async () => {
    for (const host of [
      '127.0.0.1',
      '::1',
      '10.0.0.1',
      '192.168.1.1',
      '169.254.169.254',
      'localhost',
      'api.localhost',
      'printer.local',
      'metadata.google.internal',
      'router.home.arpa',
      'sandbox-broker',
      '64:ff9b:1::1',
      '2002:7f00:0001::1',
    ]) {
      const decision = await validateBrowserProxyTarget(host, 443);
      expect(decision.ok, `${host} must be blocked`).toBe(false);
      if (!decision.ok) {
        expect(decision.status).toBe(403);
      }
    }

    // Multi-answer DNS must fail closed if ANY record is private/loopback.
    const mixed = await validateBrowserProxyTarget('rebind.example.com', 443, async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ]);
    expect(mixed).toEqual({ ok: false, status: 403, reason: 'dns_ssrf_blocked' });

    // validateBrowserRequestUrl also blocks .localhost and .home.arpa uniformly via net-guard.
    await expect(validateBrowserRequestUrl('http://sub.localhost:8080/a')).rejects.toThrow(
      /Blocked internal browser hostname/,
    );
    await expect(validateBrowserRequestUrl('https://nas.home.arpa/a')).rejects.toThrow(
      /Blocked internal browser hostname/,
    );
  });

  it('enforces DNS pinning and blocks private HTTP & CONNECT requests over live loopback sockets', async () => {
    const upstreamServer = createHttpServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`pinned-ok host=${req.headers.host ?? ''} path=${req.url ?? ''}`);
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => upstreamServer.close(() => resolve())));
    const upstreamAddr = upstreamServer.address();
    const upstreamPort = typeof upstreamAddr === 'object' && upstreamAddr ? upstreamAddr.port : 0;

    const pinnedConnects: Array<{ address: string; family: 4 | 6; port: number }> = [];
    const proxy = await startLocalBrowserSsrfProxy({
      dnsLookup: async (hostname) => {
        if (hostname === 'public.example.test') {
          return [{ address: '93.184.216.34', family: 4 }];
        }
        return [{ address: '127.0.0.1', family: 4 }];
      },
      connectSocket: async (address, family, port) => {
        pinnedConnects.push({ address, family, port });
        // Route the validated pinned public IP to our local mock HTTP server in-test.
        return await new Promise((resolve, reject) => {
          const sock = netConnect({ host: '127.0.0.1', port: upstreamPort });
          sock.once('connect', () => resolve(sock));
          sock.once('error', reject);
        });
      },
    });
    cleanups.push(() => proxy.close());

    // Blocked targets never reach connectSocket.
    const blockedHttp = await rawProxyHttpRequest(proxy.port, 'http://169.254.169.254/latest');
    expect(blockedHttp.status).toBe(403);
    const blockedInternal = await rawProxyHttpRequest(proxy.port, 'http://sandbox-broker:9000/v1');
    expect(blockedInternal.status).toBe(403);
    const blockedCreds = await rawProxyHttpRequest(
      proxy.port,
      'http://user:pass@public.example.test/secret',
    );
    expect(blockedCreds.status).toBe(403);
    const blockedConnect = await rawProxyConnect(proxy.port, '127.0.0.1:8080');
    expect(blockedConnect).toContain('403 Forbidden');
    expect(pinnedConnects).toHaveLength(0);

    // Allowed public target connects strictly via pinned resolved IP and forwards response.
    const okRes = await rawProxyHttpRequest(proxy.port, 'http://public.example.test/hello?q=1');
    expect(okRes.status).toBe(200);
    expect(okRes.body).toBe('pinned-ok host=public.example.test path=/hello?q=1');
    expect(pinnedConnects).toEqual([{ address: '93.184.216.34', family: 4, port: 80 }]);

    // CONNECT tunnel to public target establishes cleanly.
    const okConnect = await rawProxyConnect(proxy.port, 'public.example.test:443');
    expect(okConnect).toContain('200 Connection Established');

    // isPrivateOrLocalUrl aligns with net-guard (blocks .home.arpa too).
    expect(isPrivateOrLocalUrl('http://nas.home.arpa/')).toBe(true);
    expect(isPrivateOrLocalUrl('https://public.example.test/')).toBe(false);
  });

  it('enforces maxConnections synchronously before async DNS, guards destroyed upstreams, and proxies ws:// upgrades', async () => {
    let releaseDns!: () => void;
    const dnsGate = new Promise<void>((resolve) => {
      releaseDns = resolve;
    });
    const upstreamServer = createHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    upstreamServer.on('upgrade', (req, socket) => {
      const hasProxyHeader = Object.keys(req.headers).some((k) =>
        k.toLowerCase().startsWith('proxy-'),
      );
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Proxy-Header: ${hasProxyHeader}\r\n\r\n`,
      );
      socket.end();
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => upstreamServer.close(() => resolve())));
    const upstreamAddr = upstreamServer.address();
    const upstreamPort = typeof upstreamAddr === 'object' && upstreamAddr ? upstreamAddr.port : 0;

    let failDestroyedNext = false;
    const proxy = await startLocalBrowserSsrfProxy({
      maxConnections: 2,
      dnsLookup: async (hostname) => {
        if (hostname === 'slow.example.test') {
          await dnsGate;
          return [{ address: '93.184.216.34', family: 4 }];
        }
        return [{ address: '93.184.216.34', family: 4 }];
      },
      connectSocket: async () =>
        await new Promise((resolve, reject) => {
          const sock = netConnect({ host: '127.0.0.1', port: upstreamPort });
          sock.once('connect', () => {
            if (failDestroyedNext) {
              failDestroyedNext = false;
              sock.destroy();
            }
            resolve(sock);
          });
          sock.once('error', reject);
        }),
    });
    cleanups.push(() => proxy.close());

    // Fire 3 concurrent requests while DNS for slow.example.test is blocked; #3 must hit 429 immediately.
    const r1 = rawProxyHttpRequest(proxy.port, 'http://slow.example.test/1');
    const r2 = rawProxyHttpRequest(proxy.port, 'http://slow.example.test/2');
    await new Promise((r) => setTimeout(r, 30));
    const r3 = await rawProxyHttpRequest(proxy.port, 'http://fast.example.test/3');
    expect(r3.status).toBe(429);

    releaseDns();
    const [res1, res2] = await Promise.all([r1, r2]);
    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);

    // Slots freed: subsequent request succeeds cleanly.
    const r4 = await rawProxyHttpRequest(proxy.port, 'http://fast.example.test/4');
    expect(r4.status).toBe(200);

    // Already-destroyed upstream socket must return 502 (never 200 Connection Established) and release slot.
    failDestroyedNext = true;
    const deadConnect = await rawProxyConnect(proxy.port, 'fast.example.test:443');
    expect(deadConnect).toContain('502 Bad Gateway');
    expect(deadConnect).not.toContain('200 Connection Established');

    // ws:// upgrade handler blocks private targets and proxies public targets while stripping Proxy-* headers.
    const rawUpgrade = (targetUrl: string): Promise<string> =>
      new Promise((resolve, reject) => {
        const sock = netConnect({ host: '127.0.0.1', port: proxy.port });
        let data = '';
        sock.once('connect', () => {
          sock.write(
            `GET ${targetUrl} HTTP/1.1\r\nHost: proxy\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nProxy-Authorization: secret\r\n\r\n`,
          );
        });
        sock.on('data', (chunk) => {
          data += chunk.toString('utf8');
        });
        sock.once('close', () => resolve(data));
        sock.once('error', reject);
      });
    expect(await rawUpgrade('ws://127.0.0.1:8080/ws')).toContain('403 Forbidden');
    const okUpgrade = await rawUpgrade('ws://fast.example.test/ws');
    expect(okUpgrade).toContain('101 Switching Protocols');
    expect(okUpgrade).toContain('X-Proxy-Header: false');
  });
});

describe('ADR-0092 local Playwright browser driver & zero-Docker server', () => {
  it('discovers executables purely via filesystem checks, preferring native system Chrome, and fails closed on missing explicit path', () => {
    expect(
      resolveLocalBrowserExecutable({
        explicitExecutablePath: '/custom/chrome',
        fileExists: (p) => p === '/custom/chrome',
      }),
    ).toEqual({ path: '/custom/chrome', source: 'explicit', isHeadlessShell: false });

    // Explicit missing path must NOT silently fall back to system/Playwright binaries.
    expect(() =>
      resolveLocalBrowserExecutable({
        explicitExecutablePath: '/missing/chrome',
        playwrightExecutablePath: '/pw/chrome',
        fileExists: (p) => p === '/pw/chrome',
      }),
    ).toThrow(/Configured AILORA_BROWSER_EXECUTABLE does not exist/);

    // ADR-0104: native system Google Chrome takes priority over Playwright's bundled Chromium.
    expect(
      resolveLocalBrowserExecutable({
        playwrightExecutablePath: '/pw/chrome',
        platform: 'linux',
        fileExists: (p) => p === '/pw/chrome' || p === '/usr/bin/google-chrome-stable',
      }),
    ).toEqual({
      path: '/usr/bin/google-chrome-stable',
      source: 'system',
      isHeadlessShell: false,
    });

    // Falls back to Playwright full Chromium when no system native Chrome/Edge is installed.
    expect(
      resolveLocalBrowserExecutable({
        playwrightExecutablePath: '/pw/chrome',
        platform: 'linux',
        fileExists: (p) => p === '/pw/chrome',
      }),
    ).toEqual({ path: '/pw/chrome', source: 'playwright', isHeadlessShell: false });

    expect(
      resolveLocalBrowserExecutable({
        platform: 'darwin',
        fileExists: (p) => p === '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      }),
    ).toEqual({
      path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      source: 'system',
      isHeadlessShell: false,
    });

    const winCandidates = listSystemBrowserCandidates('win32', {
      PROGRAMFILES: 'C:\\Program Files',
      LOCALAPPDATA: 'C:\\AiloraFixture\\Local',
    });
    expect(winCandidates.some((p) => p.endsWith('chrome.exe'))).toBe(true);
    expect(winCandidates.some((p) => p.endsWith('msedge.exe'))).toBe(true);

    expect(() =>
      resolveLocalBrowserExecutable({
        platform: 'linux',
        fileExists: () => false,
      }),
    ).toThrow(/No local Chromium\/Chrome\/Edge browser found/);
  });

  it('launches Chromium with sandbox ON, sanitized env, SSRF proxy args, single-flight, idle reclaim, and crash recovery', async () => {
    const launchCalls: Array<Record<string, unknown>> = [];
    const proxyClosed: number[] = [];
    const browserClosed: number[] = [];
    const disconnectHandlers: Array<() => void> = [];
    let instanceSeq = 0;

    const driver = new LocalPlaywrightBrowserDriver({
      executablePath: '/fake/chromium',
      idleTimeoutMs: 40,
      env: {
        PATH: '/usr/bin',
        HOME: '/var/tmp/ailora-home',
        AILORA_MASTER_KEY: 'super-secret-master-key',
        OPENAI_API_KEY: 'sk-secret-openai-key',
      },
      fileExists: (p) => p === '/fake/chromium',
      startProxy: async () => {
        const id = ++instanceSeq;
        return {
          host: '127.0.0.1',
          port: 41000 + id,
          close: async () => {
            proxyClosed.push(id);
          },
        };
      },
      loadPlaywright: async () => ({
        chromium: {
          launch: async (opts = {}) => {
            const id = instanceSeq;
            launchCalls.push(opts);
            let connected = true;
            const browser: LocalPlaywrightBrowser = {
              newContext: async () => ({}),
              close: async () => {
                connected = false;
                browserClosed.push(id);
              },
              isConnected: () => connected,
              on: (event, listener) => {
                if (event === 'disconnected') {
                  disconnectHandlers.push(() => {
                    connected = false;
                    listener();
                  });
                }
              },
            };
            return browser;
          },
        },
      }),
    });
    cleanups.push(() => driver.dispose());

    // Single-flight: 3 concurrent acquires launch exactly ONE Chromium + ONE proxy.
    const [lease1, lease2, lease3] = await Promise.all([
      driver.acquire(),
      driver.acquire(),
      driver.acquire(),
    ]);
    expect(launchCalls).toHaveLength(1);
    expect(driver.activeLeaseCount).toBe(3);

    const launchOpts = launchCalls[0]!;
    expect(launchOpts['headless']).toBe(true);
    expect(launchOpts['chromiumSandbox']).toBe(true);
    expect(launchOpts['executablePath']).toBe('/fake/chromium');
    const launchEnv = launchOpts['env'] as Record<string, string>;
    expect(launchEnv['PATH']).toBe('/usr/bin');
    expect(launchEnv['AILORA_MASTER_KEY']).toBeUndefined();
    expect(launchEnv['OPENAI_API_KEY']).toBeUndefined();
    const launchArgs = launchOpts['args'] as string[];
    expect(launchArgs).toEqual(buildLocalChromiumLaunchArgs(41001));
    expect(launchArgs.some((a) => a.startsWith('--remote-debugging-port'))).toBe(false);
    expect(launchArgs).toContain('--proxy-server=http://127.0.0.1:41001');
    expect(launchArgs).toContain('--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1');
    expect(launchArgs).toContain('--force-webrtc-ip-handling-policy=disable_non_proxied_udp');
    expect(launchArgs).toContain('--disable-quic');
    expect(launchArgs).toContain('--disable-blink-features=AutomationControlled');

    // Crash recovery: simulate unexpected disconnect; orphaned proxy closes and next acquire relaunches.
    disconnectHandlers[0]!();
    expect(proxyClosed).toEqual([1]);
    expect(driver.isRunning).toBe(false);

    const leaseAfterCrash = await driver.acquire();
    expect(launchCalls).toHaveLength(2);
    expect(driver.activeLeaseCount).toBe(1);

    // Late release of leases from crashed instance #1 must NOT corrupt active lease count of instance #2.
    lease1.release();
    lease2.release();
    lease3.release();
    lease1.release(); // idempotent
    expect(driver.activeLeaseCount).toBe(1);

    // Releasing lease on instance #2 schedules idle reclaim, closing browser #2 + proxy #2.
    leaseAfterCrash.release();
    expect(driver.activeLeaseCount).toBe(0);
    // A late/stale disconnect event from instance #1 must NOT clear instance #2's idle timer (M6).
    disconnectHandlers[0]!();
    await new Promise((r) => setTimeout(r, 90));
    expect(driver.isRunning).toBe(false);
    expect(browserClosed).toContain(2);
    expect(proxyClosed).toContain(2);
  });

  it('tears down Chromium and proxy cleanly when dispose() is called during an in-flight launch', async () => {
    let resolveLaunch!: (b: LocalPlaywrightBrowser) => void;
    const closedEvents: string[] = [];
    const driver = new LocalPlaywrightBrowserDriver({
      executablePath: '/fake/chromium',
      fileExists: (p) => p === '/fake/chromium',
      startProxy: async () => ({
        host: '127.0.0.1',
        port: 42001,
        close: async () => {
          closedEvents.push('proxy');
        },
      }),
      loadPlaywright: async () => ({
        chromium: {
          launch: () =>
            new Promise<LocalPlaywrightBrowser>((resolve) => {
              resolveLaunch = resolve;
            }),
        },
      }),
    });

    const acquirePromise = driver.acquire();
    await new Promise((r) => setTimeout(r, 15));
    const disposePromise = driver.dispose();
    resolveLaunch({
      newContext: async () => ({}),
      close: async () => {
        closedEvents.push('browser');
      },
    });
    await expect(acquirePromise).rejects.toThrow(/shut down during launch/);
    await disposePromise;
    expect(closedEvents).toEqual(['browser', 'proxy']);
  });

  it('releases local lease on open() failure without closing shared browser, and isolates concurrent sessions', async () => {
    let browserClosed = 0;
    let releases = 0;
    let contextCalls = 0;
    const contextClosed: number[] = [];
    const localDriver = {
      acquire: async () => ({
        browser: {
          newContext: async () => {
            const id = ++contextCalls;
            if (id === 1) throw new Error('context_init_failed');
            return {
              newPage: async () => ({
                setDefaultTimeout: () => undefined,
                on: () => undefined,
                close: async () => undefined,
              }),
              close: async () => {
                contextClosed.push(id);
              },
            };
          },
          close: async () => {
            browserClosed += 1;
          },
        },
        release: () => {
          releases += 1;
        },
      }),
      dispose: async () => undefined,
    };

    const engine = new PlaywrightCdpBrowserEngine({ localDriver });
    // Failure inside newContext releases lease without closing the shared browser.
    await expect(
      engine.open({ sessionId: 's_fail', runId: 'r1', dataDir: tmpdir(), cdpUrl: '' }),
    ).rejects.toThrow(/context_init_failed/);
    expect(releases).toBe(1);
    expect(browserClosed).toBe(0);

    // Two concurrent sessions share one browser; closing s1 leaves s2 and browser alive.
    await engine.open({ sessionId: 's_1', runId: 'r1', dataDir: tmpdir(), cdpUrl: '' });
    await engine.open({ sessionId: 's_2', runId: 'r1', dataDir: tmpdir(), cdpUrl: '' });
    await engine.close('s_1');
    expect(contextClosed).toEqual([2]);
    expect(releases).toBe(2);
    expect(browserClosed).toBe(0);
    await engine.close('s_2');
    expect(contextClosed).toEqual([2, 3]);
    expect(releases).toBe(3);
    expect(browserClosed).toBe(0);
  });

  it('wires PlaywrightCdpBrowserEngine + BrowserSessionManager for local mode without broker leases and disposes on shutdown', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-local-browser-mgr-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    cleanups.push(() => db.close());
    runMigrations(db);

    let disposed = 0;
    let released = 0;
    let brokerAcquireCalled = 0;

    const fakeContext = {
      newPage: async () => ({
        setDefaultTimeout: () => undefined,
        setContent: async () => undefined,
        locator: () => ({ count: async () => 1 }),
        on: () => undefined,
        close: async () => undefined,
      }),
      close: async () => undefined,
    };
    const localDriver = {
      acquire: async () => ({
        browser: {
          newContext: async () => fakeContext,
          close: async () => undefined,
        },
        release: () => {
          released += 1;
        },
      }),
      dispose: async () => {
        disposed += 1;
      },
    };

    const engine = new PlaywrightCdpBrowserEngine({ localDriver });
    expect(engine.supportsLocalLaunch).toBe(true);
    const manager = new BrowserSessionManager({
      db,
      dataDir: dir,
      approvalGate: new ApprovalGate(db),
      connectorPolicy: new ConnectorPolicyStore(db),
      managedEngine: engine,
      sandboxClient: {
        acquireBrowser: async () => {
          brokerAcquireCalled += 1;
        },
        releaseBrowser: async () => undefined,
      } as never,
    });

    const verification = await manager.verifyHtml({
      runId: 'run_local_verify_1',
      html: '<button type="button">Hi</button>',
    });
    expect(verification.ok).toBe(true);
    expect(verification.verifiable).toBe(true);
    expect(verification.smoke_tested_in_browser).toBe(true);
    expect(brokerAcquireCalled).toBe(0);
    expect(released).toBe(1);

    await manager.shutdown();
    expect(disposed).toBe(1);
  });

  it('boots startAiloraServer in zero-Docker loopback production mode with external seal.key and fails fast on invalid AILORA_PUBLIC_DIR', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ailora-zero-docker-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const dataDir = join(root, 'data');
    const sealKeyPath = join(root, 'custody', 'seal.key');

    // Invalid explicit AILORA_PUBLIC_DIR fails fast before listening.
    const badPublicCfg = loadServerConfig({
      NODE_ENV: 'production',
      AILORA_PORT: '18991',
      AILORA_DATA_DIR: dataDir,
      AILORA_SEAL_KEY_PATH: sealKeyPath,
      AILORA_PUBLIC_DIR: join(root, 'nonexistent-public'),
    });
    expect(() => startAiloraServer(badPublicCfg)).toThrow(
      /AILORA_PUBLIC_DIR does not contain index\.html/,
    );

    // Clean zero-Docker production loopback boot with zero secrets configured.
    const cfg = loadServerConfig({
      NODE_ENV: 'production',
      AILORA_PORT: '18992',
      AILORA_DATA_DIR: dataDir,
      AILORA_SEAL_KEY_PATH: sealKeyPath,
      AILORA_BROWSER_ENABLED: 'false',
    });
    const handle = startAiloraServer(cfg);
    try {
      expect(existsSync(sealKeyPath)).toBe(true);
      const res = await fetch(`http://127.0.0.1:${handle.port}/healthz`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean };
      expect(body.ok).toBe(true);
    } finally {
      await handle.stop();
    }

    // Restart reuses the exact same external seal.key (preserving vault + deterministic bundle preview HMAC).
    const firstSeal = readFileSync(sealKeyPath, 'utf8');
    const handle2 = startAiloraServer(cfg);
    cleanups.push(() => handle2.stop());
    expect(readFileSync(sealKeyPath, 'utf8')).toBe(firstSeal);
    const res2 = await fetch(`http://127.0.0.1:${handle2.port}/healthz`);
    expect(res2.status).toBe(200);
  });

  it('launches headed native Chrome on Linux via on-demand Xvfb with private Xauthority and cleans up on reclaim/disconnect/failure (ADR-0105)', async () => {
    const cookie = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');
    const authRecord = buildXauthorityRecord(cookie);
    expect(authRecord.readUInt16BE(0)).toBe(0xffff); // FamilyWild
    expect(authRecord.readUInt16BE(2)).toBe(0);
    expect(authRecord.readUInt16BE(4)).toBe(0);
    expect(authRecord.readUInt16BE(6)).toBe('MIT-MAGIC-COOKIE-1'.length);
    expect(authRecord.subarray(8, 26).toString('ascii')).toBe('MIT-MAGIC-COOKIE-1');
    expect(authRecord.readUInt16BE(26)).toBe(16);
    expect(authRecord.subarray(28, 44).equals(cookie)).toBe(true);

    expect(
      resolveXvfbExecutable({
        platform: 'linux',
        fileExists: (p) => p === '/usr/bin/Xvfb',
      }),
    ).toBe('/usr/bin/Xvfb');
    expect(
      resolveXvfbExecutable({
        platform: 'win32',
        fileExists: () => true,
      }),
    ).toBeNull();

    const xvfbStarts: XvfbStartOptions[] = [];
    const xvfbClosed: number[] = [];
    const launchCalls: Array<Record<string, unknown>> = [];
    const disconnectHandlers: Array<() => void> = [];
    const logs: Array<{ level: string; msg: string; fields: Record<string, unknown> }> = [];
    let xvfbSeq = 0;

    const driver = new LocalPlaywrightBrowserDriver({
      platform: 'linux',
      displayMode: 'auto',
      idleTimeoutMs: 35,
      env: { PATH: '/usr/bin', WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':99' },
      fileExists: (p) => p === '/usr/bin/google-chrome-stable' || p === '/usr/bin/Xvfb',
      startProxy: async () => ({ host: '127.0.0.1', port: 44111, close: async () => undefined }),
      startXvfb: async (opts) => {
        const id = ++xvfbSeq;
        xvfbStarts.push(opts);
        return {
          display: `:${90 + id}`,
          xauthorityPath: `/tmp/ailora-xvfb-${id}/Xauthority`,
          close: async () => {
            xvfbClosed.push(id);
          },
        };
      },
      loadPlaywright: async () => ({
        chromium: {
          launch: async (opts = {}) => {
            launchCalls.push(opts);
            let connected = true;
            return {
              newContext: async () => ({}),
              close: async () => {
                connected = false;
              },
              isConnected: () => connected,
              on: (event, listener) => {
                if (event === 'disconnected') {
                  disconnectHandlers.push(() => {
                    connected = false;
                    listener();
                  });
                }
              },
            };
          },
        },
      }),
      onLog: (level, fields, msg) => logs.push({ level, msg, fields }),
    });
    cleanups.push(() => driver.dispose());

    const lease1 = await driver.acquire();
    expect(xvfbStarts).toHaveLength(1);
    expect(xvfbStarts[0]?.executablePath).toBe('/usr/bin/Xvfb');
    expect(xvfbStarts[0]?.width).toBe(1920);
    expect(xvfbStarts[0]?.height).toBe(1080);
    expect(launchCalls[0]?.['headless']).toBe(false);
    const launchEnv = launchCalls[0]?.['env'] as Record<string, string>;
    expect(launchEnv['DISPLAY']).toBe(':91');
    expect(launchEnv['XAUTHORITY']).toBe('/tmp/ailora-xvfb-1/Xauthority');
    expect(launchEnv['WAYLAND_DISPLAY']).toBeUndefined();
    const launchArgs = launchCalls[0]?.['args'] as string[];
    expect(launchArgs).toContain('--window-size=1920,1080');
    expect(launchArgs).toContain('--window-position=0,0');
    expect(
      logs.some((l) => l.msg === 'browser.local.started' && l.fields['display_mode'] === 'xvfb'),
    ).toBe(true);

    // Unexpected browser disconnect must also tear down Xvfb.
    disconnectHandlers[0]!();
    await new Promise((r) => setTimeout(r, 15));
    expect(xvfbClosed).toEqual([1]);
    lease1.release();

    // Next acquire starts a fresh Xvfb and tears it down on idle reclaim.
    const lease2 = await driver.acquire();
    expect(xvfbStarts).toHaveLength(2);
    lease2.release();
    await new Promise((r) => setTimeout(r, 80));
    expect(xvfbClosed).toEqual([1, 2]);
  });

  it('respects displayMode auto fallback, xvfb fail-closed, headless opt-out, and skips Xvfb for headless-shell (ADR-0105)', async () => {
    const warnLogs: string[] = [];
    const autoFallbackLaunches: Array<Record<string, unknown>> = [];
    const autoDriver = new LocalPlaywrightBrowserDriver({
      platform: 'linux',
      displayMode: 'auto',
      fileExists: (p) => p === '/usr/bin/google-chrome-stable' || p === '/usr/bin/Xvfb',
      startProxy: async () => ({ host: '127.0.0.1', port: 44201, close: async () => undefined }),
      startXvfb: async () => {
        throw new Error('xvfb spawn failed');
      },
      loadPlaywright: async () => ({
        chromium: {
          launch: async (opts = {}) => {
            autoFallbackLaunches.push(opts);
            return { newContext: async () => ({}), close: async () => undefined };
          },
        },
      }),
      onLog: (level, _fields, msg) => {
        if (level === 'warn') warnLogs.push(msg);
      },
    });
    cleanups.push(() => autoDriver.dispose());
    const lAuto = await autoDriver.acquire();
    expect(autoFallbackLaunches[0]?.['headless']).toBe(true);
    expect(warnLogs).toContain('browser.local.xvfb_fallback');
    lAuto.release();

    // displayMode=xvfb fails closed when Xvfb binary is missing.
    let proxyClosedOnMissingXvfb = false;
    const strictDriver = new LocalPlaywrightBrowserDriver({
      platform: 'linux',
      displayMode: 'xvfb',
      fileExists: (p) => p === '/usr/bin/google-chrome-stable',
      startProxy: async () => ({
        host: '127.0.0.1',
        port: 44202,
        close: async () => {
          proxyClosedOnMissingXvfb = true;
        },
      }),
      loadPlaywright: async () => ({
        chromium: {
          launch: async () => ({ newContext: async () => ({}), close: async () => undefined }),
        },
      }),
    });
    await expect(strictDriver.acquire()).rejects.toThrow(/AILORA_BROWSER_DISPLAY_MODE=xvfb/);
    expect(proxyClosedOnMissingXvfb).toBe(true);

    // displayMode=headless skips Xvfb even when /usr/bin/Xvfb exists; headless_shell also skips Xvfb.
    let xvfbCalls = 0;
    const headlessLaunches: Array<Record<string, unknown>> = [];
    const headlessDriver = new LocalPlaywrightBrowserDriver({
      platform: 'linux',
      displayMode: 'headless',
      fileExists: (p) => p === '/usr/bin/google-chrome-stable' || p === '/usr/bin/Xvfb',
      startProxy: async () => ({ host: '127.0.0.1', port: 44203, close: async () => undefined }),
      startXvfb: async () => {
        xvfbCalls += 1;
        return { display: ':99', xauthorityPath: '/tmp/x', close: async () => undefined };
      },
      loadPlaywright: async () => ({
        chromium: {
          launch: async (opts = {}) => {
            headlessLaunches.push(opts);
            return { newContext: async () => ({}), close: async () => undefined };
          },
        },
      }),
    });
    cleanups.push(() => headlessDriver.dispose());
    const lHeadless = await headlessDriver.acquire();
    expect(xvfbCalls).toBe(0);
    expect(headlessLaunches[0]?.['headless']).toBe(true);
    lHeadless.release();

    // Launch failure closes both Xvfb and SSRF proxy cleanly.
    let xvfbCleanedOnLaunchErr = false;
    let proxyCleanedOnLaunchErr = false;
    const failingLaunchDriver = new LocalPlaywrightBrowserDriver({
      platform: 'linux',
      displayMode: 'auto',
      fileExists: (p) => p === '/usr/bin/google-chrome-stable' || p === '/usr/bin/Xvfb',
      startProxy: async () => ({
        host: '127.0.0.1',
        port: 44204,
        close: async () => {
          proxyCleanedOnLaunchErr = true;
        },
      }),
      startXvfb: async () => ({
        display: ':98',
        xauthorityPath: '/tmp/x98',
        close: async () => {
          xvfbCleanedOnLaunchErr = true;
        },
      }),
      loadPlaywright: async () => ({
        chromium: {
          launch: async () => {
            throw new Error('chrome crashed on startup');
          },
        },
      }),
    });
    await expect(failingLaunchDriver.acquire()).rejects.toThrow(
      /Failed to launch local headed browser/,
    );
    expect(xvfbCleanedOnLaunchErr).toBe(true);
    expect(proxyCleanedOnLaunchErr).toBe(true);

    // headless_shell skips Xvfb in auto mode and fails closed in strict xvfb mode.
    let shellXvfbCalls = 0;
    const shellAutoLaunches: Array<Record<string, unknown>> = [];
    const shellAutoDriver = new LocalPlaywrightBrowserDriver({
      platform: 'linux',
      displayMode: 'auto',
      executablePath: '/opt/pw/chromium_headless_shell-1100/chrome-linux/headless_shell',
      fileExists: (p) =>
        p === '/opt/pw/chromium_headless_shell-1100/chrome-linux/headless_shell' ||
        p === '/usr/bin/Xvfb',
      startProxy: async () => ({ host: '127.0.0.1', port: 44205, close: async () => undefined }),
      startXvfb: async () => {
        shellXvfbCalls += 1;
        return { display: ':97', xauthorityPath: '/tmp/x97', close: async () => undefined };
      },
      loadPlaywright: async () => ({
        chromium: {
          launch: async (opts = {}) => {
            shellAutoLaunches.push(opts);
            return { newContext: async () => ({}), close: async () => undefined };
          },
        },
      }),
    });
    cleanups.push(() => shellAutoDriver.dispose());
    const lShell = await shellAutoDriver.acquire();
    expect(shellXvfbCalls).toBe(0);
    expect(shellAutoLaunches[0]?.['headless']).toBe(true);
    lShell.release();

    let shellStrictProxyClosed = false;
    const shellStrictDriver = new LocalPlaywrightBrowserDriver({
      platform: 'linux',
      displayMode: 'xvfb',
      executablePath: '/opt/pw/chromium_headless_shell-1100/chrome-linux/headless_shell',
      fileExists: (p) =>
        p === '/opt/pw/chromium_headless_shell-1100/chrome-linux/headless_shell' ||
        p === '/usr/bin/Xvfb',
      startProxy: async () => ({
        host: '127.0.0.1',
        port: 44206,
        close: async () => {
          shellStrictProxyClosed = true;
        },
      }),
      loadPlaywright: async () => ({
        chromium: {
          launch: async () => ({ newContext: async () => ({}), close: async () => undefined }),
        },
      }),
    });
    await expect(shellStrictDriver.acquire()).rejects.toThrow(/not chromium_headless_shell/);
    expect(shellStrictProxyClosed).toBe(true);

    // ServerConfig parses AILORA_BROWSER_DISPLAY_MODE accurately.
    expect(loadServerConfig({ NODE_ENV: 'test' }).browserDisplayMode).toBe('auto');
    expect(
      loadServerConfig({ NODE_ENV: 'test', AILORA_BROWSER_DISPLAY_MODE: 'xvfb' })
        .browserDisplayMode,
    ).toBe('xvfb');
    expect(
      loadServerConfig({ NODE_ENV: 'test', AILORA_BROWSER_DISPLAY_MODE: 'headless' })
        .browserDisplayMode,
    ).toBe('headless');
    expect(() =>
      loadServerConfig({ NODE_ENV: 'test', AILORA_BROWSER_DISPLAY_MODE: 'wayland' }),
    ).toThrow(/Invalid server environment configuration/);
  });

  it('supports browser-scoped AILORA_BROWSER_PROXY_URL with strict validation, fail-closed launch, credential redaction, and SSRF-before-upstream enforcement', async () => {
    expect(
      resolveBrowserUpstreamProxyUrl({
        AILORA_BROWSER_PROXY_URL: 'http://127.0.0.1:18080',
        HTTPS_PROXY: 'http://127.0.0.1:7890',
      }),
    ).toBe('http://127.0.0.1:18080/');
    expect(
      resolveBrowserUpstreamProxyUrl({
        HTTPS_PROXY: 'http://127.0.0.1:7890',
      }),
    ).toBe('http://127.0.0.1:7890/');
    expect(
      resolveBrowserUpstreamProxyUrl({
        AILORA_BROWSER_PROXY_URL: 'http://[::1]:18080',
      }),
    ).toBe('http://[::1]:18080/');

    // Strict validation rejects control chars (including leading/trailing), whitespace, port 0,
    // triple-slash/shorthand/octal/hex-dotted/mixed-radix/trailing-dot IPv4 coercions, sub-delim
    // hostnames, non-root paths/queries, and non-http schemes without falling back.
    const invalidProxyUrls = [
      'socks5://127.0.0.1:1080',
      'https://127.0.0.1:18080',
      'http://127.0.0.1\n:18080',
      'http://127.0.0.1\t:18080',
      'http://127.0.0.1:18080\r\n',
      '\thttp://127.0.0.1:18080',
      'http://user:pa\r\nss@127.0.0.1:18080',
      'http://127.0.0.1:18080/\x00foo',
      'http://127.0.0.1:18080/a b',
      'http://127.0.0.1:18080/path',
      'http://127.0.0.1:18080/?q=1',
      'http://127.0.0.1:0',
      'http://a;b:18080',
      'http:///18080',
      'http://18080',
      'http://127.1:18080',
      'http://0x7f.0.0.1:18080',
      'http://0x7f.1:18080',
      'http://127.0.0.0x1:18080',
      'http://0177.0x0.0.1:18080',
      'http://0177.0.0.1.:18080',
      'http://127.1.:18080',
      'http://2130706433.:18080',
      'http://0x7f000001.:18080',
      'http://127.0.0.1.:18080',
    ];
    for (const bad of invalidProxyUrls) {
      expect(() =>
        resolveBrowserUpstreamProxyUrl({
          AILORA_BROWSER_PROXY_URL: bad,
          HTTPS_PROXY: 'http://127.0.0.1:7890',
        }),
      ).toThrow(/AILORA_BROWSER_PROXY_URL must be a valid http:\/\/ proxy URL/);
      if (bad.trim() === bad) {
        expect(() => loadServerConfig({ NODE_ENV: 'test', AILORA_BROWSER_PROXY_URL: bad })).toThrow(
          /Invalid server environment configuration/,
        );
      }
    }

    expect(
      loadServerConfig({
        NODE_ENV: 'test',
        AILORA_BROWSER_PROXY_URL: 'http://127.0.0.1:18080',
      }).browserProxyUrl,
    ).toBe('http://127.0.0.1:18080/');

    // Fail-closed: invalid explicit upstreamProxyUrl OR env AILORA_BROWSER_PROXY_URL rejects
    // instead of silently failing open to direct host-IP egress or HTTPS_PROXY (and never echoes credentials).
    const badDriver = new LocalPlaywrightBrowserDriver({
      platform: 'linux',
      displayMode: 'headless',
      upstreamProxyUrl: 'socks5://alice:top-secret-pw@127.0.0.1:1080',
      fileExists: (p) => p === '/usr/bin/google-chrome-stable',
      loadPlaywright: async () => ({
        chromium: {
          launch: async () => ({ newContext: async () => ({}), close: async () => undefined }),
        },
      }),
    });
    await expect(badDriver.acquire()).rejects.toThrow(
      /AILORA_BROWSER_PROXY_URL must be a valid http:\/\/ proxy URL/,
    );
    await expect(badDriver.acquire()).rejects.not.toThrow(/top-secret-pw/);

    const badEnvDriver = new LocalPlaywrightBrowserDriver({
      platform: 'linux',
      displayMode: 'headless',
      env: {
        AILORA_BROWSER_PROXY_URL: 'http://bob:env-secret-pw@0x7f.0.0.1:18080',
        HTTPS_PROXY: 'http://127.0.0.1:7890',
      },
      fileExists: (p) => p === '/usr/bin/google-chrome-stable',
      loadPlaywright: async () => ({
        chromium: {
          launch: async () => ({ newContext: async () => ({}), close: async () => undefined }),
        },
      }),
    });
    await expect(badEnvDriver.acquire()).rejects.toThrow(
      /AILORA_BROWSER_PROXY_URL must be a valid http:\/\/ proxy URL/,
    );
    await expect(badEnvDriver.acquire()).rejects.not.toThrow(/env-secret-pw/);

    await expect(
      startLocalBrowserSsrfProxy({ upstreamProxyUrl: 'http://127.0.0.1:0' }),
    ).rejects.toThrow(/AILORA_BROWSER_PROXY_URL must be a valid http:\/\/ proxy URL/);

    let seenUpstream: string | undefined;
    const logs: Array<Record<string, unknown>> = [];
    const driver = new LocalPlaywrightBrowserDriver({
      platform: 'linux',
      displayMode: 'headless',
      upstreamProxyUrl: 'http://alice:super-secret@127.0.0.1:18080',
      fileExists: (p) => p === '/usr/bin/google-chrome-stable',
      startProxy: async (opts) => {
        seenUpstream = opts?.upstreamProxyUrl;
        return { host: '127.0.0.1', port: 44299, close: async () => undefined };
      },
      loadPlaywright: async () => ({
        chromium: {
          launch: async () => ({ newContext: async () => ({}), close: async () => undefined }),
        },
      }),
      onLog: (_level, fields) => logs.push(fields),
    });
    const lease = await driver.acquire();
    expect(seenUpstream).toBe('http://alice:super-secret@127.0.0.1:18080/');
    expect(logs.some((entry) => entry['upstream_proxy'] === true)).toBe(true);
    expect(JSON.stringify(logs)).not.toContain('super-secret');
    lease.release();
    await driver.dispose();

    // End-to-end SSRF-before-upstream-proxy check WITHOUT allowedHosts (exact LocalPlaywrightBrowserDriver
    // mode): private/loopback/metadata/DNS-rebind targets MUST return 403 and send ZERO requests to
    // the configured upstream proxy, while public targets forward ONLY the validated pinned IP.
    const upstreamHits: string[] = [];
    const mockUpstream = createHttpServer((req, res) => {
      upstreamHits.push(`HTTP:${req.url ?? ''}`);
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('public-ok');
    });
    mockUpstream.on('connect', (req, sock) => {
      upstreamHits.push(`CONNECT:${req.url ?? ''}`);
      sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      sock.end('tunnel-ok');
    });
    await new Promise<void>((resolveListen) => mockUpstream.listen(0, '127.0.0.1', resolveListen));
    const upAddr = mockUpstream.address();
    const upPort = typeof upAddr === 'object' && upAddr ? upAddr.port : 0;
    const publicIp = ['93', '184', '216', '34'].join('.');
    const ssrfProxy = await startLocalBrowserSsrfProxy({
      host: '127.0.0.1',
      port: 0,
      upstreamProxyUrl: `http://127.0.0.1:${upPort}`,
      dnsLookup: async (hostname) => {
        if (hostname === 'rebind.example') return [{ address: '127.0.0.1', family: 4 }];
        return [{ address: publicIp, family: 4 }];
      },
    });
    try {
      const sendHttp = (targetUrl: string): Promise<{ status: number; body: string }> =>
        new Promise((resolveHttp, rejectHttp) => {
          const req = httpRequest(
            { host: '127.0.0.1', port: ssrfProxy.port, method: 'GET', path: targetUrl },
            (res) => {
              let body = '';
              res.on('data', (c) => {
                body += c.toString('utf8');
              });
              res.on('end', () => resolveHttp({ status: res.statusCode ?? 0, body }));
            },
          );
          req.on('error', rejectHttp);
          req.end();
        });

      const sendConnect = (authority: string): Promise<string> =>
        new Promise((resolveConn, rejectConn) => {
          const sock = netConnect({ host: '127.0.0.1', port: ssrfProxy.port });
          let raw = '';
          sock.on('connect', () => {
            sock.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
          });
          sock.on('data', (c) => {
            raw += c.toString('latin1');
          });
          sock.on('end', () => resolveConn(raw));
          sock.on('error', rejectConn);
        });

      expect((await sendHttp('http://127.0.0.1:8080/secret')).status).toBe(403);
      expect((await sendHttp('http://169.254.169.254/latest/meta-data/')).status).toBe(403);
      expect((await sendHttp('http://localhost:8080/healthz')).status).toBe(403);
      expect((await sendHttp('http://rebind.example/admin')).status).toBe(403);
      expect(await sendConnect('169.254.169.254:443')).toContain('403');
      expect(await sendConnect('rebind.example:443')).toContain('403');
      expect(upstreamHits).toEqual([]);

      const okHttp = await sendHttp('http://example.com/hello');
      expect(okHttp).toEqual({ status: 200, body: 'public-ok' });
      const okConnect = await sendConnect('example.com:443');
      expect(okConnect).toContain('200 Connection Established');
      expect(upstreamHits).toEqual([`HTTP:http://${publicIp}:80/hello`, `CONNECT:${publicIp}:443`]);
    } finally {
      await ssrfProxy.close();
      await new Promise<void>((r) => mockUpstream.close(() => r()));
    }
  });

  it('strictly validates AILORA_BROWSER_TIMEZONE and AILORA_BROWSER_LOCALE overrides (ADR-0107)', () => {
    expect(normalizeBrowserTimezone('Asia/Tokyo')).toBe('Asia/Tokyo');
    expect(normalizeBrowserTimezone('asia/tokyo')).toBe('Asia/Tokyo');
    expect(normalizeBrowserTimezone('UTC')).toBe('UTC');
    expect(normalizeBrowserLocale('ja-JP')).toBe('ja-JP');
    expect(normalizeBrowserLocale('en_us')).toBe('en-US');
    expect(normalizeBrowserLocale('zh-Hans-CN')).toBe('zh-Hans-CN');

    for (const badTz of ['local', '+09:00', '-05:00', 'Z', 'Mars/Olympus', 'Asia/Tokyo\n']) {
      expect(normalizeBrowserTimezone(badTz)).toBeUndefined();
      if (badTz.trim() === badTz) {
        expect(() =>
          loadServerConfig({ NODE_ENV: 'test', AILORA_BROWSER_TIMEZONE: badTz }),
        ).toThrow(/Invalid server environment configuration/);
      }
    }
    for (const badLocale of [
      'en-US-u-ca-gregory',
      'en-US-x-private',
      'x-default',
      'en-US;q=0.9',
      'ja-JP\r',
    ]) {
      expect(normalizeBrowserLocale(badLocale)).toBeUndefined();
      if (badLocale.trim() === badLocale) {
        expect(() =>
          loadServerConfig({ NODE_ENV: 'test', AILORA_BROWSER_LOCALE: badLocale }),
        ).toThrow(/Invalid server environment configuration/);
      }
    }

    const cfg = loadServerConfig({
      NODE_ENV: 'test',
      AILORA_BROWSER_TIMEZONE: 'asia/tokyo',
      AILORA_BROWSER_LOCALE: 'ja_jp',
    });
    expect(cfg.browserTimezone).toBe('Asia/Tokyo');
    expect(cfg.browserLocale).toBe('ja-JP');
  });
});
