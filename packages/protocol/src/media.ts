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
 * Local-first audio transcription runtime bounds (`ffmpeg` + `<dataDir>/voice/venv` `sherpa-onnx`
 * with zero silent cloud fallback), backing adaptive `read` for audio/video files.
 * Legacy standalone `inspect_image` / `transcribe_audio` tool input schemas below are `@deprecated`
 * and kept temporarily only for `apps/server/src/worker/tools/media-tools.ts` until Stage 1 WS-B
 * migrates it to unified `read`.
 */

/** @deprecated ADR-0123 Stage 0.2: kept for `worker/tools/media-tools.ts` until WS-B migration to unified `read`. */
export const WORKER_INSPECT_IMAGE_MAX_BYTES = 20 * 1024 * 1024;

export const TRANSCRIBE_AUDIO_MIN_SEGMENT_SECONDS = 5;
export const TRANSCRIBE_AUDIO_DEFAULT_SEGMENT_SECONDS = 60;
export const TRANSCRIBE_AUDIO_MAX_SEGMENT_SECONDS = 300;

export const TRANSCRIBE_AUDIO_MIN_MAX_DURATION_SECONDS = 10;
export const TRANSCRIBE_AUDIO_DEFAULT_MAX_DURATION_SECONDS = 1800;
export const TRANSCRIBE_AUDIO_MAX_DURATION_SECONDS = 3600;

export const TRANSCRIBE_AUDIO_MAX_INLINE_CHARS = 12_000;

/**
 * @deprecated ADR-0123 Stage 0.2: replaced by unified `ReadInputSchema` (`read`). Kept only for
 * `apps/server/src/worker/tools/media-tools.ts` until Stage 1 WS-B removes legacy `inspect_image`.
 */
export const WorkerInspectImageInputSchema = z
  .object({
    path: z
      .string()
      .min(1)
      .max(512)
      .describe('Workspace-relative path to an image file (PNG, JPEG, WebP, or GIF).'),
    question: z
      .string()
      .min(1)
      .max(1000)
      .optional()
      .describe('Optional specific question, OCR extraction target, or detail focus.'),
  })
  .strict();
/** @deprecated ADR-0123 Stage 0.2: replaced by `ReadInput`. */
export type WorkerInspectImageInput = z.infer<typeof WorkerInspectImageInputSchema>;

export const TRANSCRIBE_AUDIO_LANGUAGE_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,15}$/;

/**
 * @deprecated ADR-0123 Stage 0.2: replaced by unified `ReadInputSchema` (`read` with
 * `start_sec`/`end_sec`). Kept only for `apps/server/src/worker/tools/media-tools.ts` until
 * Stage 1 WS-B removes legacy `transcribe_audio`.
 */
export const TranscribeAudioInputSchema = z
  .object({
    path: z.string().min(1).max(512).describe('Workspace-relative path to an audio or video file.'),
    language: z
      .string()
      .min(2)
      .max(16)
      .regex(
        TRANSCRIBE_AUDIO_LANGUAGE_RE,
        'Language hint must start with an alphanumeric character',
      )
      .optional()
      .describe('Optional language hint (e.g. "zh", "en", "auto").'),
    segment_seconds: z
      .number()
      .int()
      .min(TRANSCRIBE_AUDIO_MIN_SEGMENT_SECONDS)
      .max(TRANSCRIBE_AUDIO_MAX_SEGMENT_SECONDS)
      .default(TRANSCRIBE_AUDIO_DEFAULT_SEGMENT_SECONDS)
      .describe('Chunk duration in seconds for timestamped segmentation (5-300, default 60).'),
    max_duration_seconds: z
      .number()
      .int()
      .min(TRANSCRIBE_AUDIO_MIN_MAX_DURATION_SECONDS)
      .max(TRANSCRIBE_AUDIO_MAX_DURATION_SECONDS)
      .default(TRANSCRIBE_AUDIO_DEFAULT_MAX_DURATION_SECONDS)
      .describe('Maximum audio duration to transcribe in seconds (10-3600, default 1800).'),
    output_path: z
      .string()
      .min(1)
      .max(512)
      .optional()
      .describe('Optional workspace-relative file path to write the full timestamped transcript.'),
  })
  .strict();
export type TranscribeAudioInput = z.infer<typeof TranscribeAudioInputSchema>;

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
