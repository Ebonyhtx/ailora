import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import {
  ContentBlockSchema,
  InteractionQuestionSchema,
  WorkerAdapterKindSchema,
  type ContentBlock,
  type InteractionQuestion,
} from '@ailora/protocol';
import { appendAuditLog, appendEventLog, withImmediateTx } from '../db/index.js';
import type { RunRow, RunStore } from '../orchestrator/index.js';
import { AVATAR_STATES, loadCharacterState, type AvatarStateKey } from '../steward/index.js';

export interface InteractionToolsContext {
  readonly db: DatabaseSync;
  readonly runStore: RunStore;
  readonly threadId: string;
  readonly traceId: string;
  readonly flushEvents: () => void;
  readonly onRunSpawned?: (() => void) | undefined;
  readonly onBlocksEmitted?: ((blocks: readonly ContentBlock[]) => void) | undefined;
  readonly onToolExecuted?:
    | ((info: { readonly name: string; readonly summary: string; readonly ok: boolean }) => void)
    | undefined;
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
  readonly label: string;
  readonly caption: string;
}> {
  const charState = loadCharacterState(db);
  const avatar = charState.character.avatar;

  return AVATAR_STATES.map((stateKey) => {
    let url = `/assets/companion/ailora-${stateKey}-poster.jpg`;
    if (avatar.kind === 'custom_file') {
      const customState = avatar.states?.[stateKey] ?? avatar.states?.idle;
      const rel = customState?.poster_image ?? avatar.file_path ?? '';
      if (rel.startsWith('library/avatars/')) {
        const rest = rel.slice('library/avatars/'.length);
        const [packId, filename] = rest.split('/');
        if (packId && filename) {
          url = `/api/character/avatar/${encodeURIComponent(packId)}/${encodeURIComponent(filename)}`;
        }
      } else if (rel.startsWith('assets/')) {
        url = `/${rel}`;
      }
    }
    const label = AVATAR_STATE_LABELS[stateKey];
    return {
      url,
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
 * Constructs strictly the 5 pure conversational & orchestration primitives for CHAT
 * (`present_question`, `present_media`, `dispatch_worker`, `steer_worker`, `inspect_worker`).
 * All file editing, HTML/document production, web browsing, and autonomous tasks execute
 * cleanly through ROUTER -> WORKER instead of cluttering CHAT with specialized CRUD tools.
 */
export function createInteractionAgentTools(ctx: InteractionToolsContext): ToolSet {
  let emittedQuestionCardInTurn = false;
  let lastQuestionTitle = '';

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
            states: images.map((i) => ({ label: i.label, url: i.url })),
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
              "SELECT id, title, subtitle, status FROM goals WHERE status = 'active' ORDER BY updated_at DESC LIMIT 20",
            )
            .all();
          result['boards'] = ctx.db
            .prepare(
              'SELECT id, title, slug, pinned_to_rail FROM boards ORDER BY updated_at DESC LIMIT 15',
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
  };
}
