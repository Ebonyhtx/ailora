import { randomUUID } from 'node:crypto';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import type { InteractionQuestion } from '@ailora/protocol';
import {
  PresentSetupCardInputSchema,
  TOOL_REGISTRY,
  normalizeBoundOwnerEmails,
  normalizeEmailAddress,
  wrapUntrustedExternalContent,
} from '@ailora/protocol';
import {
  ApprovalGate,
  PermissionEngine,
  isWebFetchAllowed,
  normalizeReadDestination,
} from '../../approval/index.js';
import { appendEventLog, restoreBoardLifecycle, withImmediateTx } from '../../db/index.js';
import { cleanModelText } from '../tool-helpers.js';
import type { DeferredTurnCard, InteractionToolsContext, TurnCardState } from './shared.js';

export function createCollectionEmailTools(
  ctx: InteractionToolsContext,
  turnCardState: TurnCardState,
): {
  readonly present_setup_card?: ToolSet[string];
  readonly read_webpage: ToolSet[string];
  readonly manage_collection_trash: ToolSet[string];
} {
  const presentSetupCard =
    ctx.originChannel === 'inbound_email'
      ? undefined
      : tool({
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
            if (turnCardState.emittedQuestionCardInTurn) {
              return {
                ok: false,
                deduplicated: true,
                note: `A structured card ("${turnCardState.lastQuestionTitle}") is already shown in chat this turn and is visible to the user now. Do not call present_setup_card again in the same turn; reply briefly referencing the existing card.`,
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
              turnCardState.emittedQuestionCardInTurn = true;
              turnCardState.lastQuestionKind = 'setup_card';
              turnCardState.lastQuestionTitle = cleanTitle || setup_kind;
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

            turnCardState.emittedQuestionCardInTurn = true;
            turnCardState.lastQuestionKind = 'setup_card';
            turnCardState.lastQuestionTitle = cleanTitle || setup_kind;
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
        });

  return {
    ...(presentSetupCard ? { present_setup_card: presentSetupCard } : {}),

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
  };
}
