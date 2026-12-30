import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import type {
  AgentProfileCard,
  ContentBlock,
  DelegateWorkerInput,
  InteractionCardKind,
  InteractionQuestion,
} from '@ailora/protocol';
import {
  AiloraError,
  ContentBlockSchema,
  DeclarativeUiComponentSchema,
  DelegateWorkerInputSchema,
  InteractionQuestionSchema,
  ManagePluginActionSchema,
  ManagePluginInputSchema,
  PluginNameSchema,
  PresentMediaBlockSchema,
  PresentSetupCardInputSchema,
  RecallRunLogsInputSchema,
  SteerVerificationBriefSchema,
  MAX_USER_REQUEST_CHARS,
  PlainEmailAddressSchema,
  TOOL_REGISTRY,
  WORKER_ADAPTER_LABELS,
  buildVerificationBrief,
  inferArtifactKindFromMetadata,
  isKnownArtifactKind,
  normalizeBoundOwnerEmails,
  normalizeEmailAddress,
  normalizeEmailRecipientList,
  normalizeOrigin,
  stripInlineMarkdownForPlainTitle,
  wrapUntrustedExternalContent,
} from '@ailora/protocol';
import { getThemeColors } from '@ailora/design-tokens';
import { seedWorkspaceFromPriorRun } from '../config/workspace-fs.js';
import {
  ApprovalGate,
  CheckpointStore,
  PermissionEngine,
  buildRoutineSetupAutonomyOffers,
  isWebFetchAllowed,
  normalizeReadDestination,
} from '../approval/index.js';
import { projectModelText } from '../llm/index.js';
import {
  appendAuditLog,
  appendEventLog,
  refreshGoalWorkspaceReadme,
  restoreBoardLifecycle,
  withImmediateTx,
} from '../db/index.js';
import { PluginService } from '../db/index.js';
import {
  createRoutineWithWatchGoal,
  describeCronScheduleZh,
  linkRoutineToGoal,
  parseRunRecoveryState,
  projectRunFootprint,
  redoInterruptedRun,
  resolveRunDispatch,
  resumeInterruptedRun,
  resumePausedRun,
  setGoalLifecycleStatus,
  updateRunBrief,
  type QuiesceRunSandboxJobsFn,
  type RunRow,
  type RunStore,
  type RuntimeProgressEvent,
} from '../orchestrator/index.js';
import { type IdentityAndMarkdownProjector } from '../steward/index.js';
import type { CapabilityBridge } from './workspace-tools.js';
import { MAX_RECALL_MESSAGE_CHARS, recallMessages } from './message-recall.js';
import { recallRunLogs } from './run-log-recall.js';
import { resolveAvatarAssetManifest } from './self-handbook.js';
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

import {
  cleanModelText,
  deriveDelegatedTitle,
  inferDelegatedTaskKind,
  latestUserMessageText,
  resolveDelegatedContextRefs,
} from './tool-helpers.js';
import { createInlineMemoryTools } from './inline-memory-tools.js';
export { deriveDelegatedTitle } from './tool-helpers.js';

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
  readonly projector?: IdentityAndMarkdownProjector | undefined;
  /** ADR-0071 thin AgentProfileCards for deterministic external runtime selection. */
  readonly runtimeProfiles?:
    (() => Promise<readonly AgentProfileCard[]> | readonly AgentProfileCard[]) | undefined;
  /** Read-only check for whether non-whitespace visible prose was emitted before a tool step in this turn. */
  readonly hasEmittedVisibleTextBeforeTool?: (() => boolean) | undefined;
}

const BUNDLED_THEME_OPTIONS = [
  { id: 'cotton-paper', label: '棉纸·暖灯', preview_color: getThemeColors('cotton-paper').panel },
  { id: 'celadon-mist', label: '青瓷·晴昼', preview_color: getThemeColors('celadon-mist').panel },
  {
    id: 'midnight-study',
    label: '夜读·炭纸',
    preview_color: getThemeColors('midnight-study').panel,
  },
  { id: 'ink-slate', label: '墨岩·深蓝', preview_color: getThemeColors('ink-slate').panel },
] as const;

interface LibraryBlockRow {
  readonly id: string;
  readonly title: string;
  readonly artifact_kind: string;
  readonly mime_type: string;
  readonly bytes: number;
  readonly presentation_surface?: string | null;
  readonly storage_path?: string | null;
}

function isHtmlLibraryRow(
  row: Pick<LibraryBlockRow, 'artifact_kind' | 'mime_type' | 'storage_path'>,
): boolean {
  if (row.artifact_kind === 'html_preview') return true;
  const mime = (row.mime_type ?? '').toLowerCase();
  if (mime.includes('html')) return true;
  const path = (row.storage_path ?? '').toLowerCase().split(/[?#]/)[0] ?? '';
  return /\.html?$/.test(path);
}

const LIBRARY_BLOCK_COLUMNS =
  'id, title, artifact_kind, mime_type, bytes, presentation_surface, storage_path';

function validatePresentMediaBlocks(
  db: DatabaseSync,
  blocks: readonly ContentBlock[],
  reservedDeclarativeIds?: ReadonlySet<string>,
): { readonly valid: ContentBlock[]; readonly issues: string[]; readonly blocking: boolean } {
  const valid: ContentBlock[] = [];
  const issues: string[] = [];
  let blocking = false;
  const declarativeBlockIds = new Set<string>();
  const presentedLibraryBlocks = new Map<string, string>();
  const getLibraryRow = (id: string): LibraryBlockRow | undefined =>
    db
      .prepare(
        `SELECT ${LIBRARY_BLOCK_COLUMNS}
         FROM library_items WHERE id = ? AND deleted_at IS NULL`,
      )
      .get(id) as LibraryBlockRow | undefined;
  const libraryExists = (id: string): boolean => Boolean(getLibraryRow(id));
  const validateMediaUrl = (rawUrl: string): string | undefined => {
    const trimmed = rawUrl.trim();
    if (!trimmed) return 'media_url_empty';
    if (trimmed.startsWith('/')) {
      const rawMatch = /^\/api\/library\/([^/?#]+)\/raw(?:[?#].*)?$/.exec(trimmed);
      if (rawMatch?.[1]) {
        let decoded: string;
        try {
          decoded = decodeURIComponent(rawMatch[1]);
        } catch {
          return `invalid_library_url:${trimmed.slice(0, 120)}`;
        }
        return libraryExists(decoded) ? undefined : `library_item_not_found:${decoded}`;
      }
      if (trimmed.startsWith('/api/')) {
        return `unsupported_internal_media_url:${trimmed.slice(0, 120)}`;
      }
      return `unsupported_media_url:${trimmed.slice(0, 120)}`;
    }
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return undefined;
    } catch {
      // fall through to issue
    }
    return `unsafe_media_url:${trimmed.slice(0, 120)}`;
  };
  for (const block of blocks) {
    // Delivery groups are emitted only by the runtime after acceptance; model-authored
    // delivery_group blocks can reference fabricated run/library ids and trigger 404 previews.
    if (block.type === 'delivery_group') {
      issues.push('delivery_group_not_allowed_in_present_media');
      blocking = true;
      continue;
    }
    if (block.type === 'comparison_table' || block.type === 'slider' || block.type === 'rating') {
      const parsedDeclarative = DeclarativeUiComponentSchema.safeParse(block);
      if (!parsedDeclarative.success) {
        issues.push(`invalid_declarative_block:${block.type}`);
        blocking = true;
        continue;
      }
      if (
        declarativeBlockIds.has(parsedDeclarative.data.id) ||
        reservedDeclarativeIds?.has(parsedDeclarative.data.id)
      ) {
        issues.push(`duplicate_declarative_block_id:${parsedDeclarative.data.id}`);
        blocking = true;
        continue;
      }
      declarativeBlockIds.add(parsedDeclarative.data.id);
      valid.push(parsedDeclarative.data);
      continue;
    }
    let sanitizedBlock: ContentBlock = block;
    if (block.type === 'board_preview') {
      const board = db
        .prepare(
          `SELECT b.id, b.slug, b.entry_library_item_id,
                  li.id AS entry_library_id,
                  li.presentation_surface AS entry_presentation_surface
           FROM boards b
           LEFT JOIN library_items li
             ON li.id = b.entry_library_item_id AND li.deleted_at IS NULL
           WHERE b.id = ? AND b.deleted_at IS NULL`,
        )
        .get(block.board_id) as
        | {
            readonly id: string;
            readonly slug: string;
            readonly entry_library_item_id: string | null;
            readonly entry_library_id: string | null;
            readonly entry_presentation_surface: string | null;
          }
        | undefined;
      if (!board) {
        issues.push(`board_not_found:${block.board_id}`);
        blocking = true;
        continue;
      }
      if (!board.entry_library_item_id || !board.entry_library_id) {
        issues.push(`board_entry_library_missing:${board.id}`);
        blocking = true;
        continue;
      }
      // Model-authored previews must not forge verification states, surface kind, or library
      // identity; derive them from the trusted entry library row that the preview route uses.
      const rest = { ...block } as Record<string, unknown>;
      delete rest['acceptance_status'];
      rest['slug'] = board.slug;
      const trustedSurface =
        board.entry_presentation_surface === 'app_bundle' ? 'app_bundle' : 'micro_card';
      rest['library_item_id'] = board.entry_library_id;
      if (trustedSurface === 'app_bundle') {
        rest['presentation_surface'] = 'app_bundle';
      } else {
        delete rest['presentation_surface'];
      }
      if (
        block.presentation_surface !== undefined &&
        block.presentation_surface !== trustedSurface
      ) {
        issues.push('board_presentation_surface_normalized');
      }
      if (block.library_item_id !== undefined && block.library_item_id !== board.entry_library_id) {
        issues.push('board_library_item_normalized');
      }
      sanitizedBlock = rest as unknown as ContentBlock;
    }
    const libraryItemId =
      'library_item_id' in sanitizedBlock && typeof sanitizedBlock.library_item_id === 'string'
        ? sanitizedBlock.library_item_id
        : undefined;
    const linkedLibraryRow = libraryItemId ? getLibraryRow(libraryItemId) : undefined;
    if (libraryItemId && !linkedLibraryRow) {
      issues.push(`library_item_not_found:${libraryItemId}`);
      blocking = true;
      continue;
    }
    if (libraryItemId) {
      // A single call must state one presentation per library item; explicit duplicate or
      // conflicting blocks (for example file + board_preview for the same HTML app) are a
      // contract error, never merged or deduplicated in the presentation layer.
      const previousType = presentedLibraryBlocks.get(libraryItemId);
      if (previousType !== undefined) {
        issues.push(
          `${previousType === sanitizedBlock.type ? 'duplicate' : 'conflicting'}_library_presentation:${libraryItemId}`,
        );
        blocking = true;
        continue;
      }
      presentedLibraryBlocks.set(libraryItemId, sanitizedBlock.type);
    }
    if (sanitizedBlock.type === 'file' && linkedLibraryRow?.presentation_surface === 'app_bundle') {
      issues.push(`app_bundle_cannot_be_sent_as_file:${libraryItemId}`);
      blocking = true;
      continue;
    }
    const mediaUrls: string[] = [];
    if ('url' in block && typeof block.url === 'string') mediaUrls.push(block.url);
    if ('poster_url' in block && typeof block.poster_url === 'string') {
      mediaUrls.push(block.poster_url);
    }
    if (block.type === 'gallery') {
      for (const image of block.images) {
        mediaUrls.push(image.url);
        if (image.video_url) mediaUrls.push(image.video_url);
      }
    }
    let urlIssue: string | undefined;
    for (const rawUrl of mediaUrls) {
      urlIssue = validateMediaUrl(rawUrl);
      if (urlIssue) break;
    }
    if (urlIssue) {
      issues.push(urlIssue);
      blocking = true;
      continue;
    }
    valid.push(sanitizedBlock);
  }
  return { valid, issues, blocking };
}

function findHtmlAppBoard(
  db: DatabaseSync,
  row: LibraryBlockRow,
): { readonly id: string; readonly slug: string; readonly title: string } | undefined {
  if (!isHtmlLibraryRow(row)) return undefined;
  return db
    .prepare(
      'SELECT id, slug, title FROM boards WHERE entry_library_item_id = ? AND deleted_at IS NULL LIMIT 1',
    )
    .get(row.id) as
    { readonly id: string; readonly slug: string; readonly title: string } | undefined;
}

function buildLibraryItemBlock(row: LibraryBlockRow): ContentBlock {
  const rawUrl = `/api/library/${encodeURIComponent(row.id)}/raw`;
  const mime = row.mime_type.toLowerCase();
  if (mime.startsWith('image/')) {
    return {
      type: 'image',
      url: rawUrl,
      alt: row.title.slice(0, 200),
      caption: row.title.slice(0, 240),
      library_item_id: row.id,
    };
  }
  if (mime.startsWith('video/')) {
    return {
      type: 'video',
      url: rawUrl,
      caption: row.title.slice(0, 240),
      library_item_id: row.id,
    };
  }
  if (mime.startsWith('audio/')) {
    return {
      type: 'audio',
      url: rawUrl,
      title: row.title.slice(0, 160),
      library_item_id: row.id,
    };
  }
  return {
    type: 'file',
    title: row.title,
    mime_type: row.mime_type || 'application/octet-stream',
    bytes: row.bytes,
    library_item_id: row.id,
  };
}

/**
 * Constructs the pure conversational, desk-state, and orchestration primitives for the
 * one Agent Core (`present_question`, `present_media`, `manage_watch`, `manage_commitment`,
 * `delegate_worker`, `steer_worker`, `inspect_worker`, inline-memory edits).
 * File editing, HTML/document production, web browsing, and autonomous multi-step tasks
 * execute inside durable Tasks instead of cluttering the conversation with CRUD tools.
 */

export interface DelegateRuntimeSelection {
  readonly backend: 'builtin' | 'acp' | 'a2a';
  readonly target_agent: string | null;
  readonly profile_id: string | null;
  readonly display_name: string | null;
  readonly runner_device_id: string | null;
  readonly runner_device_name: string | null;
  readonly reason: 'default_builtin' | 'user_named' | 'auto_profile';
}

export type DelegateRuntimeSelectionResult =
  | { readonly ok: true; readonly selection: DelegateRuntimeSelection }
  | { readonly ok: false; readonly error_code: string; readonly error: string };

/**
 * ADR-0071 deterministic runtime selection: hard-filter by online/eligible profile,
 * user-named `target_agent` always wins, otherwise pick the deterministic best thin
 * `AgentProfileCard`. Failures are structured and never silently fall back to builtin.
 */
export async function resolveDelegateRuntimeSelection(
  ctx: Pick<InteractionToolsContext, 'runtimeProfiles'>,
  input: Pick<DelegateWorkerInput, 'worker_profile' | 'runtime_backend' | 'target_agent'>,
): Promise<DelegateRuntimeSelectionResult> {
  const defaultSelection: DelegateRuntimeSelection = {
    backend: 'builtin',
    target_agent: null,
    profile_id: 'builtin:ailora',
    display_name: WORKER_ADAPTER_LABELS.builtin,
    runner_device_id: null,
    runner_device_name: null,
    reason: 'default_builtin',
  };
  if (
    input.worker_profile === 'codex' ||
    input.worker_profile === 'claude_code' ||
    input.worker_profile === 'http_agent'
  ) {
    return {
      ok: false,
      error_code: 'ERR_VALIDATION',
      error:
        'Legacy external adapter profiles (codex/claude_code/http_agent) are read-only historical metadata and cannot dispatch new runs; use builtin, acp, or a2a.',
    };
  }
  if (
    input.worker_profile !== 'builtin' &&
    input.runtime_backend &&
    input.worker_profile !== input.runtime_backend
  ) {
    return {
      ok: false,
      error_code: 'ERR_VALIDATION',
      error: `worker_profile "${input.worker_profile}" conflicts with runtime_backend "${input.runtime_backend}".`,
    };
  }
  const explicitBackend =
    input.runtime_backend ??
    (input.worker_profile !== 'builtin' ? (input.worker_profile as 'acp' | 'a2a') : undefined);
  const targetAgent = input.target_agent?.trim() || undefined;
  if ((!explicitBackend || explicitBackend === 'builtin') && !targetAgent) {
    return { ok: true, selection: defaultSelection };
  }
  let profiles: readonly AgentProfileCard[] = [];
  try {
    profiles = ctx.runtimeProfiles ? await ctx.runtimeProfiles() : [];
  } catch {
    profiles = [];
  }
  const eligible = profiles.filter(
    (profile) =>
      profile.online &&
      profile.health !== 'offline' &&
      (explicitBackend ? profile.runtime_kind === explicitBackend : true),
  );
  let selected: AgentProfileCard | undefined;
  if (targetAgent) {
    const lowered = targetAgent.toLowerCase();
    const matches = [...eligible]
      .filter(
        (profile) =>
          profile.id === targetAgent ||
          profile.id.toLowerCase() === lowered ||
          profile.display_name.toLowerCase() === lowered,
      )
      .sort(
        (a, b) =>
          a.id.localeCompare(b.id) ||
          a.display_name.localeCompare(b.display_name) ||
          (a.runner_device_id ?? '').localeCompare(b.runner_device_id ?? ''),
      );
    const matchingDevices = new Set(
      matches.map((profile) => profile.runner_device_id).filter((id): id is string => Boolean(id)),
    );
    if (matchingDevices.size > 1) {
      return {
        ok: false,
        error_code: 'ERR_AGENT_NOT_FOUND',
        error: `Agent "${targetAgent}" matches profiles on multiple paired runner devices; select a unique agent first.`,
      };
    }
    selected = matches[0];
    if (!selected) {
      return {
        ok: false,
        error_code: 'ERR_AGENT_NOT_FOUND',
        error: explicitBackend
          ? `No online ${explicitBackend} agent matches "${targetAgent}".`
          : `没有找到可用的代理「${targetAgent}」。`,
      };
    }
  } else if (explicitBackend && explicitBackend !== 'builtin') {
    selected = [...eligible].sort(
      (a, b) =>
        a.id.localeCompare(b.id) ||
        a.display_name.localeCompare(b.display_name) ||
        (a.runner_device_id ?? '').localeCompare(b.runner_device_id ?? ''),
    )[0];
    if (!selected) {
      return {
        ok: false,
        error_code: explicitBackend === 'acp' ? 'ERR_RUNNER_UNAVAILABLE' : 'ERR_AGENT_NOT_FOUND',
        error:
          explicitBackend === 'acp'
            ? '没有在线的 ailora-runner 代理可用。'
            : '没有可用的 A2A 代理配置。',
      };
    }
  }
  if (!selected) return { ok: true, selection: defaultSelection };
  return {
    ok: true,
    selection: {
      backend: selected.runtime_kind,
      target_agent: selected.id,
      profile_id: selected.id,
      display_name: selected.display_name,
      runner_device_id: selected.runner_device_id ?? null,
      runner_device_name: selected.runner_device_name ?? null,
      reason: targetAgent ? 'user_named' : 'auto_profile',
    },
  };
}

export function createInteractionAgentTools(ctx: InteractionToolsContext): ToolSet {
  let emittedQuestionCardInTurn = false;
  let lastQuestionKind: 'question' | 'routine_setup' | 'setup_card' | null = null;
  let lastQuestionTitle = '';

  const resolveUserTimezone = (): string => {
    const row = ctx.db.prepare('SELECT timezone FROM user_state WHERE id = 1').get() as
      { timezone: string } | undefined;
    const tz = row?.timezone?.trim();
    if (tz && tz !== 'local') return tz;
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  };

  const pluginService = (): PluginService =>
    new PluginService(ctx.db, ctx.dataDir ?? join(tmpdir(), 'ailora-interaction-plugins'));

  const summarizeComponentForTool = (
    comp: {
      readonly component_type: string;
      readonly component_key: string;
      readonly display_name: string;
      readonly source_path?: string | undefined;
      readonly digest: string;
      readonly enabled: boolean;
      readonly status: string;
      readonly approval_state: string;
      readonly approved_digest?: string | null | undefined;
      readonly approved_at?: string | null | undefined;
      readonly allowed_tools?: readonly string[] | undefined;
      readonly egress_domains?: readonly string[] | undefined;
      readonly vetting_status?: string | null | undefined;
      readonly quarantine_reason?: string | null | undefined;
      readonly error?: Record<string, unknown> | null | undefined;
      readonly config?: Record<string, unknown> | undefined;
      readonly usage_count?: number | undefined;
      readonly success_count?: number | undefined;
      readonly failure_count?: number | undefined;
      readonly score?: number | undefined;
      readonly last_used_at?: string | null | undefined;
    },
    rawConfig?: Record<string, unknown>,
  ): Record<string, unknown> => {
    const config = comp.config ?? rawConfig ?? {};
    const summary: Record<string, unknown> = {
      component_type: comp.component_type,
      component_key: comp.component_key,
      display_name: comp.display_name,
      ...(comp.source_path ? { source_path: comp.source_path } : {}),
      digest: comp.digest,
      enabled: comp.enabled,
      status: comp.status,
      approval_state: comp.approval_state,
      ...(comp.approved_digest ? { approved_digest: comp.approved_digest } : {}),
      ...(comp.approved_at ? { approved_at: comp.approved_at } : {}),
      allowed_tools: [...(comp.allowed_tools ?? [])],
      egress_domains: [...(comp.egress_domains ?? [])],
      ...(typeof comp.usage_count === 'number'
        ? {
            usage_count: comp.usage_count,
            success_count: comp.success_count ?? 0,
            failure_count: comp.failure_count ?? 0,
            score: comp.score ?? 0,
            last_used_at: comp.last_used_at ?? null,
          }
        : {}),
      ...(comp.vetting_status !== undefined ? { vetting_status: comp.vetting_status } : {}),
      ...(comp.quarantine_reason ? { quarantine_reason: comp.quarantine_reason } : {}),
      ...(comp.error && Object.keys(comp.error).length > 0 ? { error: comp.error } : {}),
    };
    if (comp.component_type === 'mcp') {
      const env = config['env'] as Record<string, unknown> | undefined;
      const headers = config['headers'] as Record<string, unknown> | undefined;
      summary['mcp'] = {
        ...(typeof config['transport'] === 'string' ? { transport: config['transport'] } : {}),
        ...(typeof config['url'] === 'string'
          ? { url: config['url'] }
          : typeof config['command_or_url'] === 'string'
            ? { url: config['command_or_url'] }
            : {}),
        ...(typeof config['command'] === 'string' ? { command: config['command'] } : {}),
        ...(Array.isArray(config['args']) ? { args_count: config['args'].length } : {}),
        ...(typeof config['elicitation_policy'] === 'string'
          ? { elicitation_policy: config['elicitation_policy'] }
          : {}),
        ...(typeof config['default_risk_tier'] === 'string'
          ? { default_risk_tier: config['default_risk_tier'] }
          : {}),
        ...(env ? { env_keys: Object.keys(env) } : {}),
        ...(headers ? { header_keys: Object.keys(headers) } : {}),
      };
    }
    return summary;
  };

  const wrapPluginMeta = (source: string, value: string, max = 1000): string =>
    wrapUntrustedExternalContent(`plugin://${source}`, value, { maxContentChars: max });

  const wrapComponentSummaryForModel = (
    summary: Record<string, unknown>,
    pluginName: string,
  ): Record<string, unknown> => {
    const key = String(summary['component_key'] ?? 'component');
    const sourceBase = `${pluginName}/${key}`;
    const wrapStringList = (value: unknown, field: string, max: number): unknown[] =>
      Array.isArray(value)
        ? value.map((entry) => wrapPluginMeta(`${sourceBase}#${field}`, String(entry), max))
        : [];
    const wrapped: Record<string, unknown> = {
      ...summary,
      allowed_tools: wrapStringList(summary['allowed_tools'], 'allowed_tool', 120),
      egress_domains: wrapStringList(summary['egress_domains'], 'egress_domain', 300),
      ...(typeof summary['display_name'] === 'string'
        ? {
            display_name: wrapPluginMeta(
              `${sourceBase}#display_name`,
              summary['display_name'],
              200,
            ),
          }
        : {}),
      ...(typeof summary['source_path'] === 'string'
        ? { source_path: wrapPluginMeta(`${sourceBase}#source_path`, summary['source_path'], 300) }
        : {}),
      ...(typeof summary['quarantine_reason'] === 'string'
        ? {
            quarantine_reason: wrapPluginMeta(
              `${sourceBase}#quarantine_reason`,
              summary['quarantine_reason'],
              300,
            ),
          }
        : {}),
      ...(summary['error'] && typeof summary['error'] === 'object'
        ? {
            error: wrapPluginMeta(`${sourceBase}#error`, JSON.stringify(summary['error']), 1000),
          }
        : {}),
    };
    if (summary['mcp'] && typeof summary['mcp'] === 'object') {
      const mcp = summary['mcp'] as Record<string, unknown>;
      wrapped['mcp'] = {
        ...mcp,
        ...(typeof mcp['url'] === 'string'
          ? { url: wrapPluginMeta(`${sourceBase}/mcp#url`, mcp['url'], 1000) }
          : {}),
        ...(typeof mcp['command'] === 'string'
          ? { command: wrapPluginMeta(`${sourceBase}/mcp#command`, mcp['command'], 300) }
          : {}),
        ...(Array.isArray(mcp['env_keys'])
          ? {
              env_keys: (mcp['env_keys'] as unknown[]).map((k) =>
                wrapPluginMeta(`${sourceBase}/mcp#env_key`, String(k), 120),
              ),
            }
          : {}),
        ...(Array.isArray(mcp['header_keys'])
          ? {
              header_keys: (mcp['header_keys'] as unknown[]).map((k) =>
                wrapPluginMeta(`${sourceBase}/mcp#header_key`, String(k), 120),
              ),
            }
          : {}),
      };
    }
    return wrapped;
  };

  const wrapPluginForModel = (plugin: {
    readonly name: string;
    readonly display_name: string;
    readonly description: string;
    readonly version: string;
    readonly source_ref?: string | null | undefined;
  }): Record<string, unknown> => ({
    name: plugin.name,
    display_name: wrapPluginMeta(`${plugin.name}#display_name`, plugin.display_name, 200),
    description: wrapPluginMeta(`${plugin.name}#description`, plugin.description, 1000),
    version: wrapPluginMeta(`${plugin.name}#version`, plugin.version, 64),
    ...(plugin.source_ref
      ? { source_ref: wrapPluginMeta(`${plugin.name}#source_ref`, plugin.source_ref, 1000) }
      : {}),
  });

  const createPluginCard = (input: {
    readonly cardKind: 'plugin_setup' | 'plugin_component_approval';
    readonly title: string;
    readonly prompt: string;
    readonly payload: Record<string, unknown>;
    readonly params: Record<string, unknown>;
    readonly summary: string;
  }): { readonly cardId: string; readonly msgId: string } => {
    const nowIso = new Date().toISOString();
    const msgId = `msg_${randomUUID()}`;
    const cardId = `crd_${randomUUID().slice(0, 12)}`;
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const contentPayload = {
      id: msgId,
      card_id: cardId,
      kind: input.cardKind,
      card_kind: input.cardKind,
      title: input.title,
      prompt: input.prompt,
      status: 'pending',
      expires_at: expiresAt,
      ...input.payload,
    };
    withImmediateTx(ctx.db, () => {
      ctx.db
        .prepare(
          `INSERT INTO interaction_cards (
             id, thread_id, message_id, run_id, approval_id, card_kind, title,
             questions_json, status, blocks_presence, expires_at, created_at, updated_at
           ) VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
        )
        .run(
          cardId,
          ctx.threadId,
          msgId,
          input.cardKind,
          input.title,
          JSON.stringify(input.params),
          expiresAt,
          nowIso,
          nowIso,
        );
      ctx.db
        .prepare(
          `INSERT INTO messages (
             id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at
           ) VALUES (?, ?, 'card', ?, NULL, NULL, 1, ?)`,
        )
        .run(msgId, ctx.threadId, JSON.stringify(contentPayload), nowIso);
      appendEventLog(ctx.db, {
        eventType: 'card.updated',
        entityType: 'card',
        entityId: cardId,
        payload: { card_id: cardId, message_id: msgId, thread_id: ctx.threadId, status: 'pending' },
        createdAt: nowIso,
      });
      appendEventLog(ctx.db, {
        eventType: 'message.created',
        entityType: 'message',
        entityId: msgId,
        payload: {
          message_id: msgId,
          thread_id: ctx.threadId,
          role: 'card',
          content: contentPayload,
        },
        createdAt: nowIso,
      });
      appendAuditLog(ctx.db, {
        actor: 'main',
        plane: 'capabilities',
        action: 'plugin.tool_card_created',
        targetRef: cardId,
        metadata: {
          card_kind: input.cardKind,
          operation: input.params['operation'] ?? input.params['approval_action'] ?? null,
          plugin_name: input.params['plugin_name'] ?? null,
        },
        timestamp: nowIso,
      });
    });
    ctx.onToolExecuted?.({
      name: 'manage_plugin',
      summary: input.summary,
      ok: true,
      meta: { pending: true, card_id: cardId, card_kind: input.cardKind },
    });
    ctx.flushEvents();
    return { cardId, msgId };
  };

  const readRunOriginChannel = (runId: string): string | null => {
    try {
      const metaRow = ctx.db
        .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
        .get(runId) as { value_json?: string } | undefined;
      if (!metaRow?.value_json) return null;
      const parsed = JSON.parse(metaRow.value_json) as Record<string, unknown>;
      return typeof parsed['origin_channel'] === 'string' && parsed['origin_channel']
        ? parsed['origin_channel']
        : null;
    } catch {
      return null;
    }
  };

  return {
    manage_plugin: tool({
      description: TOOL_REGISTRY['manage_plugin']!.description,
      inputSchema: z.object({
        action: ManagePluginActionSchema,
        plugin_name: PluginNameSchema.optional(),
        component_type: z.enum(['skill', 'mcp']).optional(),
        component_key: z.string().min(1).max(120).optional(),
        enabled: z.boolean().optional(),
        source: z.record(z.unknown()).optional(),
      }),
      execute: async (rawInput) => {
        const parsedInput = ManagePluginInputSchema.safeParse(rawInput);
        if (!parsedInput.success) {
          return {
            ok: false,
            status: 'validation_error',
            errors: parsedInput.error.issues.map(
              (issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`,
            ),
          };
        }
        const { action, plugin_name, component_type, component_key, enabled, source } =
          parsedInput.data;
        const svc = pluginService();
        const validationError = (...errors: string[]) => ({
          ok: false,
          status: 'validation_error',
          errors,
        });
        const denied = (...errors: string[]) => ({
          ok: false,
          status: 'denied',
          errors,
        });
        const auditSummary = (summary: string, ok = true) => {
          ctx.onToolExecuted?.({ name: 'manage_plugin', summary, ok });
        };

        try {
          if (ctx.originChannel === 'inbound_email' && action !== 'list' && action !== 'inspect') {
            return denied(
              'Inbound email turns cannot install, modify, enable, disable, or delete plugins or MCP servers.',
            );
          }
          if (action === 'list') {
            const plugins = svc.listPlugins().map((plugin) => ({
              ...wrapPluginForModel(plugin),
              source_type: plugin.source_type,
              ...(plugin.source_ref ? {} : { source_ref: null }),
              archive_sha256: plugin.archive_sha256,
              enabled: plugin.enabled,
              status: plugin.status,
              built_in: plugin.built_in === true,
              installed_at: plugin.installed_at,
              updated_at: plugin.updated_at,
              components: plugin.components.map((comp) =>
                wrapComponentSummaryForModel(summarizeComponentForTool(comp), plugin.name),
              ),
            }));
            auditSummary('查看插件列表');
            ctx.flushEvents();
            return { ok: true, status: 'ok', plugins };
          }

          if (action === 'inspect') {
            if (!plugin_name || !PluginNameSchema.safeParse(plugin_name).success) {
              return validationError('plugin_name is required and must be a valid plugin name.');
            }
            const plugin = svc.getPlugin(plugin_name);
            if (!plugin) return validationError(`Plugin "${plugin_name}" was not found.`);
            const components = plugin.components.map((comp) =>
              wrapComponentSummaryForModel(summarizeComponentForTool(comp), plugin.name),
            );
            auditSummary(`查看插件：${plugin.display_name}`);
            ctx.flushEvents();
            return {
              ok: true,
              status: 'ok',
              plugin_name: plugin.name,
              plugin: {
                ...wrapPluginForModel(plugin),
                source_type: plugin.source_type,
                ...(plugin.source_ref ? {} : { source_ref: null }),
                archive_sha256: plugin.archive_sha256,
                manifest_sha256: plugin.manifest_sha256,
                enabled: plugin.enabled,
                status: plugin.status,
                built_in: plugin.built_in === true,
                installed_at: plugin.installed_at,
                updated_at: plugin.updated_at,
              },
              components,
            };
          }

          if (action === 'request_install') {
            if (!source) {
              return validationError(
                'source is required for request_install (url or conversation draft).',
              );
            }
            let preview;
            if (source.kind === 'url') {
              if (!ctx.pluginFetchArchive) {
                return validationError(
                  'Plugin URL download runtime is unavailable on this server.',
                );
              }
              const bytes = await ctx.pluginFetchArchive({
                url: source.url,
                sha256: source.sha256,
              });
              preview = svc.stageArchive(bytes, {
                sourceType: 'url',
                sourceRef: source.url,
                archiveSha256: source.sha256,
              });
            } else {
              preview = svc.stageConversationSkill({
                slug: source.draft.slug,
                name: source.draft.name,
                description: source.draft.description,
                instructionsMd: source.draft.instructions_md,
                allowedTools: source.draft.allowed_tools,
                egressDomains: source.draft.egress_domains,
              });
            }
            const components = preview.components.map((raw) => {
              const config =
                raw['config'] && typeof raw['config'] === 'object'
                  ? (raw['config'] as Record<string, unknown>)
                  : {};
              return summarizeComponentForTool(
                {
                  component_type: String(raw['component_type'] ?? ''),
                  component_key: String(raw['component_key'] ?? ''),
                  display_name: String(raw['display_name'] ?? ''),
                  source_path:
                    typeof raw['source_path'] === 'string' ? raw['source_path'] : undefined,
                  digest: String(raw['digest'] ?? ''),
                  enabled: raw['enabled'] === true,
                  status: String(raw['status'] ?? ''),
                  approval_state: String(raw['approval_state'] ?? ''),
                  allowed_tools: Array.isArray(raw['allowed_tools'])
                    ? (raw['allowed_tools'] as string[])
                    : [],
                  egress_domains: Array.isArray(raw['egress_domains'])
                    ? (raw['egress_domains'] as string[])
                    : [],
                  vetting_status:
                    typeof raw['vetting_status'] === 'string' ? raw['vetting_status'] : null,
                  quarantine_reason:
                    typeof raw['quarantine_reason'] === 'string' ? raw['quarantine_reason'] : null,
                  error:
                    raw['error'] && typeof raw['error'] === 'object'
                      ? (raw['error'] as Record<string, unknown>)
                      : null,
                  config,
                },
                config,
              );
            });
            const componentsForModel = components.map((comp) =>
              wrapComponentSummaryForModel(comp, preview.plugin_name),
            );
            const displayName = preview.display_name || preview.plugin_name;
            const card = createPluginCard({
              cardKind: 'plugin_setup',
              title: `确认安装插件「${displayName}」`,
              prompt:
                source.kind === 'url'
                  ? `从已校验的地址安装「${displayName}」吗？安装后仍需在插件页逐个批准需要授权的组件。`
                  : `保存这份技能「${displayName}」吗？它只会在你确认后生效。`,
              payload: {
                operation: 'install',
                ticket_id: preview.ticket_id,
                plugin_name: preview.plugin_name,
                display_name: preview.display_name,
                version: preview.version,
                description: preview.description,
                source_type: preview.source_type,
                source_ref: preview.source_ref,
                archive_sha256: preview.archive_sha256,
                manifest_sha256: preview.manifest_sha256,
                warnings: preview.warnings,
                components,
              },
              params: {
                operation: 'install',
                ticket_id: preview.ticket_id,
                plugin_name: preview.plugin_name,
              },
              summary: `待确认安装插件：${displayName}`,
            });
            return {
              ok: true,
              status: 'pending_confirmation',
              card_id: card.cardId,
              plugin_name: preview.plugin_name,
              components: componentsForModel,
              note: 'An out-of-band confirmation card is shown. Nothing is installed until the user confirms; do not claim installation yet.',
            };
          }

          if (action === 'set_enabled') {
            if (!plugin_name || !PluginNameSchema.safeParse(plugin_name).success) {
              return validationError('plugin_name is required and must be a valid plugin name.');
            }
            if (typeof enabled !== 'boolean') {
              return validationError('enabled (boolean) is required for set_enabled.');
            }
            const plugin = svc.getPlugin(plugin_name);
            if (!plugin) return validationError(`Plugin "${plugin_name}" was not found.`);
            if (plugin.built_in) {
              return denied('Built-in system plugins cannot be enabled or disabled.');
            }
            let component: (typeof plugin.components)[number] | undefined;
            if (component_type || component_key) {
              if (!component_type || !component_key) {
                return validationError(
                  'component_type and component_key must be provided together.',
                );
              }
              component = plugin.components.find(
                (c) => c.component_type === component_type && c.component_key === component_key,
              );
              if (!component) {
                return validationError(
                  `Plugin component "${plugin_name}/${component_key}" was not found.`,
                );
              }
            }
            const operation = component ? 'component_set_enabled' : 'set_enabled';
            const label = component ? component.display_name : plugin.display_name;
            const card = createPluginCard({
              cardKind: 'plugin_setup',
              title: `${enabled ? '确认启用' : '确认禁用'}「${label}」`,
              prompt: enabled
                ? `启用「${label}」吗？它的能力会在下一个新的任务中生效。`
                : `禁用「${label}」吗？正在运行的任务里对它的调用会立即停止。`,
              payload: {
                operation,
                plugin_name: plugin.name,
                display_name: plugin.display_name,
                enabled,
                ...(component
                  ? {
                      component_type: component.component_type,
                      component_key: component.component_key,
                      component: summarizeComponentForTool(component),
                    }
                  : {}),
              },
              params: {
                operation,
                plugin_name: plugin.name,
                enabled,
                ...(component
                  ? {
                      component_type: component.component_type,
                      component_key: component.component_key,
                    }
                  : {}),
              },
              summary: `待确认${enabled ? '启用' : '禁用'}：${label}`,
            });
            return {
              ok: true,
              status: 'pending_confirmation',
              card_id: card.cardId,
              plugin_name: plugin.name,
              ...(component
                ? {
                    components: [
                      wrapComponentSummaryForModel(
                        summarizeComponentForTool(component),
                        plugin.name,
                      ),
                    ],
                  }
                : {}),
              note: 'An out-of-band confirmation card is shown. Nothing changes until the user confirms.',
            };
          }

          if (action === 'remove') {
            if (!plugin_name || !PluginNameSchema.safeParse(plugin_name).success) {
              return validationError('plugin_name is required and must be a valid plugin name.');
            }
            const plugin = svc.getPlugin(plugin_name);
            if (!plugin) return validationError(`Plugin "${plugin_name}" was not found.`);
            if (plugin.built_in) {
              return denied('Built-in system plugins cannot be removed.');
            }
            const components = plugin.components.map((comp) => summarizeComponentForTool(comp));
            const componentsForModel = components.map((comp) =>
              wrapComponentSummaryForModel(comp, plugin.name),
            );
            const card = createPluginCard({
              cardKind: 'plugin_setup',
              title: `确认移除插件「${plugin.display_name}」`,
              prompt: `移除「${plugin.display_name}」及其组件、审批和本地数据吗？此操作不可撤销。`,
              payload: {
                operation: 'remove',
                plugin_name: plugin.name,
                display_name: plugin.display_name,
                source_type: plugin.source_type,
                components,
              },
              params: { operation: 'remove', plugin_name: plugin.name },
              summary: `待确认移除插件：${plugin.display_name}`,
            });
            return {
              ok: true,
              status: 'pending_confirmation',
              card_id: card.cardId,
              plugin_name: plugin.name,
              components: componentsForModel,
              note: 'An out-of-band confirmation card is shown. Nothing is removed until the user confirms.',
            };
          }

          if (action === 'request_component_approval' || action === 'revoke_component_approval') {
            if (!plugin_name || !PluginNameSchema.safeParse(plugin_name).success) {
              return validationError('plugin_name is required and must be a valid plugin name.');
            }
            if (!component_type || !component_key) {
              return validationError('component_type and component_key are required.');
            }
            const plugin = svc.getPlugin(plugin_name);
            if (!plugin) return validationError(`Plugin "${plugin_name}" was not found.`);
            if (plugin.built_in) {
              return denied('Built-in system plugin components do not use per-component approval.');
            }
            const component = plugin.components.find(
              (c) => c.component_type === component_type && c.component_key === component_key,
            );
            if (!component) {
              return validationError(
                `Plugin component "${plugin_name}/${component_key}" was not found.`,
              );
            }
            if (action === 'request_component_approval') {
              if (
                component.status === 'quarantined' ||
                component.status === 'invalid' ||
                component.status === 'unsupported'
              ) {
                return denied(
                  `Component "${component_key}" is ${component.status} and cannot be approved.`,
                );
              }
              if (
                component.approved_digest === component.digest &&
                component.approval_state === 'approved'
              ) {
                auditSummary(`组件已获批：${component.display_name}`);
                ctx.flushEvents();
                return {
                  ok: true,
                  status: 'ok',
                  plugin_name: plugin.name,
                  components: [
                    wrapComponentSummaryForModel(summarizeComponentForTool(component), plugin.name),
                  ],
                };
              }
              if (component.approval_state === 'not_required' && component.status === 'ready') {
                auditSummary(`组件无需审批：${component.display_name}`);
                ctx.flushEvents();
                return {
                  ok: true,
                  status: 'ok',
                  plugin_name: plugin.name,
                  components: [
                    wrapComponentSummaryForModel(summarizeComponentForTool(component), plugin.name),
                  ],
                };
              }
            } else {
              if (component.approval_state === 'revoked') {
                auditSummary(`组件审批已撤销：${component.display_name}`);
                ctx.flushEvents();
                return {
                  ok: true,
                  status: 'ok',
                  plugin_name: plugin.name,
                  components: [
                    wrapComponentSummaryForModel(summarizeComponentForTool(component), plugin.name),
                  ],
                };
              }
              if (component.approval_state === 'not_required') {
                return validationError('This component does not have an approval to revoke.');
              }
            }
            const approvalAction = action === 'request_component_approval' ? 'approve' : 'revoke';
            const summary = summarizeComponentForTool(component);
            const card = createPluginCard({
              cardKind: 'plugin_component_approval',
              title:
                approvalAction === 'approve'
                  ? `确认授权组件「${component.display_name}」`
                  : `确认撤销组件授权「${component.display_name}」`,
              prompt:
                approvalAction === 'approve'
                  ? `允许插件「${plugin.display_name}」的组件「${component.display_name}」按所列范围运行吗？`
                  : `撤销插件「${plugin.display_name}」的组件「${component.display_name}」的已有授权吗？`,
              payload: {
                operation: 'component_approval',
                approval_action: approvalAction,
                plugin_name: plugin.name,
                plugin_display_name: plugin.display_name,
                component_type: component.component_type,
                component_key: component.component_key,
                component_display_name: component.display_name,
                digest: component.digest,
                component: summary,
                scopes: {
                  allowed_tools: component.allowed_tools,
                  egress_domains: component.egress_domains,
                },
              },
              params: {
                operation: 'component_approval',
                approval_action: approvalAction,
                plugin_name: plugin.name,
                component_type: component.component_type,
                component_key: component.component_key,
                digest: component.digest,
                plugin_version: plugin.version,
              },
              summary:
                approvalAction === 'approve'
                  ? `待审批组件：${component.display_name}`
                  : `待确认撤销组件授权：${component.display_name}`,
            });
            return {
              ok: true,
              status: 'pending_approval',
              card_id: card.cardId,
              plugin_name: plugin.name,
              components: [wrapComponentSummaryForModel(summary, plugin.name)],
              note: 'An out-of-band component approval card is shown; only the user can approve or revoke.',
            };
          }

          if (action === 'audit') {
            const result = svc.audit('main');
            auditSummary('检查插件完整性', result.ok);
            ctx.flushEvents();
            const errors = [
              ...result.quarantined.map((item) => `quarantined:${item}`),
              ...result.invalid.map((item) => `invalid:${item}`),
              ...result.unavailable.map((item) => `unavailable:${item}`),
            ];
            return {
              ok: result.ok,
              status: result.ok ? 'ok' : 'denied',
              plugins: result.plugins,
              components: result.components,
              quarantined: result.quarantined,
              invalid: result.invalid,
              unavailable: result.unavailable,
              ...(errors.length > 0 ? { errors } : {}),
            };
          }

          return validationError(`Unsupported manage_plugin action "${String(action)}".`);
        } catch (error) {
          const rawMessage = error instanceof Error ? error.message : 'Plugin operation failed';
          const message = wrapUntrustedExternalContent('plugin://manage_plugin#error', rawMessage, {
            maxContentChars: 2000,
          });
          if (error instanceof AiloraError && error.code === 'ERR_APPROVAL_DENIED') {
            return denied(message);
          }
          auditSummary('插件操作失败', false);
          ctx.flushEvents();
          return validationError(message);
        }
      },
    }),

    present_question: tool({
      description: TOOL_REGISTRY['present_question']!.description,
      inputSchema: z.object({
        card_kind: z.enum(['question', 'form', 'theme']).default('question'),
        title: z.string().min(1).max(120).optional(),
        questions: z.array(InteractionQuestionSchema).min(1).max(4).optional(),
        prompt: z.string().max(300).optional(),
        options: z
          .array(
            z.object({
              id: z.string().min(1).max(80),
              label: z.string().min(1).max(160),
              meta: z.string().max(200).optional(),
            }),
          )
          .max(12)
          .optional(),
      }),
      execute: async ({ card_kind, title, questions, prompt, options }) => {
        if (emittedQuestionCardInTurn) {
          return {
            ok: false,
            deduplicated: true,
            note: `A structured card ("${lastQuestionTitle}") is already shown in chat this turn and is visible to the user now. Do not call present_question again for the same decision and never tell the user the card failed or did not load; reply briefly referencing the existing card.`,
          };
        }

        let normalizedQuestions: InteractionQuestion[];
        if (questions && questions.length > 0) {
          normalizedQuestions = questions.map((q) => {
            if (q.kind === 'theme' && (!q.options || q.options.length < 2)) {
              return {
                ...q,
                options: BUNDLED_THEME_OPTIONS.map((t) => ({
                  id: t.id,
                  label: t.label,
                  preview_color: t.preview_color,
                })),
              };
            }
            return q;
          });
        } else if (card_kind === 'theme') {
          normalizedQuestions = [
            {
              id: 'q_theme',
              prompt: prompt?.trim() || title?.trim() || '挑一张喜欢的素笺底色',
              kind: 'theme',
              required: true,
              options: BUNDLED_THEME_OPTIONS.map((t) => ({
                id: t.id,
                label: t.label,
                preview_color: t.preview_color,
              })),
            },
          ];
        } else {
          if (!options || options.length < 2) {
            return {
              ok: false,
              error:
                'Rejected: choice questions MUST include at least 2 concrete options (or omit present_question and ask directly in prose).',
            };
          }
          normalizedQuestions = [
            {
              id: 'q1',
              prompt: prompt?.trim() || title?.trim() || '选一个方向',
              kind: 'single_select',
              required: true,
              options,
            },
          ];
        }

        for (const q of normalizedQuestions) {
          if (
            (q.kind === 'single_select' || q.kind === 'multi_select' || q.kind === 'theme') &&
            (!q.options || q.options.length < 2)
          ) {
            return {
              ok: false,
              error: `Rejected: question "${q.id}" requires at least 2 concrete options.`,
            };
          }
        }

        const msgId = `msg_${randomUUID()}`;
        const cardId = `crd_${randomUUID().slice(0, 12)}`;
        const nowIso = new Date().toISOString();
        const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
        const displayTitle = title?.trim() || normalizedQuestions[0]?.prompt || '轻声确认';
        const firstQ = normalizedQuestions[0]!;

        const contentPayload = {
          id: msgId,
          card_id: cardId,
          kind:
            card_kind === 'theme'
              ? 'theme'
              : normalizedQuestions.length === 1 && firstQ.kind === 'multi_select'
                ? 'multi'
                : normalizedQuestions.length === 1 && firstQ.kind === 'single_select'
                  ? 'choice'
                  : 'form',
          card_kind,
          title: displayTitle,
          prompt: firstQ.prompt,
          ...(firstQ.options ? { options: firstQ.options } : {}),
          questions: normalizedQuestions,
          blocks_presence: false,
          status: 'pending',
          expires_at: expiresAt,
        };

        const deferredCard: DeferredTurnCard = {
          cardId,
          msgId,
          cardKind: card_kind,
          displayTitle,
          normalizedQuestions,
          contentPayload,
          expiresAt,
        };

        if (ctx.deferCardPersistence && ctx.onDeferredCard) {
          ctx.onDeferredCard(deferredCard);
          emittedQuestionCardInTurn = true;
          lastQuestionKind = 'question';
          lastQuestionTitle = displayTitle;
          ctx.onToolExecuted?.({
            name: 'present_question',
            summary: `轻声确认：${displayTitle}`,
            ok: true,
          });
          return {
            ok: true,
            card_id: cardId,
            message_id: msgId,
            question_count: normalizedQuestions.length,
          };
        }

        withImmediateTx(ctx.db, () => {
          ctx.db
            .prepare(
              `INSERT INTO interaction_cards (
                 id, thread_id, message_id, run_id, approval_id, card_kind, title,
                 questions_json, status, blocks_presence, expires_at, created_at, updated_at
               ) VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
            )
            .run(
              cardId,
              ctx.threadId,
              msgId,
              card_kind,
              displayTitle,
              JSON.stringify(normalizedQuestions),
              expiresAt,
              nowIso,
              nowIso,
            );

          ctx.db
            .prepare(
              `INSERT INTO messages (
                 id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at
               ) VALUES (?, ?, 'card', ?, NULL, NULL, 1, ?)`,
            )
            .run(msgId, ctx.threadId, JSON.stringify(contentPayload), nowIso);

          appendEventLog(ctx.db, {
            eventType: 'card.updated',
            entityType: 'card',
            entityId: cardId,
            payload: {
              card_id: cardId,
              message_id: msgId,
              thread_id: ctx.threadId,
              status: 'pending',
            },
            createdAt: nowIso,
          });
          appendEventLog(ctx.db, {
            eventType: 'message.created',
            entityType: 'message',
            entityId: msgId,
            payload: {
              message_id: msgId,
              thread_id: ctx.threadId,
              role: 'card',
              content: contentPayload,
            },
            createdAt: nowIso,
          });
        });

        emittedQuestionCardInTurn = true;
        lastQuestionKind = 'question';
        lastQuestionTitle = displayTitle;
        ctx.onToolExecuted?.({
          name: 'present_question',
          summary: `轻声确认：${displayTitle}`,
          ok: true,
        });
        ctx.flushEvents();
        return {
          ok: true,
          card_id: cardId,
          message_id: msgId,
          question_count: normalizedQuestions.length,
        };
      },
    }),

    ...(ctx.originChannel === 'inbound_email'
      ? {}
      : {
          present_setup_card: tool({
            description: TOOL_REGISTRY['present_setup_card']!.description,
            inputSchema: PresentSetupCardInputSchema,
            execute: async ({ setup_kind, title, note, email_prefill, agent_id }) => {
              if (ctx.originChannel === 'inbound_email') {
                return {
                  ok: false,
                  error_code: 'ERR_POLICY_DENIED',
                  error: 'Inbound email turns cannot open interactive setup cards.',
                };
              }
              if (emittedQuestionCardInTurn) {
                return {
                  ok: false,
                  deduplicated: true,
                  note: `A structured card ("${lastQuestionTitle}") is already shown in chat this turn and is visible to the user now. Do not call present_setup_card again in the same turn; reply briefly referencing the existing card.`,
                };
              }

              const msgId = `msg_${randomUUID()}`;
              const cardId = `crd_${randomUUID().slice(0, 12)}`;
              const nowIso = new Date().toISOString();
              const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

              const cleanTitle = cleanModelText(title)?.trim() || undefined;
              const cleanNote = cleanModelText(note)?.trim() || undefined;

              const displayTitle = cleanTitle ?? '';
              let contentPayload: Record<string, unknown>;

              if (setup_kind === 'email_setup') {
                const provider = email_prefill?.provider ?? 'resend';
                const rawAddress = cleanModelText(email_prefill?.address)?.trim();
                const cleanAddress = rawAddress
                  ? (normalizeEmailAddress(rawAddress) ?? undefined)
                  : undefined;
                const cleanDisplayName =
                  cleanModelText(email_prefill?.display_name)?.trim() || undefined;
                const cleanBoundOwners = email_prefill?.bound_owner_emails
                  ? normalizeBoundOwnerEmails(email_prefill.bound_owner_emails)
                  : undefined;
                const hasBoundOwners = Boolean(cleanBoundOwners && cleanBoundOwners.length > 0);
                const inboundEnabled =
                  provider === 'smtp'
                    ? false
                    : hasBoundOwners
                      ? true
                      : (email_prefill?.inbound_enabled ?? true);
                const sanitizedEmailPrefill: Record<string, unknown> = {
                  provider,
                  inbound_enabled: inboundEnabled,
                  ...(cleanAddress ? { address: cleanAddress } : {}),
                  ...(cleanDisplayName ? { display_name: cleanDisplayName } : {}),
                  ...(cleanBoundOwners && cleanBoundOwners.length > 0
                    ? { bound_owner_emails: cleanBoundOwners }
                    : {}),
                };
                contentPayload = {
                  id: msgId,
                  card_id: cardId,
                  kind: 'email_setup',
                  card_kind: 'email_setup',
                  ...(cleanTitle ? { title: cleanTitle } : {}),
                  ...(cleanNote ? { prompt: cleanNote } : {}),
                  setup_email: sanitizedEmailPrefill,
                  blocks_presence: false,
                  status: 'pending',
                  expires_at: expiresAt,
                  created_at: nowIso,
                };
              } else {
                const sanitizedAgentPrefill: Record<string, unknown> = {
                  ...(agent_id ? { agent_id } : {}),
                };
                contentPayload = {
                  id: msgId,
                  card_id: cardId,
                  kind: 'external_agent_setup',
                  card_kind: 'external_agent_setup',
                  ...(cleanTitle ? { title: cleanTitle } : {}),
                  ...(cleanNote ? { prompt: cleanNote } : {}),
                  setup_external_agent: sanitizedAgentPrefill,
                  blocks_presence: false,
                  status: 'pending',
                  expires_at: expiresAt,
                  created_at: nowIso,
                };
              }

              const normalizedQuestions: InteractionQuestion[] = cleanNote
                ? [
                    {
                      id: setup_kind,
                      prompt: cleanNote,
                      kind: 'text',
                      required: false,
                    },
                  ]
                : [];

              const deferredCard: DeferredTurnCard = {
                cardId,
                msgId,
                cardKind: setup_kind,
                displayTitle,
                normalizedQuestions,
                contentPayload,
                expiresAt,
              };

              if (ctx.deferCardPersistence && ctx.onDeferredCard) {
                ctx.onDeferredCard(deferredCard);
                emittedQuestionCardInTurn = true;
                lastQuestionKind = 'setup_card';
                lastQuestionTitle = cleanTitle || setup_kind;
                ctx.onToolExecuted?.({
                  name: 'present_setup_card',
                  summary: cleanTitle || setup_kind,
                  ok: true,
                });
                return {
                  ok: true,
                  card_id: cardId,
                  message_id: msgId,
                  setup_kind,
                  note: 'Interactive setup card is now shown in chat. Reply briefly and invite the user to finish entering credentials or signing in inside the card; never ask them to paste API keys or secrets in chat text.',
                };
              }

              withImmediateTx(ctx.db, () => {
                ctx.db
                  .prepare(
                    `INSERT INTO interaction_cards (
                       id, thread_id, message_id, run_id, approval_id, card_kind, title,
                       questions_json, status, blocks_presence, expires_at, created_at, updated_at
                     ) VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
                  )
                  .run(
                    cardId,
                    ctx.threadId,
                    msgId,
                    setup_kind,
                    displayTitle,
                    JSON.stringify(normalizedQuestions),
                    expiresAt,
                    nowIso,
                    nowIso,
                  );

                ctx.db
                  .prepare(
                    `INSERT INTO messages (
                       id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at
                     ) VALUES (?, ?, 'card', ?, NULL, NULL, 1, ?)`,
                  )
                  .run(msgId, ctx.threadId, JSON.stringify(contentPayload), nowIso);

                appendEventLog(ctx.db, {
                  eventType: 'card.updated',
                  entityType: 'card',
                  entityId: cardId,
                  payload: {
                    card_id: cardId,
                    message_id: msgId,
                    thread_id: ctx.threadId,
                    status: 'pending',
                  },
                  createdAt: nowIso,
                });
                appendEventLog(ctx.db, {
                  eventType: 'message.created',
                  entityType: 'message',
                  entityId: msgId,
                  payload: {
                    message_id: msgId,
                    thread_id: ctx.threadId,
                    role: 'card',
                    content: contentPayload,
                  },
                  createdAt: nowIso,
                });
              });

              emittedQuestionCardInTurn = true;
              lastQuestionKind = 'setup_card';
              lastQuestionTitle = cleanTitle || setup_kind;
              ctx.onToolExecuted?.({
                name: 'present_setup_card',
                summary: cleanTitle || setup_kind,
                ok: true,
              });
              ctx.flushEvents();
              return {
                ok: true,
                card_id: cardId,
                message_id: msgId,
                setup_kind,
                note: 'Interactive setup card is now shown in chat. Reply briefly and invite the user to finish entering credentials or signing in inside the card; never ask them to paste API keys or secrets in chat text.',
              };
            },
          }),
        }),

    present_media: tool({
      description: TOOL_REGISTRY['present_media']!.description,
      inputSchema: z.object({
        title: z.string().max(160).optional(),
        blocks: z.array(PresentMediaBlockSchema).min(1).max(12).optional(),
        library_item_ids: z.array(z.string().min(1).max(128)).min(1).max(12).optional(),
        asset_ids: z.array(z.string().min(1).max(128)).min(1).max(12).optional(),
        asset_paths: z.array(z.string().min(1).max(300)).min(1).max(12).optional(),
      }),
      execute: async ({ title, blocks, library_item_ids, asset_ids, asset_paths }) => {
        const manifest = resolveAvatarAssetManifest(ctx.db);
        const stateByKey = new Map(manifest.states.map((entry) => [entry.state, entry]));
        const pathEntries = new Map<
          string,
          {
            readonly kind: 'image' | 'video' | 'audio' | 'file';
            readonly label: string;
            readonly title: string;
          }
        >();
        for (const entry of manifest.states) {
          pathEntries.set(entry.poster, {
            kind: 'image',
            label: entry.label,
            title: `${manifest.displayName} · ${entry.label}`,
          });
          if (entry.video) {
            pathEntries.set(entry.video, {
              kind: 'video',
              label: entry.label,
              title: `${manifest.displayName} · ${entry.label}`,
            });
          }
          if (entry.clips) {
            for (const [clipName, clipPath] of Object.entries(entry.clips)) {
              pathEntries.set(clipPath, {
                kind: 'video',
                label: `${entry.label} · ${clipName}`,
                title: `${manifest.displayName} · ${entry.label} (${clipName})`,
              });
            }
          }
        }

        const rendered: ContentBlock[] = [];
        const issues: string[] = [];
        let blocking = false;
        const ambiguousHtmlApps: Array<{
          readonly library_item_id: string;
          readonly title: string;
          readonly board_id: string | null;
          readonly presentation_surface: 'micro_card' | 'app_bundle';
          readonly exportable_as_single_html: boolean;
          readonly blocks: {
            readonly send_file?: ContentBlock;
            readonly show_app?: ContentBlock;
          };
          readonly note?: string;
        }> = [];
        if (blocks && blocks.length > 0) {
          const parsedBlocks: ContentBlock[] = [];
          for (const rawBlock of blocks) {
            if (
              rawBlock &&
              typeof rawBlock === 'object' &&
              (rawBlock as Record<string, unknown>)['type'] === 'delivery_group'
            ) {
              issues.push('delivery_group_not_allowed_in_present_media');
              blocking = true;
              continue;
            }
            const parsed = ContentBlockSchema.safeParse(rawBlock);
            if (!parsed.success) {
              const firstIssue = parsed.error.issues[0];
              const pathLabel = firstIssue?.path?.join('.') || 'block';
              const blockType =
                rawBlock &&
                typeof rawBlock === 'object' &&
                typeof (rawBlock as Record<string, unknown>)['type'] === 'string'
                  ? String((rawBlock as Record<string, unknown>)['type'])
                  : 'unknown';
              if (
                blockType === 'comparison_table' ||
                blockType === 'slider' ||
                blockType === 'rating'
              ) {
                issues.push(`invalid_declarative_block:${blockType}`);
              } else {
                issues.push(`invalid_block:${blockType}:${pathLabel}`);
              }
              blocking = true;
              continue;
            }
            parsedBlocks.push(parsed.data);
          }
          if (parsedBlocks.length > 0) {
            const checked = validatePresentMediaBlocks(
              ctx.db,
              parsedBlocks,
              ctx.emittedDeclarativeBlockIds,
            );
            rendered.push(...checked.valid);
            issues.push(...checked.issues);
            if (checked.blocking) blocking = true;
          }
        }

        if (library_item_ids && library_item_ids.length > 0) {
          const presentedLibraryBlockTypes = new Map<string, string>();
          for (const block of rendered) {
            if ('library_item_id' in block && typeof block.library_item_id === 'string') {
              presentedLibraryBlockTypes.set(block.library_item_id, block.type);
            }
          }
          for (const id of library_item_ids) {
            const row = ctx.db
              .prepare(
                `SELECT ${LIBRARY_BLOCK_COLUMNS}
                 FROM library_items WHERE id = ? AND deleted_at IS NULL`,
              )
              .get(id) as LibraryBlockRow | undefined;
            if (!row) {
              issues.push(`library_item_not_found:${id}`);
              blocking = true;
              continue;
            }
            const autoBlock = buildLibraryItemBlock(row);
            const previousType = presentedLibraryBlockTypes.get(row.id);
            if (previousType !== undefined) {
              issues.push(
                `${previousType === autoBlock.type ? 'duplicate' : 'conflicting'}_library_presentation:${row.id}`,
              );
              blocking = true;
              continue;
            }
            presentedLibraryBlockTypes.set(row.id, autoBlock.type);
            const isBundle = row.presentation_surface === 'app_bundle';
            const board = findHtmlAppBoard(ctx.db, row);
            if (board || isBundle) {
              issues.push(
                isBundle
                  ? `app_bundle_requires_show_app:${row.id}`
                  : `html_app_item_requires_explicit_block:${row.id}`,
              );
              blocking = true;
              ambiguousHtmlApps.push({
                library_item_id: row.id,
                title: row.title,
                board_id: board?.id ?? null,
                presentation_surface: isBundle ? 'app_bundle' : 'micro_card',
                exportable_as_single_html: !isBundle,
                blocks: {
                  ...(!isBundle
                    ? {
                        send_file: {
                          type: 'file' as const,
                          title: row.title,
                          mime_type: row.mime_type || 'text/html',
                          bytes: row.bytes,
                          library_item_id: row.id,
                        },
                      }
                    : {}),
                  ...(board
                    ? {
                        show_app: {
                          type: 'board_preview' as const,
                          board_id: board.id,
                          slug: board.slug,
                          title: board.title,
                        },
                      }
                    : {}),
                },
                ...(isBundle
                  ? {
                      note: 'This app contains multiple files or backend dependencies and cannot be exported as a single runnable HTML file; do not send it as a file block. Use show_app to display the app.',
                    }
                  : {}),
              });
              continue;
            }
            rendered.push(autoBlock);
          }
        }

        const avatarImageEntries = manifest.states.map((entry) => ({
          url: entry.poster,
          ...(entry.video ? { video_url: entry.video } : {}),
          label: entry.label,
          caption: `${manifest.displayName} · ${entry.label}`,
        }));

        if (asset_ids && asset_ids.length > 0) {
          for (const assetId of asset_ids) {
            const cleanId = assetId.trim();
            if (
              cleanId === 'avatar:all' ||
              cleanId === 'avatar:gallery' ||
              cleanId === 'avatar:states'
            ) {
              rendered.push({
                type: 'gallery',
                title: title?.trim() || `${manifest.displayName} · 七态原样`,
                images: avatarImageEntries,
              });
              continue;
            }
            if (cleanId.startsWith('avatar:')) {
              const stateKey = cleanId.slice('avatar:'.length);
              const stateEntry = stateByKey.get(
                stateKey as (typeof manifest.states)[number]['state'],
              );
              if (stateEntry) {
                rendered.push({
                  type: 'gallery',
                  title: title?.trim() || `${manifest.displayName} · ${stateEntry.label}`,
                  images: [
                    {
                      url: stateEntry.poster,
                      ...(stateEntry.video ? { video_url: stateEntry.video } : {}),
                      label: stateEntry.label,
                      caption: `${manifest.displayName} · ${stateEntry.label}`,
                    },
                  ],
                });
                continue;
              }
              const clipName = stateKey.replace(/^working-/, '');
              const workingEntry = stateByKey.get('working');
              const clipPath = workingEntry?.clips?.[clipName];
              if (clipName && clipPath) {
                rendered.push({
                  type: 'video',
                  url: clipPath,
                  poster_url: workingEntry.poster,
                  caption: `${manifest.displayName} · 忙碌 · ${clipName}`,
                });
                continue;
              }
            }
            issues.push(`unknown_asset_id:${cleanId}`);
            blocking = true;
          }
        }

        if (asset_paths && asset_paths.length > 0) {
          for (const rawPath of asset_paths) {
            const cleanPath = rawPath.trim();
            const entry = pathEntries.get(cleanPath);
            if (!entry) {
              issues.push(`unknown_asset_path:${cleanPath}`);
              blocking = true;
              continue;
            }
            if (entry.kind === 'image') {
              rendered.push({
                type: 'image',
                url: cleanPath,
                alt: entry.title,
                caption: entry.title,
              });
            } else if (entry.kind === 'video') {
              rendered.push({ type: 'video', url: cleanPath, caption: entry.title });
            } else if (entry.kind === 'audio') {
              rendered.push({ type: 'audio', url: cleanPath, title: entry.title });
            } else {
              rendered.push({
                type: 'file',
                title: entry.title,
                mime_type: 'application/octet-stream',
                url: cleanPath,
              });
            }
          }
        }

        if (ambiguousHtmlApps.length > 0) {
          const hasBundle = ambiguousHtmlApps.some((item) => !item.exportable_as_single_html);
          return {
            ok: false,
            error: hasBundle
              ? 'HTML app items cannot be auto-presented from library_item_ids[]. Multi-file or backend-dependent apps (app_bundle) cannot be exported as a single runnable HTML file and must only be shown with show_app; single-file HTML apps can use send_file or show_app. Nothing was emitted; retry once with the exact blocks listed in html_app_items.'
              : 'HTML app items cannot be auto-presented from library_item_ids[]. Use explicit blocks[]: a "file" block with the item library_item_id sends the HTML file, and a "board_preview" block with the board_id shows the app. Nothing was emitted; retry once with the exact blocks listed in html_app_items.',
            issues,
            html_app_items: ambiguousHtmlApps,
            rendered_count: 0,
            hint: hasBundle
              ? 'show_app displays the interactive app; app_bundle items do not support send_file because they are not a single runnable HTML file.'
              : 'send_file sends the original .html file; show_app displays the interactive app.',
          };
        }

        if (blocking) {
          const appBundleFileBlocked = issues.some((issue) =>
            issue.startsWith('app_bundle_cannot_be_sent_as_file:'),
          );
          const involvesUnknownAsset = issues.some(
            (issue) =>
              issue.startsWith('unknown_asset_id:') || issue.startsWith('unknown_asset_path:'),
          );
          return {
            ok: false,
            error: appBundleFileBlocked
              ? 'present_media rejected the whole call because an app bundle contains multiple files or backend dependencies and cannot be exported as a single runnable HTML file. Nothing was emitted; show the app with an explicit board_preview block instead of a file block.'
              : involvesUnknownAsset
                ? 'Some asset references could not be presented; nothing was emitted. Use only the available manifest asset IDs or paths.'
                : 'present_media rejected the whole call because some items were invalid; nothing was emitted. Fix the listed issues and retry.',
            issues,
            rendered_count: 0,
            ...(involvesUnknownAsset
              ? {
                  available_asset_ids: [
                    'avatar:all',
                    ...manifest.states.map((entry) => entry.assetId),
                    ...manifest.extraAssetIds,
                  ],
                  available_asset_paths: [...pathEntries.keys()].slice(0, 24),
                  hint: 'For your avatar call present_media({ asset_ids: ["avatar:all"] }); choose asset IDs or paths from available_asset_ids/available_asset_paths.',
                }
              : appBundleFileBlocked
                ? {
                    hint: 'Use an explicit board_preview block to show the app. Do not send an app_bundle item as a file block.',
                  }
                : {}),
          };
        }

        if (rendered.length === 0) {
          const recent = ctx.db
            .prepare(
              `SELECT id, title FROM library_items
               WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 8`,
            )
            .all() as Array<{ id: string; title: string }>;
          return {
            ok: false,
            error:
              'Nothing could be presented. Provide blocks[], library_item_ids[], asset_ids[] (e.g. avatar:all), or asset_paths[] from <self_manifest>.',
            issues,
            rendered_count: 0,
            available_asset_ids: [
              'avatar:all',
              ...manifest.states.map((entry) => entry.assetId),
              ...manifest.extraAssetIds,
            ],
            available_asset_paths: [...pathEntries.keys()].slice(0, 24),
            recent_library_items: recent,
            hint: 'For your avatar call present_media({ asset_ids: ["avatar:all"] }). For unambiguous Collection media/documents pass library_item_ids[]; for a single-file HTML app send an explicit file block with its library_item_id or show the app with an explicit board_preview block; multi-file or backend-dependent apps can only be shown with board_preview.',
          };
        }

        for (const block of rendered) {
          if (
            block.type === 'comparison_table' ||
            block.type === 'slider' ||
            block.type === 'rating'
          ) {
            ctx.emittedDeclarativeBlockIds?.add(block.id);
          }
        }
        ctx.onBlocksEmitted?.(rendered);
        ctx.onToolExecuted?.({
          name: 'present_media',
          summary: `呈递内容 (${rendered.length})`,
          ok: true,
        });
        return {
          ok: true,
          rendered_count: rendered.length,
          block_types: rendered.map((block) => block.type),
          ...(issues.length > 0 ? { issues } : {}),
        };
      },
    }),

    delegate_worker: tool({
      description: TOOL_REGISTRY['delegate_worker']!.description,
      inputSchema: DelegateWorkerInputSchema,
      execute: async (input) => {
        const nowIso = new Date().toISOString();
        const userText =
          ctx.sourceText !== undefined
            ? ctx.sourceText.trim()
            : ctx.originChannel === 'inbound_email'
              ? ''
              : latestUserMessageText(ctx.db, ctx.threadId);
        const cleanDelegateText = (value: string): string =>
          projectModelText(value, { stripXmlTags: true }).trim();
        const acceptanceCriteria = (input.acceptance_criteria ?? [])
          .map((criterion) => cleanDelegateText(criterion))
          .filter((criterion) => criterion.length > 0);
        const goal = cleanDelegateText(input.goal.trim()) || '完成任务';
        const normalizedConstraints = (input.constraints ?? [])
          .map((c) => cleanDelegateText(c))
          .filter((c) => c.length > 0);
        const normalizedDeliverables = (input.deliverables ?? []).map((d) => ({
          ...d,
          description: cleanDelegateText(d.description),
        }));
        const normalizedStyleNotes = (input.style_notes ?? [])
          .map((note) => cleanDelegateText(note))
          .filter((note) => note.length > 0)
          .slice(0, 12);
        const normalizedHumanCriteria = (input.human_judgment_criteria ?? [])
          .map((criterion) => cleanDelegateText(criterion))
          .filter((criterion) => criterion.length > 0)
          .slice(0, 24);
        const normalizedHumanCheckpoints = (input.human_checkpoints ?? [])
          .map((cp) => ({
            id: cp.id.trim(),
            kind: cp.kind,
            title: cleanDelegateText(cp.title) || cp.title.trim(),
            ...(cp.prompt !== undefined
              ? { prompt: cleanDelegateText(cp.prompt) || cp.prompt.trim() }
              : {}),
            ...(cp.required !== undefined ? { required: cp.required } : {}),
          }))
          .filter((cp) => cp.id.length > 0 && cp.title.length > 0)
          .slice(0, 8);
        const requestedRole = String((input as { agent_role?: unknown }).agent_role ?? 'worker');
        if (requestedRole === 'coordinator') {
          return {
            ok: false,
            error_code: 'ERR_VALIDATION',
            error:
              'The coordinator role was retired by ADR-0047; delegate_worker only dispatches worker tasks.',
          };
        }
        if (requestedRole !== 'worker') {
          return {
            ok: false,
            error_code: 'ERR_VALIDATION',
            error:
              'Verifier runs are dispatched automatically by the acceptance pipeline against a subject task manifest; main cannot dispatch a standalone verifier.',
          };
        }
        const agentRole = 'worker' as const;
        const runtimeSelectionResult = await resolveDelegateRuntimeSelection(ctx, input);
        if (!runtimeSelectionResult.ok) {
          return {
            ok: false,
            error_code: runtimeSelectionResult.error_code,
            error: runtimeSelectionResult.error,
          };
        }
        const runtimeSelection = runtimeSelectionResult.selection;
        if (ctx.originChannel === 'inbound_email' && runtimeSelection.backend !== 'builtin') {
          return {
            ok: false,
            error_code: 'ERR_POLICY_DENIED',
            error:
              'Inbound email turns can only delegate to the sandboxed built-in worker, not external ACP or A2A runtimes.',
          };
        }
        const workerProfile = runtimeSelection.backend;
        const resolvedContextRefs = resolveDelegatedContextRefs(ctx.db, input.context_refs);
        if (resolvedContextRefs.unresolved.length > 0) {
          return {
            ok: false,
            error_code: 'ERR_VALIDATION',
            error: `无法识别这些收藏引用：${resolvedContextRefs.unresolved.join(', ')}。请在 context_refs 中使用对话里真实存在的完整 lib_ 标识，不要改写或猜测标识。`,
          };
        }
        const contextRefs = resolvedContextRefs.refs;
        const normalizedExpectedRecipients =
          ctx.originChannel === 'inbound_email'
            ? []
            : normalizeEmailRecipientList([input.expected_recipients]);
        const normalizedExpectedSites: string[] = [];
        if (ctx.originChannel !== 'inbound_email') {
          for (const rawSite of input.expected_sites ?? []) {
            const origin = normalizeOrigin(rawSite, { assumeHttps: true });
            if (origin && !normalizedExpectedSites.includes(origin)) {
              normalizedExpectedSites.push(origin);
            }
          }
        }
        let parentRunId: string | null = null;
        if (input.parent_run_id) {
          const parent = ctx.db
            .prepare('SELECT id, thread_id FROM runs WHERE id = ?')
            .get(input.parent_run_id) as { id: string; thread_id: string } | undefined;
          if (!parent || parent.thread_id !== ctx.threadId) {
            return { ok: false, error: '找不到要接续的那个任务。' };
          }
          parentRunId = parent.id;
        }
        // ADR-0040/ADR-0047: `main` dispatches workers at depth 1; the closed two-layer
        // matrix and MAX_SUBAGENT_DEPTH=1 are enforced before any run is created.
        try {
          resolveRunDispatch(ctx.db, {
            parentRunId,
            childRole: agentRole,
            threadId: ctx.threadId,
          });
        } catch (err) {
          if (err instanceof AiloraError) {
            return { ok: false, error_code: err.code, error: err.message };
          }
          throw err;
        }
        const spawnOne = (params: {
          readonly goalText: string;
          readonly runTitle: string;
          readonly appKey?: string | undefined;
          readonly extraCriteria?: readonly string[] | undefined;
        }): {
          readonly runId: string;
          readonly status: string;
          readonly title: string;
          readonly taskKind:
            'general' | 'interactive_app' | 'document' | 'avatar_pack' | 'research';
          readonly deliverableKey?: string | undefined;
        } => {
          const goalText = cleanDelegateText(params.goalText) || goal;
          const appCriteriaRaw = (params.extraCriteria ?? [])
            .map((criterion) => cleanDelegateText(criterion))
            .filter((criterion) => criterion.length > 0);
          const combinedCriteria = [...acceptanceCriteria, ...appCriteriaRaw];
          const taskKind = params.appKey
            ? 'interactive_app'
            : inferDelegatedTaskKind({
                goal: goalText,
                ...(input.deliverables ? { deliverables: input.deliverables } : {}),
                ...(input.artifact_kind ? { artifactKind: input.artifact_kind } : {}),
                ...(input.artifact_kinds ? { artifactKinds: input.artifact_kinds } : {}),
              });
          const isAppLike = Boolean(params.appKey) || taskKind === 'interactive_app';
          const runTitle =
            stripInlineMarkdownForPlainTitle(cleanDelegateText(params.runTitle))
              .replace(/\s+/g, ' ')
              .slice(0, 120)
              .trim() || deriveDelegatedTitle(goalText);
          const briefLines = [goalText];
          if (normalizedConstraints.length > 0) {
            briefLines.push(
              '',
              'Constraints (must not violate):',
              ...normalizedConstraints.map((c) => `- ${c}`),
            );
          }
          // ADR-0116 C6.4: acceptance criteria are stored in `spec.acceptance_criteria` and
          // rendered once in the worker prompt; do not duplicate them inside `spec.intent`.
          if (normalizedStyleNotes.length > 0) {
            briefLines.push(
              '',
              'Style & craft notes (non-blocking guidance):',
              ...normalizedStyleNotes.map((note) => `- ${note}`),
            );
          }
          if (normalizedDeliverables.length > 0) {
            briefLines.push(
              '',
              'Deliverables:',
              ...normalizedDeliverables.map((d) => {
                // ADR-0116 C8.1: omit arbitrary path_hint on app deliverables so main never
                // contradicts the worker's `apps/<deliverable_key>/index.html` contract.
                const includePathHint = Boolean(d.path_hint) && !isAppLike && d.kind !== 'app';
                return `- [${d.kind}] ${d.description}${includePathHint ? ` (path hint: ${d.path_hint})` : ''}`;
              }),
            );
          }
          if (contextRefs.length > 0) {
            briefLines.push('', `Context references: ${contextRefs.join(', ')}`);
          }
          const intent = briefLines.join('\n');
          const idempotencyMaterial = `${goalText}:${params.appKey ?? ''}`;
          const idempotencyKey = `delegate:${ctx.traceId}:${createHash('sha256')
            .update(idempotencyMaterial, 'utf8')
            .digest('hex')
            .slice(0, 16)}`;
          const deliverableKey =
            params.appKey ?? (taskKind === 'interactive_app' ? 'app' : undefined);
          const normalizedArtifactKind =
            typeof input.artifact_kind === 'string' && input.artifact_kind.trim().length > 0
              ? input.artifact_kind.trim()
              : undefined;
          const normalizedArtifactKinds =
            input.artifact_kinds !== undefined
              ? input.artifact_kinds.map((kind) => kind.trim()).filter((kind) => kind.length > 0)
              : undefined;
          const inferredDocumentKind =
            !isAppLike &&
            taskKind === 'document' &&
            normalizedDeliverables.length === 0 &&
            normalizedArtifactKind === undefined &&
            normalizedArtifactKinds === undefined
              ? 'markdown_document'
              : undefined;
          const declaredKinds =
            normalizedArtifactKinds !== undefined && normalizedArtifactKinds.length > 0
              ? normalizedArtifactKinds
              : normalizedArtifactKind !== undefined
                ? [normalizedArtifactKind]
                : [];
          const inferDeliverableKind = (d: (typeof normalizedDeliverables)[number]): string => {
            const explicit = (d.artifact_kind ?? '').trim();
            if (explicit) return explicit;
            const byMeta = inferArtifactKindFromMetadata({
              title: d.description,
              path: d.path_hint,
            });
            if (isKnownArtifactKind(byMeta)) return byMeta;
            if (d.kind === 'report') return 'markdown_document';
            if (d.kind === 'app') return 'static_html';
            return '';
          };
          const artifactKinds = isAppLike
            ? ['static_html']
            : normalizedArtifactKinds !== undefined && normalizedArtifactKinds.length > 0
              ? normalizedArtifactKinds
              : normalizedArtifactKind !== undefined
                ? [normalizedArtifactKind]
                : normalizedDeliverables.length > 0
                  ? normalizedDeliverables
                      .map(inferDeliverableKind)
                      .filter((kind) => kind.length > 0)
                  : inferredDocumentKind
                    ? [inferredDocumentKind]
                    : [];
          const deliverableCount = isAppLike
            ? 1
            : normalizedDeliverables.length > 0
              ? normalizedDeliverables.length
              : declaredKinds.length > 0
                ? declaredKinds.length
                : inferredDocumentKind
                  ? 1
                  : 0;
          const routeFlags = isAppLike
            ? { ...(input.route_flags ?? {}), interactive_semantics: true }
            : input.route_flags;
          const verificationBrief = buildVerificationBrief({
            deliverableCount,
            ...(normalizedArtifactKind !== undefined && !isAppLike
              ? { artifactKind: normalizedArtifactKind }
              : {}),
            ...(inferredDocumentKind ? { artifactKind: inferredDocumentKind } : {}),
            ...(artifactKinds.length > 0 ? { artifactKinds } : {}),
            ...(input.external_commitment !== undefined
              ? { externalCommitment: input.external_commitment }
              : {}),
            ...(input.verify_depth !== undefined ? { verifyDepth: input.verify_depth } : {}),
            ...(routeFlags !== undefined ? { flags: routeFlags } : {}),
            ...(normalizedStyleNotes.length > 0 ? { styleNotes: normalizedStyleNotes } : {}),
            ...(normalizedHumanCriteria.length > 0
              ? { humanJudgmentCriteria: normalizedHumanCriteria }
              : {}),
            ...(normalizedHumanCheckpoints.length > 0
              ? { humanCheckpoints: normalizedHumanCheckpoints }
              : {}),
          });

          const spawned = ctx.runStore.spawnRun(
            {
              schema_version: '1.0',
              idempotency_key: idempotencyKey,
              trace_id: ctx.traceId,
              thread_id: ctx.threadId,
              session_key: `ailora:web:${ctx.threadId}`,
              title: runTitle,
              intent,
              acceptance_criteria: combinedCriteria,
              mode: 'react',
              credential_scope: [],
              constraints: {
                max_rounds: 12,
                max_cost_usd: 1.5,
                timeout_ms: 3_600_000,
                durability: 'async',
              },
              input_refs: contextRefs,
              worker_label: WORKER_ADAPTER_LABELS[workerProfile],
              worker_role: parentRunId ? 'subagent' : 'lead',
              agent_role: agentRole,
              ...(parentRunId ? { parent_run_id: parentRunId } : {}),
              verification_brief: verificationBrief,
            },
            nowIso,
          );

          withImmediateTx(ctx.db, () => {
            ctx.db
              .prepare(
                `UPDATE runs
                 SET worker_adapter = ?, acceptance_criteria_json = ?, dispatch_mode = 'auto', updated_at = ?
                 WHERE id = ?`,
              )
              .run(workerProfile, JSON.stringify(combinedCriteria), nowIso, spawned.run.id);

            ctx.db
              .prepare(
                `INSERT INTO run_context (run_id, key, value_json, updated_at)
                 VALUES (?, 'task_meta', ?, ?)
                 ON CONFLICT(run_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
              )
              .run(
                spawned.run.id,
                JSON.stringify({
                  task_kind: taskKind,
                  adapter: workerProfile,
                  runtime_backend: workerProfile,
                  ...(runtimeSelection.target_agent
                    ? { target_agent: runtimeSelection.target_agent }
                    : {}),
                  ...(runtimeSelection.runner_device_id
                    ? { runner_device_id: runtimeSelection.runner_device_id }
                    : {}),
                  ...(runtimeSelection.backend === 'acp' && runtimeSelection.profile_id
                    ? { runner_profile_id: runtimeSelection.profile_id }
                    : {}),
                  runner_selection: runtimeSelection,
                  intent,
                  input_refs: contextRefs,
                  ...(ctx.originChannel ? { origin_channel: ctx.originChannel } : {}),
                  ...(normalizedExpectedRecipients.length > 0
                    ? { expected_recipients: normalizedExpectedRecipients }
                    : {}),
                  ...(normalizedExpectedSites.length > 0
                    ? { expected_sites: normalizedExpectedSites }
                    : {}),
                  ...(deliverableKey ? { deliverable_key: deliverableKey } : {}),
                  delegate: {
                    goal: goalText,
                    constraints: normalizedConstraints,
                    acceptance_criteria: combinedCriteria,
                    ...(normalizedStyleNotes.length > 0
                      ? { style_notes: normalizedStyleNotes }
                      : {}),
                    deliverables: normalizedDeliverables,
                    context_refs: contextRefs,
                    agent_role: agentRole,
                    parent_run_id: parentRunId,
                    runtime_selection: runtimeSelection,
                    verification_brief: verificationBrief,
                    ...(params.appKey ? { project_app_key: params.appKey } : {}),
                  },
                }),
                nowIso,
              );
            appendAuditLog(ctx.db, {
              actor: 'interaction:delegate_worker',
              plane: 'orchestrator',
              action: 'worker.runtime.selected',
              targetRef: spawned.run.id,
              metadata: {
                run_id: spawned.run.id,
                backend: runtimeSelection.backend,
                target_agent: runtimeSelection.target_agent,
                profile_id: runtimeSelection.profile_id,
                runner_device_id: runtimeSelection.runner_device_id,
                reason: runtimeSelection.reason,
              },
              timestamp: nowIso,
            });
          });

          ctx.onProgress?.({
            threadId: ctx.threadId,
            runId: spawned.run.id,
            state: 'working',
            reason: 'run_dispatched',
            isRoot: !parentRunId,
          });

          return {
            runId: spawned.run.id,
            status: spawned.run.status,
            title: runTitle,
            taskKind,
            ...(deliverableKey ? { deliverableKey } : {}),
          };
        };

        const projectApps = input.project_apps;
        const retryOfRunId = input.retry_of_run_id?.trim();
        let retrySourceRun:
          | {
              readonly id: string;
              readonly thread_id: string;
              readonly status: string;
              readonly agent_role: string;
              readonly recovery_state_json: string | null;
            }
          | undefined;
        if (retryOfRunId) {
          if (projectApps && projectApps.length > 0) {
            return {
              ok: false,
              error_code: 'ERR_VALIDATION',
              error:
                'retry_of_run_id targets a single prior worker run and cannot be combined with project_apps[].',
            };
          }
          const candidate = ctx.db
            .prepare(
              'SELECT id, thread_id, status, agent_role, recovery_state_json FROM runs WHERE id = ?',
            )
            .get(retryOfRunId) as
            | {
                id: string;
                thread_id: string;
                status: string;
                agent_role: string;
                recovery_state_json: string | null;
              }
            | undefined;
          if (
            !candidate ||
            candidate.thread_id !== ctx.threadId ||
            candidate.agent_role !== 'worker'
          ) {
            return {
              ok: false,
              error_code: 'ERR_NOT_FOUND',
              error: `找不到当前对话中可复用的历史任务「${retryOfRunId}」。`,
            };
          }
          if (!['failed', 'interrupted', 'cancelled'].includes(candidate.status)) {
            return {
              ok: false,
              error_code: 'ERR_CONFLICT',
              error: `任务「${retryOfRunId}」当前状态为 ${candidate.status}，retry_of_run_id 仅用于失败、中断或已取消的任务重试。`,
            };
          }
          if (
            ctx.originChannel === 'inbound_email' &&
            readRunOriginChannel(candidate.id) !== 'inbound_email'
          ) {
            return {
              ok: false,
              error_code: 'ERR_POLICY_DENIED',
              error:
                'Inbound email turns cannot retry or seed workspaces from interactive Desk runs.',
            };
          }
          retrySourceRun = candidate;
        }
        if (projectApps && projectApps.length > 0) {
          const seenKeys = new Set<string>();
          for (const app of projectApps) {
            const key = app.key.trim().toLowerCase();
            if (seenKeys.has(key)) {
              return { ok: false, error: `Duplicate project_apps key "${app.key}".` };
            }
            seenKeys.add(key);
          }
          // On inbound_email turns, never append raw unwrapped email display text into worker goals.
          const sharedUserRequest =
            ctx.originChannel === 'inbound_email'
              ? ''
              : cleanDelegateText(userText).slice(0, 1_200).trim();
          const spawnedApps = projectApps.map((app) => {
            const appOwnGoal = cleanDelegateText(app.goal.trim()) || '完成任务';
            const appGoal =
              sharedUserRequest && !appOwnGoal.includes(sharedUserRequest)
                ? `${appOwnGoal}\n\nOriginal user request (shared context):\n${sharedUserRequest}`
                : appOwnGoal;
            return spawnOne({
              goalText: appGoal,
              runTitle: app.title.trim().slice(0, 64),
              appKey: app.key,
              ...(app.acceptance_criteria ? { extraCriteria: app.acceptance_criteria } : {}),
            });
          });
          ctx.onToolExecuted?.({
            name: 'delegate_worker',
            summary: `交办 ${spawnedApps.length} 个应用任务`,
            ok: true,
            meta: { run_ids: spawnedApps.map((a) => a.runId), task_kind: 'interactive_app' },
          });
          ctx.flushEvents();
          ctx.onRunSpawned?.();
          const alreadyAcknowledgedToUser = ctx.hasEmittedVisibleTextBeforeTool?.() === true;
          return {
            ok: true,
            project_apps: true,
            run_id: spawnedApps[0]!.runId,
            run_ids: spawnedApps.map((a) => a.runId),
            runs: spawnedApps.map((a) => ({
              run_id: a.runId,
              status: a.status,
              title: a.title,
              deliverable_key: a.deliverableKey,
              adapter: workerProfile,
              runtime_backend: workerProfile,
              agent_role: agentRole,
            })),
            title: spawnedApps[0]!.title,
            adapter: workerProfile,
            runtime_backend: workerProfile,
            ...(runtimeSelection.target_agent
              ? { target_agent: runtimeSelection.target_agent }
              : {}),
            ...(alreadyAcknowledgedToUser ? { already_acknowledged_to_user: true } : {}),
          };
        }

        const spawnedSingle = spawnOne({
          goalText: goal,
          runTitle: deriveDelegatedTitle(goal),
        });
        let seededWorkspace = false;
        if (retrySourceRun) {
          let sourceHasActiveJobs = false;
          try {
            sourceHasActiveJobs = Boolean(
              ctx.db
                .prepare(
                  `SELECT 1 AS active FROM sandbox_jobs
                   WHERE run_id = ? AND status IN ('starting', 'running') LIMIT 1`,
                )
                .get(retrySourceRun.id),
            );
          } catch {
            sourceHasActiveJobs = false;
          }
          const seedResult = seedWorkspaceFromPriorRun({
            dataDir: ctx.dataDir,
            sourceRunId: retrySourceRun.id,
            targetRunId: spawnedSingle.runId,
            mode: 'full',
            sourceHasActiveJobs,
          });
          seededWorkspace = seedResult.seeded;
          withImmediateTx(ctx.db, () => {
            let prevRecovery: Record<string, unknown> = {};
            if (retrySourceRun.recovery_state_json) {
              try {
                const parsed = JSON.parse(retrySourceRun.recovery_state_json) as unknown;
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                  prevRecovery = parsed as Record<string, unknown>;
                }
              } catch {
                prevRecovery = {};
              }
            }
            ctx.db.prepare('UPDATE runs SET recovery_state_json = ? WHERE id = ?').run(
              JSON.stringify({
                ...prevRecovery,
                redone_as_run_id: spawnedSingle.runId,
                redone_at: nowIso,
              }),
              retrySourceRun.id,
            );
            ctx.db
              .prepare(
                `INSERT INTO run_context (run_id, key, value_json, updated_at)
                 VALUES (?, 'workspace_seed', ?, ?)
                 ON CONFLICT(run_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
              )
              .run(
                spawnedSingle.runId,
                JSON.stringify({
                  source_run_id: retrySourceRun.id,
                  ...seedResult,
                  seeded_at: nowIso,
                }),
                nowIso,
              );
            appendAuditLog(ctx.db, {
              actor: 'interaction:delegate_worker',
              plane: 'orchestrator',
              action: 'worker.workspace.seeded',
              targetRef: spawnedSingle.runId,
              metadata: {
                run_id: spawnedSingle.runId,
                source_run_id: retrySourceRun.id,
                seeded: seedResult.seeded,
                copied_files: seedResult.copiedFiles,
                copied_symlinks: seedResult.copiedSymlinks,
                copied_bytes: seedResult.copiedBytes,
                skipped_unsafe_symlinks: seedResult.skippedUnsafeSymlinks,
              },
              timestamp: nowIso,
            });
          });
        }
        ctx.onToolExecuted?.({
          name: 'delegate_worker',
          summary: `交办台下处理：${spawnedSingle.title}`,
          ok: true,
          meta: {
            run_id: spawnedSingle.runId,
            task_kind: spawnedSingle.taskKind,
            ...(retrySourceRun
              ? { retry_of_run_id: retrySourceRun.id, workspace_seeded: seededWorkspace }
              : {}),
          },
        });
        ctx.flushEvents();
        ctx.onRunSpawned?.();

        const alreadyAcknowledgedToUser = ctx.hasEmittedVisibleTextBeforeTool?.() === true;
        return {
          ok: true,
          run_id: spawnedSingle.runId,
          status: spawnedSingle.status,
          title: spawnedSingle.title,
          adapter: workerProfile,
          runtime_backend: workerProfile,
          ...(runtimeSelection.target_agent ? { target_agent: runtimeSelection.target_agent } : {}),
          agent_role: agentRole,
          ...(retrySourceRun
            ? { retry_of_run_id: retrySourceRun.id, workspace_seeded: seededWorkspace }
            : {}),
          ...(alreadyAcknowledgedToUser ? { already_acknowledged_to_user: true } : {}),
        };
      },
    }),

    ...(ctx.originChannel === 'inbound_email' ? {} : createInlineMemoryTools(ctx)),

    steer_worker: tool({
      description: TOOL_REGISTRY['steer_worker']!.description,
      inputSchema: z.object({
        run_id: z.string().min(1).optional(),
        action: z.enum(['steer', 'cancel', 'pause', 'resume', 'redo']).default('steer'),
        instruction: z.string().max(2000).optional(),
        acceptance_criteria: z.array(z.string().min(1).max(500)).max(24).optional(),
        verification_brief: SteerVerificationBriefSchema.optional(),
      }),
      execute: async ({
        run_id,
        action,
        instruction,
        acceptance_criteria,
        verification_brief: rawVerificationBrief,
      }) => {
        let verification_brief: ReturnType<typeof SteerVerificationBriefSchema.parse> | undefined;
        if (rawVerificationBrief !== undefined) {
          const parsedBrief = SteerVerificationBriefSchema.safeParse(rawVerificationBrief);
          if (!parsedBrief.success) {
            return {
              ok: false,
              error: `Invalid verification_brief: ${parsedBrief.error.issues[0]?.message ?? 'schema mismatch'}`,
            };
          }
          verification_brief = parsedBrief.data;
        }
        const actionableStatuses = [
          'queued',
          'running',
          'awaiting_approval',
          'awaiting_user',
          'paused',
          'interrupted',
        ];
        const hasBriefUpdate =
          acceptance_criteria !== undefined || verification_brief !== undefined;
        let target: RunRow | undefined;
        if (run_id) {
          target = ctx.db
            .prepare(
              "SELECT * FROM runs WHERE id = ? AND thread_id = ? AND agent_role <> 'verifier'",
            )
            .get(run_id, ctx.threadId) as RunRow | undefined;
          if (!target) {
            return {
              ok: false,
              error: `任务「${run_id}」不属于当前对话，或不存在。`,
            };
          }
        } else {
          const rawActive = ctx.db
            .prepare(
              `SELECT * FROM runs
               WHERE thread_id = ? AND parent_run_id IS NULL
                 AND agent_role <> 'verifier'
                 AND status IN ('queued', 'running', 'awaiting_approval', 'awaiting_user', 'paused', 'interrupted')
               ORDER BY updated_at DESC LIMIT 10`,
            )
            .all(ctx.threadId) as unknown as RunRow[];
          const active =
            ctx.originChannel === 'inbound_email'
              ? rawActive.filter((r) => readRunOriginChannel(r.id) === 'inbound_email')
              : rawActive;
          if (active.length === 0 && action === 'redo') {
            const rawFailed = ctx.db
              .prepare(
                `SELECT * FROM runs
                 WHERE thread_id = ? AND parent_run_id IS NULL
                   AND agent_role = 'worker'
                   AND status = 'failed'
                 ORDER BY updated_at DESC LIMIT 10`,
              )
              .all(ctx.threadId) as unknown as RunRow[];
            const failed = rawFailed.filter((r) => {
              if (
                ctx.originChannel === 'inbound_email' &&
                readRunOriginChannel(r.id) !== 'inbound_email'
              ) {
                return false;
              }
              if (!r.recovery_state_json) return true;
              try {
                const parsed = JSON.parse(r.recovery_state_json) as { redone_as_run_id?: unknown };
                return !(
                  typeof parsed.redone_as_run_id === 'string' &&
                  parsed.redone_as_run_id.trim().length > 0
                );
              } catch {
                return true;
              }
            });
            if (failed.length === 1) {
              target = failed[0];
            } else if (failed.length > 1) {
              return {
                ok: false,
                ambiguous: true,
                error:
                  '当前对话有多个失败任务。请指定 run_id，或先向用户确认要重试哪一个，不要猜测。',
                active_runs: failed.map((r) => ({
                  run_id: r.id,
                  title: r.title,
                  status: r.status,
                })),
              };
            }
          }
          if (!target && active.length === 0) {
            return { ok: false, error: '当前对话没有正在进行、排队或中断的后台任务。' };
          }
          if (!target && active.length > 1) {
            return {
              ok: false,
              ambiguous: true,
              error:
                '当前有多个进行中或中断的任务。请指定 run_id，或先向用户确认要操作哪一个，不要猜测。',
              active_runs: active.map((r) => ({
                run_id: r.id,
                title: r.title,
                status: r.status,
              })),
            };
          }
          if (!target) target = active[0];
        }

        if (!target) {
          return { ok: false, error: '当前对话没有正在进行、排队或中断的后台任务。' };
        }
        if (
          ctx.originChannel === 'inbound_email' &&
          readRunOriginChannel(target.id) !== 'inbound_email'
        ) {
          return {
            ok: false,
            error_code: 'ERR_POLICY_DENIED',
            run_id: target.id,
            action,
            error:
              'Inbound email turns cannot steer, pause, cancel, resume, or redo interactive Desk runs.',
          };
        }

        const nowIso = new Date().toISOString();
        const trimmedInstruction = instruction?.trim();
        if (action !== 'steer' && hasBriefUpdate) {
          return {
            ok: false,
            run_id: target.id,
            action,
            error: 'acceptance_criteria 和 verification_brief 只能与 action="steer" 一起使用。',
          };
        }
        if (
          (action === 'pause' || action === 'resume' || action === 'redo') &&
          target.status === 'awaiting_user'
        ) {
          return {
            ok: false,
            run_id: target.id,
            action,
            error: '任务正在等你确认检查点，请先处理待确认的检查点。',
          };
        }
        if (
          action === 'resume' &&
          target.status === 'interrupted' &&
          new CheckpointStore(ctx.db).hasPendingForRun(target.id)
        ) {
          return {
            ok: false,
            run_id: target.id,
            action,
            error: '任务正在等你确认检查点，请先通过检查点裁决后继续。',
          };
        }
        if (action === 'pause' || action === 'resume' || action === 'redo') {
          const mode = action === 'redo' ? 'redo' : 'resume';
          let result: RunControlResult;
          if (ctx.runControl) {
            result =
              action === 'pause'
                ? await ctx.runControl({ runId: target.id, action: 'pause' })
                : await ctx.runControl({
                    runId: target.id,
                    action: 'resume',
                    mode,
                    ...(trimmedInstruction ? { instruction: trimmedInstruction } : {}),
                  });
          } else if (action === 'pause') {
            if (target.status === 'paused') {
              result = { ok: true, status: 'paused' };
            } else if (target.status === 'queued') {
              const paused = ctx.runStore.transitionRun(target.id, 'paused', {
                reason: 'user_paused',
                nextStep: 'resume_worker',
                checkpointState: { paused_reason: 'user_paused', paused_at: nowIso },
                nowIso,
              });
              result = { ok: true, status: paused.status };
            } else if (target.status === 'running') {
              result = {
                ok: false,
                error: '运行控制服务尚未连接，无法安全暂停正在执行的任务。',
              };
            } else {
              result = {
                ok: false,
                error: `任务「${target.title}」当前状态为 ${target.status}，无法暂停。`,
              };
            }
          } else if (action === 'redo') {
            if (target.status !== 'interrupted' && target.status !== 'failed') {
              result = {
                ok: false,
                error: `任务「${target.title}」当前状态为 ${target.status}，无法重新开始。`,
              };
            } else {
              try {
                const redone = await redoInterruptedRun({
                  db: ctx.db,
                  store: ctx.runStore,
                  runId: target.id,
                  dataDir: ctx.dataDir,
                  ...(trimmedInstruction ? { instruction: trimmedInstruction } : {}),
                  nowIso,
                  ...(ctx.quiesceRunSandboxJobs
                    ? { quiesceRunSandboxJobs: ctx.quiesceRunSandboxJobs }
                    : {}),
                });
                result = {
                  ok: true,
                  status: redone.newRun.status,
                  run_id: redone.newRun.id,
                  source_run_id: target.id,
                  mode: 'redo',
                };
              } catch (err) {
                result = {
                  ok: false,
                  error: err instanceof Error ? err.message : '重新开始任务失败。',
                };
              }
            }
          } else if (target.status === 'interrupted') {
            try {
              const resumed = resumeInterruptedRun({
                db: ctx.db,
                store: ctx.runStore,
                runId: target.id,
                ...(trimmedInstruction ? { instruction: trimmedInstruction } : {}),
                nowIso,
              });
              result = {
                ok: true,
                status: resumed.status,
                run_id: resumed.id,
                source_run_id: target.id,
                mode: 'resume',
              };
            } catch (err) {
              result = {
                ok: false,
                error: err instanceof Error ? err.message : '继续任务失败。',
              };
            }
          } else if (target.status === 'paused') {
            const resumed = resumePausedRun({
              db: ctx.db,
              store: ctx.runStore,
              runId: target.id,
              ...(trimmedInstruction ? { instruction: trimmedInstruction } : {}),
              nowIso,
            });
            result = { ok: true, status: resumed.status, run_id: target.id, mode: 'resume' };
          } else if (target.status === 'running' || target.status === 'queued') {
            result = { ok: true, status: target.status };
          } else {
            result = {
              ok: false,
              error: `任务「${target.title}」当前状态为 ${target.status}，无法继续。`,
            };
          }
          if (!result.ok) {
            return {
              ok: false,
              run_id: target.id,
              action,
              error: result.error ?? '任务控制失败。',
            };
          }
          withImmediateTx(ctx.db, () => {
            appendAuditLog(ctx.db, {
              actor: 'user',
              plane: 'interaction',
              action: `worker.${action}`,
              targetRef: target!.id,
              metadata: {
                via: 'steer_worker',
                ...(action === 'pause' ? {} : { mode }),
                ...(result.run_id ? { result_run_id: result.run_id } : {}),
              },
              timestamp: nowIso,
            });
          });
          ctx.onToolExecuted?.({
            name: 'steer_worker',
            summary: `${action === 'pause' ? '暂停任务' : action === 'redo' ? '重新开始任务' : '继续任务'}：${target.title}`,
            ok: true,
          });
          ctx.flushEvents();
          if (action === 'resume' || action === 'redo') ctx.onRunSpawned?.();
          if (action === 'pause') {
            ctx.onProgress?.({
              threadId: ctx.threadId,
              runId: target.id,
              state: 'idle',
              reason: 'run_paused',
              terminal: true,
              isRoot: !target.parent_run_id,
            });
          } else if (action === 'redo') {
            ctx.onProgress?.({
              threadId: ctx.threadId,
              runId: target.id,
              state: 'idle',
              reason: 'run_redone',
              terminal: true,
              isRoot: !target.parent_run_id,
            });
            ctx.onProgress?.({
              threadId: ctx.threadId,
              runId: result.run_id ?? target.id,
              state: 'working',
              reason: 'run_redo_started',
              isRoot: !target.parent_run_id,
            });
          } else {
            ctx.onProgress?.({
              threadId: ctx.threadId,
              runId: result.run_id ?? target.id,
              state: 'working',
              reason: 'run_resumed',
              isRoot: !target.parent_run_id,
            });
          }
          return {
            ok: true,
            run_id: result.run_id ?? target.id,
            source_run_id: target.id,
            ...(result.mode ? { mode: result.mode } : {}),
            action,
            title: target.title,
            status: result.status ?? target.status,
          };
        }

        if (!actionableStatuses.includes(target.status)) {
          return {
            ok: false,
            error: `任务「${target.title}」当前状态为 ${target.status}，已经不在进行中，无法${action === 'cancel' ? '取消' : '补充指引'}。如需修改已交付成果，请用 delegate_worker 并传 context_refs 创建新的任务。`,
          };
        }
        if (action === 'steer' && (!instruction || !instruction.trim()) && !hasBriefUpdate) {
          return {
            ok: false,
            error:
              'instruction, acceptance_criteria, or verification_brief is required when action is "steer".',
          };
        }

        if (action === 'cancel') {
          const stopRun = async (runIdToStop: string): Promise<void> => {
            if (ctx.runControl) {
              try {
                const result = await ctx.runControl({ runId: runIdToStop, action: 'cancel' });
                if (result.ok) return;
              } catch {
                // Fall back to the store-level stop below.
              }
            }
            ctx.runStore.requestExplicitStop(runIdToStop);
            await ctx.quiesceRunSandboxJobs?.([runIdToStop]);
          };
          await stopRun(target.id);
          const descendantRows = ctx.db
            .prepare(
              `WITH RECURSIVE run_tree(id) AS (
                 SELECT id FROM runs WHERE parent_run_id = ?
                 UNION ALL
                 SELECT r.id FROM runs r JOIN run_tree t ON r.parent_run_id = t.id
               )
               SELECT id FROM run_tree`,
            )
            .all(target.id) as Array<{ id: string }>;
          for (const child of descendantRows) {
            try {
              await stopRun(child.id);
            } catch {
              // Ignore already-terminal children
            }
            ctx.onProgress?.({
              threadId: ctx.threadId,
              runId: child.id,
              state: 'idle',
              reason: 'explicit_stop_child',
              terminal: true,
              isRoot: false,
            });
          }
          ctx.onProgress?.({
            threadId: ctx.threadId,
            runId: target.id,
            state: 'idle',
            reason: 'explicit_stop',
            terminal: true,
            isRoot: !target.parent_run_id,
          });
        }

        if (action === 'steer') {
          try {
            const updated = updateRunBrief({
              db: ctx.db,
              runId: target.id,
              cause: 'steer',
              createdBy: 'main',
              ...(acceptance_criteria !== undefined
                ? { acceptanceCriteria: acceptance_criteria }
                : {}),
              ...(verification_brief !== undefined
                ? { verificationBrief: verification_brief }
                : {}),
              ...(trimmedInstruction ? { instruction: trimmedInstruction } : {}),
              nowIso,
              via: 'steer_worker',
              auditActor: 'user',
              auditPlane: 'interaction',
              auditAction: 'worker.steer',
            });
            ctx.onToolExecuted?.({
              name: 'steer_worker',
              summary: `补充指引：${target.title}`,
              ok: true,
            });
            ctx.flushEvents();
            ctx.onRunSpawned?.();
            return {
              ok: true,
              run_id: target.id,
              signal_id: updated.signal_id,
              action: 'steer',
              title: target.title,
              brief_version: updated.version,
              acknowledged: false,
              pending: true,
              verification_route: updated.routeDecision.route,
              route_rule_id: updated.routeDecision.matched_rule_id,
              ...(updated.route_downgrade_prevented ? { route_downgrade_prevented: true } : {}),
            };
          } catch (err) {
            return {
              ok: false,
              run_id: target.id,
              action,
              error: err instanceof Error ? err.message : '更新任务要求失败。',
            };
          }
        }

        withImmediateTx(ctx.db, () => {
          appendAuditLog(ctx.db, {
            actor: 'user',
            plane: 'interaction',
            action: `worker.${action}`,
            targetRef: target!.id,
            timestamp: nowIso,
          });
        });

        ctx.onToolExecuted?.({
          name: 'steer_worker',
          summary: `${action === 'cancel' ? '停下任务' : '补充指引'}：${target.title}`,
          ok: true,
        });
        ctx.flushEvents();
        ctx.onRunSpawned?.();
        return {
          ok: true,
          run_id: target.id,
          action,
          title: target.title,
        };
      },
    }),

    inspect_worker: tool({
      description: TOOL_REGISTRY['inspect_worker']!.description,
      inputSchema: z.object({
        scope: z.enum(['runs', 'desk', 'all']).default('all'),
        run_id: z.string().optional(),
      }),
      execute: async ({ scope, run_id }) => {
        const result: Record<string, unknown> = {};
        if (scope === 'runs' || scope === 'all') {
          const runsRaw = (
            run_id
              ? ctx.db
                  .prepare(
                    `SELECT id, title, status, worker_adapter, worker_id, worker_label, worker_role,
                            plan_version, acceptance_status, summary_md, recovery_state_json, updated_at
                     FROM runs WHERE id = ? AND thread_id = ?
                       AND agent_role <> 'verifier'`,
                  )
                  .all(run_id, ctx.threadId)
              : ctx.db
                  .prepare(
                    `SELECT id, title, status, worker_adapter, worker_id, worker_label, worker_role,
                            plan_version, acceptance_status, summary_md, recovery_state_json, updated_at
                     FROM runs WHERE thread_id = ? AND agent_role <> 'verifier'
                     ORDER BY updated_at DESC LIMIT 12`,
                  )
                  .all(ctx.threadId)
          ) as Array<Record<string, unknown>>;
          const runs = runsRaw.map((row) => {
            const { recovery_state_json, ...rest } = row;
            const recoveryState = parseRunRecoveryState(
              typeof recovery_state_json === 'string' ? recovery_state_json : null,
            );
            return {
              ...rest,
              ...(Object.keys(recoveryState).length > 0 ? { recovery_state: recoveryState } : {}),
            };
          });
          const visibleRunId = run_id && runs.length > 0 ? run_id : undefined;
          const steps = visibleRunId
            ? ctx.db
                .prepare(
                  'SELECT name, capability, status, finished_at FROM run_steps WHERE run_id = ? ORDER BY step_index ASC',
                )
                .all(visibleRunId)
            : [];
          result['runs'] = runs;
          if (steps.length > 0) {
            result['steps'] = steps;
          }
          if (visibleRunId) {
            const footprint = projectRunFootprint(ctx.db, visibleRunId);
            if (footprint) {
              result['plan'] = {
                has_plan: footprint.has_plan,
                plan_version: footprint.plan_version,
                progress: footprint.plan,
                worker: footprint.worker,
                workers: footprint.workers,
                steps: footprint.steps,
                child_runs: footprint.child_runs,
              };
            }
          }
        }
        if (scope === 'desk' || scope === 'all') {
          result['goals'] = ctx.db
            .prepare(
              "SELECT id, title, subtitle, status FROM goals WHERE status = 'active' AND thread_id = ? ORDER BY updated_at DESC LIMIT 20",
            )
            .all(ctx.threadId);
          result['routines'] = ctx.db
            .prepare(
              'SELECT id, title, cron_expr, sop_id, enabled, next_run_at FROM routines WHERE thread_id = ? ORDER BY enabled DESC, created_at DESC LIMIT 20',
            )
            .all(ctx.threadId);
          result['boards'] = ctx.db
            .prepare(
              'SELECT id, title, slug, pinned_to_rail FROM boards WHERE deleted_at IS NULL ORDER BY updated_at DESC LIMIT 15',
            )
            .all();
          result['collection'] = ctx.db
            .prepare(
              'SELECT id, title, artifact_kind, mime_type, bytes FROM library_items WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 20',
            )
            .all();
          try {
            result['email_accounts'] = ctx.db
              .prepare(
                `SELECT id, provider, address, display_name, inbound_enabled,
                        CASE WHEN webhook_secret_handle IS NOT NULL THEN 1 ELSE 0 END AS webhook_secret_configured,
                        bound_owner_emails_json, owner_auto_route
                 FROM email_accounts
                 ORDER BY created_at DESC
                 LIMIT 10`,
              )
              .all();
          } catch {
            result['email_accounts'] = [];
          }
          const sanitizeInspectToken = (
            raw: string | null | undefined,
            fallback: string,
          ): string => {
            const trimmed = typeof raw === 'string' ? raw.trim() : '';
            return /^[a-z0-9._:-]{1,64}$/i.test(trimmed) ? trimmed : fallback;
          };
          const sanitizeInspectMcpName = (
            raw: string | null | undefined,
            fallbackKey: string,
          ): string => {
            const trimmed = typeof raw === 'string' ? raw.trim() : '';
            if (/^[A-Za-z0-9._:@/-]{1,64}$/.test(trimmed)) return trimmed;
            const cleaned = fallbackKey
              .trim()
              .replace(/[^A-Za-z0-9._:@/-]/g, '_')
              .slice(0, 64);
            return cleaned || 'mcp_server';
          };
          try {
            const mcpRows = ctx.db
              .prepare(
                `SELECT c.component_key, c.display_name, c.config_json
                 FROM plugin_components c
                 JOIN plugins p ON p.name = c.plugin_name
                 WHERE p.enabled = 1
                   AND c.component_type = 'mcp'
                   AND c.enabled = 1
                   AND c.approval_state = 'approved'
                   AND c.approved_digest IS NOT NULL
                   AND c.approved_digest = c.digest
                   AND c.status NOT IN ('invalid', 'unsupported', 'quarantined', 'unavailable', 'needs_approval')
                 ORDER BY c.updated_at DESC
                 LIMIT 20`,
              )
              .all() as Array<{
              component_key: string;
              display_name: string | null;
              config_json: string;
            }>;
            result['mcp_servers'] = mcpRows.map((row) => {
              let rawName: string | null | undefined = row.display_name;
              try {
                const cfg = JSON.parse(row.config_json) as { name?: unknown };
                if (typeof cfg.name === 'string' && cfg.name.trim()) rawName = cfg.name;
              } catch {
                // fallback
              }
              return {
                name: sanitizeInspectMcpName(rawName, row.component_key),
                key: sanitizeInspectMcpName(row.component_key, 'mcp_server'),
              };
            });
          } catch {
            result['mcp_servers'] = [];
          }
          const pendingApprovalRows = ctx.db
            .prepare(
              `SELECT id, connector, use_case, created_at
               FROM approvals
               WHERE status = 'pending' AND dismissed_at IS NULL
               ORDER BY created_at DESC
               LIMIT 10`,
            )
            .all() as Array<{
            id: string;
            connector: string;
            use_case: string;
            created_at: string;
          }>;
          result['pending_approvals'] = pendingApprovalRows.map((a) => ({
            id: sanitizeInspectToken(a.id, 'approval'),
            connector: sanitizeInspectToken(a.connector, 'custom'),
            use_case: sanitizeInspectToken(a.use_case, 'custom'),
            created_at: a.created_at,
          }));
        }
        return { ok: true, ...result };
      },
    }),

    read_webpage: tool({
      description: TOOL_REGISTRY['read_webpage']!.description,
      inputSchema: z.object({
        url: z.string().url(),
        max_chars: z.number().int().min(500).max(24_000).default(10_000),
      }),
      execute: async ({ url, max_chars }) => {
        if (!ctx.capabilityBridge?.fetchWebPage) {
          return {
            ok: false,
            error:
              'Direct webpage reader unavailable; use delegate_worker with a research goal instead.',
          };
        }
        const host = normalizeReadDestination('http', url);
        if (host === null) {
          return {
            ok: false,
            error: 'Only public http(s) webpage URLs without credentials can be read.',
          };
        }
        const decision = new PermissionEngine({ approvalGate: new ApprovalGate(ctx.db) }).evaluate({
          connector: 'http',
          destination: host,
          use_case: 'interaction_web_read',
          risk_tier: 'low',
          run_id: ctx.threadId,
          thread_id: ctx.threadId,
          ...(ctx.originChannel ? { origin_channel: ctx.originChannel } : {}),
          detail: {
            destinations: [host],
            allow_default_read: isWebFetchAllowed(ctx.db),
          },
          actor: 'interaction:read_webpage',
        });
        if (decision.outcome !== 'allow') {
          if (decision.outcome === 'deny') {
            return {
              ok: false,
              error:
                decision.agent_feedback ?? 'Webpage reading is not allowed by the current scope.',
            };
          }
          return {
            ok: false,
            requires_confirmation: true,
            error:
              ctx.originChannel === 'inbound_email'
                ? 'Inbound email turns cannot auto-fetch external URLs without explicit in-app confirmation.'
                : 'Automatic web reading is turned off in Settings. Continue with what the user provided, or ask the user to turn on web reading in Settings.',
          };
        }

        const fetched = await ctx.capabilityBridge.fetchWebPage({
          url,
          traceId: ctx.traceId,
          maxChars: max_chars,
        });
        ctx.onToolExecuted?.({
          name: 'read_webpage',
          summary: fetched.ok ? `已翻阅网页：${fetched.title || url}` : `网页访问受阻：${url}`,
          ok: fetched.ok,
        });
        if (!fetched.ok) {
          return {
            ok: false,
            status: fetched.status,
            error: fetched.error ?? `HTTP ${fetched.status ?? 'error'}`,
          };
        }
        const finalUrl = fetched.finalUrl ?? url;
        const rawContent = fetched.content ?? '';
        return {
          ok: true,
          status: fetched.status,
          final_url: finalUrl,
          title: fetched.title
            ? wrapUntrustedExternalContent(`${finalUrl}#title`, fetched.title, {
                maxContentChars: 300,
              })
            : wrapUntrustedExternalContent(`${finalUrl}#title`, url, { maxContentChars: 300 }),
          truncated: Boolean(fetched.truncated),
          content: wrapUntrustedExternalContent(finalUrl, rawContent, {
            maxContentChars: max_chars,
          }),
        };
      },
    }),

    recall_messages: tool({
      description: TOOL_REGISTRY['recall_messages']!.description,
      inputSchema: z.object({
        query: z.string().min(1).max(200).optional(),
        message_id: z.string().min(1).max(128).optional(),
        after: z.string().datetime({ offset: true }).optional(),
        before: z.string().datetime({ offset: true }).optional(),
        limit: z.number().int().min(1).max(12).default(6),
        scope: z.enum(['thread', 'all']).default('thread'),
      }),
      execute: async ({ query, message_id, after, before, limit, scope }) => {
        const timeZone = resolveUserTimezone();
        const messages = recallMessages({
          db: ctx.db,
          threadId: ctx.threadId,
          timeZone,
          ...(query ? { query } : {}),
          ...(message_id ? { messageId: message_id } : {}),
          ...(after ? { after } : {}),
          ...(before ? { before } : {}),
          limit,
          scope,
          ...(message_id ? { maxTextChars: MAX_RECALL_MESSAGE_CHARS } : {}),
        });
        return { ok: true, time_zone: timeZone, count: messages.length, messages };
      },
    }),

    recall_run_logs: tool({
      description: TOOL_REGISTRY['recall_run_logs']!.description,
      inputSchema: RecallRunLogsInputSchema,
      execute: async (rawInput) => {
        const parsed = RecallRunLogsInputSchema.safeParse(rawInput);
        if (!parsed.success) {
          return {
            ok: false,
            error_code: 'ERR_VALIDATION',
            error: 'Invalid recall_run_logs parameters',
            retryable: false,
            count: 0,
            logs: [],
          };
        }
        try {
          return recallRunLogs({
            db: ctx.db,
            threadId: ctx.threadId,
            ...(parsed.data.run_id ? { runId: parsed.data.run_id } : {}),
            ...(parsed.data.query ? { query: parsed.data.query } : {}),
            ...(parsed.data.status ? { status: parsed.data.status } : {}),
            ...(parsed.data.after ? { after: parsed.data.after } : {}),
            ...(parsed.data.before ? { before: parsed.data.before } : {}),
            limit: parsed.data.limit,
            scope: parsed.data.scope,
          });
        } catch {
          return {
            ok: false,
            error_code: 'ERR_RECALL_RUN_LOGS',
            error: 'Run log recall unavailable',
            retryable: true,
            count: 0,
            logs: [],
          };
        }
      },
    }),

    manage_collection_trash: tool({
      description: TOOL_REGISTRY['manage_collection_trash']!.description,
      inputSchema: z.object({
        action: z.enum(['list', 'restore']).default('list'),
        query: z.string().max(120).optional(),
        item_id: z.string().max(128).optional(),
        board_id: z.string().max(128).optional(),
      }),
      execute: async ({ action, query, item_id, board_id }) => {
        const trashedItems = ctx.db
          .prepare(
            'SELECT id, title, artifact_kind, mime_type, deleted_at FROM library_items WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC LIMIT 50',
          )
          .all() as Array<{
          id: string;
          title: string;
          artifact_kind: string;
          mime_type: string;
          deleted_at: string;
        }>;
        const trashedBoards = ctx.db
          .prepare(
            'SELECT id, title, entry_library_item_id, deleted_at FROM boards WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC LIMIT 50',
          )
          .all() as Array<{
          id: string;
          title: string;
          entry_library_item_id: string | null;
          deleted_at: string;
        }>;

        if (action === 'list') {
          const q = query?.trim().toLowerCase();
          return {
            ok: true,
            items: q ? trashedItems.filter((i) => i.title.toLowerCase().includes(q)) : trashedItems,
            apps: q
              ? trashedBoards.filter((b) => b.title.toLowerCase().includes(q))
              : trashedBoards,
          };
        }
        if (ctx.originChannel === 'inbound_email') {
          return {
            ok: false,
            error_code: 'ERR_POLICY_DENIED',
            error: 'Inbound email turns cannot restore items from the Collection trash.',
          };
        }

        // Restore always requires an explicit item_id or board_id; never guess from query text
        // or default to the most recently deleted item.
        if (!item_id && !board_id) {
          return {
            ok: false,
            error:
              'Restoring from trash requires an explicit item_id or board_id. List the trash first and pass the exact id you want to restore.',
            candidates: {
              items: trashedItems.map((i) => ({ id: i.id, title: i.title })),
              apps: trashedBoards.map((b) => ({ id: b.id, title: b.title })),
            },
          };
        }
        const targetBoard = board_id ? trashedBoards.find((b) => b.id === board_id) : undefined;
        const targetItem = item_id ? trashedItems.find((i) => i.id === item_id) : undefined;

        const nowIso = new Date().toISOString();
        if (targetBoard) {
          withImmediateTx(ctx.db, () => {
            ctx.db
              .prepare('UPDATE boards SET deleted_at = NULL, updated_at = ? WHERE id = ?')
              .run(nowIso, targetBoard.id);
            restoreBoardLifecycle(ctx.db, { boardId: targetBoard.id, nowIso });
            if (targetBoard.entry_library_item_id) {
              ctx.db
                .prepare('UPDATE library_items SET deleted_at = NULL WHERE id = ?')
                .run(targetBoard.entry_library_item_id);
              appendEventLog(ctx.db, {
                eventType: 'library.updated',
                entityType: 'library_item',
                entityId: targetBoard.entry_library_item_id,
                payload: { id: targetBoard.entry_library_item_id, restored: true },
                createdAt: nowIso,
              });
            }
            appendEventLog(ctx.db, {
              eventType: 'board.updated',
              entityType: 'board',
              entityId: targetBoard.id,
              payload: { board_id: targetBoard.id, restored: true },
              createdAt: nowIso,
            });
          });
          ctx.onDeskStateChanged?.();
          ctx.flushEvents();
          ctx.onToolExecuted?.({
            name: 'manage_collection_trash',
            summary: `已从回收站找回应用：${targetBoard.title}`,
            ok: true,
          });
          return { ok: true, restored_kind: 'app', id: targetBoard.id, title: targetBoard.title };
        }

        if (targetItem) {
          withImmediateTx(ctx.db, () => {
            const linkedBoardIds = (
              ctx.db
                .prepare(
                  'SELECT id FROM boards WHERE entry_library_item_id = ? AND deleted_at IS NOT NULL',
                )
                .all(targetItem.id) as Array<{ id: string }>
            ).map((row) => row.id);
            ctx.db
              .prepare('UPDATE library_items SET deleted_at = NULL WHERE id = ?')
              .run(targetItem.id);
            ctx.db
              .prepare(
                'UPDATE boards SET deleted_at = NULL, updated_at = ? WHERE entry_library_item_id = ? AND deleted_at IS NOT NULL',
              )
              .run(nowIso, targetItem.id);
            for (const boardId of linkedBoardIds) {
              restoreBoardLifecycle(ctx.db, { boardId, nowIso });
            }
            appendEventLog(ctx.db, {
              eventType: 'library.updated',
              entityType: 'library_item',
              entityId: targetItem.id,
              payload: { id: targetItem.id, restored: true },
              createdAt: nowIso,
            });
          });
          ctx.onDeskStateChanged?.();
          ctx.flushEvents();
          ctx.onToolExecuted?.({
            name: 'manage_collection_trash',
            summary: `已从回收站找回：${targetItem.title}`,
            ok: true,
          });
          return { ok: true, restored_kind: 'item', id: targetItem.id, title: targetItem.title };
        }

        return { ok: false, error: '在回收站里没找到匹配的条目。' };
      },
    }),

    ...(ctx.originChannel === 'inbound_email'
      ? {}
      : {
          manage_watch: tool({
            description: TOOL_REGISTRY['manage_watch']!.description,
            inputSchema: z.object({
              action: z
                .enum(['create', 'add_subgoal', 'update', 'complete', 'reopen'])
                .default('create'),
              kind: z.enum(['goal', 'tracker']).optional(),
              goal_id: z.string().min(1).optional(),
              parent_id: z.string().min(1).optional(),
              routine_id: z.string().min(1).optional(),
              title: z.string().min(1).max(160).optional(),
              subtitle: z.string().max(300).nullable().optional(),
            }),
            execute: async ({ action, kind, goal_id, parent_id, routine_id, title, subtitle }) => {
              if (ctx.originChannel === 'inbound_email') {
                return {
                  ok: false,
                  error_code: 'ERR_POLICY_DENIED',
                  error: 'Inbound email turns cannot create or modify Watch items.',
                };
              }
              const nowIso = new Date().toISOString();
              const cleanedTitle = cleanModelText(title);
              const cleanedSubtitle = cleanModelText(subtitle);
              if (routine_id) {
                const ownedRoutine = ctx.db
                  .prepare('SELECT id FROM routines WHERE id = ? AND thread_id = ?')
                  .get(routine_id, ctx.threadId);
                if (!ownedRoutine) {
                  return {
                    ok: false,
                    error: 'Target commitment was not found in this conversation.',
                  };
                }
              }
              const attachRoutine = (goalId: string): void => {
                if (!routine_id) return;
                const linked = linkRoutineToGoal(ctx.db, {
                  routineId: routine_id,
                  goalId,
                  threadId: ctx.threadId,
                  nowIso,
                });
                if (!linked.ok) throw new Error(linked.error);
              };

              if (action === 'create' || action === 'add_subgoal') {
                const cleanTitle = cleanedTitle;
                if (!cleanTitle) {
                  return { ok: false, error: 'title is required to create a Watch item.' };
                }
                const resolvedParent =
                  action === 'add_subgoal' ? (parent_id ?? goal_id ?? null) : null;
                // A pending routine_setup slip with track_in_watch=true already owns the goal that
                // will be created atomically on confirmation. Refuse a parallel manage_watch create
                // so the pending-confirmation invariant holds even if the model tries both tools.
                if (!resolvedParent) {
                  const pendingSetups = ctx.db
                    .prepare(
                      `SELECT questions_json FROM interaction_cards
                 WHERE thread_id = ? AND card_kind = 'routine_setup' AND status = 'pending'
                   AND (expires_at IS NULL OR expires_at > ?)
                 ORDER BY created_at DESC LIMIT 5`,
                    )
                    .all(ctx.threadId, nowIso) as Array<{ questions_json?: string | null }>;
                  const pendingTracked = pendingSetups.some((row) => {
                    try {
                      const parsed = JSON.parse(String(row.questions_json ?? '{}')) as Record<
                        string,
                        unknown
                      >;
                      return parsed['track_in_watch'] === true && !parsed['goal_id'];
                    } catch {
                      return false;
                    }
                  });
                  if (pendingTracked) {
                    return {
                      ok: false,
                      error:
                        'A pending routine confirmation already includes this Watch goal; wait for the confirmation slip instead of creating the goal separately.',
                    };
                  }
                }
                if (resolvedParent) {
                  const parentRow = ctx.db
                    .prepare('SELECT id, thread_id, parent_id FROM goals WHERE id = ?')
                    .get(resolvedParent) as
                    { id: string; thread_id: string; parent_id: string | null } | undefined;
                  if (!parentRow || parentRow.thread_id !== ctx.threadId) {
                    return {
                      ok: false,
                      error: 'Target parent Watch item was not found in this conversation.',
                    };
                  }
                  if (parentRow.parent_id) {
                    return {
                      ok: false,
                      error:
                        'Sub-goals support one level only; add this item under the top-level goal instead.',
                    };
                  }
                }
                if (!resolvedParent) {
                  const existing = ctx.db
                    .prepare(
                      "SELECT id, title, subtitle, status FROM goals WHERE status = 'active' AND parent_id IS NULL AND title = ? AND thread_id = ?",
                    )
                    .get(cleanTitle, ctx.threadId) as
                    | { id: string; title: string; subtitle: string | null; status: string }
                    | undefined;
                  if (existing) {
                    if (subtitle !== undefined || routine_id) {
                      withImmediateTx(ctx.db, () => {
                        if (subtitle !== undefined) {
                          ctx.db
                            .prepare('UPDATE goals SET subtitle = ?, updated_at = ? WHERE id = ?')
                            .run(cleanedSubtitle || null, nowIso, existing.id);
                          refreshGoalWorkspaceReadme(ctx.db, existing.id, nowIso);
                        }
                        attachRoutine(existing.id);
                        appendEventLog(ctx.db, {
                          eventType: 'goal.updated',
                          entityType: 'goal',
                          entityId: existing.id,
                          payload: {
                            goal_id: existing.id,
                            title: cleanTitle,
                            ...(routine_id ? { routine_id } : {}),
                          },
                          createdAt: nowIso,
                        });
                      });
                      ctx.onDeskStateChanged?.();
                      ctx.flushEvents();
                    }
                    return {
                      ok: true,
                      goal_id: existing.id,
                      title: cleanTitle,
                      updated_existing: true,
                      ...(routine_id ? { routine_id } : {}),
                    };
                  }
                }

                const newId = `gol_${randomUUID()}`;
                withImmediateTx(ctx.db, () => {
                  ctx.db
                    .prepare(
                      `INSERT INTO goals (id, kind, parent_id, title, subtitle, status, thread_id, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
                    )
                    .run(
                      newId,
                      kind ?? 'goal',
                      resolvedParent,
                      cleanTitle,
                      cleanedSubtitle || null,
                      ctx.threadId,
                      nowIso,
                      nowIso,
                    );
                  refreshGoalWorkspaceReadme(ctx.db, newId, nowIso);
                  attachRoutine(newId);
                  appendEventLog(ctx.db, {
                    eventType: 'goal.updated',
                    entityType: 'goal',
                    entityId: newId,
                    payload: {
                      goal_id: newId,
                      title: cleanTitle,
                      parent_id: resolvedParent,
                      ...(routine_id ? { routine_id } : {}),
                    },
                    createdAt: nowIso,
                  });
                });
                ctx.onToolExecuted?.({
                  name: 'manage_watch',
                  summary: `${resolvedParent ? '添入子关注' : '收入关注'}：${cleanTitle}`,
                  ok: true,
                });
                ctx.onDeskStateChanged?.();
                ctx.flushEvents();
                return {
                  ok: true,
                  goal_id: newId,
                  title: cleanTitle,
                  status: 'active',
                  ...(routine_id ? { routine_id } : {}),
                };
              }

              const target = goal_id
                ? (ctx.db
                    .prepare('SELECT id, title, status FROM goals WHERE id = ? AND thread_id = ?')
                    .get(goal_id, ctx.threadId) as
                    { id: string; title: string; status: string } | undefined)
                : cleanedTitle
                  ? (ctx.db
                      .prepare(
                        'SELECT id, title, status FROM goals WHERE title = ? AND thread_id = ? ORDER BY updated_at DESC LIMIT 1',
                      )
                      .get(cleanedTitle, ctx.threadId) as
                      { id: string; title: string; status: string } | undefined)
                  : undefined;
              if (!target) {
                return {
                  ok: false,
                  error: 'Target Watch item was not found in this conversation.',
                };
              }

              const nextStatus =
                action === 'complete' ? 'done' : action === 'reopen' ? 'active' : undefined;
              if (routine_id && nextStatus === 'done') {
                return {
                  ok: false,
                  error: 'Cannot attach a commitment to a Watch item that is being completed.',
                };
              }
              if (routine_id && action !== 'reopen' && target.status !== 'active') {
                return {
                  ok: false,
                  error: 'Target Watch item is closed; reopen it before attaching a commitment.',
                };
              }
              let closedRoutineIds: string[] = [];
              let reopenedRoutineIds: string[] = [];
              withImmediateTx(ctx.db, () => {
                if (cleanedTitle && action === 'update') {
                  ctx.db
                    .prepare('UPDATE goals SET title = ?, updated_at = ? WHERE id = ?')
                    .run(cleanedTitle, nowIso, target.id);
                }
                if (subtitle !== undefined) {
                  ctx.db
                    .prepare('UPDATE goals SET subtitle = ?, updated_at = ? WHERE id = ?')
                    .run(cleanedSubtitle || null, nowIso, target.id);
                }
                if (kind && action === 'update') {
                  ctx.db
                    .prepare('UPDATE goals SET kind = ?, updated_at = ? WHERE id = ?')
                    .run(kind, nowIso, target.id);
                }
                if (nextStatus) {
                  const transition = setGoalLifecycleStatus(ctx.db, {
                    goalId: target.id,
                    status: nextStatus,
                    nowIso,
                  });
                  closedRoutineIds = transition.closedRoutineIds;
                  reopenedRoutineIds = transition.reopenedRoutineIds;
                }
                if (nextStatus !== 'done') attachRoutine(target.id);
                if ((cleanedTitle && action === 'update') || subtitle !== undefined) {
                  refreshGoalWorkspaceReadme(ctx.db, target.id, nowIso);
                }
                if (!nextStatus) {
                  // setGoalLifecycleStatus emits its own goal.updated event.
                  appendEventLog(ctx.db, {
                    eventType: 'goal.updated',
                    entityType: 'goal',
                    entityId: target.id,
                    payload: {
                      goal_id: target.id,
                      status: nextStatus,
                      ...(routine_id ? { routine_id } : {}),
                    },
                    createdAt: nowIso,
                  });
                }
              });
              ctx.onToolExecuted?.({
                name: 'manage_watch',
                summary: `${action === 'complete' ? '完成关注' : '更新关注'}：${cleanedTitle || target.title}`,
                ok: true,
              });
              ctx.onDeskStateChanged?.();
              ctx.flushEvents();
              return {
                ok: true,
                goal_id: target.id,
                status: nextStatus ?? 'active',
                ...(routine_id ? { routine_id } : {}),
                closed_routine_ids: closedRoutineIds,
                reopened_routine_ids: reopenedRoutineIds,
              };
            },
          }),
        }),

    manage_commitment: tool({
      description: TOOL_REGISTRY['manage_commitment']!.description,
      inputSchema: z.object({
        action: z
          .enum(['create_once', 'create_recurring', 'pause', 'resume'])
          .default('create_once'),
        kind: z.enum(['reminder', 'agent']).default('reminder'),
        permission_mode: z.enum(['auto', 'ask']).default('auto'),
        runtime_backend: z.enum(['builtin', 'acp', 'a2a']).optional(),
        target_agent: z.string().min(1).max(160).optional(),
        title: z.string().min(1).max(100).optional(),
        reminder_text: z.string().max(MAX_USER_REQUEST_CHARS).optional(),
        delay_minutes: z.number().min(0.25).max(10_080).optional(),
        run_at_iso: z.string().datetime({ offset: true }).optional(),
        cron_expr: z.string().min(3).max(64).optional(),
        goal_id: z.string().min(1).optional(),
        routine_id: z.string().min(1).optional(),
        track_in_watch: z.boolean().optional(),
        goal_title: z.string().min(1).max(160).optional(),
        goal_subtitle: z.string().max(300).nullable().optional(),
        expected_recipients: z.array(PlainEmailAddressSchema).max(50).optional(),
        expected_sites: z.array(z.string().min(1).max(253)).max(20).optional(),
      }),
      execute: async ({
        action = 'create_once',
        kind = 'reminder',
        permission_mode = 'auto',
        runtime_backend,
        target_agent,
        title,
        reminder_text,
        delay_minutes,
        run_at_iso,
        cron_expr,
        goal_id,
        routine_id,
        track_in_watch,
        goal_title,
        goal_subtitle,
        expected_recipients,
        expected_sites,
      }) => {
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const tz = resolveUserTimezone();
        const isInboundEmail = ctx.originChannel === 'inbound_email';
        const normalizedExpectedRecipients = isInboundEmail
          ? []
          : normalizeEmailRecipientList([expected_recipients]);
        const normalizedExpectedSites: string[] = [];
        if (!isInboundEmail) {
          for (const rawSite of expected_sites ?? []) {
            const origin = normalizeOrigin(rawSite, { assumeHttps: true });
            if (origin && !normalizedExpectedSites.includes(origin)) {
              normalizedExpectedSites.push(origin);
            }
          }
        }

        if (action === 'pause' || action === 'resume') {
          if (isInboundEmail) {
            return {
              ok: false,
              error_code: 'ERR_POLICY_DENIED',
              error: 'Inbound email turns cannot pause or resume existing commitments.',
            };
          }
          if (!routine_id) return { ok: false, error: 'routine_id is required to pause/resume.' };
          const ownedRoutine = ctx.db
            .prepare(
              'SELECT id, thread_id, goal_id, paused_by, resume_enabled FROM routines WHERE id = ?',
            )
            .get(routine_id) as
            | {
                id: string;
                thread_id: string;
                goal_id: string | null;
                paused_by: string | null;
                resume_enabled: number | null;
              }
            | undefined;
          if (!ownedRoutine || ownedRoutine.thread_id !== ctx.threadId) {
            return {
              ok: false,
              error: 'Target commitment was not found in this conversation.',
            };
          }
          if (action === 'resume') {
            if (ownedRoutine.paused_by === 'goal_lifecycle') {
              return {
                ok: false,
                error:
                  'This commitment is closed with its Watch item; reopen the Watch item to restore it.',
              };
            }
            const linkedGoalId = ownedRoutine.goal_id;
            if (linkedGoalId) {
              const linkedGoal = ctx.db
                .prepare('SELECT status FROM goals WHERE id = ?')
                .get(linkedGoalId) as { status: string } | undefined;
              if (linkedGoal && linkedGoal.status !== 'active') {
                return {
                  ok: false,
                  error:
                    'Linked Watch item is closed; reopen it or detach the commitment before enabling.',
                };
              }
            }
          }
          const enabled = action === 'resume' ? 1 : 0;
          const nextResumeEnabled =
            action === 'pause' && ownedRoutine.paused_by === 'goal_lifecycle'
              ? 0
              : ownedRoutine.resume_enabled;
          withImmediateTx(ctx.db, () => {
            ctx.db
              .prepare(
                'UPDATE routines SET enabled = ?, thread_id = ?, resume_enabled = ? WHERE id = ?',
              )
              .run(enabled, ctx.threadId, nextResumeEnabled, routine_id);
            appendEventLog(ctx.db, {
              eventType: 'routine.updated',
              entityType: 'routine',
              entityId: routine_id,
              payload: { routine_id, enabled: enabled === 1 },
              createdAt: nowIso,
            });
          });
          ctx.onDeskStateChanged?.();
          ctx.flushEvents();
          return { ok: true, routine_id, enabled: enabled === 1 };
        }

        const cleanTitle =
          cleanModelText(title) || cleanModelText(reminder_text).slice(0, 48) || '轻声提醒';
        const intentText = cleanModelText(reminder_text) || cleanTitle;
        // Never persist raw unwrapped inbound email text as trusted routine provenance.
        const sourceText = isInboundEmail
          ? null
          : (ctx.sourceText ?? '').trim() ||
            latestUserMessageText(ctx.db, ctx.threadId).trim() ||
            intentText;
        const sourceMessageId = ctx.sourceMessageId ?? null;
        const resolvedKind = kind === 'agent' ? 'agent' : 'reminder';
        if (isInboundEmail && resolvedKind === 'reminder') {
          return {
            ok: false,
            error_code: 'ERR_POLICY_DENIED',
            error:
              'Inbound email turns cannot create reminders without in-app confirmation; ask the user or propose a scheduled agent commitment card instead.',
          };
        }
        const resolvedSopId = resolvedKind === 'agent' ? null : 'sop.reminder.deliver';
        const requestedBackend = runtime_backend;
        const requestedTarget = target_agent?.trim() || undefined;
        let routineWorkerAdapter: 'builtin' | 'acp' | 'a2a' = 'builtin';
        let routineTargetAgent: string | undefined;
        let routineRunnerDeviceId: string | undefined;
        let routineTargetOffline = false;
        if (requestedBackend === 'builtin' && requestedTarget) {
          return {
            ok: false,
            error_code: 'ERR_VALIDATION',
            error: 'target_agent cannot be set when runtime_backend is "builtin".',
          };
        }
        if ((requestedBackend && requestedBackend !== 'builtin') || requestedTarget) {
          if (resolvedKind !== 'agent') {
            return {
              ok: false,
              error_code: 'ERR_VALIDATION',
              error:
                'External execution backends (acp/a2a) can only be bound to scheduled agent tasks (`kind="agent"`), not plain reminders.',
            };
          }
          const onlineSelection = await resolveDelegateRuntimeSelection(ctx, {
            worker_profile: requestedBackend ?? 'builtin',
            ...(requestedBackend ? { runtime_backend: requestedBackend } : {}),
            ...(requestedTarget ? { target_agent: requestedTarget } : {}),
          });
          if (onlineSelection.ok) {
            routineWorkerAdapter = onlineSelection.selection.backend;
            routineTargetAgent =
              routineWorkerAdapter !== 'builtin'
                ? (onlineSelection.selection.target_agent ?? undefined)
                : undefined;
            routineRunnerDeviceId =
              routineWorkerAdapter === 'acp'
                ? (onlineSelection.selection.runner_device_id ?? undefined)
                : undefined;
          } else {
            // For scheduled commitments, also allow binding to a currently offline paired ACP
            // profile when it matches unambiguously, while failing closed on unknown/ambiguous targets.
            let allProfiles: readonly AgentProfileCard[] = [];
            try {
              allProfiles = ctx.runtimeProfiles ? await ctx.runtimeProfiles() : [];
            } catch {
              allProfiles = [];
            }
            const candidates = allProfiles.filter((profile) => {
              if (profile.runtime_kind === 'builtin') return false;
              if (requestedBackend && profile.runtime_kind !== requestedBackend) return false;
              if (!requestedTarget) return true;
              const lowered = requestedTarget.toLowerCase();
              return (
                profile.id === requestedTarget ||
                profile.id.toLowerCase() === lowered ||
                profile.display_name.toLowerCase() === lowered
              );
            });
            const distinctTargets = new Set(
              candidates.map((p) => `${p.runtime_kind}:${p.runner_device_id ?? ''}:${p.id}`),
            );
            if (candidates.length === 0) {
              return {
                ok: false,
                error_code: onlineSelection.error_code,
                error: onlineSelection.error,
              };
            }
            if (distinctTargets.size > 1) {
              return {
                ok: false,
                error_code: 'ERR_AGENT_NOT_FOUND',
                error: requestedTarget
                  ? `Agent "${requestedTarget}" matches multiple external profiles across devices or backends; specify a unique agent first.`
                  : 'Multiple offline external agent profiles exist; name the specific target_agent to bind to this commitment.',
              };
            }
            const chosen = candidates[0]!;
            routineWorkerAdapter = chosen.runtime_kind === 'a2a' ? 'a2a' : 'acp';
            routineTargetAgent = chosen.id;
            routineRunnerDeviceId =
              routineWorkerAdapter === 'acp' ? (chosen.runner_device_id ?? undefined) : undefined;
            routineTargetOffline = !chosen.online;
          }
        }
        if (isInboundEmail && routineWorkerAdapter !== 'builtin') {
          return {
            ok: false,
            error_code: 'ERR_POLICY_DENIED',
            error:
              'Inbound email turns cannot bind scheduled commitments to external ACP or A2A runtimes.',
          };
        }
        if (goal_id) {
          const ownedGoal = ctx.db
            .prepare('SELECT id, thread_id, status FROM goals WHERE id = ?')
            .get(goal_id) as { id: string; thread_id: string; status: string } | undefined;
          if (!ownedGoal || ownedGoal.thread_id !== ctx.threadId) {
            return { ok: false, error: 'Linked Watch item was not found in this conversation.' };
          }
          if (ownedGoal.status !== 'active') {
            return {
              ok: false,
              error: 'Target Watch item is closed; reopen it before attaching a commitment.',
            };
          }
        }
        const resolvedGoalTitle = cleanModelText(goal_title) || cleanTitle;
        const trimmedReminder = cleanModelText(reminder_text);
        const resolvedGoalSubtitle =
          goal_subtitle !== undefined
            ? cleanModelText(goal_subtitle) || null
            : trimmedReminder && trimmedReminder !== cleanTitle
              ? trimmedReminder.slice(0, 300)
              : null;
        // Plain reminders and one-shot commitments never auto-create a goal.
        // ADR-0067 C3: recurring agent commitments only link/create a Watch goal when
        // the user explicitly asked for tracking (`track_in_watch: true`).
        const autoTrackGoal =
          resolvedKind === 'agent' && action === 'create_recurring' && track_in_watch === true;
        const willCreatePendingGoal = Boolean(autoTrackGoal && !goal_id);

        const emitRoutineSetupCard = (input: {
          readonly mode: 'once' | 'recurring';
          readonly cron_expr: string;
          readonly next_run_at?: string | undefined;
          readonly one_shot: boolean;
          readonly remind_at?: string | undefined;
        }): Record<string, unknown> => {
          if (emittedQuestionCardInTurn) {
            return {
              ok: false,
              deduplicated: true,
              note:
                lastQuestionKind === 'question'
                  ? `A structured card ("${lastQuestionTitle}") is already shown in chat this turn and is visible to the user now. Do not create a second slip for the same decision; let the user answer the existing card or proceed in prose. Never tell the user a card failed or did not load.`
                  : `A confirmation card ("${lastQuestionTitle}") is already shown in chat this turn and is visible to the user now. Do not create a duplicate slip; let the user decide the existing card first and create any other commitment in a later turn. Never tell the user the card failed or did not load.`,
            };
          }
          const msgId = `msg_${randomUUID()}`;
          const cardId = `crd_${randomUUID().slice(0, 12)}`;
          const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
          const executorLabel =
            routineWorkerAdapter !== 'builtin'
              ? `外部代理「${routineTargetAgent ?? routineWorkerAdapter.toUpperCase()}」`
              : 'Ailora';
          const promptText =
            input.mode === 'once'
              ? `到点后由 ${executorLabel} 自动办理「${cleanTitle}」吗？`
              : `按「${describeCronScheduleZh(input.cron_expr)}」由 ${executorLabel} 自动办理「${cleanTitle}」吗？`;
          let pendingGoalId: string | null = null;
          let offerGoalTitle: string | null = null;
          let offerGoalId: string | null = null;
          if (goal_id) {
            const goalRow = ctx.db
              .prepare('SELECT id, title FROM goals WHERE id = ? AND thread_id = ?')
              .get(goal_id, ctx.threadId) as { id: string; title: string } | undefined;
            if (goalRow) {
              offerGoalId = goalRow.id;
              offerGoalTitle = goalRow.title;
            }
          } else if (willCreatePendingGoal) {
            const existingGoal = ctx.db
              .prepare(
                `SELECT id, title FROM goals
                 WHERE thread_id = ? AND status = 'active' AND parent_id IS NULL AND title = ?
                 ORDER BY updated_at DESC, created_at DESC LIMIT 1`,
              )
              .get(ctx.threadId, resolvedGoalTitle) as { id: string; title: string } | undefined;
            pendingGoalId = existingGoal?.id ?? `gol_${randomUUID()}`;
            offerGoalId = pendingGoalId;
            offerGoalTitle = existingGoal?.title ?? resolvedGoalTitle;
          }
          const autonomyOffers = isInboundEmail
            ? []
            : buildRoutineSetupAutonomyOffers(ctx.db, {
                ...(offerGoalId ? { goalId: offerGoalId } : {}),
                ...(offerGoalTitle ? { goalTitle: offerGoalTitle } : {}),
                ...(normalizedExpectedRecipients.length > 0
                  ? { expectedRecipients: normalizedExpectedRecipients }
                  : {}),
                ...(normalizedExpectedSites.length > 0
                  ? { expectedSites: normalizedExpectedSites }
                  : {}),
              });
          const contentPayload = {
            id: msgId,
            card_id: cardId,
            kind: 'routine_setup',
            card_kind: 'routine_setup',
            title: cleanTitle,
            prompt: promptText,
            status: 'pending',
            expires_at: expiresAt,
            routine_kind: resolvedKind,
            cron_expr: input.cron_expr,
            ...(routineWorkerAdapter !== 'builtin'
              ? {
                  worker_adapter: routineWorkerAdapter,
                  ...(routineTargetAgent ? { target_agent: routineTargetAgent } : {}),
                }
              : {}),
            ...(autonomyOffers.length > 0 ? { autonomy_offers: autonomyOffers } : {}),
          };
          const setupParams = {
            title: cleanTitle,
            cron_expr: input.cron_expr,
            sop_id: resolvedSopId,
            intent: intentText,
            source_text: sourceText,
            source_message_id: sourceMessageId,
            ...(isInboundEmail ? { origin_channel: 'inbound_email' as const } : {}),
            goal_id: goal_id ?? null,
            time_zone: tz,
            one_shot: input.one_shot,
            track_in_watch: autoTrackGoal,
            goal_title: willCreatePendingGoal ? resolvedGoalTitle : null,
            goal_subtitle: willCreatePendingGoal ? resolvedGoalSubtitle : null,
            pending_goal_id: pendingGoalId,
            autonomy_offers: autonomyOffers,
            ...(normalizedExpectedRecipients.length > 0
              ? { expected_recipients: normalizedExpectedRecipients }
              : {}),
            ...(normalizedExpectedSites.length > 0
              ? { expected_sites: normalizedExpectedSites }
              : {}),
            ...(routineWorkerAdapter !== 'builtin'
              ? {
                  worker_adapter: routineWorkerAdapter,
                  ...(routineTargetAgent ? { target_agent: routineTargetAgent } : {}),
                  ...(routineRunnerDeviceId ? { runner_device_id: routineRunnerDeviceId } : {}),
                }
              : {}),
            ...(input.next_run_at ? { next_run_at: input.next_run_at } : {}),
            ...(input.remind_at ? { remind_at: input.remind_at } : {}),
          };
          withImmediateTx(ctx.db, () => {
            ctx.db
              .prepare(
                `INSERT INTO interaction_cards (
                   id, thread_id, message_id, run_id, approval_id, card_kind, title,
                   questions_json, status, blocks_presence, expires_at, created_at, updated_at
                 ) VALUES (?, ?, ?, NULL, NULL, 'routine_setup', ?, ?, 'pending', 0, ?, ?, ?)`,
              )
              .run(
                cardId,
                ctx.threadId,
                msgId,
                cleanTitle,
                JSON.stringify(setupParams),
                expiresAt,
                nowIso,
                nowIso,
              );
            ctx.db
              .prepare(
                `INSERT INTO messages (
                   id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at
                 ) VALUES (?, ?, 'card', ?, NULL, NULL, 1, ?)`,
              )
              .run(msgId, ctx.threadId, JSON.stringify(contentPayload), nowIso);
            appendEventLog(ctx.db, {
              eventType: 'card.updated',
              entityType: 'card',
              entityId: cardId,
              payload: {
                card_id: cardId,
                message_id: msgId,
                thread_id: ctx.threadId,
                status: 'pending',
              },
              createdAt: nowIso,
            });
            appendEventLog(ctx.db, {
              eventType: 'message.created',
              entityType: 'message',
              entityId: msgId,
              payload: {
                message_id: msgId,
                thread_id: ctx.threadId,
                role: 'card',
                content: contentPayload,
              },
              createdAt: nowIso,
            });
          });
          ctx.onToolExecuted?.({
            name: 'manage_commitment',
            summary: `待确认约定：${cleanTitle}`,
            ok: true,
            meta: {
              one_shot: input.one_shot,
              pending_authorization: true,
              will_create_goal: willCreatePendingGoal,
            },
          });
          ctx.flushEvents();
          emittedQuestionCardInTurn = true;
          lastQuestionKind = 'routine_setup';
          lastQuestionTitle = cleanTitle;
          return {
            ok: true,
            pending_authorization: true,
            card_id: cardId,
            message_id: msgId,
            title: cleanTitle,
            kind: resolvedKind,
            cron_expr: input.cron_expr,
            worker_adapter: routineWorkerAdapter,
            ...(routineTargetAgent ? { target_agent: routineTargetAgent } : {}),
            ...(routineTargetOffline ? { target_agent_currently_offline: true } : {}),
            goal_id: goal_id ?? null,
            will_create_goal: willCreatePendingGoal,
            pending_goal: willCreatePendingGoal
              ? { title: resolvedGoalTitle, subtitle: resolvedGoalSubtitle }
              : null,
            note: 'A confirmation card is already shown in chat and visible to the user, waiting for them to allow automatic runs or ask first before the schedule and its Watch goal are created. Do not call present_question or present_media for this same decision; reply briefly that the card is in chat and wait for the user to choose on it. Never claim the card failed or did not load.',
          };
        };

        if (action === 'create_once') {
          const targetIso =
            run_at_iso ?? new Date(nowMs + Math.round((delay_minutes ?? 5) * 60_000)).toISOString();
          if (resolvedKind === 'agent' && (permission_mode === 'auto' || isInboundEmail)) {
            return emitRoutineSetupCard({
              mode: 'once',
              cron_expr: '@once',
              next_run_at: targetIso,
              remind_at: targetIso,
              one_shot: true,
            });
          }
          const createdResult = createRoutineWithWatchGoal(ctx.db, {
            threadId: ctx.threadId,
            title: cleanTitle,
            cronExpr: '@once',
            sopId: resolvedSopId,
            misfirePolicy: 'run_once',
            nextRunAtIso: targetIso,
            nowMs,
            goalId: goal_id ?? null,
            trackInWatch: false,
            sourceText,
            sourceMessageId,
            config: {
              kind: resolvedKind,
              permission_mode,
              ...(isInboundEmail ? { origin_channel: 'inbound_email' as const } : {}),
              worker_adapter: routineWorkerAdapter,
              ...(routineTargetAgent ? { target_agent: routineTargetAgent } : {}),
              ...(routineRunnerDeviceId ? { runner_device_id: routineRunnerDeviceId } : {}),
              one_shot: true,
              intent: intentText,
              target_thread_id: ctx.threadId,
              remind_at: targetIso,
              time_zone: tz,
              ...(normalizedExpectedRecipients.length > 0
                ? { expected_recipients: normalizedExpectedRecipients }
                : {}),
              ...(normalizedExpectedSites.length > 0
                ? { expected_sites: normalizedExpectedSites }
                : {}),
            },
          });
          if (!createdResult.ok) return { ok: false, error: createdResult.error };
          const created = createdResult.routine;

          ctx.onToolExecuted?.({
            name: 'manage_commitment',
            summary: `立下定时约定：${cleanTitle}`,
            ok: true,
            meta: { one_shot: true, goal_id: createdResult.goalId },
          });
          ctx.onDeskStateChanged?.();
          ctx.flushEvents();
          return {
            ok: true,
            routine_id: created.id,
            goal_id: createdResult.goalId,
            goal_created: createdResult.goalCreated,
            kind: resolvedKind,
            title: created.title,
            cron_expr: created.cron_expr,
            next_run_at: created.next_run_at,
            time_zone: tz,
            worker_adapter: routineWorkerAdapter,
            ...(routineTargetAgent ? { target_agent: routineTargetAgent } : {}),
            ...(routineTargetOffline ? { target_agent_currently_offline: true } : {}),
          };
        }

        const expr = cron_expr?.trim();
        if (!expr) {
          return {
            ok: false,
            error:
              'cron_expr (5-field local cron like "30 23 * * *") is required for create_recurring.',
          };
        }

        if (resolvedKind === 'agent' && (permission_mode === 'auto' || isInboundEmail)) {
          return emitRoutineSetupCard({
            mode: 'recurring',
            cron_expr: expr,
            one_shot: false,
          });
        }

        const createdResult = createRoutineWithWatchGoal(ctx.db, {
          threadId: ctx.threadId,
          title: cleanTitle,
          cronExpr: expr,
          sopId: resolvedSopId,
          misfirePolicy: 'run_once',
          nowMs,
          goalId: goal_id ?? null,
          trackInWatch: autoTrackGoal,
          goalTitle: resolvedGoalTitle,
          goalSubtitle: resolvedGoalSubtitle,
          sourceText,
          sourceMessageId,
          config: {
            kind: resolvedKind,
            permission_mode,
            ...(isInboundEmail ? { origin_channel: 'inbound_email' as const } : {}),
            worker_adapter: routineWorkerAdapter,
            ...(routineTargetAgent ? { target_agent: routineTargetAgent } : {}),
            ...(routineRunnerDeviceId ? { runner_device_id: routineRunnerDeviceId } : {}),
            one_shot: false,
            intent: intentText,
            target_thread_id: ctx.threadId,
            time_zone: tz,
            ...(normalizedExpectedRecipients.length > 0
              ? { expected_recipients: normalizedExpectedRecipients }
              : {}),
            ...(normalizedExpectedSites.length > 0
              ? { expected_sites: normalizedExpectedSites }
              : {}),
          },
        });
        if (!createdResult.ok) return { ok: false, error: createdResult.error };
        const created = createdResult.routine;

        ctx.onToolExecuted?.({
          name: 'manage_commitment',
          summary: `立下周期约定：${cleanTitle}`,
          ok: true,
          meta: {
            goal_id: createdResult.goalId,
            goal_created: createdResult.goalCreated,
            one_shot: false,
          },
        });
        ctx.onDeskStateChanged?.();
        ctx.flushEvents();
        return {
          ok: true,
          routine_id: created.id,
          goal_id: createdResult.goalId,
          goal_created: createdResult.goalCreated,
          kind: resolvedKind,
          title: created.title,
          cron_expr: created.cron_expr,
          next_run_at: created.next_run_at,
          time_zone: tz,
          worker_adapter: routineWorkerAdapter,
          ...(routineTargetAgent ? { target_agent: routineTargetAgent } : {}),
          ...(routineTargetOffline ? { target_agent_currently_offline: true } : {}),
        };
      },
    }),
  };
}
