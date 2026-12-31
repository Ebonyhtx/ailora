import { resolve } from 'node:path';
import type { AudioTranscriberLike } from '../../capabilities/index.js';

const registeredTranscribersByDataDir = new Map<string, AudioTranscriberLike>();

/**
 * Registers a process-scoped local audio transcriber (`ffmpeg` + `<dataDir>/voice/venv`
 * `sherpa-onnx`) for a given `dataDir`. Consumed by the unified 5-modality `read` tool
 * (`worker/multimodal-read.ts`) when reading audio/video files locally.
 */
export function registerWorkerAudioTranscriber(
  dataDir: string,
  transcriber: AudioTranscriberLike,
): void {
  registeredTranscribersByDataDir.set(resolve(dataDir), transcriber);
}

export function unregisterWorkerAudioTranscriber(dataDir: string): void {
  registeredTranscribersByDataDir.delete(resolve(dataDir));
}

export function getRegisteredWorkerAudioTranscriber(
  dataDir: string,
): AudioTranscriberLike | undefined {
  return registeredTranscribersByDataDir.get(resolve(dataDir));
}
