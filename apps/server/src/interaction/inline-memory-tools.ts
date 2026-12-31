import { createHash, randomUUID } from 'node:crypto';
import { tool, type ToolSet } from 'ai';
import {
  MemoryToolInputSchema,
  TOOL_REGISTRY,
  type MemoryToolInput,
} from '@ailora/protocol';
import { appendAuditLog, appendEventLog, withImmediateTx } from '../db/index.js';
import {
  buildLineDiff,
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
import type { DeferredTurnCard, InteractionToolsContext } from './tools/shared.js';

const INBOUND_EMAIL_MEMORY_BLOCK_ERROR =
  'Inbound email turns cannot modify companion identity, preferences, or standing memory documents.';

/**
 * ADR-0123 Stage 0.2: Single converged `memory` tool (`action: 'set_preference' | 'rename' | 'edit_doc' | 'tidy'`)
 * replacing `update_preference`, `update_companion_name`, `propose_personality_edit`, and `tidy_memory`.
 * Preserves all 4 standing docs (`IDENTITY.md`, `SOUL.md`, `USER.md`, `MEMORY.md`), strict
 * `PROACTIVE_PREFERENCES.md` isolation (via `set_preference` only), `auto_approve_personality_edits`,
 * and out-of-band `proposal` approval cards.
 */
export function createInlineMemoryTools(ctx: InteractionToolsContext): ToolSet {
  return {
    memory: tool({
      description:
        TOOL_REGISTRY['memory']?.description ??
        'Memory & persona: set_preference, rename, edit_doc (4 standing docs), or tidy.',
      inputSchema: MemoryToolInputSchema,
      execute: async (input: MemoryToolInput) => {
        if (ctx.originChannel === 'inbound_email') {
          return {
            ok: false,
            error_code: 'ERR_POLICY_DENIED',
            error: INBOUND_EMAIL_MEMORY_BLOCK_ERROR,
          };
        }

        if (input.action === 'rename') {
          const clean = (input.display_name ?? '').replace(/\s+/g, ' ').trim();
          if (!clean) {
            return { ok: false, error: '称呼不能为空。' };
          }
          const updated = updateCharacterState(ctx.db, { display_name: clean });
          ctx.projector?.syncIdentityDocs({ displayName: clean });
          ctx.onToolExecuted?.({
            name: 'memory',
            summary: `更改称呼为「${clean}」`,
            ok: true,
            meta: { action: 'rename', display_name: clean },
          });
          ctx.onDeskStateChanged?.();
          ctx.flushEvents();
          return {
            ok: true,
            action: 'rename',
            display_name: updated.character.display_name,
            applies_immediately: true,
          };
        }

        if (input.action === 'set_preference') {
          if (!ctx.dataDir) {
            return { ok: false, error: '现在还没法改这份偏好，请稍后再试。' };
          }
          const result = updateProactivePreference({
            db: ctx.db,
            dataDir: ctx.dataDir,
            key: input.key!,
            value: input.value!,
            note: input.note,
            threadId: ctx.threadId,
          });
          ctx.onToolExecuted?.({
            name: 'memory',
            summary: `更新偏好：${result.key}`,
            ok: true,
            meta: { action: 'set_preference', key: result.key, changed: result.changed },
          });
          ctx.onDeskStateChanged?.();
          ctx.flushEvents();
          return {
            ok: true,
            action: 'set_preference',
            key: result.key,
            changed: result.changed,
            diff_md: result.diff_md,
            applies_to: 'PROACTIVE_PREFERENCES.md（主动联系的方式与时机）',
          };
        }

        if (input.action === 'tidy') {
          if (!ctx.dataDir) {
            return { ok: false, error: '现在还没法整理记忆，请稍后再试。' };
          }
          const job = await withStewardJob(
            ctx.db,
            {
              jobType: 'housekeeping',
              dryRun: input.dry_run === true,
              leaseMs: 15 * 60 * 1000,
            },
            () =>
              runNightlyHousekeeping({
                db: ctx.db,
                dataDir: ctx.dataDir!,
                dryRun: input.dry_run === true,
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
            name: 'memory',
            summary: report.dryRun
              ? '检查可整理的记忆与文稿'
              : `轻整理记忆与文稿（归并 ${report.deduplicatedClaims} 条重复，扫去 ${report.prunedNoiseClaims} 条碎片）`,
            ok: true,
            meta: {
              action: 'tidy',
              dry_run: report.dryRun,
              deduplicated_claims: report.deduplicatedClaims,
              pruned_noise_claims: report.prunedNoiseClaims,
            },
          });
          ctx.onDeskStateChanged?.();
          ctx.flushEvents();
          return {
            ok: true,
            action: 'tidy',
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
        }

        // action === 'edit_doc' (one of the 4 standing docs: IDENTITY.md, SOUL.md, USER.md, MEMORY.md)
        const docKey = input.doc_key ?? 'SOUL.md';
        const contentMd = (input.content_md ?? '').trim();
        if (!contentMd) {
          return { ok: false, error: 'content_md is required when action is "edit_doc".' };
        }

        // MEMORY.md is updated directly with snapshot versioning & projection sync
        if (docKey === 'MEMORY.md') {
          const nowIso = new Date().toISOString();
          const currentRow = ctx.db
            .prepare('SELECT content_md, version FROM identity_docs WHERE doc_key = ?')
            .get('MEMORY.md') as { content_md: string; version: number } | undefined;
          const prevContent = currentRow?.content_md ?? '';
          const nextVersion = (currentRow?.version ?? 0) + 1;
          const diffMd = buildLineDiff(prevContent, contentMd);
          withImmediateTx(ctx.db, () => {
            if (currentRow) {
              ctx.db
                .prepare(
                  `INSERT INTO config_snapshots (id, target_path, sha256, content_json, actor, reason, created_at)
                   VALUES (?, 'memory/MEMORY.md', ?, ?, 'agent', ?, ?)`,
                )
                .run(
                  `snp_${randomUUID()}`,
                  createHash('sha256').update(prevContent, 'utf8').digest('hex'),
                  JSON.stringify({ content_md: prevContent }),
                  input.reason ?? 'memory_edit_doc',
                  nowIso,
                );
              ctx.db
                .prepare(
                  'UPDATE identity_docs SET content_md = ?, version = ?, updated_at = ? WHERE doc_key = ?',
                )
                .run(contentMd, nextVersion, nowIso, 'MEMORY.md');
            } else {
              ctx.db
                .prepare(
                  `INSERT INTO identity_docs (doc_key, content_md, version, updated_at)
                   VALUES ('MEMORY.md', ?, 1, ?)`,
                )
                .run(contentMd, nowIso);
            }
            appendAuditLog(ctx.db, {
              actor: 'main',
              plane: 'steward',
              action: 'identity_doc.updated',
              targetRef: 'MEMORY.md',
              metadata: { version: nextVersion, reason: input.reason ?? null },
              timestamp: nowIso,
            });
          });
          if (ctx.dataDir) {
            try {
              ctx.projector?.exportMarkdownFiles(
                ctx.dataDir,
                nowIso,
                resolveUserTimeZone(ctx.db),
              );
            } catch {
              // Best-effort markdown export.
            }
          }
          ctx.onToolExecuted?.({
            name: 'memory',
            summary: '更新记忆手稿 (MEMORY.md)',
            ok: true,
            meta: { action: 'edit_doc', doc_key: 'MEMORY.md', version: nextVersion },
          });
          ctx.onDeskStateChanged?.();
          ctx.flushEvents();
          return {
            ok: true,
            action: 'edit_doc',
            doc_key: 'MEMORY.md',
            version: nextVersion,
            diff_md: diffMd,
            requires_confirmation: false,
          };
        }

        const docLabel = docKey === 'SOUL.md' ? '心性' : docKey === 'USER.md' ? '关于你' : '自述';
        const result = createPersonalityProposal({
          db: ctx.db,
          docKey,
          proposedContentMd: contentMd,
          reason: input.reason,
          threadId: ctx.threadId,
        });
        if (!result.ok) {
          return { ok: false, action: 'edit_doc', error: result.error };
        }

        if (
          shouldAutoApprovePersonalityDoc(ctx.db, docKey) &&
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
              name: 'memory',
              summary: `更新${docLabel}`,
              ok: true,
              meta: {
                action: 'edit_doc',
                proposal_id: result.proposal_id,
                doc_key: docKey,
                auto_approved: true,
              },
            });
            ctx.flushEvents();
            return {
              ok: true,
              action: 'edit_doc',
              proposal_id: result.proposal_id,
              doc_key: result.doc_key,
              diff_md: result.diff_md,
              requires_confirmation: false,
              auto_approved: true,
            };
          }
          return {
            ok: false,
            action: 'edit_doc',
            error: '这份手稿刚刚有变动，没能写进去，请再试一次。',
          };
        }

        const cardId = `crd_${randomUUID().slice(0, 12)}`;
        const msgId = `msg_${randomUUID()}`;
        const title = `关于「${docLabel}」的一处修改`;
        const cleanReason = (input.reason ?? '').trim().slice(0, 400);
        const prompt = cleanReason || `想把这处新的认识写进「${docLabel}」，你看合心意吗？`;
        const contentPayload: Record<string, unknown> = {
          id: msgId,
          card_id: cardId,
          kind: 'proposal',
          proposal_id: result.proposal_id,
          doc_key: docKey,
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
          name: 'memory',
          summary: `提议修改${docLabel}`,
          ok: true,
          meta: { action: 'edit_doc', proposal_id: result.proposal_id, doc_key: docKey },
        });
        ctx.flushEvents();
        return {
          ok: true,
          action: 'edit_doc',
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
