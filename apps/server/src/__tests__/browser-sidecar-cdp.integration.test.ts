import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { DEFAULT_MANAGED_BROWSER_IMAGE } from '@ailora/protocol';
import { PlaywrightCdpBrowserEngine } from '../capabilities/browser-engine.js';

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
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'GET',
        headers,
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += String(chunk);
        });
        res.on('end', () => resolveResponse({ status: res.statusCode ?? 0, body }));
      },
    );
    req.once('error', reject);
    req.end();
  });
}

function wsAttempt(
  url: string,
  options: { readonly headers?: Record<string, string>; readonly origin?: string } = {},
): Promise<{ readonly opened: boolean; readonly status?: number }> {
  return new Promise((resolveAttempt) => {
    const ws = new WebSocket(url, options);
    const timer = setTimeout(() => {
      ws.terminate();
      resolveAttempt({ opened: false });
    }, 5_000);
    ws.once('open', () => {
      clearTimeout(timer);
      ws.close();
      resolveAttempt({ opened: true });
    });
    ws.once('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      const status = res.statusCode;
      res.resume();
      ws.terminate();
      resolveAttempt(status !== undefined ? { opened: false, status } : { opened: false });
    });
    ws.once('error', () => {
      clearTimeout(timer);
      resolveAttempt({ opened: false });
    });
  });
}

describe('ADR-0069 managed browser sidecar + PlaywrightCdpBrowserEngine integration', () => {
  if (requiredIntegration) {
    it('requires Docker and the Playwright browser image when AILORA_REQUIRE_DOCKER_INTEGRATION=1', () => {
      expect(
        integrationReady,
        `Docker and ${DEFAULT_MANAGED_BROWSER_IMAGE} are required when AILORA_REQUIRE_DOCKER_INTEGRATION=1`,
      ).toBe(true);
    });
  }

  (integrationReady ? it : it.skip)(
    'connects PlaywrightCdpBrowserEngine over token-authenticated CDP to the hardened real sidecar container and verifies HTML',
    async () => {
      const containerName = `ailora-browser-cdp-${process.pid}-${Date.now()}`;
      const port = await getFreePort();
      const allowedHost = `127.0.0.1:${port}`;
      const created = spawnSync(
        'docker',
        [
          'run',
          '-d',
          '--name',
          containerName,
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
      expect(created.status, created.stderr).toBe(0);
      const dataDir = mkdtempSync(join(tmpdir(), 'ailora-browser-cdp-int-'));
      const engine = new PlaywrightCdpBrowserEngine();
      try {
        const deadline = Date.now() + 15_000;
        let versionReady = false;
        while (Date.now() < deadline) {
          try {
            const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
              headers: { 'x-ailora-browser-token': CDP_TOKEN },
            });
            if (res.ok) {
              const body = (await res.json()) as Record<string, unknown>;
              if (typeof body['webSocketDebuggerUrl'] === 'string') {
                versionReady = true;
                break;
              }
            }
          } catch {
            // container still starting
          }
          await new Promise((resolveDelay) => setTimeout(resolveDelay, 150));
        }
        expect(versionReady).toBe(true);

        const unauthenticated = await httpGetToSidecar(port, '/json/version', {});
        expect(unauthenticated.status).toBe(403);
        const wrongHost = await httpGetToSidecar(port, '/json/version', {
          host: 'evil.example:9222',
          'x-ailora-browser-token': CDP_TOKEN,
        });
        expect(wrongHost.status).toBe(403);
        const wrongOrigin = await httpGetToSidecar(port, '/json/version', {
          origin: 'http://evil.example',
          'x-ailora-browser-token': CDP_TOKEN,
        });
        expect(wrongOrigin.status).toBe(403);
        const authenticated = await httpGetToSidecar(port, '/json/version', {
          'x-ailora-browser-token': CDP_TOKEN,
        });
        expect(authenticated.status).toBe(200);
        const version = JSON.parse(authenticated.body) as Record<string, unknown>;
        expect(typeof version['Browser']).toBe('string');
        const wsUrl = String(version['webSocketDebuggerUrl']);
        expect(wsUrl).toMatch(
          new RegExp(`^ws://127\\.0\\.0\\.1:${port}/devtools/browser/[0-9a-f-]+$`, 'u'),
        );

        expect(await wsAttempt(wsUrl)).toMatchObject({ opened: false, status: 403 });
        expect(
          await wsAttempt(wsUrl, {
            origin: 'http://evil.example',
            headers: { 'x-ailora-browser-token': CDP_TOKEN },
          }),
        ).toMatchObject({ opened: false, status: 403 });
        expect(
          await wsAttempt(wsUrl, {
            headers: { 'x-ailora-browser-token': CDP_TOKEN },
          }),
        ).toMatchObject({ opened: true });

        let connected = false;
        const cdpUrl = `http://127.0.0.1:${port}`;
        await engine.open({
          sessionId: 'verify_cdp_integration',
          runId: 'run_cdp_integration',
          dataDir,
          cdpUrl,
          cdpToken: CDP_TOKEN,
          onConnected: () => {
            connected = true;
          },
        });
        expect(connected).toBe(true);
        const verified = await engine.verifyHtml(
          'verify_cdp_integration',
          '<!doctype html><html><body><button id="go">Go</button><p id="out">ready</p><script>document.getElementById("go").addEventListener("click", () => { document.getElementById("out").textContent = "clicked"; });</script></body></html>',
        );
        expect(verified.ok).toBe(true);
        expect(verified.errors).toEqual([]);
        expect(verified.interactive_count).toBeGreaterThanOrEqual(1);
        // ADR-0086: real sidecar Chromium must expose software WebGL (ANGLE SwiftShader) for
        // Three.js/WebGL apps through the clean-room artifact verifier, not only via mocked
        // `webgl_available` unit tests.
        const webglHtml =
          '<!doctype html><html><body><canvas id="webgl-probe" width="64" height="64"></canvas><script>const c = document.getElementById("webgl-probe"); const gl = c.getContext("webgl2") || c.getContext("webgl"); if (!gl) { throw new Error("webgl unavailable"); }</script></body></html>';
        const webglBytes = Buffer.from(webglHtml, 'utf8');
        const webglVerified = await engine.verifyArtifact('verify_cdp_integration', {
          runId: 'run_cdp_integration',
          bundleId: 'bundle_webgl_integration',
          entry: 'index.html',
          presentation_surface: 'micro_card',
          files: [
            {
              path: 'index.html',
              mime_type: 'text/html',
              bytes: webglBytes,
              sha256: createHash('sha256').update(webglBytes).digest('hex'),
            },
          ],
        });
        expect(webglVerified.ok).toBe(true);
        expect(webglVerified.page_errors).toEqual([]);
        expect(webglVerified.webgl_available).toBe(true);
        await engine.close('verify_cdp_integration');
      } finally {
        await engine.close('verify_cdp_integration').catch(() => undefined);
        spawnSync('docker', ['rm', '-f', containerName], {
          stdio: 'ignore',
          timeout: 15_000,
        });
        rmSync(dataDir, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
