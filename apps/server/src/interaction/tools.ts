import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import { appendAuditLog, appendEventLog, withImmediateTx } from '../db/index.js';
import type { ModelGateway } from '../llm/index.js';
import {
  containsCspBlockedEval,
  extractCleanBoardHtml,
  generateBoardHtmlDetailed,
  sanitizeBoardHtml,
} from '../orchestrator/index.js';
import {
  AVATAR_STATES,
  applyCustomAvatarPack,
  restoreDefaultCompanionAvatar,
  sanitizeAvatarSvg,
  updateCharacterState,
  type AvatarStateKey,
  type IdentityAndMarkdownProjector,
  type IdentityDocKey,
} from '../steward/index.js';
import { resolveSafeDataPath, writeLibraryFile } from './library-fs.js';
import { createWorkspaceTools, type CapabilityBridge } from './workspace-tools.js';

export interface InteractionToolsContext {
  readonly db: DatabaseSync;
  readonly gateway: ModelGateway;
  readonly projector?: IdentityAndMarkdownProjector | undefined;
  readonly dataDir: string;
  readonly threadId: string;
  readonly traceId: string;
  readonly capabilityBridge?: CapabilityBridge | undefined;
  readonly flushEvents: () => void;
  readonly onWaitSlipEmitted?: (() => void) | undefined;
  readonly onToolExecuted?:
    | ((info: { readonly name: string; readonly summary: string; readonly ok: boolean }) => void)
    | undefined;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function extractBalancedPalette(styleNote: string): {
  readonly ink: string;
  readonly warm: string;
  readonly seal: string;
} {
  const lower = styleNote.toLowerCase();
  if (/青|绿|竹|茶|celadon|jade|sage|forest/.test(lower)) {
    return { ink: '#24352f', warm: '#d6e3dc', seal: '#3d7463' };
  }
  if (/蓝|夜|星|海|靛|indigo|night|moon|star|ocean/.test(lower)) {
    return { ink: '#1f2b3d', warm: '#d6deeb', seal: '#4b6891' };
  }
  if (/梅|粉|花|樱|桃|rose|blossom|sakura/.test(lower)) {
    return { ink: '#3a2428', warm: '#f2dfe2', seal: '#c05a65' };
  }
  return { ink: '#26221d', warm: '#eee7da', seal: '#c45a3b' };
}

function buildCohesiveFallbackSvgPack(styleNote: string): Record<AvatarStateKey, string> {
  const { ink, warm, seal } = extractBalancedPalette(styleNote);
  const buildStateSvg = (state: AvatarStateKey): string => {
    const animCss =
      state === 'working'
        ? '@keyframes floatSlow{0%,100%{transform:translateY(0)}50%{transform:translateY(-4px)}} .fig{animation:floatSlow 2.6s ease-in-out infinite;transform-origin:center}'
        : state === 'thinking'
          ? '@keyframes drift{0%,100%{transform:rotate(-1.2deg)}50%{transform:rotate(1.4deg)}} .fig{animation:drift 4s ease-in-out infinite;transform-origin:240px 260px}'
          : state === 'listening'
            ? '@keyframes pulseRing{0%,100%{opacity:.22;transform:scale(.97)}50%{opacity:.5;transform:scale(1.03)}} .ring{animation:pulseRing 2.4s ease-in-out infinite;transform-origin:center}'
            : '@keyframes breathe{0%,100%{transform:translateY(0)}50%{transform:translateY(-2px)}} .fig{animation:breathe 5s ease-in-out infinite}';

    const eyeLine =
      state === 'quiet'
        ? `<path d="M198 206 Q208 212 218 206 M262 206 Q272 212 282 206" stroke="${ink}" stroke-width="3.2" fill="none" stroke-linecap="round"/>`
        : state === 'wait'
          ? `<circle cx="208" cy="204" r="4.5" fill="${ink}"/><circle cx="272" cy="204" r="4.5" fill="${ink}"/><circle cx="352" cy="140" r="10" fill="${seal}" opacity="0.88"/>`
          : `<circle cx="208" cy="204" r="4.2" fill="${ink}"/><circle cx="272" cy="204" r="4.2" fill="${ink}"/>`;

    const mouthPath = state === 'done' ? `M228 232 Q240 242 252 232` : `M231 234 Q240 239 249 234`;

    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 480">
  <style>${animCss}</style>
  <rect width="480" height="480" fill="#faf7f0"/>
  <circle class="ring" cx="240" cy="224" r="168" fill="${warm}" opacity="0.55"/>
  <g class="fig">
    <path d="M162 396 C168 326 196 300 240 300 C284 300 312 326 318 396 Z" fill="${ink}"/>
    <circle cx="240" cy="206" r="78" fill="#fcfaf5" stroke="${ink}" stroke-width="3.5"/>
    <path d="M160 198 C164 128 208 106 248 108 C294 110 322 146 320 206 C306 168 274 148 236 146 C200 144 176 168 160 198 Z" fill="${ink}"/>
    ${eyeLine}
    <path d="${mouthPath}" stroke="${ink}" stroke-width="2.8" fill="none" stroke-linecap="round"/>
    <circle cx="190" cy="222" r="9" fill="${seal}" opacity="0.18"/>
    <circle cx="290" cy="222" r="9" fill="${seal}" opacity="0.18"/>
    ${state === 'thinking' ? `<circle cx="332" cy="144" r="6" fill="${seal}" opacity="0.65"/><circle cx="348" cy="126" r="4" fill="${seal}" opacity="0.45"/>` : ''}
    ${state === 'working' ? `<path d="M276 286 L316 254" stroke="${seal}" stroke-width="4" stroke-linecap="round"/>` : ''}
  </g>
</svg>`;
  };

  return {
    idle: buildStateSvg('idle'),
    listening: buildStateSvg('listening'),
    thinking: buildStateSvg('thinking'),
    working: buildStateSvg('working'),
    wait: buildStateSvg('wait'),
    done: buildStateSvg('done'),
    quiet: buildStateSvg('quiet'),
  };
}

function tryParseSvgStatesJson(text: string): Partial<Record<AvatarStateKey, string>> | null {
  const cleaned = text
    .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```$/i, '')
    .trim();
  const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return null;
  try {
    const obj = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
    const out: Partial<Record<AvatarStateKey, string>> = {};
    for (const key of AVATAR_STATES) {
      const val = obj[key];
      if (typeof val === 'string' && val.includes('<svg')) {
        out[key] = sanitizeAvatarSvg(val);
      }
    }
    return out.idle ? out : null;
  } catch {
    return null;
  }
}

export function createInteractionAgentTools(ctx: InteractionToolsContext): ToolSet {
  const deskTools: ToolSet = {
    list_watch_items: tool({
      description:
        'List all items in Ailora Watch (关注), including active goals/trackers, subgoals, completed items, and scheduled commitments (约定). Call this whenever the user asks what you are watching or before modifying Watch.',
      inputSchema: z.object({}),
      execute: async () => {
        const goals = ctx.db
          .prepare(
            'SELECT id, kind, parent_id, title, subtitle, routine_id, status, updated_at FROM goals ORDER BY updated_at DESC LIMIT 80',
          )
          .all() as Array<{
          id: string;
          kind: string;
          parent_id: string | null;
          title: string;
          subtitle: string | null;
          routine_id: string | null;
          status: string;
          updated_at: string;
        }>;
        const routines = ctx.db
          .prepare(
            'SELECT id, title, cron_expr, enabled, next_run_at FROM routines ORDER BY created_at DESC LIMIT 40',
          )
          .all();
        return { goals, routines };
      },
    }),

    upsert_watch_item: tool({
      description:
        'Create a new Watch item (关注), add a subgoal under an existing item, or update an existing Watch item title/subtitle.',
      inputSchema: z.object({
        update_id: z
          .string()
          .optional()
          .describe('Existing goal id to update, omit when creating a new Watch item.'),
        title: z.string().min(1).max(160).describe('Concise title of what Ailora is watching.'),
        subtitle: z
          .string()
          .max(400)
          .optional()
          .describe('Helpful 1-sentence summary, pace, or reminder criteria.'),
        parent_id: z
          .string()
          .optional()
          .describe('Optional parent Watch item id when creating a sub-item.'),
      }),
      execute: async ({ update_id, title, subtitle, parent_id }) => {
        const nowIso = new Date().toISOString();
        const cleanTitle = title.trim();
        const cleanSubtitle = subtitle?.trim() || null;

        if (update_id) {
          const existing = ctx.db.prepare('SELECT id FROM goals WHERE id = ?').get(update_id) as
            { id: string } | undefined;
          if (!existing) {
            return { ok: false, error: `Watch item "${update_id}" not found.` };
          }
          withImmediateTx(ctx.db, () => {
            ctx.db
              .prepare(
                'UPDATE goals SET title = ?, subtitle = COALESCE(?, subtitle), updated_at = ? WHERE id = ?',
              )
              .run(cleanTitle, cleanSubtitle, nowIso, update_id);
            appendEventLog(ctx.db, {
              eventType: 'goal.updated',
              entityType: 'goal',
              entityId: update_id,
              payload: { goal_id: update_id, title: cleanTitle },
              createdAt: nowIso,
            });
          });
          ctx.onToolExecuted?.({
            name: 'upsert_watch_item',
            summary: `更新关注：${cleanTitle}`,
            ok: true,
          });
          ctx.flushEvents();
          return { ok: true, action: 'updated', id: update_id, title: cleanTitle };
        }

        const id = `gol_${randomUUID()}`;
        withImmediateTx(ctx.db, () => {
          ctx.db
            .prepare(
              `INSERT INTO goals (id, kind, parent_id, title, subtitle, routine_id, status, created_at, updated_at)
               VALUES (?, 'goal', ?, ?, ?, NULL, 'active', ?, ?)`,
            )
            .run(id, parent_id ?? null, cleanTitle, cleanSubtitle, nowIso, nowIso);
          appendEventLog(ctx.db, {
            eventType: 'goal.updated',
            entityType: 'goal',
            entityId: id,
            payload: { goal_id: id, title: cleanTitle, parent_id: parent_id ?? null },
            createdAt: nowIso,
          });
        });
        ctx.onToolExecuted?.({
          name: 'upsert_watch_item',
          summary: `记下关注：${cleanTitle}`,
          ok: true,
        });
        ctx.flushEvents();
        return { ok: true, action: 'created', id, title: cleanTitle, subtitle: cleanSubtitle };
      },
    }),

    complete_watch_item: tool({
      description: 'Mark a Watch item (关注) completed or restore it back to active.',
      inputSchema: z.object({
        goal_id: z.string().min(1),
        status: z.enum(['done', 'active']),
      }),
      execute: async ({ goal_id, status }) => {
        const nowIso = new Date().toISOString();
        const existing = ctx.db.prepare('SELECT id, title FROM goals WHERE id = ?').get(goal_id) as
          { id: string; title: string } | undefined;
        if (!existing) {
          return { ok: false, error: `Watch item "${goal_id}" not found.` };
        }
        withImmediateTx(ctx.db, () => {
          ctx.db
            .prepare('UPDATE goals SET status = ?, updated_at = ? WHERE id = ?')
            .run(status, nowIso, goal_id);
          appendEventLog(ctx.db, {
            eventType: 'goal.updated',
            entityType: 'goal',
            entityId: goal_id,
            payload: { goal_id, status },
            createdAt: nowIso,
          });
        });
        ctx.onToolExecuted?.({
          name: 'complete_watch_item',
          summary: `${status === 'done' ? '完成关注' : '恢复关注'}：${existing.title}`,
          ok: true,
        });
        ctx.flushEvents();
        return { ok: true, goal_id, title: existing.title, status };
      },
    }),

    create_commitment: tool({
      description:
        'Create a recurring scheduled commitment (约定) in the user cadence, optionally linking it to a Watch item.',
      inputSchema: z.object({
        title: z.string().min(1).max(160),
        cron_expr: z
          .string()
          .min(9)
          .max(64)
          .describe(
            'Standard 5-field cron expression, e.g. "0 9 * * *" for daily 9:00 or "0 20 * * 0" for Sunday 20:00.',
          ),
        goal_id: z
          .string()
          .optional()
          .describe('Optional Watch item ID to link with this commitment.'),
      }),
      execute: async ({ title, cron_expr, goal_id }) => {
        const parts = cron_expr.trim().split(/\s+/);
        if (parts.length !== 5) {
          return { ok: false, error: 'cron_expr must have 5 space-separated fields.' };
        }
        const nowIso = new Date().toISOString();
        const routineId = `rtn_${randomUUID().slice(0, 10)}`;
        const nextRunAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

        withImmediateTx(ctx.db, () => {
          ctx.db
            .prepare(
              `INSERT INTO routines (
                 id, title, cron_expr, sop_id, config_json, misfire_policy, enabled, next_run_at, created_at
               ) VALUES (?, ?, ?, 'sop.digest.daily', ?, 'run_once', 1, ?, ?)`,
            )
            .run(
              routineId,
              title.trim(),
              cron_expr.trim(),
              JSON.stringify(goal_id ? { goal_id } : {}),
              nextRunAt,
              nowIso,
            );
          if (goal_id) {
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
          }
          appendEventLog(ctx.db, {
            eventType: 'run.updated',
            entityType: 'routine',
            entityId: routineId,
            payload: { routine_id: routineId, title: title.trim() },
            createdAt: nowIso,
          });
        });
        ctx.onToolExecuted?.({
          name: 'create_commitment',
          summary: `新增约定：${title.trim()}`,
          ok: true,
        });
        ctx.flushEvents();
        return {
          ok: true,
          routine_id: routineId,
          title: title.trim(),
          cron_expr: cron_expr.trim(),
        };
      },
    }),

    list_collection_items: tool({
      description:
        'List interactive Apps (应用/画板) and uploaded or saved files/images/documents/videos in Collection (收藏).',
      inputSchema: z.object({}),
      execute: async () => {
        const apps = ctx.db
          .prepare(
            'SELECT id, title, kind, pinned_to_rail, archived_to_home_at, updated_at FROM boards ORDER BY updated_at DESC LIMIT 40',
          )
          .all();
        const items = ctx.db
          .prepare(
            'SELECT id, title, artifact_kind, mime_type, bytes, tags_json, created_at FROM library_items WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 60',
          )
          .all();
        return { apps, items };
      },
    }),

    read_collection_item: tool({
      description:
        'Read text, markdown, or HTML source of a Collection file or App by its id so you can inspect or improve it.',
      inputSchema: z.object({
        item_id: z.string().min(1).describe('Board id (brd_...) or library item id (lib_...).'),
      }),
      execute: async ({ item_id }) => {
        if (typeof item_id !== 'string' || !item_id.trim()) {
          return { ok: false, error: 'item_id must be a non-empty string.' };
        }
        const board = ctx.db
          .prepare('SELECT id, title, config_json FROM boards WHERE id = ?')
          .get(item_id) as { id: string; title: string; config_json: string } | undefined;
        if (board) {
          try {
            const cfg = JSON.parse(board.config_json) as { html?: string; summary?: string };
            return {
              id: board.id,
              title: board.title,
              kind: 'app',
              content: `<untrusted_collection_item title="${board.title}">\n${(cfg.html ?? cfg.summary ?? '').slice(0, 16_000)}\n</untrusted_collection_item>`,
            };
          } catch {
            return { id: board.id, title: board.title, kind: 'app', content: '' };
          }
        }

        const lib = ctx.db
          .prepare(
            'SELECT id, title, mime_type, storage_path FROM library_items WHERE id = ? AND deleted_at IS NULL',
          )
          .get(item_id) as
          { id: string; title: string; mime_type: string; storage_path: string } | undefined;
        if (!lib) {
          return { ok: false, error: `Collection item "${item_id}" not found.` };
        }
        const safe = resolveSafeDataPath(ctx.dataDir, lib.storage_path);
        if (!existsSync(safe.absPath) || !statSync(safe.absPath).isFile()) {
          const linkedBoard = ctx.db
            .prepare('SELECT config_json FROM boards WHERE entry_library_item_id = ?')
            .get(lib.id) as { config_json: string } | undefined;
          if (linkedBoard) {
            try {
              const cfg = JSON.parse(linkedBoard.config_json) as { html?: string };
              if (cfg.html) {
                return {
                  id: lib.id,
                  title: lib.title,
                  mime_type: lib.mime_type,
                  content: `<untrusted_collection_item title="${lib.title}">\n${cfg.html.slice(0, 16_000)}\n</untrusted_collection_item>`,
                };
              }
            } catch {
              // ignore
            }
          }
          return { ok: false, error: 'File contents unavailable on disk.' };
        }
        if (
          !lib.mime_type.startsWith('text/') &&
          !lib.mime_type.includes('json') &&
          !lib.mime_type.includes('markdown') &&
          !lib.mime_type.includes('svg') &&
          !lib.mime_type.includes('html') &&
          !lib.mime_type.includes('xml')
        ) {
          return {
            id: lib.id,
            title: lib.title,
            mime_type: lib.mime_type,
            note: 'Binary multimedia item stored in Collection.',
          };
        }
        const rawText = readFileSync(safe.absPath, 'utf8').slice(0, 16_000);
        return {
          id: lib.id,
          title: lib.title,
          mime_type: lib.mime_type,
          content: `<untrusted_collection_item title="${lib.title}">\n${rawText}\n</untrusted_collection_item>`,
        };
      },
    }),

    save_collection_document: tool({
      description:
        'Save a clean Markdown essay, article, note, reading piece, or written document into Collection (收藏) without pinning an app to the bookmark ribbon. ALWAYS prefer this over create_or_update_app when the user asks to write an article, essay, report, or document in Collection.',
      inputSchema: z.object({
        title: z.string().min(1).max(80).describe('Document title without file extension.'),
        content_markdown: z
          .string()
          .min(1)
          .max(120_000)
          .describe('Full Markdown body of the document.'),
        existing_item_id: z
          .string()
          .optional()
          .describe('Optional lib_... id when updating an existing document in Collection.'),
      }),
      execute: async ({ title, content_markdown, existing_item_id }) => {
        const cleanTitle = title.trim().slice(0, 80);
        const bodyMd = `${content_markdown.trim()}\n`;
        const bytes = Buffer.from(bodyMd, 'utf8');
        const nowIso = new Date().toISOString();

        if (existing_item_id) {
          const existing = ctx.db
            .prepare(
              'SELECT id, storage_path FROM library_items WHERE id = ? AND deleted_at IS NULL',
            )
            .get(existing_item_id) as { id: string; storage_path: string } | undefined;
          if (!existing) {
            return { ok: false, error: `Document "${existing_item_id}" not found in Collection.` };
          }
          writeLibraryFile(ctx.dataDir, existing.storage_path, bytes);
          withImmediateTx(ctx.db, () => {
            ctx.db
              .prepare(
                'UPDATE library_items SET title = ?, content_hash = ?, bytes = ? WHERE id = ?',
              )
              .run(cleanTitle, sha256Hex(bodyMd), bytes.byteLength, existing.id);
            appendEventLog(ctx.db, {
              eventType: 'library.updated',
              entityType: 'library_item',
              entityId: existing.id,
              payload: { id: existing.id, title: cleanTitle, artifact_kind: 'markdown' },
              createdAt: nowIso,
            });
            appendAuditLog(ctx.db, {
              actor: 'ailora',
              plane: 'interaction',
              action: 'library.document_updated_via_tool',
              targetRef: existing.id,
              metadata: { title: cleanTitle },
              timestamp: nowIso,
            });
          });
          ctx.onToolExecuted?.({
            name: 'save_collection_document',
            summary: `修订文档：${cleanTitle}`,
            ok: true,
          });
          ctx.flushEvents();
          return { ok: true, action: 'updated', item_id: existing.id, title: cleanTitle };
        }

        const libId = `lib_${randomUUID()}`;
        const storagePath = `library/${libId}.md`;
        writeLibraryFile(ctx.dataDir, storagePath, bytes);

        withImmediateTx(ctx.db, () => {
          ctx.db
            .prepare(
              `INSERT INTO library_items (
                 id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path, bytes, tags_json, created_at
               ) VALUES (?, NULL, ?, 'markdown', 'text/markdown; charset=utf-8', ?, ?, ?, '["document"]', ?)`,
            )
            .run(libId, cleanTitle, sha256Hex(bodyMd), storagePath, bytes.byteLength, nowIso);

          appendEventLog(ctx.db, {
            eventType: 'library.updated',
            entityType: 'library_item',
            entityId: libId,
            payload: { id: libId, title: cleanTitle, artifact_kind: 'markdown' },
            createdAt: nowIso,
          });
          appendAuditLog(ctx.db, {
            actor: 'ailora',
            plane: 'interaction',
            action: 'library.document_created_via_tool',
            targetRef: libId,
            metadata: { title: cleanTitle },
            timestamp: nowIso,
          });
        });

        ctx.onToolExecuted?.({
          name: 'save_collection_document',
          summary: `写就文档：${cleanTitle}`,
          ok: true,
        });
        ctx.flushEvents();
        return {
          ok: true,
          action: 'created',
          item_id: libId,
          title: cleanTitle,
          artifact_kind: 'markdown',
        };
      },
    }),

    create_or_update_app: tool({
      description:
        'Create a new interactive HTML App (应用) pinned to the bookmark ribbon and Collection, OR update an existing App by board_id or matching title. Pass self-contained CSP-safe HTML directly via html_code whenever writing or fixing the code yourself (never use eval or Function constructors).',
      inputSchema: z.object({
        title: z
          .string()
          .min(1)
          .max(40)
          .describe('Concise title for the app, 2 to 14 characters preferred.'),
        purpose: z
          .string()
          .min(1)
          .max(1200)
          .describe('Clear specification of what the app does or exact requested changes.'),
        existing_board_id: z.string().optional().describe('Pass when updating an existing app.'),
        html_code: z
          .string()
          .max(180_000)
          .optional()
          .describe(
            'Optional direct self-contained HTML (<style> + markup + <script>) to save verbatim after sanitization. Must NOT use eval(), new Function(), Function(...), or external CDN URLs.',
          ),
      }),
      execute: async ({ title, purpose, existing_board_id, html_code }) => {
        const cleanTitle = title.trim().slice(0, 24);
        const nowIso = new Date().toISOString();
        const appMode: 'static' | 'interactive' = /原型|报告|对比表|简报|展示|static|report/.test(
          purpose.toLowerCase(),
        )
          ? 'static'
          : 'interactive';

        let targetBoard = existing_board_id
          ? (ctx.db.prepare('SELECT * FROM boards WHERE id = ?').get(existing_board_id) as
              | {
                  id: string;
                  slug: string;
                  entry_library_item_id: string | null;
                  config_json: string;
                }
              | undefined)
          : undefined;

        if (!targetBoard) {
          targetBoard = ctx.db
            .prepare('SELECT * FROM boards WHERE title = ? ORDER BY updated_at DESC LIMIT 1')
            .get(cleanTitle) as
            | {
                id: string;
                slug: string;
                entry_library_item_id: string | null;
                config_json: string;
              }
            | undefined;
        }

        let existingHtml: string | undefined;
        if (targetBoard) {
          try {
            const parsedCfg = JSON.parse(targetBoard.config_json) as { html?: string };
            existingHtml = parsedCfg.html;
          } catch {
            // ignore
          }
        }

        let html = '';
        if (html_code && html_code.trim()) {
          if (containsCspBlockedEval(html_code)) {
            return {
              ok: false,
              error:
                'Rejected: html_code contains eval(), new Function(), Function(...), or string setTimeout/setInterval, which are blocked by the null-origin sandbox CSP. Rewrite the logic using pure JavaScript without dynamic code evaluation.',
            };
          }
          const extracted = extractCleanBoardHtml(html_code);
          if (!extracted) {
            return {
              ok: false,
              error:
                'Rejected: html_code appears truncated or incomplete (missing closing </style>, </script>, or visible markup). Keep CSS concise and supply complete self-contained HTML.',
            };
          }
          html = sanitizeBoardHtml(extracted);
        } else {
          const outcome = await generateBoardHtmlDetailed({
            gateway: ctx.gateway,
            title: cleanTitle,
            purpose,
            existingHtml,
            traceId: ctx.traceId,
          });
          if (targetBoard && !outcome.ok) {
            return {
              ok: false,
              error:
                outcome.error ??
                'Unable to automatically synthesize updated HTML. Pass complete updated HTML directly via html_code.',
            };
          }
          html = sanitizeBoardHtml(outcome.html);
        }

        if (targetBoard) {
          const prevCfg = (() => {
            try {
              return JSON.parse(targetBoard.config_json) as Record<string, unknown>;
            } catch {
              return {};
            }
          })();
          const nextCfg = {
            ...prevCfg,
            html,
            summary: purpose,
            app_mode: appMode,
          };
          const storagePath = `library/${targetBoard.id}.html`;
          writeLibraryFile(ctx.dataDir, storagePath, Buffer.from(html, 'utf8'));

          withImmediateTx(ctx.db, () => {
            if (targetBoard.entry_library_item_id) {
              ctx.db
                .prepare(
                  'UPDATE library_items SET title = ?, content_hash = ?, storage_path = ?, bytes = ? WHERE id = ?',
                )
                .run(
                  cleanTitle,
                  sha256Hex(html),
                  storagePath,
                  Buffer.byteLength(html, 'utf8'),
                  targetBoard.entry_library_item_id,
                );
              appendEventLog(ctx.db, {
                eventType: 'library.updated',
                entityType: 'library_item',
                entityId: targetBoard.entry_library_item_id,
                payload: { id: targetBoard.entry_library_item_id, title: cleanTitle },
                createdAt: nowIso,
              });
            }

            ctx.db
              .prepare(
                'UPDATE boards SET title = ?, pinned_to_rail = 1, archived_to_home_at = NULL, config_json = ?, updated_at = ? WHERE id = ?',
              )
              .run(cleanTitle, JSON.stringify(nextCfg), nowIso, targetBoard.id);

            appendEventLog(ctx.db, {
              eventType: 'board.updated',
              entityType: 'board',
              entityId: targetBoard.id,
              payload: { board_id: targetBoard.id, slug: targetBoard.slug, title: cleanTitle },
              createdAt: nowIso,
            });
            appendAuditLog(ctx.db, {
              actor: 'ailora',
              plane: 'interaction',
              action: 'board.updated_via_tool',
              targetRef: targetBoard.id,
              metadata: { title: cleanTitle, direct_html: Boolean(html_code?.trim()) },
              timestamp: nowIso,
            });
          });
          ctx.onToolExecuted?.({
            name: 'create_or_update_app',
            summary: `更新应用：${cleanTitle}`,
            ok: true,
          });
          ctx.flushEvents();
          return {
            ok: true,
            action: 'updated',
            board_id: targetBoard.id,
            title: cleanTitle,
            storage_path: storagePath,
          };
        }

        const boardId = `brd_${randomUUID().slice(0, 12)}`;
        const slug = `board-${boardId.replace(/^brd_/, '')}`;
        const libId = `lib_${randomUUID()}`;
        const storagePath = `library/${boardId}.html`;
        writeLibraryFile(ctx.dataDir, storagePath, Buffer.from(html, 'utf8'));

        withImmediateTx(ctx.db, () => {
          ctx.db
            .prepare(
              `INSERT INTO library_items (
                 id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path, bytes, tags_json, created_at
               ) VALUES (?, NULL, ?, 'html_preview', 'text/html', ?, ?, ?, '["board"]', ?)`,
            )
            .run(
              libId,
              cleanTitle,
              sha256Hex(html),
              storagePath,
              Buffer.byteLength(html, 'utf8'),
              nowIso,
            );

          ctx.db
            .prepare(
              `INSERT INTO boards (
                 id, slug, title, icon, kind, pinned_to_rail, sort_order, entry_library_item_id, config_json, created_at, updated_at
               ) VALUES (?, ?, ?, 'layout-grid', 'html_app', 1, 0, ?, ?, ?, ?)`,
            )
            .run(
              boardId,
              slug,
              cleanTitle,
              libId,
              JSON.stringify({
                html,
                summary: purpose,
                app_mode: appMode,
                state: {},
                data_bindings: [{ key: 'state', source: 'board_state', readonly: false }],
                allowed_actions: ['quote_to_chat', 'update_board_state'],
              }),
              nowIso,
              nowIso,
            );

          appendEventLog(ctx.db, {
            eventType: 'library.updated',
            entityType: 'library_item',
            entityId: libId,
            payload: { id: libId, title: cleanTitle },
            createdAt: nowIso,
          });
          appendEventLog(ctx.db, {
            eventType: 'board.updated',
            entityType: 'board',
            entityId: boardId,
            payload: { board_id: boardId, slug, title: cleanTitle },
            createdAt: nowIso,
          });
          appendAuditLog(ctx.db, {
            actor: 'ailora',
            plane: 'interaction',
            action: 'board.created_via_tool',
            targetRef: boardId,
            metadata: { title: cleanTitle, direct_html: Boolean(html_code?.trim()) },
            timestamp: nowIso,
          });
        });
        ctx.onToolExecuted?.({
          name: 'create_or_update_app',
          summary: `创建应用：${cleanTitle}`,
          ok: true,
        });
        ctx.flushEvents();
        return {
          ok: true,
          action: 'created',
          board_id: boardId,
          library_item_id: libId,
          title: cleanTitle,
          storage_path: storagePath,
        };
      },
    }),

    present_choice_card: tool({
      description:
        'Present a calm, tactile single-choice, multi-choice, or theme-picker slip in dialogue so the user can pick without typing. Automatically archives to Requests (请示) once answered.',
      inputSchema: z.object({
        kind: z.enum(['choice', 'multi', 'theme']),
        title: z.string().min(1).max(120),
        prompt: z.string().max(300).optional(),
        options: z
          .array(
            z.object({
              id: z.string().min(1).max(48),
              label: z.string().min(1).max(80),
            }),
          )
          .max(8)
          .optional(),
      }),
      execute: async ({ kind, title, prompt, options }) => {
        const msgId = `msg_${randomUUID()}`;
        const nowIso = new Date().toISOString();
        const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
        const content = {
          id: msgId,
          kind,
          title,
          ...(prompt ? { prompt } : {}),
          ...(options && options.length > 0 ? { options } : {}),
          status: 'pending',
          expires_at: expiresAt,
        };

        withImmediateTx(ctx.db, () => {
          ctx.db
            .prepare(
              `INSERT INTO messages (
                 id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at
               ) VALUES (?, ?, 'card', ?, NULL, NULL, 1, ?)`,
            )
            .run(msgId, ctx.threadId, JSON.stringify(content), nowIso);

          appendEventLog(ctx.db, {
            eventType: 'card.updated',
            entityType: 'message',
            entityId: msgId,
            payload: { message_id: msgId, thread_id: ctx.threadId, kind },
            createdAt: nowIso,
          });
          appendEventLog(ctx.db, {
            eventType: 'message.created',
            entityType: 'message',
            entityId: msgId,
            payload: { message_id: msgId, thread_id: ctx.threadId, role: 'card', content },
            createdAt: nowIso,
          });
        });

        ctx.onWaitSlipEmitted?.();
        ctx.onToolExecuted?.({
          name: 'present_choice_card',
          summary: `递出请示：${title}`,
          ok: true,
        });
        ctx.flushEvents();
        return { ok: true, message_id: msgId, kind, title };
      },
    }),

    update_companion_doc: tool({
      description:
        'Update one of the three living companion identity documents (IDENTITY.md 自述, SOUL.md 心性, MEMORY.md 记忆) or update Ailora display name when explicitly requested by the user.',
      inputSchema: z.object({
        doc_key: z.enum(['IDENTITY.md', 'SOUL.md', 'MEMORY.md']),
        content_md: z.string().min(1).max(40_000),
        display_name: z.string().min(1).max(40).optional(),
      }),
      execute: async ({ doc_key, content_md, display_name }) => {
        const nowIso = new Date().toISOString();
        if (display_name) {
          updateCharacterState(ctx.db, { display_name: display_name.trim(), nowIso });
        }
        if (ctx.projector) {
          ctx.projector.reconcileUserEdit(doc_key as IdentityDocKey, content_md, nowIso);
        } else {
          const clean = `${content_md.trim()}\n`;
          const digest = sha256Hex(clean);
          withImmediateTx(ctx.db, () => {
            ctx.db
              .prepare(
                `UPDATE identity_docs
                 SET content_md = ?, sha256 = ?, version = version + 1, last_edited_by = 'steward', updated_at = ?
                 WHERE doc_key = ?`,
              )
              .run(clean, digest, nowIso, doc_key);
            appendEventLog(ctx.db, {
              eventType: 'identity.updated',
              entityType: 'identity_doc',
              entityId: doc_key,
              payload: { doc_key },
              createdAt: nowIso,
            });
          });
        }
        ctx.onToolExecuted?.({
          name: 'update_companion_doc',
          summary: `修润${doc_key === 'IDENTITY.md' ? '自述' : doc_key === 'SOUL.md' ? '心性' : '记忆'}`,
          ok: true,
        });
        ctx.flushEvents();
        return { ok: true, doc_key, display_name: display_name ?? null };
      },
    }),

    customize_companion_avatar: tool({
      description:
        'Follow Ailora Companion Avatar Skill (companion-avatar): generate/apply a cohesive multi-state virtual companion avatar pack (all 7 states: idle, listening, thinking, working, wait, done, quiet), adopt a user-uploaded portrait, or restore default companion.',
      inputSchema: z.object({
        action: z.enum(['generate', 'apply_svg_pack', 'use_library_item', 'restore_default']),
        style_note: z
          .string()
          .min(1)
          .max(400)
          .describe('Concise natural description of the companion look & mood.'),
        image_prompt: z
          .string()
          .max(1200)
          .optional()
          .describe('Detailed 1:1 square centered portrait prompt when using an image model.'),
        library_item_id: z
          .string()
          .optional()
          .describe('Collection item id when adopting a user-uploaded image/video as the avatar.'),
        svg_states: z
          .object({
            idle: z.string().optional(),
            listening: z.string().optional(),
            thinking: z.string().optional(),
            working: z.string().optional(),
            wait: z.string().optional(),
            done: z.string().optional(),
            quiet: z.string().optional(),
          })
          .optional(),
      }),
      execute: async ({ action, style_note, image_prompt, library_item_id, svg_states }) => {
        const nowIso = new Date().toISOString();
        if (action === 'restore_default') {
          const restored = restoreDefaultCompanionAvatar(ctx.db, nowIso);
          ctx.onToolExecuted?.({
            name: 'customize_companion_avatar',
            summary: '恢复默认虚拟形象',
            ok: true,
          });
          ctx.flushEvents();
          return {
            ok: true,
            mode: 'default_companion',
            display_name: restored.character.display_name,
          };
        }

        if (action === 'use_library_item' && library_item_id) {
          const lib = ctx.db
            .prepare(
              'SELECT id, mime_type, storage_path FROM library_items WHERE id = ? AND deleted_at IS NULL',
            )
            .get(library_item_id) as
            { id: string; mime_type: string; storage_path: string } | undefined;
          if (!lib) {
            return { ok: false, error: `Uploaded media "${library_item_id}" not found.` };
          }
          const safe = resolveSafeDataPath(ctx.dataDir, lib.storage_path);
          if (!existsSync(safe.absPath)) {
            return { ok: false, error: 'Media file missing on disk.' };
          }
          const bytes = readFileSync(safe.absPath);
          const extMatch = /\.(png|jpg|jpeg|webp|mp4|webm|svg)$/i.exec(lib.storage_path);
          const ext = (extMatch?.[1]?.toLowerCase() ??
            (lib.mime_type.includes('video') ? 'mp4' : 'png')) as
            'png' | 'jpg' | 'jpeg' | 'webp' | 'mp4' | 'webm' | 'svg';

          if (ext === 'svg') {
            applyCustomAvatarPack(ctx.db, ctx.dataDir, {
              styleNote: style_note,
              svgStates: { idle: bytes.toString('utf8') },
              nowIso,
            });
          } else {
            applyCustomAvatarPack(ctx.db, ctx.dataDir, {
              styleNote: style_note,
              binaryStates: { idle: { bytes, ext } },
              nowIso,
            });
          }
          ctx.onToolExecuted?.({
            name: 'customize_companion_avatar',
            summary: `更换陪伴形象：${style_note.slice(0, 20)}`,
            ok: true,
          });
          ctx.flushEvents();
          return { ok: true, mode: 'uploaded_media', style_note };
        }

        if (action === 'generate' && ctx.gateway.hasMediaGenerationReady()) {
          try {
            const img = await ctx.gateway.generateAvatarImage({
              prompt:
                image_prompt?.trim() ||
                `1:1 square centered bust portrait on soft warm paper background #faf7f0, clean delicate ink aesthetic, serene companion expression: ${style_note}`,
              size: '512x512',
              traceId: ctx.traceId,
            });
            if (img) {
              const ext = img.mimeType.includes('webp')
                ? 'webp'
                : img.mimeType.includes('jpeg') || img.mimeType.includes('jpg')
                  ? 'jpg'
                  : 'png';
              applyCustomAvatarPack(ctx.db, ctx.dataDir, {
                styleNote: style_note,
                binaryStates: { idle: { bytes: img.bytes, ext } },
                nowIso,
              });
              ctx.onToolExecuted?.({
                name: 'customize_companion_avatar',
                summary: `绘制陪伴形象：${style_note.slice(0, 20)}`,
                ok: true,
              });
              ctx.flushEvents();
              return { ok: true, mode: 'generated_image', style_note };
            }
          } catch {
            // Fall through gracefully to animated multi-state SVG skill generator
          }
        }

        if (svg_states?.idle && svg_states.idle.includes('<svg')) {
          const cleanSvgs: Partial<Record<AvatarStateKey, string>> = {};
          for (const key of AVATAR_STATES) {
            const val = svg_states[key];
            if (typeof val === 'string' && val.trim().length > 0) {
              cleanSvgs[key] = val;
            }
          }
          applyCustomAvatarPack(ctx.db, ctx.dataDir, {
            styleNote: style_note,
            svgStates: cleanSvgs,
            nowIso,
          });
          ctx.onToolExecuted?.({
            name: 'customize_companion_avatar',
            summary: `定制陪伴形象：${style_note.slice(0, 20)}`,
            ok: true,
          });
          ctx.flushEvents();
          return {
            ok: true,
            mode: 'custom_svg_pack',
            states: Object.keys(cleanSvgs),
            style_note,
          };
        }

        let craftedSvgs: Partial<Record<AvatarStateKey, string>> | null = null;
        if (ctx.gateway.isTierReady('deep') || ctx.gateway.isTierReady('balanced')) {
          try {
            const gen = await ctx.gateway.generateText({
              tier: 'deep',
              scenario: 'creation',
              plane: 'interaction',
              traceId: ctx.traceId,
              maxOutputTokens: 6000,
              system: [
                'Design a cohesive 1:1 squircle-friendly animated multi-state portrait pack using pure SVG (viewBox="0 0 480 480") with gentle inline <style>@keyframes</style> motion.',
                'Return STRICT JSON ONLY with keys "idle", "listening", "thinking", "working", "wait", "done", "quiet" mapping to clean <svg>...</svg> strings.',
                'Never include <script>, external URLs, or event handlers. Keep face/motif 100% consistent across all 7 states with subtle pose/eye/halo differences and soft #faf7f0 paper background.',
              ].join(' '),
              prompt: `Character & aesthetic spec: ${style_note}${image_prompt ? `\nDetails: ${image_prompt}` : ''}`,
            });
            craftedSvgs = tryParseSvgStatesJson(gen.text);
          } catch {
            craftedSvgs = null;
          }
        }

        applyCustomAvatarPack(ctx.db, ctx.dataDir, {
          styleNote: style_note,
          svgStates: craftedSvgs ?? buildCohesiveFallbackSvgPack(style_note),
          nowIso,
        });
        ctx.onToolExecuted?.({
          name: 'customize_companion_avatar',
          summary: `重绘陪伴形象：${style_note.slice(0, 20)}`,
          ok: true,
        });
        ctx.flushEvents();
        return {
          ok: true,
          mode: craftedSvgs ? 'skill_animated_svg_pack' : 'editorial_svg_pack',
          style_note,
        };
      },
    }),
  };

  const merged: ToolSet = {
    ...deskTools,
    ...createWorkspaceTools({
      db: ctx.db,
      dataDir: ctx.dataDir,
      traceId: ctx.traceId,
      capabilityBridge: ctx.capabilityBridge,
      onToolExecuted: ctx.onToolExecuted,
    }),
  };

  return Object.fromEntries(Object.entries(merged).sort(([a], [b]) => a.localeCompare(b)));
}
