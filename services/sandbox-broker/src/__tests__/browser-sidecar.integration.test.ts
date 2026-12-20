import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { connect as netConnect, createServer as createNetServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DEFAULT_MANAGED_BROWSER_IMAGE } from '@ailora/protocol';
import { DockerBrowserLifecycleDriver } from '../browser-lifecycle.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const SIDECAR_DIR = resolve(ROOT, 'deploy', 'browser-sidecar').replaceAll('\\', '/');
const CDP_TOKEN = 'test-browser-cdp-token-0123456789abcdef0123456789abcdef';

function dockerBrowserReady(): boolean {
  try {
    execFileSync('docker', ['info'], { stdio: 'ignore', timeout: 8_000 });
    execFileSync('docker', ['image', 'inspect', DEFAULT_MANAGED_BROWSER_IMAGE], {
      stdio: 'ignore',
      timeout: 8_000,
    });
    return true;
  } catch {
    return false;
  }
}

const integrationReady = dockerBrowserReady();
const requiredIntegration = process.env.AILORA_REQUIRE_DOCKER_INTEGRATION === '1';

function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

function httpGetToSidecar(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ readonly status: number; readonly body: string }> {
  return new Promise((resolveResponse, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      let body = '';
      res.on('data', (chunk) => {
        body += String(chunk);
      });
      res.on('end', () => resolveResponse({ status: res.statusCode ?? 0, body }));
    });
    req.once('error', reject);
    req.end();
  });
}

function rawCdpExchange(
  port: number,
  path: string,
  options: { readonly host: string; readonly token?: string; readonly origin?: string },
): Promise<{ readonly status: number; readonly product?: string }> {
  return new Promise((resolveExchange, reject) => {
    const key = randomBytes(16).toString('base64');
    const lines = [
      `GET ${path} HTTP/1.1`,
      `Host: ${options.host}`,
      'Connection: Upgrade',
      'Upgrade: websocket',
      `Sec-WebSocket-Key: ${key}`,
      'Sec-WebSocket-Version: 13',
    ];
    if (options.token) lines.push(`x-ailora-browser-token: ${options.token}`);
    if (options.origin) lines.push(`Origin: ${options.origin}`);
    const socket = netConnect(port, '127.0.0.1', () => {
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    });
    let settled = false;
    let gotHeaders = false;
    let buffer = Buffer.alloc(0);
    const finish = (value: { readonly status: number; readonly product?: string }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolveExchange(value);
    };
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
        reject(new Error('sidecar CDP WebSocket handshake timed out'));
      }
    }, 8_000);
    socket.on('error', (error) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    });
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!gotHeaders) {
        const headerEnd = buffer.indexOf('\r\n\r\n');
        if (headerEnd < 0) return;
        const head = buffer.subarray(0, headerEnd).toString('utf8');
        const status = Number.parseInt(head.split(' ')[1] ?? '0', 10);
        buffer = buffer.subarray(headerEnd + 4);
        gotHeaders = true;
        if (status !== 101) {
          finish({ status });
          return;
        }
        const payload = Buffer.from(JSON.stringify({ id: 1, method: 'Browser.getVersion' }));
        const mask = randomBytes(4);
        const masked = Buffer.alloc(payload.length);
        for (let index = 0; index < payload.length; index += 1) {
          masked[index] = (payload[index] ?? 0) ^ (mask[index % 4] ?? 0);
        }
        socket.write(Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked]));
      }
      if (buffer.length < 2) return;
      let length = (buffer[1] ?? 0) & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      if (buffer.length < offset + length) return;
      const text = buffer.subarray(offset, offset + length).toString('utf8');
      try {
        const parsed = JSON.parse(text) as {
          readonly result?: { readonly product?: string };
        };
        finish({
          status: 101,
          ...(parsed.result?.product ? { product: parsed.result.product } : {}),
        });
      } catch {
        finish({ status: 101 });
      }
    });
  });
}

describe('@ailora/sandbox-broker real browser sidecar integration', () => {
  if (requiredIntegration) {
    it('requires Docker and the Playwright browser image when AILORA_REQUIRE_DOCKER_INTEGRATION=1', () => {
      expect(
        integrationReady,
        `Docker and ${DEFAULT_MANAGED_BROWSER_IMAGE} are required when AILORA_REQUIRE_DOCKER_INTEGRATION=1`,
      ).toBe(true);
    });
  }

  (integrationReady ? it : it.skip)(
    'starts the hardened real Chromium CDP sidecar, enforces token/Host/Origin, passes readiness, and accepts a CDP WebSocket exchange',
    async () => {
      const containerName = `ailora-browser-int-${process.pid}-${Date.now()}`;
      const port = await getFreePort();
      const allowedHost = `127.0.0.1:${port}`;
      const create = spawnSync(
        'docker',
        [
          'create',
          '--name',
          containerName,
          '--label',
          'ailora.role=browser',
          '--label',
          `ailora.test.instance=${containerName}`,
          '--label',
          'ailora.managed=false',
          '--init',
          '--user',
          '1001:1001',
          '--read-only',
          '--cap-drop',
          'ALL',
          '--tmpfs',
          '/tmp:rw,nosuid,nodev,size=256m',
          '--security-opt',
          'no-new-privileges:true',
          '--shm-size=512m',
          '-p',
          `127.0.0.1:${port}:9222`,
          '-e',
          'HOME=/tmp',
          '-e',
          `AILORA_BROWSER_ALLOWED_HOST=${allowedHost}`,
          '-e',
          `AILORA_BROWSER_CDP_TOKEN=${CDP_TOKEN}`,
          '-v',
          `${SIDECAR_DIR}:/opt/ailora-browser:ro`,
          DEFAULT_MANAGED_BROWSER_IMAGE,
          'node',
          '/opt/ailora-browser/server.mjs',
        ],
        { encoding: 'utf8', timeout: 30_000 },
      );
      expect(create.status, create.stderr).toBe(0);

      const driver = new DockerBrowserLifecycleDriver({
        containerName,
        startupTimeoutMs: 20_000,
        pollIntervalMs: 100,
        readinessUrl: `http://127.0.0.1:${port}/json/version`,
        readinessToken: CDP_TOKEN,
      });
      try {
        await driver.start();
        expect((await httpGetToSidecar(port, '/json/version', {})).status).toBe(403);
        expect(
          (
            await httpGetToSidecar(port, '/json/version', {
              host: 'evil.example:9222',
              'x-ailora-browser-token': CDP_TOKEN,
            })
          ).status,
        ).toBe(403);
        expect(
          (
            await httpGetToSidecar(port, '/json/version', {
              origin: 'http://evil.example',
              'x-ailora-browser-token': CDP_TOKEN,
            })
          ).status,
        ).toBe(403);
        const versionRes = await fetch(`http://127.0.0.1:${port}/json/version`, {
          headers: { 'x-ailora-browser-token': CDP_TOKEN },
        });
        expect(versionRes.status).toBe(200);
        const version = (await versionRes.json()) as Record<string, unknown>;
        expect(typeof version['Browser']).toBe('string');
        const wsUrl = String(version['webSocketDebuggerUrl']);
        expect(wsUrl).toMatch(
          new RegExp(`^ws://127\\.0\\.0\\.1:${port}/devtools/browser/[0-9a-f-]+$`, 'u'),
        );
        const wsPath = new URL(wsUrl).pathname;

        expect(await rawCdpExchange(port, wsPath, { host: allowedHost })).toMatchObject({
          status: 403,
        });
        expect(
          await rawCdpExchange(port, wsPath, {
            host: allowedHost,
            token: CDP_TOKEN,
            origin: 'http://evil.example',
          }),
        ).toMatchObject({ status: 403 });
        expect(
          await rawCdpExchange(port, wsPath, {
            host: allowedHost,
            origin: `http://${allowedHost}`,
          }),
        ).toMatchObject({ status: 403 });
        const exchange = await rawCdpExchange(port, wsPath, {
          host: allowedHost,
          token: CDP_TOKEN,
        });
        expect(exchange.status).toBe(101);
        expect(exchange.product ?? '').toMatch(/Chrome|HeadlessChrome/u);

        await driver.stop();
        const stopped = spawnSync(
          'docker',
          ['container', 'inspect', '-f', '{{.State.Running}}', containerName],
          { encoding: 'utf8', timeout: 10_000 },
        );
        expect(stopped.stdout.trim()).toBe('false');
      } finally {
        spawnSync('docker', ['rm', '-f', containerName], {
          stdio: 'ignore',
          timeout: 15_000,
        });
      }
    },
    60_000,
  );
});
