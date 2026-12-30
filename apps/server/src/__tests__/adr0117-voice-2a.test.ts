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
  AiloraError,
  DEFAULT_VOICE_CONFIG,
  VOICE_POST_CORRECTION_TIMEOUT_MS,
  VoiceConfigSchema,
  type VoiceConfig,
  type VoiceErrorCode,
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

# Cache caps at 1 lazy single-slot offline recognizer
assert mod.MAX_OFFLINE_RECOGNIZER_CACHE == 1
for lang_code in ["en-US", "ja", "ko"]:
    engine._get_offline_recognizer(lang_code)
assert len(engine.offline_recognizers) == 1
assert list(engine.offline_recognizers.keys()) == ["ko"]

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

  it('voice-sidecar.py avoids Paraformer hotwords C++ exit(-1), lazy-loads single-slot SenseVoice, and syncs non-VAD endpoint & multi-segment VAD', () => {
    const py = findPythonBinary();
    const scriptPath = fileURLToPath(new URL('../../scripts/voice-sidecar.py', import.meta.url));
    const pythonCheck = `
import base64, importlib.util, json, struct, sys, tempfile, types
from pathlib import Path

spec = importlib.util.spec_from_file_location("voice_sidecar", r"""${scriptPath}""")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

# --- Case 1: Paraformer hotwords C++ exit(-1) guard + lazy single-slot SenseVoice cache ---
sv_loads = []

class FakeStream:
    def __init__(self, text=""):
        self.finished = False
        self.frames = 0
        self.result = type("Res", (), {"text": text})()
    def accept_waveform(self, sr, samples):
        self.frames += len(samples)
    def input_finished(self):
        self.finished = True

class CrashOnHotwordsParaformer:
    def create_stream(self, hotwords=None):
        if hotwords is not None:
            sys.exit(-1)
        return FakeStream()
    def is_ready(self, stream):
        return False
    def decode_stream(self, stream):
        pass
    def get_result(self, stream):
        return ""
    def is_endpoint(self, stream):
        return False
    def reset(self, stream):
        stream.frames = 0

class FakeOfflineRec:
    def __init__(self, language, text_fn=None):
        self.language = language
        self.text_fn = text_fn or (lambda samples: f"{language}:{len(samples)}")
    def create_stream(self):
        st = FakeStream()
        st._samples = []
        def _accept(sr, samples):
            st._samples.extend(samples)
        st.accept_waveform = _accept
        return st
    def decode_stream(self, stream):
        stream.result = type("Res", (), {"text": self.text_fn(stream._samples)})()

fake_sherpa_mod = types.ModuleType("sherpa_onnx")
class _OnlineRecFactory:
    @staticmethod
    def from_paraformer(**kwargs):
        return CrashOnHotwordsParaformer()
class _OfflineRecFactory:
    @staticmethod
    def from_sense_voice(model, tokens, num_threads, use_itn, language):
        sv_loads.append(language)
        return FakeOfflineRec(language)
fake_sherpa_mod.OnlineRecognizer = _OnlineRecFactory
fake_sherpa_mod.OfflineRecognizer = _OfflineRecFactory
sys.modules["sherpa_onnx"] = fake_sherpa_mod

with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    (root / "paraformer-zh-streaming").mkdir()
    for fname in ("encoder.int8.onnx", "decoder.int8.onnx", "tokens.txt"):
        (root / "paraformer-zh-streaming" / fname).write_bytes(b"ok")
    (root / "sensevoice-small").mkdir()
    for fname in ("model.int8.onnx", "tokens.txt"):
        (root / "sensevoice-small" / fname).write_bytes(b"ok")

    engine = mod.VoiceEngine(root, auto_load=True)
    # Paraformer does NOT support contextual biasing; SenseVoice is NOT eagerly loaded at boot
    assert engine.online_supports_hotwords is False
    assert sv_loads == [], f"Expected zero eager SenseVoice loads, got {sv_loads}"
    assert engine.offline_recognizer is None
    assert engine._has_offline_model is True

    # Must NOT pass hotwords to Paraformer create_stream (otherwise CrashOnHotwordsParaformer calls sys.exit(-1))
    ready = engine.start_session("s1", "zh-CN", ["Ailora", "CLI"])
    assert ready["pass1"] is True
    assert ready["pass2"] is True
    assert sv_loads == []

    # First decode lazily loads "zh", then switching to "en-US" replaces it keeping single-slot cache
    r_zh = engine._get_offline_recognizer("zh-CN")
    assert r_zh.language == "zh"
    assert len(engine.offline_recognizers) == 1
    assert engine.offline_recognizer is r_zh

    r_en = engine._get_offline_recognizer("en-US")
    assert r_en.language == "en"
    assert len(engine.offline_recognizers) == 1
    assert list(engine.offline_recognizers.keys()) == ["en"]
    assert engine.offline_recognizer is r_en
    assert sv_loads == ["zh", "en"]

    # Empty models dir still raises RuntimeError
    empty_dir = root / "empty"
    empty_dir.mkdir()
    raised = False
    try:
        mod.VoiceEngine(empty_dir, auto_load=True)
    except RuntimeError:
        raised = True
    assert raised, "Expected RuntimeError when no local ASR models exist"

# Fallback to directly injected offline_recognizer when _sv_model_path is None
injected_engine = mod.VoiceEngine(auto_load=False)
injected_rec = FakeOfflineRec("injected")
injected_engine.offline_recognizer = injected_rec
assert injected_engine._get_offline_recognizer("zh-CN") is injected_rec

# --- Case 2 (MAJOR #6a): Non-VAD endpoint resets fallback_samples so stop_session never re-emits ---
events = []
mod.emit = lambda payload: events.append(payload)

class NonVadOnlineRec:
    def __init__(self):
        self.partial_text = "第一句"
        self.endpoint_next = False
        self.reset_calls = 0
    def create_stream(self):
        return FakeStream()
    def is_ready(self, stream):
        return False
    def decode_stream(self, stream):
        pass
    def get_result(self, stream):
        return self.partial_text
    def is_endpoint(self, stream):
        return self.endpoint_next
    def reset(self, stream):
        self.reset_calls += 1
        stream.frames = 0

offline_seen_lengths = []
nonvad_engine = mod.VoiceEngine(auto_load=False)
nonvad_online = NonVadOnlineRec()
nonvad_engine.online_recognizer = nonvad_online
nonvad_engine.offline_recognizer = FakeOfflineRec(
    "zh",
    text_fn=lambda samples: (offline_seen_lengths.append(len(samples)), f"offline:{len(samples)}")[1],
)
nonvad_engine.start_session("nv1", "zh-CN", [])

voiced_4k = base64.b64encode(struct.pack("<4000h", *([4000] * 4000))).decode("ascii")
nonvad_online.endpoint_next = True
nonvad_engine.push_audio("nv1", voiced_4k)
assert len(nonvad_engine.sessions["nv1"]["fallback_samples"]) == 0
assert nonvad_online.reset_calls == 1

# Stop right after endpoint (no new speech) -> must NOT re-emit first utterance!
nonvad_online.endpoint_next = False
nonvad_engine.stop_session("nv1")
nv_finals = [e["text"] for e in events if e.get("event") == "final"]
assert nv_finals == ["第一句"], f"Unexpected non-VAD finals after endpoint+stop: {nv_finals}"
assert offline_seen_lengths == [], f"Stop should not decode cleared fallback_samples: {offline_seen_lengths}"

# Non-VAD endpoint followed by a brand-new utterance only decodes the new utterance on stop
events.clear()
nonvad_engine.start_session("nv2", "zh-CN", [])
nonvad_online.partial_text = "第一段"
nonvad_online.endpoint_next = True
nonvad_engine.push_audio("nv2", voiced_4k)
nonvad_online.endpoint_next = False
nonvad_online.partial_text = "第二段"
voiced_3k = base64.b64encode(struct.pack("<3000h", *([4000] * 3000))).decode("ascii")
nonvad_engine.push_audio("nv2", voiced_3k)
nonvad_engine.stop_session("nv2")
assert offline_seen_lengths == [3000], f"Expected only post-endpoint 3000 samples, got {offline_seen_lengths}"

# --- Case 3 (MAJOR #6b): VAD-active path does NOT reset online stream on is_endpoint ---
events.clear()

class VadSyncOnlineRec:
    def __init__(self):
        self.reset_calls = 0
        self.endpoint_checked = 0
    def create_stream(self):
        return FakeStream()
    def is_ready(self, stream):
        return False
    def decode_stream(self, stream):
        pass
    def get_result(self, stream):
        return "正在说话"
    def is_endpoint(self, stream):
        self.endpoint_checked += 1
        return True
    def reset(self, stream):
        self.reset_calls += 1

class DelayedVad:
    def __init__(self):
        self.segments = []
        self.window_calls = 0
    def accept_waveform(self, chunk):
        self.window_calls += 1
        if self.window_calls == 4:
            self.segments.append(type("Seg", (), {"samples": [0.2] * 6000})())
    def is_speech_detected(self):
        return self.window_calls < 4
    def empty(self):
        return len(self.segments) == 0
    @property
    def front(self):
        return self.segments[0]
    def pop(self):
        self.segments.pop(0)
    def flush(self):
        pass

vad_sync_online = VadSyncOnlineRec()
vad_sync_engine = mod.VoiceEngine(auto_load=False)
vad_sync_engine.sherpa = type(
    "FakeSherpaVad",
    (),
    {"VoiceActivityDetector": staticmethod(lambda cfg, buffer_size_in_seconds=60.0: DelayedVad())},
)()
vad_sync_engine.online_recognizer = vad_sync_online
vad_sync_engine.offline_recognizer = FakeOfflineRec("zh", text_fn=lambda s: "完整的一句话。")
vad_sync_engine.vad_config = type("Cfg", (), {"silero_vad": type("S", (), {"window_size": 512})()})()
vad_sync_engine.start_session("vs1", "zh-CN", [])

voiced_1024 = base64.b64encode(struct.pack("<1024h", *([4000] * 1024))).decode("ascii")
# First chunk (2 windows): VAD has NOT popped yet -> is_endpoint must NOT reset stream!
vad_sync_engine.push_audio("vs1", voiced_1024)
assert vad_sync_online.reset_calls == 0, f"Expected 0 resets before VAD pop, got {vad_sync_online.reset_calls}"
# Second chunk (2 more windows -> window 4 pops segment): reset happens ONLY after VAD pop!
vad_sync_engine.push_audio("vs1", voiced_1024)
assert vad_sync_online.reset_calls == 1, f"Expected 1 reset after VAD pop, got {vad_sync_online.reset_calls}"
vad_sync_engine.stop_session("vs1")

# --- Case 4 (MAJOR #6c): Multi-segment VAD batch in BOTH push_audio & stop_session ---
events.clear()

class MultiSegmentVad:
    def __init__(self):
        self.segments = []
        self.calls = 0
    def accept_waveform(self, chunk):
        self.calls += 1
        if self.calls == 2:
            # Two distinct voiced segments popped in a single push_audio batch (even identical text!)
            self.segments.append(type("Seg", (), {"samples": [0.25] * 8000})())
            self.segments.append(type("Seg", (), {"samples": [0.25] * 8000})())
    def is_speech_detected(self):
        return False
    def empty(self):
        return len(self.segments) == 0
    @property
    def front(self):
        return self.segments[0]
    def pop(self):
        self.segments.pop(0)
    def flush(self):
        # Two distinct voiced segments popped in a single stop_session flush batch!
        self.segments.append(type("Seg", (), {"samples": [0.25] * 8000})())
        self.segments.append(type("Seg", (), {"samples": [0.25] * 8000})())

seg_texts = iter(["好的。", "好的。", "明白。", "明白。"])
multi_engine = mod.VoiceEngine(auto_load=False)
multi_engine.sherpa = type(
    "FakeSherpaMulti",
    (),
    {"VoiceActivityDetector": staticmethod(lambda cfg, buffer_size_in_seconds=60.0: MultiSegmentVad())},
)()
multi_engine.online_recognizer = CrashOnHotwordsParaformer()
multi_engine.offline_recognizer = FakeOfflineRec("zh", text_fn=lambda s: next(seg_texts))
multi_engine.vad_config = type("Cfg", (), {"silero_vad": type("S", (), {"window_size": 512})()})()
multi_engine.start_session("ms1", "zh-CN", ["Ailora"])
multi_engine.push_audio("ms1", voiced_1024)
multi_engine.stop_session("ms1")

multi_finals = [e["text"] for e in events if e.get("event") == "final"]
assert multi_finals == ["好的。", "好的。", "明白。", "明白。"], f"Expected all 4 multi-segment finals, got {multi_finals}"

print(json.dumps({"ok": True, "sv_loads": sv_loads, "multi_finals": multi_finals}))
`;
    const out = execFileSync(py.bin, [...py.prefixArgs, '-B', '-c', pythonCheck], {
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
    });
    const parsed = JSON.parse(out.trim()) as {
      ok: boolean;
      sv_loads: string[];
      multi_finals: string[];
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.sv_loads).toEqual(['zh', 'en']);
    expect(parsed.multi_finals).toEqual(['好的。', '好的。', '明白。', '明白。']);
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
    const volcStartFrame = volcWs.sent.find(
      (f): f is Buffer => Buffer.isBuffer(f) && f[1] === 0x10,
    )!;
    const volcStartLen = volcStartFrame.readUInt32BE(4);
    const volcStartPayload = JSON.parse(
      gunzipSync(volcStartFrame.subarray(8, 8 + volcStartLen)).toString('utf8'),
    ) as {
      audio: Record<string, unknown>;
      request: Record<string, unknown>;
    };
    // Seed-ASR 2.0 /api/v3/sauc/bigmodel natively code-switches ZH/EN and rejects 2-letter audio.language
    expect(volcStartPayload.audio['language']).toBeUndefined();
    expect(volcStartPayload.audio['format']).toBe('pcm');
    expect(volcStartPayload.request['model_name']).toBe('bigmodel');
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
    expect(err401).toMatchObject({
      kind: 'voice.error',
      code: 'VOICE_CLOUD_AUTH_FAILED',
      recoverable: false,
    });

    const errUnavailable = await runWsExpectError('dash_task_failed', 'ws_err_503');
    expect(errUnavailable).toMatchObject({
      kind: 'voice.error',
      code: 'VOICE_CLOUD_UNAVAILABLE',
      recoverable: true,
    });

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

  it('marks non-recoverable voice startup errors as recoverable: false and transient errors as recoverable: true on /ws/voice', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-voice-recover-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const db = openAiloraDatabase({ dbPath: join(dir, 'ailora.db') });
    runMigrations(db);
    cleanups.push(() => db.close());

    const vault = new SealedVault(join(dir, 'vault', 'vault.enc'));
    vault.create('r'.repeat(64));

    const auth = new AuthAndPairingService(db);
    const invite = auth.createPairingInvite();
    const paired = auth.redeemPairingInvite({
      inviteId: invite.invite_id,
      oneTimeSecret: invite.one_time_secret,
      deviceName: 'WS Recoverable Check',
      platform: 'web',
      clientIp: '127.0.0.1',
    });

    let nextErrorCode: VoiceErrorCode = 'VOICE_DISABLED';
    const stubVoiceSvc = {
      getStatus: () => ({
        state: 'ready' as const,
        sidecar_alive: false,
        models_loaded: false,
        active_sessions: 0,
        max_sessions: 1,
        python_available: true,
        sherpa_available: true,
        custom_sidecar_configured: false,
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
      getStatusAsync: async () => stubVoiceSvc.getStatus(),
      updateConfig: () => ({ ...DEFAULT_VOICE_CONFIG }),
      startDownload: () => ({
        started: false,
        alreadyRunning: false,
        status: stubVoiceSvc.getStatus(),
      }),
      cancelDownload: () => ({ cancelled: false, status: stubVoiceSvc.getStatus() }),
      unload: async () => ({ unloaded: false, status: stubVoiceSvc.getStatus() }),
      openDictationSession: async () => {
        throw new AiloraError('ERR_INTERNAL', `Simulated ${nextErrorCode}`, {
          details: { voice_code: nextErrorCode },
        });
      },
      shutdown: async () => undefined,
    };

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
      voiceService: stubVoiceSvc,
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

    const cases: ReadonlyArray<{ code: VoiceErrorCode; recoverable: boolean }> = [
      { code: 'VOICE_DISABLED', recoverable: false },
      { code: 'VOICE_CLOUD_NOT_CONFIGURED', recoverable: false },
      { code: 'VOICE_CLOUD_AUTH_FAILED', recoverable: false },
      { code: 'VOICE_RUNTIME_MISSING', recoverable: false },
      { code: 'VOICE_MODELS_MISSING', recoverable: false },
      { code: 'VOICE_BUSY', recoverable: true },
      { code: 'VOICE_CLOUD_UNAVAILABLE', recoverable: true },
      { code: 'VOICE_SIDECAR_ERROR', recoverable: true },
    ];

    for (const tc of cases) {
      nextErrorCode = tc.code;
      const errFrame = await new Promise<VoiceWsServerFrame>((resolveWs, rejectWs) => {
        const client = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/voice`, {
          headers: {
            authorization: `Bearer ${paired.deviceToken}`,
            origin: `http://127.0.0.1:${addr.port}`,
          },
        });
        client.once('error', rejectWs);
        client.once('open', () => {
          client.send(
            JSON.stringify({ type: 'start', session_id: `sid_${tc.code}`, lang: 'zh-CN' }),
          );
        });
        client.on('message', (raw) => {
          const frame = JSON.parse(raw.toString('utf8')) as VoiceWsServerFrame;
          if (frame.kind === 'voice.error') {
            client.close();
            resolveWs(frame);
          }
        });
      });
      expect(errFrame).toMatchObject({
        kind: 'voice.error',
        code: tc.code,
        recoverable: tc.recoverable,
      });
    }
  });
});
