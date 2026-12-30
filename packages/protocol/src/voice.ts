import { z } from 'zod';

/**
 * Shared voice input protocol contracts (ADR-0095 / ADR-0098 / ADR-0117).
 * Local-first two-pass streaming ASR + explicit opt-in cloud streaming ASR + bounded LLM
 * post-correction; zero silent cloud fallback and Vault-only credential custody.
 */

export const VOICE_SAMPLE_RATE = 16_000;
export const VOICE_MAX_PCM_FRAME_BYTES = 64 * 1024;
export const VOICE_MAX_UTTERANCE_SECONDS = 120;
export const VOICE_MAX_HOTWORDS = 100;
export const VOICE_MAX_HOTWORD_LEN = 48;
export const VOICE_POST_CORRECTION_TIMEOUT_MS = 3_500;
export const VOICE_POST_CORRECTION_MAX_EDIT_RATIO = 0.35;
export const VOICE_MAX_AUTO_CONTEXT_HOTWORDS = 24;

/**
 * Curated compact general tech & AI glossary for optional Pass-3 voice proofreading (ADR-0098 / ADR-0117).
 * Intentionally concise to stay well under short-prompt limits and avoid ASR/LLM drift.
 */
export const DEFAULT_BUILTIN_VOICE_HOTWORDS: readonly string[] = [
  'Ailora',
  'GitHub',
  'Docker',
  'Cloudflare',
  'Tailscale',
  'TypeScript',
  'JavaScript',
  'Python',
  'Three.js',
  'React',
  'Node.js',
  'Vite',
  'SQLite',
  'Linux',
  'SSH',
  'VPS',
  'API',
  'MCP',
  'ACP',
  'JSON',
  'HTML',
  'CSS',
  'WebSocket',
  'Markdown',
  'Playwright',
  'Prompt',
  'Agent',
  'Claude',
  'Gemini',
  'OpenAI',
  'DeepSeek',
  'Codex',
  'Whisper',
  'SenseVoice',
  'Paraformer',
  'Kubernetes',
  'CLI',
  'AGY',
  'AGY CLI',
  'Claude Code',
  'Codex CLI',
  'FunASR',
  'DashScope',
  'Volcengine',
  'Seed-ASR',
  'OAuth',
  'Webhook',
  'Vercel',
  'Tailwind',
  'Vitest',
];

export const VOICE_VOLCENGINE_CRED_HANDLE = 'cred://model_voice_volcengine' as const;
export const VOICE_DASHSCOPE_CRED_HANDLE = 'cred://model_voice_dashscope' as const;

export const VoiceVolcengineCredHandleSchema = z.literal(VOICE_VOLCENGINE_CRED_HANDLE);
export const VoiceDashscopeCredHandleSchema = z.literal(VOICE_DASHSCOPE_CRED_HANDLE);

export const VoiceProviderSchema = z.enum(['local', 'volcengine_asr', 'dashscope_asr']);
export type VoiceProvider = z.infer<typeof VoiceProviderSchema>;

export const VoiceDashscopeModelSchema = z.enum(['qwen3-asr-flash-realtime', 'fun-asr-realtime']);
export type VoiceDashscopeModel = z.infer<typeof VoiceDashscopeModelSchema>;

/**
 * Returns true if `value` contains any ASCII C0/C1 control character, Unicode line/paragraph
 * separator, or bidirectional override control character.
 */
export function hasForbiddenVoiceControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029 ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      return true;
    }
  }
  return false;
}

const VOICE_CLOUD_FIELD_CONTROL_CHAR_MESSAGE =
  'Voice cloud fields must not contain control or bidi characters';

const voiceCloudConfigField = (maxLen: number) =>
  z
    .string()
    .refine((v) => !hasForbiddenVoiceControlChar(v), {
      message: VOICE_CLOUD_FIELD_CONTROL_CHAR_MESSAGE,
    })
    .pipe(z.string().trim().min(1).max(maxLen));

const voiceCloudPatchField = (maxLen: number) =>
  z
    .string()
    .refine((v) => !hasForbiddenVoiceControlChar(v), {
      message: VOICE_CLOUD_FIELD_CONTROL_CHAR_MESSAGE,
    })
    .pipe(z.string().trim().max(maxLen));

export const VoiceVolcengineConfigSchema = z
  .object({
    app_id: voiceCloudConfigField(128).optional(),
    access_token_cred: VoiceVolcengineCredHandleSchema.optional(),
    resource_id: voiceCloudConfigField(128).optional(),
    cluster: voiceCloudConfigField(128).optional(),
  })
  .strict();
export type VoiceVolcengineConfig = z.infer<typeof VoiceVolcengineConfigSchema>;

export const VoiceDashscopeConfigSchema = z
  .object({
    api_key_cred: VoiceDashscopeCredHandleSchema.optional(),
    model: VoiceDashscopeModelSchema.optional(),
    workspace_id: voiceCloudConfigField(128).optional(),
  })
  .strict();
export type VoiceDashscopeConfig = z.infer<typeof VoiceDashscopeConfigSchema>;

export const VoiceVolcenginePatchSchema = z
  .object({
    app_id: voiceCloudPatchField(128).optional(),
    access_token: voiceCloudPatchField(512).optional(),
    resource_id: voiceCloudPatchField(128).optional(),
    cluster: voiceCloudPatchField(128).optional(),
    clear_secret: z.boolean().optional(),
  })
  .strict();
export type VoiceVolcenginePatch = z.infer<typeof VoiceVolcenginePatchSchema>;

export const VoiceDashscopePatchSchema = z
  .object({
    api_key: voiceCloudPatchField(512).optional(),
    model: VoiceDashscopeModelSchema.optional(),
    workspace_id: voiceCloudPatchField(128).optional(),
    clear_secret: z.boolean().optional(),
  })
  .strict();
export type VoiceDashscopePatch = z.infer<typeof VoiceDashscopePatchSchema>;

export const VoiceCloudProviderStatusSchema = z
  .object({
    volcengine_asr: z
      .object({
        configured: z.boolean(),
        app_id: z.string().nullable(),
        resource_id: z.string(),
      })
      .strict(),
    dashscope_asr: z
      .object({
        configured: z.boolean(),
        model: VoiceDashscopeModelSchema,
        workspace_id: z.string().nullable(),
      })
      .strict(),
  })
  .strict();
export type VoiceCloudProviderStatus = z.infer<typeof VoiceCloudProviderStatusSchema>;

export const VoiceMirrorSourceSchema = z.enum(['modelscope', 'huggingface']);
export type VoiceMirrorSource = z.infer<typeof VoiceMirrorSourceSchema>;

export const VoiceInputModeSchema = z.enum(['toggle', 'hold']);
export type VoiceInputMode = z.infer<typeof VoiceInputModeSchema>;

export const VoiceRuntimeStateSchema = z.enum([
  'disabled',
  'runtime_missing',
  'models_missing',
  'downloading',
  'ready',
  'running',
  'error',
]);
export type VoiceRuntimeState = z.infer<typeof VoiceRuntimeStateSchema>;

export const VoiceModelBundleIdSchema = z.enum([
  'silero-vad',
  'paraformer-zh-streaming',
  'sensevoice-small',
]);
export type VoiceModelBundleId = z.infer<typeof VoiceModelBundleIdSchema>;

export const VoiceHotwordSchema = z
  .string()
  .trim()
  .min(1)
  .max(VOICE_MAX_HOTWORD_LEN)
  .refine((value) => !hasForbiddenVoiceControlChar(value), {
    message: 'Hotwords must be single-line strings without control or bidi characters',
  });

export const VoiceConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    provider: VoiceProviderSchema.default('local'),
    mirror: VoiceMirrorSourceSchema.default('modelscope'),
    idle_unload_minutes: z.number().int().min(1).max(60).default(10),
    post_correction_enabled: z.boolean().default(true),
    use_builtin_hotwords: z.boolean().default(true),
    auto_context_hotwords: z.boolean().default(true),
    hotwords: z.array(VoiceHotwordSchema).max(VOICE_MAX_HOTWORDS).default([]),
    input_mode: VoiceInputModeSchema.default('toggle'),
    cloud_volcengine: VoiceVolcengineConfigSchema.optional(),
    cloud_dashscope: VoiceDashscopeConfigSchema.optional(),
  })
  .strict();
export type VoiceConfig = z.infer<typeof VoiceConfigSchema>;

export const DEFAULT_VOICE_CONFIG: VoiceConfig = {
  enabled: true,
  provider: 'local',
  mirror: 'modelscope',
  idle_unload_minutes: 10,
  post_correction_enabled: true,
  use_builtin_hotwords: true,
  auto_context_hotwords: true,
  hotwords: [],
  input_mode: 'toggle',
};

export const VoiceConfigPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    provider: VoiceProviderSchema.optional(),
    mirror: VoiceMirrorSourceSchema.optional(),
    idle_unload_minutes: z.number().int().min(1).max(60).optional(),
    post_correction_enabled: z.boolean().optional(),
    use_builtin_hotwords: z.boolean().optional(),
    auto_context_hotwords: z.boolean().optional(),
    hotwords: z.array(VoiceHotwordSchema).max(VOICE_MAX_HOTWORDS).optional(),
    input_mode: VoiceInputModeSchema.optional(),
    cloud_volcengine: VoiceVolcenginePatchSchema.optional(),
    cloud_dashscope: VoiceDashscopePatchSchema.optional(),
  })
  .strict();
export type VoiceConfigPatch = z.infer<typeof VoiceConfigPatchSchema>;

export const VoiceModelBundleStatusSchema = z
  .object({
    id: VoiceModelBundleIdSchema,
    role: z.enum(['vad', 'streaming_draft', 'final_asr']),
    label: z.string(),
    size_mb: z.number().nonnegative(),
    required: z.boolean(),
    installed: z.boolean(),
    installed_sha256: z.string().nullable(),
    installed_at: z.string().nullable(),
  })
  .strict();
export type VoiceModelBundleStatus = z.infer<typeof VoiceModelBundleStatusSchema>;

export const VoiceDownloadProgressSchema = z
  .object({
    active: z.boolean(),
    bundle_id: VoiceModelBundleIdSchema.nullable(),
    mirror: VoiceMirrorSourceSchema.nullable(),
    percent: z.number().min(0).max(100),
    bytes_downloaded: z.number().int().nonnegative(),
    bytes_total: z.number().int().nonnegative().nullable(),
    error: z.string().nullable(),
  })
  .strict();
export type VoiceDownloadProgress = z.infer<typeof VoiceDownloadProgressSchema>;

export const VoiceStatusPayloadSchema = z
  .object({
    state: VoiceRuntimeStateSchema,
    sidecar_alive: z.boolean(),
    models_loaded: z.boolean(),
    active_sessions: z.number().int().nonnegative(),
    max_sessions: z.number().int().positive(),
    python_available: z.boolean(),
    sherpa_available: z.boolean(),
    custom_sidecar_configured: z.boolean(),
    detail: z.string().nullable(),
    config: VoiceConfigSchema,
    models: z.array(VoiceModelBundleStatusSchema),
    download: VoiceDownloadProgressSchema,
    cloud: VoiceCloudProviderStatusSchema.default((): VoiceCloudProviderStatus => ({
      volcengine_asr: {
        configured: false,
        app_id: null,
        resource_id: 'volc.seedasr.sauc.duration',
      },
      dashscope_asr: {
        configured: false,
        model: 'qwen3-asr-flash-realtime',
        workspace_id: null,
      },
    })),
  })
  .strict();
export type VoiceStatusPayload = z.infer<typeof VoiceStatusPayloadSchema>;

export const VoiceDownloadRequestSchema = z
  .object({
    mirror: VoiceMirrorSourceSchema.optional(),
    bundle_ids: z.array(VoiceModelBundleIdSchema).min(1).max(3).optional(),
  })
  .strict();
export type VoiceDownloadRequest = z.infer<typeof VoiceDownloadRequestSchema>;

// Client -> Server JSON control frames on /ws/voice (binary frames carry raw Int16LE 16 kHz mono PCM)
export const VoiceWsClientFrameSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('start'),
      session_id: z.string().min(1).max(64),
      lang: z.string().min(2).max(16).optional(),
      sample_rate: z.literal(VOICE_SAMPLE_RATE).default(VOICE_SAMPLE_RATE),
      thread_id: z.string().min(1).max(128).optional(),
      hotwords: z.array(VoiceHotwordSchema).max(VOICE_MAX_HOTWORDS).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('stop'),
      session_id: z.string().min(1).max(64),
    })
    .strict(),
  z
    .object({
      type: z.literal('cancel'),
      session_id: z.string().min(1).max(64),
    })
    .strict(),
  z
    .object({
      type: z.literal('ping'),
      ts: z.number().int().nonnegative().optional(),
    })
    .strict(),
]);
export type VoiceWsClientFrame = z.infer<typeof VoiceWsClientFrameSchema>;

export const VoiceErrorCodeSchema = z.enum([
  'VOICE_DISABLED',
  'VOICE_RUNTIME_MISSING',
  'VOICE_MODELS_MISSING',
  'VOICE_BUSY',
  'VOICE_INVALID_FRAME',
  'VOICE_FRAME_TOO_LARGE',
  'VOICE_DURATION_LIMIT',
  'VOICE_SIDECAR_ERROR',
  'VOICE_CLOUD_NOT_CONFIGURED',
  'VOICE_CLOUD_AUTH_FAILED',
  'VOICE_CLOUD_UNAVAILABLE',
]);
export type VoiceErrorCode = z.infer<typeof VoiceErrorCodeSchema>;

// Server -> Client JSON frames on /ws/voice
export const VoiceWsServerFrameSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('voice.ready'),
      session_id: z.string().min(1),
      sample_rate: z.literal(VOICE_SAMPLE_RATE),
      pass1: z.boolean(),
      pass2: z.boolean(),
      post_correction: z.boolean(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('voice.vad'),
      session_id: z.string().min(1),
      speaking: z.boolean(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('voice.partial'),
      session_id: z.string().min(1),
      utterance_id: z.string().min(1),
      text: z.string(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('voice.final'),
      session_id: z.string().min(1),
      utterance_id: z.string().min(1),
      text: z.string(),
      polishing: z.boolean(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('voice.corrected'),
      session_id: z.string().min(1),
      utterance_id: z.string().min(1),
      text: z.string(),
      applied: z.boolean(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('voice.ended'),
      session_id: z.string().min(1),
      reason: z.enum(['stopped', 'cancelled', 'timeout', 'idle']),
    })
    .strict(),
  z
    .object({
      kind: z.literal('voice.error'),
      session_id: z.string().optional(),
      code: VoiceErrorCodeSchema,
      message: z.string(),
      recoverable: z.boolean(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('voice.pong'),
      ts: z.number().int().nonnegative(),
    })
    .strict(),
]);
export type VoiceWsServerFrame = z.infer<typeof VoiceWsServerFrameSchema>;

function tokenizeForEditDistance(text: string): string[] {
  const tokens: string[] = [];
  const trimmed = text.trim();
  const re = /[A-Za-z0-9]+|[\s\S]/gu;
  let match: RegExpExecArray | null;
  while ((match = re.exec(trimmed)) !== null) {
    tokens.push(match[0].toLowerCase());
  }
  return tokens;
}

/**
 * Computes normalized Levenshtein edit distance in `[0, 1]` over trimmed text,
 * treating each contiguous Latin/digit word as 1 token alongside each CJK/other grapheme
 * so bilingual hotword substitutions (e.g. "爱洛拉" -> "Ailora") measure fairly.
 * Swaps inputs internally so working memory is strictly O(min(m, n)).
 */
export function computeNormalizedEditDistance(a: string, b: string): number {
  let left = tokenizeForEditDistance(a);
  let right = tokenizeForEditDistance(b);
  if (left.length < right.length) {
    const tmp = left;
    left = right;
    right = tmp;
  }
  const m = left.length;
  const n = right.length;
  if (m === 0 && n === 0) return 0;
  if (m === 0 || n === 0) return 1;
  // Two-row DP keeps memory strictly O(min(m, n)) because n <= m.
  const prev = new Uint32Array(n + 1);
  const curr = new Uint32Array(n + 1);
  for (let j = 0; j <= n; j += 1) prev[j] = j;
  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    const tokA = left[i - 1];
    for (let j = 1; j <= n; j += 1) {
      const cost = tokA === right[j - 1] ? 0 : 1;
      const del = prev[j]! + 1;
      const ins = curr[j - 1]! + 1;
      const sub = prev[j - 1]! + cost;
      curr[j] = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub;
    }
    prev.set(curr);
  }
  return prev[n]! / Math.max(m, n);
}

const MAX_EDIT_DISTANCE_TOKENS = 2_000;
const MAX_EDIT_DISTANCE_CELLS = 2_000_000;

function containsHotwordCaseInsensitive(text: string, hotword: string): boolean {
  const hw = hotword.trim();
  if (!hw) return false;
  const escaped = hw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const prefix = /^[A-Za-z0-9]/.test(hw) ? '(?<![A-Za-z0-9])' : '';
  const suffix = /[A-Za-z0-9]$/.test(hw) ? '(?![A-Za-z0-9])' : '';
  return new RegExp(`${prefix}${escaped}${suffix}`, 'i').test(text);
}

export interface VoiceCorrectionGuardOptions {
  readonly maxEditRatio?: number | undefined;
  readonly hotwords?: readonly string[] | undefined;
}

/**
 * Deterministic safety guard for Pass-3 voice post-correction (ADR-0095 / ADR-0117).
 * Accepts light punctuation/homophone/filler/hotword cleanup while rejecting empty outputs,
 * multi-paragraph expansions, conversational answers, or over-rewrites whose edit distance
 * exceeds the length-adaptive and hotword-aware ceiling. Fails closed before quadratic DP on
 * oversized strings.
 */
export function shouldAcceptVoiceCorrection(
  original: string,
  candidate: string,
  maxEditRatioOrOptions?: number | VoiceCorrectionGuardOptions,
): boolean {
  const configuredRatio =
    typeof maxEditRatioOrOptions === 'number'
      ? maxEditRatioOrOptions
      : (maxEditRatioOrOptions?.maxEditRatio ?? VOICE_POST_CORRECTION_MAX_EDIT_RATIO);
  const hotwords =
    typeof maxEditRatioOrOptions === 'object' && maxEditRatioOrOptions !== null
      ? maxEditRatioOrOptions.hotwords
      : undefined;

  const orig = original.trim();
  const cand = candidate.trim();
  if (!orig || !cand) return false;
  // Reject multi-line commentary / markdown explanations when original was single-line speech.
  if (!orig.includes('\n') && cand.includes('\n')) return false;
  if (cand === orig) return true;

  // Reject total character explosion BEFORE running O(m*n) edit distance.
  const totalOrig = Array.from(orig).length;
  const totalCand = Array.from(cand).length;
  if (totalCand > Math.max(totalOrig * 1.6 + 8, 24)) return false;

  // Strip common punctuation/spaces for content comparison so adding missing CJK/EN punctuation
  // on short utterances is never falsely rejected while semantic rewrites still get caught.
  const stripPunct = (s: string) =>
    s.replace(/[\s，。！？、；：""''（）《》【】,.!?;:'"()[\]-]/g, '');
  const origCore = stripPunct(orig);
  const candCore = stripPunct(cand);
  if (!candCore) return false;

  const coreTokensOrig = tokenizeForEditDistance(origCore).length;
  const coreTokensCand = tokenizeForEditDistance(candCore).length;
  if (
    Math.max(coreTokensOrig, coreTokensCand) > MAX_EDIT_DISTANCE_TOKENS ||
    coreTokensOrig * coreTokensCand > MAX_EDIT_DISTANCE_CELLS
  ) {
    return false;
  }

  const baseRatio =
    coreTokensOrig <= 4
      ? Math.max(configuredRatio, 0.68)
      : coreTokensOrig <= 8
        ? Math.max(configuredRatio, 0.52)
        : configuredRatio;

  const introducedHotword =
    Array.isArray(hotwords) &&
    hotwords.some((raw) => {
      const hw = raw.trim();
      if (!hw) return false;
      return containsHotwordCaseInsensitive(cand, hw) && !containsHotwordCaseInsensitive(orig, hw);
    });

  const effectiveRatio = introducedHotword ? Math.min(0.75, baseRatio + 0.15) : baseRatio;
  const maxLengthDrift = introducedHotword ? effectiveRatio + 0.15 : effectiveRatio + 0.1;

  if (coreTokensOrig > 0) {
    const lengthDrift = Math.abs(coreTokensCand - coreTokensOrig) / Math.max(coreTokensOrig, 4);
    if (lengthDrift > maxLengthDrift) return false;
  }

  const coreRatio = computeNormalizedEditDistance(origCore, candCore);
  if (coreRatio > effectiveRatio) return false;

  return true;
}

const CONTEXT_HOTWORD_STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'this',
  'that',
  'from',
  'have',
  'will',
  'your',
  'into',
  'about',
  'what',
  'when',
  'where',
  'which',
  'there',
  'their',
  'they',
  'been',
  'were',
  'then',
  'than',
  'also',
  'just',
  'more',
  'some',
  'only',
  'very',
  'make',
  'like',
  'need',
  'want',
  'done',
  'true',
  'false',
  'null',
  'undefined',
  'none',
  'http',
  'https',
  'localhost',
  'example',
  'com',
  'org',
  'net',
  'please',
  'hello',
  'thanks',
  'thank',
  'sorry',
  'remember',
  'today',
  'tomorrow',
  'yesterday',
  'note',
  'summary',
  'result',
  'error',
  'warning',
  'update',
  'check',
  'okay',
  'yes',
  'now',
  'here',
  'next',
  'first',
  'second',
  'third',
  'user',
  'assistant',
  'system',
  'message',
  'meeting',
  'password',
  'secret',
  'token',
]);

const GENERIC_THREAD_TITLES = new Set(['案头', '主线', 'desk', 'main', 'untitled']);

const SECRET_PREFIX_TOKEN_RE =
  /^(?:sk-|sk_|pk_|rk_|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|glpat-|xox[baprs]-|aiza|akia|asia|ya29\.|eyj[a-z0-9_-]{4,}|hf_|npm_|pypi-|cred:\/\/)/i;

const INTERNAL_ID_TOKEN_RE =
  /^(?:run|msg|thr|thread|tsk|task|clm|apr|approval|chk|bnd|goal|gol|dev|evt|plg|mcp|vs|req|brd|lib|inv|tr)_[a-z0-9_-]{2,}$/i;

const UUID_TOKEN_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const LONG_HEX_RE = /^[0-9a-f]{12,}$/i;

const FORBIDDEN_HOTWORD_MARKUP_RE = /[<>`:=/\\]/;

function looksHighEntropySecret(clean: string): boolean {
  if (LONG_HEX_RE.test(clean)) return true;
  if (clean.length >= 24 && /^[A-Za-z0-9+/_-]+={0,2}$/.test(clean)) return true;
  if (clean.length >= 16 && /^[A-Za-z0-9_-]+$/.test(clean)) {
    const digits = (clean.match(/\d/g) ?? []).length;
    const uppers = (clean.match(/[A-Z]/g) ?? []).length;
    const lowers = (clean.match(/[a-z]/g) ?? []).length;
    if (digits >= 4 && uppers >= 2 && lowers >= 2) return true;
  }
  return false;
}

function isSafeContextHotword(raw: string): boolean {
  const clean = raw.trim();
  if (!clean || clean.length > VOICE_MAX_HOTWORD_LEN) return false;
  if (hasForbiddenVoiceControlChar(clean)) return false;
  if (FORBIDDEN_HOTWORD_MARKUP_RE.test(clean)) return false;
  if (SECRET_PREFIX_TOKEN_RE.test(clean)) return false;
  if (INTERNAL_ID_TOKEN_RE.test(clean) || UUID_TOKEN_RE.test(clean)) return false;
  if (looksHighEntropySecret(clean)) return false;
  if (/^\d+(?:\.\d+)*$/.test(clean)) return false;
  if (CONTEXT_HOTWORD_STOPWORDS.has(clean.toLowerCase())) return false;
  return true;
}

function stripSensitiveSubstrings(text: string): string {
  return (
    text
      // Strip any scheme URI (http/https/cred/postgres/redis/ssh/s3/etc.) including embedded credentials
      .replace(/\b[a-z][a-z0-9+.-]{1,15}:\/\/\S+/gi, ' ')
      // Strip full 3-part JWTs even when not preceded by Bearer
      .replace(/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g, ' ')
      // Strip full prefixed API keys / cloud tokens as whole non-whitespace spans
      .replace(
        /\b(?:sk-|sk_|pk_|rk_|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|glpat-|xox[baprs]-|AIza|AKIA|ASIA|ya29\.|hf_|npm_|pypi-)\S+/gi,
        ' ',
      )
      // Strip Authorization header values and explicit secret key=value assignments
      .replace(/\b(?:Bearer|Basic|Token)\s+\S+/gi, ' ')
      .replace(
        /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password|passwd|pwd|jwt|authorization)\s*[:=]\s*\S+/gi,
        ' ',
      )
      // Strip emails (including local/IP hosts)
      .replace(/\S+@\S+/g, ' ')
  );
}

function isValidTechnicalLatinToken(tok: string): boolean {
  if (tok.length < 2 || tok.length > 32) return false;
  if (!/^[A-Za-z][A-Za-z0-9._+-]*$/.test(tok)) return false;
  // Never promote plain all-lowercase English prose words
  if (/^[a-z]+$/.test(tok)) return false;
  // Accept uppercase acronyms / CamelCase / PascalCase / capitalized proper nouns / dotted/plus/version tech tokens
  return /[A-Z]/.test(tok) || /[.+]/.test(tok) || (/\d/.test(tok) && tok.length <= 12);
}

export interface ContextVoiceHotwordsInput {
  readonly companionName?: string | null | undefined;
  readonly threadTitle?: string | null | undefined;
  readonly installedCliNames?: readonly string[] | undefined;
  readonly appTitles?: readonly string[] | undefined;
  readonly recentTexts?: readonly string[] | undefined;
  readonly memoryTexts?: readonly string[] | undefined;
  readonly maxTerms?: number | undefined;
}

function isSafeCompactNamedHotword(raw: string): boolean {
  const clean = raw.trim();
  if (clean.length < 2 || clean.length > 24) return false;
  // Allow single ASCII spaces between words (e.g. "AGY CLI", "Claude Code", "Codex CLI"),
  // while rejecting tabs/non-space whitespace, repeated spaces, or sentence/address punctuation.
  if (/[^\S ]/.test(clean) || /\s{2,}/.test(clean)) return false;
  if (/[，。！？、；：,!?;@]/.test(clean)) return false;
  if (GENERIC_THREAD_TITLES.has(clean.toLowerCase())) return false;
  if (stripSensitiveSubstrings(clean).trim() !== clean) return false;
  if (!isSafeContextHotword(clean)) return false;
  for (const part of clean.split(' ')) {
    if (
      SECRET_PREFIX_TOKEN_RE.test(part) ||
      INTERNAL_ID_TOKEN_RE.test(part) ||
      UUID_TOKEN_RE.test(part) ||
      looksHighEntropySecret(part)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Deterministically extracts high-signal proper nouns, names, and technical terms from the
 * active companion profile, active conversation, installed CLI names, app titles, and
 * normal-sensitivity memory claims (ADR-0098 / ADR-0117).
 * Strips URIs, emails, JWTs, API keys, credential pairs, internal IDs, and high-entropy tokens
 * before tokenization so secrets are never promoted into voice hotwords.
 */
export function extractContextVoiceHotwords(input: ContextVoiceHotwordsInput): string[] {
  const limit = Math.max(0, Math.min(input.maxTerms ?? VOICE_MAX_AUTO_CONTEXT_HOTWORDS, 50));
  if (limit === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];

  const pushTerm = (candidate: string): boolean => {
    const clean = candidate.trim().replace(/^[,.;:!?()[\]{}"'`~]+|[,.;:!?()[\]{}"'`~]+$/g, '');
    if (!isSafeContextHotword(clean)) return false;
    const key = clean.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    out.push(clean);
    return out.length >= limit;
  };

  if (input.companionName) {
    const name = input.companionName.trim();
    if (name.length >= 1 && name.length <= 24 && !/[\s,.;:!?<>`=]/.test(name) && pushTerm(name)) {
      return out;
    }
  }

  if (input.threadTitle) {
    const title = input.threadTitle.trim();
    if (
      title.length >= 2 &&
      title.length <= 14 &&
      !GENERIC_THREAD_TITLES.has(title.toLowerCase()) &&
      !/[，。！？、；：.!?;:<>`=\s]/.test(title)
    ) {
      if (pushTerm(title)) return out;
    }
  }

  for (const rawName of [...(input.installedCliNames ?? []), ...(input.appTitles ?? [])]) {
    if (!rawName) continue;
    const clean = rawName.trim();
    if (!isSafeCompactNamedHotword(clean)) continue;
    if (pushTerm(clean)) return out;
  }

  const corpus = [...(input.memoryTexts ?? []), ...(input.recentTexts ?? [])];
  for (const rawText of corpus) {
    if (!rawText) continue;
    const safeText = stripSensitiveSubstrings(rawText);

    // 1. Explicitly bracketed compact CJK/mixed proper nouns (e.g. 「小萝」, 《三体》);
    //    reject multi-word sentences, markup, or control characters.
    const quotedRe = /[「『《【]([^「」『』《》【】\r\n]{2,12})[」』》】]/g;
    let qMatch: RegExpExecArray | null;
    while ((qMatch = quotedRe.exec(safeText)) !== null) {
      const inner = qMatch[1]?.trim() ?? '';
      if (!inner) continue;
      if (/[，。！？、；：,.!?;:<>`=/\\]/.test(inner)) continue;
      const hasCjk = /[\u4e00-\u9fff]/.test(inner);
      if (hasCjk) {
        if (!/\s/.test(inner) && pushTerm(inner)) return out;
      } else if (isValidTechnicalLatinToken(inner)) {
        if (pushTerm(inner)) return out;
      }
    }

    // 2. Whole non-whitespace/non-CJK tokens (never slice mid-token at hyphens/dots)
    const tokenRe = /[^\s\u4e00-\u9fff\u3000-\u303f\uff00-\uffef,，。！？；：()[\]{}"'<>`]+/g;
    let tMatch: RegExpExecArray | null;
    while ((tMatch = tokenRe.exec(safeText)) !== null) {
      const rawTok = tMatch[0];
      if (!rawTok) continue;
      const tok = rawTok.replace(/^[.;:!?~]+|[.;:!?~]+$/g, '');
      if (!isValidTechnicalLatinToken(tok)) continue;
      if (pushTerm(tok)) return out;
    }
  }

  return out;
}

/**
 * Merges voice proofreading hotword tiers in strict priority order:
 * 1) user personal hotwords -> 2) per-session hotwords -> 3) auto-extracted context hotwords
 * -> 4) optional built-in general tech glossary, deduplicated case-insensitively.
 */
export function mergeVoiceHotwords(input: {
  readonly personal?: readonly string[] | undefined;
  readonly session?: readonly string[] | undefined;
  readonly context?: readonly string[] | undefined;
  readonly includeBuiltin?: boolean | undefined;
  readonly maxHotwords?: number | undefined;
}): string[] {
  const cap = Math.max(0, Math.min(input.maxHotwords ?? VOICE_MAX_HOTWORDS, VOICE_MAX_HOTWORDS));
  if (cap === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  const sources: Array<readonly string[]> = [
    input.personal ?? [],
    input.session ?? [],
    input.context ?? [],
    input.includeBuiltin ? DEFAULT_BUILTIN_VOICE_HOTWORDS : [],
  ];
  for (const list of sources) {
    for (const raw of list) {
      const clean = raw.trim();
      if (!clean || clean.length > VOICE_MAX_HOTWORD_LEN || hasForbiddenVoiceControlChar(clean)) {
        continue;
      }
      const key = clean.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(clean);
      if (out.length >= cap) return out;
    }
  }
  return out;
}
