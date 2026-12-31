import type { AudioTranscriberLike } from '../capabilities/index.js';
import { BuiltinGeneralWorkerAdapter } from './builtin-agent.js';
import type {
  WorkerAdapter,
  WorkerExecutionContext,
  WorkerRunResult,
  WorkerTaskSpec,
} from './adapter.js';
import { createBuiltinCapabilityCard, type WorkerRuntimeBackend } from './runtime.js';
import { registerWorkerAudioTranscriber } from './tools/media-tools.js';

export interface BuiltinWorkerBackendOptions {
  readonly dataDir?: string | undefined;
  readonly audioTranscriber?: AudioTranscriberLike | undefined;
}

/**
 * ADR-0071 `BuiltinWorkerBackend`: wraps the existing built-in general worker with an
 * identical task/context/result contract so behavior and prompts remain unchanged.
 */
export class BuiltinWorkerBackend implements WorkerRuntimeBackend {
  readonly kind = 'builtin' as const;
  readonly runtimeKind = 'builtin' as const;
  readonly label = 'Ailora Built-in Worker';

  constructor(
    private readonly inner: WorkerAdapter = new BuiltinGeneralWorkerAdapter(),
    options?: BuiltinWorkerBackendOptions,
  ) {
    if (options?.dataDir && options.audioTranscriber) {
      registerWorkerAudioTranscriber(options.dataDir, options.audioTranscriber);
    }
  }

  isAvailable(): boolean {
    return this.inner.isAvailable();
  }

  describeCapabilities() {
    return [createBuiltinCapabilityCard()];
  }

  async execute(spec: WorkerTaskSpec, ctx: WorkerExecutionContext): Promise<WorkerRunResult> {
    return this.inner.execute(spec, ctx);
  }
}
