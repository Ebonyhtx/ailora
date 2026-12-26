import { z } from 'zod';

/**
 * Shared local voice input protocol contracts (ADR-0095).
 * Local-first two-pass streaming ASR + optional bounded LLM post-correction; zero silent cloud fallback.
 */

export const VOICE_SAMPLE_RATE = 16_000;
export const VOICE_MAX_PCM_FRAME_BYTES = 64 * 1024;
export const VOICE_MAX_UTTERANCE_SECONDS = 120;
export const VOICE_MAX_HOTWORDS = 100;
export const VOICE_MAX_HOTWORD_LEN = 48;
export const VOICE_POST_CORRECTION_TIMEOUT_MS = 1_500;
export const VOICE_POST_CORRECTION_MAX_EDIT_RATIO = 0.35;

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
  .refine((value) => !/[\r\n\0]/.test(value), {
    message: 'Hotwords must be single-line strings without control characters',
  });

export const VoiceConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    mirror: VoiceMirrorSourceSchema.default('modelscope'),
    idle_unload_minutes: z.number().int().min(1).max(60).default(10),
    post_correction_enabled: z.boolean().default(true),
    hotwords: z.array(VoiceHotwordSchema).max(VOICE_MAX_HOTWORDS).default([]),
    input_mode: VoiceInputModeSchema.default('toggle'),
  })
  .strict();
export type VoiceConfig = z.infer<typeof VoiceConfigSchema>;

export const DEFAULT_VOICE_CONFIG: VoiceConfig = {
  enabled: true,
  mirror: 'modelscope',
  idle_unload_minutes: 10,
  post_correction_enabled: true,
  hotwords: [],
  input_mode: 'toggle',
};

export const VoiceConfigPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    mirror: VoiceMirrorSourceSchema.optional(),
    idle_unload_minutes: z.number().int().min(1).max(60).optional(),
    post_correction_enabled: z.boolean().optional(),
    hotwords: z.array(VoiceHotwordSchema).max(VOICE_MAX_HOTWORDS).optional(),
    input_mode: VoiceInputModeSchema.optional(),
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

/**
 * Deterministic safety guard for Pass-3 voice post-correction (ADR-0095).
 * Accepts light punctuation/homophone/filler/hotword cleanup while rejecting empty outputs,
 * multi-paragraph expansions, conversational answers, or over-rewrites whose edit distance
 * exceeds the configured ratio. Fails closed before quadratic DP on oversized strings.
 */
export function shouldAcceptVoiceCorrection(
  original: string,
  candidate: string,
  maxEditRatio = VOICE_POST_CORRECTION_MAX_EDIT_RATIO,
): boolean {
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
  if (coreTokensOrig > 0) {
    const lengthDrift = Math.abs(coreTokensCand - coreTokensOrig) / Math.max(coreTokensOrig, 4);
    if (lengthDrift > maxEditRatio + 0.1) return false;
  }

  const coreRatio = computeNormalizedEditDistance(origCore, candCore);
  if (coreRatio > maxEditRatio) return false;

  return true;
}
