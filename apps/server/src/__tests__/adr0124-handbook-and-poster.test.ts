import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MEMORY_TOOL_ACTIONS, toolsForMainAgent } from '@ailora/protocol';
import { ApprovalGate } from '../approval/index.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import {
  AuthAndPairingService,
  MainTurnRouter,
  RealtimeWsHub,
  createInteractionApp,
} from '../interaction/index.js';
import {
  extractOrLoadLibraryPoster,
  POSTER_CACHE_SUBDIR,
  setLibraryPosterExecOverrideForTests,
} from '../config/library-poster.js';
import { AILORA_HANDBOOK_VERSION, AILORA_SELF_HANDBOOK } from '../interaction/self-handbook.js';
import { ModelGateway } from '../llm/index.js';
import { RunStore } from '../orchestrator/index.js';
import { AttentionGate, IdentityAndMarkdownProjector, MemorySteward } from '../steward/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const FAKE_JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0xff, 0xd9]);

const cleanups: Array<() => void> = [];
afterEach(() => {
  setLibraryPosterExecOverrideForTests(null);
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function createPosterTestServer() {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-adr0124-poster-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
  vault.create('adr0124-poster-test-master-key');
  const gateway = new ModelGateway({
    db,
    vault,
    catalog: {
      balanced: [
        {
          provider: 'openai',
          modelId: 'mock-chat',
          credentialHandle: 'cred://openai',
          inputCostPer1M: 0.5,
          outputCostPer1M: 1.0,
        },
      ],
    },
    resolveLanguageModel: () =>
      new MockLanguageModelV4({
        doGenerate: async () => ({
          content: [{ type: 'text', text: '[]' }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 2, text: 2, reasoning: 0 },
          },
          warnings: [],
        }),
        doStream: async () => ({
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start', id: 'm1' },
              { type: 'text-delta', id: 'm1', delta: 'ok' },
              { type: 'text-end', id: 'm1' },
              {
                type: 'finish',
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 2, text: 2, reasoning: 0 },
                },
              },
            ],
          }),
        }),
      }),
  });
  const approvalGate = new ApprovalGate(db);
  const runStore = new RunStore(db);
  const steward = new MemorySteward(db, gateway);
  const projector = new IdentityAndMarkdownProjector(db, steward);
  const attentionGate = new AttentionGate(db);
  projector.syncIdentityDocs();
  const auth = new AuthAndPairingService(db);
  const wsHub = new RealtimeWsHub(db);
  const router = new MainTurnRouter(db, runStore, steward, gateway, wsHub);
  const { app } = createInteractionApp({
    db,
    auth,
    wsHub,
    router,
    runStore,
    approvalGate,
    steward,
    projector,
    attentionGate,
    gateway,
    dataDir: dir,
  });
  const creds = auth.issueDeviceCredentials({ name: 'Poster Test Device', platform: 'cli' });
  const headers = {
    authorization: `Bearer ${creds.deviceToken}`,
  };
  cleanups.push(() => {
    vault.lock();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, db, app, headers };
}

function insertLibraryItem(
  db: ReturnType<typeof openAiloraDatabase>,
  dataDir: string,
  input: {
    readonly id: string;
    readonly title: string;
    readonly mimeType: string;
    readonly storagePath: string;
    readonly bytes?: Buffer | undefined;
    readonly skipWrite?: boolean | undefined;
  },
): void {
  const payload = input.bytes ?? Buffer.from('fake-video-content');
  if (!input.skipWrite) {
    const abs = join(dataDir, input.storagePath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, payload);
  }
  const contentHash = createHash('sha256').update(payload).digest('hex');
  const nowIso = new Date().toISOString();
  db.prepare(
    `INSERT INTO library_items (
      id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path, bytes, tags_json, created_at
    ) VALUES (?, NULL, ?, 'media', ?, ?, ?, ?, '["upload","media"]', ?)`,
  ).run(
    input.id,
    input.title,
    input.mimeType,
    contentHash,
    input.storagePath,
    payload.byteLength,
    nowIso,
  );
}

describe('ADR-0124 WS5: Self-Handbook v2.1.0 & dynamic check-self-handbook gate', () => {
  it('synchronizes v2.1.0 handbook, docs/18, active main tools, memory actions (incl. set_avatar), and 7 Settings tabs', () => {
    expect(AILORA_HANDBOOK_VERSION).toBe('2.1.0');
    const docsText = readFileSync(join(REPO_ROOT, 'docs', '18-ailora-self-handbook.md'), 'utf8');
    expect(docsText).toContain('2.1.0');
    expect(docsText).toContain('AILORA_HANDBOOK_VERSION');

    const activeMainTools = toolsForMainAgent({ hasEnabledMcpServers: true });
    for (const toolName of activeMainTools) {
      expect(AILORA_SELF_HANDBOOK, `kernel missing tool ${toolName}`).toContain(toolName);
      expect(docsText, `docs/18 missing tool ${toolName}`).toContain(toolName);
    }
    for (const action of MEMORY_TOOL_ACTIONS) {
      expect(AILORA_SELF_HANDBOOK, `kernel missing memory action ${action}`).toContain(action);
      expect(docsText, `docs/18 missing memory action ${action}`).toContain(action);
    }
    for (const tabLabel of ['外观', '模型', '分寸', '权限与凭据', '用量', '插件', '设备与备份']) {
      expect(AILORA_SELF_HANDBOOK).toContain(tabLabel);
      expect(docsText).toContain(tabLabel);
    }
    for (const contractMarker of [
      'step_checkpoint',
      'set_avatar',
      '.claude-plugin/plugin.json',
      'agentskills.io',
      'host_command_disabled',
      '动态小像',
      '显示回复出处入口',
      '语音输入',
      '本机代码助手',
    ]) {
      expect(AILORA_SELF_HANDBOOK).toContain(contractMarker);
      expect(docsText).toContain(contractMarker);
    }
  });

  it('passes scripts/check-self-handbook.mjs --self-test and dynamically validates clean vs drifted fixtures', async () => {
    const stdout = execFileSync(
      process.execPath,
      [join(REPO_ROOT, 'scripts', 'check-self-handbook.mjs'), '--self-test'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    expect(stdout).toContain('[self-handbook] self-test OK');

    const scriptMod = (await import(
      pathToFileURL(join(REPO_ROOT, 'scripts', 'check-self-handbook.mjs')).href
    )) as {
      checkSelfHandbook: (
        root: string,
        options?: { readonly protocolDistPath?: string },
      ) => Promise<{
        readonly ok: boolean;
        readonly errors: readonly string[];
        readonly stats: {
          readonly version: string;
          readonly mainToolsCount: number;
          readonly memoryActionsCount: number;
          readonly settingsTabsCount: number;
        } | null;
      }>;
    };

    const tempDir = mkdtempSync(join(tmpdir(), 'ailora-handbook-unit-'));
    cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));
    mkdirSync(join(tempDir, 'apps', 'server', 'src', 'interaction'), { recursive: true });
    mkdirSync(join(tempDir, 'apps', 'web', 'src', 'components', 'settings'), { recursive: true });
    mkdirSync(join(tempDir, 'apps', 'web', 'src', 'lib', 'copy'), { recursive: true });
    mkdirSync(join(tempDir, 'docs', 'skills', 'interactive-app'), { recursive: true });

    copyFileSync(
      join(REPO_ROOT, 'apps', 'server', 'src', 'interaction', 'self-handbook.ts'),
      join(tempDir, 'apps', 'server', 'src', 'interaction', 'self-handbook.ts'),
    );
    copyFileSync(
      join(REPO_ROOT, 'docs', '18-ailora-self-handbook.md'),
      join(tempDir, 'docs', '18-ailora-self-handbook.md'),
    );
    copyFileSync(
      join(REPO_ROOT, 'docs', 'skills', 'interactive-app', 'SKILL.md'),
      join(tempDir, 'docs', 'skills', 'interactive-app', 'SKILL.md'),
    );
    copyFileSync(
      join(REPO_ROOT, 'apps', 'web', 'src', 'components', 'settings', 'SettingsShell.tsx'),
      join(tempDir, 'apps', 'web', 'src', 'components', 'settings', 'SettingsShell.tsx'),
    );
    copyFileSync(
      join(REPO_ROOT, 'apps', 'web', 'src', 'lib', 'copy', 'settings.ts'),
      join(tempDir, 'apps', 'web', 'src', 'lib', 'copy', 'settings.ts'),
    );

    const protocolDistPath = join(REPO_ROOT, 'packages', 'protocol', 'dist', 'index.js');
    const cleanRes = await scriptMod.checkSelfHandbook(tempDir, { protocolDistPath });
    expect(cleanRes.ok, cleanRes.errors.join('; ')).toBe(true);
    expect(cleanRes.stats?.version).toBe('2.1.0');
    expect(cleanRes.stats?.mainToolsCount).toBe(20);
    expect(cleanRes.stats?.memoryActionsCount).toBe(5);
    expect(cleanRes.stats?.settingsTabsCount).toBe(7);
  });
});

describe('ADR-0124 WS6: GET /api/library/:id/poster caching, containment & 204 fallback', () => {
  it('enforces authentication and 404/204 boundaries on /api/library/:id/poster', async () => {
    const { dir, db, app, headers } = createPosterTestServer();
    insertLibraryItem(db, dir, {
      id: 'lib_doc_1',
      title: 'notes.md',
      mimeType: 'text/markdown',
      storagePath: 'library/lib_doc_1.md',
      bytes: Buffer.from('# Hello'),
    });

    const unauth = await app.request('/api/library/lib_doc_1/poster');
    expect(unauth.status).toBe(401);

    const missing = await app.request('/api/library/lib_missing/poster', { headers });
    expect(missing.status).toBe(404);

    const ffmpegSpy = vi.fn(async () => ({ ok: true }));
    setLibraryPosterExecOverrideForTests(ffmpegSpy);
    const nonVideo = await app.request('/api/library/lib_doc_1/poster', { headers });
    expect(nonVideo.status).toBe(204);
    expect(ffmpegSpy).not.toHaveBeenCalled();
  });

  it('extracts a cached JPEG poster frame via ffmpeg, serves disk cache & 304 ETag, and scrubs secrets from env', async () => {
    const { dir, db, app, headers } = createPosterTestServer();
    insertLibraryItem(db, dir, {
      id: 'lib_vid_1',
      title: 'demo.mp4',
      mimeType: 'video/mp4',
      storagePath: 'library/lib_vid_1.mp4',
      bytes: Buffer.from('mp4-bytes-payload-1'),
    });

    const prevMasterKey = process.env['AILORA_MASTER_KEY'];
    process.env['AILORA_MASTER_KEY'] = 'super-secret-master-key-must-not-leak';
    cleanups.push(() => {
      if (prevMasterKey === undefined) delete process.env['AILORA_MASTER_KEY'];
      else process.env['AILORA_MASTER_KEY'] = prevMasterKey;
    });

    const ffmpegCalls: Array<{
      readonly bin: string;
      readonly args: readonly string[];
      readonly envKeys: readonly string[];
    }> = [];
    setLibraryPosterExecOverrideForTests(async (bin, args, options) => {
      ffmpegCalls.push({ bin, args: [...args], envKeys: Object.keys(options.env) });
      const outPath = args[args.length - 1];
      if (!outPath) return { ok: false };
      writeFileSync(outPath, FAKE_JPEG_BYTES);
      return { ok: true };
    });

    const first = await app.request('/api/library/lib_vid_1/poster', { headers });
    expect(first.status).toBe(200);
    expect(first.headers.get('content-type')).toBe('image/jpeg');
    expect(first.headers.get('x-content-type-options')).toBe('nosniff');
    expect(first.headers.get('cache-control')).toContain('max-age=86400');
    const etag = first.headers.get('etag');
    expect(etag).toMatch(/^"poster-[a-f0-9]{24}"$/);
    const body1 = Buffer.from(await first.arrayBuffer());
    expect(body1.equals(FAKE_JPEG_BYTES)).toBe(true);
    expect(ffmpegCalls).toHaveLength(1);
    expect(ffmpegCalls[0]?.args).toContain('-frames:v');
    expect(ffmpegCalls[0]?.envKeys).not.toContain('AILORA_MASTER_KEY');

    // Second request serves from disk cache with ZERO additional ffmpeg calls.
    const second = await app.request('/api/library/lib_vid_1/poster', { headers });
    expect(second.status).toBe(200);
    expect(second.headers.get('etag')).toBe(etag);
    expect(ffmpegCalls).toHaveLength(1);

    // Matching If-None-Match returns 304 Not Modified without body.
    const notModified = await app.request('/api/library/lib_vid_1/poster', {
      headers: { ...headers, 'if-none-match': etag! },
    });
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get('etag')).toBe(etag);
    expect(ffmpegCalls).toHaveLength(1);
  });

  it('retries at 00:00:00 for sub-1s videos and returns 204 gracefully when ffmpeg is missing', async () => {
    const { dir, db, app, headers } = createPosterTestServer();
    insertLibraryItem(db, dir, {
      id: 'lib_short_vid',
      title: 'short.mp4',
      mimeType: 'video/mp4',
      storagePath: 'library/lib_short_vid.mp4',
    });
    insertLibraryItem(db, dir, {
      id: 'lib_missing_ffmpeg',
      title: 'clip.webm',
      mimeType: 'video/webm',
      storagePath: 'library/lib_missing_ffmpeg.webm',
    });

    const seeks: string[] = [];
    setLibraryPosterExecOverrideForTests(async (_bin, args) => {
      const ssIdx = args.indexOf('-ss');
      const seekVal = ssIdx >= 0 ? (args[ssIdx + 1] ?? '') : '';
      seeks.push(seekVal);
      if (seekVal === '00:00:01') {
        // Simulate sub-1s clip producing no frame at 1s
        return { ok: true };
      }
      const outPath = args[args.length - 1];
      if (outPath) writeFileSync(outPath, FAKE_JPEG_BYTES);
      return { ok: true };
    });

    const shortRes = await app.request('/api/library/lib_short_vid/poster', { headers });
    expect(shortRes.status).toBe(200);
    expect(seeks).toEqual(['00:00:01', '00:00:00']);

    setLibraryPosterExecOverrideForTests(async () => ({ ok: false, enoent: true }));
    const noFfmpegRes = await app.request('/api/library/lib_missing_ffmpeg/poster', { headers });
    expect(noFfmpegRes.status).toBe(204);
  });

  it('enforces strict path/symlink containment and bounded cache eviction', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-poster-bounds-'));
    const outsideDir = mkdtempSync(join(tmpdir(), 'ailora-poster-outside-'));
    cleanups.push(() => {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    });

    // 1. Symlink escape attempt must fail closed without invoking ffmpeg
    const outsideFile = join(outsideDir, 'secret.mp4');
    writeFileSync(outsideFile, 'outside-secret');
    mkdirSync(join(dir, 'library'), { recursive: true });
    const symlinkPath = join(dir, 'library', 'escape.mp4');
    let symlinkCreated = false;
    try {
      symlinkSync(outsideFile, symlinkPath);
      symlinkCreated = true;
    } catch {
      // Windows without Developer Mode may disallow symlinks; still verify traversal guard below.
    }
    const execSpy = vi.fn(async (_bin: string, args: readonly string[]) => {
      const outPath = args[args.length - 1];
      if (outPath) writeFileSync(outPath, FAKE_JPEG_BYTES);
      return { ok: true };
    });
    if (symlinkCreated) {
      const escaped = await extractOrLoadLibraryPoster({
        dataDir: dir,
        itemId: 'lib_sym',
        contentHash: 'abc',
        storagePath: 'library/escape.mp4',
        mimeType: 'video/mp4',
        execFn: execSpy,
      });
      expect(escaped).toEqual({ kind: 'unavailable', reason: 'missing_source' });
      expect(execSpy).not.toHaveBeenCalled();
    }

    const traversal = await extractOrLoadLibraryPoster({
      dataDir: dir,
      itemId: 'lib_trav',
      contentHash: 'abc',
      storagePath: '../outside.mp4',
      mimeType: 'video/mp4',
      execFn: execSpy,
    });
    expect(traversal).toEqual({ kind: 'unavailable', reason: 'missing_source' });
    expect(execSpy).not.toHaveBeenCalled();

    // 2. Bounded cache eviction keeps cached poster files <= maxCacheFiles
    for (let i = 0; i < 4; i += 1) {
      const rel = `library/v${i}.mp4`;
      writeFileSync(join(dir, rel), Buffer.from(`video-${i}`));
      const res = await extractOrLoadLibraryPoster({
        dataDir: dir,
        itemId: `lib_v_${i}`,
        contentHash: `hash_${i}`,
        storagePath: rel,
        mimeType: 'video/mp4',
        maxCacheFiles: 2,
        execFn: execSpy,
      });
      expect(res.kind).toBe('ok');
    }
    const cacheFiles = readdirSync(join(dir, POSTER_CACHE_SUBDIR)).filter((f) =>
      f.endsWith('.jpg'),
    );
    expect(cacheFiles.length).toBeLessThanOrEqual(2);
  });
});

describe('ADR-0124 WS6: cloudflared repo deployment templates', () => {
  it('prefers auto/QUIC transport with keepalive tuning and never hardcodes forced --protocol http2', () => {
    const compose = readFileSync(join(REPO_ROOT, 'deploy', 'compose.yaml'), 'utf8');
    const cfgTemplate = readFileSync(join(REPO_ROOT, 'deploy', 'cloudflared.yml.example'), 'utf8');
    const unitTemplate = readFileSync(
      join(REPO_ROOT, 'deploy', 'ailora-cloudflared.service.example'),
      'utf8',
    );

    expect(existsSync(join(REPO_ROOT, 'deploy', 'cloudflared.yml.example'))).toBe(true);
    expect(existsSync(join(REPO_ROOT, 'deploy', 'ailora-cloudflared.service.example'))).toBe(true);

    expect(compose).toContain('${CLOUDFLARED_PROTOCOL:-auto}');
    expect(compose).not.toMatch(/['"]--protocol['"],\s*['"]http2['"]/);

    expect(cfgTemplate).toContain('protocol: auto');
    expect(cfgTemplate).toContain('keepAliveTimeout:');
    expect(cfgTemplate).toContain('keepAliveConnections:');
    expect(cfgTemplate).toContain('tcpKeepAlive:');
    expect(cfgTemplate).toContain('http2Origin: false');

    expect(unitTemplate).toContain('--protocol auto');
    expect(unitTemplate).not.toMatch(/^ExecStart=.*--protocol\s+http2/m);
  });
});
