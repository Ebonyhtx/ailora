import type { DatabaseSync } from 'node:sqlite';
import type {
  ApprovalScope,
  BrowserToolBridge,
  ProgressState,
  RiskTier,
  SubagentRole,
  WorkerAdapterKind,
} from '@ailora/protocol';
import type { ActionAuthorizer, ApprovalGate, PreapprovalStore } from '../approval/index.js';
import type {
  GitHubConnector,
  HostHttpConnector,
  SandboxBrokerClient,
} from '../capabilities/index.js';
import type { ModelGateway } from '../llm/index.js';

export interface WorkerDeliverable {
  readonly path: string;
  readonly title: string;
  readonly artifactKind:
    'markdown' | 'table' | 'code_diff' | 'mermaid' | 'html_preview' | 'media' | 'file';
  readonly mimeType: string;
  readonly bytes: number;
  readonly isBoard?: boolean | undefined;
  readonly boardId?: string | undefined;
  readonly libraryItemId?: string | undefined;
}

export interface WorkerApprovalRequest {
  readonly connector: string;
  readonly destination: string;
  readonly use_case: string;
  readonly impact_summary: string;
  readonly script_preview?: string | undefined;
  readonly risk_tier: RiskTier;
  readonly allowed_scopes: readonly ApprovalScope[];
}

export interface WorkerSteerMessage {
  readonly id: string;
  readonly runId: string;
  readonly instruction: string;
  readonly receivedAt: string;
}

export interface WorkerTaskSpec {
  readonly runId: string;
  readonly threadId: string;
  readonly traceId: string;
  readonly title: string;
  readonly intent: string;
  readonly mode: 'sop' | 'react';
  readonly sopId?: string | null | undefined;
  readonly adapter: WorkerAdapterKind;
  readonly agentRole?: SubagentRole | undefined;
  readonly acceptanceCriteria: readonly string[];
  readonly workspaceSubdir: string;
  readonly maxRounds: number;
  readonly maxCostUsd: number;
  readonly timeoutMs: number;
  readonly inputRefs: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
}

export interface WorkerDeskBridge {
  readonly applyAvatarPack: (input: {
    readonly styleNote: string;
    readonly packId?: string | undefined;
    readonly svgStates?: Record<string, string> | undefined;
    readonly binaryStates?:
      | Record<
          string,
          { readonly bytes: Buffer; readonly ext: 'png' | 'jpg' | 'jpeg' | 'webp' | 'mp4' | 'webm' }
        >
      | undefined;
    readonly videoCompanionEnabled?: boolean | undefined;
    readonly restoreDefault?: boolean | undefined;
  }) => { readonly packId: string; readonly displayName: string };

  readonly publishBoard: (input: {
    readonly runId?: string | undefined;
    readonly boardId?: string | undefined;
    readonly deliverableKey?: string | undefined;
    readonly title: string;
    readonly summary: string;
    readonly appMode?: 'static' | 'interactive' | undefined;
    readonly html: string;
  }) => { readonly boardId: string; readonly libraryItemId: string; readonly slug: string };

  readonly publishLibraryItem: (input: {
    readonly runId?: string | undefined;
    readonly title: string;
    readonly artifactKind: WorkerDeliverable['artifactKind'];
    readonly mimeType: string;
    readonly bytes: Buffer;
    readonly tags?: readonly string[] | undefined;
    readonly storageFilename?: string | undefined;
    readonly sourcePath?: string | undefined;
  }) => { readonly libraryItemId: string; readonly storagePath: string };

  readonly emitApprovalCard: (input: {
    readonly threadId: string;
    readonly runId: string;
    readonly cardMessageId: string;
    readonly approvalId: string;
    readonly title: string;
    readonly prompt: string;
    readonly connector: string;
    readonly destination: string;
    readonly riskTier: RiskTier;
    readonly expiresAt: string | null;
    readonly routineId?: string | undefined;
    readonly allowRemember?: boolean | undefined;
    readonly allowScopeGrant?: boolean | undefined;
    readonly allowBrowserSession?: boolean | undefined;
    readonly useCase?: string | undefined;
  }) => void;

  readonly flushEvents: () => void;
}

export interface WorkerMcpBridge {
  callTool(input: {
    readonly serverId: string;
    readonly toolName: string;
    readonly arguments: Record<string, unknown>;
    readonly runId: string;
    readonly approvalId?: string | undefined;
    readonly routineId?: string | undefined;
    readonly permissionMode?: 'auto' | 'ask' | undefined;
  }): Promise<unknown>;
  listServerTools?(serverId: string): Promise<{
    readonly server_id: string;
    readonly name: string;
    readonly tools: ReadonlyArray<{
      readonly name: string;
      readonly description?: string | undefined;
      readonly risk_tier: string;
      readonly input_schema?: Record<string, unknown> | undefined;
    }>;
  }>;
}

export interface WorkerChildSummary {
  readonly runId: string;
  readonly title: string;
  readonly status: string;
  readonly summary: string;
  readonly updatedAt: string;
  readonly artifacts: ReadonlyArray<{
    readonly title: string;
    readonly mimeType: string;
    readonly libraryItemId: string;
  }>;
}

export interface WorkerExecutionContext {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly gateway: ModelGateway;
  readonly approvalGate: ApprovalGate;
  readonly actionAuthorizer?: ActionAuthorizer | undefined;
  readonly preapprovalStore?: PreapprovalStore | undefined;
  readonly routineId?: string | undefined;
  readonly permissionMode?: 'auto' | 'ask' | undefined;
  readonly resumedApprovals?:
    | readonly {
        readonly connector: string;
        readonly destination: string;
        readonly use_case: string;
        readonly scope: ApprovalScope;
      }[]
    | undefined;
  readonly onApprovalRequired?: ((request: WorkerApprovalRequest) => void) | undefined;
  readonly httpConnector?: HostHttpConnector | undefined;
  readonly githubConnector?: GitHubConnector | undefined;
  readonly sandboxClient?: SandboxBrokerClient | undefined;
  readonly mcpManager?: WorkerMcpBridge | undefined;
  readonly browserBroker?: BrowserToolBridge | undefined;
  readonly deskBridge?: WorkerDeskBridge | undefined;
  readonly sandboxImage?: string | undefined;
  readonly workerId?: string | undefined;
  readonly onSkillOutcome?: ((slug: string, ok: boolean) => void) | undefined;
  readonly abortSignal: AbortSignal;
  readonly drainSteers: () => readonly WorkerSteerMessage[];
  /** Runtime-driven progress hook (ADR-0041 §10; fixed state keys, never user copy). */
  readonly onProgress?: ((state: ProgressState, reason: string) => void) | undefined;
  readonly onStepProgress?:
    | ((step: {
        readonly name: string;
        readonly capability: string;
        readonly ok: boolean;
        readonly detailMd?: string | undefined;
        readonly meta?: Record<string, unknown> | undefined;
        readonly toolHash?: string | undefined;
      }) => void)
    | undefined;
  readonly onStepStart?:
    | ((step: {
        readonly name: string;
        readonly capability: string;
        readonly detailMd?: string | undefined;
        readonly meta?: Record<string, unknown> | undefined;
      }) => string | undefined)
    | undefined;
  readonly onStepFinish?:
    | ((step: {
        readonly stepId?: string | undefined;
        readonly name: string;
        readonly capability: string;
        readonly ok: boolean;
        readonly detailMd?: string | undefined;
        readonly meta?: Record<string, unknown> | undefined;
        readonly toolHash?: string | undefined;
      }) => void)
    | undefined;
  readonly spawnChildTask?:
    | ((input: {
        readonly parentRunId: string;
        readonly threadId: string;
        readonly title: string;
        readonly intent: string;
        readonly adapter?: WorkerAdapterKind | undefined;
        readonly agentRole?: SubagentRole | undefined;
        readonly acceptanceCriteria?: readonly string[] | undefined;
        readonly verificationBrief?: import('@ailora/protocol').VerificationBrief | undefined;
        readonly metadata?: Record<string, unknown> | undefined;
      }) => Promise<{ readonly runId: string; readonly status: string }>)
    | undefined;
  readonly listChildTasks?:
    | ((input: { readonly parentRunId: string }) => Promise<readonly WorkerChildSummary[]>)
    | undefined;
  readonly getChildTask?:
    | ((input: {
        readonly parentRunId: string;
        readonly runId: string;
      }) => Promise<WorkerChildSummary | null>)
    | undefined;
  readonly waitChildTasks?:
    | ((input: {
        readonly parentRunId: string;
        readonly runIds?: readonly string[] | undefined;
        readonly timeoutMs: number;
      }) => Promise<{
        readonly children: readonly WorkerChildSummary[];
        readonly pending: boolean;
      }>)
    | undefined;
  readonly steerChildTask?:
    | ((input: {
        readonly parentRunId: string;
        readonly runId: string;
        readonly instruction: string;
      }) => Promise<{ readonly ok: boolean; readonly error?: string | undefined }>)
    | undefined;
  readonly cancelChildTask?:
    | ((input: {
        readonly parentRunId: string;
        readonly runId: string;
      }) => Promise<{ readonly ok: boolean; readonly error?: string | undefined }>)
    | undefined;
}

export interface WorkerRunResult {
  readonly status: 'completed' | 'failed' | 'interrupted' | 'cancelled';
  readonly summary: string;
  readonly artifacts: readonly WorkerDeliverable[];
  readonly acceptancePassed: boolean;
  readonly errorCode?: string | undefined;
  readonly errorMessage?: string | undefined;
  readonly interruption?:
    | {
        readonly awaiting: 'approval';
        readonly approval_request: WorkerApprovalRequest;
      }
    | undefined;
}

export interface WorkerAdapter {
  readonly kind: WorkerAdapterKind;
  readonly label: string;
  isAvailable(): boolean;
  execute(spec: WorkerTaskSpec, ctx: WorkerExecutionContext): Promise<WorkerRunResult>;
}

/**
 * Peer-equal adapter registry where Ailora's built-in general agent sits alongside
 * external agent runtimes behind an identical task, workspace, approval, and artifact contract.
 */
export class WorkerRegistry {
  private readonly adapters = new Map<WorkerAdapterKind, WorkerAdapter>();

  register(adapter: WorkerAdapter): void {
    this.adapters.set(adapter.kind, adapter);
  }

  get(kind: WorkerAdapterKind = 'builtin'): WorkerAdapter | null {
    return this.adapters.get(kind) ?? this.adapters.get('builtin') ?? null;
  }

  listAdapters(): readonly {
    readonly kind: WorkerAdapterKind;
    readonly label: string;
    readonly available: boolean;
  }[] {
    return [...this.adapters.values()].map((a) => ({
      kind: a.kind,
      label: a.label,
      available: a.isAvailable(),
    }));
  }
}
