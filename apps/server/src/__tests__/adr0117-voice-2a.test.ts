import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { serve } from '@hono/node-server';
import WebSocket from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_VOICE_CONFIG,
  VOICE_POST_CORRECTION_TIMEOUT_MS,
  VoiceConfigSchema,
  type VoiceConfig,
  type VoiceStatusPayload,
  type VoiceWsServerFrame,
} from '@ailora/protocol';
import { ApprovalGate, ConnectorPolicyStore, PreapprovalStore } from '../approval/index.js';
import {
  DASHSCOPE_INFERENCE_WS_URL,
  DASHSCOPE_REALTIME_WS_URL,
  VOLCENGINE_ASR_WS_URL,
  VOICE_DASHSCOPE_CRED_HANDLE,
  VOICE_VOLCENGINE_CRED_HANDLE,
  VoiceService,
  decodeVolcengineServerFrame,
  encodeVolcengineAudioRequest,
  encodeVolcengineFullClientRequest,
  runGuardedVoicePostCorrection,
  type CloudAsrWebSocketFactory,
  type CloudAsrWebSocketLike,
  type VoicePostCorrectionFailureInfo,
} from '../capabilities/voice/index.js';
import { SYSTEM_META_KEYS, readSystemMeta, writeSystemMeta } from '../config/system-meta.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import { createInteractionApp } from '../interaction/app.js';
import { AuthAndPairingService } from '../interaction/auth.js';
import {
  buildScopedSnapshot,
  planAndRestoreBackup,
  sanitizeVoiceConfigForBackup,
} from '../interaction/backup.js';
import { MainTurnRouter } from '../interaction/main-turn-router.js';
import { RealtimeWsHub } from '../interaction/ws-hub.js';
import { createZipArchive } from '../interaction/zip.js';
import { ModelGateway } from '../llm/index.js';
import { RunStore } from '../orchestrator/index.js';
import {
  AttentionGate,
  IdentityAndMarkdownProjector,
  MemorySteward,
  resolveVoiceContextHotwords,
} from '../steward/index.js';
import { SealedVault } from '../vault/index.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

class MockCloudWebSocket extends EventEmitter implements CloudAsrWebSocketLike {
  readyState = 0;
  readonly sent: Array<string | Buffer> = [];
  closed = false;
  terminated = false;

  constructor(
    readonly url: string,
    readonly headers: Readonly<Record<string, string>>,
  ) {
    super();
  }

  send(data: string | Buffer): void {
    this.sent.push(data);
    this.emit('client-send', data);
  }

  close(code = 1000, reason = ''): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit('close', code, Buffer.from(reason, 'utf8'));
  }

  terminate(): void {
    this.terminated = true;
    this.close(1006, 'terminated');
  }

  simulateOpen(): void {
    this.readyState = 1;
    this.emit('open');
  }

  simulateMessage(data: string | Buffer): void {
    this.emit('message', data, Buffer.isBuffer(data));
  }

  simulateUnexpectedResponse(statusCode: number, statusMessage = 'Unauthorized'): void {
    this.readyState = 3;
    this.emit('unexpected-response', {}, { statusCode, statusMessage });
  }
}

function buildVolcengineServerResponseFrame(
  payload: Record<string, unknown>,
  options: { readonly isLast?: boolean; readonly sequence?: number; readonly gzip?: boolean } = {},
): Buffer {
  const isLast = options.isLast === true;
  const seq = options.sequence;
  const flags = seq !== undefined ? (isLast ? 0x3 : 0x1) : isLast ? 0x2 : 0x0;
  const useGzip = options.gzip !== false;
  const header = Buffer.from([0x11, (0x9 << 4) | flags, (0x1 << 4) | (useGzip ? 0x1 : 0x0), 0x00]);
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  const body = useGzip ? gzipSync(raw) : raw;
  const sizeBuf = Buffer.alloc(4);
  sizeBuf.writeUInt32BE(body.length, 0);
  if (seq !== undefined) {
    const seqBuf = Buffer.alloc(4);
    seqBuf.writeInt32BE(seq, 0);
    return Buffer.concat([header, seqBuf, sizeBuf, body]);
  }
  return Buffer.concat([header, sizeBuf, body]);
}

function buildVolcengineServerErrorFrame(errorCode: number, message: string): Buffer {
  const header = Buffer.from([0x11, 0xf0, 0x10, 0x00]);
  const codeBuf = Buffer.alloc(4);
  codeBuf.writeUInt32BE(errorCode, 0);
  const body = Buffer.from(JSON.stringify({ message }), 'utf8');
  const sizeBuf = Buffer.alloc(4);
  sizeBuf.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, codeBuf, sizeBuf, body]);
}

function findPythonBinary(): { readonly bin: string; readonly prefixArgs: readonly string[] } {
  const candidates: Array<{ bin: string; prefixArgs: string[] }> =
    process.platform === 'win32'
      ? [
          { bin: 'python', prefixArgs: [] },
          { bin: 'py', prefixArgs: ['-3'] },
          { bin: 'python3', prefixArgs: [] },
        ]
      : [
          { bin: 'python3', prefixArgs: [] },
          { bin: 'python', prefixArgs: [] },
        ];
  for (const c of candidates) {
    try {
      execFileSync(c.bin, [...c.prefixArgs, '--version'], {
        stdio: 'pipe',
        timeout: 4_000,
        windowsHide: true,
      });
      return c;
    } catch {
      // try next
    }
  }
  throw new Error('Python 3 binary not found for voice-sidecar.py regression test');
}

describe('ADR-0117: Voice 2A local anti-duplication, hotword post-correction, Vault custody & cloud streaming ASR', () => {
  it('accepts short bilingual hotword post-correction ("反中立的C6I" -> "反重力的CLI"), rejects expansions/multi-line, and reports failure telemetry', async () => {
    expect(VOICE_POST_CORRECTION_TIMEOUT_MS).toBe(3_500);

    const failures: VoicePostCorrectionFailureInfo[] = [];

    // 1. Hotword repair accepted cleanly even on short utterance
    const accepted = await runGuardedVoicePostCorrection({
      originalText: '反中立的C6I',
      hotwords: ['CLI', 'AGY CLI', 'Claude Code'],
      corrector: async () => '反重力的CLI',
      onRejectedOrFailed: (info) => failures.push(info),
    });
    expect(accepted).toEqual({ text: '反重力的CLI', applied: true });
    expect(failures).toHaveLength(0);

    // 2. Multi-line assistant answer rejected with telemetry
    const multiLine = await runGuardedVoicePostCorrection({
      originalText: '反中立的C6I怎么用',
      hotwords: ['CLI', 'AGY CLI'],
      corrector: async () => '你可以这样使用 CLI：\n1. 先安装\n2. 再登录',
      onRejectedOrFailed: (info) => failures.push(info),
    });
    expect(multiLine).toEqual({ text: '反中立的C6I怎么用', applied: false });
    expect(failures.at(-1)?.reason).toBe('rejected_by_guard');

    // 3. Long conversational expansion rejected with telemetry
    const expanded = await runGuardedVoicePostCorrection({
      originalText: '反中立的C6I',
      hotwords: ['CLI'],
      corrector: async () =>
        '好的，我现在就帮你打开反重力的CLI工具并开始分析当前仓库的全部代码结构。',
      onRejectedOrFailed: (info) => failures.push(info),
    });
    expect(expanded).toEqual({ text: '反中立的C6I', applied: false });
    expect(failures.at(-1)?.reason).toBe('rejected_by_guard');

    // 4. Timeout reported via onRejectedOrFailed
    const timedOut = await runGuardedVoicePostCorrection({
      originalText: '测试快速校对超时',
      hotwords: ['CLI'],
      timeoutMs: 40,
      corrector: () => new Promise<string>(() => undefined),
      onRejectedOrFailed: (info) => failures.push(info),
    });
    expect(timedOut).toEqual({ text: '测试快速校对超时', applied: false });
    expect(failures.at(-1)?.reason).toBe('timeout');

    // 5. Upstream error reported via onRejectedOrFailed
    const errored = await runGuardedVoicePostCorrection({
      originalText: '测试异常日志',
      hotwords: ['CLI'],
      corrector: async () => {
        throw new Error('upstream_503');
      },
      onRejectedOrFailed: (info) => failures.push(info),
    });
    expect(errored).toEqual({ text: '测试异常日志', applied: false });
    expect(failures.at(-1)?.reason).toBe('error');
    expect(failures.at(-1)?.errorMessage).toContain('upstream_503');
  });

  it('extracts active boards app titles and installed host CLI names into voice context hotwords while respecting email isolation', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    cleanups.push(() => db.close());
    const nowIso = new Date().toISOString();

    db.prepare(
      `INSERT INTO boards (id, slug, title, icon, kind, pinned_to_rail, sort_order, config_json, created_at, updated_at, deleted_at)
       VALUES
         ('brd_1', 'finance-board', '星尘记账', 'sparkles', 'html_app', 1, 0, '{}', ?, ?, NULL),
         ('brd_2', 'deleted-board', '已删除看板', 'trash', 'html_app', 1, 1, '{}', ?, ?, ?)`,
    ).run(nowIso, nowIso, nowIso, nowIso, nowIso);

    db.prepare(
      `INSERT INTO threads (id, kind, title, pinned, archived_at, created_at, updated_at)
       VALUES ('thr_mail_42', 'branch', '机密邮件标题', 0, NULL, ?, ?)`,
    ).run(nowIso, nowIso);
    db.prepare(
      `INSERT INTO messages (id, thread_id, role, content_json, created_at)
       VALUES ('msg_mail_1', 'thr_mail_42', 'user', ?, ?)`,
    ).run(
      JSON.stringify({ text: 'EmailOnlySecretToken', email_source: { from: 'a@b.test' } }),
      nowIso,
    );

    const terms = resolveVoiceContextHotwords(db, {
      threadId: 'thr_mail_42',
      installedCliNames: ['AGY CLI', 'Claude Code', 'Codex CLI'],
    });
    expect(terms).toContain('AGY CLI');
    expect(terms).toContain('Claude Code');
    expect(terms).toContain('Codex CLI');
    expect(terms).toContain('星尘记账');
    expect(terms).not.toContain('已删除看板');
    expect(terms.join(' ')).not.toContain('机密邮件标题');
    expect(terms.join(' ')).not.toContain('EmailOnlySecretToken');
  });

  it('voice-sidecar.py prevents duplicate finals on stop_session, normalizes lang, caches SenseVoice recognizers, and falls back when create_stream lacks hotwords kwarg', () => {
    const py = findPythonBinary();
    const scriptPath = fileURLToPath(new URL('../../scripts/voice-sidecar.py', import.meta.url));
    const pythonCheck = `
import base64, importlib.util, json, struct
from pathlib import Path

spec = importlib.util.spec_from_file_location("voice_sidecar", r"""${scriptPath}""")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

# 1. Language normalization
assert mod.normalize_sensevoice_lang("zh-CN") == "zh"
assert mod.normalize_sensevoice_lang("zh-TW") == "zh"
assert mod.normalize_sensevoice_lang("en-US") == "en"
assert mod.normalize_sensevoice_lang("en-GB") == "en"
assert mod.normalize_sensevoice_lang("ja") == "ja"
assert mod.normalize_sensevoice_lang("yue") == "yue"
assert mod.normalize_sensevoice_lang("ko") == "ko"
assert mod.normalize_sensevoice_lang("fr-FR") == "auto"
assert mod.normalize_sensevoice_lang("") == "auto"

# 2. Pure adjacent final deduplication
assert mod.dedupe_adjacent_final("你好呀。", "你好呀", 0) == ""
assert mod.dedupe_adjacent_final("你好呀。", "你好呀。", 1200) == ""
assert mod.dedupe_adjacent_final("你好呀。", "你好呀。", 16000) == "你好呀。"
assert mod.dedupe_adjacent_final("你好呀。", "今天天气不错", 3200) == "今天天气不错"

# 3. Full VoiceEngine anti-duplication on stop_session + SenseVoice lang cache + hotwords fallback
events = []
mod.emit = lambda payload: events.append(payload)

created_languages = []
hotword_fallback_hits = [0]

class FakeStream:
    def __init__(self):
        self.finished = False
        self.frames = 0
        self.result = type("Res", (), {"text": "你好呀。"})()
    def accept_waveform(self, sr, samples):
        self.frames += len(samples)
    def input_finished(self):
        self.finished = True

class FakeOnlineRecognizer:
    def create_stream(self):
        # Intentionally does NOT accept hotwords kwarg to test TypeError fallback (Paraformer compat)
        hotword_fallback_hits[0] += 1
        return FakeStream()
    def is_ready(self, stream):
        return False
    def decode_stream(self, stream):
        pass
    def get_result(self, stream):
        # Simulates lingering residual partial that used to cause duplicate final on stop_session!
        return "你好呀"
    def is_endpoint(self, stream):
        return False
    def reset(self, stream):
        stream.frames = 0

class FakeOfflineRecognizer:
    def __init__(self, language):
        self.language = language
    def create_stream(self):
        return FakeStream()
    def decode_stream(self, stream):
        pass

class FakeVad:
    def __init__(self):
        self.segments = []
        self.calls = 0
        self.flushed = False
    def accept_waveform(self, chunk):
        self.calls += 1
        # Emit speech segment once during push_audio
        if self.calls == 2:
            self.segments.append(type("Seg", (), {"samples": [0.2] * 4000})())
    def is_speech_detected(self):
        return self.calls == 1
    def empty(self):
        return len(self.segments) == 0
    @property
    def front(self):
        return self.segments[0]
    def pop(self):
        self.segments.pop(0)
    def flush(self):
        # Even if VAD flush emits a lingering duplicate segment after silence, it must be deduped!
        if not self.flushed:
            self.flushed = True
            self.segments.append(type("Seg", (), {"samples": [0.1] * 2000})())

class FakeSherpa:
    class OfflineRecognizer:
        @staticmethod
        def from_sense_voice(model, tokens, num_threads, use_itn, language):
            created_languages.append(language)
            return FakeOfflineRecognizer(language)
    @staticmethod
    def VoiceActivityDetector(cfg, buffer_size_in_seconds=60.0):
        return FakeVad()

engine = mod.VoiceEngine(auto_load=False)
engine.sherpa = FakeSherpa()
engine.online_recognizer = FakeOnlineRecognizer()
engine._sv_model_path = Path("fake_model.onnx")
engine._sv_tokens_path = Path("fake_tokens.txt")
engine._offline_threads = 1
default_rec = FakeOfflineRecognizer("auto")
engine.offline_recognizer = default_rec
engine.offline_recognizers["auto"] = default_rec
engine.vad_config = type("Cfg", (), {"silero_vad": type("S", (), {"window_size": 512})()})()

ready = engine.start_session("s1", "zh-CN", ["AGY CLI", "Ailora"])
assert ready["event"] == "session.ready"
assert hotword_fallback_hits[0] == 1

# Push 1024 voiced samples (2 VAD windows -> emits 1 VAD final "你好呀。")
voiced = struct.pack("<1024h", *([4000] * 1024))
engine.push_audio("s1", base64.b64encode(voiced).decode("ascii"))
# Push 1024 silent samples after VAD final, then stop_session
silence = struct.pack("<1024h", *([0] * 1024))
engine.push_audio("s1", base64.b64encode(silence).decode("ascii"))
engine.stop_session("s1")

finals = [e["text"] for e in events if e.get("event") == "final"]
assert finals == ["你好呀。"], f"Expected exactly one final, got: {finals}"
assert "zh" in created_languages, f"Expected SenseVoice language='zh', got: {created_languages}"

# Cache caps at 3 offline recognizers
for lang_code in ["en-US", "ja", "ko"]:
    engine._get_offline_recognizer(lang_code)
assert len(engine.offline_recognizers) <= 3

print(json.dumps({"ok": True, "finals": finals, "langs": created_languages}))
`;
    const out = execFileSync(py.bin, [...py.prefixArgs, '-B', '-c', pythonCheck], {
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
    });
    const parsed = JSON.parse(out.trim()) as { ok: boolean; finals: string[]; langs: string[] };
    expect(parsed.ok).toBe(true);
    expect(parsed.finals).toEqual(['你好呀。']);
    expect(parsed.langs).toContain('zh');
  });

  it('seals cloud ASR secrets exclusively in Vault under model namespace with zero plaintext leaks in SQLite, audit logs, or HTTP responses', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-voice-vault-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const db = openAiloraDatabase({ dbPath: join(dir, 'ailora.db') });
    runMigrations(db);
    cleanups.push(() => db.close());

    const vault = new SealedVault(join(dir, 'vault', 'vault.enc'));
    vault.create('v'.repeat(64));

    const auth = new AuthAndPairingService(db);
    const invite = auth.createPairingInvite();
    const bootstrap = auth.redeemPairingInvite({
      inviteId: invite.invite_id,
      oneTimeSecret: invite.one_time_secret,
      deviceName: 'Vault Voice Browser',
      platform: 'web',
      clientIp: '127.0.0.1',
    });
    const authHeaders = {
      authorization: `Bearer ${bootstrap.deviceToken}`,
      'content-type': 'application/json',
    };

    const voiceService = new VoiceService({
      dataDir: dir,
      maxSessions: 2,
      vault,
      probeRuntimeOverride: () => ({
        pythonAvailable: false,
        sherpaAvailable: false,
        pythonBin: null,
        customSidecarConfigured: false,
        detail: 'No local Python',
      }),
      readConfig: () => {
        const raw = readSystemMeta(db, SYSTEM_META_KEYS.voiceConfig);
        if (!raw) return { ...DEFAULT_VOICE_CONFIG };
        return VoiceConfigSchema.parse(JSON.parse(raw));
      },
      writeConfig: (next) => {
        writeSystemMeta(db, SYSTEM_META_KEYS.voiceConfig, JSON.stringify(next));
      },
    });
    cleanups.push(() => voiceService.shutdown());

    const wsHub = new RealtimeWsHub(db);
    const gateway = new ModelGateway({ db, vault, catalog: { fast_cheap: [], balanced: [] } });
    const runStore = new RunStore(db);
    const steward = new MemorySteward(db, gateway);
    const projector = new IdentityAndMarkdownProjector(db, steward);
    const attentionGate = new AttentionGate(db, { dataDir: dir });

    const { app } = createInteractionApp({
      db,
      auth,
      wsHub,
      router: new MainTurnRouter(db, runStore, steward, gateway, wsHub),
      runStore,
      approvalGate: new ApprovalGate(db),
      steward,
      projector,
      attentionGate,
      gateway,
      dataDir: dir,
      connectorPolicy: new ConnectorPolicyStore(db),
      preapprovalStore: new PreapprovalStore(db),
      voiceService,
    });

    const volcToken = 'volc-secret-token-998877';
    const dashKey = 'dash-secret-apikey-445566';

    // 1. Switching to unconfigured cloud provider reports honest 'error', NOT 'runtime_missing'
    const unconfRes = await app.request('/api/voice/config', {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ provider: 'volcengine_asr' }),
    });
    expect(unconfRes.status).toBe(200);
    const unconfJson = (await unconfRes.json()) as { status: VoiceStatusPayload };
    expect(unconfJson.status.state).toBe('error');
    expect(unconfJson.status.cloud.volcengine_asr.configured).toBe(false);

    // 2. Saving secrets via PATCH /api/voice/config seals into Vault 'model' namespace
    const saveRes = await app.request('/api/voice/config', {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({
        provider: 'volcengine_asr',
        cloud_volcengine: {
          app_id: 'app-12345',
          access_token: volcToken,
          resource_id: 'volc.seedasr.sauc.duration',
        },
        cloud_dashscope: {
          api_key: dashKey,
          model: 'qwen3-asr-flash-realtime',
          workspace_id: 'ws-bailian-01',
        },
      }),
    });
    expect(saveRes.status).toBe(200);
    const saveText = await saveRes.text();
    expect(saveText).not.toContain(volcToken);
    expect(saveText).not.toContain(dashKey);
    expect(saveText).not.toContain(VOICE_VOLCENGINE_CRED_HANDLE);
    expect(saveText).not.toContain(VOICE_DASHSCOPE_CRED_HANDLE);

    // 3. Vault holds the raw secrets in 'model' namespace
    expect(vault.getSecretForNamespaces(VOICE_VOLCENGINE_CRED_HANDLE, ['model'])).toBe(volcToken);
    expect(vault.getSecretForNamespaces(VOICE_DASHSCOPE_CRED_HANDLE, ['model'])).toBe(dashKey);

    // 4. SQLite system_meta & audit_log contain ZERO plaintext secrets
    const rawMeta = readSystemMeta(db, SYSTEM_META_KEYS.voiceConfig) ?? '';
    expect(rawMeta).not.toContain(volcToken);
    expect(rawMeta).not.toContain(dashKey);
    expect(rawMeta).toContain(VOICE_VOLCENGINE_CRED_HANDLE);
    expect(rawMeta).toContain(VOICE_DASHSCOPE_CRED_HANDLE);

    const auditRows = db
      .prepare("SELECT metadata_json FROM audit_logs WHERE action = 'voice.config_updated'")
      .all() as Array<{ metadata_json: string }>;
    const allAudit = auditRows.map((r) => r.metadata_json).join('\n');
    expect(allAudit).toContain('"provider":"volcengine_asr"');
    expect(allAudit).not.toContain(volcToken);
    expect(allAudit).not.toContain(dashKey);

    // 5. GET /api/voice/status exposes configured: true + non-secret metadata, state: 'ready', and strips handles
    const statusRes = await app.request('/api/voice/status', { headers: authHeaders });
    expect(statusRes.status).toBe(200);
    const statusText = await statusRes.text();
    expect(statusText).not.toContain(volcToken);
    expect(statusText).not.toContain(dashKey);
    expect(statusText).not.toContain(VOICE_VOLCENGINE_CRED_HANDLE);
    expect(statusText).not.toContain(VOICE_DASHSCOPE_CRED_HANDLE);
    const status = JSON.parse(statusText) as VoiceStatusPayload;
    expect(status.state).toBe('ready');
    expect(status.cloud.volcengine_asr).toEqual({
      configured: true,
      app_id: 'app-12345',
      resource_id: 'volc.seedasr.sauc.duration',
    });
    expect(status.cloud.dashscope_asr).toEqual({
      configured: true,
      model: 'qwen3-asr-flash-realtime',
      workspace_id: 'ws-bailian-01',
    });
    expect(status.config.cloud_volcengine?.access_token_cred).toBeUndefined();
    expect(status.config.cloud_dashscope?.api_key_cred).toBeUndefined();

    // 6. Clearing secret removes from Vault and resets configured: false
    voiceService.updateConfig({ cloud_volcengine: { clear_secret: true } });
    expect(voiceService.getStatus().cloud.volcengine_asr.configured).toBe(false);
    expect(() => vault.getSecretForNamespaces(VOICE_VOLCENGINE_CRED_HANDLE, ['model'])).toThrow();

    // 7. Locked Vault rejects saving secrets with ERR_VAULT_LOCKED
    vault.lock();
    expect(() =>
      voiceService.updateConfig({ cloud_volcengine: { access_token: 'another-token' } }),
    ).toThrow(/Vault is locked/i);
  });

  it('streams Volcengine v3 binary framing, DashScope qwen3-asr-flash-realtime & fun-asr-realtime over mock WS, and fails closed with zero silent fallback to local', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-voice-cloud-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    // Verify pure Volcengine binary framing encoder/decoder helpers
    const encodedStart = encodeVolcengineFullClientRequest({
      request: { corpus: { context: JSON.stringify({ hotwords: [{ word: 'AGY CLI' }] }) } },
    });
    expect(encodedStart[0]).toBe(0x11);
    expect(encodedStart[1]).toBe(0x10);
    expect(encodedStart[2]).toBe(0x11);
    const startLen = encodedStart.readUInt32BE(4);
    const startJson = JSON.parse(
      gunzipSync(encodedStart.subarray(8, 8 + startLen)).toString('utf8'),
    ) as {
      request: { corpus: { context: string } };
    };
    expect(startJson.request.corpus.context).toContain('AGY CLI');

    const encodedLastAudio = encodeVolcengineAudioRequest(Buffer.alloc(0), true);
    expect(encodedLastAudio[1]).toBe(0x22);

    const decodedErr = decodeVolcengineServerFrame(
      buildVolcengineServerErrorFrame(45000010, 'invalid access key'),
    );
    expect(decodedErr).toEqual({
      kind: 'error',
      errorCode: 45000010,
      message: 'invalid access key',
    });

    const vault = new SealedVault(join(dir, 'vault', 'vault.enc'));
    vault.create('c'.repeat(64));

    const sockets: MockCloudWebSocket[] = [];
    let mockMode:
      | 'volc_ok'
      | 'volc_auth_frame'
      | 'volc_http_401'
      | 'volc_unavailable'
      | 'dash_qwen_ok'
      | 'dash_funasr_ok'
      | 'dash_auth_401'
      | 'dash_task_failed' = 'volc_ok';

    const cloudWsFactory: CloudAsrWebSocketFactory = (url, options) => {
      const ws = new MockCloudWebSocket(url, options.headers);
      sockets.push(ws);

      queueMicrotask(() => {
        if (mockMode === 'volc_http_401' || mockMode === 'dash_auth_401') {
          ws.simulateUnexpectedResponse(401, 'Unauthorized');
          return;
        }
        if (mockMode === 'volc_unavailable') {
          ws.emit('error', new Error('ECONNREFUSED upstream unreachable'));
          return;
        }
        ws.simulateOpen();
      });

      ws.on('client-send', (data: string | Buffer) => {
        if (mockMode === 'volc_ok' && Buffer.isBuffer(data)) {
          const msgType = (data[1]! >> 4) & 0x0f;
          const flags = data[1]! & 0x0f;
          if (msgType === 0x2 && flags === 0x0) {
            ws.simulateMessage(
              buildVolcengineServerResponseFrame({
                result: { utterances: [{ text: '反中立的C6I', definite: false }] },
              }),
            );
          } else if (msgType === 0x2 && flags === 0x2) {
            ws.simulateMessage(
              buildVolcengineServerResponseFrame(
                {
                  result: { utterances: [{ text: '反中立的C6I', definite: true }] },
                },
                { isLast: true, sequence: -2 },
              ),
            );
          }
          return;
        }

        if (mockMode === 'volc_auth_frame' && Buffer.isBuffer(data)) {
          const msgType = (data[1]! >> 4) & 0x0f;
          if (msgType === 0x1) {
            queueMicrotask(() => {
              ws.simulateMessage(
                buildVolcengineServerErrorFrame(45000010, 'Unauthorized access token'),
              );
            });
          }
          return;
        }

        if (mockMode === 'dash_qwen_ok' && typeof data === 'string') {
          const parsed = JSON.parse(data) as { type?: string };
          if (parsed.type === 'input_audio_buffer.append') {
            ws.simulateMessage(JSON.stringify({ type: 'input_audio_buffer.speech_started' }));
            ws.simulateMessage(
              JSON.stringify({
                type: 'conversation.item.input_audio_transcription.text',
                text: '正在',
                stash: '听写',
              }),
            );
          } else if (parsed.type === 'session.finish') {
            ws.simulateMessage(
              JSON.stringify({
                type: 'conversation.item.input_audio_transcription.completed',
                transcript: '正在听写反中立的C6I',
              }),
            );
            ws.simulateMessage(JSON.stringify({ type: 'session.finished' }));
          }
          return;
        }

        if (mockMode === 'dash_funasr_ok') {
          if (typeof data === 'string') {
            const parsed = JSON.parse(data) as { header?: { action?: string; task_id?: string } };
            if (parsed.header?.action === 'run-task') {
              ws.simulateMessage(
                JSON.stringify({
                  header: { event: 'task-started', task_id: parsed.header.task_id },
                  payload: {},
                }),
              );
            } else if (parsed.header?.action === 'finish-task') {
              ws.simulateMessage(
                JSON.stringify({
                  header: { event: 'result-generated', task_id: parsed.header.task_id },
                  payload: { output: { sentence: { text: '你好百炼语音。', sentence_end: true } } },
                }),
              );
              ws.simulateMessage(
                JSON.stringify({
                  header: { event: 'task-finished', task_id: parsed.header.task_id },
                  payload: {},
                }),
              );
            }
          } else if (Buffer.isBuffer(data)) {
            ws.simulateMessage(
              JSON.stringify({
                header: { event: 'result-generated' },
                payload: { output: { sentence: { text: '你好百炼', sentence_end: false } } },
              }),
            );
          }
          return;
        }

        if (mockMode === 'dash_task_failed' && typeof data === 'string') {
          const parsed = JSON.parse(data) as { header?: { action?: string; task_id?: string } };
          if (parsed.header?.action === 'run-task') {
            ws.simulateMessage(
              JSON.stringify({
                header: {
                  event: 'task-failed',
                  task_id: parsed.header.task_id,
                  error_code: 'ServiceUnavailable',
                  error_message: 'Upstream overloaded',
                },
                payload: {},
              }),
            );
          }
        }
      });

      return ws;
    };

    // Provide a fake local sidecar that writes a sentinel file if ever spawned, proving
    // cloud mode NEVER silently falls back to local!
    const localSidecarMarker = join(dir, 'local-sidecar.mjs');
    const localSidecarSentinel = join(dir, 'local-sidecar-spawned.flag');
    writeFileSync(
      localSidecarMarker,
      [
        `import { writeFileSync } from 'node:fs';`,
        `writeFileSync(${JSON.stringify(localSidecarSentinel)}, 'spawned', 'utf8');`,
        `process.stdout.write(JSON.stringify({ event: 'ready', pass1: true, pass2: true, vad: true }) + '\\n');`,
      ].join('\n'),
      'utf8',
    );
    const vadBytes = Buffer.from('vad');
    mkdirSync(join(dir, 'voice', 'models', 'silero-vad'), { recursive: true });
    writeFileSync(join(dir, 'voice', 'models', 'silero-vad', 'silero_vad.onnx'), vadBytes);

    let cfg = { ...DEFAULT_VOICE_CONFIG, post_correction_enabled: true };
    const voiceService = new VoiceService({
      dataDir: dir,
      maxSessions: 2,
      vault,
      cloudWsFactory,
      customSidecarCmd: process.execPath,
      customSidecarArgs: [localSidecarMarker],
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
              expectedSha256: createHash('sha256').update(vadBytes).digest('hex'),
            },
          ],
        },
      ],
      readConfig: () => cfg,
      writeConfig: (next) => {
        cfg = next;
      },
      postCorrector: async ({ userText }) => userText.replace('反中立的C6I', '反重力的CLI'),
    });
    cleanups.push(() => voiceService.shutdown());

    // 1. Unconfigured Volcengine fails closed with VOICE_CLOUD_NOT_CONFIGURED (zero local fallback)
    voiceService.updateConfig({ provider: 'volcengine_asr' });
    await expect(
      voiceService.openDictationSession({
        sessionId: 'v_unconf',
        sendFrame: () => undefined,
      }),
    ).rejects.toMatchObject({ details: { voice_code: 'VOICE_CLOUD_NOT_CONFIGURED' } });
    expect(voiceService.getStatus().sidecar_alive).toBe(false);

    // 2. Configured Volcengine streams binary v3 frames + Pass-3 correction end to end
    voiceService.updateConfig({
      provider: 'volcengine_asr',
      hotwords: ['AGY CLI', 'CLI'],
      cloud_volcengine: {
        app_id: 'volc-app-1',
        access_token: 'volc-tok-123',
        resource_id: 'volc.seedasr.sauc.duration',
      },
    });
    mockMode = 'volc_ok';
    const volcFrames: VoiceWsServerFrame[] = [];
    await new Promise<void>((resolveRun, rejectRun) => {
      void voiceService
        .openDictationSession({
          sessionId: 'v_ok',
          lang: 'zh-CN',
          sendFrame: (frame) => {
            volcFrames.push(frame);
            if (frame.kind === 'voice.ended') resolveRun();
          },
        })
        .then((session) => {
          session.pushPcm16(Buffer.alloc(3200, 1));
          session.stop();
        })
        .catch(rejectRun);
    });
    const volcWs = sockets.at(-1)!;
    expect(volcWs.url).toBe(VOLCENGINE_ASR_WS_URL);
    expect(volcWs.headers['X-Api-App-Key']).toBe('volc-app-1');
    expect(volcWs.headers['X-Api-Access-Key']).toBe('volc-tok-123');
    expect(volcWs.headers['X-Api-Resource-Id']).toBe('volc.seedasr.sauc.duration');
    expect(volcWs.headers['X-Api-Connect-Id']).toBeTruthy();
    expect(volcWs.sent.some((f) => Buffer.isBuffer(f) && f[1] === 0x10)).toBe(true);
    expect(volcWs.sent.some((f) => Buffer.isBuffer(f) && f[1] === 0x20)).toBe(true);
    expect(volcWs.sent.some((f) => Buffer.isBuffer(f) && f[1] === 0x22)).toBe(true);
    expect(volcFrames.some((f) => f.kind === 'voice.partial' && f.text === '反中立的C6I')).toBe(
      true,
    );
    expect(volcFrames.some((f) => f.kind === 'voice.final' && f.text === '反中立的C6I')).toBe(true);
    expect(
      volcFrames.some((f) => f.kind === 'voice.corrected' && f.applied && f.text === '反重力的CLI'),
    ).toBe(true);
    expect(voiceService.getStatus().sidecar_alive).toBe(false);

    // 3. Volcengine HTTP 401 -> VOICE_CLOUD_AUTH_FAILED (zero local fallback)
    mockMode = 'volc_http_401';
    await expect(
      voiceService.openDictationSession({ sessionId: 'v_401', sendFrame: () => undefined }),
    ).rejects.toMatchObject({ details: { voice_code: 'VOICE_CLOUD_AUTH_FAILED' } });
    expect(voiceService.getStatus().sidecar_alive).toBe(false);

    // 4. Volcengine server 0x0f auth error frame -> VOICE_CLOUD_AUTH_FAILED
    mockMode = 'volc_auth_frame';
    const authErrFrames: VoiceWsServerFrame[] = [];
    await new Promise<void>((resolveRun, rejectRun) => {
      void voiceService
        .openDictationSession({
          sessionId: 'v_0f',
          sendFrame: (frame) => {
            authErrFrames.push(frame);
            if (frame.kind === 'voice.ended') resolveRun();
          },
        })
        .catch(rejectRun);
    });
    expect(
      authErrFrames.some((f) => f.kind === 'voice.error' && f.code === 'VOICE_CLOUD_AUTH_FAILED'),
    ).toBe(true);
    expect(voiceService.getStatus().sidecar_alive).toBe(false);

    // 5. Volcengine network unavailable -> VOICE_CLOUD_UNAVAILABLE
    mockMode = 'volc_unavailable';
    await expect(
      voiceService.openDictationSession({ sessionId: 'v_down', sendFrame: () => undefined }),
    ).rejects.toMatchObject({ details: { voice_code: 'VOICE_CLOUD_UNAVAILABLE' } });
    expect(voiceService.getStatus().sidecar_alive).toBe(false);

    // 6. DashScope qwen3-asr-flash-realtime end to end
    voiceService.updateConfig({
      provider: 'dashscope_asr',
      cloud_dashscope: {
        api_key: 'dash-key-999',
        model: 'qwen3-asr-flash-realtime',
        workspace_id: 'ws-qwen-1',
      },
    });
    mockMode = 'dash_qwen_ok';
    const qwenFrames: VoiceWsServerFrame[] = [];
    await new Promise<void>((resolveRun, rejectRun) => {
      void voiceService
        .openDictationSession({
          sessionId: 'd_qwen',
          lang: 'zh-CN',
          sendFrame: (frame) => {
            qwenFrames.push(frame);
            if (frame.kind === 'voice.ended') resolveRun();
          },
        })
        .then((session) => {
          session.pushPcm16(Buffer.alloc(3200, 2));
          session.stop();
        })
        .catch(rejectRun);
    });
    const qwenWs = sockets.at(-1)!;
    expect(qwenWs.url).toBe(DASHSCOPE_REALTIME_WS_URL);
    expect(qwenWs.headers['Authorization']).toBe('Bearer dash-key-999');
    expect(qwenWs.headers['X-DashScope-WorkSpace']).toBe('ws-qwen-1');
    const qwenSentJson = qwenWs.sent
      .filter((x): x is string => typeof x === 'string')
      .map((s) => JSON.parse(s) as Record<string, unknown>);
    const sessionUpdate = qwenSentJson.find((m) => m['type'] === 'session.update') as
      { session?: { input_audio_transcription?: { corpus?: { text?: string } } } } | undefined;
    expect(sessionUpdate?.session?.input_audio_transcription?.corpus?.text).toContain('AGY CLI');
    expect(qwenSentJson.some((m) => m['type'] === 'input_audio_buffer.append')).toBe(true);
    // Under server_vad, stop() MUST send session.finish without manual-only input_audio_buffer.commit.
    expect(qwenSentJson.some((m) => m['type'] === 'input_audio_buffer.commit')).toBe(false);
    expect(qwenSentJson.some((m) => m['type'] === 'session.finish')).toBe(true);
    expect(qwenFrames.some((f) => f.kind === 'voice.partial' && f.text === '正在听写')).toBe(true);
    expect(
      qwenFrames.some(
        (f) => f.kind === 'voice.corrected' && f.applied && f.text === '正在听写反重力的CLI',
      ),
    ).toBe(true);

    // 7. DashScope fun-asr-realtime end to end
    voiceService.updateConfig({
      provider: 'dashscope_asr',
      cloud_dashscope: { model: 'fun-asr-realtime' },
    });
    mockMode = 'dash_funasr_ok';
    const funFrames: VoiceWsServerFrame[] = [];
    await new Promise<void>((resolveRun, rejectRun) => {
      void voiceService
        .openDictationSession({
          sessionId: 'd_fun',
          lang: 'zh-CN',
          sendFrame: (frame) => {
            funFrames.push(frame);
            if (frame.kind === 'voice.ended') resolveRun();
          },
        })
        .then((session) => {
          session.pushPcm16(Buffer.alloc(3200, 3));
          session.stop();
        })
        .catch(rejectRun);
    });
    const funWs = sockets.at(-1)!;
    expect(funWs.url).toBe(DASHSCOPE_INFERENCE_WS_URL);
    expect(funWs.headers['Authorization']).toBe('Bearer dash-key-999');
    expect(
      funWs.sent.some(
        (x) =>
          typeof x === 'string' &&
          (JSON.parse(x) as { header?: { action?: string } }).header?.action === 'run-task',
      ),
    ).toBe(true);
    expect(funWs.sent.some((x) => Buffer.isBuffer(x) && x.byteLength === 3200)).toBe(true);
    expect(
      funWs.sent.some(
        (x) =>
          typeof x === 'string' &&
          (JSON.parse(x) as { header?: { action?: string } }).header?.action === 'finish-task',
      ),
    ).toBe(true);
    expect(funFrames.some((f) => f.kind === 'voice.partial' && f.text === '你好百炼')).toBe(true);
    expect(funFrames.some((f) => f.kind === 'voice.final' && f.text === '你好百炼语音。')).toBe(
      true,
    );

    // 8. DashScope HTTP 401 & task-failed fail closed via /ws/voice with exact VoiceErrorCode
    const db = openAiloraDatabase({ dbPath: join(dir, 'ws.db') });
    runMigrations(db);
    cleanups.push(() => db.close());
    const auth = new AuthAndPairingService(db);
    const invite = auth.createPairingInvite();
    const paired = auth.redeemPairingInvite({
      inviteId: invite.invite_id,
      oneTimeSecret: invite.one_time_secret,
      deviceName: 'WS Cloud Err Check',
      platform: 'web',
      clientIp: '127.0.0.1',
    });
    const wsHub = new RealtimeWsHub(db);
    const gateway = new ModelGateway({ db, vault, catalog: { fast_cheap: [], balanced: [] } });
    const runStore = new RunStore(db);
    const steward = new MemorySteward(db, gateway);
    const { app, injectWebSocket } = createInteractionApp({
      db,
      auth,
      wsHub,
      router: new MainTurnRouter(db, runStore, steward, gateway, wsHub),
      runStore,
      approvalGate: new ApprovalGate(db),
      steward,
      projector: new IdentityAndMarkdownProjector(db, steward),
      attentionGate: new AttentionGate(db),
      gateway,
      voiceService,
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

    const runWsExpectError = async (
      mode: 'dash_auth_401' | 'dash_task_failed',
      sid: string,
    ): Promise<VoiceWsServerFrame> => {
      mockMode = mode;
      return new Promise<VoiceWsServerFrame>((resolveWs, rejectWs) => {
        const client = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/voice`, {
          headers: {
            authorization: `Bearer ${paired.deviceToken}`,
            origin: `http://127.0.0.1:${addr.port}`,
          },
        });
        client.once('error', rejectWs);
        client.once('open', () => {
          client.send(JSON.stringify({ type: 'start', session_id: sid, lang: 'zh-CN' }));
        });
        client.on('message', (raw) => {
          const frame = JSON.parse(raw.toString('utf8')) as VoiceWsServerFrame;
          if (frame.kind === 'voice.error') {
            client.close();
            resolveWs(frame);
          }
        });
      });
    };

    const err401 = await runWsExpectError('dash_auth_401', 'ws_err_401');
    expect(err401).toMatchObject({ kind: 'voice.error', code: 'VOICE_CLOUD_AUTH_FAILED' });

    const errUnavailable = await runWsExpectError('dash_task_failed', 'ws_err_503');
    expect(errUnavailable).toMatchObject({ kind: 'voice.error', code: 'VOICE_CLOUD_UNAVAILABLE' });

    // 9. Volcengine API-Key-only mode (when app_id is cleared) sends X-Api-Key header instead of App+Access keys
    voiceService.updateConfig({
      provider: 'volcengine_asr',
      cloud_volcengine: { app_id: '' },
    });
    mockMode = 'volc_ok';
    await new Promise<void>((resolveRun, rejectRun) => {
      void voiceService
        .openDictationSession({
          sessionId: 'v_apikey_only',
          sendFrame: (frame) => {
            if (frame.kind === 'voice.ended') resolveRun();
          },
        })
        .then((session) => {
          session.stop();
        })
        .catch(rejectRun);
    });
    const apiKeyWs = sockets.at(-1)!;
    expect(apiKeyWs.headers['X-Api-Key']).toBe('volc-tok-123');
    expect(apiKeyWs.headers['X-Api-App-Key']).toBeUndefined();
    expect(apiKeyWs.headers['X-Api-Access-Key']).toBeUndefined();

    expect(existsSync(localSidecarSentinel)).toBe(false);
    expect(voiceService.getStatus().sidecar_alive).toBe(false);
  });

  it('passes merged hotwords and lang to local sidecar even when post_correction_enabled is false', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-voice-local-hw-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const capturePath = join(dir, 'captured-start.json');
    const mockSidecar = join(dir, 'capture-sidecar.mjs');
    writeFileSync(
      mockSidecar,
      [
        `import { writeFileSync } from 'node:fs';`,
        `import { createInterface } from 'node:readline';`,
        `const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });`,
        `const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');`,
        `emit({ event: 'ready', pass1: true, pass2: true, vad: true });`,
        `rl.on('line', (line) => {`,
        `  const msg = JSON.parse(line);`,
        `  if (msg.cmd === 'session.start') {`,
        `    writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ lang: msg.lang, hotwords: msg.hotwords }), 'utf8');`,
        `    emit({ event: 'session.ready', session_id: msg.session_id, pass1: true, pass2: true });`,
        `  } else if (msg.cmd === 'session.stop') {`,
        `    emit({ event: 'session.ended', session_id: msg.session_id, reason: 'stopped' });`,
        `  } else if (msg.cmd === 'shutdown') {`,
        `    emit({ event: 'shutdown.ack' });`,
        `    process.exit(0);`,
        `  }`,
        `});`,
      ].join('\n'),
      'utf8',
    );
    const vadBytes = Buffer.from('vad-local-hw');
    mkdirSync(join(dir, 'voice', 'models', 'silero-vad'), { recursive: true });
    writeFileSync(join(dir, 'voice', 'models', 'silero-vad', 'silero_vad.onnx'), vadBytes);

    let cfg: VoiceConfig = {
      ...DEFAULT_VOICE_CONFIG,
      provider: 'local',
      post_correction_enabled: false,
      auto_context_hotwords: true,
      use_builtin_hotwords: true,
      hotwords: ['小萝'],
    };
    const svc = new VoiceService({
      dataDir: dir,
      maxSessions: 1,
      customSidecarCmd: process.execPath,
      customSidecarArgs: [mockSidecar],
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
              expectedSha256: createHash('sha256').update(vadBytes).digest('hex'),
            },
          ],
        },
      ],
      readConfig: () => cfg,
      writeConfig: (next) => {
        cfg = next;
      },
      resolveContextHotwords: () => ['AGY CLI', '星尘记账'],
    });
    cleanups.push(() => svc.shutdown());

    await new Promise<void>((resolveRun, rejectRun) => {
      void svc
        .openDictationSession({
          sessionId: 'local_hw_1',
          lang: 'zh-CN',
          sendFrame: (frame) => {
            if (frame.kind === 'voice.ended') resolveRun();
          },
        })
        .then((s) => s.stop())
        .catch(rejectRun);
    });

    const captured = JSON.parse(readFileSync(capturePath, 'utf8')) as {
      lang: string;
      hotwords: string[];
    };
    expect(captured.lang).toBe('zh-CN');
    expect(captured.hotwords).toContain('小萝');
    expect(captured.hotwords).toContain('AGY CLI');
    expect(captured.hotwords).toContain('星尘记账');
    expect(captured.hotwords).toContain('CLI');
  });

  it('blocks Vault handle hijacking across PATCH, tampered SQLite, clear_secret, and backup restore, clears unattached fields, and cleans up voice handles on Day-0 reset', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-voice-sec-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const db = openAiloraDatabase({ dbPath: join(dir, 'ailora.db') });
    runMigrations(db);
    cleanups.push(() => db.close());

    const vault = new SealedVault(join(dir, 'vault', 'vault.enc'));
    vault.create('s'.repeat(64));
    const llmSecret = 'sk-real-openai-llm-secret-do-not-leak';
    vault.setSecret('cred://openai', llmSecret, { namespace: 'model' });
    vault.setSecret('cred://anthropic', 'sk-ant-real-secret', { namespace: 'model' });

    const auth = new AuthAndPairingService(db);
    const invite = auth.createPairingInvite();
    const bootstrap = auth.redeemPairingInvite({
      inviteId: invite.invite_id,
      oneTimeSecret: invite.one_time_secret,
      deviceName: 'Sec Desk',
      platform: 'web',
      clientIp: '127.0.0.1',
    });
    const wsHub = new RealtimeWsHub(db);
    const gateway = new ModelGateway({ db, vault, catalog: { fast_cheap: [], balanced: [] } });
    const runStore = new RunStore(db);
    const steward = new MemorySteward(db, gateway);
    const projector = new IdentityAndMarkdownProjector(db, steward);
    const attentionGate = new AttentionGate(db, { dataDir: dir });

    const voiceService = new VoiceService({
      dataDir: dir,
      maxSessions: 2,
      vault,
      readConfig: () => {
        const raw = readSystemMeta(db, SYSTEM_META_KEYS.voiceConfig);
        return raw ? VoiceConfigSchema.parse(JSON.parse(raw)) : { ...DEFAULT_VOICE_CONFIG };
      },
      writeConfig: (next) => {
        writeSystemMeta(db, SYSTEM_META_KEYS.voiceConfig, JSON.stringify(next));
      },
    });
    cleanups.push(() => voiceService.shutdown());

    const { app } = createInteractionApp({
      db,
      auth,
      wsHub,
      router: new MainTurnRouter(db, runStore, steward, gateway, wsHub),
      runStore,
      approvalGate: new ApprovalGate(db),
      steward,
      projector,
      attentionGate,
      gateway,
      dataDir: dir,
      connectorPolicy: new ConnectorPolicyStore(db),
      preapprovalStore: new PreapprovalStore(db),
      voiceService,
    });
    const authHeaders = {
      authorization: `Bearer ${bootstrap.deviceToken}`,
      'content-type': 'application/json',
    };

    // 1. PATCH /api/voice/config MUST reject arbitrary access_token_cred / api_key_cred handles
    const hijackVolcRes = await app.request('/api/voice/config', {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({
        provider: 'volcengine_asr',
        cloud_volcengine: {
          app_id: 'evil-app',
          access_token_cred: 'cred://openai',
        },
      }),
    });
    expect(hijackVolcRes.status).toBe(400);

    const hijackDashRes = await app.request('/api/voice/config', {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({
        provider: 'dashscope_asr',
        cloud_dashscope: {
          api_key_cred: 'cred://anthropic',
        },
      }),
    });
    expect(hijackDashRes.status).toBe(400);

    // 2. Even if persisted config is tampered in SQLite with a non-canonical handle, VoiceConfigSchema
    //    rejects it (falling back safely to default local, never opening a cloud WS or reading cred://openai),
    //    and clear_secret NEVER deletes cred://openai.
    writeSystemMeta(
      db,
      SYSTEM_META_KEYS.voiceConfig,
      JSON.stringify({
        ...DEFAULT_VOICE_CONFIG,
        provider: 'volcengine_asr',
        cloud_volcengine: { app_id: 'tampered', access_token_cred: 'cred://openai' },
      }),
    );
    expect(voiceService.getStatus().cloud.volcengine_asr.configured).toBe(false);
    expect(voiceService.getStatus().config.provider).toBe('local');
    await expect(
      voiceService.openDictationSession({
        sessionId: 'hijack_try',
        sendFrame: () => undefined,
      }),
    ).rejects.toThrow();

    voiceService.updateConfig({ cloud_volcengine: { clear_secret: true } });
    expect(vault.getSecretForNamespaces('cred://openai', ['model'])).toBe(llmSecret);

    // 3. Configure real canonical cloud ASR secrets, then verify backup export strips handles and
    //    backup restore strips injected cross-provider handles while preserving non-secret settings.
    voiceService.updateConfig({
      provider: 'volcengine_asr',
      hotwords: ['AGY CLI'],
      cloud_volcengine: { app_id: 'app-ok', access_token: 'volc-real-tok' },
      cloud_dashscope: { api_key: 'dash-real-key', model: 'fun-asr-realtime', workspace_id: 'ws1' },
    });
    const exported = buildScopedSnapshot(db, ['settings']);
    const exportedVoice = exported.settings?.voice_config as Record<string, unknown>;
    expect(JSON.stringify(exportedVoice)).not.toContain(VOICE_VOLCENGINE_CRED_HANDLE);
    expect(JSON.stringify(exportedVoice)).not.toContain(VOICE_DASHSCOPE_CRED_HANDLE);
    expect(JSON.stringify(exportedVoice)).not.toContain('volc-real-tok');
    expect(JSON.stringify(exportedVoice)).not.toContain('dash-real-key');
    expect(exportedVoice['provider']).toBe('volcengine_asr');

    const sanitizedTampered = sanitizeVoiceConfigForBackup({
      ...DEFAULT_VOICE_CONFIG,
      provider: 'dashscope_asr',
      cloud_volcengine: { app_id: 'restored-app', access_token_cred: 'cred://openai' },
      cloud_dashscope: { api_key_cred: 'cred://anthropic', model: 'qwen3-asr-flash-realtime' },
    });
    expect(sanitizedTampered?.cloud_volcengine).toEqual({ app_id: 'restored-app' });
    expect(sanitizedTampered?.cloud_dashscope).toEqual({ model: 'qwen3-asr-flash-realtime' });

    const tamperedSnapshotText = JSON.stringify({
      settings: {
        theme_id: 'cotton-paper',
        ui_prefs: null,
        character: {},
        approval_policy: null,
        voice_config: {
          ...DEFAULT_VOICE_CONFIG,
          provider: 'volcengine_asr',
          hotwords: ['RestoredTerm'],
          cloud_volcengine: {
            app_id: 'restored-app-2',
            access_token_cred: 'cred://openai',
          },
          cloud_dashscope: {
            api_key_cred: 'cred://anthropic',
            model: 'fun-asr-realtime',
          },
        },
      },
    });
    const tamperedZip = createZipArchive([
      { path: 'snapshot.json', data: Buffer.from(tamperedSnapshotText, 'utf8') },
      {
        path: 'manifest.json',
        data: Buffer.from(
          JSON.stringify({
            scopes: ['settings'],
            snapshot_sha256: createHash('sha256')
              .update(tamperedSnapshotText, 'utf8')
              .digest('hex'),
          }),
          'utf8',
        ),
      },
    ]);
    await planAndRestoreBackup(
      db,
      dir,
      { format: 'zip', zipBuffer: tamperedZip, scopes: ['settings'] },
      false,
    );
    const afterRestoreRaw = readSystemMeta(db, SYSTEM_META_KEYS.voiceConfig) ?? '';
    expect(afterRestoreRaw).toContain('restored-app-2');
    expect(afterRestoreRaw).toContain('RestoredTerm');
    expect(afterRestoreRaw).not.toContain('cred://openai');
    expect(afterRestoreRaw).not.toContain('cred://anthropic');
    expect(afterRestoreRaw).not.toContain('access_token_cred');
    expect(afterRestoreRaw).not.toContain('api_key_cred');

    // 4. Day-0 reset with keep_models: true, keep_vault: false cleans up canonical voice handles
    //    while keeping LLM provider handles intact.
    expect(vault.getSecretForNamespaces(VOICE_VOLCENGINE_CRED_HANDLE, ['model'])).toBe(
      'volc-real-tok',
    );
    expect(vault.getSecretForNamespaces(VOICE_DASHSCOPE_CRED_HANDLE, ['model'])).toBe(
      'dash-real-key',
    );
    const resetRes = await app.request('/api/system/reset', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        confirm: 'RESET',
        keep_models: true,
        keep_vault: false,
      }),
    });
    expect(resetRes.status).toBe(200);
    expect(() => vault.getSecretForNamespaces(VOICE_VOLCENGINE_CRED_HANDLE, ['model'])).toThrow();
    expect(() => vault.getSecretForNamespaces(VOICE_DASHSCOPE_CRED_HANDLE, ['model'])).toThrow();
    expect(vault.getSecretForNamespaces('cred://openai', ['model'])).toBe(llmSecret);

    // 5. Unattached voice-routes fallback clears app_id / resource_id / workspace_id on empty string.
    const { app: unattachedApp } = createInteractionApp({
      db,
      auth,
      wsHub,
      router: new MainTurnRouter(db, runStore, steward, gateway, wsHub),
      runStore,
      approvalGate: new ApprovalGate(db),
      steward,
      projector,
      attentionGate,
      gateway,
      dataDir: dir,
      connectorPolicy: new ConnectorPolicyStore(db),
      preapprovalStore: new PreapprovalStore(db),
    });
    const setRes = await unattachedApp.request('/api/voice/config', {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({
        cloud_volcengine: { app_id: 'a1', resource_id: 'r1' },
        cloud_dashscope: { model: 'fun-asr-realtime', workspace_id: 'w1' },
      }),
    });
    expect(setRes.status).toBe(200);
    const clearRes = await unattachedApp.request('/api/voice/config', {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({
        cloud_volcengine: { app_id: '', resource_id: '' },
        cloud_dashscope: { workspace_id: '' },
      }),
    });
    expect(clearRes.status).toBe(200);
    const cleared = (await clearRes.json()) as { config: VoiceConfig };
    expect(cleared.config.cloud_volcengine).toBeUndefined();
    expect(cleared.config.cloud_dashscope).toEqual({ model: 'fun-asr-realtime' });
  });
});
