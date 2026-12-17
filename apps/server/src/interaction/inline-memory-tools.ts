import { randomUUID } from 'node:crypto';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import { appendEventLog, withImmediateTx } from '../db/index.js';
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
} from '../steward/index.js';
import type { DeferredTurnCard, InteractionToolsContext } from './tools.js';
export function createInlineMemoryTools(ctx: InteractionToolsContext): ToolSet {
  return {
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
  };
}
