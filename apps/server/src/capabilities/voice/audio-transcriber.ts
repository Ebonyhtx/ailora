import { execFile } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  TRANSCRIBE_AUDIO_DEFAULT_MAX_DURATION_SECONDS,
  TRANSCRIBE_AUDIO_DEFAULT_SEGMENT_SECONDS,
  TRANSCRIBE_AUDIO_LANGUAGE_RE,
  TRANSCRIBE_AUDIO_MAX_DURATION_SECONDS,
  TRANSCRIBE_AUDIO_MAX_SEGMENT_SECONDS,
  TRANSCRIBE_AUDIO_MIN_MAX_DURATION_SECONDS,
  TRANSCRIBE_AUDIO_MIN_SEGMENT_SECONDS,
  TranscribeAudioSegmentSchema,
  type TranscribeAudioSegment,
  type TranscribeAudioUnavailableReason,
} from '@ailora/protocol';
import { buildWorkerChildEnv } from '../../config/child-env.js';
import {
  probePythonAndSherpaAsync,
  type VoiceProbeExecFn,
  type VoiceRuntimeProbe,
} from './sidecar-manager.js';

const DEFAULT_TRANSCRIBE_TIMEOUT_MS = 10 * 60 * 1000;
const PROBE_TIMEOUT_MS = 15_000;
const MAX_SUBPROCESS_BUFFER_BYTES = 16 * 1024 * 1024;
const WAV_HEADER_BYTES = 44;
const PCM16_BYTES_PER_SECOND = 16_000 * 2;

export type LocalExecFileResult = {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly code?: string | number | null | undefined;
  readonly enoent?: boolean | undefined;
};

export type LocalExecFileFn = (
  bin: string,
  args: readonly string[],
  options: {
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMs: number;
    readonly abortSignal?: AbortSignal | undefined;
  },
) => Promise<LocalExecFileResult>;

export interface LocalTranscribeAudioRequest {
  readonly workspaceRootAbs: string;
  readonly relativePath: string;
  readonly language?: string | undefined;
  readonly segmentSeconds?: number | undefined;
  readonly maxDurationSeconds?: number | undefined;
  readonly abortSignal?: AbortSignal | undefined;
}

export interface LocalTranscribeAudioResponse {
  readonly ok: boolean;
  readonly unavailable?: boolean | undefined;
  readonly unavailable_reason?: TranscribeAudioUnavailableReason | undefined;
  readonly error_code?: string | undefined;
  readonly error?: string | undefined;
  readonly duration_sec?: number | undefined;
  readonly truncated_by_max_duration?: boolean | undefined;
  readonly language?: string | undefined;
  readonly engine?: 'local_sherpa_onnx' | undefined;
  readonly segments?: readonly TranscribeAudioSegment[] | undefined;
}

export interface AudioTranscriberLike {
  transcribe(request: LocalTranscribeAudioRequest): Promise<LocalTranscribeAudioResponse>;
}

export interface LocalAudioTranscriberOptions {
  readonly dataDir: string;
  readonly pythonBin?: string | undefined;
  readonly ffmpegBin?: string | undefined;
  readonly ffprobeBin?: string | undefined;
  readonly sidecarScriptPath?: string | undefined;
  readonly isVoiceEnabled?: (() => boolean) | undefined;
  readonly execFileFn?: LocalExecFileFn | undefined;
  readonly probeRuntimeFn?: (() => Promise<VoiceRuntimeProbe>) | undefined;
  readonly probeExecOverride?: VoiceProbeExecFn | undefined;
  readonly timeoutMs?: number | undefined;
}

export type InstalledLocalAsrModel = 'sensevoice-small' | 'paraformer-zh-streaming';

export function resolveVoiceSidecarScriptPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '../../scripts/voice-sidecar.py'),
    resolve(here, '../../../scripts/voice-sidecar.py'),
    resolve(here, '../../../../scripts/voice-sidecar.py'),
    resolve(process.cwd(), 'apps/server/scripts/voice-sidecar.py'),
    resolve(process.cwd(), 'scripts/voice-sidecar.py'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0]!;
}

function isNonEmptyRegularFile(filePath: string): boolean {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    return st.size > 0;
  } catch {
    return false;
  }
}

/**
 * Checks `<dataDir>/voice/models/` for installed local offline ASR weights.
 * Prefers `sensevoice-small` (multilingual offline punctuation/ITN) and falls back to
 * `paraformer-zh-streaming` when only Paraformer weights are present.
 */
export function findInstalledLocalAsrModel(modelsDir: string): InstalledLocalAsrModel | null {
  const svDir = join(modelsDir, 'sensevoice-small');
  if (
    isNonEmptyRegularFile(join(svDir, 'model.int8.onnx')) &&
    isNonEmptyRegularFile(join(svDir, 'tokens.txt'))
  ) {
    return 'sensevoice-small';
  }
  const pfDir = join(modelsDir, 'paraformer-zh-streaming');
  if (
    isNonEmptyRegularFile(join(pfDir, 'encoder.int8.onnx')) &&
    isNonEmptyRegularFile(join(pfDir, 'decoder.int8.onnx')) &&
    isNonEmptyRegularFile(join(pfDir, 'tokens.txt'))
  ) {
    return 'paraformer-zh-streaming';
  }
  return null;
}

function isPyLauncherBin(bin: string): boolean {
  const base = bin.trim().replaceAll('\\', '/').split('/').pop()?.toLowerCase() ?? '';
  return base === 'py' || base === 'py.exe';
}

function defaultExecFile(
  bin: string,
  args: readonly string[],
  options: {
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMs: number;
    readonly abortSignal?: AbortSignal | undefined;
  },
): Promise<LocalExecFileResult> {
  return new Promise((resolveExec) => {
    execFile(
      bin,
      [...args],
      {
        env: options.env,
        timeout: options.timeoutMs,
        maxBuffer: MAX_SUBPROCESS_BUFFER_BYTES,
        encoding: 'utf8',
        windowsHide: true,
        ...(options.abortSignal ? { signal: options.abortSignal } : {}),
      },
      (err, stdout, stderr) => {
        const out = typeof stdout === 'string' ? stdout : '';
        const errText = typeof stderr === 'string' ? stderr : '';
        if (!err) {
          resolveExec({ ok: true, stdout: out, stderr: errText });
          return;
        }
        const errCode = (err as NodeJS.ErrnoException).code;
        resolveExec({
          ok: false,
          stdout: out,
          stderr: errText || err.message,
          code: errCode,
          enoent: errCode === 'ENOENT',
        });
      },
    );
  });
}

function resolveContainedInputFile(
  workspaceRootAbs: string,
  relativePath: string,
):
  | { readonly ok: true; readonly absPath: string; readonly workspaceReal: string }
  | { readonly ok: false; readonly error_code: string; readonly error: string } {
  const root = resolve(workspaceRootAbs);
  let rootLstat;
  try {
    rootLstat = lstatSync(root);
  } catch {
    return {
      ok: false,
      error_code: 'ERR_PATH_VIOLATION',
      error: 'Workspace root directory is unavailable.',
    };
  }
  if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    return {
      ok: false,
      error_code: 'ERR_PATH_VIOLATION',
      error: 'Workspace root must be a real directory.',
    };
  }
  const cleaned = relativePath.replace(/\\/g, '/').trim();
  if (!cleaned || cleaned.includes('\0')) {
    return {
      ok: false,
      error_code: 'ERR_PATH_VIOLATION',
      error: 'Media file path is invalid.',
    };
  }
  if (isAbsolute(relativePath) || cleaned.startsWith('/') || /^[a-zA-Z]:/.test(cleaned)) {
    return {
      ok: false,
      error_code: 'ERR_PATH_VIOLATION',
      error: 'Media file path must be workspace-relative.',
    };
  }
  const segments = cleaned.split('/').filter((seg) => seg.length > 0);
  if (segments.length === 0 || segments.some((seg) => seg === '.' || seg === '..')) {
    return {
      ok: false,
      error_code: 'ERR_PATH_VIOLATION',
      error: 'Media file path must not traverse outside the workspace.',
    };
  }
  const workspaceReal = realpathSync(root);
  let cursor = root;
  for (let i = 0; i < segments.length; i += 1) {
    cursor = join(cursor, segments[i]!);
    let st;
    try {
      st = lstatSync(cursor);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return {
          ok: false,
          error_code: 'ERR_NOT_FOUND',
          error: `Media file "${cleaned}" not found in workspace.`,
        };
      }
      return {
        ok: false,
        error_code: 'ERR_PATH_VIOLATION',
        error: 'Media file path could not be inspected safely.',
      };
    }
    if (st.isSymbolicLink()) {
      return {
        ok: false,
        error_code: 'ERR_PATH_VIOLATION',
        error: 'Symbolic links are not allowed for workspace media transcription.',
      };
    }
    const isLast = i === segments.length - 1;
    if (isLast) {
      if (!st.isFile()) {
        return {
          ok: false,
          error_code: 'ERR_VALIDATION',
          error: 'Target media path is not a regular file.',
        };
      }
      if (st.size <= 0) {
        return {
          ok: false,
          error_code: 'ERR_VALIDATION',
          error: 'Target media file is empty.',
        };
      }
    } else if (!st.isDirectory()) {
      return {
        ok: false,
        error_code: 'ERR_NOT_FOUND',
        error: `Media file "${cleaned}" not found in workspace.`,
      };
    }
  }
  const targetReal = realpathSync(cursor);
  const rel = relative(workspaceReal, targetReal);
  if (
    !rel ||
    rel === '.' ||
    isAbsolute(rel) ||
    rel.split(/[\\/]+/).includes('..') ||
    (targetReal !== workspaceReal && !targetReal.startsWith(workspaceReal + sep))
  ) {
    return {
      ok: false,
      error_code: 'ERR_PATH_VIOLATION',
      error: 'Media file path escapes the current workspace.',
    };
  }
  return { ok: true, absPath: cursor, workspaceReal };
}

function parseFfprobeJson(stdout: string): {
  readonly hasAudioStream: boolean | null;
  readonly durationSec: number | null;
} {
  try {
    const parsed = JSON.parse(stdout) as {
      readonly streams?: readonly {
        readonly codec_type?: unknown;
        readonly duration?: unknown;
      }[];
      readonly format?: { readonly duration?: unknown };
    };
    const streams = Array.isArray(parsed.streams) ? parsed.streams : null;
    const hasAudioStream =
      streams === null
        ? null
        : streams.some((stream) => String(stream?.codec_type ?? '').toLowerCase() === 'audio');
    const audioDurationRaw = streams?.find(
      (stream) => String(stream?.codec_type ?? '').toLowerCase() === 'audio',
    )?.duration;
    const formatDurationRaw = parsed.format?.duration;
    const parsedDur = Number.parseFloat(String(formatDurationRaw ?? audioDurationRaw ?? ''));
    const durationSec = Number.isFinite(parsedDur) && parsedDur >= 0 ? parsedDur : null;
    return { hasAudioStream, durationSec };
  } catch {
    return { hasAudioStream: null, durationSec: null };
  }
}

function looksLikeNoAudioTrackStderr(stderr: string): boolean {
  return /(?:does not contain any stream|matches no streams|no audio stream|stream map.*matches no|output file does not contain any stream)/i.test(
    stderr,
  );
}

/**
 * Strictly local offline audio/video transcriber for Worker `transcribe_audio` (ADR-0122).
 *
 * Uses host `ffmpeg` (`shell: false`, sanitized `buildWorkerChildEnv()`) to extract 16 kHz mono
 * 16-bit PCM WAV into a temporary directory under the run workspace, transcribes locally with
 * `<dataDir>/voice/venv` Python + `sherpa-onnx` (`sensevoice-small` preferred, fallback
 * `paraformer-zh-streaming`), and cleans up temporary WAV files in `finally`.
 *
 * Hard red line: ZERO network or cloud ASR calls; missing local dependencies degrade honestly
 * with typed `unavailable_reason`.
 */
export class LocalAudioTranscriber implements AudioTranscriberLike {
  readonly modelsDir: string;
  private readonly ffmpegBin: string;
  private readonly ffprobeBin: string;
  private readonly execFileFn: LocalExecFileFn;
  private readonly timeoutMs: number;

  constructor(private readonly options: LocalAudioTranscriberOptions) {
    this.modelsDir = join(resolve(options.dataDir), 'voice', 'models');
    this.ffmpegBin = options.ffmpegBin?.trim() || 'ffmpeg';
    this.ffprobeBin = options.ffprobeBin?.trim() || 'ffprobe';
    this.execFileFn = options.execFileFn ?? defaultExecFile;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TRANSCRIBE_TIMEOUT_MS;
  }

  private async probeRuntime(): Promise<VoiceRuntimeProbe> {
    if (this.options.probeRuntimeFn) {
      return this.options.probeRuntimeFn();
    }
    return probePythonAndSherpaAsync(
      this.options.pythonBin,
      this.options.probeExecOverride,
      this.modelsDir,
    );
  }

  async transcribe(request: LocalTranscribeAudioRequest): Promise<LocalTranscribeAudioResponse> {
    const contained = resolveContainedInputFile(request.workspaceRootAbs, request.relativePath);
    if (!contained.ok) {
      return {
        ok: false,
        error_code: contained.error_code,
        error: contained.error,
      };
    }

    if (this.options.isVoiceEnabled && !this.options.isVoiceEnabled()) {
      return {
        ok: false,
        unavailable: true,
        unavailable_reason: 'voice_disabled',
        error: 'Local voice transcription is disabled in settings.',
      };
    }

    const childEnv = buildWorkerChildEnv();

    const ffmpegCheck = await this.execFileFn(this.ffmpegBin, ['-version'], {
      env: childEnv,
      timeoutMs: PROBE_TIMEOUT_MS,
      abortSignal: request.abortSignal,
    });
    if (!ffmpegCheck.ok) {
      return {
        ok: false,
        unavailable: true,
        unavailable_reason: 'ffmpeg_missing',
        error:
          'Local ffmpeg binary is not installed or not found on PATH. Install ffmpeg on the host for local audio/video transcription.',
      };
    }

    const runtimeProbe = await this.probeRuntime();
    if (!runtimeProbe.pythonAvailable || !runtimeProbe.sherpaAvailable || !runtimeProbe.pythonBin) {
      return {
        ok: false,
        unavailable: true,
        unavailable_reason: 'asr_runtime_missing',
        error:
          runtimeProbe.detail ??
          'Local Python 3 + sherpa-onnx runtime is not available under voice/venv or PATH.',
      };
    }

    const installedModel = findInstalledLocalAsrModel(this.modelsDir);
    if (!installedModel) {
      return {
        ok: false,
        unavailable: true,
        unavailable_reason: 'asr_models_missing',
        error:
          'No local sherpa-onnx ASR models (sensevoice-small or paraformer-zh-streaming) are installed under voice/models.',
      };
    }

    const scriptPath = this.options.sidecarScriptPath ?? resolveVoiceSidecarScriptPath();
    if (!existsSync(scriptPath)) {
      return {
        ok: false,
        unavailable: true,
        unavailable_reason: 'asr_runtime_missing',
        error: `Local voice transcription script not found at ${scriptPath}.`,
      };
    }

    const segmentSeconds = Math.max(
      TRANSCRIBE_AUDIO_MIN_SEGMENT_SECONDS,
      Math.min(
        TRANSCRIBE_AUDIO_MAX_SEGMENT_SECONDS,
        Math.floor(request.segmentSeconds ?? TRANSCRIBE_AUDIO_DEFAULT_SEGMENT_SECONDS),
      ),
    );
    const maxDurationSeconds = Math.max(
      TRANSCRIBE_AUDIO_MIN_MAX_DURATION_SECONDS,
      Math.min(
        TRANSCRIBE_AUDIO_MAX_DURATION_SECONDS,
        Math.floor(request.maxDurationSeconds ?? TRANSCRIBE_AUDIO_DEFAULT_MAX_DURATION_SECONDS),
      ),
    );

    let probedDurationSec: number | null = null;
    const probeRes = await this.execFileFn(
      this.ffprobeBin,
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration:stream=codec_type,duration',
        '-of',
        'json',
        contained.absPath,
      ],
      {
        env: childEnv,
        timeoutMs: PROBE_TIMEOUT_MS,
        abortSignal: request.abortSignal,
      },
    );
    if (probeRes.ok && probeRes.stdout.trim()) {
      const info = parseFfprobeJson(probeRes.stdout);
      if (info.hasAudioStream === false) {
        return {
          ok: false,
          unavailable: true,
          unavailable_reason: 'no_audio_track',
          error: 'Media file contains no audio track to transcribe.',
        };
      }
      probedDurationSec = info.durationSec;
    }

    const tmpDir = mkdtempSync(join(contained.workspaceReal, '.ailora-transcribe-'));
    const wavPath = join(tmpDir, 'audio-16k.wav');
    try {
      const ffmpegArgs = [
        '-y',
        '-nostdin',
        '-v',
        'error',
        '-i',
        contained.absPath,
        '-vn',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-sample_fmt',
        's16',
        '-t',
        String(maxDurationSeconds),
        '-f',
        'wav',
        wavPath,
      ];
      const extractRes = await this.execFileFn(this.ffmpegBin, ffmpegArgs, {
        env: childEnv,
        timeoutMs: this.timeoutMs,
        abortSignal: request.abortSignal,
      });
      if (!extractRes.ok) {
        if (extractRes.enoent) {
          return {
            ok: false,
            unavailable: true,
            unavailable_reason: 'ffmpeg_missing',
            error: 'Local ffmpeg binary was not found during audio extraction.',
          };
        }
        if (looksLikeNoAudioTrackStderr(extractRes.stderr)) {
          return {
            ok: false,
            unavailable: true,
            unavailable_reason: 'no_audio_track',
            error: 'Media file contains no audio track to transcribe.',
          };
        }
        return {
          ok: false,
          error_code: 'ERR_MEDIA_DECODE',
          error: `Local ffmpeg failed to extract audio: ${extractRes.stderr.trim().slice(0, 400) || 'unknown error'}`,
        };
      }

      let wavDurationSec: number | null = null;
      if (existsSync(wavPath)) {
        const wavSize = statSync(wavPath).size;
        if (wavSize <= WAV_HEADER_BYTES) {
          return {
            ok: false,
            unavailable: true,
            unavailable_reason: 'no_audio_track',
            error: 'Extracted audio stream is empty (no audio samples).',
          };
        }
        wavDurationSec = Number(((wavSize - WAV_HEADER_BYTES) / PCM16_BYTES_PER_SECOND).toFixed(2));
      }

      const pyEnv: NodeJS.ProcessEnv = {
        ...childEnv,
        PYTHONDONTWRITEBYTECODE: '1',
        PYTHONUNBUFFERED: '1',
        PYTHONUTF8: '1',
        PYTHONIOENCODING: 'utf-8',
        AILORA_VOICE_MODELS_DIR: this.modelsDir,
      };
      const safeLanguage =
        request.language && TRANSCRIBE_AUDIO_LANGUAGE_RE.test(request.language.trim())
          ? request.language.trim()
          : undefined;
      if (request.language !== undefined && !safeLanguage) {
        return {
          ok: false,
          error_code: 'ERR_VALIDATION',
          error: `Invalid transcription language hint "${request.language.slice(0, 32)}"`,
        };
      }
      const pyBin = runtimeProbe.pythonBin;
      const pyArgs = [
        ...(isPyLauncherBin(pyBin) ? ['-3'] : []),
        scriptPath,
        '--transcribe-wav',
        wavPath,
        '--models-dir',
        this.modelsDir,
        '--segment-seconds',
        String(segmentSeconds),
        '--max-duration-seconds',
        String(maxDurationSeconds),
        ...(safeLanguage ? ['--language', safeLanguage] : []),
      ];

      const asrRes = await this.execFileFn(pyBin, pyArgs, {
        env: pyEnv,
        timeoutMs: this.timeoutMs,
        abortSignal: request.abortSignal,
      });

      const lastJsonLine = asrRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.startsWith('{') && line.endsWith('}'))
        .at(-1);

      if (!lastJsonLine) {
        return {
          ok: false,
          error_code: 'ERR_ASR_FAILED',
          error: `Local sherpa-onnx transcription failed: ${(asrRes.stderr || asrRes.stdout).trim().slice(0, 400) || 'no JSON output'}`,
        };
      }

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(lastJsonLine) as Record<string, unknown>;
      } catch {
        return {
          ok: false,
          error_code: 'ERR_ASR_FAILED',
          error: 'Local sherpa-onnx transcription returned malformed JSON output.',
        };
      }

      if (parsed['ok'] !== true) {
        const errCode = typeof parsed['error_code'] === 'string' ? parsed['error_code'] : undefined;
        const errMsg =
          typeof parsed['error'] === 'string'
            ? parsed['error']
            : 'Local sherpa-onnx transcription failed.';
        if (errCode === 'asr_models_missing') {
          return {
            ok: false,
            unavailable: true,
            unavailable_reason: 'asr_models_missing',
            error: errMsg,
          };
        }
        return {
          ok: false,
          error_code: errCode ?? 'ERR_ASR_FAILED',
          error: errMsg,
        };
      }

      const rawSegments = Array.isArray(parsed['segments']) ? parsed['segments'] : [];
      const segments: TranscribeAudioSegment[] = [];
      for (const item of rawSegments) {
        const check = TranscribeAudioSegmentSchema.safeParse(item);
        if (check.success && check.data.text.trim().length > 0) {
          segments.push(check.data);
        }
      }

      const reportedDuration =
        typeof parsed['duration_sec'] === 'number' &&
        Number.isFinite(parsed['duration_sec']) &&
        parsed['duration_sec'] >= 0
          ? parsed['duration_sec']
          : (wavDurationSec ?? probedDurationSec ?? 0);

      const truncatedByMaxDuration =
        probedDurationSec !== null && probedDurationSec > maxDurationSeconds + 0.5;
      const reportedLang =
        typeof parsed['language'] === 'string' && parsed['language'].trim().length > 0
          ? parsed['language'].trim().slice(0, 32)
          : (request.language?.trim().slice(0, 32) ?? 'auto');

      return {
        ok: true,
        duration_sec: reportedDuration,
        ...(truncatedByMaxDuration ? { truncated_by_max_duration: true } : {}),
        language: reportedLang,
        engine: 'local_sherpa_onnx',
        segments,
      };
    } finally {
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup on Windows EBUSY.
      }
    }
  }
}
