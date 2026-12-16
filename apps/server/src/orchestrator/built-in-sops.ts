import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  BoardManifestSchema,
  DEFAULT_SANDBOX_IMAGE,
  MAX_BOARD_HTML_BYTES,
  SopSpecSchema,
  type BrowserToolBridge,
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
import {
  appendAuditLog,
  appendEventLog,
  reopenLastPlanStepForAcceptance,
  withImmediateTx,
} from '../db/index.js';
import type { ModelGateway } from '../llm/index.js';
import { stripModelControlMarkup } from '../llm/index.js';
import {
  BuiltinGeneralWorkerAdapter,
  WorkerRegistry,
  containsCspBlockedEval,
  extractCleanBoardHtml,
  generateBoardHtmlDetailed,
  sanitizeBoardHtml,
  summarizeHtmlForAcceptance,
  type WorkerChildSummary,
  type WorkerDeskBridge,
  type WorkerMcpBridge,
  type WorkerSteerMessage,
} from '../worker/index.js';
import { WatchObserver } from '../watch/index.js';
import type { RunRow, RunStore } from './checkpointer.js';
import { normalizeRunAgentRole } from './agent-roles.js';
import { ConcurrentRunPool } from './pool.js';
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

/**
 * Code and text deliverables must be visible to the acceptance judge. MIME alone is not
 * enough because legacy/binary-upload paths may store source files as octet-stream, so also
 * recognize common source/text extensions.
 */
export function isTextDeliverableForAcceptance(mime: string, title: string): boolean {
  const lowerMime = mime.toLowerCase();
  if (
    lowerMime.startsWith('text/') ||
    lowerMime.includes('json') ||
    lowerMime.includes('javascript') ||
    lowerMime.includes('markdown') ||
    lowerMime.includes('xml') ||
    lowerMime.includes('yaml')
  ) {
    return true;
  }
  return /\.(?:md|markdown|txt|csv|tsv|json|jsonc|html?|xhtml|css|js|mjs|cjs|jsx|ts|tsx|py|rb|php|go|rs|java|kts?|c|h|cc|cpp|cxx|hpp|cs|sh|bash|zsh|ps1|sql|yml|yaml|toml|ini|xml|svg|vue|svelte|graphql|proto|log)$/i.test(
    title,
  );
}

/**
 * Bounds a deliverable excerpt for the acceptance judge while making excerpt clipping
 * explicit. Head+tail keeps both opening structure and closing entrypoints visible, and the
 * marker prevents the judge from mistaking an excerpt cut for a truncated/incomplete file
 * (a real-world false rejection that used to trigger needless acceptance reopens).
 */
export function buildAcceptanceExcerpt(raw: string, room: number): string {
  const text = raw.trim();
  const safeRoom = Math.max(1, Math.floor(room));
  if (text.length <= safeRoom) return text;
  if (safeRoom <= 200) return text.slice(0, safeRoom);
  const usable = safeRoom - 200;
  const headLen = Math.floor(usable * 0.7);
  const tailLen = usable - headLen;
  const omitted = Math.max(0, text.length - headLen - tailLen);
  const marker = `\n\n[摘录裁剪：中间省略 ${omitted} 个字符，原文共 ${text.length} 个字符（文件本身完整）]\n\n`;
  const combined = `${text.slice(0, headLen)}${marker}${tailLen > 0 ? text.slice(-tailLen) : ''}`;
  return combined.length <= safeRoom ? combined : combined.slice(0, safeRoom);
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

function sanitizeAcceptanceReasonForUser(raw: string): string {
  const cleaned = raw
    .replace(/["“”']?failed_steps["“”']?\s*[:：]\s*\d+[^。；;]*[。；;]?/gi, '')
    .replace(/["“”']?failed_plan_steps["“”']?\s*[:：]\s*\d+[^。；;]*[。；;]?/gi, '')
    .replace(/未能通过验收[：:]\s*/g, '')
    .replace(/验收/g, '检查')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '成品还没达到约定的要求';
  return cleaned;
}

function buildNaturalFailureSummary(title: string, reasonRaw: string): string {
  const reason = sanitizeAcceptanceReasonForUser(reasonRaw).replace(/[。.!！?？]+$/u, '');
  return `这次没能把「${title}」收好。${reason}。我先停在这里，等你说一声，再接着把它办妥。`;
}

function buildPartialFailureSummary(title: string, reasonRaw: string): string {
  const reason = sanitizeAcceptanceReasonForUser(reasonRaw).replace(/[。.!！?？]+$/u, '');
  return `「${title}」已经写好了，放在下方这张收藏卡片里。还有一处没达到要求：${reason}。我先停在这里，等你说一声，再接着把它补妥。`;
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
  readonly onBeforePostRunReply?:
    | ((ctx: {
        readonly run: RunRow;
        readonly summary: string;
        readonly isRoutine: boolean;
        readonly status: 'completed' | 'failed';
        readonly acceptancePassed?: boolean | undefined;
        readonly isInteractiveApp?: boolean | undefined;
        readonly hasDeliverables?: boolean | undefined;
        readonly errorCode?: string | undefined;
      }) =>
        | {
            readonly deliverToChat: boolean;
            readonly overrideSummary?: string | undefined;
          }
        | Promise<{
            readonly deliverToChat: boolean;
            readonly overrideSummary?: string | undefined;
          }>)
    | undefined;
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
        if (!existing && deliverableKey === 'app') {
          existing = db
            .prepare(
              `SELECT id, slug, title, entry_library_item_id, config_json, source_run_id, deliverable_key FROM boards
               WHERE deleted_at IS NULL AND json_extract(config_json, '$.source_run_id') = ?
               ORDER BY updated_at DESC LIMIT 1`,
            )
            .get(input.runId) as ExistingBoardRow | undefined;
        }
      }

      const boardId = existing?.id ?? input.boardId ?? `brd_${randomUUID().slice(0, 12)}`;
      const slug = existing?.slug ?? `board-${boardId.replace(/^brd_/, '')}`;
      const targetTitle = (input.title || existing?.title || '桌面应用').trim().slice(0, 60);
      const storagePath = `library/${boardId}.html`;

      let preservedState: Record<string, unknown> = {};
      let preservedSourceRunId: string | null = null;
      if (existing) {
        try {
          const parsedCfg = JSON.parse(existing.config_json) as {
            state?: unknown;
            source_run_id?: unknown;
          };
          if (
            parsedCfg.state &&
            typeof parsedCfg.state === 'object' &&
            !Array.isArray(parsedCfg.state)
          ) {
            preservedState = parsedCfg.state as Record<string, unknown>;
          }
          if (typeof parsedCfg.source_run_id === 'string' && parsedCfg.source_run_id) {
            preservedSourceRunId = parsedCfg.source_run_id;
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
      const resolvedSourceRunId = input.runId ?? existing?.source_run_id ?? preservedSourceRunId;
      const resolvedDeliverableKey = existing?.deliverable_key || deliverableKey;
      const nextConfigJson = JSON.stringify({
        html: input.html,
        summary: input.summary,
        app_mode: input.appMode ?? 'interactive',
        state: preservedState,
        source_run_id: resolvedSourceRunId,
        deliverable_key: resolvedDeliverableKey,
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
      const sourcePathTag = input.sourcePath ? `worker_source_path:${input.sourcePath}` : null;
      let existing: { id: string; storage_path: string } | undefined;
      if (input.runId && sourcePathTag) {
        const candidates = db
          .prepare(
            `SELECT id, storage_path, tags_json FROM library_items
             WHERE source_run_id = ? AND deleted_at IS NULL
             ORDER BY created_at ASC`,
          )
          .all(input.runId) as Array<{ id: string; storage_path: string; tags_json: string }>;
        const matched = candidates.find((row) => {
          try {
            const tags = JSON.parse(row.tags_json) as unknown;
            return Array.isArray(tags) && tags.includes(sourcePathTag);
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
       WHERE id = ? AND parent_run_id = ?`,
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
    summary: (row.summary_md ?? '').slice(0, 1200),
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

  async drainQueuedRuns(limit = 3): Promise<number> {
    return this.pool.drainOnce(async (run, helpers) => {
      await this.executeRun(run, helpers);
      const latest = this.store.getRunById(run.id);
      return {
        summaryMd: latest?.summary_md ?? undefined,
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
          const detail = runIntent && runIntent !== run.title ? `\n\n${runIntent}` : '';
          let reminderText = `到点了，${run.title}${detail}`;
          if (this.gateway.isTierReady('fast_cheap')) {
            try {
              const gen = await this.gateway.generateText({
                tier: 'fast_cheap',
                scenario: 'quick',
                plane: 'orchestrator',
                traceId: run.trace_id,
                runId: run.id,
                disableReasoning: true,
                maxOutputTokens: 160,
                system:
                  'You are Ailora gently reminding the user about a scheduled commitment right on time. Output 1-2 warm, natural sentences in the user language matching the reminder details; never use markdown headers or robotic templates.',
                prompt: `Title: ${run.title}\nNote: ${runIntent}`,
                ...(signal ? { abortSignal: signal } : {}),
              });
              const cleanReminder = stripModelControlMarkup(gen.text, { stripXmlTags: true });
              if (cleanReminder) {
                reminderText = cleanReminder;
              }
            } catch {
              // Deterministic calm fallback text
            }
          }
          if (signal?.aborted) return abortedStep(step.step_id, attempt);
          // Explicit user-requested reminders still use the unified Handoff → preference
          // gate (which exempts explicit reminders from quiet hours/budget) before posting.
          const reminderDecision = this.options?.onBeforePostRunReply
            ? await this.options.onBeforePostRunReply({
                run,
                summary: reminderText,
                isRoutine: true,
                status: 'completed',
                acceptancePassed: true,
              })
            : { deliverToChat: true };
          if (reminderDecision.deliverToChat) {
            this.postRunReplyToThread(
              run.thread_id,
              run.id,
              reminderDecision.overrideSummary ?? reminderText,
              nowIso,
            );
          }
          withImmediateTx(this.db, () => {
            this.db
              .prepare('UPDATE runs SET summary_md = ?, updated_at = ? WHERE id = ?')
              .run(`已到点提醒：${run.title}`, nowIso, run.id);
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

        const sopDecision = this.options?.onBeforePostRunReply
          ? await this.options.onBeforePostRunReply({
              run,
              summary: md,
              isRoutine: Boolean(run.idempotency_key?.startsWith('routine:')),
              status: 'completed',
              acceptancePassed: true,
            })
          : { deliverToChat: true };
        if (sopDecision.deliverToChat) {
          this.postRunReplyToThread(
            run.thread_id,
            run.id,
            sopDecision.overrideSummary ?? md,
            nowIso,
          );
        }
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

    if (sopItem.id === 'sop.library.triage' && result.status === 'completed') {
      const hasMsg = this.db
        .prepare('SELECT id FROM messages WHERE run_id = ? AND role = ?')
        .get(run.id, 'ailora');
      if (!hasMsg) {
        const triageSummary = '「惦记与文档整理」已悄悄在台下收拢好了。';
        const triageDecision = this.options?.onBeforePostRunReply
          ? await this.options.onBeforePostRunReply({
              run,
              summary: triageSummary,
              isRoutine: Boolean(run.idempotency_key?.startsWith('routine:')),
              status: 'completed',
              acceptancePassed: true,
            })
          : { deliverToChat: true };
        if (triageDecision.deliverToChat) {
          this.postRunReplyToThread(
            run.thread_id,
            run.id,
            triageDecision.overrideSummary ?? triageSummary,
          );
        }
      }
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
    }, 45_000);
    leaseHeartbeat.unref();

    const workspaceSubdir = `tasks/${run.id}`;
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
      metadata: taskMeta,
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
      }) => {
        // ADR-0040: run creation validates the parent's role/depth and persists
        // parent_run_id + agent_role atomically (no post-insert parent rewrite).
        const spawned = this.store.spawnRun({
          schema_version: '1.0',
          idempotency_key: `child:${child.parentRunId}:${randomUUID().slice(0, 8)}`,
          trace_id: run.trace_id,
          thread_id: child.threadId,
          session_key: `ailora:web:${child.threadId}`,
          title: child.title,
          intent: child.intent,
          acceptance_criteria: [...(child.acceptanceCriteria ?? [])],
          mode: 'react',
          credential_scope: [],
          constraints: {
            max_rounds: 8,
            max_cost_usd: 0.75,
            timeout_ms: 300_000,
            durability: 'async',
          },
          input_refs: [],
          worker_label: child.title.slice(0, 120) || '子智能体',
          worker_role: 'subagent',
          agent_role: child.agentRole ?? 'worker',
          parent_run_id: child.parentRunId,
        });
        withImmediateTx(this.db, () => {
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
          .prepare(`SELECT id FROM runs WHERE parent_run_id = ? ORDER BY created_at ASC LIMIT 50`)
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
            .prepare(`SELECT id FROM runs WHERE parent_run_id = ? ORDER BY created_at ASC LIMIT 50`)
            .all(input.parentRunId) as Array<{ id: string }>;
          const wanted = input.runIds && input.runIds.length > 0 ? new Set(input.runIds) : null;
          children = ids
            .filter((row) => !wanted || wanted.has(row.id))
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
          const pending = children.some((child) => !terminal.has(child.status));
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
          .run(text, new Date().toISOString(), run.id);
      });
    };

    let res;
    let roundsSeen = run.current_round ?? 0;
    try {
      res = await adapter.execute(buildSpec(), buildContext());
      if (abortSignal.aborted) {
        this.onEventsFlushed?.();
        return;
      }
      persistSummary(res.summary);
      let latestRun = this.store.getRunById(run.id);
      if (!latestRun || latestRun.status !== 'running') {
        this.onEventsFlushed?.();
        return;
      }

      if (
        res.status === 'interrupted' &&
        res.interruption?.awaiting === 'approval' &&
        (latestRun.parent_run_id || normalizeRunAgentRole(latestRun.agent_role) !== 'worker')
      ) {
        // ADR-0040 Phase 1: only root worker runs keep the transitional approval card;
        // child runs and coordinator/verifier never present approval cards directly.
        const role = normalizeRunAgentRole(latestRun.agent_role);
        this.store.transitionRun(run.id, 'failed', {
          reason: latestRun.parent_run_id
            ? `child_approval_forbidden:${role}`
            : `role_approval_forbidden:${role}`,
          acceptanceStatus: 'not_applicable',
        });
        this.onEventsFlushed?.();
        return;
      }
      if (res.status === 'interrupted' && res.interruption?.awaiting === 'approval') {
        const req = res.interruption.approval_request;
        const gate = this.options?.approvalGate;
        if (!gate) {
          this.store.transitionRun(run.id, 'failed', {
            reason: 'approval_gate_unavailable',
            acceptanceStatus: 'not_applicable',
          });
          this.onEventsFlushed?.();
          return;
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
        this.deskBridge.emitApprovalCard({
          threadId: run.thread_id,
          runId: run.id,
          cardMessageId,
          approvalId: created.id,
          title: req.impact_summary,
          prompt: req.impact_summary,
          connector: req.connector,
          destination: req.destination,
          riskTier: req.risk_tier,
          expiresAt: created.expires_at,
          ...(routineId ? { routineId } : {}),
          allowRemember:
            routineBoundApproval &&
            req.risk_tier !== 'high' &&
            PreapprovalStore.isGrantableCapabilityUseCase(req.use_case),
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
          useCase: req.use_case,
        });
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
        this.onEventsFlushed?.();
        return;
      }

      const reopenCountRow = this.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM run_checkpoints WHERE run_id = ? AND next_step = 'reopen'",
        )
        .get(run.id) as { cnt: number };
      let reopenUsed = (reopenCountRow?.cnt ?? 0) >= 1;

      // Hard acceptance gate for runs with explicit criteria (advisory when criteria are empty).
      while (res.status === 'completed' && criteria.length > 0) {
        const deliverableExcerpts = this.collectAcceptanceDeliverableExcerpts(
          run.id,
          workspaceSubdir,
          res.artifacts,
        );
        const acceptance = await this.watchObserver.inspectAcceptance(run.id, run.trace_id, {
          deliverableExcerpts,
        });
        if (abortSignal.aborted) {
          this.onEventsFlushed?.();
          return;
        }
        if (acceptance.passed) {
          if (!res.acceptancePassed) {
            res = { ...res, acceptancePassed: true };
          }
          break;
        }
        if (!reopenUsed) {
          reopenUsed = true;
          const feedbackNow = new Date().toISOString();
          reopenLastPlanStepForAcceptance(this.db, run.id, feedbackNow);
          withImmediateTx(this.db, () => {
            this.db
              .prepare(
                `INSERT INTO run_context (run_id, key, value_json, updated_at)
                 VALUES (?, 'acceptance_feedback', ?, ?)
                 ON CONFLICT(run_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
              )
              .run(
                run.id,
                JSON.stringify({
                  note: acceptance.note,
                  attempt: 1,
                  recorded_at: feedbackNow,
                }),
                feedbackNow,
              );
            appendEventLog(this.db, {
              eventType: 'run.updated',
              entityType: 'run',
              entityId: run.id,
              payload: {
                run_id: run.id,
                phase: 'acceptance_reopen',
                note: acceptance.note,
              },
              createdAt: feedbackNow,
            });
          });
          roundsSeen += 1;
          this.store.saveRoundCheckpoint(run.id, {
            currentRound: roundsSeen,
            checkpointState: { acceptance_reopen: true, note: acceptance.note },
            nextStep: 'reopen',
          });
          this.onEventsFlushed?.();
          res = await adapter.execute(buildSpec(), buildContext());
          if (abortSignal.aborted) {
            this.onEventsFlushed?.();
            return;
          }
          persistSummary(res.summary);
          latestRun = this.store.getRunById(run.id);
          if (!latestRun || latestRun.status !== 'running') {
            this.onEventsFlushed?.();
            return;
          }
          continue;
        }
        const plainSummary = buildNaturalFailureSummary(run.title, acceptance.note);
        res = {
          ...res,
          status: 'failed',
          summary: plainSummary,
          acceptancePassed: false,
          errorCode: 'ERR_ACCEPTANCE_FAILED',
          errorMessage: acceptance.note,
        };
        persistSummary(plainSummary);
        break;
      }

      if (res.status === 'completed' && adapterKind !== 'builtin' && !abortSignal.aborted) {
        this.publishUnpublishedArtifacts(run.id, workspaceSubdir, res.artifacts);
      }
    } finally {
      clearInterval(leaseHeartbeat);
    }

    if (abortSignal.aborted) {
      // Paused and possibly already resumed by another executor: leave every
      // terminal transition and reply to the fresh executor.
      this.onEventsFlushed?.();
      return;
    }

    const nowIso = new Date().toISOString();
    const latestRun = this.store.getRunById(run.id);
    if (!latestRun || latestRun.status !== 'running') {
      this.onEventsFlushed?.();
      return;
    }

    const isChildRun = Boolean(latestRun.parent_run_id);
    // ADR-0040 Phase 1: only legacy worker root runs may use the transitional
    // handoff→chat path; coordinator/verifier (root or child) never emit user bubbles/cards.
    // Phase 2 replaces worker root presentation with main's sole presentation exit.
    const canPresentRunOutcome =
      !isChildRun && normalizeRunAgentRole(latestRun.agent_role) === 'worker';
    const isRoutineRun = Boolean(run.idempotency_key?.startsWith('routine:'));
    const isNoReplySilent = /^\s*\[NO_REPLY\]/i.test(res.summary);
    const effectiveSummary = isNoReplySilent ? '本次巡检未见新变化，已静默记入足迹。' : res.summary;

    if (res.status === 'completed') {
      if (effectiveSummary !== res.summary) {
        persistSummary(effectiveSummary);
      }
      this.store.transitionRun(run.id, 'completed', {
        currentRound: Math.max(1, roundsSeen),
        reason: 'worker_completed',
        acceptanceStatus: res.acceptancePassed ? 'passed' : 'failed',
      });
      if (canPresentRunOutcome && !isNoReplySilent) {
        const isInteractiveAppRun = this.readRunTaskKind(run.id) === 'interactive_app';
        const hasDeliverables = this.runHasDeliverables(run.id);
        const handoffDecision = this.options?.onBeforePostRunReply
          ? await this.options.onBeforePostRunReply({
              run,
              summary: effectiveSummary,
              isRoutine: isRoutineRun,
              status: 'completed',
              acceptancePassed: res.acceptancePassed,
              isInteractiveApp: isInteractiveAppRun,
              hasDeliverables,
            })
          : { deliverToChat: true };
        const presentedSummary = handoffDecision.overrideSummary ?? effectiveSummary;
        if (presentedSummary !== effectiveSummary) {
          persistSummary(presentedSummary);
        }
        if (handoffDecision.deliverToChat) {
          this.postRunReplyToThread(run.thread_id, run.id, presentedSummary, nowIso);
        }
      }
    } else if (res.status === 'cancelled') {
      this.store.transitionRun(run.id, 'cancelled', {
        reason: 'worker_cancelled',
        acceptanceStatus: 'not_applicable',
      });
    } else {
      this.store.transitionRun(run.id, 'failed', {
        reason: res.errorMessage ?? 'worker_failed',
        acceptanceStatus: 'failed',
      });
      if (canPresentRunOutcome) {
        const isInteractiveAppRun = this.readRunTaskKind(run.id) === 'interactive_app';
        const hasDeliverables = !isInteractiveAppRun && this.runHasDeliverables(run.id);
        const failureSummary =
          !isInteractiveAppRun && res.errorCode === 'ERR_ACCEPTANCE_FAILED' && hasDeliverables
            ? buildPartialFailureSummary(run.title, res.errorMessage ?? effectiveSummary)
            : effectiveSummary;
        if (failureSummary !== effectiveSummary) {
          persistSummary(failureSummary);
        }
        const failedDecision = this.options?.onBeforePostRunReply
          ? await this.options.onBeforePostRunReply({
              run,
              summary: failureSummary,
              isRoutine: isRoutineRun,
              status: 'failed',
              acceptancePassed: false,
              isInteractiveApp: isInteractiveAppRun,
              hasDeliverables,
              errorCode: res.errorCode,
            })
          : { deliverToChat: true };
        const userFacingFailureSummary = failedDecision.overrideSummary ?? failureSummary;
        if (userFacingFailureSummary !== failureSummary) {
          persistSummary(userFacingFailureSummary);
        }
        if (failedDecision.deliverToChat) {
          this.postRunReplyToThread(run.thread_id, run.id, userFacingFailureSummary, nowIso, {
            includeDeliverables: !isInteractiveAppRun,
          });
        }
      }
    }
    if (isChildRun && latestRun.parent_run_id) {
      withImmediateTx(this.db, () => {
        appendEventLog(this.db, {
          eventType: 'run.updated',
          entityType: 'run',
          entityId: latestRun.parent_run_id!,
          payload: { run_id: latestRun.parent_run_id, child_run_id: run.id, status: res.status },
          createdAt: nowIso,
        });
      });
    }
    this.onEventsFlushed?.();
  }

  private collectAcceptanceDeliverableExcerpts(
    runId: string,
    workspaceSubdir: string,
    artifacts: readonly {
      readonly path: string;
      readonly title: string;
      readonly artifactKind: string;
      readonly mimeType: string;
      readonly libraryItemId?: string | undefined;
    }[],
  ): Array<{ readonly title: string; readonly text: string; readonly evidence?: string }> {
    const out: Array<{
      readonly title: string;
      readonly text: string;
      readonly evidence?: string;
    }> = [];
    let totalChars = 0;
    const textLike = (mime: string, title: string) => isTextDeliverableForAcceptance(mime, title);
    // Derive delivery-group facts from the same ledger that postRunReplyToThread uses. Board
    // preview entries are excluded from the delivery group, and child runs never post their own
    // group (the root run bundles the tree), so do not invent a group claim for those cases.
    const runRow = this.db.prepare('SELECT parent_run_id FROM runs WHERE id = ?').get(runId) as
      { parent_run_id: string | null } | undefined;
    const isRootRun = !runRow?.parent_run_id;
    const deliveryLedger = this.loadRunDeliveryLedger(runId, true);
    const deliveryRowIds = new Set(deliveryLedger.deliveryRows.map((row) => row.id));
    const boardTitleByEntryId = new Map(
      deliveryLedger.boardRows
        .filter((b) => typeof b.entry_library_item_id === 'string' && b.entry_library_item_id)
        .map((b) => [b.entry_library_item_id as string, b.title] as const),
    );
    const deliveryGroupSize = deliveryLedger.deliveryRows.length;
    const collectionEvidenceForItem = (
      libraryItemId: string | undefined,
      title: string,
    ): string => {
      if (!libraryItemId) {
        return 'Collection: not clearly published (file present in run workspace only).';
      }
      const base = `Collection: stored and visible as "${title}".`;
      const boardTitle = boardTitleByEntryId.get(libraryItemId);
      if (boardTitle) {
        return `${base} Shown as an app preview for "${boardTitle}".`;
      }
      if (isRootRun && deliveryRowIds.has(libraryItemId) && deliveryGroupSize > 0) {
        return deliveryGroupSize > 1
          ? `${base} Host delivery: grouped with ${deliveryGroupSize - 1} other Collection deliverables in one delivery group.`
          : `${base} Host delivery: shown as the run's single delivery-group card.`;
      }
      return base;
    };
    const pushExcerpt = (title: string, raw: string, evidence?: string) => {
      if (out.length >= 4 || totalChars >= 24_000) return;
      const text = raw.trim();
      if (!text) return;
      const room = Math.min(12_000, 24_000 - totalChars);
      if (room <= 200) return;
      const clipped = buildAcceptanceExcerpt(text, room);
      out.push({ title, text: clipped, ...(evidence ? { evidence } : {}) });
      totalChars += clipped.length;
    };
    const readStorage = (storagePath: string): string | null => {
      try {
        const resolved = resolveSafeDataPath(this.dataDir, storagePath);
        if (!existsSync(resolved.absPath) || !statSync(resolved.absPath).isFile()) return null;
        if (statSync(resolved.absPath).size > 300_000) return null;
        return readFileSync(resolved.absPath, 'utf8');
      } catch {
        return null;
      }
    };

    const browserStep = this.db
      .prepare(
        `SELECT status FROM run_steps
         WHERE run_id = ? AND capability = 'worker.browser'
         ORDER BY step_index DESC LIMIT 1`,
      )
      .get(runId) as { status: string } | undefined;
    const browserEvidence =
      browserStep?.status === 'succeeded'
        ? '\nRuntime verification: managed headless browser smoke test succeeded.'
        : '';
    const isHtmlArtifact = (mime: string, title: string, artifactKind: string) =>
      artifactKind === 'html_preview' || mime.includes('html') || /\.html?$/i.test(title);
    const pushArtifactExcerpt = (
      title: string,
      raw: string,
      mime: string,
      artifactKind: string,
      evidence: string,
    ) => {
      if (isHtmlArtifact(mime, title, artifactKind)) {
        pushExcerpt(title, `${summarizeHtmlForAcceptance(raw)}${browserEvidence}`, evidence);
        return;
      }
      pushExcerpt(title, raw, evidence);
    };
    for (const artifact of artifacts) {
      if (!textLike(artifact.mimeType, artifact.title)) continue;
      if (artifact.libraryItemId) {
        const row = this.db
          .prepare(
            'SELECT title, storage_path FROM library_items WHERE id = ? AND deleted_at IS NULL',
          )
          .get(artifact.libraryItemId) as { title: string; storage_path: string } | undefined;
        const text = row ? readStorage(row.storage_path) : null;
        if (text) {
          pushArtifactExcerpt(
            row?.title ?? artifact.title,
            text,
            artifact.mimeType,
            artifact.artifactKind,
            collectionEvidenceForItem(artifact.libraryItemId, row?.title ?? artifact.title),
          );
        }
        continue;
      }
      const rel = artifact.path.replace(/\\/g, '/').replace(/^\/+/, '');
      if (!rel) continue;
      const storageRel =
        rel.startsWith('tasks/') || rel.startsWith('library/') ? rel : `${workspaceSubdir}/${rel}`;
      const text = readStorage(storageRel);
      if (text) {
        pushArtifactExcerpt(
          artifact.title,
          text,
          artifact.mimeType,
          artifact.artifactKind,
          collectionEvidenceForItem(undefined, artifact.title),
        );
      }
    }

    if (out.length === 0) {
      const rows = this.db
        .prepare(
          `WITH RECURSIVE run_tree(id) AS (
             SELECT ?
             UNION ALL
             SELECT r.id FROM runs r JOIN run_tree t ON r.parent_run_id = t.id
           )
           SELECT li.id, li.title, li.mime_type, li.storage_path
           FROM library_items li
           WHERE li.source_run_id IN (SELECT id FROM run_tree) AND li.deleted_at IS NULL
           ORDER BY li.created_at DESC LIMIT 6`,
        )
        .all(runId) as Array<{
        id: string;
        title: string;
        mime_type: string;
        storage_path: string;
      }>;
      const seenTitles = new Set<string>();
      for (const row of rows) {
        if (!textLike(row.mime_type, row.title)) continue;
        if (seenTitles.has(row.title)) continue;
        seenTitles.add(row.title);
        const text = readStorage(row.storage_path);
        if (text) {
          pushExcerpt(row.title, text, collectionEvidenceForItem(row.id, row.title));
        }
      }
    }
    return out;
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
                 OR (CASE WHEN json_valid(b.config_json) = 1
                          THEN json_extract(b.config_json, '$.source_run_id') END) IN (SELECT id FROM run_tree)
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
    options: { readonly includeDeliverables?: boolean | undefined } = {},
  ): void {
    const includeDeliverables = options.includeDeliverables !== false;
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
    const attachments = deliveryRows.map((li) => ({
      library_item_id: li.id,
      title: li.title,
      mime_type: li.mime_type,
      artifact_kind: li.artifact_kind,
      bytes: li.bytes,
    }));
    const deliveryGroup =
      attachments.length > 0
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
    const trimmedText = stripModelControlMarkup(text.trim());
    const outgoing: Array<{
      readonly text: string;
      readonly attachments?: typeof attachments | undefined;
      readonly blocks?: typeof blocks | undefined;
      readonly ftsText: string;
    }> = [];
    if (trimmedText) {
      outgoing.push({ text: trimmedText, ftsText: trimmedText });
    }
    if (includeDeliverables && blocks.length > 0) {
      outgoing.push({
        text: '',
        ...(attachments.length > 0 ? { attachments } : {}),
        blocks,
        ftsText: attachments.map((a) => a.title).join(' '),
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
          ...(item.attachments ? { attachments: item.attachments } : {}),
          ...(item.blocks ? { blocks: item.blocks } : {}),
        };
        this.db
          .prepare(
            `INSERT INTO messages (
               id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at
             ) VALUES (?, ?, 'ailora', ?, NULL, ?, 1, ?)`,
          )
          .run(msgId, threadId, JSON.stringify(contentPayload), runId, createdAt);
        this.db
          .prepare('INSERT INTO messages_fts (message_id, thread_id, body_text) VALUES (?, ?, ?)')
          .run(msgId, threadId, item.ftsText);
        appendEventLog(this.db, {
          eventType: 'message.created',
          entityType: 'message',
          entityId: msgId,
          payload: { message_id: msgId, thread_id: threadId, role: 'ailora', run_id: runId },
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
