import { randomUUID } from 'node:crypto';
import type { SecretRedactor } from '../vault/index.js';

export type TelemetryOperation = 'chat' | 'embeddings' | 'execute_tool' | 'workflow';

export interface GenAiSpanEvent {
  readonly traceId: string;
  readonly spanId: string;
  readonly runId?: string | undefined;
  readonly plane: 'interaction' | 'orchestrator' | 'capabilities' | 'steward';
  readonly operation: TelemetryOperation;
  readonly system: string;
  readonly model?: string | undefined;
  readonly inputTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
  readonly cacheReadTokens?: number | undefined;
  readonly durationMs: number;
  readonly status: 'ok' | 'error';
  readonly errorCode?: string | undefined;
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
  readonly redactedPreview?: string | undefined;
}

export interface GenAiTelemetrySink {
  emit(span: GenAiSpanEvent): void;
}

export interface OtelAdapterOptions {
  readonly captureContent?: boolean | undefined;
  readonly redactor?: SecretRedactor | undefined;
  readonly sink?: GenAiTelemetrySink | undefined;
}

/**
 * Privacy-safe internal OpenTelemetry GenAI adapter isolating `gen_ai.*` semantic attributes
 * (`docs/10-engineering-standards.md` Section 4). Captures raw payloads ONLY on explicit opt-in
 * and after passing through `SecretRedactor`.
 */
export class OtelGenAiAdapter {
  private readonly captureContent: boolean;
  private readonly redactor: SecretRedactor | undefined;
  private readonly sink: GenAiTelemetrySink | undefined;
  private readonly recorded: GenAiSpanEvent[] = [];

  constructor(options: OtelAdapterOptions = {}) {
    this.captureContent = options.captureContent ?? false;
    this.redactor = options.redactor;
    this.sink = options.sink;
  }

  recordSpan(input: {
    readonly traceId: string;
    readonly runId?: string | undefined;
    readonly plane: 'interaction' | 'orchestrator' | 'capabilities' | 'steward';
    readonly operation: TelemetryOperation;
    readonly system: string;
    readonly model?: string | undefined;
    readonly inputTokens?: number | undefined;
    readonly outputTokens?: number | undefined;
    readonly cacheReadTokens?: number | undefined;
    readonly durationMs: number;
    readonly status: 'ok' | 'error';
    readonly errorCode?: string | undefined;
    readonly rawContentForDebug?: string | undefined;
  }): GenAiSpanEvent {
    const attributes: Record<string, string | number | boolean> = {
      'gen_ai.operation.name': input.operation,
      'gen_ai.system': input.system,
      'ailora.plane': input.plane,
      'ailora.content_captured': false,
    };

    if (input.model !== undefined) {
      attributes['gen_ai.request.model'] = input.model;
    }
    if (input.runId !== undefined) {
      attributes['ailora.run_id'] = input.runId;
    }
    if (input.inputTokens !== undefined) {
      attributes['gen_ai.usage.input_tokens'] = input.inputTokens;
    }
    if (input.outputTokens !== undefined) {
      attributes['gen_ai.usage.output_tokens'] = input.outputTokens;
    }
    if (input.cacheReadTokens !== undefined) {
      attributes['gen_ai.usage.cache_read_tokens'] = input.cacheReadTokens;
    }
    if (input.errorCode !== undefined) {
      attributes['error.type'] = input.errorCode;
    }

    let redactedPreview: string | undefined;
    if (this.captureContent && input.rawContentForDebug !== undefined) {
      redactedPreview = this.redactor
        ? this.redactor.redactString(input.rawContentForDebug)
        : '[REDACTOR_REQUIRED]';
      attributes['ailora.content_captured'] = true;
    }

    const span: GenAiSpanEvent = {
      traceId: input.traceId,
      spanId: randomUUID().replace(/-/g, '').slice(0, 16),
      runId: input.runId,
      plane: input.plane,
      operation: input.operation,
      system: input.system,
      model: input.model,
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      cacheReadTokens: input.cacheReadTokens,
      durationMs: Math.max(0, Math.round(input.durationMs)),
      status: input.status,
      errorCode: input.errorCode,
      attributes,
      redactedPreview,
    };

    this.recorded.push(span);
    this.sink?.emit(span);
    return span;
  }

  snapshotSpans(): readonly GenAiSpanEvent[] {
    return [...this.recorded];
  }
}
