import type { DatabaseSync } from 'node:sqlite';
import type { ModelMessage, ToolSet } from 'ai';
import type {
  AgentProfileCard,
  ContentBlock,
  InteractionCardKind,
  InteractionQuestion,
} from '@ailora/protocol';
import type {
  QuiesceRunSandboxJobsFn,
  RunStore,
  RuntimeProgressEvent,
} from '../../orchestrator/index.js';
import type { SubagentRuntimePort } from '../../orchestrator/subagent-tools.js';
import type { IdentityAndMarkdownProjector } from '../../steward/index.js';
import type { CapabilityBridge, FetchRemoteSkillSourceFn } from '../workspace-tools.js';

export interface DeferredTurnCard {
  readonly cardId: string;
  readonly msgId: string;
  readonly cardKind: InteractionCardKind;
  readonly displayTitle: string;
  readonly normalizedQuestions: readonly InteractionQuestion[];
  readonly contentPayload: Record<string, unknown>;
  readonly expiresAt: string | null;
}

export interface RunControlResult {
  readonly ok: boolean;
  readonly status?: string | undefined;
  readonly error?: string | undefined;
  readonly run_id?: string | undefined;
  readonly source_run_id?: string | undefined;
  readonly mode?: 'resume' | 'redo' | undefined;
}

export type RunControlFn = (input: {
  readonly runId: string;
  readonly action: 'pause' | 'resume' | 'cancel';
  readonly mode?: 'resume' | 'redo' | undefined;
  readonly instruction?: string | undefined;
}) => RunControlResult | Promise<RunControlResult>;

export interface InteractionToolsContext {
  readonly db: DatabaseSync;
  readonly runStore: RunStore;
  readonly threadId: string;
  readonly traceId: string;
  /** Verbatim user message text for the current direct turn (ADR-0067 routine source prompt). */
  readonly sourceText?: string | undefined;
  /** Current turn's persisted user message id, used for routine source provenance. */
  readonly sourceMessageId?: string | undefined;
  /** Structural origin taint for inbound-email-triggered turns (ADR-0100). */
  readonly originChannel?: 'inbound_email' | undefined;
  readonly dataDir?: string | undefined;
  readonly flushEvents: () => void;
  readonly capabilityBridge?: CapabilityBridge | undefined;
  readonly onRunSpawned?: (() => void) | undefined;
  readonly runControl?: RunControlFn | undefined;
  readonly quiesceRunSandboxJobs?: QuiesceRunSandboxJobsFn | undefined;
  readonly onProgress?: ((event: RuntimeProgressEvent) => void) | undefined;
  readonly onBlocksEmitted?: ((blocks: readonly ContentBlock[]) => void) | undefined;
  /** Turn-wide registry so repeated present_media calls cannot reuse a declarative block id. */
  readonly emittedDeclarativeBlockIds?: Set<string> | undefined;
  readonly onToolExecuted?:
    | ((info: {
        readonly name: string;
        readonly summary: string;
        readonly ok: boolean;
        readonly meta?: Readonly<Record<string, unknown>> | undefined;
      }) => void)
    | undefined;
  readonly deferCardPersistence?: boolean | undefined;
  readonly onDeferredCard?: ((card: DeferredTurnCard) => void) | undefined;
  readonly onDeskStateChanged?: (() => void) | undefined;
  readonly pluginFetchArchive?:
    ((input: { readonly url: string; readonly sha256: string }) => Promise<Buffer>) | undefined;
  readonly skillFetchSource?: FetchRemoteSkillSourceFn | undefined;
  readonly projector?: IdentityAndMarkdownProjector | undefined;
  /** ADR-0071 thin AgentProfileCards for deterministic external runtime selection. */
  readonly runtimeProfiles?:
    (() => Promise<readonly AgentProfileCard[]> | readonly AgentProfileCard[]) | undefined;
  /** Read-only check for whether non-whitespace visible prose was emitted before a tool step in this turn. */
  readonly hasEmittedVisibleTextBeforeTool?: (() => boolean) | undefined;
  /** ADR-0123: Optional async subagent runtime backing `spawn_subagent`/`send_message`/`manage_subagents`. */
  readonly subagentRuntime?: SubagentRuntimePort | undefined;
  /** ADR-0123: Optional main workspace tools (`read`/`write`/`edit`/`glob`/`grep`/`shell`/`web_search`/`read_skill`/`publish`/`mcp`). */
  readonly mainWorkspaceTools?: ToolSet | undefined;
  /** ADR-0123: Optional main-thread message snapshot provider for `spawn_subagent(context_mode="fork")`. */
  readonly getMainMessages?: (() => readonly ModelMessage[]) | undefined;
}

export interface TurnCardState {
  emittedQuestionCardInTurn: boolean;
  lastQuestionKind: 'question' | 'routine_setup' | 'setup_card' | null;
  lastQuestionTitle: string;
}

export function createTurnCardState(): TurnCardState {
  return {
    emittedQuestionCardInTurn: false,
    lastQuestionKind: null,
    lastQuestionTitle: '',
  };
}

export function resolveUserTimezone(db: DatabaseSync): string {
  try {
    const row = db.prepare('SELECT timezone FROM user_state WHERE id = 1').get() as
      { timezone: string } | undefined;
    const tz = row?.timezone?.trim();
    if (tz && tz !== 'local') return tz;
  } catch {
    // Fall back safely when DB is unavailable or closed.
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
}
