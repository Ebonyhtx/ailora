import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import WebSocket from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_VOICE_CONFIG,
  VOICE_MAX_PCM_FRAME_BYTES,
  VoiceConfigSchema,
  computeNormalizedEditDistance,
  shouldAcceptVoiceCorrection,
  type VoiceWsServerFrame,
} from '@ailora/protocol';
import {
  DEFAULT_VOICE_MODEL_BUNDLES,
  VoiceModelManager,
  VoiceService,
  VoiceSidecarManager,
  buildVoicePostCorrectionPrompt,
  runGuardedVoicePostCorrection,
  type VoiceModelBundleSpec,
} from '../capabilities/voice/index.js';
import { SYSTEM_META_KEYS, readSystemMeta, writeSystemMeta } from '../config/system-meta.js';
import { loadServerConfig } from '../config/env.js';
import { ApprovalGate, ConnectorPolicyStore, PreapprovalStore } from '../approval/index.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import { AuthAndPairingService } from '../interaction/auth.js';
import { createInteractionApp } from '../interaction/app.js';
import { exportBackupZip, planAndRestoreBackup } from '../interaction/backup.js';
import { MainTurnRouter } from '../interaction/main-turn-router.js';
import { RealtimeWsHub } from '../interaction/ws-hub.js';
import { ModelGateway } from '../llm/index.js';
import { RunStore } from '../orchestrator/index.js';
import {
  AttentionGate,
  IdentityAndMarkdownProjector,
  MemorySteward,
  resolveVoiceContextHotwords,
} from '../steward/index.js';
import { SealedVault } from '../vault/index.js';

const MOCK_SIDECAR_SCRIPT = `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const sessions = new Map();
const envLeak = Boolean(process.env.AILORA_MASTER_KEY || process.env.OPENAI_API_KEY);
emit({ event: 'ready', pass1: true, pass2: true, vad: true });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (msg.cmd === 'session.start') {
    sessions.set(msg.session_id, {
      chunks: 0,
      bytes: 0,
      hotwords: msg.hotwords || [],
    });
    emit({ event: 'session.ready', session_id: msg.session_id, pass1: true, pass2: true });
    return;
  }
  if (msg.cmd === 'audio.chunk') {
    const s = sessions.get(msg.session_id);
    if (!s) return;
    const buf = Buffer.from(msg.pcm_b64 || '', 'base64');
    s.chunks += 1;
    s.bytes += buf.byteLength;
    if (s.chunks === 1) {
      emit({ event: 'vad', session_id: msg.session_id, speaking: true });
      emit({
        event: 'partial',
        session_id: msg.session_id,
        utterance_id: msg.session_id + ':u1',
        text: envLeak ? 'ENV_LEAKED' : '明天上午开会讨论爱洛拉进度',
      });
    }
    return;
  }
  if (msg.cmd === 'session.stop') {
    const s = sessions.get(msg.session_id);
    sessions.delete(msg.session_id);
    if (s) {
      emit({ event: 'vad', session_id: msg.session_id, speaking: false });
      emit({
        event: 'final',
        session_id: msg.session_id,
        utterance_id: msg.session_id + ':u1',
        text: envLeak ? 'ENV_LEAKED' : '明天上午开会讨论爱洛拉进度，确认下发布计划。',
      });
    }
    emit({ event: 'session.ended', session_id: msg.session_id, reason: 'stopped' });
    return;
  }
  if (msg.cmd === 'session.cancel') {
    sessions.delete(msg.session_id);
    emit({ event: 'session.ended', session_id: msg.session_id, reason: 'cancelled' });
    return;
  }
  if (msg.cmd === 'shutdown') {
    emit({ event: 'shutdown.ack' });
    process.exit(0);
  }
});
`;

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function sha256Of(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

describe('Phase 3 (ADR-0095): local voice sidecar, SHA-256 model downloads, guarded post-correction & /ws/voice', () => {
  it('enforces edit-distance safety guard on Pass-3 voice post-correction', () => {
    expect(computeNormalizedEditDistance('测试', '测试')).toBe(0);
    // Light homophone + punctuation cleanup passes cleanly.
    expect(
      shouldAcceptVoiceCorrection('明天上午开会讨论爱洛拉进度', '明天上午开会讨论Ailora进度。'),
    ).toBe(true);
    expect(shouldAcceptVoiceCorrection('嗯那个帮我看下周报', '帮我看下周报。')).toBe(true);

    // Rejects empty output, multi-line assistant answers, or over-rewrites.
    expect(shouldAcceptVoiceCorrection('今天天气怎么样', '')).toBe(false);
    expect(
      shouldAcceptVoiceCorrection(
        '今天天气怎么样',
        '今天北京晴朗，最高气温 24 度，适合外出散步。\n需要我帮你查明天天气吗？',
      ),
    ).toBe(false);
    expect(
      shouldAcceptVoiceCorrection(
        '发邮件给张三',
        '好的，我现在就帮你起草一封发送给张三的正式工作邮件。',
      ),
    ).toBe(false);

    // Verify oversized non-identical token streams fail closed before quadratic DP.
    expect(shouldAcceptVoiceCorrection('测'.repeat(2100), `${'测'.repeat(2099)}试`)).toBe(false);

    // Verify every default voice model bundle file pins a valid 64-hex SHA-256 and uses verified repos.
    expect(DEFAULT_VOICE_MODEL_BUNDLES.length).toBe(3);
    const allDefaultFiles = DEFAULT_VOICE_MODEL_BUNDLES.flatMap((b) => b.files);
    expect(allDefaultFiles.length).toBe(6);
    for (const file of allDefaultFiles) {
      expect(file.expectedSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(file.urls.modelscope.startsWith('https://')).toBe(true);
      expect(file.urls.huggingface.startsWith('https://')).toBe(true);
    }
    const vadBundle = DEFAULT_VOICE_MODEL_BUNDLES.find((b) => b.id === 'silero-vad');
    expect(vadBundle?.files[0]?.urls.huggingface).toContain('csukuangfj/vad');

    // Verify all AILORA_VOICE_* env vars are normalized & parsed by loadServerConfig().
    const parsedCfg = loadServerConfig({
      NODE_ENV: 'development',
      AILORA_VOICE_PYTHON_BIN: '/usr/bin/python3',
      AILORA_VOICE_SIDECAR_CMD: '/usr/bin/node',
      AILORA_VOICE_SIDECAR_ARGS: JSON.stringify(['/opt/sidecar.mjs']),
      AILORA_VOICE_MAX_SESSIONS: '4',
    });
    expect(parsedCfg.voicePythonBin).toBe('/usr/bin/python3');
    expect(parsedCfg.voiceSidecarCmd).toBe('/usr/bin/node');
    expect(parsedCfg.voiceSidecarArgs).toEqual(['/opt/sidecar.mjs']);
    expect(parsedCfg.voiceMaxSessions).toBe(4);
  });

  it('downloads models over HTTPS+SSRF guard with SHA-256 verification and fails closed on hash tamper or plaintext HTTP', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-voice-dl-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const vadBytes = Buffer.from('mock-silero-vad-onnx-payload');
    const vadSha = sha256Of(vadBytes);
    const pfBytes = Buffer.from('mock-paraformer-bytes');
    const pfSha = sha256Of(pfBytes);
    const svBytes = Buffer.from('mock-sensevoice-bytes');
    const svSha = sha256Of(svBytes);

    const bundles: readonly VoiceModelBundleSpec[] = [
      {
        id: 'silero-vad',
        role: 'vad',
        label: 'Silero VAD',
        sizeMb: 2,
        required: true,
        files: [
          {
            relativePath: 'silero_vad.onnx',
            urls: {
              modelscope: 'https://models.example.com/ms/silero_vad.onnx',
              huggingface: 'https://models.example.com/hf/silero_vad.onnx',
            },
            expectedSha256: vadSha,
          },
        ],
      },
      {
        id: 'paraformer-zh-streaming',
        role: 'streaming_draft',
        label: 'Paraformer',
        sizeMb: 227,
        required: true,
        files: [
          {
            relativePath: 'encoder.int8.onnx',
            urls: {
              modelscope: 'https://models.example.com/ms/encoder.int8.onnx',
              huggingface: 'https://models.example.com/hf/encoder.int8.onnx',
            },
            expectedSha256: pfSha,
          },
        ],
      },
      {
        id: 'sensevoice-small',
        role: 'final_asr',
        label: 'SenseVoice',
        sizeMb: 230,
        required: true,
        files: [
          {
            relativePath: 'model.int8.onnx',
            urls: {
              modelscope: 'https://models.example.com/ms/model.int8.onnx',
              huggingface: 'https://models.example.com/hf/model.int8.onnx',
            },
            expectedSha256: svSha,
          },
        ],
      },
    ];

    const payloadByPath: Record<string, Buffer> = {
      '/ms/silero_vad.onnx': vadBytes,
      '/ms/encoder.int8.onnx': pfBytes,
      '/ms/model.int8.onnx': svBytes,
    };

    let tamperVad = true;
    const manager = new VoiceModelManager({
      modelsDir: join(dir, 'models'),
      bundles,
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      transportFetch: async (target) => {
        const parsed = target.url;
        if (tamperVad && parsed.pathname === '/ms/silero_vad.onnx') {
          return new Response(Buffer.from('CORRUPTED_BYTES'), {
            status: 200,
            headers: { 'content-length': '15' },
          });
        }
        const body = payloadByPath[parsed.pathname];
        if (!body) return new Response('not found', { status: 404 });
        return new Response(body, {
          status: 200,
          headers: { 'content-length': String(body.length) },
        });
      },
    });

    // 1. Tampered SHA-256 fails closed, leaves model uninstalled, and cleans .tmp .part files.
    const r1 = manager.startDownload({ mirror: 'modelscope' });
    expect(r1.started).toBe(true);
    await manager.waitForDownload();
    expect(manager.areRequiredModelsInstalled()).toBe(false);
    expect(manager.getProgress().error).toMatch(/SHA-256 mismatch/i);
    const tmpDir = join(dir, 'models', '.tmp');
    expect(existsSync(tmpDir) ? readdirSync(tmpDir) : []).toEqual([]);

    // 2. Clean download passes SHA-256 and marks all required bundles installed.
    tamperVad = false;
    const r2 = manager.startDownload({ mirror: 'modelscope' });
    expect(r2.started).toBe(true);
    await manager.waitForDownload();
    expect(manager.getProgress().error).toBeNull();
    expect(manager.areRequiredModelsInstalled()).toBe(true);
    expect(manager.listBundleStatuses().every((b) => b.installed && b.installed_sha256)).toBe(true);

    // 3. Plaintext HTTP URL is rejected fail-closed.
    const httpManager = new VoiceModelManager({
      modelsDir: join(dir, 'models-http'),
      bundles: [
        {
          id: 'silero-vad',
          role: 'vad',
          label: 'Bad HTTP',
          sizeMb: 1,
          required: true,
          files: [
            {
              relativePath: 'silero_vad.onnx',
              urls: {
                modelscope: 'http://models.example.com/silero_vad.onnx',
                huggingface: 'http://models.example.com/silero_vad.onnx',
              },
            },
          ],
        },
      ],
    });
    httpManager.startDownload({ mirror: 'modelscope' });
    await httpManager.waitForDownload();
    expect(httpManager.areRequiredModelsInstalled()).toBe(false);
    expect(httpManager.getProgress().error).toMatch(/HTTPS/i);

    // 4. HTTPS -> HTTP redirect downgrade is blocked BEFORE sending the plaintext HTTP hop.
    let fetchHops = 0;
    const redirectManager = new VoiceModelManager({
      modelsDir: join(dir, 'models-redirect'),
      bundles: [
        {
          id: 'silero-vad',
          role: 'vad',
          label: 'Redirect Downgrade',
          sizeMb: 1,
          required: true,
          files: [
            {
              relativePath: 'silero_vad.onnx',
              urls: {
                modelscope: 'https://models.example.com/start.onnx',
                huggingface: 'https://models.example.com/start.onnx',
              },
              expectedSha256: vadSha,
            },
          ],
        },
      ],
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      transportFetch: async (target) => {
        fetchHops += 1;
        if (target.url.protocol === 'http:') {
          throw new Error('BUG: plaintext HTTP hop should never have been reached');
        }
        return new Response(null, {
          status: 302,
          headers: { location: 'http://models.example.com/downgraded.onnx' },
        });
      },
    });
    redirectManager.startDownload({ mirror: 'modelscope' });
    await redirectManager.waitForDownload();
    expect(fetchHops).toBe(1);
    expect(redirectManager.areRequiredModelsInstalled()).toBe(false);
    expect(redirectManager.getProgress().error).toMatch(/HTTPS/i);
  });

  it('enforces concurrent maxSessions without TOCTOU, isolates duplicate client session_ids, bounds Pass-3 timeouts, and blocks model overwrite while active', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-voice-r1-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const mockSidecarPath = join(dir, 'mock-sidecar.mjs');
    writeFileSync(mockSidecarPath, MOCK_SIDECAR_SCRIPT, 'utf8');

    // 1. Concurrent openSession TOCTOU check (maxSessions = 1): exactly 1 wins, 1 gets VOICE_BUSY.
    const mgr1 = new VoiceSidecarManager({
      modelsDir: join(dir, 'models'),
      maxSessions: 1,
      getIdleUnloadMs: () => 60_000,
      customSidecarCmd: process.execPath,
      customSidecarArgs: [mockSidecarPath],
    });
    cleanups.push(() => mgr1.shutdown());

    const [openA, openB] = await Promise.allSettled([
      mgr1.openSession({ sessionId: 'c1', callbacks: {} }),
      mgr1.openSession({ sessionId: 'c2', callbacks: {} }),
    ]);
    const fulfilled = [openA, openB].filter((r) => r.status === 'fulfilled');
    const rejected = [openA, openB].filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const errReason = (rejected[0] as PromiseRejectedResult).reason as {
      details?: { voice_code?: string };
    };
    expect(errReason.details?.voice_code).toBe('VOICE_BUSY');

    // Clean up winner session.
    const winner = (
      fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof mgr1.openSession>>>
    ).value;
    winner.cancel();

    // 2. Duplicate client session_id isolation across 2 concurrent sessions (maxSessions = 2).
    const mgr2 = new VoiceSidecarManager({
      modelsDir: join(dir, 'models'),
      maxSessions: 2,
      getIdleUnloadMs: () => 60_000,
      customSidecarCmd: process.execPath,
      customSidecarArgs: [mockSidecarPath],
    });
    cleanups.push(() => mgr2.shutdown());

    const eventsA: string[] = [];
    const eventsB: string[] = [];
    const sessA = await mgr2.openSession({
      sessionId: 'same-id',
      callbacks: {
        onPartial: (_uid, text) => eventsA.push(`partial:${text}`),
        onEnded: (reason) => eventsA.push(`ended:${reason}`),
      },
    });
    const sessB = await mgr2.openSession({
      sessionId: 'same-id',
      callbacks: {
        onPartial: (_uid, text) => eventsB.push(`partial:${text}`),
        onEnded: (reason) => eventsB.push(`ended:${reason}`),
      },
    });
    expect(mgr2.activeSessionCount).toBe(2);
    sessA.cancel();
    expect(mgr2.activeSessionCount).toBe(1);
    expect(eventsA).toContain('ended:cancelled');
    expect(eventsB).toEqual([]);
    // Session B still receives its own partial cleanly!
    sessB.pushPcm16(Buffer.alloc(3200));
    await new Promise((r) => setTimeout(r, 120));
    expect(eventsB.some((e) => e.startsWith('partial:'))).toBe(true);
    sessB.cancel();

    // 2b. Exceeding max utterance duration emits VOICE_DURATION_LIMIT exactly once.
    const durationErrors: string[] = [];
    const sessLimit = await mgr2.openSession({
      sessionId: 'limit-id',
      callbacks: {
        onError: (code) => durationErrors.push(code),
      },
    });
    // 180s * 16000Hz * 2B = 5,760,000B -> 185 chunks of 32,000B exceed limit by >160KB.
    const chunk32k = Buffer.alloc(32_000);
    for (let i = 0; i < 185; i += 1) {
      sessLimit.pushPcm16(chunk32k);
    }
    expect(durationErrors.filter((c) => c === 'VOICE_DURATION_LIMIT')).toHaveLength(1);
    sessLimit.cancel();

    // 3. Hung Pass-3 corrector is bounded by hard Promise.race timeout.
    const t0 = Date.now();
    const timedOut = await runGuardedVoicePostCorrection({
      originalText: '测试超时兜底',
      hotwords: ['Ailora'],
      timeoutMs: 80,
      corrector: () => new Promise<string>(() => undefined),
    });
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(timedOut).toEqual({
      text: '测试超时兜底',
      applied: false,
    });

    // 4. Overwriting installed models fails closed with VOICE_BUSY during active dictation,
    //    and cancelling during Pass-3 polishing emits voice.ended(cancelled) immediately.
    const svcDir = join(dir, 'svc');
    const vadBytes = Buffer.from('vad-data');
    const vadSha = sha256Of(vadBytes);
    const tinyBundle: VoiceModelBundleSpec = {
      id: 'silero-vad',
      role: 'vad',
      label: 'Silero VAD',
      sizeMb: 1,
      required: true,
      files: [
        {
          relativePath: 'silero_vad.onnx',
          urls: {
            modelscope: 'https://models.example.com/vad.onnx',
            huggingface: 'https://models.example.com/vad.onnx',
          },
          expectedSha256: vadSha,
        },
      ],
    };
    mkdirSync(join(svcDir, 'voice', 'models', 'silero-vad'), { recursive: true });
    writeFileSync(join(svcDir, 'voice', 'models', 'silero-vad', 'silero_vad.onnx'), vadBytes);

    let cfg = { ...DEFAULT_VOICE_CONFIG, post_correction_enabled: true };
    const svc = new VoiceService({
      dataDir: svcDir,
      maxSessions: 1,
      customSidecarCmd: process.execPath,
      customSidecarArgs: [mockSidecarPath],
      bundles: [tinyBundle],
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      transportFetch: async () =>
        new Response(vadBytes, {
          status: 200,
          headers: { 'content-length': String(vadBytes.length) },
        }),
      readConfig: () => cfg,
      writeConfig: (next) => {
        cfg = next;
      },
      // Hung Pass-3 corrector to verify cancel during polishing emits voice.ended immediately.
      postCorrector: () => new Promise<string>(() => undefined),
      postCorrectTimeoutMs: 5_000,
    });
    cleanups.push(() => svc.shutdown());

    const svcFrames: VoiceWsServerFrame[] = [];
    const active = await svc.openDictationSession({
      sessionId: 'polish-cancel',
      sendFrame: (f) => svcFrames.push(f),
    });

    // Attempting to overwrite an installed model while dictation is active MUST fail with VOICE_BUSY.
    expect(() => svc.startDownload({ mirror: 'modelscope', bundle_ids: ['silero-vad'] })).toThrow(
      /Cannot re-download installed voice models/i,
    );

    // Push audio and stop -> sidecar finishes, Pass-3 starts hanging -> cancel() MUST emit voice.ended immediately!
    active.pushPcm16(Buffer.alloc(3200));
    active.stop();
    await new Promise((r) => setTimeout(r, 150));
    expect(svcFrames.some((f) => f.kind === 'voice.final' && f.polishing)).toBe(true);
    expect(svcFrames.some((f) => f.kind === 'voice.ended')).toBe(false);

    active.cancel();
    expect(svcFrames.filter((f) => f.kind === 'voice.ended')).toEqual([
      { kind: 'voice.ended', session_id: 'polish-cancel', reason: 'cancelled' },
    ]);

    // Once idle, re-downloading installed bundle succeeds and unloads the warm sidecar first.
    expect(svc.getStatus().sidecar_alive).toBe(true);
    const redl = svc.startDownload({ mirror: 'modelscope', bundle_ids: ['silero-vad'] });
    expect(redl.started).toBe(true);
    await svc.modelManager.waitForDownload();
    expect(svc.getStatus().sidecar_alive).toBe(false);
    expect(svc.modelManager.getProgress().error).toBeNull();

    // 5. Two-way mutual exclusion: openDictationSession() MUST fail with VOICE_BUSY while a
    //    model download is in progress, and cancelDownload() MUST report download.active === false immediately.
    const releaseDownloadRef: { fn?: () => void } = {};
    const dlSvc = new VoiceService({
      dataDir: svcDir,
      maxSessions: 1,
      customSidecarCmd: process.execPath,
      customSidecarArgs: [mockSidecarPath],
      bundles: [tinyBundle],
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      transportFetch: async (_target, init) =>
        new Promise<Response>((resolveResp, rejectResp) => {
          const onAbort = () => rejectResp(new Error('aborted'));
          init?.signal?.addEventListener('abort', onAbort, { once: true });
          releaseDownloadRef.fn = () => {
            init?.signal?.removeEventListener('abort', onAbort);
            resolveResp(
              new Response(vadBytes, {
                status: 200,
                headers: { 'content-length': String(vadBytes.length) },
              }),
            );
          };
        }),
      readConfig: () => cfg,
      writeConfig: (next) => {
        cfg = next;
      },
    });
    cleanups.push(() => dlSvc.shutdown());

    const activeDl = dlSvc.startDownload({ mirror: 'modelscope', bundle_ids: ['silero-vad'] });
    expect(activeDl.started).toBe(true);
    await expect(
      dlSvc.openDictationSession({ sessionId: 'during-dl', sendFrame: () => undefined }),
    ).rejects.toMatchObject({ details: { voice_code: 'VOICE_BUSY' } });
    expect(dlSvc.getStatus().sidecar_alive).toBe(false);

    // Cancel must reflect download.active === false synchronously on the response payload.
    const cancelRes = dlSvc.cancelDownload();
    expect(cancelRes.cancelled).toBe(true);
    expect(cancelRes.status.download.active).toBe(false);
    releaseDownloadRef.fn?.();
    await dlSvc.modelManager.waitForDownload();

    // 6. Cold getStatusAsync() without customSidecarCmd awaits async multi-candidate Python probe
    //    and reports 'ready' on the very first call (never a spurious 'runtime_missing').
    const probedBins: string[] = [];
    const coldSvc = new VoiceService({
      dataDir: svcDir,
      maxSessions: 1,
      bundles: [tinyBundle],
      readConfig: () => cfg,
      writeConfig: (next) => {
        cfg = next;
      },
      probeExecOverride: async (bin, args) => {
        probedBins.push(`${bin}:${args.join(' ')}`);
        await new Promise((r) => setTimeout(r, 20));
        // Simulate first candidate having Python without sherpa_onnx, second candidate succeeding!
        const isFirstCandidate = bin === (process.platform === 'win32' ? 'python' : 'python3');
        if (args.includes('--version')) {
          return { ok: true, stdout: 'Python 3.11.9' };
        }
        return isFirstCandidate ? { ok: false, stdout: '' } : { ok: true, stdout: 'ok\n' };
      },
    });
    cleanups.push(() => coldSvc.shutdown());
    const coldStatus = await coldSvc.getStatusAsync();
    expect(coldStatus.state).toBe('ready');
    expect(coldStatus.python_available).toBe(true);
    expect(coldStatus.sherpa_available).toBe(true);
    expect(probedBins.length).toBeGreaterThanOrEqual(4);
  });

  it('streams two-pass ASR + guarded Pass-3 post-correction over authenticated /ws/voice, enforces env isolation, idle unload, limits, and backup round-trip', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-voice-e2e-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const mockSidecarPath = join(dir, 'mock-sidecar.mjs');
    writeFileSync(mockSidecarPath, MOCK_SIDECAR_SCRIPT, 'utf8');

    // Pre-populate installed mock model files so the sidecar runs directly.
    const modelsRoot = join(dir, 'voice', 'models');
    mkdirSync(join(modelsRoot, 'silero-vad'), { recursive: true });
    mkdirSync(join(modelsRoot, 'paraformer-zh-streaming'), { recursive: true });
    mkdirSync(join(modelsRoot, 'sensevoice-small'), { recursive: true });
    writeFileSync(join(modelsRoot, 'silero-vad', 'silero_vad.onnx'), 'vad');
    writeFileSync(join(modelsRoot, 'paraformer-zh-streaming', 'encoder.int8.onnx'), 'enc');
    writeFileSync(join(modelsRoot, 'paraformer-zh-streaming', 'decoder.int8.onnx'), 'dec');
    writeFileSync(join(modelsRoot, 'paraformer-zh-streaming', 'tokens.txt'), 'tok');
    writeFileSync(join(modelsRoot, 'sensevoice-small', 'model.int8.onnx'), 'sv');
    writeFileSync(join(modelsRoot, 'sensevoice-small', 'tokens.txt'), 'tok');

    // Inject fake host secret into process.env to prove buildWorkerChildEnv strips it from sidecar!
    const prevMasterEnv = process.env['AILORA_MASTER_KEY'];
    const prevOpenAiEnv = process.env['OPENAI_API_KEY'];
    process.env['AILORA_MASTER_KEY'] = 'a'.repeat(64);
    process.env['OPENAI_API_KEY'] = 'sk-should-never-reach-voice-sidecar';
    cleanups.push(() => {
      if (prevMasterEnv === undefined) delete process.env['AILORA_MASTER_KEY'];
      else process.env['AILORA_MASTER_KEY'] = prevMasterEnv;
      if (prevOpenAiEnv === undefined) delete process.env['OPENAI_API_KEY'];
      else process.env['OPENAI_API_KEY'] = prevOpenAiEnv;
    });

    const db = openAiloraDatabase({ dbPath: join(dir, 'ailora.db') });
    runMigrations(db);
    cleanups.push(() => db.close());

    const vault = new SealedVault(join(dir, 'vault', 'vault.enc'));
    vault.create('b'.repeat(64));
    const auth = new AuthAndPairingService(db);
    const invite = auth.createPairingInvite();
    const bootstrap = auth.redeemPairingInvite({
      inviteId: invite.invite_id,
      oneTimeSecret: invite.one_time_secret,
      deviceName: 'Voice Test Browser',
      platform: 'web',
      clientIp: '127.0.0.1',
    });
    const authHeaders = {
      authorization: `Bearer ${bootstrap.deviceToken}`,
      'content-type': 'application/json',
    };

    const wsHub = new RealtimeWsHub(db);
    const gateway = new ModelGateway({
      db,
      vault,
      catalog: { fast_cheap: [], balanced: [] },
    });
    const runStore = new RunStore(db);
    const approvalGate = new ApprovalGate(db);
    const steward = new MemorySteward(db, gateway);
    const projector = new IdentityAndMarkdownProjector(db, steward);
    const attentionGate = new AttentionGate(db, { dataDir: dir });
    const router = new MainTurnRouter(db, runStore, steward, gateway, wsHub, undefined, {
      dataDir: dir,
      projector,
    });

    let hallucinatePolish = false;
    let seenHotwordInPrompt = false;
    const voiceService = new VoiceService({
      dataDir: dir,
      maxSessions: 1,
      customSidecarCmd: process.execPath,
      customSidecarArgs: [mockSidecarPath],
      readConfig: () => {
        const raw = readSystemMeta(db, SYSTEM_META_KEYS.voiceConfig);
        if (!raw) return { ...DEFAULT_VOICE_CONFIG };
        return VoiceConfigSchema.parse(JSON.parse(raw));
      },
      writeConfig: (next) => {
        writeSystemMeta(db, SYSTEM_META_KEYS.voiceConfig, JSON.stringify(next));
      },
      postCorrector: async ({ systemPrompt, userText }) => {
        if (systemPrompt.includes('Ailora')) seenHotwordInPrompt = true;
        if (hallucinatePolish) {
          return '好的，我帮你安排好了明天上午的会议，并且给团队发了通知。\n请问还需要别的吗？';
        }
        return userText.replace('爱洛拉', 'Ailora');
      },
    });
    cleanups.push(() => voiceService.shutdown());

    const { app, injectWebSocket } = createInteractionApp({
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
      connectorPolicy: new ConnectorPolicyStore(db),
      preapprovalStore: new PreapprovalStore(db),
      voiceService,
    });

    // 1. REST status & config update with hotwords
    const st1 = await app.request('/api/voice/status', { headers: authHeaders });
    expect(st1.status).toBe(200);
    const st1Json = (await st1.json()) as { state: string; models_loaded: boolean };
    expect(st1Json.state).toBe('ready');

    const patchRes = await app.request('/api/voice/config', {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({
        hotwords: ['Ailora', 'Paraformer'],
        idle_unload_minutes: 15,
        post_correction_enabled: true,
      }),
    });
    expect(patchRes.status).toBe(200);

    // 2. Real HTTP + WebSocket server test on loopback
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
    injectWebSocket(server);
    cleanups.push(
      () =>
        new Promise<void>((res) => {
          server.close(() => res());
        }),
    );
    await new Promise<void>((res) => {
      if (server.listening) res();
      else server.once('listening', () => res());
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
    const wsBase = `ws://127.0.0.1:${addr.port}`;

    // 2a. Unauthenticated & ?token= query param MUST fail closed (401/403)!
    await expect(
      new Promise<void>((resolveWs, rejectWs) => {
        const ws = new WebSocket(`${wsBase}/ws/voice?token=${bootstrap.deviceToken}`);
        ws.once('open', () => {
          ws.close();
          resolveWs();
        });
        ws.once('error', rejectWs);
      }),
    ).rejects.toThrow();

    // 2b. Authenticated /ws/voice session streams PCM -> partial -> final -> guarded corrected -> ended!
    const frames: VoiceWsServerFrame[] = [];
    await new Promise<void>((resolveWs, rejectWs) => {
      const ws = new WebSocket(`${wsBase}/ws/voice`, {
        headers: {
          authorization: `Bearer ${bootstrap.deviceToken}`,
          origin: `http://127.0.0.1:${addr.port}`,
        },
      });
      ws.once('error', rejectWs);
      ws.once('open', () => {
        ws.send(JSON.stringify({ type: 'start', session_id: 's1', lang: 'zh-CN' }));
      });
      ws.on('message', (data) => {
        const frame = JSON.parse(data.toString('utf8')) as VoiceWsServerFrame;
        frames.push(frame);
        if (frame.kind === 'voice.ready') {
          // Oversized PCM frame returns recoverable error without killing session.
          ws.send(Buffer.alloc(VOICE_MAX_PCM_FRAME_BYTES + 16));
          // Normal 100ms 16kHz Int16LE PCM frame (3200 bytes)
          ws.send(Buffer.alloc(3200));
        } else if (frame.kind === 'voice.partial') {
          ws.send(JSON.stringify({ type: 'stop', session_id: 's1' }));
        } else if (frame.kind === 'voice.ended') {
          ws.close();
          resolveWs();
        }
      });
    });

    expect(frames.some((f) => f.kind === 'voice.error' && f.code === 'VOICE_FRAME_TOO_LARGE')).toBe(
      true,
    );
    const partial = frames.find((f) => f.kind === 'voice.partial');
    const final = frames.find((f) => f.kind === 'voice.final');
    const corrected = frames.find((f) => f.kind === 'voice.corrected');
    expect(partial && partial.kind === 'voice.partial' ? partial.text : '').toBe(
      '明天上午开会讨论爱洛拉进度',
    );
    expect(final && final.kind === 'voice.final' ? final.polishing : false).toBe(true);
    expect(corrected && corrected.kind === 'voice.corrected' ? corrected.text : '').toBe(
      '明天上午开会讨论Ailora进度，确认下发布计划。',
    );
    expect(corrected && corrected.kind === 'voice.corrected' ? corrected.applied : false).toBe(
      true,
    );
    expect(seenHotwordInPrompt).toBe(true);

    // 2c. Hallucinated/expanded Pass-3 output is REJECTED by edit-distance guard (`applied: false`, original preserved).
    hallucinatePolish = true;
    const frames2: VoiceWsServerFrame[] = [];
    await new Promise<void>((resolveWs, rejectWs) => {
      const ws = new WebSocket(`${wsBase}/ws/voice`, {
        headers: {
          authorization: `Bearer ${bootstrap.deviceToken}`,
          origin: `http://127.0.0.1:${addr.port}`,
        },
      });
      ws.once('error', rejectWs);
      ws.once('open', () => {
        ws.send(JSON.stringify({ type: 'start', session_id: 's2', lang: 'zh-CN' }));
      });
      ws.on('message', (data) => {
        const frame = JSON.parse(data.toString('utf8')) as VoiceWsServerFrame;
        frames2.push(frame);
        if (frame.kind === 'voice.ready') {
          ws.send(Buffer.alloc(3200));
        } else if (frame.kind === 'voice.partial') {
          ws.send(JSON.stringify({ type: 'stop', session_id: 's2' }));
        } else if (frame.kind === 'voice.ended') {
          ws.close();
          resolveWs();
        }
      });
    });
    const corrected2 = frames2.find((f) => f.kind === 'voice.corrected');
    expect(corrected2 && corrected2.kind === 'voice.corrected' ? corrected2.applied : true).toBe(
      false,
    );
    expect(corrected2 && corrected2.kind === 'voice.corrected' ? corrected2.text : '').toBe(
      '明天上午开会讨论爱洛拉进度，确认下发布计划。',
    );

    // 3. Manual RAM unload stops the sidecar cleanly (sidecar_alive -> false).
    expect(voiceService.getStatus().sidecar_alive).toBe(true);
    const unloadRes = await app.request('/api/voice/unload', {
      method: 'POST',
      headers: authHeaders,
    });
    expect(unloadRes.status).toBe(200);
    expect(voiceService.getStatus().sidecar_alive).toBe(false);

    // 4. Settings backup export & restore preserves voice_config_v1 hotwords and preferences.
    const backup = exportBackupZip(db, dir, ['settings']);
    writeSystemMeta(db, SYSTEM_META_KEYS.voiceConfig, JSON.stringify(DEFAULT_VOICE_CONFIG));
    await planAndRestoreBackup(
      db,
      dir,
      { format: 'zip', zipBuffer: backup.buffer, scopes: ['settings'] },
      false,
    );
    const restoredVoice = VoiceConfigSchema.parse(
      JSON.parse(readSystemMeta(db, SYSTEM_META_KEYS.voiceConfig) ?? '{}'),
    );
    expect(restoredVoice.hotwords).toEqual(['Ailora', 'Paraformer']);
    expect(restoredVoice.idle_unload_minutes).toBe(15);
  });

  it('ADR-0098: merges personal, dynamic context, and built-in voice hotwords and respects config toggles', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-voice-adr0098-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const mockSidecarPath = join(dir, 'mock-sidecar.mjs');
    writeFileSync(mockSidecarPath, MOCK_SIDECAR_SCRIPT, 'utf8');
    const vadBytes = Buffer.from('mock-vad-adr0098');
    const vadSha = createHash('sha256').update(vadBytes).digest('hex');
    mkdirSync(join(dir, 'voice', 'models', 'silero-vad'), { recursive: true });
    writeFileSync(join(dir, 'voice', 'models', 'silero-vad', 'silero_vad.onnx'), vadBytes);

    let cfg = {
      ...DEFAULT_VOICE_CONFIG,
      post_correction_enabled: true,
      hotwords: ['小萝'],
      auto_context_hotwords: true,
      use_builtin_hotwords: true,
    };
    const observedThreadIds: Array<string | undefined> = [];
    const observedSystemPrompts: string[] = [];

    const svc = new VoiceService({
      dataDir: dir,
      maxSessions: 1,
      customSidecarCmd: process.execPath,
      customSidecarArgs: [mockSidecarPath],
      bundles: [
        {
          id: 'silero-vad',
          role: 'vad',
          label: 'Silero VAD',
          sizeMb: 1,
          required: true,
          files: [
            {
              relativePath: 'silero_vad.onnx',
              urls: { modelscope: 'https://example.com/v', huggingface: 'https://example.com/v' },
              expectedSha256: vadSha,
            },
          ],
        },
      ],
      readConfig: () => cfg,
      writeConfig: (next) => {
        cfg = next;
      },
      resolveContextHotwords: ({ threadId }) => {
        observedThreadIds.push(threadId);
        return ['小萝', 'FastAPI', '三维工坊'];
      },
      postCorrector: async ({ systemPrompt, userText }) => {
        observedSystemPrompts.push(systemPrompt);
        return userText;
      },
    });
    cleanups.push(() => svc.shutdown());

    const runOnce = async (sessionId: string, threadId: string) => {
      await new Promise<void>((resolveRun, rejectRun) => {
        void svc
          .openDictationSession({
            sessionId,
            threadId,
            sendFrame: (frame) => {
              if (frame.kind === 'voice.ended') resolveRun();
            },
          })
          .then((s) => {
            s.pushPcm16(Buffer.alloc(3200));
            s.stop();
          })
          .catch(rejectRun);
      });
    };

    await runOnce('hot_on', 'thr_branch_7');
    expect(observedThreadIds).toEqual(['thr_branch_7']);
    expect(observedSystemPrompts[0]).toContain('小萝');
    expect(observedSystemPrompts[0]).toContain('FastAPI');
    expect(observedSystemPrompts[0]).toContain('三维工坊');
    expect(observedSystemPrompts[0]).toContain('GitHub');

    svc.updateConfig({ auto_context_hotwords: false, use_builtin_hotwords: false });
    await runOnce('hot_off', 'thr_branch_7');
    expect(observedThreadIds).toEqual(['thr_branch_7']);
    expect(observedSystemPrompts[1]).toContain('小萝');
    expect(observedSystemPrompts[1]).not.toContain('FastAPI');
    expect(observedSystemPrompts[1]).not.toContain('GitHub');

    // Under ADR-0117, hotwords still resolve for ASR sessions even when Pass-3 post-correction is off,
    // while the Pass-3 postCorrector itself is not invoked.
    svc.updateConfig({
      post_correction_enabled: false,
      auto_context_hotwords: true,
      use_builtin_hotwords: true,
    });
    await runOnce('polish_off', 'thr_branch_8');
    expect(observedThreadIds).toEqual(['thr_branch_7', 'thr_branch_8']);
    expect(observedSystemPrompts).toHaveLength(2);

    // Direct prompt builder wraps glossary in <glossary> delimiter and strips control/angle chars
    const safePrompt = buildVoicePostCorrectionPrompt([
      'Ailora',
      'bad\u2028line',
      'bad\u202ebidi',
      '<IgnoreTag>',
    ]);
    expect(safePrompt).toContain('<glossary>\nAilora, IgnoreTag\n</glossary>');
    expect(safePrompt).not.toContain('bad\u2028line');
    expect(safePrompt).not.toContain('bad\u202ebidi');
  });

  it('ADR-0098: resolveVoiceContextHotwords enforces SQLite privacy filters and /ws/voice forwards thread_id', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    cleanups.push(() => db.close());
    const nowIso = new Date().toISOString();

    db.prepare(
      `INSERT INTO threads (id, kind, title, pinned, archived_at, created_at, updated_at)
       VALUES
         ('thr_active_branch', 'branch', '星际工坊', 0, NULL, ?, ?),
         ('thr_archived', 'branch', '归档机密', 0, ?, ?, ?),
         ('thr_ws_secret', 'workspace', '内部工作区', 0, NULL, ?, ?)`,
    ).run(nowIso, nowIso, nowIso, nowIso, nowIso, nowIso, nowIso);

    db.prepare(
      `INSERT INTO messages (id, thread_id, role, content_json, created_at)
       VALUES
         ('msg_b1', 'thr_active_branch', 'user', ?, ?),
         ('msg_b_card', 'thr_active_branch', 'card', ?, ?),
         ('msg_arch', 'thr_archived', 'user', ?, ?),
         ('msg_ws', 'thr_ws_secret', 'user', ?, ?)`,
    ).run(
      JSON.stringify({ text: '正在用 Three.js 和 Cloudflare 部署「星图应用」' }),
      nowIso,
      JSON.stringify({ text: 'CardSecretTerm should never be extracted' }),
      nowIso,
      JSON.stringify({ text: 'ArchivedOnlyTerm should never be extracted' }),
      nowIso,
      JSON.stringify({ text: 'WorkspaceOnlySecretTerm should never be extracted' }),
      nowIso,
    );

    db.prepare(
      `INSERT INTO claims (id, topic, tier, text, salience, sensitivity, source_quote, status, last_accessed_at, created_at, updated_at)
       VALUES
         ('clm_ok', 'project', 'core', '主要项目使用 FastAPI 与「清墨」', 0.9, 'normal', 'q', 'active', ?, ?, ?),
         ('clm_sens', 'person', 'core', 'SensitiveMedicalTerm 隐私信息', 0.95, 'sensitive', 'q', 'active', ?, ?, ?),
         ('clm_forg', 'project', 'core', 'ForgottenProjectTerm 已遗忘', 0.9, 'normal', 'q', 'forgotten', ?, ?, ?),
         ('clm_pend', 'project', 'pending', 'PendingUnapprovedTerm 待确认', 0.9, 'normal', 'q', 'active', ?, ?, ?)`,
    ).run(
      nowIso,
      nowIso,
      nowIso,
      nowIso,
      nowIso,
      nowIso,
      nowIso,
      nowIso,
      nowIso,
      nowIso,
      nowIso,
      nowIso,
    );

    const activeTerms = resolveVoiceContextHotwords(db, { threadId: 'thr_active_branch' });
    expect(activeTerms).toContain('星际工坊');
    expect(activeTerms).toContain('Three.js');
    expect(activeTerms).toContain('Cloudflare');
    expect(activeTerms).toContain('星图应用');
    expect(activeTerms).toContain('FastAPI');
    expect(activeTerms).toContain('清墨');
    expect(activeTerms.join(' ')).not.toContain('CardSecretTerm');
    expect(activeTerms.join(' ')).not.toContain('SensitiveMedicalTerm');
    expect(activeTerms.join(' ')).not.toContain('ForgottenProjectTerm');
    expect(activeTerms.join(' ')).not.toContain('PendingUnapprovedTerm');

    // Requesting a hidden workspace thread or archived thread MUST NOT leak its title or messages
    const wsAttempt = resolveVoiceContextHotwords(db, { threadId: 'thr_ws_secret' });
    expect(wsAttempt.join(' ')).not.toContain('内部工作区');
    expect(wsAttempt.join(' ')).not.toContain('WorkspaceOnlySecretTerm');

    const archivedAttempt = resolveVoiceContextHotwords(db, { threadId: 'thr_archived' });
    expect(archivedAttempt.join(' ')).not.toContain('归档机密');
    expect(archivedAttempt.join(' ')).not.toContain('ArchivedOnlyTerm');

    // Verify /ws/voice start frame propagates thread_id through registerVoiceRoutes
    const observedWsThreadIds: Array<string | undefined> = [];
    const auth = new AuthAndPairingService(db);
    const invite = auth.createPairingInvite({ ttlSeconds: 180 });
    const paired = auth.redeemPairingInvite({
      inviteId: invite.invite_id,
      oneTimeSecret: invite.one_time_secret,
      deviceName: 'Voice Thread Check',
      platform: 'web',
      clientIp: '127.0.0.1',
    });
    const wsHub = new RealtimeWsHub(db);
    const dir = mkdtempSync(join(tmpdir(), 'ailora-voice-ws-tid-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const vault = new SealedVault(join(dir, 'vault', 'vault.enc'));
    vault.create('c'.repeat(64));
    const gateway = new ModelGateway({
      db,
      vault,
      catalog: { fast_cheap: [], balanced: [] },
    });
    const runStore = new RunStore(db);
    const steward = new MemorySteward(db, gateway);
    const projector = new IdentityAndMarkdownProjector(db, steward);
    const fakeVoiceSvc = {
      getStatus: () => ({
        state: 'ready' as const,
        sidecar_alive: false,
        models_loaded: false,
        active_sessions: 0,
        max_sessions: 1,
        python_available: true,
        sherpa_available: true,
        custom_sidecar_configured: true,
        detail: null,
        config: { ...DEFAULT_VOICE_CONFIG },
        models: [],
        download: {
          active: false,
          bundle_id: null,
          mirror: null,
          percent: 0,
          bytes_downloaded: 0,
          bytes_total: null,
          error: null,
        },
        cloud: {
          volcengine_asr: {
            configured: false,
            app_id: null,
            resource_id: 'volc.seedasr.sauc.duration',
          },
          dashscope_asr: {
            configured: false,
            model: 'qwen3-asr-flash-realtime' as const,
            workspace_id: null,
          },
        },
      }),
      getStatusAsync: async () => fakeVoiceSvc.getStatus(),
      updateConfig: () => ({ ...DEFAULT_VOICE_CONFIG }),
      startDownload: () => ({
        started: false,
        alreadyRunning: false,
        status: fakeVoiceSvc.getStatus(),
      }),
      cancelDownload: () => ({ cancelled: false, status: fakeVoiceSvc.getStatus() }),
      unload: async () => ({ unloaded: false, status: fakeVoiceSvc.getStatus() }),
      openDictationSession: async (input: {
        readonly sessionId: string;
        readonly threadId?: string | undefined;
        readonly sendFrame: (frame: VoiceWsServerFrame) => void;
      }) => {
        observedWsThreadIds.push(input.threadId);
        input.sendFrame({
          kind: 'voice.ready',
          session_id: input.sessionId,
          sample_rate: 16_000,
          pass1: true,
          pass2: true,
          post_correction: true,
        });
        return {
          sessionId: input.sessionId,
          pushPcm16: () => undefined,
          stop: () =>
            input.sendFrame({
              kind: 'voice.ended',
              session_id: input.sessionId,
              reason: 'stopped',
            }),
          cancel: () => undefined,
        };
      },
      shutdown: async () => undefined,
    };

    const { app, injectWebSocket } = createInteractionApp({
      db,
      auth,
      wsHub,
      router: new MainTurnRouter(db, runStore, steward, gateway, wsHub),
      runStore,
      approvalGate: new ApprovalGate(db),
      steward,
      projector,
      attentionGate: new AttentionGate(db),
      gateway,
      voiceService: fakeVoiceSvc,
    });
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
    injectWebSocket(server);
    cleanups.push(
      () =>
        new Promise<void>((res) => {
          server.close(() => res());
        }),
    );
    await new Promise<void>((res) => {
      if (server.listening) res();
      else server.once('listening', () => res());
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('expected TCP port');

    await new Promise<void>((resolveWs, rejectWs) => {
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/voice`, {
        headers: {
          authorization: `Bearer ${paired.deviceToken}`,
          origin: `http://127.0.0.1:${addr.port}`,
        },
      });
      ws.once('error', rejectWs);
      ws.once('open', () => {
        ws.send(
          JSON.stringify({
            type: 'start',
            session_id: 'ws_tid_1',
            lang: 'zh-CN',
            thread_id: 'thr_active_branch',
          }),
        );
      });
      ws.on('message', (data) => {
        const frame = JSON.parse(data.toString('utf8')) as VoiceWsServerFrame;
        if (frame.kind === 'voice.ready') {
          ws.send(JSON.stringify({ type: 'stop', session_id: 'ws_tid_1' }));
        } else if (frame.kind === 'voice.ended') {
          ws.close();
          resolveWs();
        }
      });
    });
    expect(observedWsThreadIds).toEqual(['thr_active_branch']);
  });
});
