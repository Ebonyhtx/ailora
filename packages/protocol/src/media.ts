import { z } from 'zod';

/**
 * ADR-0123 Stage 0.2: Runtime multimodal capability vector projected from
 * `apps/server/src/llm/catalog.ts` (`InferredModelMeta.capabilities`) into `<workspace_snapshot>`
 * and adaptive `read` 5-modality dispatch. Zero hardcoded model names.
 */
export const ModelModalCapabilitiesSchema = z
  .object({
    vision: z.boolean(),
    pdf: z.boolean(),
    audio: z.boolean(),
    video: z.boolean(),
  })
  .strict();
export type ModelModalCapabilities = z.infer<typeof ModelModalCapabilitiesSchema>;

/** ADR-0123 Stage 0.2: Five adaptive modalities handled by the single unified `read` tool. */
export const READ_MODALITIES = ['text', 'pdf', 'image', 'audio', 'video'] as const;
export const ReadModalitySchema = z.enum(READ_MODALITIES);
export type ReadModality = z.infer<typeof ReadModalitySchema>;

/**
 * ADR-0124 WS1: One-time deterministic ingest resize ceiling for images encoded into model
 * observations (`multimodal-read.ts`). Original files on disk and in Collection are never mutated.
 */
export const READ_IMAGE_MAX_LONG_EDGE_PX = 1_568;

/**
 * ADR-0124 WS1: High-water inline binary/image ceilings across an active `AgentLoop` trajectory
 * to prevent provider HTTP 413 payload-too-large rejections while preserving Append-Only caching
 * below threshold.
 */
export const IN_LOOP_INLINE_MEDIA_MAX_BYTES = 16 * 1024 * 1024;
export const IN_LOOP_INLINE_IMAGE_MAX_COUNT = 32;

/**
 * Local-first audio transcription runtime bounds (`ffmpeg` + `<dataDir>/voice/venv` `sherpa-onnx`
 * with zero silent cloud fallback), backing adaptive `read` for audio/video files.
 */
export const TRANSCRIBE_AUDIO_MIN_SEGMENT_SECONDS = 5;
export const TRANSCRIBE_AUDIO_DEFAULT_SEGMENT_SECONDS = 60;
export const TRANSCRIBE_AUDIO_MAX_SEGMENT_SECONDS = 300;

export const TRANSCRIBE_AUDIO_MIN_MAX_DURATION_SECONDS = 10;
export const TRANSCRIBE_AUDIO_DEFAULT_MAX_DURATION_SECONDS = 1800;
export const TRANSCRIBE_AUDIO_MAX_DURATION_SECONDS = 3600;

export const TRANSCRIBE_AUDIO_MAX_INLINE_CHARS = 12_000;

export const TRANSCRIBE_AUDIO_LANGUAGE_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,15}$/;

export const TranscribeAudioSegmentSchema = z
  .object({
    start_sec: z.number().nonnegative(),
    end_sec: z.number().nonnegative(),
    text: z.string(),
  })
  .strict();
export type TranscribeAudioSegment = z.infer<typeof TranscribeAudioSegmentSchema>;

export const TranscribeAudioUnavailableReasonSchema = z.enum([
  'ffmpeg_missing',
  'asr_runtime_missing',
  'asr_models_missing',
  'voice_disabled',
  'no_audio_track',
]);
export type TranscribeAudioUnavailableReason = z.infer<
  typeof TranscribeAudioUnavailableReasonSchema
>;

export const TranscribeAudioResultSchema = z
  .object({
    ok: z.boolean(),
    unavailable: z.boolean().optional(),
    unavailable_reason: TranscribeAudioUnavailableReasonSchema.optional(),
    error_code: z.string().min(1).max(80).optional(),
    error: z.string().max(2000).optional(),
    path: z.string().max(1024).optional(),
    duration_sec: z.number().nonnegative().optional(),
    truncated_by_max_duration: z.boolean().optional(),
    language: z.string().max(32).optional(),
    engine: z.enum(['local_sherpa_onnx']).optional(),
    segments: z.array(TranscribeAudioSegmentSchema).optional(),
    transcript: z.string().optional(),
    spilled: z.boolean().optional(),
    output_path: z.string().max(1024).optional(),
  })
  .strict();
export type TranscribeAudioResult = z.infer<typeof TranscribeAudioResultSchema>;
