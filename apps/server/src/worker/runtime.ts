import { randomUUID } from 'node:crypto';
import {
  AiloraError,
  type AgentProfileCard,
  type WorkerAdapterKind,
  type WorkerRuntimeEvent,
  type WorkerRuntimeKind,
} from '@ailora/protocol';
import type {
  WorkerAdapter,
  WorkerExecutionContext,
  WorkerRunResult,
  WorkerTaskSpec,
} from './adapter.js';

export interface WorkerRuntimeHandle {
  readonly runId: string;
  readonly dispatchId: string;
  readonly result: Promise<WorkerRunResult>;
  cancel(reason?: string): void;
  kill(reason?: string): void;
  steer(instruction: string): void;
}

/**
 * ADR-0071 `WorkerRuntime` surface. Every new Run executes through one of the three
 * backends (`builtin` / `acp` / `a2a`), preserving the shared WorkerAdapter task contract
 * while adding explicit capability cards, lifecycle handles, event streaming and steering.
 */
export interface WorkerRuntimeBackend extends WorkerAdapter {
  readonly runtimeKind: WorkerRuntimeKind;
  describeCapabilities(): Promise<readonly AgentProfileCard[]> | readonly AgentProfileCard[];
}

export class WorkerRuntime {
  private readonly listeners = new Set<(event: WorkerRuntimeEvent) => void>();
  private readonly active = new Map<
    string,
    { controller: AbortController; spec: WorkerTaskSpec }
  >();

  constructor(readonly backend: WorkerRuntimeBackend) {}

  get kind(): WorkerAdapterKind {
    return this.backend.kind;
  }
  get label(): string {
    return this.backend.label;
  }
  get runtimeKind(): WorkerRuntimeKind {
    return this.backend.runtimeKind;
  }
  isAvailable(): boolean {
    return this.backend.isAvailable();
  }
  describeCapabilities(): Promise<readonly AgentProfileCard[]> {
    return Promise.resolve(this.backend.describeCapabilities());
  }
  subscribe(listener: (event: WorkerRuntimeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(event: WorkerRuntimeEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Event subscribers are observational; runtime execution never fails on listeners.
      }
    }
  }

  async spawn(
    spec: WorkerTaskSpec,
    ctx: WorkerExecutionContext,
    options: { readonly dispatchId?: string | undefined } = {},
  ): Promise<WorkerRuntimeHandle> {
    const controller = new AbortController();
    const dispatchId = options.dispatchId ?? `dispatch:${spec.runId}:${randomUUID().slice(0, 8)}`;
    const active = { controller, spec };
    this.active.set(spec.runId, active);
    const onOuterAbort = (): void => controller.abort(ctx.abortSignal.reason);
    if (ctx.abortSignal.aborted) controller.abort(ctx.abortSignal.reason);
    else ctx.abortSignal.addEventListener('abort', onOuterAbort, { once: true });

    const runCtx: WorkerExecutionContext = {
      ...ctx,
      abortSignal: controller.signal,
      onRuntimeEvent: (event) => this.emit(event),
    };
    const result = (async (): Promise<WorkerRunResult> => {
      try {
        return await this.backend.execute(spec, runCtx);
      } finally {
        ctx.abortSignal.removeEventListener('abort', onOuterAbort);
        if (this.active.get(spec.runId) === active) this.active.delete(spec.runId);
      }
    })();
    return {
      runId: spec.runId,
      dispatchId,
      result,
      cancel: () => controller.abort(),
      kill: () => controller.abort(),
      steer: (instruction: string) => {
        // Durable steering is delivered through router_signals + ctx.drainSteers; this handle
        // hook exists for direct runtime callers and emits a typed event for traceability.
        this.emit({ kind: 'update', message: instruction.slice(0, 4000) });
      },
    };
  }

  async execute(spec: WorkerTaskSpec, ctx: WorkerExecutionContext): Promise<WorkerRunResult> {
    const handle = await this.spawn(spec, ctx);
    return handle.result;
  }

  cancel(runId: string): boolean {
    const active = this.active.get(runId);
    if (!active) return false;
    active.controller.abort();
    return true;
  }

  kill(runId: string): boolean {
    return this.cancel(runId);
  }
}

export function createBuiltinCapabilityCard(): AgentProfileCard {
  return {
    id: 'builtin:ailora',
    display_name: 'Ailora Built-in Worker',
    runtime_kind: 'builtin',
    capabilities: ['documents', 'apps', 'research', 'files', 'code'],
    tool_families: ['files', 'shell', 'browser', 'mcp', 'checkpoint'],
    workspace_requirements: ['tasks/<run-id>'],
    online: true,
    local_only: true,
    allowed_workspaces: [],
  };
}

export class WorkerRuntimeRegistry {
  private readonly runtimes = new Map<WorkerAdapterKind, WorkerRuntime>();

  register(runtime: WorkerRuntime | WorkerRuntimeBackend): WorkerRuntime {
    const wrapped = runtime instanceof WorkerRuntime ? runtime : new WorkerRuntime(runtime);
    if (this.runtimes.has(wrapped.kind)) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Worker runtime "${wrapped.kind}" is already registered; duplicate registration is rejected.`,
      );
    }
    this.runtimes.set(wrapped.kind, wrapped);
    return wrapped;
  }

  /** Exact lookup only: a missing external runtime never silently falls back to builtin. */
  get(kind: WorkerAdapterKind): WorkerRuntime | null {
    return this.runtimes.get(kind) ?? null;
  }

  list(): readonly WorkerRuntime[] {
    return [...this.runtimes.values()];
  }

  async listProfiles(): Promise<AgentProfileCard[]> {
    const profiles: AgentProfileCard[] = [];
    for (const runtime of this.runtimes.values()) {
      try {
        const cards = await runtime.describeCapabilities();
        for (const card of cards) {
          profiles.push({ ...card, online: card.online && runtime.isAvailable() });
        }
      } catch {
        // A backend with unavailable discovery simply contributes no profiles.
      }
    }
    return profiles;
  }
}

/** Wraps a pre-existing built-in WorkerAdapter into the new runtime contract unchanged. */
export function wrapBuiltinAdapter(adapter: WorkerAdapter): WorkerRuntimeBackend {
  return {
    kind: adapter.kind,
    label: adapter.label,
    runtimeKind: adapter.kind === 'builtin' ? 'builtin' : adapter.kind === 'a2a' ? 'a2a' : 'acp',
    isAvailable: () => adapter.isAvailable(),
    execute: (spec, ctx) => adapter.execute(spec, ctx),
    describeCapabilities: () => [
      {
        ...createBuiltinCapabilityCard(),
        id: `${adapter.kind}:${adapter.kind === 'builtin' ? 'ailora' : adapter.kind}`,
        display_name: adapter.label,
        runtime_kind:
          adapter.kind === 'builtin' ? 'builtin' : adapter.kind === 'a2a' ? 'a2a' : 'acp',
        online: adapter.isAvailable(),
      },
    ],
  };
}
