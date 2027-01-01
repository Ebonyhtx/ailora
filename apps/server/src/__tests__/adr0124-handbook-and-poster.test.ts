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
  buildFfmpegPosterArgs,
  detectLocalVideoContainerDemuxer,
  extractOrLoadLibraryPoster,
  MAX_CONCURRENT_POSTER_EXTRACTIONS,
  POSTER_CACHE_SUBDIR,
  purgeLibraryPosterCache,
  setLibraryPosterExecOverrideForTests,
  validateLocalVideoContainerHeader,
} from '../config/library-poster.js';
import { AILORA_HANDBOOK_VERSION, AILORA_SELF_HANDBOOK } from '../interaction/self-handbook.js';
import { ModelGateway } from '../llm/index.js';
import { RunStore } from '../orchestrator/index.js';
import { AttentionGate, IdentityAndMarkdownProjector, MemorySteward } from '../steward/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const FAKE_JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0xff, 0xd9]);

function makeMinimalMp4Bytes(tag = '1'): Buffer {
  // Valid ISO BMFF ftyp box (24 bytes) + tag payload
  return Buffer.concat([
    Buffer.from([
      0x00,
      0x00,
      0x00,
      0x18, // box size = 24
      0x66,
      0x74,
      0x79,
      0x70, // 'ftyp'
      0x6d,
      0x70,
      0x34,
      0x32, // major brand 'mp42'
      0x00,
      0x00,
      0x00,
      0x00, // minor version
      0x69,
      0x73,
      0x6f,
      0x6d, // compatible brand 'isom'
      0x6d,
      0x70,
      0x34,
      0x32, // compatible brand 'mp42'
    ]),
    Buffer.from(`mdat-payload-${tag}`, 'utf8'),
  ]);
}

function makeMinimalWebmBytes(tag = '1'): Buffer {
  // Valid EBML header (WebM/Matroska) 0x1A 0x45 0xDF 0xA3
  return Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]),
    Buffer.from(`webm-payload-${tag}`, 'utf8'),
  ]);
}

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
): string {
  const payload = input.bytes ?? makeMinimalMp4Bytes(input.id);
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
  return contentHash;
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

  it('extracts a cached JPEG poster frame via ffmpeg, serves disk cache & 304 ETag, enforces conditional immutable Cache-Control, and scrubs secrets from env', async () => {
    const { dir, db, app, headers } = createPosterTestServer();
    const contentHash = insertLibraryItem(db, dir, {
      id: 'lib_vid_1',
      title: 'demo.mp4',
      mimeType: 'video/mp4',
      storagePath: 'library/lib_vid_1.mp4',
      bytes: makeMinimalMp4Bytes('demo-1'),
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

    // Without ?v=: non-immutable short cache (`private, max-age=300`)
    const first = await app.request('/api/library/lib_vid_1/poster', { headers });
    expect(first.status).toBe(200);
    expect(first.headers.get('content-type')).toBe('image/jpeg');
    expect(first.headers.get('x-content-type-options')).toBe('nosniff');
    expect(first.headers.get('cache-control')).toBe('private, max-age=300');
    const etag = first.headers.get('etag');
    expect(etag).toMatch(/^"poster-[a-f0-9]{24}"$/);
    const body1 = Buffer.from(await first.arrayBuffer());
    expect(body1.equals(FAKE_JPEG_BYTES)).toBe(true);
    expect(ffmpegCalls).toHaveLength(1);
    const args0 = ffmpegCalls[0]!.args;
    const wlIdx = args0.indexOf('-protocol_whitelist');
    const fmtIdx = args0.indexOf('-f');
    const inIdx = args0.indexOf('-i');
    expect(wlIdx).toBeGreaterThanOrEqual(0);
    expect(fmtIdx).toBeGreaterThanOrEqual(0);
    expect(inIdx).toBeGreaterThan(wlIdx);
    expect(inIdx).toBeGreaterThan(fmtIdx);
    expect(args0[wlIdx + 1]).toBe('file');
    expect(args0[fmtIdx + 1]).toBe('mov');
    expect(args0).toContain('-frames:v');
    expect(ffmpegCalls[0]?.envKeys).not.toContain('AILORA_MASTER_KEY');

    // Mismatched ?v= stays non-immutable (`private, max-age=300`)
    const mismatched = await app.request('/api/library/lib_vid_1/poster?v=stale_hash_value', {
      headers,
    });
    expect(mismatched.status).toBe(200);
    expect(mismatched.headers.get('cache-control')).toBe('private, max-age=300');
    expect(ffmpegCalls).toHaveLength(1);

    // Matching ?v=<content_hash> serves from disk cache with `immutable` + ZERO extra ffmpeg calls
    const versioned = await app.request(
      `/api/library/lib_vid_1/poster?v=${encodeURIComponent(contentHash)}`,
      { headers },
    );
    expect(versioned.status).toBe(200);
    expect(versioned.headers.get('etag')).toBe(etag);
    expect(versioned.headers.get('cache-control')).toBe('private, max-age=86400, immutable');
    expect(ffmpegCalls).toHaveLength(1);

    // Matching If-None-Match returns 304 Not Modified honoring conditional immutable Cache-Control
    const notModifiedNoVersion = await app.request('/api/library/lib_vid_1/poster', {
      headers: { ...headers, 'if-none-match': etag! },
    });
    expect(notModifiedNoVersion.status).toBe(304);
    expect(notModifiedNoVersion.headers.get('etag')).toBe(etag);
    expect(notModifiedNoVersion.headers.get('cache-control')).toBe('private, max-age=300');

    const notModifiedVersioned = await app.request(
      `/api/library/lib_vid_1/poster?v=${encodeURIComponent(contentHash)}`,
      { headers: { ...headers, 'if-none-match': etag! } },
    );
    expect(notModifiedVersioned.status).toBe(304);
    expect(notModifiedVersioned.headers.get('etag')).toBe(etag);
    expect(notModifiedVersioned.headers.get('cache-control')).toBe(
      'private, max-age=86400, immutable',
    );
    expect(ffmpegCalls).toHaveLength(1);
  });

  it('retries at 00:00:00 for sub-1s videos and returns 204 gracefully when ffmpeg is missing', async () => {
    const { dir, db, app, headers } = createPosterTestServer();
    insertLibraryItem(db, dir, {
      id: 'lib_short_vid',
      title: 'short.mp4',
      mimeType: 'video/mp4',
      storagePath: 'library/lib_short_vid.mp4',
      bytes: makeMinimalMp4Bytes('short'),
    });
    insertLibraryItem(db, dir, {
      id: 'lib_missing_ffmpeg',
      title: 'clip.webm',
      mimeType: 'video/webm',
      storagePath: 'library/lib_missing_ffmpeg.webm',
      bytes: makeMinimalWebmBytes('missing-ffmpeg'),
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
      writeFileSync(join(dir, rel), makeMinimalMp4Bytes(`evict-${i}`));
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

  it('[BLOCK-1] locks ffmpeg args with -protocol_whitelist file AND -f <demuxer> before -i, blocks DASH/XML/HLS/ffconcat polyglots, allows real libx264/XMP MP4s, caps concurrency, and skips retry after timeout/kill', async () => {
    // 1. Direct buildFfmpegPosterArgs contract check: BOTH `-protocol_whitelist file` AND `-f <demuxer>` strictly before `-i`
    for (const demuxer of ['mov', 'matroska,webm', 'mpegts'] as const) {
      const builtArgs = buildFfmpegPosterArgs('/tmp/in.bin', '/tmp/out.jpg', '00:00:01', demuxer);
      const wlIdx = builtArgs.indexOf('-protocol_whitelist');
      const fmtIdx = builtArgs.indexOf('-f');
      const inputIdx = builtArgs.indexOf('-i');
      const outFmtIdx = builtArgs.lastIndexOf('-f');
      expect(wlIdx).toBeGreaterThanOrEqual(0);
      expect(fmtIdx).toBeGreaterThanOrEqual(0);
      expect(inputIdx).toBeGreaterThan(wlIdx);
      expect(inputIdx).toBeGreaterThan(fmtIdx);
      expect(builtArgs[wlIdx + 1]).toBe('file');
      expect(builtArgs[fmtIdx + 1]).toBe(demuxer);
      expect(outFmtIdx).toBeGreaterThan(inputIdx);
      expect(builtArgs[outFmtIdx + 1]).toBe('image2');
    }

    // 2. Container magic & demuxer detection accepts real binary containers (incl. libx264/XMP http(s):// metadata)
    expect(detectLocalVideoContainerDemuxer(makeMinimalMp4Bytes('ok'))).toBe('mov');
    expect(detectLocalVideoContainerDemuxer(makeMinimalWebmBytes('ok'))).toBe('matroska,webm');
    expect(detectLocalVideoContainerDemuxer(Buffer.from('RIFF\x24\x00\x00\x00AVI '))).toBe('avi');
    expect(detectLocalVideoContainerDemuxer(Buffer.from('OggS\x00\x02'))).toBe('ogg');
    expect(detectLocalVideoContainerDemuxer(Buffer.from('FLV\x01\x05\x00\x00\x00\x09'))).toBe(
      'flv',
    );
    expect(
      detectLocalVideoContainerDemuxer(Buffer.from([0x00, 0x00, 0x01, 0xba, 0x44, 0x00])),
    ).toBe('mpeg');

    // Valid MP4 with x264 SEI banner (`http://www.videolan.org/x264.html`) and XMP/faststart `https://` metadata
    const mp4WithHttpMetadata = Buffer.concat([
      makeMinimalMp4Bytes('x264-xmp'),
      Buffer.from(
        'x264 - core 164 - H.264/MPEG-4 AVC codec - http://www.videolan.org/x264.html ' +
          'comment=https://example.com/video xmlns:xmp="http://ns.adobe.com/xap/1.0/"',
        'utf8',
      ),
    ]);
    expect(detectLocalVideoContainerDemuxer(mp4WithHttpMetadata)).toBe('mov');
    expect(validateLocalVideoContainerHeader(mp4WithHttpMetadata)).toBe(true);

    // MPEG-TS requires >= 3 consecutive 0x47 sync strides (0, 188, 376) or BDAV (4, 196, 388);
    // 2-byte 'G' strides MUST be rejected.
    const twoStrideTs = Buffer.alloc(376, 0x00);
    twoStrideTs[0] = 0x47;
    twoStrideTs[188] = 0x47;
    expect(detectLocalVideoContainerDemuxer(twoStrideTs)).toBeNull();
    const twoStrideBdav = Buffer.alloc(388, 0x00);
    twoStrideBdav[4] = 0x47;
    twoStrideBdav[196] = 0x47;
    expect(detectLocalVideoContainerDemuxer(twoStrideBdav)).toBeNull();

    const mpegTs = Buffer.alloc(377, 0x00);
    mpegTs[0] = 0x47;
    mpegTs[188] = 0x47;
    mpegTs[376] = 0x47;
    expect(detectLocalVideoContainerDemuxer(mpegTs)).toBe('mpegts');
    const bdavTs = Buffer.alloc(389, 0x00);
    bdavTs[4] = 0x47;
    bdavTs[196] = 0x47;
    bdavTs[388] = 0x47;
    expect(detectLocalVideoContainerDemuxer(bdavTs)).toBe('mpegts');

    // Disguised SSRF / DASH polyglot / local file read payloads MUST fail pre-flight BEFORE ffmpeg runs
    const { dir, db, app, headers } = createPosterTestServer();
    const dashCommentPolyglot = `<!--G${'A'.repeat(191)}G--><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011"><BaseURL>secret.mp4</BaseURL></MPD>`;
    const dashFreeBoxPolyglot = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x08, 0x66, 0x72, 0x65, 0x65]), // 8-byte 'free' box
      Buffer.from(
        '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011"><BaseURL>secret.mp4</BaseURL></MPD>',
        'utf8',
      ),
    ]);
    const maliciousPayloads: ReadonlyArray<{ readonly id: string; readonly bytes: Buffer }> = [
      {
        id: 'lib_dash_comment_polyglot',
        bytes: Buffer.from(dashCommentPolyglot, 'utf8'),
      },
      {
        id: 'lib_dash_free_box_polyglot',
        bytes: dashFreeBoxPolyglot,
      },
      {
        id: 'lib_xml_mpd',
        bytes: Buffer.from('<?xml version="1.0"?><MPD><BaseURL>secret.mp4</BaseURL></MPD>', 'utf8'),
      },
      {
        id: 'lib_smil_payload',
        bytes: Buffer.from('<smil><body><video src="secret.mp4"/></body></smil>', 'utf8'),
      },
      {
        id: 'lib_pls_playlist',
        bytes: Buffer.from('[playlist]\nFile1=http://127.0.0.1/secret\n', 'utf8'),
      },
      {
        id: 'lib_hls_ssrf',
        bytes: Buffer.from(
          '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:10.0,\nhttp://169.254.169.254/latest/meta-data/\n#EXT-X-ENDLIST\n',
          'utf8',
        ),
      },
      {
        id: 'lib_ffconcat_lfi',
        bytes: Buffer.from("ffconcat version 1.0\nfile '/etc/passwd'\n", 'utf8'),
      },
      {
        id: 'lib_concat_proto',
        bytes: Buffer.from('concat:/etc/passwd|/etc/hosts\n', 'utf8'),
      },
      {
        id: 'lib_rtsp_url',
        bytes: Buffer.from('rtsp://127.0.0.1:8554/internal-cam\n', 'utf8'),
      },
      {
        id: 'lib_applehttp',
        bytes: Buffer.from('applehttp://127.0.0.1/secret.m3u8\n', 'utf8'),
      },
      {
        id: 'lib_plain_text',
        bytes: Buffer.from('just arbitrary plain text pretending to be an mp4 file', 'utf8'),
      },
    ];

    const neverCalledExec = vi.fn(async () => ({ ok: true }));
    setLibraryPosterExecOverrideForTests(neverCalledExec);

    for (const item of maliciousPayloads) {
      insertLibraryItem(db, dir, {
        id: item.id,
        title: `${item.id}.mp4`,
        mimeType: 'video/mp4',
        storagePath: `library/${item.id}.mp4`,
        bytes: item.bytes,
      });
      const direct = await extractOrLoadLibraryPoster({
        dataDir: dir,
        itemId: item.id,
        contentHash: 'malicious',
        storagePath: `library/${item.id}.mp4`,
        mimeType: 'video/mp4',
        execFn: neverCalledExec,
      });
      expect(direct, `direct rejection for ${item.id}`).toEqual({
        kind: 'unavailable',
        reason: 'invalid_container',
      });

      const httpRes = await app.request(`/api/library/${item.id}/poster`, { headers });
      expect(httpRes.status, `HTTP 204 for ${item.id}`).toBe(204);
    }
    expect(neverCalledExec).not.toHaveBeenCalled();

    // 2b. Real host ffmpeg integration check (when ffmpeg is installed):
    //     proves real libx264 + faststart https:// metadata MP4 extracts a real JPEG poster,
    //     AND even direct ffmpeg invocation with `-f mov` refuses the DASH polyglot.
    let hasHostFfmpeg = false;
    try {
      execFileSync('ffmpeg', ['-version'], { stdio: 'ignore', timeout: 5_000 });
      hasHostFfmpeg = true;
    } catch {
      hasHostFfmpeg = false;
    }
    if (hasHostFfmpeg) {
      setLibraryPosterExecOverrideForTests(null);
      const realMp4Rel = 'library/real_libx264_xmp.mp4';
      const realMp4Abs = join(dir, realMp4Rel);
      mkdirSync(dirname(realMp4Abs), { recursive: true });
      execFileSync(
        'ffmpeg',
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-f',
          'lavfi',
          '-i',
          'smptebars=size=320x180:duration=2:rate=10',
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          '-metadata',
          'comment=https://example.com/video',
          '-movflags',
          '+faststart',
          realMp4Abs,
        ],
        { stdio: 'ignore', timeout: 15_000 },
      );
      const realBytes = readFileSync(realMp4Abs);
      expect(realBytes.subarray(0, 4096).toString('latin1')).toMatch(/https?:\/\//);
      expect(detectLocalVideoContainerDemuxer(realBytes)).toBe('mov');

      const realPoster = await extractOrLoadLibraryPoster({
        dataDir: dir,
        itemId: 'lib_real_x264',
        contentHash: createHash('sha256').update(realBytes).digest('hex'),
        storagePath: realMp4Rel,
        mimeType: 'video/mp4',
      });
      expect(realPoster.kind).toBe('ok');
      if (realPoster.kind === 'ok') {
        expect(realPoster.bytes.byteLength).toBeGreaterThan(200);
        // Valid JPEG SOI marker (0xFF 0xD8)
        expect(realPoster.bytes[0]).toBe(0xff);
        expect(realPoster.bytes[1]).toBe(0xd8);
      }

      // Even if buildFfmpegPosterArgs were invoked directly on a DASH polyglot with `-f mov`,
      // FFmpeg MUST refuse to invoke the `dash` demuxer or read `real_libx264_xmp.mp4`.
      const polyglotAbs = join(dir, 'library', 'direct_dash_polyglot.mp4');
      const polyglotOut = join(dir, 'library', 'direct_dash_out.jpg');
      writeFileSync(
        polyglotAbs,
        `<!--G${'A'.repeat(191)}G--><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011" mediaPresentationDuration="PT2S"><Period><AdaptationSet mimeType="video/mp4"><Representation id="1" bandwidth="100000"><BaseURL>real_libx264_xmp.mp4</BaseURL></Representation></AdaptationSet></Period></MPD>`,
        'utf8',
      );
      expect(() =>
        execFileSync('ffmpeg', buildFfmpegPosterArgs(polyglotAbs, polyglotOut, '00:00:00', 'mov'), {
          stdio: 'ignore',
          timeout: 10_000,
        }),
      ).toThrow();
      expect(existsSync(polyglotOut)).toBe(false);
    }

    // 3. Fast fail on timeout / signal kill: zero wasted retry at 00:00:00
    insertLibraryItem(db, dir, {
      id: 'lib_timeout_vid',
      title: 'hang.mp4',
      mimeType: 'video/mp4',
      storagePath: 'library/lib_timeout_vid.mp4',
      bytes: makeMinimalMp4Bytes('timeout'),
    });
    const timeoutCalls: string[] = [];
    setLibraryPosterExecOverrideForTests(async (_bin, args) => {
      const ssIdx = args.indexOf('-ss');
      timeoutCalls.push(ssIdx >= 0 ? (args[ssIdx + 1] ?? '') : '');
      return { ok: false, killed: true, timedOut: true, signal: 'SIGTERM' };
    });
    const timeoutRes = await app.request('/api/library/lib_timeout_vid/poster', { headers });
    expect(timeoutRes.status).toBe(204);
    expect(timeoutCalls).toEqual(['00:00:01']);

    // 4. Concurrency cap: 5 distinct burst video extractions never exceed MAX_CONCURRENT_POSTER_EXTRACTIONS
    let activeNow = 0;
    let peakActive = 0;
    const resolvers: Array<() => void> = [];
    setLibraryPosterExecOverrideForTests(async (_bin, args) => {
      activeNow += 1;
      peakActive = Math.max(peakActive, activeNow);
      await new Promise<void>((resolveGate) => {
        resolvers.push(resolveGate);
        if (resolvers.length <= MAX_CONCURRENT_POSTER_EXTRACTIONS) {
          setTimeout(() => {
            const fn = resolvers.shift();
            fn?.();
          }, 15);
        }
      });
      const outPath = args[args.length - 1];
      if (outPath) writeFileSync(outPath, FAKE_JPEG_BYTES);
      activeNow -= 1;
      const next = resolvers.shift();
      if (next) setTimeout(next, 5);
      return { ok: true };
    });

    const burstIds = ['lib_burst_1', 'lib_burst_2', 'lib_burst_3', 'lib_burst_4', 'lib_burst_5'];
    for (const bid of burstIds) {
      insertLibraryItem(db, dir, {
        id: bid,
        title: `${bid}.mp4`,
        mimeType: 'video/mp4',
        storagePath: `library/${bid}.mp4`,
        bytes: makeMinimalMp4Bytes(bid),
      });
    }
    const burstResponses = await Promise.all(
      burstIds.map((bid) => app.request(`/api/library/${bid}/poster`, { headers })),
    );
    expect(burstResponses.every((r) => r.status === 200)).toBe(true);
    expect(peakActive).toBe(MAX_CONCURRENT_POSTER_EXTRACTIONS);
  });

  it('[Major-8] cleans up disk poster cache across single permanent delete, batch permanent delete, empty trash, and overwrite', async () => {
    const { dir, db, app, headers } = createPosterTestServer();
    setLibraryPosterExecOverrideForTests(async (_bin, args) => {
      const outPath = args[args.length - 1];
      if (outPath) writeFileSync(outPath, FAKE_JPEG_BYTES);
      return { ok: true };
    });

    const cacheDir = join(dir, POSTER_CACHE_SUBDIR);
    const listCachedJpgs = () =>
      existsSync(cacheDir) ? readdirSync(cacheDir).filter((f) => f.endsWith('.jpg')) : [];

    // Safe no-op on missing cache dir & path traversal ids
    expect(purgeLibraryPosterCache(dir, { itemIds: ['../escape', 'lib_nonexistent'] })).toBe(0);

    // Seed 5 videos and warm their poster disk cache
    const ids = ['lib_del_single', 'lib_del_bulk_1', 'lib_del_bulk_2', 'lib_del_trash', 'lib_keep'];
    for (const id of ids) {
      insertLibraryItem(db, dir, {
        id,
        title: `${id}.mp4`,
        mimeType: 'video/mp4',
        storagePath: `library/${id}.mp4`,
        bytes: makeMinimalMp4Bytes(id),
      });
      const res = await app.request(`/api/library/${id}/poster`, { headers });
      expect(res.status).toBe(200);
    }
    expect(listCachedJpgs()).toHaveLength(5);

    // 1) Soft delete (trash) does NOT prematurely remove cache until permanent delete / empty trash
    const softDel = await app.request('/api/library/lib_del_trash', {
      method: 'DELETE',
      headers,
    });
    expect(softDel.status).toBe(200);
    expect(listCachedJpgs()).toHaveLength(5);

    // 2) Single permanent delete removes that item's cached poster
    const permSingle = await app.request('/api/library/lib_del_single?permanent=true', {
      method: 'DELETE',
      headers,
    });
    expect(permSingle.status).toBe(200);
    expect(listCachedJpgs()).toHaveLength(4);

    // 3) Batch permanent delete removes cached posters for all deleted items
    const permBulk = await app.request('/api/library/bulk', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'permanent_delete',
        library_item_ids: ['lib_del_bulk_1', 'lib_del_bulk_2'],
      }),
    });
    expect(permBulk.status).toBe(200);
    expect(listCachedJpgs()).toHaveLength(2);

    // 4) Empty trash removes cached poster for trashed item, leaving only `lib_keep`
    const emptyTrash = await app.request('/api/library/trash/empty', {
      method: 'POST',
      headers,
    });
    expect(emptyTrash.status).toBe(200);
    expect(listCachedJpgs()).toHaveLength(1);

    // Surviving item `lib_keep` still has its cached poster intact on disk
    const keepHit = await app.request('/api/library/lib_keep/poster', { headers });
    expect(keepHit.status).toBe(200);

    // 5) Content overwrite via PUT /api/library/:id clears cached poster files for that item
    insertLibraryItem(db, dir, {
      id: 'lib_overwrite_item',
      title: 'notes.md',
      mimeType: 'text/markdown',
      storagePath: 'library/lib_overwrite_item.md',
      bytes: Buffer.from('# original', 'utf8'),
    });
    const overwriteItemTag = createHash('sha256')
      .update('lib_overwrite_item')
      .digest('hex')
      .slice(0, 16);
    const stalePosterPath = join(
      cacheDir,
      `p-${overwriteItemTag}-abcdef012345-0123456789abcdef.jpg`,
    );
    writeFileSync(stalePosterPath, FAKE_JPEG_BYTES);
    expect(existsSync(stalePosterPath)).toBe(true);
    const overwriteRes = await app.request('/api/library/lib_overwrite_item', {
      method: 'PUT',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ content_text: '# overwritten content' }),
    });
    expect(overwriteRes.status).toBe(200);
    expect(existsSync(stalePosterPath)).toBe(false);
    expect(listCachedJpgs()).toHaveLength(1); // `lib_keep` poster untouched!

    // 6) Direct contentHashes purge deletes matching poster cache files cleanly
    const directHash = insertLibraryItem(db, dir, {
      id: 'lib_hash_purge',
      title: 'hash_purge.mp4',
      mimeType: 'video/mp4',
      storagePath: 'library/lib_hash_purge.mp4',
      bytes: makeMinimalMp4Bytes('hash-purge'),
    });
    const warmHash = await app.request('/api/library/lib_hash_purge/poster', { headers });
    expect(warmHash.status).toBe(200);
    expect(listCachedJpgs()).toHaveLength(2);
    expect(purgeLibraryPosterCache(dir, { contentHashes: [directHash] })).toBe(1);
    expect(listCachedJpgs()).toHaveLength(1);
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
