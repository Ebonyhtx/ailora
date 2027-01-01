import type { DatabaseSync } from 'node:sqlite';
import { AiloraError } from '@ailora/protocol';
import type {
  AppIconSpec,
  ApprovalActionDetail,
  ApprovalScope,
  AutonomyOffer,
  BrowserSessionPort,
  CheckpointSpend,
  HumanCheckpointRequest,
  ProgressState,
  RiskTier,
  SubagentRole,
  WorkerAdapterKind,
  WorkerRuntimeEvent,
} from '@ailora/protocol';
import type { ActionAuthorizer, ApprovalGate, PreapprovalStore } from '../approval/index.js';
import type {
  EmailConnector,
  GitHubConnector,
  HostHttpConnector,
  SandboxClientLike,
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
  readonly presentationSurface?: 'micro_card' | 'app_bundle' | undefined;
}

export interface WorkerApprovalRequest {
  readonly connector: string;
  readonly destination: string;
  readonly use_case: string;
  readonly impact_summary: string;
  readonly script_preview?: string | undefined;
  readonly risk_tier: RiskTier;
  readonly allowed_scopes: readonly ApprovalScope[];
  /** Safe structured action detail (email recipients/subject/body source, browser effects). */
  readonly detail?: ApprovalActionDetail | undefined;
  /** ADR-0063: approval/card already created by the MCP elicitation handler. */
  readonly precreated_approval_id?: string | undefined;
  readonly precreated_card_message_id?: string | undefined;
  readonly elicitation?: Record<string, unknown> | undefined;
}

export interface WorkerResumedCheckpoint {
  readonly id: string;
  readonly title: string;
  readonly kind: HumanCheckpointRequest['kind'];
  readonly checkpoint_key?: string | null | undefined;
  readonly status: 'approved' | 'changes_requested';
  readonly decision_comment: string | null;
  readonly decided_at: string | null;
}

export interface WorkerSteerMessage {
  readonly id: string;
  readonly runId: string;
  readonly instruction: string;
  readonly receivedAt: string;
  readonly briefVersion?: number | undefined;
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
  readonly briefVersion?: number | undefined;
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
    readonly appIcon?: AppIconSpec | undefined;
    readonly html: string;
    readonly presentationSurface?: 'micro_card' | 'app_bundle' | undefined;
    readonly bundleStoragePath?: string | undefined;
    readonly bundleManifestJson?: string | undefined;
    /** Reuse a Collection item already published for the same deliverable path instead of duplicating it. */
    readonly entryLibraryItemId?: string | undefined;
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
    readonly autonomyOffers?: readonly AutonomyOffer[] | undefined;
    readonly useCase?: string | undefined;
    readonly detail?: ApprovalActionDetail | undefined;
  }) => void;

  readonly flushEvents: () => void;
}

export interface WorkerMcpBridge {
  callTool(input: {
    readonly serverId: string;
    readonly toolName: string;
    readonly arguments: Record<string, unknown>;
    readonly runId: string;
    readonly threadId?: string | undefined;
    readonly approvalId?: string | undefined;
    readonly routineId?: string | undefined;
    readonly permissionMode?: 'auto' | 'ask' | undefined;
    readonly originChannel?: string | undefined;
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
  readonly resumedCheckpoints?: readonly WorkerResumedCheckpoint[] | undefined;
  /**
   * True when this execution is a post-acceptance repair attempt: historical tool payloads may
   * have been compacted, so reads must return requested ranges instead of omitting authored content.
   */
  readonly repairAttempt?: boolean | undefined;
  readonly markCheckpointInjected?: ((ids: readonly string[]) => void) | undefined;
  readonly onApprovalRequired?: ((request: WorkerApprovalRequest) => void) | undefined;
  readonly httpConnector?: HostHttpConnector | undefined;
  readonly githubConnector?: GitHubConnector | undefined;
  readonly sandboxClient?: SandboxClientLike | undefined;
  /**
   * Runtime sandbox readiness from the async broker probe (ADR-0066). When explicitly false,
   * sandbox-dependent tools are hidden; omitted preserves direct-call/test-harness behavior.
   */
  readonly sandboxAvailable?: boolean | undefined;
  readonly sandboxExecutionMode?: 'docker_container' | 'local_process' | undefined;
  /**
   * Frozen generic build-sandbox network availability for this Run (ADR-0088). When explicitly
   * false, sandbox commands run with `--network=none` and prompts report build network disabled.
   */
  readonly buildProfileAvailable?: boolean | undefined;
  readonly buildProfileUnavailableCode?: string | undefined;
  /**
   * ADR-0124 WS2: Custom skill egress-profile availability (`egress_profile.enabled`), strictly
   * decoupled from `buildProfileAvailable` so approved skill `egress_domains` route via
   * `network_profile: 'egress'` even when ambient build network is disabled.
   */
  readonly egressProfileAvailable?: boolean | undefined;
  /** @deprecated Historical ADR-0086 alias retained for read/test compatibility. */
  readonly packageProfileAvailable?: boolean | undefined;
  readonly packageProfileUnavailableCode?: string | undefined;
  readonly mcpManager?: WorkerMcpBridge | undefined;
  readonly browserSessionManager?: BrowserSessionPort | undefined;
  readonly emailConnector?: EmailConnector | undefined;
  /** Non-secret list of connector/general vault handle aliases (e.g. `cred://github`) for Worker discovery (ADR-0111). */
  readonly listConnectorCredentialHandles?: (() => readonly string[]) | undefined;
  /** User-grounded recipients from routine/delegate task context (never model-inferred taint). */
  readonly expectedRecipients?: readonly string[] | undefined;
  /** Structural origin channel (e.g. `inbound_email`) forcing explicit in-app approval (ADR-0100). */
  readonly originChannel?: string | undefined;
  readonly deskBridge?: WorkerDeskBridge | undefined;
  readonly sandboxImage?: string | undefined;
  readonly workerId?: string | undefined;
  readonly onSkillOutcome?: ((slug: string, ok: boolean) => void) | undefined;
  readonly abortSignal: AbortSignal;
  readonly briefVersion?: number | undefined;
  readonly drainSteers: () => readonly WorkerSteerMessage[];
  /** ADR-0071 runtime lifecycle event sink (progress/update/permission/artifact/completion). */
  readonly onRuntimeEvent?: ((event: WorkerRuntimeEvent) => void) | undefined;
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
    | {
        readonly awaiting: 'checkpoint';
        readonly checkpoint_request: HumanCheckpointRequest;
        readonly payment_request?: WorkerApprovalRequest | undefined;
        readonly merge_payment?: boolean | undefined;
        readonly spend_fingerprint?: string | undefined;
      }
    | {
        readonly awaiting: 'payment_reconfirm';
        readonly checkpoint_id: string;
        readonly spend_fingerprint: string;
        readonly spend: CheckpointSpend;
        readonly payment_request: WorkerApprovalRequest;
        readonly previous_approval_id?: string | null | undefined;
      }
    | {
        readonly awaiting: 'browser_takeover';
        readonly session_id: string;
        readonly reason: string;
        readonly site?: string | undefined;
        readonly url?: string | undefined;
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
    if (this.adapters.has(adapter.kind)) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Worker adapter "${adapter.kind}" is already registered; duplicate registration is rejected.`,
      );
    }
    this.adapters.set(adapter.kind, adapter);
  }

  get(kind: WorkerAdapterKind = 'builtin'): WorkerAdapter | null {
    // Exact lookup only: a missing external executor must never silently fall back to builtin.
    return this.adapters.get(kind) ?? null;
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
