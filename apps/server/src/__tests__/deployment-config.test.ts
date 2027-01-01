import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { DEFAULT_MANAGED_BROWSER_IMAGE, DEFAULT_SANDBOX_IMAGE } from '@ailora/protocol';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const read = (rel: string): string => readFileSync(resolve(ROOT, rel), 'utf8');

function toBashPath(filePath: string): string {
  if (process.platform !== 'win32') return filePath;
  const normalized = filePath.replace(/\\/g, '/');
  const drive = /^([A-Za-z]):\/(.*)$/.exec(normalized);
  return drive ? `/${drive[1]!.toLowerCase()}/${drive[2]!}` : normalized;
}

type FakeHealthMode = 'ok' | 'broker_degraded' | 'core_degraded';

function findPowerShell(): string | null {
  const candidates =
    process.platform === 'win32'
      ? ['powershell.exe', 'powershell', 'pwsh']
      : ['pwsh', 'powershell'];
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], {
        stdio: 'pipe',
        timeout: 8_000,
      });
      return candidate;
    } catch {
      // Try the next PowerShell binary.
    }
  }
  return null;
}

function findBash(): string {
  if (process.platform === 'win32') {
    const gitBashCandidates = [
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
    ];
    for (const candidate of gitBashCandidates) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return 'bash';
}

const BASH_RUNTIME = findBash();

const POWERSHELL_RUNTIME = findPowerShell();

function runBootstrapWithFakeDocker(
  env: Readonly<Record<string, string>>,
  healthMode: FakeHealthMode = 'ok',
): {
  readonly envFile: string;
  readonly dockerLog: string;
} {
  const tempRoot = mkdtempSync(join(tmpdir(), 'ailora-bootstrap-'));
  try {
    mkdirSync(join(tempRoot, 'deploy'), { recursive: true });
    writeFileSync(join(tempRoot, 'deploy', 'bootstrap.sh'), read('deploy/bootstrap.sh'), 'utf8');
    const envFile = join(tempRoot, '.env');
    writeFileSync(
      envFile,
      'AILORA_MASTER_KEY=dGVzdC1rZXktMTIzNDU2Nzg5MDEyMzQ1Njc4OTAxMjM=\nAILORA_BROKER_SECRET=test-secret\nDOCKER_GID=1234\n',
      'utf8',
    );
    const fakeBin = join(tempRoot, 'fakebin');
    mkdirSync(fakeBin, { recursive: true });
    const dockerLog = join(tempRoot, 'docker.log');
    const fakeDocker = join(fakeBin, 'docker');
    writeFileSync(
      fakeDocker,
      `#!/usr/bin/env bash
printf '%s\\n' "\${DOCKER_GID:-}" >> "$FAKE_DOCKER_LOG"
if [ "$1" = "compose" ]; then
  case " $* " in
    *" exec "*)
      case " $* " in
        *"sandbox-broker"*"j.status==='ok'"*)
          if [ "$FAKE_HEALTH_MODE" = "broker_degraded" ]; then
            echo "degraded: docker_unavailable (docker_ready=false, sandbox_image_present=false)" >&2
            exit 2
          fi
          exit 0
          ;;
        *"ailora-core"*"j.brain==='ok'"*)
          if [ "$FAKE_HEALTH_MODE" = "core_degraded" ]; then
            echo '{"ok":false,"brain":"error"}' >&2
            exit 2
          fi
          exit 0
          ;;
        *)
          echo "unexpected compose exec: $*" >&2
          exit 9
          ;;
      esac
      ;;
    *" ps -q "*) echo fake-cid ;;
  esac
  exit 0
fi
if [ "$1" = "inspect" ]; then
  echo healthy
  exit 0
fi
if [ "$1" = "info" ]; then
  echo "Docker Desktop"
  exit 0
fi
exit 0
`,
      'utf8',
    );
    chmodSync(fakeDocker, 0o755);
    const dataDir = join(tempRoot, 'data');
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...env,
      AILORA_ENV_FILE: toBashPath(envFile),
      AILORA_DATA_HOST_DIR: toBashPath(dataDir),
      FAKE_DOCKER_LOG: toBashPath(dockerLog),
      FAKE_HEALTH_MODE: healthMode,
    };
    delete childEnv.DOCKER_GID;
    if (env.DOCKER_GID !== undefined) childEnv.DOCKER_GID = env.DOCKER_GID;
    execFileSync(
      BASH_RUNTIME,
      [
        '-c',
        'export PATH="$1:$PATH"; exec bash "$2"',
        'ailora-bootstrap-test',
        toBashPath(fakeBin),
        toBashPath(join(tempRoot, 'deploy', 'bootstrap.sh')),
      ],
      {
        cwd: tempRoot,
        env: childEnv,
        stdio: 'pipe',
      },
    );
    return {
      envFile: readFileSync(envFile, 'utf8'),
      dockerLog: existsSync(dockerLog) ? readFileSync(dockerLog, 'utf8') : '',
    };
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

function runBootstrapFailure(
  env: Readonly<Record<string, string>>,
  healthMode: FakeHealthMode,
): { readonly status: number | null; readonly stderr: string } {
  try {
    runBootstrapWithFakeDocker(env, healthMode);
  } catch (err) {
    const failure = err as { status?: number | null; stderr?: string | Buffer };
    return {
      status: failure.status ?? null,
      stderr: String(failure.stderr ?? ''),
    };
  }
  throw new Error(`Expected bootstrap to fail for health mode ${healthMode}`);
}

describe('Phase 4 deployment configuration (ADR-0066)', () => {
  it('keeps compose topology, healthchecks and image references consistent', () => {
    const compose = read('deploy/compose.yaml');
    expect(compose).toContain('image: ghcr.io/ebonyhtx/ailora-core:${AILORA_IMAGE_TAG:-latest}');
    expect(compose).toContain(
      'image: ghcr.io/ebonyhtx/ailora-sandbox-broker:${AILORA_IMAGE_TAG:-latest}',
    );
    expect(compose).toContain(
      `AILORA_SANDBOX_IMAGE=\${AILORA_SANDBOX_IMAGE:-${DEFAULT_SANDBOX_IMAGE}}`,
    );
    expect(compose).toContain(
      'depends_on:\n      sandbox-broker:\n        condition: service_healthy',
    );
    expect(compose).toContain('http://127.0.0.1:9000/v1/health');
    expect(compose).toContain('http://127.0.0.1:8080/healthz');
    expect(compose).toContain('/nodejs/bin/node');
    expect(compose).toContain(
      'AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK=${AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK:-}',
    );
    expect(compose).toContain(
      'AILORA_SANDBOX_PACKAGE_CACHE_DIR=${AILORA_SANDBOX_PACKAGE_CACHE_DIR:-/var/lib/ailora/cache/packages}',
    );
    expect(compose).toContain(
      'AILORA_SANDBOX_PACKAGE_REGISTRY=${AILORA_SANDBOX_PACKAGE_REGISTRY:-}',
    );
    expect(compose).toContain('AILORA_DATA_CONTAINER_DIR=/var/lib/ailora');
    expect(compose).toContain('DOCKER_GID');
    expect(compose).toContain('AILORA_EGRESS_CONTROL_VOLUME=ailora_egress_control');
    expect(compose).toMatch(
      /ailora_egress_control:\s*\n\s*# Pin the Docker volume name[\s\S]*?\n\s*name: ailora_egress_control/,
    );

    const brokerSlice = compose.slice(
      compose.indexOf('\n  sandbox-broker:\n'),
      compose.indexOf('\n  # Default-enabled single browser sidecar;'),
    );
    expect(brokerSlice).toContain('networks:\n      - internal');
    expect(brokerSlice).not.toContain('      - egress\n');
    expect(brokerSlice).toContain('AILORA_SANDBOX_EGRESS_MODE=unix');
    expect(brokerSlice).toContain('ailora_egress_control:/var/lib/ailora/egress-control:rw');
    expect(brokerSlice).toContain("cpus: '0.5'");
    expect(brokerSlice).toContain('/var/lib/ailora/workspace/plugin-data');
    expect(brokerSlice).toContain('/var/lib/ailora/cache/packages:rw');
    expect(brokerSlice).toContain('/var/run/docker.sock:/var/run/docker.sock');
    expect(brokerSlice).toContain("group_add:\n      - '${DOCKER_GID:-0}'");
    expect(brokerSlice).toContain(
      'AILORA_BROWSER_CDP_TOKEN=${AILORA_BROWSER_CDP_TOKEN:?set AILORA_BROWSER_CDP_TOKEN}',
    );

    const browserSlice = compose.slice(
      compose.indexOf('\n  ailora-browser:\n'),
      compose.indexOf('\n  litestream:\n'),
    );
    expect(browserSlice).toContain(`image: ${DEFAULT_MANAGED_BROWSER_IMAGE}`);
    expect(browserSlice).toContain("command: ['node', '/opt/ailora-browser/server.mjs']");
    expect(browserSlice).not.toContain('run-server');
    expect(browserSlice).toContain('./browser-sidecar:/opt/ailora-browser:ro');
    expect(browserSlice).toContain('AILORA_BROWSER_CDP_PORT=9222');
    expect(browserSlice).toContain('AILORA_BROWSER_ALLOWED_HOST=ailora-browser:9222');
    expect(browserSlice).toContain(
      'AILORA_BROWSER_CDP_TOKEN=${AILORA_BROWSER_CDP_TOKEN:?set AILORA_BROWSER_CDP_TOKEN}',
    );
    expect(browserSlice).toContain("user: '1001:1001'");
    expect(browserSlice).toContain('read_only: true');
    expect(browserSlice).toContain(`cap_drop:
      - ALL`);
    expect(browserSlice).toContain('/tmp:rw,nosuid,nodev,size=256m');
    const sidecarSource = read('deploy/browser-sidecar/server.mjs');
    expect(sidecarSource).toContain('timingSafeEqual');
    expect(sidecarSource).toContain('x-ailora-browser-token');
    expect(sidecarSource).toContain('AILORA_BROWSER_ALLOWED_HOST');
    expect(sidecarSource).toContain('AILORA_BROWSER_CDP_TOKEN');
    expect(sidecarSource).toContain('--remote-allow-origins=');
    expect(sidecarSource).not.toContain('--remote-allow-origins=*');
    expect(sidecarSource).not.toContain('Origin: http://127.0.0.1:${internalPort}');
    expect(existsSync(resolve(ROOT, 'deploy/browser-sidecar/server.mjs'))).toBe(true);

    const coreSlice = compose.slice(
      compose.indexOf('\n  ailora-core:\n'),
      compose.indexOf('\n  sandbox-broker:\n'),
    );
    expect(coreSlice).toContain("cpus: '1.5'");
    expect(coreSlice).toContain("'/nodejs/bin/node'");
    expect(coreSlice).toContain('AILORA_DOMAIN=${AILORA_DOMAIN:-localhost}');
    expect(coreSlice).toContain(
      'AILORA_BROWSER_CDP_TOKEN=${AILORA_BROWSER_CDP_TOKEN:?set AILORA_BROWSER_CDP_TOKEN}',
    );

    const caddy = read('deploy/Caddyfile');
    expect(caddy).toContain('@mainApp not path /bundle-preview /bundle-preview/*');
    expect(caddy).toContain('header @mainApp ?X-Frame-Options "DENY"');
    expect(caddy).not.toMatch(/header\s*\{[^}]*X-Frame-Options/m);
    const bundleCaddy = read('deploy/Caddyfile.bundle.example');
    expect(bundleCaddy).toContain('*.bundle.{$AILORA_DOMAIN:example.com}');
    expect(bundleCaddy).toContain('reverse_proxy ailora-core:8080');
    expect(bundleCaddy).not.toMatch(/^\s*X-Frame-Options\b/im);
  });

  it('aligns local HMR/prod-preview public origins and proxies fallback previews', () => {
    const devScript = read('scripts/dev.mjs');
    expect(devScript).toContain('const uiOrigin = opts.prodPreview');
    expect(devScript).toContain(
      "AILORA_PUBLIC_ORIGIN: process.env['AILORA_PUBLIC_ORIGIN']?.trim() || uiOrigin,",
    );
    expect(devScript).toContain('? `http://127.0.0.1:${opts.serverPort}`');
    expect(devScript).toContain(': `http://127.0.0.1:${opts.webPort}`;');
    const viteConfig = read('apps/web/vite.config.ts');
    expect(viteConfig).toContain(
      "const apiTarget = `http://127.0.0.1:${process.env['AILORA_PORT'] ?? '8080'}`;",
    );
    expect(viteConfig).toContain("'/bundle-preview': apiTarget,");
    expect(viteConfig).toContain("target: apiTarget.replace(/^http/u, 'ws'),");
    for (const script of [
      'scripts/e2e-agent.mjs',
      'scripts/e2e-live.mjs',
      'scripts/audit-ui.mjs',
      'scripts/e2e-extension.mjs',
    ]) {
      expect(read(script), script).toContain("process.env['AILORA_PUBLIC_ORIGIN']?.trim() ||");
    }
  });

  it('stops active runs after any failed real-model E2E scenario', () => {
    const agentE2e = read('scripts/e2e-agent.mjs');
    expect(agentE2e).toMatch(
      /if \(caughtError\) \{[\s\S]*?if \(isBudget\) \{[\s\S]*?\}\s*\/\/ Any failed scenario[\s\S]*?await stopActiveRuns\(\);/,
    );
  });

  it('matches the current offer-slip copy in the real-model E2E flow', () => {
    const agentE2e = read('scripts/e2e-agent.mjs');
    expect(agentE2e).toContain('以后这类不用再问我？');
    expect(agentE2e).toContain('就这样托付');
    expect(agentE2e).not.toContain('以后同范围都准许');
  });

  it('packages built-in system skills into the production server bundle', () => {
    const pkg = JSON.parse(read('apps/server/package.json')) as {
      readonly scripts?: { readonly build?: string };
    };
    expect(pkg.scripts?.build).toContain("fs.cpSync('../../docs/skills','dist/docs/skills'");
    const core = read('deploy/docker/Dockerfile.core');
    expect(core).toContain('COPY docs/skills docs/skills');
    expect(core).toContain('test -d /out/server/dist/docs/skills');

    // Execute the real resolver from a simulated deployed dist layout (docs/skills copied next
    // to dist/config, cwd without docs/skills) instead of only asserting source strings.
    const source = read('apps/server/src/config/builtin-skills.ts');
    const transpiled = ts.transpileModule(source, {
      fileName: 'builtin-skills.ts',
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
    });
    expect(transpiled.diagnostics ?? []).toHaveLength(0);
    const tempRoot = mkdtempSync(join(tmpdir(), 'ailora-skill-dist-'));
    try {
      const deployedDist = join(tempRoot, 'deployed', 'dist');
      mkdirSync(join(deployedDist, 'config'), { recursive: true });
      const modulePath = join(deployedDist, 'config', 'builtin-skills.mjs');
      writeFileSync(modulePath, transpiled.outputText, 'utf8');
      cpSync(resolve(ROOT, 'docs', 'skills'), join(deployedDist, 'docs', 'skills'), {
        recursive: true,
      });
      const workDir = join(tempRoot, 'work');
      mkdirSync(workDir, { recursive: true });
      const probe = `
        const m = await import(${JSON.stringify(pathToFileURL(modulePath).href)});
        const interactive = m.readSystemSkillFile('interactive-app');
        const avatar = m.readSystemSkillFile('companion-avatar');
        console.log(JSON.stringify({
          slugs: m.scanSystemSkillSlugs(),
          interactivePath: interactive?.filePath ?? null,
          interactiveContent: interactive?.content.slice(0, 80) ?? null,
          avatarPath: avatar?.filePath ?? null,
          scopeSlugs: [...m.SYSTEM_SKILL_ACCESS_SCOPES.keys()].sort(),
        }));
      `;
      const raw = execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
        cwd: workDir,
        encoding: 'utf8',
        timeout: 15_000,
      });
      const result = JSON.parse(raw) as {
        slugs: string[];
        interactivePath: string | null;
        interactiveContent: string | null;
        avatarPath: string | null;
        scopeSlugs: string[];
      };
      // ADR-0124 WS2 retired companion-avatar & media-understanding; interactive-app stays as internal guide.
      expect(result.slugs).toEqual(['interactive-app']);
      expect(result.scopeSlugs).toEqual(['interactive-app']);
      expect(result.interactivePath).toBe(
        join(deployedDist, 'docs', 'skills', 'interactive-app', 'SKILL.md'),
      );
      expect(result.interactiveContent).toContain('Interactive App Craft');
      expect(result.avatarPath).toBeNull();
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('fixes Dockerfiles and unifies release image paths and tags', () => {
    const core = read('deploy/docker/Dockerfile.core');
    const broker = read('deploy/docker/Dockerfile.broker');
    for (const dockerfile of [core, broker]) {
      expect(dockerfile).toContain('packages/model-option-map/package.json');
      expect(dockerfile).not.toContain('packages/core/');
      expect(dockerfile).toContain('pnpm --filter @ailora/protocol build');
    }
    expect(core).toContain('pnpm --filter @ailora/model-option-map build');
    expect(core).toContain('COPY scripts/generate-theme-css.mjs scripts/');
    expect(broker).toContain('FROM docker:27-cli AS dockercli');
    expect(broker).toContain('COPY --from=dockercli /usr/local/bin/docker /usr/local/bin/docker');
    expect(broker).toContain('mkdir -p /out/egress-control');
    expect(broker).toContain(
      'COPY --from=builder --chown=65532:65532 /out/egress-control /control',
    );
    expect(broker).toContain(
      'COPY --from=builder --chown=65532:65532 /out/egress-control /var/lib/ailora/egress-control',
    );

    const release = read('.github/workflows/release.yml');
    expect(release).toContain('- component: sandbox-broker');
    expect(release).toContain('type=raw,value=latest');
    expect(release).toContain('ailora-${{ matrix.component }}');
    expect(release).not.toContain('ghcr.io/${{ github.repository }}/ailora-');
  });

  it('bootstrap scripts generate secrets safely, create the real directories and verify health', () => {
    const sh = read('deploy/bootstrap.sh');
    expect(sh).toContain('workspace/custom-skills');
    expect(sh).not.toContain('config/skills');
    expect(sh).toContain('workspace/plugins');
    expect(sh).toContain('workspace/plugin-data');
    expect(sh).toContain('cache/packages');
    expect(sh).toContain('docker compose version');
    expect(sh).toContain('docker image inspect');
    expect(sh).toContain('docker pull');
    expect(sh).toContain('DOCKER_GID');
    expect(sh).toContain('wait_healthy');
    expect(sh).toContain('/v1/health');
    expect(sh).toContain('/healthz');
    expect(sh).not.toMatch(/echo[^\n]*\$(MASTER_KEY|BROKER_SECRET)/);

    expect(existsSync(resolve(ROOT, 'deploy/bootstrap.ps1'))).toBe(true);
    const ps1 = read('deploy/bootstrap.ps1');
    expect(sh).toContain('AILORA_BROWSER_CDP_TOKEN');
    expect(ps1).toContain('AILORA_BROWSER_CDP_TOKEN');
    expect(ps1).toContain('RandomNumberGenerator');
    expect(ps1).toContain('docker compose version');
    expect(ps1).toContain('workspace/custom-skills');
    expect(ps1).toContain('workspace/plugin-data');
    expect(ps1).toContain('docker image inspect');
    expect(ps1).toContain('docker pull');
    expect(ps1).toContain('/v1/health');
    expect(ps1).toContain('/healthz');
    expect(ps1).not.toMatch(/Write-Host[^\n]*\$(masterKey|brokerSecret|content)/);
  });

  it('bootstrap.sh preserves an existing .env DOCKER_GID and lets explicit shell env win', () => {
    const preserved = runBootstrapWithFakeDocker({});
    expect(preserved.envFile).toContain('DOCKER_GID=1234');
    expect(preserved.envFile.match(/^DOCKER_GID=/gm)?.length).toBe(1);
    expect(preserved.envFile).toMatch(/^AILORA_BROWSER_CDP_TOKEN=[0-9a-f]{64}$/mu);
    expect(preserved.envFile.match(/^AILORA_BROWSER_CDP_TOKEN=/gm)?.length).toBe(1);
    expect(preserved.dockerLog.split('\n').some((line) => line.trim() === '1234')).toBe(true);

    const overridden = runBootstrapWithFakeDocker({ DOCKER_GID: '9999' });
    expect(overridden.envFile).toContain('DOCKER_GID=1234');
    expect(overridden.envFile.match(/^DOCKER_GID=/gm)?.length).toBe(1);
    expect(overridden.dockerLog.split('\n').some((line) => line.trim() === '9999')).toBe(true);
  }, 60_000);

  it('bootstrap.sh fails nonzero with readable hints when broker or core health validation fails', () => {
    const brokerDegraded = runBootstrapFailure({}, 'broker_degraded');
    expect(brokerDegraded.status).not.toBe(0);
    expect(brokerDegraded.stderr).toContain('sandbox-broker is reachable but not ready');
    expect(brokerDegraded.stderr).toContain('docker_unavailable');

    const coreDegraded = runBootstrapFailure({}, 'core_degraded');
    expect(coreDegraded.status).not.toBe(0);
    expect(coreDegraded.stderr).toContain('ailora-core /healthz check failed');
  }, 60_000);

  it('refuses to start the browser sidecar bridge without a control token', () => {
    const result = spawnSync(
      process.execPath,
      [resolve(ROOT, 'deploy/browser-sidecar/server.mjs')],
      {
        env: { ...process.env, AILORA_BROWSER_CDP_TOKEN: '' },
        encoding: 'utf8',
        timeout: 5_000,
      },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('AILORA_BROWSER_CDP_TOKEN');
  });

  it('enables SwiftShader software WebGL in browser sidecar and configures generic isolated build sandbox defaults (ADR-0086/ADR-0088)', () => {
    const sidecar = read('deploy/browser-sidecar/server.mjs');
    expect(sidecar).toContain('--use-gl=angle');
    expect(sidecar).toContain('--use-angle=swiftshader-webgl');
    expect(sidecar).toContain('--enable-unsafe-swiftshader');
    expect(sidecar).toContain("'--ignore-gpu-blocklist'");
    expect(sidecar).not.toContain("'--disable-gpu'");

    const envExample = read('.env.example');
    expect(envExample).toMatch(/^AILORA_SANDBOX_ALLOW_BUILD_NETWORK=true$/m);
    expect(envExample).toMatch(/^AILORA_SANDBOX_CACHE_DIR=\/var\/lib\/ailora\/cache\/packages$/m);
    expect(envExample).not.toMatch(/^AILORA_SANDBOX_PACKAGE_REGISTRY=https?:\/\//m);

    const compose = read('deploy/compose.yaml');
    expect(compose).toContain(
      'AILORA_SANDBOX_ALLOW_BUILD_NETWORK=${AILORA_SANDBOX_ALLOW_BUILD_NETWORK:-}',
    );
    expect(compose).toContain(
      'AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK=${AILORA_SANDBOX_ALLOW_PACKAGE_NETWORK:-}',
    );
    expect(compose).toContain('AILORA_SANDBOX_CACHE_DIR:-/var/lib/ailora/cache/packages');
    expect(compose).not.toContain('registry.npmjs.org');

    // ADR-0124: cloudflared global flags (--no-autoupdate, --config) must appear strictly BEFORE `tunnel`.
    const cloudflaredSlice = compose.slice(compose.indexOf('\n  cloudflared:\n'));
    const cloudflaredCommand = cloudflaredSlice.slice(cloudflaredSlice.indexOf('command:'));
    const noAutoupdateIdx = cloudflaredCommand.indexOf("'--no-autoupdate'");
    const tunnelIdx = cloudflaredCommand.indexOf("'tunnel'");
    expect(noAutoupdateIdx).toBeGreaterThan(-1);
    expect(tunnelIdx).toBeGreaterThan(noAutoupdateIdx);

    const cloudflaredUnit = read('deploy/ailora-cloudflared.service.example');
    expect(cloudflaredUnit).toMatch(
      /^ExecStart=\/usr\/bin\/cloudflared\s+--no-autoupdate\s+--config\s+\/etc\/cloudflared\/config\.yml\s+tunnel\b/m,
    );
    expect(cloudflaredUnit).not.toMatch(/cloudflared\s+tunnel\b[^\n]*--(?:no-autoupdate|config)\b/);

    const sandboxDockerfile = read('deploy/docker/Dockerfile.sandbox');
    expect(sandboxDockerfile).toContain('ca-certificates curl git jq python3 python3-venv');
    expect(sandboxDockerfile).not.toContain('rm -f /usr/bin/curl');
    expect(sandboxDockerfile).toMatch(/npm install -g pnpm@\d+\.\d+\.\d+ bun@\d+\.\d+\.\d+/);
    expect(sandboxDockerfile).not.toContain('NPM_CONFIG_ALLOW_SCRIPTS');
    expect(sandboxDockerfile).toContain('ENV HOME=/sandbox-home');
  });

  (POWERSHELL_RUNTIME ? it : it.skip)(
    'bootstrap.ps1 parses cleanly with the system PowerShell parser',
    () => {
      const scriptPath = resolve(ROOT, 'deploy', 'bootstrap.ps1').replace(/'/g, "''");
      const command = `$tokens = $null; $errors = $null; [System.Management.Automation.Language.Parser]::ParseFile('${scriptPath}', [ref]$tokens, [ref]$errors) | Out-Null; if ($errors -and $errors.Count -gt 0) { $errors | ForEach-Object { [Console]::Error.WriteLine($_.Message) }; exit 1 }`;
      const out = execFileSync(
        POWERSHELL_RUNTIME ?? 'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', command],
        { encoding: 'utf8', stdio: 'pipe', timeout: 20_000 },
      );
      expect(out.trim()).toBe('');
    },
  );
});
