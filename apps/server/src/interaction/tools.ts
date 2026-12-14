import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import type { ContentBlock, InteractionCardKind, InteractionQuestion } from '@ailora/protocol';
import {
  ContentBlockSchema,
  InteractionQuestionSchema,
  WorkerAdapterKindSchema,
} from '@ailora/protocol';
import { appendAuditLog, appendEventLog, withImmediateTx } from '../db/index.js';
import { RoutineScheduler, type RunRow, type RunStore } from '../orchestrator/index.js';
import { AVATAR_STATES, loadCharacterState, type AvatarStateKey } from '../steward/index.js';
import type { CapabilityBridge } from './workspace-tools.js';

export interface DeferredTurnCard {
  readonly cardId: string;
  readonly msgId: string;
  readonly cardKind: InteractionCardKind;
  readonly displayTitle: string;
  readonly normalizedQuestions: readonly InteractionQuestion[];
  readonly contentPayload: Record<string, unknown>;
  readonly expiresAt: string;
}

export interface InteractionToolsContext {
  readonly db: DatabaseSync;
  readonly runStore: RunStore;
  readonly threadId: string;
  readonly traceId: string;
  readonly flushEvents: () => void;
  readonly capabilityBridge?: CapabilityBridge | undefined;
  readonly onRunSpawned?: (() => void) | undefined;
  readonly onBlocksEmitted?: ((blocks: readonly ContentBlock[]) => void) | undefined;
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
}

const AVATAR_STATE_LABELS: Readonly<Record<AvatarStateKey, string>> = {
  idle: '静候',
  listening: '聆听',
  thinking: '思索',
  working: '忙碌',
  wait: '稍等',
  done: '完成',
  quiet: '安静',
};

const BUNDLED_THEME_OPTIONS = [
  { id: 'cotton-paper', label: '棉纸·暖灯', preview_color: '#f5f1e8' },
  { id: 'celadon-mist', label: '青瓷·晴昼', preview_color: '#eef3ef' },
  { id: 'midnight-study', label: '夜读·炭纸', preview_color: '#201e1b' },
  { id: 'ink-slate', label: '墨岩·深蓝', preview_color: '#19212c' },
] as const;

function resolveAvatarGalleryImages(db: DatabaseSync): Array<{
  readonly url: string;
  readonly video_url?: string | undefined;
  readonly label: string;
  readonly caption: string;
}> {
  const charState = loadCharacterState(db);
  const avatar = charState.character.avatar;

  return AVATAR_STATES.map((stateKey) => {
    let url = `/assets/companion/ailora-${stateKey}-poster.jpg`;
    let videoUrl: string | undefined =
      avatar.kind === 'custom_file' ? undefined : `/assets/companion/ailora-${stateKey}.mp4`;
    if (avatar.kind === 'custom_file') {
      const customState = avatar.states?.[stateKey] ?? avatar.states?.idle;
      const resolveRel = (rel: string | undefined): string | undefined => {
        if (!rel) return undefined;
        if (rel.startsWith('library/avatars/')) {
          const rest = rel.slice('library/avatars/'.length);
          const [packId, filename] = rest.split('/');
          if (packId && filename) {
            return `/api/character/avatar/${encodeURIComponent(packId)}/${encodeURIComponent(filename)}`;
          }
        } else if (rel.startsWith('assets/')) {
          return `/${rel}`;
        }
        return undefined;
      };
      url = resolveRel(customState?.poster_image ?? avatar.file_path) ?? url;
      videoUrl = resolveRel(customState?.loop_video);
    }
    const label = AVATAR_STATE_LABELS[stateKey];
    return {
      url,
      ...(videoUrl ? { video_url: videoUrl } : {}),
      label,
      caption: `${charState.character.display_name} · ${label}`,
    };
  });
}

function enqueueRouterSignal(
  db: DatabaseSync,
  params: {
    readonly lane: 'urgent' | 'normal' | 'background';
    readonly sourceLayer: 'chat' | 'router' | 'worker' | 'watch' | 'attention' | 'system';
    readonly signalType: string;
    readonly threadId: string;
    readonly runId?: string | undefined;
    readonly dedupKey?: string | undefined;
    readonly payload: Record<string, unknown>;
    readonly nowIso: string;
  },
): string {
  const sigId = `sig_${randomUUID().slice(0, 12)}`;
  withImmediateTx(db, () => {
    if (params.dedupKey) {
      const existing = db
        .prepare(
          `SELECT id FROM router_signals
           WHERE dedup_key = ? AND status IN ('pending', 'processing')`,
        )
        .get(params.dedupKey) as { id: string } | undefined;
      if (existing) {
        db.prepare('UPDATE router_signals SET payload_json = ?, updated_at = ? WHERE id = ?').run(
          JSON.stringify(params.payload),
          params.nowIso,
          existing.id,
        );
        return;
      }
    }
    db.prepare(
      `INSERT INTO router_signals (
         id, lane, source_layer, signal_type, thread_id, run_id, dedup_key,
         payload_json, status, attempts, available_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
    ).run(
      sigId,
      params.lane,
      params.sourceLayer,
      params.signalType,
      params.threadId,
      params.runId ?? null,
      params.dedupKey ?? null,
      JSON.stringify(params.payload),
      params.nowIso,
      params.nowIso,
      params.nowIso,
    );
  });
  return sigId;
}

/**
 * Constructs the pure conversational, desk-state, & orchestration primitives for CHAT
 * (`present_question`, `present_media`, `manage_watch`, `manage_commitment`,
 *  `dispatch_worker`, `steer_worker`, `inspect_worker`).
 * File editing, HTML/document production, web browsing, and autonomous multi-step tasks
 * execute cleanly through ROUTER -> WORKER instead of cluttering CHAT with specialized CRUD tools.
 */
export function createInteractionAgentTools(ctx: InteractionToolsContext): ToolSet {
  let emittedQuestionCardInTurn = false;
  let lastQuestionTitle = '';
  const scheduler = new RoutineScheduler(ctx.db, ctx.runStore);

  const resolveUserTimezone = (): string => {
    const row = ctx.db.prepare('SELECT timezone FROM user_state WHERE id = 1').get() as
      { timezone: string } | undefined;
    const tz = row?.timezone?.trim();
    if (tz && tz !== 'local') return tz;
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  };

  return {
    present_question: tool({
      description:
        'Present one calm, cohesive structured slip in chat containing 1 to 4 questions (single_select, multi_select, text, or theme picker). Each choice question MUST supply at least 2 concrete options. Never call twice in the same turn; batch related questions into one card.',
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
            note: `A structured card ("${lastQuestionTitle}") was already emitted this turn. Combine follow-up items into a single card next turn or proceed in prose.`,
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

    present_media: tool({
      description:
        'Render rich media directly inside the reply stream (images, videos, audio, files, tables, charts, board previews, or Ailora real 7-state avatar gallery via kind="avatar_gallery"). ALWAYS call this with kind="avatar_gallery" when the user asks to see your look, original portraits, or all companion states.',
      inputSchema: z.object({
        kind: z.enum(['avatar_gallery', 'blocks']).default('blocks'),
        title: z.string().max(160).optional(),
        blocks: z.array(ContentBlockSchema).min(1).max(6).optional(),
      }),
      execute: async ({ kind, title, blocks }) => {
        if (kind === 'avatar_gallery') {
          const images = resolveAvatarGalleryImages(ctx.db);
          const galleryBlock: ContentBlock = {
            type: 'gallery',
            title: title?.trim() || '桌前七态原样',
            images,
          };
          ctx.onBlocksEmitted?.([galleryBlock]);
          ctx.onToolExecuted?.({
            name: 'present_media',
            summary: '展示七态形象原样',
            ok: true,
          });
          return {
            ok: true,
            rendered_count: 1,
            media_kind: 'animated_video_gallery',
            states: images.map((i) => ({ label: i.label, url: i.url, video_url: i.video_url })),
          };
        }

        if (!blocks || blocks.length === 0) {
          return { ok: false, error: 'Provide blocks[] when kind is "blocks".' };
        }
        ctx.onBlocksEmitted?.(blocks);
        ctx.onToolExecuted?.({
          name: 'present_media',
          summary: `呈递内容块 (${blocks.length})`,
          ok: true,
        });
        return { ok: true, rendered_count: blocks.length };
      },
    }),

    dispatch_worker: tool({
      description:
        'Hand off multi-step execution, file/document creation, interactive HTML apps, web research, avatar redesigns, or external agent tasks to ROUTER + WORKER cleanly without blocking conversation.',
      inputSchema: z.object({
        title: z.string().min(1).max(120),
        intent: z.string().min(1).max(4000),
        task_kind: z
          .enum(['general', 'interactive_app', 'document', 'avatar_pack', 'research'])
          .default('general'),
        adapter: WorkerAdapterKindSchema.default('builtin'),
        acceptance_criteria: z.array(z.string().min(1).max(300)).max(8).optional(),
        input_refs: z.array(z.string().min(1)).max(12).optional(),
      }),
      execute: async ({ title, intent, task_kind, adapter, acceptance_criteria, input_refs }) => {
        const nowIso = new Date().toISOString();
        const spawned = ctx.runStore.spawnRun(
          {
            schema_version: '1.0',
            idempotency_key: `dispatch:${ctx.traceId}:${randomUUID().slice(0, 8)}`,
            trace_id: ctx.traceId,
            thread_id: ctx.threadId,
            session_key: `ailora:web:${ctx.threadId}`,
            title: title.trim().slice(0, 80),
            intent: intent.trim(),
            acceptance_criteria: acceptance_criteria ?? [],
            mode: 'react',
            credential_scope: [],
            constraints: {
              max_rounds: 12,
              max_cost_usd: 1.5,
              timeout_ms: 3_600_000,
              durability: 'async',
            },
            input_refs: input_refs ?? [],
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
            .run(adapter, JSON.stringify(acceptance_criteria ?? []), nowIso, spawned.run.id);

          ctx.db
            .prepare(
              `INSERT INTO run_context (run_id, key, value_json, updated_at)
               VALUES (?, 'task_meta', ?, ?)
               ON CONFLICT(run_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
            )
            .run(
              spawned.run.id,
              JSON.stringify({
                task_kind,
                adapter,
                intent: intent.trim(),
                input_refs: input_refs ?? [],
              }),
              nowIso,
            );
        });

        enqueueRouterSignal(ctx.db, {
          lane: 'normal',
          sourceLayer: 'chat',
          signalType: 'run.dispatch',
          threadId: ctx.threadId,
          runId: spawned.run.id,
          dedupKey: `dispatch:${spawned.run.id}`,
          payload: {
            run_id: spawned.run.id,
            task_kind,
            adapter,
            title: title.trim(),
          },
          nowIso,
        });

        ctx.onToolExecuted?.({
          name: 'dispatch_worker',
          summary: `交办台下处理：${title.trim()}`,
          ok: true,
        });
        ctx.flushEvents();
        ctx.onRunSpawned?.();

        return {
          ok: true,
          run_id: spawned.run.id,
          adapter,
          status: spawned.run.status,
          title: spawned.run.title,
        };
      },
    }),

    steer_worker: tool({
      description:
        'Send mid-flight updated instructions or cancellation cleanly to an active or queued Worker run.',
      inputSchema: z.object({
        run_id: z.string().min(1).optional(),
        action: z.enum(['steer', 'cancel']).default('steer'),
        instruction: z.string().max(2000).optional(),
      }),
      execute: async ({ run_id, action, instruction }) => {
        const target = run_id
          ? (ctx.db.prepare('SELECT * FROM runs WHERE id = ?').get(run_id) as RunRow | undefined)
          : (ctx.db
              .prepare(
                `SELECT * FROM runs
                 WHERE thread_id = ? AND status IN ('queued', 'running', 'awaiting_approval', 'paused')
                 ORDER BY updated_at DESC LIMIT 1`,
              )
              .get(ctx.threadId) as RunRow | undefined);

        if (!target) {
          return { ok: false, error: '当前对话没有正在进行或排队的后台任务。' };
        }
        if (action === 'steer' && (!instruction || !instruction.trim())) {
          return { ok: false, error: 'instruction is required when action is "steer".' };
        }

        const nowIso = new Date().toISOString();
        if (action === 'cancel') {
          ctx.runStore.requestExplicitStop(target.id);
        }

        const signalId = enqueueRouterSignal(ctx.db, {
          lane: 'urgent',
          sourceLayer: 'chat',
          signalType: action === 'cancel' ? 'worker.cancel' : 'worker.steer',
          threadId: ctx.threadId,
          runId: target.id,
          payload: {
            run_id: target.id,
            action,
            instruction: instruction?.trim() ?? '',
          },
          nowIso,
        });

        withImmediateTx(ctx.db, () => {
          appendAuditLog(ctx.db, {
            actor: 'user',
            plane: 'interaction',
            action: `worker.${action}`,
            targetRef: target.id,
            metadata: { signal_id: signalId },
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
          signal_id: signalId,
          action,
          title: target.title,
        };
      },
    }),

    inspect_worker: tool({
      description:
        'Inspect active/recent background tasks, steps, and published Watch/Collection deliverables read-only.',
      inputSchema: z.object({
        scope: z.enum(['runs', 'desk', 'all']).default('all'),
        run_id: z.string().optional(),
      }),
      execute: async ({ scope, run_id }) => {
        const result: Record<string, unknown> = {};
        if (scope === 'runs' || scope === 'all') {
          const runs = run_id
            ? ctx.db
                .prepare(
                  'SELECT id, title, status, worker_adapter, summary_md, updated_at FROM runs WHERE id = ?',
                )
                .all(run_id)
            : ctx.db
                .prepare(
                  'SELECT id, title, status, worker_adapter, summary_md, updated_at FROM runs ORDER BY updated_at DESC LIMIT 12',
                )
                .all();
          const steps = run_id
            ? ctx.db
                .prepare(
                  'SELECT name, capability, status, finished_at FROM run_steps WHERE run_id = ? ORDER BY step_index ASC',
                )
                .all(run_id)
            : [];
          result['runs'] = runs;
          if (steps.length > 0) result['steps'] = steps;
        }
        if (scope === 'desk' || scope === 'all') {
          result['goals'] = ctx.db
            .prepare(
              "SELECT id, title, subtitle, routine_id, status FROM goals WHERE status = 'active' ORDER BY updated_at DESC LIMIT 20",
            )
            .all();
          result['routines'] = ctx.db
            .prepare(
              'SELECT id, title, cron_expr, sop_id, enabled, next_run_at FROM routines WHERE enabled = 1 ORDER BY created_at DESC LIMIT 15',
            )
            .all();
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
        }
        return { ok: true, ...result };
      },
    }),

    read_webpage: tool({
      description:
        'Read a public http(s) webpage URL cleanly on the desk with SSRF guard and untrusted provenance delimiters when the user shares a link or asks if you can visit a page.',
      inputSchema: z.object({
        url: z.string().url(),
        max_chars: z.number().int().min(500).max(24_000).default(10_000),
      }),
      execute: async ({ url, max_chars }) => {
        if (!ctx.capabilityBridge?.fetchWebPage) {
          return {
            ok: false,
            error:
              'Direct webpage reader unavailable; use dispatch_worker(task_kind="research") instead.',
          };
        }
        const policyRow = ctx.db
          .prepare("SELECT value FROM system_meta WHERE key = 'approval_policy_v1'")
          .get() as { value: string } | undefined;
        let webPolicy = 'auto';
        if (policyRow) {
          try {
            const parsed = JSON.parse(policyRow.value) as { web_fetch?: string };
            if (parsed.web_fetch === 'ask') webPolicy = 'ask';
          } catch {
            webPolicy = 'auto';
          }
        }
        if (webPolicy === 'ask') {
          return {
            ok: false,
            requires_confirmation: true,
            error:
              'User policy requires asking before reading webpages automatically. Ask briefly in prose or via present_question before fetching.',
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
        return {
          ok: true,
          status: fetched.status,
          final_url: fetched.finalUrl ?? url,
          title: fetched.title ?? url,
          truncated: Boolean(fetched.truncated),
          content: fetched.content ?? '',
        };
      },
    }),

    manage_collection_trash: tool({
      description:
        'List or restore accidentally deleted files, documents, or HTML apps from the 30-day Collection Recycle Bin (`回收站`).',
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

        const q = query?.trim().toLowerCase();
        const targetBoard = board_id
          ? trashedBoards.find((b) => b.id === board_id)
          : q
            ? trashedBoards.find((b) => b.title.toLowerCase().includes(q))
            : undefined;
        const targetItem = item_id
          ? trashedItems.find((i) => i.id === item_id)
          : !targetBoard && q
            ? trashedItems.find((i) => i.title.toLowerCase().includes(q))
            : !targetBoard && !q
              ? trashedItems[0]
              : undefined;

        const nowIso = new Date().toISOString();
        if (targetBoard) {
          withImmediateTx(ctx.db, () => {
            ctx.db
              .prepare('UPDATE boards SET deleted_at = NULL, updated_at = ? WHERE id = ?')
              .run(nowIso, targetBoard.id);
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
            ctx.db
              .prepare('UPDATE library_items SET deleted_at = NULL WHERE id = ?')
              .run(targetItem.id);
            ctx.db
              .prepare(
                'UPDATE boards SET deleted_at = NULL, updated_at = ? WHERE entry_library_item_id = ? AND deleted_at IS NOT NULL',
              )
              .run(nowIso, targetItem.id);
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

    manage_watch: tool({
      description:
        'Create, update, add sub-goals, complete, or reopen ongoing Watch (关注) goals cleanly so they appear in Watch immediately without creating HTML files.',
      inputSchema: z.object({
        action: z.enum(['create', 'add_subgoal', 'update', 'complete', 'reopen']).default('create'),
        goal_id: z.string().min(1).optional(),
        parent_id: z.string().min(1).optional(),
        title: z.string().min(1).max(160).optional(),
        subtitle: z.string().max(300).nullable().optional(),
      }),
      execute: async ({ action, goal_id, parent_id, title, subtitle }) => {
        const nowIso = new Date().toISOString();
        if (action === 'create' || action === 'add_subgoal') {
          const cleanTitle = title?.trim();
          if (!cleanTitle) {
            return { ok: false, error: 'title is required to create a Watch item.' };
          }
          const resolvedParent = action === 'add_subgoal' ? (parent_id ?? goal_id ?? null) : null;
          if (!resolvedParent) {
            const existing = ctx.db
              .prepare(
                "SELECT id, title, subtitle, status FROM goals WHERE status = 'active' AND parent_id IS NULL AND title = ?",
              )
              .get(cleanTitle) as
              { id: string; title: string; subtitle: string | null; status: string } | undefined;
            if (existing) {
              if (subtitle !== undefined) {
                withImmediateTx(ctx.db, () => {
                  ctx.db
                    .prepare('UPDATE goals SET subtitle = ?, updated_at = ? WHERE id = ?')
                    .run(subtitle?.trim() || null, nowIso, existing.id);
                  appendEventLog(ctx.db, {
                    eventType: 'goal.updated',
                    entityType: 'goal',
                    entityId: existing.id,
                    payload: { goal_id: existing.id, title: cleanTitle },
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
              };
            }
          }

          const newId = `gol_${randomUUID()}`;
          withImmediateTx(ctx.db, () => {
            ctx.db
              .prepare(
                `INSERT INTO goals (id, kind, parent_id, title, subtitle, routine_id, status, created_at, updated_at)
                 VALUES (?, 'goal', ?, ?, ?, NULL, 'active', ?, ?)`,
              )
              .run(newId, resolvedParent, cleanTitle, subtitle?.trim() || null, nowIso, nowIso);
            appendEventLog(ctx.db, {
              eventType: 'goal.updated',
              entityType: 'goal',
              entityId: newId,
              payload: { goal_id: newId, title: cleanTitle, parent_id: resolvedParent },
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
          return { ok: true, goal_id: newId, title: cleanTitle, status: 'active' };
        }

        const target = goal_id
          ? (ctx.db.prepare('SELECT id, title FROM goals WHERE id = ?').get(goal_id) as
              { id: string; title: string } | undefined)
          : title?.trim()
            ? (ctx.db
                .prepare(
                  'SELECT id, title FROM goals WHERE title = ? ORDER BY updated_at DESC LIMIT 1',
                )
                .get(title.trim()) as { id: string; title: string } | undefined)
            : undefined;
        if (!target) {
          return { ok: false, error: 'Target Watch item was not found.' };
        }

        const nextStatus =
          action === 'complete' ? 'done' : action === 'reopen' ? 'active' : undefined;
        withImmediateTx(ctx.db, () => {
          if (title?.trim() && action === 'update') {
            ctx.db
              .prepare('UPDATE goals SET title = ?, updated_at = ? WHERE id = ?')
              .run(title.trim(), nowIso, target.id);
          }
          if (subtitle !== undefined) {
            ctx.db
              .prepare('UPDATE goals SET subtitle = ?, updated_at = ? WHERE id = ?')
              .run(subtitle?.trim() || null, nowIso, target.id);
          }
          if (nextStatus) {
            ctx.db
              .prepare('UPDATE goals SET status = ?, updated_at = ? WHERE id = ?')
              .run(nextStatus, nowIso, target.id);
          }
          appendEventLog(ctx.db, {
            eventType: 'goal.updated',
            entityType: 'goal',
            entityId: target.id,
            payload: { goal_id: target.id, status: nextStatus },
            createdAt: nowIso,
          });
        });
        ctx.onToolExecuted?.({
          name: 'manage_watch',
          summary: `${action === 'complete' ? '完成关注' : '更新关注'}：${title?.trim() || target.title}`,
          ok: true,
        });
        ctx.onDeskStateChanged?.();
        ctx.flushEvents();
        return { ok: true, goal_id: target.id, status: nextStatus ?? 'active' };
      },
    }),

    manage_commitment: tool({
      description:
        'Create a one-shot timed reminder (e.g. delay_minutes=5), a recurring reminder, or a scheduled general agent task (`kind="agent"`, e.g. periodic web checks, monitoring, report generation) visible immediately under Footprints -> Commitments (约定). Recurring schedules automatically sync into Watch (关注). NEVER create HTML files for reminders.',
      inputSchema: z.object({
        action: z
          .enum(['create_once', 'create_recurring', 'pause', 'resume'])
          .default('create_once'),
        kind: z.enum(['reminder', 'agent']).default('reminder'),
        permission_mode: z.enum(['auto', 'ask']).default('auto'),
        title: z.string().min(1).max(100).optional(),
        reminder_text: z.string().max(400).optional(),
        delay_minutes: z.number().min(0.25).max(10_080).optional(),
        run_at_iso: z.string().datetime({ offset: true }).optional(),
        cron_expr: z.string().min(3).max(64).optional(),
        goal_id: z.string().min(1).optional(),
        routine_id: z.string().min(1).optional(),
      }),
      execute: async ({
        action,
        kind,
        permission_mode,
        title,
        reminder_text,
        delay_minutes,
        run_at_iso,
        cron_expr,
        goal_id,
        routine_id,
      }) => {
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const tz = resolveUserTimezone();

        if (action === 'pause' || action === 'resume') {
          if (!routine_id) return { ok: false, error: 'routine_id is required to pause/resume.' };
          const enabled = action === 'resume' ? 1 : 0;
          withImmediateTx(ctx.db, () => {
            ctx.db.prepare('UPDATE routines SET enabled = ? WHERE id = ?').run(enabled, routine_id);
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

        const cleanTitle = title?.trim() || reminder_text?.trim()?.slice(0, 48) || '轻声提醒';
        const intentText = reminder_text?.trim() || cleanTitle;
        const resolvedKind = kind === 'agent' ? 'agent' : 'reminder';
        const resolvedSopId = resolvedKind === 'agent' ? 'sop.agent.task' : 'sop.reminder.deliver';
        const ensureTrackerGoal = (
          routineId: string,
          createIfMissing: boolean,
        ): string | undefined => {
          if (goal_id) {
            withImmediateTx(ctx.db, () => {
              ctx.db
                .prepare('UPDATE goals SET routine_id = ?, updated_at = ? WHERE id = ?')
                .run(routineId, nowIso, goal_id);
              appendEventLog(ctx.db, {
                eventType: 'goal.updated',
                entityType: 'goal',
                entityId: goal_id,
                payload: { goal_id, routine_id: routineId },
                createdAt: nowIso,
              });
            });
            return goal_id;
          }
          if (!createIfMissing) return undefined;
          const activeGoals = ctx.db
            .prepare("SELECT id, title FROM goals WHERE status = 'active' AND parent_id IS NULL")
            .all() as Array<{ id: string; title: string }>;
          const normalizeTitleKey = (raw: string) => raw.trim().toLowerCase().replace(/\s+/g, '');
          const normalizedNew = normalizeTitleKey(cleanTitle);
          const matched = activeGoals.find((g) => normalizeTitleKey(g.title) === normalizedNew);
          if (matched) {
            withImmediateTx(ctx.db, () => {
              ctx.db
                .prepare('UPDATE goals SET routine_id = ?, updated_at = ? WHERE id = ?')
                .run(routineId, nowIso, matched.id);
              appendEventLog(ctx.db, {
                eventType: 'goal.updated',
                entityType: 'goal',
                entityId: matched.id,
                payload: { goal_id: matched.id, routine_id: routineId },
                createdAt: nowIso,
              });
            });
            return matched.id;
          }
          const newGoalId = `gol_${randomUUID()}`;
          withImmediateTx(ctx.db, () => {
            ctx.db
              .prepare(
                `INSERT INTO goals (id, kind, parent_id, title, subtitle, routine_id, status, created_at, updated_at)
                 VALUES (?, 'tracker', NULL, ?, ?, ?, 'active', ?, ?)`,
              )
              .run(newGoalId, cleanTitle, intentText, routineId, nowIso, nowIso);
            appendEventLog(ctx.db, {
              eventType: 'goal.updated',
              entityType: 'goal',
              entityId: newGoalId,
              payload: { goal_id: newGoalId, title: cleanTitle, routine_id: routineId },
              createdAt: nowIso,
            });
          });
          return newGoalId;
        };

        if (action === 'create_once') {
          const targetIso =
            run_at_iso ?? new Date(nowMs + Math.round((delay_minutes ?? 5) * 60_000)).toISOString();
          const created = scheduler.registerRoutine({
            title: cleanTitle,
            cronExpr: '@once',
            sopId: resolvedSopId,
            misfirePolicy: 'run_once',
            nextRunAtIso: targetIso,
            nowMs,
            config: {
              kind: resolvedKind,
              permission_mode,
              one_shot: true,
              intent: intentText,
              target_thread_id: ctx.threadId,
              remind_at: targetIso,
              time_zone: tz,
              ...(goal_id ? { goal_id } : {}),
            },
          });

          // Every commitment (one-shot reminder included) becomes a tracked item in Watch
          // (关注) so "remind me in five minutes" never leaves the user wondering where it went.
          const linkedGoalId = ensureTrackerGoal(created.id, true);
          if (linkedGoalId && linkedGoalId !== goal_id) {
            withImmediateTx(ctx.db, () => {
              const cfg = JSON.parse(created.config_json) as Record<string, unknown>;
              cfg['goal_id'] = linkedGoalId;
              ctx.db
                .prepare('UPDATE routines SET config_json = ? WHERE id = ?')
                .run(JSON.stringify(cfg), created.id);
            });
          }

          ctx.onToolExecuted?.({
            name: 'manage_commitment',
            summary: `立下定时约定：${cleanTitle}`,
            ok: true,
            meta: { one_shot: true },
          });
          ctx.onDeskStateChanged?.();
          ctx.flushEvents();
          return {
            ok: true,
            routine_id: created.id,
            goal_id: linkedGoalId ?? null,
            kind: resolvedKind,
            title: created.title,
            cron_expr: created.cron_expr,
            next_run_at: created.next_run_at,
            time_zone: tz,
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

        const created = scheduler.registerRoutine({
          title: cleanTitle,
          cronExpr: expr,
          sopId: resolvedSopId,
          misfirePolicy: 'run_once',
          nowMs,
          config: {
            kind: resolvedKind,
            permission_mode,
            one_shot: false,
            intent: intentText,
            target_thread_id: ctx.threadId,
            time_zone: tz,
            ...(goal_id ? { goal_id } : {}),
          },
        });

        const linkedGoalId = ensureTrackerGoal(created.id, true);
        if (linkedGoalId && linkedGoalId !== goal_id) {
          withImmediateTx(ctx.db, () => {
            const cfg = JSON.parse(created.config_json) as Record<string, unknown>;
            cfg['goal_id'] = linkedGoalId;
            ctx.db
              .prepare('UPDATE routines SET config_json = ? WHERE id = ?')
              .run(JSON.stringify(cfg), created.id);
          });
        }

        ctx.onToolExecuted?.({
          name: 'manage_commitment',
          summary: `立下周期约定：${cleanTitle}`,
          ok: true,
        });
        ctx.onDeskStateChanged?.();
        ctx.flushEvents();
        return {
          ok: true,
          routine_id: created.id,
          goal_id: linkedGoalId ?? null,
          kind: resolvedKind,
          title: created.title,
          cron_expr: created.cron_expr,
          next_run_at: created.next_run_at,
          time_zone: tz,
        };
      },
    }),
  };
}
