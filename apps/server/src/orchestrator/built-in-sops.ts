import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  BoardManifestSchema,
  DEFAULT_SANDBOX_IMAGE,
  MAX_BOARD_HTML_BYTES,
  formatApprovalDestinationLabel,
  SopSpecSchema,
  WORKER_HEARTBEAT_INTERVAL_MS,
  type BrowserToolBridge,
  type ProgressState,
  type SubagentRole,
  type SopSpec,
  type WorkerAdapterKind,
} from '@ailora/protocol';
import {
  PreapprovalStore,
  isOwnWorkspaceReversibleSandboxAction,
  type ApprovalGate,
} from '../approval/index.js';
import type {
  GitHubConnector,
  HostHttpConnector,
  SandboxBrokerClient,
} from '../capabilities/index.js';
import { resolveSafeDataPath } from '../config/workspace-fs.js';
import { appendAuditLog, appendEventLog, withImmediateTx } from '../db/index.js';
import { projectModelText, type ModelGateway } from '../llm/index.js';
import {
  BuiltinGeneralWorkerAdapter,
  WorkerRegistry,
  containsCspBlockedEval,
  extractCleanBoardHtml,
  generateBoardHtmlDetailed,
  sanitizeBoardHtml,
  type WorkerChildSummary,
  type WorkerDeskBridge,
  type WorkerMcpBridge,
  type WorkerRunResult,
  type WorkerSteerMessage,
} from '../worker/index.js';
import { WatchObserver } from '../watch/index.js';
import type { RunRow, RunStore } from './checkpointer.js';
import {
  persistApprovalBlockedHandoff,
  presentSopOutcome,
  recordToolDispatchedVerifierDecision,
  runAcceptancePipeline,
  type AcceptancePresentationCallback,
} from './acceptance-pipeline.js';
import { normalizeRunAgentRole } from './agent-roles.js';
import { ConcurrentRunPool } from './pool.js';
import type { RuntimeProgressCallback } from './progress-events.js';
import { RouterSignalBus } from './signal-bus.js';
import { SopDagRunner } from './sop-runner.js';

export {
  containsCspBlockedEval,
  extractCleanBoardHtml,
  generateBoardHtmlDetailed,
  sanitizeBoardHtml,
};

export type BuiltInSopId =
  'sop.digest.daily' | 'sop.review.weekly' | 'sop.library.triage' | 'sop.reminder.deliver';

export interface BuiltInSopCatalogItem {
  readonly id: BuiltInSopId;
  readonly titleZh: string;
  readonly titleEn: string;
  readonly spec: SopSpec;
}

export const BUILT_IN_SOPS: readonly BuiltInSopCatalogItem[] = [
  {
    id: 'sop.digest.daily',
    titleZh: '每日案头晨报',
    titleEn: 'Daily Desk Digest',
    spec: SopSpecSchema.parse({
      schema_version: '1.0',
      sop_id: 'sop.digest.daily',
      title: '每日案头晨报',
      description: 'Gather recent notes, sparks, and memories into a calm desk digest.',
      constraints: { max_cost_usd: 0.25, timeout_ms: 180_000, durability: 'async' },
      steps: [
        {
          step_id: 'collect_context',
          name: '汇总近况与惦记',
          capability: 'steward.context.read',
          depends_on: [],
          idempotency_key_template: '{run_id}:{step_id}',
        },
        {
          step_id: 'synthesize_digest',
          name: '拟写晨间摘要',
          capability: 'llm.fast_cheap.generate',
          depends_on: ['collect_context'],
          idempotency_key_template: '{run_id}:{step_id}',
        },
        {
          step_id: 'publish_digest',
          name: '归档并递交轻声提示',
          capability: 'interaction.digest.publish',
          depends_on: ['synthesize_digest'],
          idempotency_key_template: '{run_id}:{step_id}',
        },
      ],
    }),
  },
  {
    id: 'sop.review.weekly',
    titleZh: '每周回顾手记',
    titleEn: 'Weekly Reflection Review',
    spec: SopSpecSchema.parse({
      schema_version: '1.0',
      sop_id: 'sop.review.weekly',
      title: '每周回顾手记',
      description: 'Compile weekly reflection letter grounded in stored memories and goals.',
      constraints: { max_cost_usd: 0.4, timeout_ms: 240_000, durability: 'async' },
      steps: [
        {
          step_id: 'collect_week_context',
          name: '梳理过去七天行迹与记忆',
          capability: 'steward.context.read',
          depends_on: [],
          idempotency_key_template: '{run_id}:{step_id}',
        },
        {
          step_id: 'compose_reflection',
          name: '整理一周复盘信笺',
          capability: 'llm.balanced.generate',
          depends_on: ['collect_week_context'],
          idempotency_key_template: '{run_id}:{step_id}',
        },
        {
          step_id: 'archive_review',
          name: '放入 Ailora 的家并记入对话',
          capability: 'library.markdown.save',
          depends_on: ['compose_reflection'],
          idempotency_key_template: '{run_id}:{step_id}',
        },
      ],
    }),
  },
  {
    id: 'sop.library.triage',
    titleZh: '整理惦记与留存文档',
    titleEn: 'Sparks & Library Triage',
    spec: SopSpecSchema.parse({
      schema_version: '1.0',
      sop_id: 'sop.library.triage',
      title: '整理惦记与留存文档',
      description: 'Organize pending sparks and summarize saved library items.',
      constraints: { max_cost_usd: 0.25, timeout_ms: 180_000, durability: 'async' },
      steps: [
        {
          step_id: 'scan_items',
          name: '清点尚未整理的惦记与文档',
          capability: 'steward.sparks.read',
          depends_on: [],
          idempotency_key_template: '{run_id}:{step_id}',
        },
        {
          step_id: 'apply_triage',
          name: '归纳主题并生成整理目录',
          capability: 'library.triage.apply',
          depends_on: ['scan_items'],
          idempotency_key_template: '{run_id}:{step_id}',
        },
      ],
    }),
  },
  {
    id: 'sop.reminder.deliver',
    titleZh: '轻声提醒',
    titleEn: 'Gentle Reminder',
    spec: SopSpecSchema.parse({
      schema_version: '1.0',
      sop_id: 'sop.reminder.deliver',
      title: '轻声提醒',
      description:
        'Deliver a timely, warm reminder directly in dialogue without creating extraneous files.',
      constraints: { max_cost_usd: 0.1, timeout_ms: 60_000, durability: 'async' },
      steps: [
        {
          step_id: 'deliver_reminder',
          name: '到点递出轻声提醒',
          capability: 'interaction.reminder.deliver',
          depends_on: [],
          idempotency_key_template: '{run_id}:{step_id}',
        },
      ],
    }),
  },
];

const SOP_LOOKUP = new Map<string, BuiltInSopCatalogItem>(
  BUILT_IN_SOPS.map((item) => [item.id, item]),
);

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export async function generateBoardHtmlWithGateway(params: {
  readonly gateway: ModelGateway;
  readonly title: string;
  readonly purpose: string;
  readonly existingHtml?: string | undefined;
  readonly traceId: string;
  readonly runId?: string | undefined;
}): Promise<string> {
  const outcome = await generateBoardHtmlDetailed(params);
  return outcome.html;
}

export interface BuiltInRunWorkerOptions {
  readonly dataDir?: string | undefined;
  readonly approvalGate?: ApprovalGate | undefined;
  readonly preapprovalStore?: PreapprovalStore | undefined;
  readonly httpConnector?: HostHttpConnector | undefined;
  readonly githubConnector?: GitHubConnector | undefined;
  readonly sandboxClient?: SandboxBrokerClient | null | undefined;
  readonly sandboxImage?: string | undefined;
  readonly mcpManager?: WorkerMcpBridge | undefined;
  readonly browserBroker?: BrowserToolBridge | undefined;
  readonly deskBridge?: WorkerDeskBridge | undefined;
  readonly workerRegistry?: WorkerRegistry | undefined;
  readonly watchObserver?: Pick<WatchObserver, 'inspectAcceptance'> | undefined;
  readonly maxConcurrency?: number | undefined;
  readonly onSlotAvailable?: (() => void) | undefined;
  readonly onRunReplyDelivered?: ((runId: string, nowIso: string) => void) | undefined;
  readonly onSkillOutcome?: ((slug: string, ok: boolean) => void) | undefined;
  readonly onPresentation?: AcceptancePresentationCallback | undefined;
  /** Main-owned presentation exit for runtime approval slips (never emitted by worker code). */
  readonly onApprovalPresentation?:
    ((input: Parameters<WorkerDeskBridge['emitApprovalCard']>[0]) => void) | undefined;
  /** Runtime-driven five-state progress events (ADR-0041 §10; fixed state keys only). */
  readonly onProgress?: RuntimeProgressCallback | undefined;
}

/**
 * Keeps the raw package identity on the approval row for grants, while showing a readable
 * dependency-set label on the user-facing approval card instead of `package:...@digest`.
 */
export function formatApprovalCardDestination(useCase: string, destination: string): string {
  return formatApprovalDestinationLabel(useCase, destination, 'zh');
}

export function createSqliteFallbackDeskBridge(
  db: DatabaseSync,
  dataDir: string,
  flushEvents: () => void,
): WorkerDeskBridge {
  return {
    applyAvatarPack: () => ({ packId: 'fallback', displayName: 'Ailora' }),
    publishBoard: (input) => {
      const nowIso = new Date().toISOString();
      const boardHtmlBytes = Buffer.byteLength(input.html, 'utf8');
      if (boardHtmlBytes > MAX_BOARD_HTML_BYTES) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Board HTML exceeds the 1 MiB limit (${boardHtmlBytes} bytes).`,
        );
      }
      type ExistingBoardRow = {
        id: string;
        slug: string;
        title: string;
        entry_library_item_id: string | null;
        config_json: string;
        source_run_id: string | null;
        deliverable_key: string;
      };
      const requestedKeyRaw = input.deliverableKey?.trim() || 'app';
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(requestedKeyRaw)) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Invalid deliverable_key "${requestedKeyRaw}" for board publication`,
        );
      }
      const deliverableKey = requestedKeyRaw;
      let existing = input.boardId
        ? (db
            .prepare(
              'SELECT id, slug, title, entry_library_item_id, config_json, source_run_id, deliverable_key FROM boards WHERE id = ? AND deleted_at IS NULL',
            )
            .get(input.boardId) as ExistingBoardRow | undefined)
        : undefined;
      if (!existing && input.runId) {
        // Keyed 1:N boards: one run may own multiple apps; retries update the same key in place.
        existing = db
          .prepare(
            `SELECT id, slug, title, entry_library_item_id, config_json, source_run_id, deliverable_key FROM boards
             WHERE deleted_at IS NULL AND source_run_id = ? AND deliverable_key = ?
             ORDER BY updated_at DESC LIMIT 1`,
          )
          .get(input.runId, deliverableKey) as ExistingBoardRow | undefined;
      }

      const boardId = existing?.id ?? input.boardId ?? `brd_${randomUUID().slice(0, 12)}`;
      const slug = existing?.slug ?? `board-${boardId.replace(/^brd_/, '')}`;
      const targetTitle = (input.title || existing?.title || '桌面应用').trim().slice(0, 60);
      const storagePath = `library/${boardId}.html`;

      let preservedState: Record<string, unknown> = {};
      if (existing) {
        try {
          const parsedCfg = JSON.parse(existing.config_json) as { state?: unknown };
          if (
            parsedCfg.state &&
            typeof parsedCfg.state === 'object' &&
            !Array.isArray(parsedCfg.state)
          ) {
            preservedState = parsedCfg.state as Record<string, unknown>;
          }
        } catch {
          preservedState = {};
        }
      }

      BoardManifestSchema.parse({
        schema_version: '1.0',
        id: boardId,
        slug,
        title: targetTitle.slice(0, 48),
        icon: 'layout-grid',
        kind: 'html_app',
        pinned_to_rail: true,
        entry_path: storagePath,
        data_bindings: [{ key: 'state', source: 'board_state', readonly: false }],
        allowed_actions: ['quote_to_chat', 'update_board_state'],
      });
      const safeFile = resolveSafeDataPath(dataDir, storagePath);
      mkdirSync(dirname(safeFile.absPath), { recursive: true });
      writeFileSync(safeFile.absPath, input.html, 'utf8');

      let libId = existing?.entry_library_item_id ?? `lib_${randomUUID()}`;
      const resolvedSourceRunId = input.runId ?? existing?.source_run_id;
      const resolvedDeliverableKey = existing?.deliverable_key || deliverableKey;
      const nextConfigJson = JSON.stringify({
        html: input.html,
        summary: input.summary,
        app_mode: input.appMode ?? 'interactive',
        state: preservedState,
        data_bindings: [{ key: 'state', source: 'board_state', readonly: false }],
        allowed_actions: ['quote_to_chat', 'update_board_state'],
      });
      const htmlBytes = Buffer.byteLength(input.html, 'utf8');
      const htmlHash = sha256Hex(input.html);

      withImmediateTx(db, () => {
        const existingLib = existing?.entry_library_item_id
          ? (db
              .prepare('SELECT id FROM library_items WHERE id = ?')
              .get(existing.entry_library_item_id) as { id: string } | undefined)
          : undefined;
        if (existingLib) {
          libId = existingLib.id;
          db.prepare(
            `UPDATE library_items
             SET title = ?, content_hash = ?, bytes = ?, deleted_at = NULL
             WHERE id = ?`,
          ).run(targetTitle, htmlHash, htmlBytes, libId);
        } else {
          db.prepare(
            `INSERT INTO library_items (
               id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path, bytes, tags_json, created_at
             ) VALUES (?, ?, ?, 'html_preview', 'text/html', ?, ?, ?, '["board"]', ?)`,
          ).run(libId, input.runId ?? null, targetTitle, htmlHash, storagePath, htmlBytes, nowIso);
        }

        if (existing) {
          db.prepare(
            `UPDATE boards
             SET title = ?, entry_library_item_id = ?, config_json = ?,
                 source_run_id = ?, deliverable_key = ?, updated_at = ?
             WHERE id = ?`,
          ).run(
            targetTitle,
            libId,
            nextConfigJson,
            resolvedSourceRunId ?? null,
            resolvedDeliverableKey,
            nowIso,
            boardId,
          );
        } else {
          db.prepare(
            `INSERT INTO boards (
               id, slug, title, icon, kind, pinned_to_rail, sort_order, entry_library_item_id,
               config_json, source_run_id, deliverable_key, created_at, updated_at
             ) VALUES (?, ?, ?, 'layout-grid', 'html_app', 1, 0, ?, ?, ?, ?, ?, ?)`,
          ).run(
            boardId,
            slug,
            targetTitle,
            libId,
            nextConfigJson,
            resolvedSourceRunId ?? null,
            resolvedDeliverableKey,
            nowIso,
            nowIso,
          );
        }

        appendEventLog(db, {
          eventType: 'board.updated',
          entityType: 'board',
          entityId: boardId,
          payload: { board_id: boardId, slug, title: targetTitle },
          createdAt: nowIso,
        });
        appendAuditLog(db, {
          actor: 'worker:builtin',
          plane: 'orchestrator',
          action: existing ? 'board.updated' : 'board.created',
          targetRef: boardId,
          metadata: { title: targetTitle, run_id: input.runId ?? null },
          timestamp: nowIso,
        });
      });
      return { boardId, libraryItemId: libId, slug };
    },
    publishLibraryItem: (input) => {
      const nowIso = new Date().toISOString();
      const contentHash = createHash('sha256').update(input.bytes).digest('hex');
      const normalizeSourcePath = (raw: string): string =>
        raw.replace(/\\/g, '/').replace(/^\/+/, '');
      const normalizedSourcePath = input.sourcePath ? normalizeSourcePath(input.sourcePath) : null;
      const sourcePathTag = normalizedSourcePath
        ? `worker_source_path:${normalizedSourcePath}`
        : null;
      let existing: { id: string; storage_path: string } | undefined;
      if (input.runId && sourcePathTag) {
        const candidates = db
          .prepare(
            `SELECT id, storage_path, tags_json FROM library_items
             WHERE source_run_id = ? AND deleted_at IS NULL
             ORDER BY created_at ASC`,
          )
          .all(input.runId) as Array<{ id: string; storage_path: string; tags_json: string }>;
        const sourceTagPrefix = 'worker_source_path:';
        const matched = candidates.find((row) => {
          try {
            const tags = JSON.parse(row.tags_json) as unknown;
            return (
              Array.isArray(tags) &&
              tags.some(
                (tag) =>
                  typeof tag === 'string' &&
                  tag.startsWith(sourceTagPrefix) &&
                  normalizeSourcePath(tag.slice(sourceTagPrefix.length)) === normalizedSourcePath,
              )
            );
          } catch {
            return false;
          }
        });
        if (matched) existing = matched;
      }
      if (!existing && input.runId) {
        existing = db
          .prepare(
            `SELECT id, storage_path FROM library_items
             WHERE source_run_id = ? AND content_hash = ? AND deleted_at IS NULL
             ORDER BY created_at ASC LIMIT 1`,
          )
          .get(input.runId, contentHash) as { id: string; storage_path: string } | undefined;
      }
      if (existing) {
        const existingPath = existing.storage_path;
        const safeExisting = resolveSafeDataPath(dataDir, existingPath);
        mkdirSync(dirname(safeExisting.absPath), { recursive: true });
        writeFileSync(safeExisting.absPath, input.bytes);
        const tags = Array.from(
          new Set([...(input.tags ?? []), ...(sourcePathTag ? [sourcePathTag] : [])]),
        );
        withImmediateTx(db, () => {
          db.prepare(
            `UPDATE library_items
             SET title = ?, artifact_kind = ?, mime_type = ?, content_hash = ?, bytes = ?, tags_json = ?
             WHERE id = ?`,
          ).run(
            input.title,
            input.artifactKind,
            input.mimeType,
            contentHash,
            input.bytes.byteLength,
            JSON.stringify(tags),
            existing!.id,
          );
          appendEventLog(db, {
            eventType: 'library.updated',
            entityType: 'library_item',
            entityId: existing!.id,
            payload: { id: existing!.id, title: input.title, updated: true },
            createdAt: nowIso,
          });
        });
        return { libraryItemId: existing.id, storagePath: existingPath };
      }
      const libId = `lib_${randomUUID()}`;
      const ext = input.mimeType.includes('html')
        ? '.html'
        : input.mimeType.includes('markdown')
          ? '.md'
          : '.bin';
      const storagePath = `library/${libId}${ext}`;
      const safeFile = resolveSafeDataPath(dataDir, storagePath);
      mkdirSync(dirname(safeFile.absPath), { recursive: true });
      writeFileSync(safeFile.absPath, input.bytes);
      const tags = Array.from(
        new Set([...(input.tags ?? []), ...(sourcePathTag ? [sourcePathTag] : [])]),
      );
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO library_items (
             id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path, bytes, tags_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          libId,
          input.runId ?? null,
          input.title,
          input.artifactKind,
          input.mimeType,
          contentHash,
          storagePath,
          input.bytes.byteLength,
          JSON.stringify(tags),
          nowIso,
        );
        appendEventLog(db, {
          eventType: 'library.updated',
          entityType: 'library_item',
          entityId: libId,
          payload: { id: libId, title: input.title },
          createdAt: nowIso,
        });
      });
      return { libraryItemId: libId, storagePath };
    },
    emitApprovalCard: (input) => {
      const cardId = `crd_${randomUUID().slice(0, 12)}`;
      const nowIso = new Date().toISOString();
      const payload = {
        id: input.cardMessageId,
        card_id: cardId,
        kind: 'approval',
        card_kind: 'approval',
        approval_id: input.approvalId,
        title: input.title,
        prompt: input.prompt,
        connector: input.connector,
        destination: input.destination,
        risk_tier: input.riskTier,
        status: 'pending',
        expires_at: input.expiresAt,
        ...(input.routineId ? { routine_id: input.routineId } : {}),
        ...(input.allowRemember ? { allow_remember: true } : {}),
        ...(input.allowScopeGrant ? { allow_scope_grant: true } : {}),
        ...(input.allowBrowserSession ? { allow_browser_session: true } : {}),
        ...(input.useCase ? { use_case: input.useCase } : {}),
      };
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO interaction_cards (
             id, thread_id, message_id, run_id, approval_id, card_kind, title,
             questions_json, status, blocks_presence, expires_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, 'approval', ?, '[]', 'pending', 0, ?, ?, ?)`,
        ).run(
          cardId,
          input.threadId,
          input.cardMessageId,
          input.runId,
          input.approvalId,
          input.title,
          input.expiresAt,
          nowIso,
          nowIso,
        );
        db.prepare(
          `INSERT INTO messages (
             id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at
           ) VALUES (?, ?, 'card', ?, NULL, ?, 1, ?)`,
        ).run(input.cardMessageId, input.threadId, JSON.stringify(payload), input.runId, nowIso);
        appendEventLog(db, {
          eventType: 'card.updated',
          entityType: 'card',
          entityId: cardId,
          payload: {
            card_id: cardId,
            message_id: input.cardMessageId,
            thread_id: input.threadId,
            approval_id: input.approvalId,
          },
          createdAt: nowIso,
        });
        appendEventLog(db, {
          eventType: 'message.created',
          entityType: 'message',
          entityId: input.cardMessageId,
          payload: {
            message_id: input.cardMessageId,
            thread_id: input.threadId,
            role: 'card',
            content: payload,
          },
          createdAt: nowIso,
        });
      });
    },
    flushEvents,
  };
}

function summarizeChildTask(
  db: DatabaseSync,
  childRunId: string,
  parentRunId: string,
): WorkerChildSummary | null {
  const row = db
    .prepare(
      `SELECT id, title, status, summary_md, updated_at FROM runs
       WHERE id = ? AND parent_run_id = ? AND COALESCE(agent_role, 'worker') <> 'verifier'`,
    )
    .get(childRunId, parentRunId) as
    | {
        id: string;
        title: string;
        status: string;
        summary_md: string | null;
        updated_at: string;
      }
    | undefined;
  if (!row) return null;
  const artifacts = db
    .prepare(
      `SELECT id, title, mime_type FROM library_items
       WHERE source_run_id = ? AND deleted_at IS NULL
       ORDER BY created_at DESC LIMIT 6`,
    )
    .all(row.id) as Array<{ id: string; title: string; mime_type: string }>;
  return {
    runId: row.id,
    title: row.title,
    status: row.status,
    summary: projectModelText(row.summary_md ?? '', { stripXmlTags: true }).slice(0, 1200),
    updatedAt: row.updated_at,
    artifacts: artifacts.map((a) => ({
      title: a.title,
      mimeType: a.mime_type,
      libraryItemId: a.id,
    })),
  };
}

export class BuiltInRunWorker {
  private readonly sopRunner: SopDagRunner;
  private readonly dataDir: string;
  private readonly workerRegistry: WorkerRegistry;
  private readonly deskBridge: WorkerDeskBridge;
  private readonly signalBus: RouterSignalBus;
  private readonly pool: ConcurrentRunPool;
  private readonly watchObserver: Pick<WatchObserver, 'inspectAcceptance'>;

  constructor(
    private readonly db: DatabaseSync,
    private readonly store: RunStore,
    private readonly gateway: ModelGateway,
    private readonly onEventsFlushed?: (() => void) | undefined,
    private readonly options?: BuiltInRunWorkerOptions | undefined,
  ) {
    this.dataDir = options?.dataDir ?? resolve(process.cwd(), '.ailora-worker-tmp');
    this.sopRunner = new SopDagRunner(db, store);
    this.workerRegistry = options?.workerRegistry ?? new WorkerRegistry();
    if (!this.workerRegistry.get('builtin')) {
      this.workerRegistry.register(new BuiltinGeneralWorkerAdapter());
    }
    this.deskBridge =
      options?.deskBridge ??
      createSqliteFallbackDeskBridge(db, this.dataDir, () => this.onEventsFlushed?.());
    this.signalBus = new RouterSignalBus(db);
    this.pool = new ConcurrentRunPool(
      db,
      store,
      this.signalBus,
      options?.maxConcurrency ?? 3,
      options?.onSlotAvailable,
    );
    this.watchObserver = options?.watchObserver ?? new WatchObserver(db, { gateway });
  }

  getPool(): ConcurrentRunPool {
    return this.pool;
  }

  getSignalBus(): RouterSignalBus {
    return this.signalBus;
  }

  private emitRunProgress(
    run: Pick<RunRow, 'id' | 'thread_id' | 'agent_role' | 'parent_run_id'>,
    state: ProgressState,
    reason: string,
    options: { readonly terminal?: boolean | undefined } = {},
  ): void {
    if (normalizeRunAgentRole(run.agent_role) === 'verifier') return;
    if (!this.options?.onProgress) return;
    this.options.onProgress({
      threadId: run.thread_id,
      runId: run.id,
      state,
      reason,
      isRoot: !run.parent_run_id,
      ...(options.terminal !== undefined ? { terminal: options.terminal } : {}),
    });
  }

  async drainQueuedRuns(limit = 3): Promise<number> {
    return this.pool.drainOnce(async (run, helpers) => {
      await this.executeRun(run, helpers);
      const latest = this.store.getRunById(run.id);
      return {
        summaryMd: latest?.summary_md
          ? projectModelText(latest.summary_md, { stripXmlTags: true })
          : undefined,
      };
    }, limit);
  }

  private async executeRun(
    run: RunRow,
    helpers?: {
      readonly abortSignal?: AbortSignal | undefined;
      readonly drainSteers?: (() => readonly WorkerSteerMessage[]) | undefined;
    },
  ): Promise<void> {
    const agentRole = normalizeRunAgentRole(run.agent_role);
    this.emitRunProgress(run, 'working', 'run_started');
    if (run.mode === 'sop' && (run.parent_run_id || agentRole !== 'worker')) {
      // ADR-0040 Phase 1: only root worker runs may enter built-in SOP fast paths
      // (reminders/digest/library workflows write user-visible output or artifacts).
      if (run.status !== 'running') {
        this.store.transitionRun(run.id, 'running', {
          leaseOwner: 'worker-pool',
          leaseExpiresAt: new Date(Date.now() + 180_000).toISOString(),
        });
      }
      this.store.transitionRun(run.id, 'failed', {
        reason: `role_sop_forbidden:${run.parent_run_id ? 'child:' : ''}${agentRole}`,
        acceptanceStatus: 'not_applicable',
      });
      this.emitRunProgress(
        run,
        run.parent_run_id ? 'idle' : 'needs_attention',
        run.parent_run_id ? 'child_failed' : 'run_failed',
        { terminal: true },
      );
      this.onEventsFlushed?.();
      return;
    }
    const sopItem = run.sop_id ? SOP_LOOKUP.get(run.sop_id) : undefined;
    if (run.mode === 'sop' && sopItem) {
      await this.executeBuiltInSop(run, sopItem, helpers);
      return;
    }
    await this.executeWithWorkerAdapter(run, helpers);
  }

  private async executeBuiltInSop(
    run: RunRow,
    sopItem: BuiltInSopCatalogItem,
    helpers?: {
      readonly abortSignal?: AbortSignal | undefined;
      readonly drainSteers?: (() => readonly WorkerSteerMessage[]) | undefined;
    },
  ): Promise<void> {
    const abortedStep = (stepId: string, attempt: number) => ({
      step_id: stepId,
      attempt,
      status: 'succeeded' as const,
      summary: 'Paused before side effects',
      outputs: { paused: true },
      artifacts: [],
    });
    if (sopItem.id === 'sop.reminder.deliver') {
      const cp = this.store.getLatestCheckpoint(run.id);
      const rawIntent = cp?.state?.['intent'];
      const runIntent =
        typeof rawIntent === 'string' && rawIntent.trim() ? rawIntent.trim() : run.title;
      await this.sopRunner.execute({
        runId: run.id,
        spec: sopItem.spec,
        signal: helpers?.abortSignal,
        stepExecutor: async ({ step, attempt, signal }) => {
          if (signal?.aborted) return abortedStep(step.step_id, attempt);
          const nowIso = new Date().toISOString();
          // ADR-0041 §6: reminder SOP creates an internal candidate/handoff; the main
          // presentation exit is the only path that writes a user message. Explicit reminders
          // stay exempt from silence/budget gates and never trigger a verifier.
          const presented = await presentSopOutcome({
            db: this.db,
            dataDir: this.dataDir,
            run,
            isReminder: true,
            reminderDetail: runIntent,
            isRoutine: true,
            ...(this.options?.onPresentation
              ? { onPresentation: this.options.onPresentation }
              : {}),
          });
          if (signal?.aborted) return abortedStep(step.step_id, attempt);
          if (presented.deliverToChat) {
            this.postRunReplyToThread(run.thread_id, run.id, presented.presentationText, nowIso, {
              includeDeliverables: false,
            });
          }
          withImmediateTx(this.db, () => {
            this.db
              .prepare('UPDATE runs SET summary_md = ?, updated_at = ? WHERE id = ?')
              .run(projectModelText(presented.presentationText).slice(0, 2000), nowIso, run.id);
          });
          return {
            step_id: step.step_id,
            attempt,
            status: 'succeeded',
            summary: `Delivered reminder: ${run.title}`,
            outputs: { delivered: true },
            artifacts: [],
          };
        },
      });
      this.emitRunProgress(run, 'idle', 'reminder_complete', { terminal: true });
      this.onEventsFlushed?.();
      return;
    }

    const result = await this.sopRunner.execute({
      runId: run.id,
      spec: sopItem.spec,
      signal: helpers?.abortSignal,
      stepExecutor: async ({ step, attempt, contextByStep, signal }) => {
        if (signal?.aborted) return abortedStep(step.step_id, attempt);
        if (step.step_id.startsWith('collect') || step.step_id === 'scan_items') {
          const sparks = this.db
            .prepare(
              "SELECT id, content, created_at FROM sparks WHERE status = 'captured' ORDER BY created_at DESC LIMIT 12",
            )
            .all() as Array<{ id: string; content: string; created_at: string }>;
          const claims = this.db
            .prepare(
              "SELECT topic, text FROM claims WHERE status = 'active' ORDER BY salience DESC LIMIT 12",
            )
            .all() as Array<{ topic: string; text: string }>;
          const goals = this.db
            .prepare(
              "SELECT title, status FROM goals WHERE status = 'active' ORDER BY updated_at DESC LIMIT 10",
            )
            .all() as Array<{ title: string; status: string }>;
          return {
            step_id: step.step_id,
            attempt,
            status: 'succeeded',
            summary: `Collected ${sparks.length} sparks, ${claims.length} claims, ${goals.length} goals`,
            outputs: { sparks, claims, goals },
            artifacts: [],
          };
        }

        if (
          step.step_id === 'synthesize_digest' ||
          step.step_id === 'compose_reflection' ||
          step.step_id === 'apply_triage'
        ) {
          const collectKey = Object.keys(contextByStep)[0] ?? '';
          const collected = (contextByStep[collectKey] ?? {}) as {
            sparks?: Array<{ content: string }>;
            claims?: Array<{ topic: string; text: string }>;
            goals?: Array<{ title: string }>;
          };

          const sparkLines = (collected.sparks ?? []).map((s) => `- ${s.content}`).join('\n');
          const claimLines = (collected.claims ?? [])
            .map((c) => `- [${c.topic}] ${c.text}`)
            .join('\n');
          const goalLines = (collected.goals ?? []).map((g) => `- ${g.title}`).join('\n');

          let bodyMd = '';
          if (this.gateway.isTierReady('fast_cheap')) {
            const gen = await this.gateway.generateText({
              tier: sopItem.id === 'sop.review.weekly' ? 'balanced' : 'fast_cheap',
              scenario: 'watch',
              plane: 'orchestrator',
              traceId: run.trace_id,
              runId: run.id,
              system:
                'You are Ailora compiling a calm, concise personal desk note in warm prose Markdown. Stick strictly to the supplied data.',
              prompt: `Task: ${sopItem.titleZh}\nGoals:\n${goalLines || '(none)'}\nSparks:\n${sparkLines || '(none)'}\nMemories:\n${claimLines || '(none)'}`,
              ...(signal ? { abortSignal: signal } : {}),
            });
            if (signal?.aborted) return abortedStep(step.step_id, attempt);
            bodyMd = gen.text;
          } else {
            bodyMd = [
              `# ${sopItem.titleZh}`,
              '',
              `### 眼下记挂的「惦记」(${(collected.sparks ?? []).length} 条)`,
              sparkLines || '- 暂无未整理的惦记。',
              '',
              `### 进行中的「关注」(${(collected.goals ?? []).length} 项)`,
              goalLines || '- 案头暂未挂起固定事项。',
              '',
              `### 重点记忆锚点 (${(collected.claims ?? []).length} 条)`,
              claimLines || '- 记忆库仍很轻盈。',
            ].join('\n');
          }

          if (signal?.aborted) return abortedStep(step.step_id, attempt);
          return {
            step_id: step.step_id,
            attempt,
            status: 'succeeded',
            summary: `Composed ${sopItem.titleZh}`,
            outputs: { markdown: bodyMd },
            artifacts: [],
          };
        }

        if (signal?.aborted) return abortedStep(step.step_id, attempt);
        const synthKey = Object.keys(contextByStep).at(-1) ?? '';
        const synth = contextByStep[synthKey] as { markdown?: string } | undefined;
        const md = synth?.markdown ?? `${sopItem.titleZh} 已完成。`;
        const nowIso = new Date().toISOString();
        const libId = `lib_${randomUUID()}`;
        const libDir = resolve(this.dataDir, 'library');
        mkdirSync(libDir, { recursive: true });
        writeFileSync(join(libDir, `${libId}.md`), md, 'utf8');

        withImmediateTx(this.db, () => {
          this.db
            .prepare(
              `INSERT INTO library_items (
                 id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path, bytes, tags_json, created_at
               ) VALUES (?, ?, ?, 'markdown', 'text/markdown', ?, ?, ?, '["sop"]', ?)`,
            )
            .run(
              libId,
              run.id,
              sopItem.titleZh,
              sha256Hex(md),
              `library/${libId}.md`,
              Buffer.byteLength(md, 'utf8'),
              nowIso,
            );
          appendEventLog(this.db, {
            eventType: 'library.updated',
            entityType: 'library_item',
            entityId: libId,
            payload: { title: sopItem.titleZh, run_id: run.id },
            createdAt: nowIso,
          });
        });

        return {
          step_id: step.step_id,
          attempt,
          status: 'succeeded',
          summary: `Published ${sopItem.titleZh} to library`,
          outputs: { library_item_id: libId },
          artifacts: [],
        };
      },
    });

    if (result.status === 'awaiting_approval') {
      this.emitRunProgress(run, 'awaiting_user', 'approval_required');
    } else if (result.status === 'completed') {
      const presented = await presentSopOutcome({
        db: this.db,
        dataDir: this.dataDir,
        run,
        isReminder: false,
        isRoutine: Boolean(run.idempotency_key?.startsWith('routine:')),
        ...(this.options?.onPresentation ? { onPresentation: this.options.onPresentation } : {}),
      });
      const nowIso = new Date().toISOString();
      if (presented.deliverToChat) {
        this.postRunReplyToThread(run.thread_id, run.id, presented.presentationText, nowIso, {
          includeDeliverables: presented.includeDeliverables,
        });
      }
      withImmediateTx(this.db, () => {
        this.db
          .prepare('UPDATE runs SET summary_md = ?, updated_at = ? WHERE id = ?')
          .run(projectModelText(presented.presentationText).slice(0, 2000), nowIso, run.id);
      });
      this.emitRunProgress(run, 'idle', 'delivery_complete', { terminal: true });
    } else if (result.status === 'failed' || result.status === 'escalated') {
      this.emitRunProgress(
        run,
        run.parent_run_id ? 'idle' : 'needs_attention',
        run.parent_run_id ? 'child_failed' : 'run_failed',
        { terminal: true },
      );
    } else {
      this.emitRunProgress(run, 'idle', 'sop_settled', { terminal: true });
    }

    this.onEventsFlushed?.();
  }

  private drainPendingSteers(runId: string): WorkerSteerMessage[] {
    const rows = this.db
      .prepare(
        `SELECT id, run_id, payload_json, created_at
         FROM router_signals
         WHERE run_id = ? AND signal_type IN ('worker.steer', 'worker.cancel') AND status = 'pending'
         ORDER BY created_at ASC`,
      )
      .all(runId) as Array<{
      id: string;
      run_id: string;
      payload_json: string;
      created_at: string;
    }>;

    if (rows.length === 0) return [];
    const nowIso = new Date().toISOString();
    const out: WorkerSteerMessage[] = [];
    withImmediateTx(this.db, () => {
      for (const r of rows) {
        this.db
          .prepare(
            "UPDATE router_signals SET status = 'done', processed_at = ?, updated_at = ? WHERE id = ?",
          )
          .run(nowIso, nowIso, r.id);
        try {
          const parsed = JSON.parse(r.payload_json) as { instruction?: string };
          if (parsed.instruction) {
            out.push({
              id: r.id,
              runId: r.run_id,
              instruction: parsed.instruction,
              receivedAt: r.created_at,
            });
          }
        } catch {
          // ignore
        }
      }
    });
    return out;
  }

  private async executeWithWorkerAdapter(
    run: RunRow,
    helpers?: {
      readonly abortSignal?: AbortSignal | undefined;
      readonly drainSteers?: (() => readonly WorkerSteerMessage[]) | undefined;
    },
  ): Promise<void> {
    const leaseExpiresAt = new Date(Date.now() + 180_000).toISOString();
    if (run.status !== 'running') {
      this.store.transitionRun(run.id, 'running', {
        leaseOwner: 'worker-pool',
        leaseExpiresAt,
      });
    } else {
      withImmediateTx(this.db, () => {
        this.db
          .prepare(
            'UPDATE runs SET lease_owner = ?, lease_expires_at = ?, updated_at = ? WHERE id = ?',
          )
          .run('worker-pool', leaseExpiresAt, new Date().toISOString(), run.id);
      });
    }
    this.onEventsFlushed?.();

    const checkpoint = this.store.getLatestCheckpoint(run.id);
    const metaRow = this.db
      .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
      .get(run.id) as { value_json: string } | undefined;
    let taskMeta: Record<string, unknown> = {};
    if (metaRow) {
      try {
        taskMeta = JSON.parse(metaRow.value_json) as Record<string, unknown>;
      } catch {
        taskMeta = {};
      }
    }
    const intent =
      (typeof taskMeta['intent'] === 'string' && taskMeta['intent']) ||
      (typeof checkpoint?.state['intent'] === 'string' && checkpoint.state['intent']) ||
      run.title;

    let criteria: string[] = [];
    if (run.acceptance_criteria_json) {
      try {
        const parsed = JSON.parse(run.acceptance_criteria_json);
        if (Array.isArray(parsed)) criteria = parsed.map((c) => String(c));
      } catch {
        criteria = [];
      }
    }

    const adapterKind = (run.worker_adapter ?? 'builtin') as WorkerAdapterKind;
    const agentRole = normalizeRunAgentRole(run.agent_role);
    if (agentRole !== 'worker' && adapterKind !== 'builtin') {
      // Coordinator/verifier boundaries are enforced by the built-in role profiles; external
      // execution runtimes have workspace write/exec capabilities and are workers only.
      this.store.transitionRun(run.id, 'failed', {
        reason: `role_adapter_mismatch:${agentRole}:${adapterKind}`,
        acceptanceStatus: 'not_applicable',
      });
      this.onEventsFlushed?.();
      return;
    }
    const adapter = this.workerRegistry.get(adapterKind);
    if (!adapter) {
      this.store.transitionRun(run.id, 'failed', { reason: `Missing adapter ${adapterKind}` });
      return;
    }

    const fallbackAc = new AbortController();
    const abortSignal = helpers?.abortSignal ?? fallbackAc.signal;
    const leaseHeartbeat = setInterval(() => {
      if (abortSignal.aborted) return;
      const now = new Date().toISOString();
      const nextLease = new Date(Date.now() + 180_000).toISOString();
      try {
        withImmediateTx(this.db, () => {
          this.db
            .prepare(
              "UPDATE runs SET lease_expires_at = ?, updated_at = ? WHERE id = ? AND status = 'running'",
            )
            .run(nextLease, now, run.id);
        });
      } catch {
        // Non-fatal if DB closed during shutdown
      }
    }, WORKER_HEARTBEAT_INTERVAL_MS);
    leaseHeartbeat.unref();

    const workspaceSubdir =
      agentRole === 'verifier' &&
      typeof taskMeta['workspace_subdir'] === 'string' &&
      run.parent_run_id !== null &&
      taskMeta['workspace_subdir'] === `tasks/${run.parent_run_id}`
        ? taskMeta['workspace_subdir']
        : `tasks/${run.id}`;
    const buildSpec = () => ({
      runId: run.id,
      threadId: run.thread_id,
      traceId: run.trace_id,
      title: run.title,
      intent,
      mode: run.mode,
      sopId: run.sop_id,
      adapter: adapterKind,
      agentRole: normalizeRunAgentRole(run.agent_role),
      acceptanceCriteria: criteria,
      workspaceSubdir,
      maxRounds: run.max_rounds,
      maxCostUsd: run.max_cost_usd,
      timeoutMs: run.timeout_ms,
      inputRefs: Array.isArray(taskMeta['input_refs'])
        ? taskMeta['input_refs'].map((r) => String(r))
        : [],
      metadata: {
        ...taskMeta,
        ...(() => {
          try {
            const row = this.db
              .prepare(
                "SELECT value_json FROM run_context WHERE run_id = ? AND key = 'active_attempt_idempotency_key'",
              )
              .get(run.id) as { value_json: string } | undefined;
            if (!row) return {};
            const parsed = JSON.parse(row.value_json) as { key?: unknown };
            return typeof parsed.key === 'string' && parsed.key.trim()
              ? { repair_idempotency_key: parsed.key.trim() }
              : {};
          } catch {
            return {};
          }
        })(),
      },
    });
    const buildContext = () => ({
      db: this.db,
      dataDir: this.dataDir,
      gateway: this.gateway,
      approvalGate:
        this.options?.approvalGate ??
        ({
          verifyAndConsumeGrant: () => {
            throw new Error('ApprovalGate unavailable');
          },
        } as unknown as ApprovalGate),
      httpConnector: this.options?.httpConnector,
      githubConnector: this.options?.githubConnector,
      sandboxClient: this.options?.sandboxClient ?? undefined,
      sandboxImage: this.options?.sandboxImage ?? DEFAULT_SANDBOX_IMAGE,
      mcpManager: this.options?.mcpManager,
      browserBroker: this.options?.browserBroker,
      deskBridge: this.deskBridge,
      preapprovalStore: this.options?.preapprovalStore,
      ...(typeof taskMeta['routine_id'] === 'string' ? { routineId: taskMeta['routine_id'] } : {}),
      permissionMode: taskMeta['permission_mode'] === 'ask' ? ('ask' as const) : ('auto' as const),
      resumedApprovals: this.db
        .prepare(
          `SELECT connector, destination, use_case, scope FROM approvals
           WHERE run_id = ? AND status = 'approved'
           ORDER BY decided_at DESC LIMIT 5`,
        )
        .all(run.id) as Array<{
        connector: string;
        destination: string;
        use_case: string;
        scope: 'once' | 'run' | 'always';
      }>,
      workerId: run.worker_id ?? run.id,
      ...(this.options?.onSkillOutcome ? { onSkillOutcome: this.options.onSkillOutcome } : {}),
      abortSignal,
      onProgress: (state: ProgressState, reason: string) => {
        this.emitRunProgress(run, state, reason);
      },
      drainSteers: () => {
        const fromCheckpoints = this.drainPendingSteers(run.id);
        const fromPool = helpers?.drainSteers?.() ?? [];
        if (fromPool.length === 0) return fromCheckpoints;
        if (fromCheckpoints.length === 0) return [...fromPool];
        const seen = new Set(fromCheckpoints.map((s) => s.id));
        return [...fromCheckpoints, ...fromPool.filter((s) => !seen.has(s.id))];
      },
      spawnChildTask: async (child: {
        readonly parentRunId: string;
        readonly threadId: string;
        readonly title: string;
        readonly intent: string;
        readonly adapter?: WorkerAdapterKind | undefined;
        readonly agentRole?: SubagentRole | undefined;
        readonly acceptanceCriteria?: readonly string[] | undefined;
        readonly verificationBrief?: import('@ailora/protocol').VerificationBrief | undefined;
        readonly metadata?: Record<string, unknown> | undefined;
      }) => {
        // ADR-0040: run creation validates the parent's role/depth and persists
        // parent_run_id + agent_role atomically (no post-insert parent rewrite).
        const cleanChildText = (value: string): string =>
          projectModelText(value, { stripXmlTags: true }).trim();
        const safeTitle =
          cleanChildText(child.title).replace(/\s+/g, ' ').slice(0, 120).trim() || '子智能体';
        const safeIntent = cleanChildText(child.intent).slice(0, 2000).trim() || safeTitle;
        const safeAcceptanceCriteria = (child.acceptanceCriteria ?? [])
          .map((criterion) => cleanChildText(criterion).slice(0, 300))
          .filter((criterion) => criterion.length > 0);
        const spawned = this.store.spawnRun({
          schema_version: '1.0',
          idempotency_key: `child:${child.parentRunId}:${randomUUID().slice(0, 8)}`,
          trace_id: run.trace_id,
          thread_id: child.threadId,
          session_key: `ailora:web:${child.threadId}`,
          title: safeTitle,
          intent: safeIntent,
          acceptance_criteria: safeAcceptanceCriteria,
          mode: 'react',
          credential_scope: [],
          constraints: {
            max_rounds: 8,
            max_cost_usd: 0.75,
            timeout_ms: 300_000,
            durability: 'async',
          },
          input_refs: [],
          worker_label: safeTitle.slice(0, 120) || '子智能体',
          worker_role: 'subagent',
          agent_role: child.agentRole ?? 'worker',
          parent_run_id: child.parentRunId,
          ...(child.verificationBrief ? { verification_brief: child.verificationBrief } : {}),
        });
        const childTaskMeta = {
          intent: safeIntent,
          ...(child.metadata ?? {}),
        };
        withImmediateTx(this.db, () => {
          this.db
            .prepare(
              `INSERT OR REPLACE INTO run_context (run_id, key, value_json, updated_at)
               VALUES (?, 'task_meta', ?, ?)`,
            )
            .run(spawned.run.id, JSON.stringify(childTaskMeta), new Date().toISOString());
          appendEventLog(this.db, {
            eventType: 'run.updated',
            entityType: 'run',
            entityId: child.parentRunId,
            payload: {
              run_id: child.parentRunId,
              child_run_id: spawned.run.id,
              agent_role: spawned.run.agent_role ?? child.agentRole ?? 'worker',
            },
            createdAt: new Date().toISOString(),
          });
        });
        this.onEventsFlushed?.();
        queueMicrotask(() => {
          void this.drainQueuedRuns(this.pool.maxConcurrency).catch(() => undefined);
        });
        return { runId: spawned.run.id, status: spawned.run.status };
      },
      listChildTasks: async (input: { readonly parentRunId: string }) => {
        const rows = this.db
          .prepare(
            `SELECT id FROM runs WHERE parent_run_id = ? AND COALESCE(agent_role, 'worker') <> 'verifier' ORDER BY created_at ASC LIMIT 50`,
          )
          .all(input.parentRunId) as Array<{ id: string }>;
        return rows
          .map((row) => summarizeChildTask(this.db, row.id, input.parentRunId))
          .filter((item): item is NonNullable<typeof item> => item !== null);
      },
      getChildTask: async (input: { readonly parentRunId: string; readonly runId: string }) =>
        summarizeChildTask(this.db, input.runId, input.parentRunId),
      waitChildTasks: async (input: {
        readonly parentRunId: string;
        readonly runIds?: readonly string[] | undefined;
        readonly timeoutMs: number;
      }) => {
        const deadline = Date.now() + Math.max(0, Math.min(input.timeoutMs, 60_000));
        const terminal = new Set(['completed', 'failed', 'cancelled']);
        let children: Array<NonNullable<ReturnType<typeof summarizeChildTask>>> = [];
        for (;;) {
          const ids = this.db
            .prepare(
              `SELECT id, status, COALESCE(agent_role, 'worker') AS agent_role FROM runs
               WHERE parent_run_id = ? ORDER BY created_at ASC LIMIT 50`,
            )
            .all(input.parentRunId) as Array<{ id: string; status: string; agent_role: string }>;
          const wanted = input.runIds && input.runIds.length > 0 ? new Set(input.runIds) : null;
          const selected = ids.filter((row) => !wanted || wanted.has(row.id));
          children = selected
            .filter((row) => row.agent_role !== 'verifier')
            .map((row) => summarizeChildTask(this.db, row.id, input.parentRunId))
            .filter((item): item is NonNullable<typeof item> => item !== null)
            .map((item) => ({
              runId: item.runId,
              title: item.title,
              status: item.status,
              summary: item.summary,
              updatedAt: item.updatedAt,
              artifacts: item.artifacts,
            }));
          // Verifier children stay hidden from the returned child list but are included in the
          // pending predicate so a coordinator cannot finish before their decision is persisted.
          const pending = selected.some((row) => !terminal.has(row.status));
          if (!pending || Date.now() >= deadline || abortSignal.aborted) {
            return { children, pending };
          }
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
      },
      steerChildTask: async (input: {
        readonly parentRunId: string;
        readonly runId: string;
        readonly instruction: string;
      }) => {
        const child = summarizeChildTask(this.db, input.runId, input.parentRunId);
        if (!child) return { ok: false, error: `Child run "${input.runId}" not found.` };
        if (['completed', 'failed', 'cancelled'].includes(child.status)) {
          return { ok: false, error: `Child run "${input.runId}" already ${child.status}.` };
        }
        const nowIso = new Date().toISOString();
        withImmediateTx(this.db, () => {
          this.db
            .prepare(
              `INSERT INTO router_signals (
                 id, lane, source_layer, signal_type, thread_id, run_id, dedup_key,
                 payload_json, status, attempts, available_at, created_at, updated_at
               ) VALUES (?, 'urgent', 'worker', 'worker.steer', ?, ?, NULL, ?, 'pending', 0, ?, ?, ?)`,
            )
            .run(
              `sig_${randomUUID().slice(0, 12)}`,
              run.thread_id,
              child.runId,
              JSON.stringify({
                run_id: child.runId,
                action: 'steer',
                instruction: input.instruction,
              }),
              nowIso,
              nowIso,
              nowIso,
            );
        });
        return { ok: true };
      },
      cancelChildTask: async (input: { readonly parentRunId: string; readonly runId: string }) => {
        const child = summarizeChildTask(this.db, input.runId, input.parentRunId);
        if (!child) return { ok: false, error: `Child run "${input.runId}" not found.` };
        if (['completed', 'failed', 'cancelled'].includes(child.status)) {
          return { ok: true };
        }
        this.store.requestExplicitStop(input.runId);
        const nowIso = new Date().toISOString();
        withImmediateTx(this.db, () => {
          this.db
            .prepare(
              `INSERT INTO router_signals (
                 id, lane, source_layer, signal_type, thread_id, run_id, dedup_key,
                 payload_json, status, attempts, available_at, created_at, updated_at
               ) VALUES (?, 'urgent', 'worker', 'worker.cancel', ?, ?, NULL, ?, 'pending', 0, ?, ?, ?)`,
            )
            .run(
              `sig_${randomUUID().slice(0, 12)}`,
              run.thread_id,
              input.runId,
              JSON.stringify({ run_id: input.runId, action: 'cancel', instruction: '' }),
              nowIso,
              nowIso,
              nowIso,
            );
        });
        return { ok: true };
      },
    });
    const persistSummary = (text: string): void => {
      withImmediateTx(this.db, () => {
        this.db
          .prepare('UPDATE runs SET summary_md = ?, updated_at = ? WHERE id = ?')
          .run(projectModelText(text), new Date().toISOString(), run.id);
      });
    };

    let res: WorkerRunResult;
    let roundsSeen = run.current_round ?? 0;
    try {
      res = await adapter.execute(buildSpec(), buildContext());
      if (abortSignal.aborted) {
        this.emitRunProgress(run, 'idle', 'run_aborted', { terminal: true });
        this.onEventsFlushed?.();
        return;
      }
      persistSummary(res.summary);
      let latestRun = this.store.getRunById(run.id);
      if (!latestRun || latestRun.status !== 'running') {
        this.emitRunProgress(run, 'idle', 'run_no_longer_running', { terminal: true });
        this.onEventsFlushed?.();
        return;
      }
      const activeRun = latestRun;

      const handleApprovalInterruption = async (): Promise<boolean> => {
        if (!(res.status === 'interrupted' && res.interruption?.awaiting === 'approval')) {
          return false;
        }
        if (activeRun.parent_run_id || normalizeRunAgentRole(activeRun.agent_role) !== 'worker') {
          // ADR-0040: child/non-worker approval interruptions never emit user cards or approval
          // rows (fail closed internally), but they still persist a structured blocked handoff so
          // their coordinator/main surfaces approval_required instead of worker_failed.
          const roleForApproval = normalizeRunAgentRole(activeRun.agent_role);
          persistApprovalBlockedHandoff(this.db, activeRun);
          this.store.transitionRun(run.id, 'failed', {
            reason: activeRun.parent_run_id
              ? `child_approval_forbidden:${roleForApproval}`
              : `role_approval_forbidden:${roleForApproval}`,
            acceptanceStatus: 'not_applicable',
          });
          this.emitRunProgress(
            activeRun,
            activeRun.parent_run_id ? 'idle' : 'needs_attention',
            activeRun.parent_run_id ? 'child_failed' : 'run_failed',
            { terminal: true },
          );
          this.onEventsFlushed?.();
          return true;
        }
        const req = res.interruption!.approval_request;
        const gate = this.options?.approvalGate;
        if (!gate) {
          this.store.transitionRun(run.id, 'failed', {
            reason: 'approval_gate_unavailable',
            acceptanceStatus: 'not_applicable',
          });
          this.emitRunProgress(
            activeRun,
            activeRun.parent_run_id ? 'idle' : 'needs_attention',
            activeRun.parent_run_id ? 'child_failed' : 'run_failed',
            { terminal: true },
          );
          this.onEventsFlushed?.();
          return true;
        }
        const cardMessageId = `msg_${randomUUID()}`;
        const created = gate.createPendingApproval({
          runId: run.id,
          cardMessageId,
          connector: req.connector,
          destination: req.destination,
          useCase: req.use_case,
          impactSummary: req.impact_summary,
          scriptPreview: req.script_preview ?? null,
          riskTier: req.risk_tier,
          scope: req.allowed_scopes[0] ?? 'once',
        });
        const routineId =
          typeof taskMeta['routine_id'] === 'string' ? taskMeta['routine_id'] : undefined;
        const routineBoundApproval = Boolean(routineId);
        const cardDestination = formatApprovalCardDestination(req.use_case, req.destination);
        const approvalCardInput: Parameters<WorkerDeskBridge['emitApprovalCard']>[0] = {
          threadId: run.thread_id,
          runId: run.id,
          cardMessageId,
          approvalId: created.id,
          title: req.impact_summary,
          prompt: req.impact_summary,
          connector: req.connector,
          destination: cardDestination,
          riskTier: req.risk_tier,
          expiresAt: created.expires_at,
          ...(routineId ? { routineId } : {}),
          allowRemember:
            routineBoundApproval &&
            req.risk_tier !== 'high' &&
            PreapprovalStore.isRoutineGrantableUseCase(req.use_case),
          allowScopeGrant:
            !routineBoundApproval &&
            req.risk_tier !== 'high' &&
            PreapprovalStore.isGrantableCapabilityUseCase(req.use_case) &&
            !isOwnWorkspaceReversibleSandboxAction({
              connector: req.connector,
              destination: req.destination,
              use_case: req.use_case,
              run_id: run.id,
              risk_tier: req.risk_tier,
            }),
          allowBrowserSession:
            !routineBoundApproval &&
            req.connector.trim().toLowerCase() === 'browser' &&
            req.risk_tier !== 'high' &&
            PreapprovalStore.isBrowserSessionGrantableUseCase(req.use_case),
          useCase: req.use_case,
        };
        persistApprovalBlockedHandoff(this.db, activeRun);
        this.options?.onApprovalPresentation?.(approvalCardInput);
        this.store.transitionRun(run.id, 'awaiting_approval', {
          reason: 'worker_awaiting_approval',
          currentRound: roundsSeen,
          nextStep: 'awaiting_approval',
          checkpointState: {
            approval_id: created.id,
            awaiting: 'approval',
            approval_request: req,
          },
        });
        this.emitRunProgress(activeRun, 'awaiting_user', 'approval_required');
        this.onEventsFlushed?.();
        return true;
      };

      if (await handleApprovalInterruption()) return;

      if (res.status === 'interrupted') {
        res = {
          ...res,
          status: 'failed' as const,
          summary: res.summary || '任务已中断。',
          acceptancePassed: false,
          errorCode: 'ERR_INTERRUPTED',
        };
      }

      if (res.status === 'completed' && adapterKind !== 'builtin' && !abortSignal.aborted) {
        this.publishUnpublishedArtifacts(run.id, workspaceSubdir, res.artifacts);
      }

      const role = normalizeRunAgentRole(activeRun.agent_role);
      if (role === 'verifier') {
        // Verifier runs are bounded read-only subagents; they never enter the user-facing
        // acceptance/presentation pipeline and never produce user bubbles/cards. Their verdict
        // is persisted as a unified VerificationDecision consumed by the dispatcher.
        const decision = recordToolDispatchedVerifierDecision({
          db: this.db,
          verifierRun: activeRun,
          status:
            res.status === 'completed'
              ? 'completed'
              : res.status === 'cancelled'
                ? 'cancelled'
                : 'failed',
          summary: res.summary ?? '',
          ...(res.errorCode ? { errorCode: res.errorCode } : {}),
        });
        if (res.status === 'completed' && decision.verdict !== 'unavailable') {
          persistSummary(`verifier_decision:${decision.verdict}`);
          this.store.transitionRun(run.id, 'completed', {
            currentRound: Math.max(1, roundsSeen),
            reason: 'verifier_completed',
            acceptanceStatus: decision.verdict === 'pass' ? 'passed' : 'failed',
          });
        } else if (res.status === 'cancelled') {
          this.store.transitionRun(run.id, 'cancelled', {
            reason: 'verifier_cancelled',
            acceptanceStatus: 'not_applicable',
          });
        } else {
          this.store.transitionRun(run.id, 'failed', {
            reason:
              res.errorMessage ??
              (decision.verdict === 'unavailable' ? 'verifier_unavailable' : 'verifier_failed'),
            acceptanceStatus: 'failed',
          });
        }
        if (activeRun.parent_run_id) {
          withImmediateTx(this.db, () => {
            appendEventLog(this.db, {
              eventType: 'run.updated',
              entityType: 'run',
              entityId: activeRun.parent_run_id!,
              payload: {
                run_id: activeRun.parent_run_id,
                child_run_id: run.id,
                status: res.status,
              },
              createdAt: new Date().toISOString(),
            });
          });
        }
        this.onEventsFlushed?.();
        return;
      }

      const isRoutineRun = Boolean(run.idempotency_key?.startsWith('routine:'));
      const isReminderRun = run.sop_id === 'sop.reminder.deliver';
      const pipelineResult = await runAcceptancePipeline({
        db: this.db,
        dataDir: this.dataDir,
        store: this.store,
        gateway: this.gateway,
        run: activeRun,
        agentRole: role === 'coordinator' ? 'coordinator' : 'worker',
        adapter,
        adapterKind,
        executeAttempt: async (attemptOptions) => {
          const spec = buildSpec();
          if (attemptOptions?.idempotencyKey) {
            return adapter.execute(
              {
                ...spec,
                metadata: {
                  ...(spec.metadata ?? {}),
                  repair_idempotency_key: attemptOptions.idempotencyKey,
                },
              },
              buildContext(),
            );
          }
          return adapter.execute(spec, buildContext());
        },
        persistSummary,
        res,
        criteria,
        taskMeta,
        workspaceSubdir,
        abortSignal,
        onProgress: (event) => {
          this.emitRunProgress(activeRun, event.state, event.reason, {
            ...(event.terminal !== undefined ? { terminal: event.terminal } : {}),
          });
        },
        watchObserver: this.watchObserver,
        ...(this.options?.browserBroker ? { browserBridge: this.options.browserBroker } : {}),
        workerRegistry: this.workerRegistry,
        ...(this.options?.approvalGate ? { approvalGate: this.options.approvalGate } : {}),
        ...(this.options?.onPresentation ? { onPresentation: this.options.onPresentation } : {}),
        isRoutine: isRoutineRun,
        isReminder: isReminderRun,
      });
      roundsSeen += pipelineResult.roundsDelta;
      if (abortSignal.aborted) {
        this.emitRunProgress(activeRun, 'idle', 'run_aborted', { terminal: true });
        this.onEventsFlushed?.();
        return;
      }
      if (pipelineResult.interruption) {
        res = pipelineResult.interruption;
        latestRun = this.store.getRunById(run.id);
        if (latestRun && (await handleApprovalInterruption())) return;
        res = {
          ...res,
          status: 'failed' as const,
          summary: res.summary || '任务已中断。',
          acceptancePassed: false,
          errorCode: 'ERR_INTERRUPTED',
        };
      }
      latestRun = this.store.getRunById(run.id);
      if (!latestRun || latestRun.status !== 'running') {
        this.emitRunProgress(activeRun, 'idle', 'run_no_longer_running', { terminal: true });
        this.onEventsFlushed?.();
        return;
      }
      const nowIso = new Date().toISOString();
      const finalSummary = pipelineResult.presentationText || pipelineResult.res.summary;
      if (finalSummary) persistSummary(finalSummary);
      if (pipelineResult.runStatus === 'completed') {
        this.store.transitionRun(run.id, 'completed', {
          currentRound: Math.max(1, roundsSeen),
          reason: role === 'coordinator' ? 'coordinator_completed' : 'worker_completed',
          acceptanceStatus: pipelineResult.acceptanceStatus,
        });
      } else if (pipelineResult.res.status === 'cancelled') {
        this.store.transitionRun(run.id, 'cancelled', {
          reason: 'worker_cancelled',
          acceptanceStatus: 'not_applicable',
        });
      } else {
        this.store.transitionRun(run.id, 'failed', {
          currentRound: Math.max(1, roundsSeen),
          reason: pipelineResult.res.errorMessage ?? 'worker_failed',
          acceptanceStatus: pipelineResult.acceptanceStatus,
        });
      }
      const isChildRun = Boolean(latestRun.parent_run_id);
      const rootWorkerRun = !latestRun.parent_run_id && role === 'worker';
      const coordinatorRootWithMain =
        !latestRun.parent_run_id && role === 'coordinator' && Boolean(this.options?.onPresentation);
      if (
        pipelineResult.deliverToChat &&
        finalSummary &&
        !isReminderRun &&
        (rootWorkerRun || coordinatorRootWithMain)
      ) {
        this.postRunReplyToThread(run.thread_id, run.id, finalSummary, nowIso, {
          includeDeliverables: pipelineResult.includeDeliverables,
          messageRunId: rootWorkerRun ? run.id : null,
        });
      }
      if (isChildRun && latestRun.parent_run_id) {
        withImmediateTx(this.db, () => {
          appendEventLog(this.db, {
            eventType: 'run.updated',
            entityType: 'run',
            entityId: latestRun.parent_run_id!,
            payload: {
              run_id: latestRun.parent_run_id,
              child_run_id: run.id,
              status: pipelineResult.res.status,
            },
            createdAt: nowIso,
          });
        });
      }
      if (isChildRun) {
        // Child/subagent outcomes are internal; only root Runs drive user-facing attention states.
        this.emitRunProgress(activeRun, 'idle', 'child_settled', { terminal: true });
      } else {
        const finalKey = pipelineResult.safeSummaryKey;
        if (finalKey === 'billing_pause') {
          this.emitRunProgress(activeRun, 'needs_attention', 'billing_pause');
        } else if (finalKey === 'verifier_unavailable') {
          this.emitRunProgress(activeRun, 'needs_attention', 'verifier_unavailable');
        } else if (finalKey === 'delivery_failed') {
          this.emitRunProgress(activeRun, 'needs_attention', 'delivery_failed');
        } else if (finalKey === 'needs_user_decision' || finalKey === 'approval_required') {
          this.emitRunProgress(
            activeRun,
            'awaiting_user',
            finalKey === 'approval_required' ? 'approval_required' : 'user_decision_required',
          );
        } else if (pipelineResult.res.status === 'cancelled') {
          this.emitRunProgress(activeRun, 'idle', 'run_cancelled', { terminal: true });
        } else {
          this.emitRunProgress(activeRun, 'idle', 'delivery_complete', { terminal: true });
        }
      }
      this.onEventsFlushed?.();
    } catch (err) {
      const message = err instanceof Error ? err.message : '任务执行异常';
      try {
        const current = this.store.getRunById(run.id);
        if (current && current.status === 'running') {
          this.store.transitionRun(run.id, 'failed', {
            reason: message.slice(0, 300),
            acceptanceStatus: 'failed',
          });
        }
      } catch {
        // best-effort terminal transition; never mask the original failure
      }
      if (run.parent_run_id) {
        this.emitRunProgress(run, 'idle', 'child_failed', { terminal: true });
      } else {
        this.emitRunProgress(run, 'needs_attention', 'run_failed');
      }
      this.onEventsFlushed?.();
    } finally {
      clearInterval(leaseHeartbeat);
    }
  }

  private publishUnpublishedArtifacts(
    runId: string,
    workspaceSubdir: string,
    artifacts: readonly {
      readonly path: string;
      readonly title: string;
      readonly artifactKind:
        'markdown' | 'table' | 'code_diff' | 'mermaid' | 'html_preview' | 'media' | 'file';
      readonly mimeType: string;
      readonly libraryItemId?: string | undefined;
    }[],
  ): void {
    for (const artifact of artifacts) {
      if (artifact.libraryItemId) continue;
      const rel = artifact.path.replace(/\\/g, '/').replace(/^\/+/, '');
      if (!rel) continue;
      const storageRel =
        rel.startsWith('tasks/') || rel.startsWith('library/') ? rel : `${workspaceSubdir}/${rel}`;
      try {
        const resolved = resolveSafeDataPath(this.dataDir, storageRel);
        if (!existsSync(resolved.absPath) || !statSync(resolved.absPath).isFile()) continue;
        const bytes = readFileSync(resolved.absPath);
        this.deskBridge.publishLibraryItem({
          runId,
          title: artifact.title,
          artifactKind: artifact.artifactKind,
          mimeType: artifact.mimeType,
          bytes,
          tags: ['worker_deliverable', 'external_adapter'],
          sourcePath: rel,
        });
      } catch {
        // Missing or inaccessible external artifacts are skipped without breaking the reply.
      }
    }
    this.deskBridge.flushEvents();
  }

  private runHasDeliverables(runId: string): boolean {
    const row = this.db
      .prepare(
        `WITH RECURSIVE run_tree(id) AS (
           SELECT ?
           UNION ALL
           SELECT r.id FROM runs r JOIN run_tree t ON r.parent_run_id = t.id
         )
         SELECT 1 AS present
         FROM library_items li
         WHERE li.source_run_id IN (SELECT id FROM run_tree) AND li.deleted_at IS NULL
         LIMIT 1`,
      )
      .get(runId) as { present: number } | undefined;
    return Boolean(row);
  }

  private readRunTaskKind(runId: string): string {
    const taskMetaRow = this.db
      .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
      .get(runId) as { value_json: string } | undefined;
    try {
      const parsed = JSON.parse(taskMetaRow?.value_json ?? '{}') as {
        task_kind?: unknown;
      };
      return typeof parsed.task_kind === 'string' ? parsed.task_kind : '';
    } catch {
      return '';
    }
  }

  private loadRunDeliveryLedger(runId: string, includeDeliverables: boolean) {
    const libRowsAll = this.db
      .prepare(
        `WITH RECURSIVE run_tree(id) AS (
           SELECT ?
           UNION ALL
           SELECT r.id FROM runs r JOIN run_tree t ON r.parent_run_id = t.id
         )
         SELECT li.id, li.title, li.artifact_kind, li.mime_type, li.bytes, li.created_at,
                r.worker_label AS worker_label
         FROM library_items li
         JOIN runs r ON r.id = li.source_run_id
         WHERE li.source_run_id IN (SELECT id FROM run_tree) AND li.deleted_at IS NULL
         ORDER BY li.created_at DESC`,
      )
      .all(runId) as Array<{
      id: string;
      title: string;
      artifact_kind: string;
      mime_type: string;
      bytes: number;
      created_at: string;
      worker_label: string | null;
    }>;
    // Reopened attempts may publish another copy of the same file. Deliver only the newest
    // version per title/worker so the chat card list matches the final result.
    const seenDeliverables = new Set<string>();
    const libRows = [...libRowsAll]
      .filter((row) => {
        const key = `${row.worker_label ?? ''}::${row.title}`;
        if (seenDeliverables.has(key)) return false;
        seenDeliverables.add(key);
        return true;
      })
      .sort((a, b) => a.created_at.localeCompare(b.created_at));

    const boardRows = includeDeliverables
      ? (this.db
          .prepare(
            `WITH RECURSIVE run_tree(id) AS (
               SELECT ?
               UNION ALL
               SELECT r.id FROM runs r JOIN run_tree t ON r.parent_run_id = t.id
             )
             SELECT b.id, b.slug, b.title, b.entry_library_item_id, b.config_json
             FROM boards b
             LEFT JOIN library_items li ON li.id = b.entry_library_item_id
             WHERE b.deleted_at IS NULL
               AND (
                 (li.deleted_at IS NULL AND li.source_run_id IN (SELECT id FROM run_tree))
                 OR b.source_run_id IN (SELECT id FROM run_tree)
               )
             ORDER BY b.updated_at ASC`,
          )
          .all(runId) as Array<{
          id: string;
          slug: string;
          title: string;
          entry_library_item_id: string | null;
          config_json: string;
        }>)
      : [];

    const boardEntryLibIds = new Set(
      boardRows
        .map((b) => b.entry_library_item_id)
        .filter((v): v is string => typeof v === 'string' && v.length > 0),
    );
    const deliveryRows = includeDeliverables
      ? libRows.filter((li) => !boardEntryLibIds.has(li.id))
      : [];
    return { libRows, boardRows, boardEntryLibIds, deliveryRows };
  }

  private postRunReplyToThread(
    threadId: string,
    runId: string,
    text: string,
    nowIso = new Date().toISOString(),
    options: {
      readonly includeDeliverables?: boolean | undefined;
      readonly messageRunId?: string | null | undefined;
    } = {},
  ): void {
    const includeDeliverables = options.includeDeliverables !== false;
    const messageRunId = options.messageRunId === undefined ? runId : options.messageRunId;
    const { boardRows, deliveryRows } = this.loadRunDeliveryLedger(runId, includeDeliverables);
    const runIntentRows = this.db
      .prepare(
        `WITH RECURSIVE run_tree(id) AS (
           SELECT ?
           UNION ALL
           SELECT r.id FROM runs r JOIN run_tree t ON r.parent_run_id = t.id
         )
         SELECT title FROM runs WHERE id IN (SELECT id FROM run_tree)`,
      )
      .all(runId) as Array<{ title: string }>;
    const runIntents = runIntentRows.map((row) => row.title.trim()).filter(Boolean);
    const boardBlocks = boardRows.map((b) => {
      let summary: string | undefined;
      try {
        const cfg = JSON.parse(b.config_json) as Record<string, unknown>;
        const rawSummary = typeof cfg['summary'] === 'string' ? cfg['summary'].trim() : '';
        const looksLikeTaskPrompt =
          rawSummary.length > 120 ||
          /[\r\n]/.test(rawSummary) ||
          runIntents.some(
            (intent) => intent.includes(rawSummary) || rawSummary.includes(intent.slice(0, 60)),
          );
        if (rawSummary && !looksLikeTaskPrompt) {
          summary = rawSummary.slice(0, 220);
        }
      } catch {
        // ignore malformed config_json
      }
      return {
        type: 'board_preview' as const,
        board_id: b.id,
        slug: b.slug,
        title: b.title,
        ...(b.entry_library_item_id ? { library_item_id: b.entry_library_item_id } : {}),
        ...(summary ? { summary } : {}),
      };
    });
    const deliveryGroup =
      deliveryRows.length > 0
        ? {
            type: 'delivery_group' as const,
            group_id: `dg_${runId}`,
            run_id: runId,
            items: deliveryRows.map((li) => ({
              library_item_id: li.id,
              title: li.title,
              kind: li.artifact_kind,
              mime_type: li.mime_type,
              bytes: li.bytes,
              ...(typeof li.worker_label === 'string' ? { worker_label: li.worker_label } : {}),
            })),
          }
        : null;
    const blocks = [...boardBlocks, ...(deliveryGroup ? [deliveryGroup] : [])];
    const trimmedText = projectModelText(text.trim());
    const outgoing: Array<{
      readonly text: string;
      readonly blocks?: typeof blocks | undefined;
      readonly ftsText: string;
    }> = [];
    if (trimmedText) {
      outgoing.push({ text: trimmedText, ftsText: trimmedText });
    }
    if (includeDeliverables && blocks.length > 0) {
      outgoing.push({
        text: '',
        blocks,
        ftsText: deliveryRows.map((a) => a.title).join(' '),
      });
    }
    if (outgoing.length === 0 && trimmedText) {
      outgoing.push({ text: trimmedText, ftsText: trimmedText });
    }
    if (outgoing.length === 0) return;

    const baseMs = Date.parse(nowIso) || Date.now();
    withImmediateTx(this.db, () => {
      outgoing.forEach((item, index) => {
        const msgId = `msg_${randomUUID()}`;
        const createdAt = new Date(baseMs + index).toISOString();
        const contentPayload = {
          text: item.text,
          ...(item.blocks ? { blocks: item.blocks } : {}),
        };
        this.db
          .prepare(
            `INSERT INTO messages (
               id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at
             ) VALUES (?, ?, 'ailora', ?, NULL, ?, 1, ?)`,
          )
          .run(msgId, threadId, JSON.stringify(contentPayload), messageRunId, createdAt);
        this.db
          .prepare('INSERT INTO messages_fts (message_id, thread_id, body_text) VALUES (?, ?, ?)')
          .run(msgId, threadId, item.ftsText);
        appendEventLog(this.db, {
          eventType: 'message.created',
          entityType: 'message',
          entityId: msgId,
          payload: {
            message_id: msgId,
            thread_id: threadId,
            role: 'ailora',
            run_id: messageRunId,
          },
          createdAt,
        });
      });
      const lastCreatedAt = new Date(baseMs + outgoing.length - 1).toISOString();
      this.db
        .prepare('UPDATE threads SET updated_at = ? WHERE id = ?')
        .run(lastCreatedAt, threadId);
    });
    this.options?.onRunReplyDelivered?.(
      runId,
      new Date(baseMs + outgoing.length - 1).toISOString(),
    );
  }
}
