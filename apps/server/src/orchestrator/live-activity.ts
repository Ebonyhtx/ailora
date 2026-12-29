import {
  RunLiveActivitySchema,
  type LlmStreamActivityEvent,
  type RunActivityPhase,
  type RunLiveActivity,
} from '@ailora/protocol';
import type { ModelGateway } from '../llm/index.js';

const DEFAULT_LIVE_ACTIVITY_THROTTLE_MS = 1000;
const SAFE_TOOL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

export interface RunLiveActivityRegistryOptions {
  readonly onBroadcast?: ((activity: RunLiveActivity) => void) | undefined;
  readonly throttleMs?: number | undefined;
}

export interface RecordRunLiveActivityInput {
  readonly runId: string;
  readonly threadId: string;
  readonly phase: RunActivityPhase;
  readonly stepIndex?: number | undefined;
  readonly toolName?: string | undefined;
  readonly streamedBytes?: number | undefined;
  readonly elapsedMs?: number | undefined;
  readonly nowMs?: number | undefined;
}

interface LiveActivityEntry {
  readonly activity: RunLiveActivity;
  readonly lastActivityMs: number;
  readonly lastBroadcastMs: number;
}

/**
 * Sanitizes a tool identifier for live activity telemetry: accepts only short registered
 * identifier characters (`<= 80` chars) and rejects prose, arguments, whitespace, or paths.
 */
export function sanitizeLiveActivityToolName(
  toolName: string | undefined | null,
): string | undefined {
  if (typeof toolName !== 'string') return undefined;
  const trimmed = toolName.trim();
  if (trimmed.length === 0) return undefined;
  if (!SAFE_TOOL_NAME_RE.test(trimmed)) return undefined;
  return trimmed.slice(0, 80);
}

/**
 * Pure in-memory live activity registry for active runs (ADR-0116).
 * Performs zero SQLite writes and carries strictly structured phase/tool/byte/elapsed telemetry
 * so subagent prose, thinking text, tool arguments, and file paths never cross presentation bounds.
 */
export class RunLiveActivityRegistry {
  private readonly entries = new Map<string, LiveActivityEntry>();
  private readonly onBroadcast?: ((activity: RunLiveActivity) => void) | undefined;
  private readonly throttleMs: number;

  constructor(options?: RunLiveActivityRegistryOptions) {
    this.onBroadcast = options?.onBroadcast;
    const rawThrottle = options?.throttleMs;
    this.throttleMs =
      rawThrottle !== undefined && Number.isFinite(rawThrottle) && rawThrottle >= 0
        ? Math.floor(rawThrottle)
        : DEFAULT_LIVE_ACTIVITY_THROTTLE_MS;
  }

  record(input: RecordRunLiveActivityInput): RunLiveActivity {
    const nowMs =
      input.nowMs !== undefined && Number.isFinite(input.nowMs)
        ? Math.floor(input.nowMs)
        : Date.now();
    const safeToolName = sanitizeLiveActivityToolName(input.toolName);
    const stepIndex =
      input.stepIndex !== undefined && Number.isFinite(input.stepIndex) && input.stepIndex >= 0
        ? Math.floor(input.stepIndex)
        : undefined;
    const streamedBytes =
      input.streamedBytes !== undefined &&
      Number.isFinite(input.streamedBytes) &&
      input.streamedBytes >= 0
        ? Math.floor(input.streamedBytes)
        : 0;
    const elapsedMs =
      input.elapsedMs !== undefined && Number.isFinite(input.elapsedMs) && input.elapsedMs >= 0
        ? Math.floor(input.elapsedMs)
        : 0;

    const activity = RunLiveActivitySchema.parse({
      run_id: input.runId.trim().slice(0, 128),
      thread_id: input.threadId.trim().slice(0, 128),
      phase: input.phase,
      ...(stepIndex !== undefined ? { step_index: stepIndex } : {}),
      ...(safeToolName !== undefined ? { tool_name: safeToolName } : {}),
      streamed_bytes: streamedBytes,
      elapsed_ms: elapsedMs,
      updated_at: new Date(nowMs).toISOString(),
    });

    const prev = this.entries.get(activity.run_id);
    const transitionChanged =
      !prev ||
      prev.activity.phase !== activity.phase ||
      prev.activity.tool_name !== activity.tool_name;
    const throttleElapsed = !prev || nowMs - prev.lastBroadcastMs >= this.throttleMs;
    const shouldBroadcast = transitionChanged || throttleElapsed;

    this.entries.set(activity.run_id, {
      activity,
      lastActivityMs: prev ? Math.max(prev.lastActivityMs, nowMs) : nowMs,
      lastBroadcastMs: shouldBroadcast ? nowMs : prev.lastBroadcastMs,
    });

    if (shouldBroadcast && this.onBroadcast) {
      try {
        this.onBroadcast({ ...activity });
      } catch {
        // Broadcast observers must never disrupt run execution.
      }
    }

    return { ...activity };
  }

  get(runId: string): RunLiveActivity | null {
    const entry = this.entries.get(runId);
    return entry ? { ...entry.activity } : null;
  }

  getLastActivityMs(runId: string): number | null {
    const entry = this.entries.get(runId);
    return entry ? entry.lastActivityMs : null;
  }

  clear(runId: string): void {
    this.entries.delete(runId);
  }
}

const activeRunLiveActivityRegistries = new Map<string, RunLiveActivityRegistry>();

export function bindRunLiveActivityRegistry(
  runId: string,
  registry: RunLiveActivityRegistry,
): void {
  activeRunLiveActivityRegistries.set(runId, registry);
}

export function unbindRunLiveActivityRegistry(
  runId: string,
  registry: RunLiveActivityRegistry,
): void {
  if (activeRunLiveActivityRegistries.get(runId) === registry) {
    activeRunLiveActivityRegistries.delete(runId);
  }
}

export function getBoundRunLiveActivityRegistry(
  runId: string,
): RunLiveActivityRegistry | undefined {
  return activeRunLiveActivityRegistries.get(runId);
}

export function wrapGatewayWithLiveActivity(
  gateway: ModelGateway,
  hooks: {
    readonly onStreamProgress: (event: LlmStreamActivityEvent) => void;
    readonly onToolExecutionStart: (info: {
      readonly toolName: string;
      readonly toolCallId?: string | undefined;
      readonly input?: unknown;
    }) => void;
  },
): ModelGateway {
  return new Proxy(gateway, {
    get(target, prop) {
      if (prop === 'generateText') {
        return (
          req: Parameters<ModelGateway['generateText']>[0],
        ): ReturnType<ModelGateway['generateText']> => {
          const origProgress = req.onStreamProgress;
          const origToolStart = req.onToolExecutionStart;
          const wrappedProgress =
            origProgress === hooks.onStreamProgress
              ? origProgress
              : (event: LlmStreamActivityEvent) => {
                  hooks.onStreamProgress(event);
                  origProgress?.(event);
                };
          const wrappedToolStart =
            origToolStart === hooks.onToolExecutionStart
              ? origToolStart
              : (info: {
                  readonly toolName: string;
                  readonly toolCallId?: string | undefined;
                  readonly input?: unknown;
                }) => {
                  hooks.onToolExecutionStart(info);
                  origToolStart?.(info);
                };
          return target.generateText({
            ...req,
            onStreamProgress: wrappedProgress,
            onToolExecutionStart: wrappedToolStart,
          });
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}
