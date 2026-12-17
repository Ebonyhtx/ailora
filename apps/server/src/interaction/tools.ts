import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import type { ContentBlock, InteractionCardKind, InteractionQuestion } from '@ailora/protocol';
import {
  AiloraError,
  ContentBlockSchema,
  DelegateWorkerInputSchema,
  InteractionQuestionSchema,
  SteerBriefFieldsSchema,
  WORKER_ADAPTER_LABELS,
  buildVerificationBrief,
  wrapUntrustedExternalContent,
} from '@ailora/protocol';
import { getThemeColors } from '@ailora/design-tokens';
import { CheckpointStore, isWebFetchAllowed } from '../approval/index.js';
import { projectModelText } from '../llm/index.js';
import { appendAuditLog, appendEventLog, withImmediateTx } from '../db/index.js';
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
  type RunRow,
  type RunStore,
  type RuntimeProgressEvent,
} from '../orchestrator/index.js';
import {
  createPersonalityProposal,
  decidePersonalityProposal,
  linkPersonalityProposalCard,
  loadCharacterState,
  resolveUserTimeZone,
  runNightlyHousekeeping,
  shouldAutoApprovePersonalityDoc,
  updateCharacterState,
  updateProactivePreference,
  withStewardJob,
  type IdentityAndMarkdownProjector,
} from '../steward/index.js';
import type { CapabilityBridge } from './workspace-tools.js';
import { recallMessages } from './message-recall.js';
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
  readonly action: 'pause' | 'resume';
  readonly mode?: 'resume' | 'redo' | undefined;
  readonly instruction?: string | undefined;
}) => RunControlResult | Promise<RunControlResult>;

function boundedLevenshtein(a: string, b: string, maxDistance: number): number {
  if (Math.abs(a.length - b.length) > maxDistance) return maxDistance + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const val = Math.min((prev[j] ?? 0) + 1, (cur[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
      cur.push(val);
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDistance) return maxDistance + 1;
    prev = cur;
  }
  return prev[b.length] ?? a.length;
}

/**
 * Canonicalize `lib_` context references against the live Collection. Models occasionally
 * copy a UUID with a one-character typo; resolving a unique near-match to the stored id
 * keeps the worker's initial library prehydration intact. Unknown refs fail closed so the
 * Main agent can correct its brief instead of silently omitting referenced source text.
 */
function resolveDelegatedContextRefs(
  db: DatabaseSync,
  refs: readonly string[] | undefined,
): { readonly refs: string[]; readonly unresolved: string[] } {
  if (!refs || refs.length === 0) return { refs: [], unresolved: [] };
  const exactStmt = db.prepare('SELECT id FROM library_items WHERE id = ? AND deleted_at IS NULL');
  let candidates: string[] | null = null;
  const loadCandidates = (): string[] => {
    if (candidates) return candidates;
    const rows = db
      .prepare(
        `SELECT id FROM library_items WHERE deleted_at IS NULL
         ORDER BY created_at DESC LIMIT 500`,
      )
      .all() as Array<{ id: string }>;
    candidates = rows.map((row) => row.id);
    return candidates;
  };
  const out: string[] = [];
  const unresolved: string[] = [];
  const seen = new Set<string>();
  for (const rawRef of refs) {
    const ref = rawRef.trim();
    if (!ref) continue;
    let canonical = ref;
    if (/^lib_[a-z0-9_-]{4,64}$/i.test(ref)) {
      const exact = exactStmt.get(ref) as { id: string } | undefined;
      if (exact) {
        canonical = exact.id;
      } else {
        const lowered = ref.toLowerCase();
        const items = loadCandidates();
        const caseInsensitive = items.find((id) => id.toLowerCase() === lowered);
        if (caseInsensitive) {
          canonical = caseInsensitive;
        } else {
          let best: string | null = null;
          let bestDistance = 2;
          let tied = false;
          for (const item of items) {
            const distance = boundedLevenshtein(lowered, item.toLowerCase(), 1);
            if (distance < bestDistance) {
              bestDistance = distance;
              best = item;
              tied = false;
            } else if (distance === bestDistance && distance <= 1) {
              tied = true;
            }
          }
          if (best && !tied && bestDistance <= 1) {
            canonical = best;
          } else {
            unresolved.push(ref);
            continue;
          }
        }
      }
    }
    if (!seen.has(canonical)) {
      seen.add(canonical);
      out.push(canonical);
    }
  }
  return { refs: out, unresolved };
}

function cleanModelText(value: string | null | undefined): string {
  return value ? projectModelText(value, { stripXmlTags: true }).trim() : '';
}

export function deriveDelegatedTitle(goal: string): string {
  const projected = projectModelText(goal, { stripXmlTags: true }).trim();
  let text = projected.split(/\n|[。！？!?]/)[0]?.trim() ?? projected;
  // Strip machine identifiers and ID-only parentheticals so task titles stay human-readable.
  text = text.replace(
    /[（(][^（）()]*(?:\b(?:brd|lib|gol|rtn|run|msg|clm|req|crd)_[A-Za-z0-9_-]+)[^（）()]*[）)]/g,
    '',
  );
  text = text
    .replace(/\b(?:brd|lib|gol|rtn|run|msg|clm|req|crd)_[A-Za-z0-9_-]+\b/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  text = text.replace(/^[#>*\-\s]+/, '');
  text = text.replace(
    /^(?:请|麻烦|帮我|替我|给我|你)?\s*(?:先|再)?\s*(?:写|撰写|起草|生成|创建|新建|做|整理|准备|输出|完成)\s*(?:一篇|一份|一个)?\s*/,
    '',
  );
  text = text.split(/(?:并|，|,|；|;)/)[0]?.trim() ?? text;
  const quoted = /^[《「『"“](.+?)[》」』"”]/.exec(text);
  if (quoted?.[1]) return quoted[1].slice(0, 64);
  text = text.replace(/^[《「『"“]|[》」』"”]$/g, '').trim();
  return text.slice(0, 64) || '台下任务';
}

function inferDelegatedTaskKind(input: {
  readonly goal: string;
  readonly deliverables?:
    readonly { readonly kind: string; readonly path_hint?: string | undefined }[] | undefined;
}): 'general' | 'interactive_app' | 'document' | 'avatar_pack' | 'research' {
  const goal = input.goal;
  if (/(?:头像|立绘|虚拟形象|avatar\s*(?:pack|gallery|redesign))/i.test(goal)) return 'avatar_pack';
  if (
    input.deliverables?.some((d) => d.kind === 'app' || d.path_hint?.endsWith('.html')) ||
    /(?:(?:创建|做|写|生成|制作|开发|搭|建)\s*(?:[一二两三四五六七八九十0-9]+\s*个)?\s*(?:(?:彼此独立|相互独立|独立|轻快|小巧|小)的?)*\s*(?:应用|小应用|微应用|网页应用|交互应用)|交互(?:网页|应用)|计算器|网页应用|html\s*app|interactive\s*app|(?:修改|更新|优化|调整).{0,12}应用|\bapp\b)/i.test(
      goal,
    )
  ) {
    return 'interactive_app';
  }
  if (
    input.deliverables?.some((d) => d.kind === 'report' || d.kind === 'file') ||
    /(?:写|撰写|起草|生成|整理|输出|报告|文章|笔记|散文|手册|文档|\.md\b)/i.test(goal)
  ) {
    return 'document';
  }
  if (/(?:调研|研究|搜集|对比|research|investigate)/i.test(goal)) return 'research';
  return 'general';
}

export interface InteractionToolsContext {
  readonly db: DatabaseSync;
  readonly runStore: RunStore;
  readonly threadId: string;
  readonly traceId: string;
  readonly dataDir?: string | undefined;
  readonly flushEvents: () => void;
  readonly capabilityBridge?: CapabilityBridge | undefined;
  readonly onRunSpawned?: (() => void) | undefined;
  readonly runControl?: RunControlFn | undefined;
  readonly onProgress?: ((event: RuntimeProgressEvent) => void) | undefined;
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
  readonly projector?: IdentityAndMarkdownProjector | undefined;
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
}

function buildLibraryItemBlock(db: DatabaseSync, row: LibraryBlockRow): ContentBlock {
  const rawUrl = `/api/library/${encodeURIComponent(row.id)}/raw`;
  const mime = row.mime_type.toLowerCase();
  if (row.artifact_kind === 'html_preview' || mime === 'text/html') {
    const board = db
      .prepare(
        'SELECT id, slug, title, config_json FROM boards WHERE entry_library_item_id = ? AND deleted_at IS NULL LIMIT 1',
      )
      .get(row.id) as { id: string; slug: string; title: string; config_json: string } | undefined;
    if (board) {
      let summary: string | undefined;
      try {
        const cfg = JSON.parse(board.config_json) as Record<string, unknown>;
        if (typeof cfg['summary'] === 'string' && cfg['summary'].trim()) {
          summary = cfg['summary'].trim().slice(0, 220);
        }
      } catch {
        // Ignore malformed board config.
      }
      return {
        type: 'board_preview',
        board_id: board.id,
        slug: board.slug,
        title: board.title,
        library_item_id: row.id,
        ...(summary ? { summary } : {}),
      };
    }
    return {
      type: 'file',
      title: row.title,
      mime_type: row.mime_type,
      bytes: row.bytes,
      library_item_id: row.id,
    };
  }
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
 * Constructs the pure conversational, desk-state, and orchestration primitives for the
 * one Agent Core (`present_question`, `present_media`, `manage_watch`, `manage_commitment`,
 * `delegate_worker`, `steer_worker`, `inspect_worker`, inline-memory edits).
 * File editing, HTML/document production, web browsing, and autonomous multi-step tasks
 * execute inside durable Tasks instead of cluttering the conversation with CRUD tools.
 */

const NUMERIC_LENGTH_RANGE_RE =
  /(\d+(?:\.\d+)?)\s*(?:[-–—~～]|至|到)\s*(\d+(?:\.\d+)?)\s*(?:个)?(?:汉字|字|词|words?|characters?)/gi;
const NUMERIC_LENGTH_SINGLE_RE = /(\d+(?:\.\d+)?)\s*(?:个)?(?:汉字|字|词|words?|characters?)/gi;
const VAGUE_CJK_LENGTH_RE = /(?:几百|几千|几十|数[百千万]|上百|上千)\s*(?:个)?字/;
const PRECISE_CJK_LENGTH_RE = /[一二两三四五六七八九十百千万零]+\s*(?:个)?字/;

function extractNumericTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const match of text.matchAll(/\d+(?:\.\d+)?/g)) {
    out.add(String(Number(match[0])));
  }
  return out;
}

function lengthNumbersIn(text: string): readonly number[] {
  const nums: number[] = [];
  for (const match of text.matchAll(NUMERIC_LENGTH_RANGE_RE)) {
    const a = Number(match[1]);
    const b = Number(match[2]);
    if (Number.isFinite(a)) nums.push(a);
    if (Number.isFinite(b)) nums.push(b);
  }
  // Avoid double-counting numbers already consumed by range matches; single regex still
  // matches the trailing "600 字" of "400–600 字", so filter by scan order is unnecessary
  // for the equality check.
  for (const match of text.matchAll(NUMERIC_LENGTH_SINGLE_RE)) {
    const a = Number(match[1]);
    if (Number.isFinite(a)) nums.push(a);
  }
  return nums;
}

function userAllowsNumericLength(userText: string, text: string): boolean {
  const needed = lengthNumbersIn(text);
  if (needed.length === 0) return true;
  const userDigits = extractNumericTokens(userText);
  const allPresent = needed.every((n) => userDigits.has(String(Number(n))));
  if (allPresent) return true;
  const hasPreciseCjk = PRECISE_CJK_LENGTH_RE.test(userText) && !VAGUE_CJK_LENGTH_RE.test(userText);
  return hasPreciseCjk;
}

function hasUnsupportedNumericLength(text: string, userText: string): boolean {
  const needed = lengthNumbersIn(text);
  if (needed.length === 0) return false;
  return !userAllowsNumericLength(userText, text);
}

function softenUnsupportedLengthBounds(text: string, userText: string): string {
  if (!hasUnsupportedNumericLength(text, userText)) return text;
  const stripped = text
    .replace(NUMERIC_LENGTH_RANGE_RE, '篇幅适中')
    .replace(NUMERIC_LENGTH_SINGLE_RE, '篇幅适中');
  return stripped
    .replace(/[ \t]+([，。；、])/g, '$1')
    .replace(/([，、；])\s*篇幅适中\s*([，。；])/g, '$1$2')
    .replace(/ {2,}/g, ' ')
    .trim();
}

function latestUserMessageText(db: DatabaseSync, threadId: string): string {
  const row = db
    .prepare(
      "SELECT content_json FROM messages WHERE thread_id = ? AND role = 'user' ORDER BY created_at DESC LIMIT 1",
    )
    .get(threadId) as { content_json: string } | undefined;
  if (!row) return '';
  try {
    const parsed = JSON.parse(row.content_json) as { text?: unknown };
    return typeof parsed.text === 'string' ? parsed.text : '';
  } catch {
    return '';
  }
}

export function createInteractionAgentTools(ctx: InteractionToolsContext): ToolSet {
  let emittedQuestionCardInTurn = false;
  let lastQuestionKind: 'question' | 'routine_setup' | null = null;
  let lastQuestionTitle = '';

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

    present_media: tool({
      description:
        'Present any rich content inside the reply stream using one generic contract: `blocks[]` (validated ContentBlock objects), `library_item_ids[]` (any Collection item — image/video/audio/document/table/app — auto-typed by MIME), `asset_ids[]` (built-in/configured assets from `<self_manifest>`, e.g. `avatar:all`, `avatar:<state>`, `avatar:working-loop`), and/or `asset_paths[]` (safe companion asset paths). ALWAYS call this in the same turn when the user asks to see your look/avatar, a file, image, video, audio, document, or app; there is no separate avatar tool. Never invent asset URLs.',
      inputSchema: z.object({
        title: z.string().max(160).optional(),
        blocks: z.array(ContentBlockSchema).min(1).max(12).optional(),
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
        if (blocks && blocks.length > 0) rendered.push(...blocks);

        if (library_item_ids && library_item_ids.length > 0) {
          for (const id of library_item_ids) {
            const row = ctx.db
              .prepare(
                `SELECT id, title, artifact_kind, mime_type, bytes
                 FROM library_items WHERE id = ? AND deleted_at IS NULL`,
              )
              .get(id) as LibraryBlockRow | undefined;
            if (!row) {
              issues.push(`library_item_not_found:${id}`);
              continue;
            }
            rendered.push(buildLibraryItemBlock(ctx.db, row));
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
          }
        }

        if (asset_paths && asset_paths.length > 0) {
          for (const rawPath of asset_paths) {
            const cleanPath = rawPath.trim();
            const entry = pathEntries.get(cleanPath);
            if (!entry) {
              issues.push(`unknown_asset_path:${cleanPath}`);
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
            available_asset_ids: [
              'avatar:all',
              ...manifest.states.map((entry) => entry.assetId),
              ...manifest.extraAssetIds,
            ],
            available_asset_paths: [...pathEntries.keys()].slice(0, 24),
            recent_library_items: recent,
            hint: 'For your avatar call present_media({ asset_ids: ["avatar:all"] }). For a Collection item pass its library_item_id.',
          };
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
      description:
        'Hand off one self-contained Task: writing documents, building an explicitly requested app, research, code changes, or any multi-step work that needs files, commands, or browsing. One call creates one Task; for two or more separate apps either pass `project_apps[]` (each entry fans out an independent durable app Task with its own workspace, deliverable_key, verification and delivery) or call this tool once per app. Never pack multiple apps into one goal or merge multiple apps into one HTML file. Always use `agent_role: "worker"` (coordinator was retired by ADR-0047). Never dispatch a standalone `verifier`: the acceptance pipeline spawns bounded read-only verifiers automatically against a task manifest. The brief must stand alone because the Task does not inherit this conversation. Put objective machine/semantic checks in `acceptance_criteria`; put subjective aesthetics/taste/direction/price-willingness criteria in `human_judgment_criteria` (never judged by the verifier) and declare required human reviews in `human_checkpoints` (`id` matches a worker checkpoint_key). Media/PDF/image deliverables use exact kinds (`image_png`, `pdf_document`, `audio_file`, `video_file`, etc.) and route through deterministic floor checks then a human delivery checkpoint. `acceptance_criteria` are checks only — never ask the worker to add word counts, self-scores, or process notes to the deliverable. Never claim work was done unless this tool was actually called.',
      inputSchema: DelegateWorkerInputSchema,
      execute: async (input) => {
        const nowIso = new Date().toISOString();
        const userText = latestUserMessageText(ctx.db, ctx.threadId);
        const cleanDelegateText = (value: string): string =>
          projectModelText(value, { stripXmlTags: true }).trim();
        const rawCriteria = input.acceptance_criteria ?? [];
        const acceptanceCriteria = rawCriteria
          .filter((criterion) => !hasUnsupportedNumericLength(criterion, userText))
          .map((criterion) => cleanDelegateText(criterion))
          .filter((criterion) => criterion.length > 0);
        const droppedCriteriaCount = rawCriteria.length - acceptanceCriteria.length;
        const goal =
          cleanDelegateText(softenUnsupportedLengthBounds(input.goal.trim(), userText)) ||
          '完成任务';
        const normalizedConstraints = (input.constraints ?? [])
          .map((c) => cleanDelegateText(softenUnsupportedLengthBounds(c, userText)))
          .filter((c) => c.length > 0);
        const normalizedDeliverables = (input.deliverables ?? []).map((d) => ({
          ...d,
          description: cleanDelegateText(softenUnsupportedLengthBounds(d.description, userText)),
        }));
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
        const workerProfile = input.worker_profile ?? 'builtin';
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
        const resolvedContextRefs = resolveDelegatedContextRefs(ctx.db, input.context_refs);
        if (resolvedContextRefs.unresolved.length > 0) {
          return {
            ok: false,
            error_code: 'ERR_VALIDATION',
            error: `无法识别这些收藏引用：${resolvedContextRefs.unresolved.join(', ')}。请在 context_refs 中使用对话里真实存在的完整 lib_ 标识，不要改写或猜测标识。`,
          };
        }
        const contextRefs = resolvedContextRefs.refs;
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
            .filter((criterion) => !hasUnsupportedNumericLength(criterion, userText))
            .map((criterion) => cleanDelegateText(criterion))
            .filter((criterion) => criterion.length > 0);
          const combinedCriteria = [...acceptanceCriteria, ...appCriteriaRaw];
          const taskKind = params.appKey
            ? 'interactive_app'
            : inferDelegatedTaskKind({
                goal: goalText,
                ...(input.deliverables ? { deliverables: input.deliverables } : {}),
              });
          const runTitle =
            cleanDelegateText(params.runTitle).replace(/\s+/g, ' ').slice(0, 120).trim() ||
            deriveDelegatedTitle(goalText);
          const briefLines = [goalText];
          if (normalizedConstraints.length > 0) {
            briefLines.push(
              '',
              'Constraints (must not violate):',
              ...normalizedConstraints.map((c) => `- ${c}`),
            );
          }
          if (combinedCriteria.length > 0) {
            briefLines.push('', 'Acceptance criteria:', ...combinedCriteria.map((c) => `- ${c}`));
          }
          if (normalizedDeliverables.length > 0) {
            briefLines.push(
              '',
              'Deliverables:',
              ...normalizedDeliverables.map(
                (d) =>
                  `- [${d.kind}] ${d.description}${d.path_hint ? ` (path hint: ${d.path_hint})` : ''}`,
              ),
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
          const isAppLike = Boolean(params.appKey) || taskKind === 'interactive_app';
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
          const artifactKinds = isAppLike
            ? ['static_html']
            : normalizedArtifactKinds !== undefined && normalizedArtifactKinds.length > 0
              ? normalizedArtifactKinds
              : normalizedArtifactKind !== undefined
                ? [normalizedArtifactKind]
                : normalizedDeliverables.length > 0
                  ? normalizedDeliverables
                      .map((d) => (d.artifact_kind ?? '').trim())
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
            ...(input.check_criteria !== undefined ? { checkCriteria: input.check_criteria } : {}),
            ...(input.external_commitment !== undefined
              ? { externalCommitment: input.external_commitment }
              : {}),
            ...(routeFlags !== undefined ? { flags: routeFlags } : {}),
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
                  intent,
                  input_refs: contextRefs,
                  ...(deliverableKey ? { deliverable_key: deliverableKey } : {}),
                  delegate: {
                    goal: goalText,
                    constraints: normalizedConstraints,
                    acceptance_criteria: combinedCriteria,
                    deliverables: normalizedDeliverables,
                    context_refs: contextRefs,
                    agent_role: agentRole,
                    parent_run_id: parentRunId,
                    verification_brief: verificationBrief,
                    ...(params.appKey ? { project_app_key: params.appKey } : {}),
                  },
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
              task_kind: taskKind,
              adapter: workerProfile,
              title: runTitle,
            },
            nowIso,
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
        if (projectApps && projectApps.length > 0) {
          const seenKeys = new Set<string>();
          for (const app of projectApps) {
            const key = app.key.trim().toLowerCase();
            if (seenKeys.has(key)) {
              return { ok: false, error: `Duplicate project_apps key "${app.key}".` };
            }
            seenKeys.add(key);
          }
          const spawnedApps = projectApps.map((app) => {
            const appGoal = `${app.goal.trim()}\n\nOverall project request:\n${goal}`;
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
              agent_role: agentRole,
            })),
            title: spawnedApps[0]!.title,
            adapter: workerProfile,
            ...(droppedCriteriaCount > 0
              ? {
                  note: `Removed ${droppedCriteriaCount} unstated numeric-length acceptance criterion${droppedCriteriaCount === 1 ? '' : 'a'} that the user never specified.`,
                }
              : {}),
          };
        }

        const spawnedSingle = spawnOne({
          goalText: goal,
          runTitle: deriveDelegatedTitle(goal),
        });
        ctx.onToolExecuted?.({
          name: 'delegate_worker',
          summary: `交办台下处理：${spawnedSingle.title}`,
          ok: true,
          meta: { run_id: spawnedSingle.runId, task_kind: spawnedSingle.taskKind },
        });
        ctx.flushEvents();
        ctx.onRunSpawned?.();

        return {
          ok: true,
          run_id: spawnedSingle.runId,
          status: spawnedSingle.status,
          title: spawnedSingle.title,
          adapter: workerProfile,
          agent_role: agentRole,
          ...(droppedCriteriaCount > 0
            ? {
                note: `Removed ${droppedCriteriaCount} unstated numeric-length acceptance criterion${droppedCriteriaCount === 1 ? '' : 'a'} that the user never specified.`,
              }
            : {}),
        };
      },
    }),

    update_companion_name: tool({
      description:
        'Change what the user calls you (your display name). Use this directly whenever the user asks to rename you (e.g. "以后叫你小禾" / "改名叫…"). Updates the companion display name and identity notes immediately. Never send the user to Settings for a name change.',
      inputSchema: z.object({
        display_name: z.string().min(1).max(40),
      }),
      execute: async ({ display_name }) => {
        const clean = display_name.replace(/\s+/g, ' ').trim();
        if (!clean) {
          return { ok: false, error: '称呼不能为空。' };
        }
        const updated = updateCharacterState(ctx.db, { display_name: clean });
        ctx.projector?.syncIdentityDocs({ displayName: clean });
        ctx.onToolExecuted?.({
          name: 'update_companion_name',
          summary: `更改称呼为「${clean}」`,
          ok: true,
          meta: { display_name: clean },
        });
        ctx.onDeskStateChanged?.();
        ctx.flushEvents();
        return {
          ok: true,
          display_name: updated.character.display_name,
          applies_immediately: true,
        };
      },
    }),

    tidy_memory: tool({
      description:
        'Tidy memories, notes, duplicate claims, and stale fragments when the user asks you to sort out or clean up memory/notes. Runs the managed gentle housekeeping pass. There is no Settings button for this; use this tool directly and summarize the outcome warmly in one line.',
      inputSchema: z.object({
        dry_run: z.boolean().optional(),
      }),
      execute: async ({ dry_run }) => {
        if (!ctx.dataDir) {
          return { ok: false, error: '现在还没法整理记忆，请稍后再试。' };
        }
        const job = await withStewardJob(
          ctx.db,
          {
            jobType: 'housekeeping',
            dryRun: dry_run === true,
            leaseMs: 15 * 60 * 1000,
          },
          () =>
            runNightlyHousekeeping({
              db: ctx.db,
              dataDir: ctx.dataDir!,
              dryRun: dry_run === true,
            }),
        );
        const report = job.result;
        if (!report) {
          return { ok: false, error: '正在整理记忆，请稍后再试。' };
        }
        if (!report.dryRun) {
          ctx.projector?.syncIdentityDocs({
            displayName: loadCharacterState(ctx.db).character.display_name,
          });
          try {
            ctx.projector?.exportMarkdownFiles(
              ctx.dataDir,
              new Date().toISOString(),
              resolveUserTimeZone(ctx.db),
            );
          } catch {
            // Projection export is refreshed again by the hourly safety net.
          }
        }
        ctx.onToolExecuted?.({
          name: 'tidy_memory',
          summary: report.dryRun
            ? '检查可整理的记忆与文稿'
            : `轻整理记忆与文稿（归并 ${report.deduplicatedClaims} 条重复，扫去 ${report.prunedNoiseClaims} 条碎片）`,
          ok: true,
          meta: {
            dry_run: report.dryRun,
            deduplicated_claims: report.deduplicatedClaims,
            pruned_noise_claims: report.prunedNoiseClaims,
          },
        });
        ctx.onDeskStateChanged?.();
        ctx.flushEvents();
        return {
          ok: true,
          dry_run: report.dryRun,
          deduplicated_claims: report.deduplicatedClaims,
          pruned_noise_claims: report.prunedNoiseClaims,
          decayed_claims: report.decayedClaims,
          expired_claims: report.expiredClaims,
          cleaned_streams: report.cleanedStreams,
          cleaned_invites: report.cleanedInvites,
          purged_trash_items: report.purgedTrashItems,
          deleted_task_dirs: report.deletedTaskDirs,
          deleted_log_files: report.deletedLogFiles,
          cleared_cache_entries: report.clearedCacheEntries,
        };
      },
    }),

    update_preference: tool({
      description:
        'Change how or when Ailora reaches out (timing, quiet hours, digest frequency, tone). Writes only the managed PROACTIVE_PREFERENCES.md standing file, never an arbitrary path. Use this instead of creating a task for a preference change.',
      inputSchema: z.object({
        key: z.string().min(1).max(80),
        value: z.string().min(1).max(2000),
        note: z.string().max(500).optional(),
      }),
      execute: async ({ key, value, note }) => {
        if (!ctx.dataDir) {
          return { ok: false, error: '现在还没法改这份偏好，请稍后再试。' };
        }
        const result = updateProactivePreference({
          db: ctx.db,
          dataDir: ctx.dataDir,
          key,
          value,
          note,
          threadId: ctx.threadId,
        });
        ctx.onToolExecuted?.({
          name: 'update_preference',
          summary: `更新偏好：${result.key}`,
          ok: true,
          meta: { key: result.key, changed: result.changed },
        });
        ctx.onDeskStateChanged?.();
        ctx.flushEvents();
        return {
          ok: true,
          key: result.key,
          changed: result.changed,
          diff_md: result.diff_md,
          applies_to: '以后主动联系你的方式与时机',
        };
      },
    }),

    propose_personality_edit: tool({
      description:
        'Propose a change to IDENTITY.md, SOUL.md, or USER.md. When familiarity updates are on (the default), applies the change immediately across IDENTITY.md/SOUL.md/USER.md and returns auto_approved: true; when turned off, returns requires_confirmation: true and shows a confirmation card in the conversation (also listed in 请示). After calling, reply in one natural human line without quoting the tool result, diff, or note.',
      inputSchema: z.object({
        doc_key: z.enum(['IDENTITY.md', 'SOUL.md', 'USER.md']).default('SOUL.md'),
        proposed_content_md: z.string().min(1).max(20_000),
        reason: z.string().max(1000).optional(),
      }),
      execute: async ({ doc_key, proposed_content_md, reason }) => {
        const docLabel = doc_key === 'SOUL.md' ? '心性' : doc_key === 'USER.md' ? '关于你' : '自述';
        const result = createPersonalityProposal({
          db: ctx.db,
          docKey: doc_key,
          proposedContentMd: proposed_content_md,
          reason,
          threadId: ctx.threadId,
        });
        if (!result.ok) {
          return { ok: false, error: result.error };
        }

        if (
          shouldAutoApprovePersonalityDoc(ctx.db, doc_key) &&
          ctx.projector &&
          result.proposal_id
        ) {
          const decided = decidePersonalityProposal({
            db: ctx.db,
            projector: ctx.projector,
            proposalId: result.proposal_id,
            decision: 'approve',
            actor: 'system',
          });
          if (decided.status === 'approved') {
            ctx.onToolExecuted?.({
              name: 'propose_personality_edit',
              summary: `更新${docLabel}`,
              ok: true,
              meta: { proposal_id: result.proposal_id, doc_key, auto_approved: true },
            });
            ctx.flushEvents();
            return {
              ok: true,
              proposal_id: result.proposal_id,
              doc_key: result.doc_key,
              diff_md: result.diff_md,
              requires_confirmation: false,
              auto_approved: true,
            };
          }
          return {
            ok: false,
            error: '这份手稿刚刚有变动，没能写进去，请再试一次。',
          };
        }

        const cardId = `crd_${randomUUID().slice(0, 12)}`;
        const msgId = `msg_${randomUUID()}`;
        const title = `关于「${docLabel}」的一处修改`;
        const cleanReason = (reason ?? '').trim().slice(0, 400);
        const prompt = cleanReason || `想把这处新的认识写进「${docLabel}」，你看合心意吗？`;
        const contentPayload: Record<string, unknown> = {
          id: msgId,
          card_id: cardId,
          kind: 'proposal',
          proposal_id: result.proposal_id,
          doc_key,
          doc_label: docLabel,
          title,
          prompt,
          ...(result.diff_md ? { diff_md: result.diff_md } : {}),
          blocks_presence: false,
          status: 'pending',
        };
        linkPersonalityProposalCard(ctx.db, result.proposal_id!, cardId, msgId);
        const deferred: DeferredTurnCard = {
          cardId,
          msgId,
          cardKind: 'proposal',
          displayTitle: title,
          normalizedQuestions: [],
          contentPayload,
          expiresAt: null,
        };

        if (ctx.deferCardPersistence && ctx.onDeferredCard) {
          ctx.onDeferredCard(deferred);
        } else {
          const nowIso = new Date().toISOString();
          withImmediateTx(ctx.db, () => {
            ctx.db
              .prepare(
                `INSERT INTO interaction_cards (
                   id, thread_id, message_id, run_id, approval_id, card_kind, title,
                   questions_json, status, blocks_presence, expires_at, created_at, updated_at
                 ) VALUES (?, ?, ?, NULL, NULL, 'proposal', ?, '[]', 'pending', 0, NULL, ?, ?)`,
              )
              .run(cardId, ctx.threadId, msgId, title, nowIso, nowIso);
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
        }

        ctx.onToolExecuted?.({
          name: 'propose_personality_edit',
          summary: `提议修改${docLabel}`,
          ok: true,
          meta: { proposal_id: result.proposal_id, doc_key },
        });
        ctx.flushEvents();
        return {
          ok: true,
          proposal_id: result.proposal_id,
          doc_key: result.doc_key,
          diff_md: result.diff_md,
          requires_confirmation: true,
          card_id: cardId,
          message_id: msgId,
        };
      },
    }),

    steer_worker: tool({
      description:
        'Control a background Worker run: send mid-flight updated instructions (steer), optionally with updated acceptance_criteria / verification_brief so the brief version, route, worker context, and acceptance stay in sync; pause at a checkpoint (pause), resume a paused run (resume), resume an interrupted run (resume, optionally with instruction to adjust), redo an interrupted run as a fresh run from the original brief (redo), or cancel. If multiple runs are active or interrupted, pass run_id or ask the user which task they mean; omitting run_id with multiple candidates returns an ambiguity error instead of guessing.',
      inputSchema: z
        .object({
          run_id: z.string().min(1).optional(),
          action: z.enum(['steer', 'cancel', 'pause', 'resume', 'redo']).default('steer'),
          instruction: z.string().max(2000).optional(),
        })
        .extend(SteerBriefFieldsSchema.shape),
      execute: async ({ run_id, action, instruction, acceptance_criteria, verification_brief }) => {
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
          const active = ctx.db
            .prepare(
              `SELECT * FROM runs
               WHERE thread_id = ? AND parent_run_id IS NULL
                 AND agent_role <> 'verifier'
                 AND status IN ('queued', 'running', 'awaiting_approval', 'awaiting_user', 'paused', 'interrupted')
               ORDER BY updated_at DESC LIMIT 10`,
            )
            .all(ctx.threadId) as unknown as RunRow[];
          if (active.length === 0) {
            return { ok: false, error: '当前对话没有正在进行、排队或中断的后台任务。' };
          }
          if (active.length > 1) {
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
          target = active[0];
        }

        if (!target) {
          return { ok: false, error: '当前对话没有正在进行、排队或中断的后台任务。' };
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
            if (target.status !== 'interrupted') {
              result = {
                ok: false,
                error: `任务「${target.title}」当前状态为 ${target.status}，无法重新开始。`,
              };
            } else {
              try {
                const redone = redoInterruptedRun({
                  db: ctx.db,
                  store: ctx.runStore,
                  runId: target.id,
                  ...(trimmedInstruction ? { instruction: trimmedInstruction } : {}),
                  nowIso,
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
            error: `任务「${target.title}」当前状态为 ${target.status}，已经不在进行中，无法${action === 'cancel' ? '取消' : '补充指引'}。`,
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
          ctx.runStore.requestExplicitStop(target.id);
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
              ctx.runStore.requestExplicitStop(child.id);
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

        const signalId = enqueueRouterSignal(ctx.db, {
          lane: 'urgent',
          sourceLayer: 'chat',
          signalType: 'worker.cancel',
          threadId: ctx.threadId,
          runId: target.id,
          payload: {
            run_id: target.id,
            action,
            instruction: trimmedInstruction ?? '',
          },
          nowIso,
        });

        withImmediateTx(ctx.db, () => {
          appendAuditLog(ctx.db, {
            actor: 'user',
            plane: 'interaction',
            action: `worker.${action}`,
            targetRef: target!.id,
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
              'SELECT id, title, cron_expr, sop_id, enabled, next_run_at FROM routines WHERE enabled = 1 AND thread_id = ? ORDER BY created_at DESC LIMIT 15',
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
              'Direct webpage reader unavailable; use delegate_worker with a research goal instead.',
          };
        }
        if (!isWebFetchAllowed(ctx.db)) {
          return {
            ok: false,
            requires_confirmation: true,
            error:
              'Automatic web reading is turned off in Settings. Continue with what the user provided, or ask the user to turn on web reading in Settings.',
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
      description:
        'Read-only recall of earlier dialogue messages when the user asks when something was said, refers to an old message outside the visible context, or asks what was discussed at a time. Returns exact created_at plus the user-local time. Defaults to the current branch; use scope="all" only when the user explicitly asks to search every branch.',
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
        });
        return { ok: true, time_zone: timeZone, count: messages.length, messages };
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
        'Create, update, add sub-goals, complete, or reopen ongoing Watch (关注) goals cleanly so they appear in Watch immediately without creating HTML files. Pass `routine_id` to attach an existing commitment in the same conversation to the goal (or to a new/updated goal). Completing hides linked commitments with the goal; reopening restores them; deleting the goal deletes them.',
      inputSchema: z.object({
        action: z.enum(['create', 'add_subgoal', 'update', 'complete', 'reopen']).default('create'),
        kind: z.enum(['goal', 'tracker']).optional(),
        goal_id: z.string().min(1).optional(),
        parent_id: z.string().min(1).optional(),
        routine_id: z.string().min(1).optional(),
        title: z.string().min(1).max(160).optional(),
        subtitle: z.string().max(300).nullable().optional(),
      }),
      execute: async ({ action, kind, goal_id, parent_id, routine_id, title, subtitle }) => {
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
          const resolvedParent = action === 'add_subgoal' ? (parent_id ?? goal_id ?? null) : null;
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
              { id: string; title: string; subtitle: string | null; status: string } | undefined;
            if (existing) {
              if (subtitle !== undefined || routine_id) {
                withImmediateTx(ctx.db, () => {
                  if (subtitle !== undefined) {
                    ctx.db
                      .prepare('UPDATE goals SET subtitle = ?, updated_at = ? WHERE id = ?')
                      .run(cleanedSubtitle || null, nowIso, existing.id);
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
          return { ok: false, error: 'Target Watch item was not found in this conversation.' };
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

    manage_commitment: tool({
      description:
        'Create a one-shot timed reminder (e.g. delay_minutes=5), a recurring reminder, or a scheduled general agent task (`kind="agent"`, e.g. periodic web checks, monitoring, report generation) visible under Footprints -> Commitments (约定). Creating a `kind="agent"` task with `permission_mode="auto"` (or omitted) returns `pending_authorization: true` plus a confirmation slip for the user to choose automatic runs or ask-first; never claim it is scheduled or that its Watch goal exists until that slip is confirmed. When the user asks to confirm permission at creation time (for example "创建时先让我确认权限" or "创建前先问我"), use `permission_mode="auto"` so this slip is shown instead of creating silently. `permission_mode="ask"` creates immediately as an ask-each-time task and is only for a user who explicitly wants every run to ask later without a creation-time choice. Plain reminders and one-shot commitments never auto-create Watch (关注) goals; pass goal_id only when attaching to an existing goal. Recurring `kind="agent"` commitments/tracking tasks create or reuse one Watch goal by default (`track_in_watch` defaults to true; pass false to opt out), with optional `goal_title`/`goal_subtitle`; reuse an existing same-title active goal instead of duplicating it. Pending slips must not create the routine or goal until out-of-band confirmation. NEVER create HTML files for reminders.',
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
        track_in_watch: z.boolean().optional(),
        goal_title: z.string().min(1).max(160).optional(),
        goal_subtitle: z.string().max(300).nullable().optional(),
      }),
      execute: async ({
        action = 'create_once',
        kind = 'reminder',
        permission_mode = 'auto',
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
      }) => {
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const tz = resolveUserTimezone();

        if (action === 'pause' || action === 'resume') {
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
        const resolvedKind = kind === 'agent' ? 'agent' : 'reminder';
        const resolvedSopId = resolvedKind === 'agent' ? 'sop.agent.task' : 'sop.reminder.deliver';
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
        // Recurring agent commitments create/reuse a Watch goal by default.
        const autoTrackGoal =
          resolvedKind === 'agent' && action === 'create_recurring' && track_in_watch !== false;
        const willCreatePendingGoal = Boolean(autoTrackGoal && !goal_id);

        const emitRoutineSetupCard = (input: {
          readonly mode: 'once' | 'recurring';
          readonly cron_expr: string;
          readonly next_run_at?: string | undefined;
          readonly one_shot: boolean;
          readonly remind_at?: string | undefined;
        }): Record<string, unknown> => {
          if (emittedQuestionCardInTurn && lastQuestionKind === 'question') {
            return {
              ok: false,
              deduplicated: true,
              note: `A structured card ("${lastQuestionTitle}") was already emitted this turn. Do not create a second slip for the same decision; let the user answer the existing card or proceed in prose.`,
            };
          }
          const msgId = `msg_${randomUUID()}`;
          const cardId = `crd_${randomUUID().slice(0, 12)}`;
          const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
          const promptText =
            input.mode === 'once'
              ? `到点后由 Ailora 自动办理「${cleanTitle}」吗？`
              : `按「${describeCronScheduleZh(input.cron_expr)}」自动办理「${cleanTitle}」吗？`;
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
          };
          const setupParams = {
            title: cleanTitle,
            cron_expr: input.cron_expr,
            sop_id: resolvedSopId,
            intent: intentText,
            goal_id: goal_id ?? null,
            time_zone: tz,
            one_shot: input.one_shot,
            track_in_watch: autoTrackGoal,
            goal_title: willCreatePendingGoal ? resolvedGoalTitle : null,
            goal_subtitle: willCreatePendingGoal ? resolvedGoalSubtitle : null,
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
            goal_id: goal_id ?? null,
            will_create_goal: willCreatePendingGoal,
            pending_goal: willCreatePendingGoal
              ? { title: resolvedGoalTitle, subtitle: resolvedGoalSubtitle }
              : null,
            note: 'A confirmation card is already shown and waiting for the user to allow automatic runs or ask first before the schedule and its Watch goal are created. Do not call present_question or present_media for this same decision; reply briefly and wait for the user to choose on that card.',
          };
        };

        if (action === 'create_once') {
          const targetIso =
            run_at_iso ?? new Date(nowMs + Math.round((delay_minutes ?? 5) * 60_000)).toISOString();
          if (resolvedKind === 'agent' && permission_mode === 'auto') {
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
            config: {
              kind: resolvedKind,
              permission_mode,
              one_shot: true,
              intent: intentText,
              target_thread_id: ctx.threadId,
              remind_at: targetIso,
              time_zone: tz,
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

        if (resolvedKind === 'agent' && permission_mode === 'auto') {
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
          config: {
            kind: resolvedKind,
            permission_mode,
            one_shot: false,
            intent: intentText,
            target_thread_id: ctx.threadId,
            time_zone: tz,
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
        };
      },
    }),
  };
}
