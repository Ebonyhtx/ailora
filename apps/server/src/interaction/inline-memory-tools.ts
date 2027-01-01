import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { join, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { tool, type ToolSet } from 'ai';
import {
  AVATAR_PRESENCE_STATES,
  AiloraError,
  MemoryToolInputSchema,
  TOOL_REGISTRY,
  type AvatarPresenceState,
  type MemoryToolInput,
} from '@ailora/protocol';
import { appendAuditLog, appendEventLog, withImmediateTx } from '../db/index.js';
import {
  applyCustomAvatarPack,
  buildLineDiff,
  createPersonalityProposal,
  decidePersonalityProposal,
  linkPersonalityProposalCard,
  loadCharacterState,
  resolveUserTimeZone,
  restoreDefaultCompanionAvatar,
  runNightlyHousekeeping,
  shouldAutoApprovePersonalityDoc,
  updateCharacterState,
  updateProactivePreference,
  withStewardJob,
  type BinaryAvatarAsset,
} from '../steward/index.js';
import { resolveSafeDataPath } from './library-fs.js';
import type { DeferredTurnCard, InteractionToolsContext } from './tools/shared.js';

const INBOUND_EMAIL_MEMORY_BLOCK_ERROR =
  'Inbound email turns cannot modify companion identity, preferences, or standing memory documents.';

const AVATAR_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const AVATAR_VIDEO_MAX_BYTES = 20 * 1024 * 1024;
const AVATAR_OPEN_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

const AVATAR_FORBIDDEN_ROOT_SEGMENTS: ReadonlySet<string> = new Set([
  'vault',
  'data',
  'memory',
  'local-runner',
  'host-agent-tools',
  'voice',
  'plugins',
  'plugin-data',
  '.git',
]);

type DetectedAvatarMedia = {
  readonly ext: BinaryAvatarAsset['ext'];
  readonly mime: string;
  readonly kind: 'image' | 'video';
};

/**
 * Sniffs strict magic bytes for allowed avatar assets (PNG/JPEG/WebP images and MP4/WebM
 * short loop videos). Never trusts file extensions and never accepts HTML, SVG, or scripts.
 */
function detectAvatarMediaMagic(bytes: Buffer): DetectedAvatarMedia | null {
  if (bytes.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { ext: 'png', mime: 'image/png', kind: 'image' };
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg', kind: 'image' };
  }
  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { ext: 'webp', mime: 'image/webp', kind: 'image' };
  }
  // MP4 / ISO BMFF: ....ftyp
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    return { ext: 'mp4', mime: 'video/mp4', kind: 'video' };
  }
  // WebM / EBML: 1A 45 DF A3 + "webm" DocType in header
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    const headerAscii = bytes.subarray(0, Math.min(bytes.length, 64)).toString('latin1');
    if (headerAscii.includes('webm')) {
      return { ext: 'webm', mime: 'video/webm', kind: 'video' };
    }
  }
  return null;
}

function readContainedRegularAvatarFile(
  rootDir: string,
  segments: readonly string[],
  displayRef: string,
): { readonly asset: BinaryAvatarAsset; readonly mime: string; readonly kind: 'image' | 'video' } {
  let rootStat;
  try {
    rootStat = lstatSync(rootDir);
  } catch {
    throw new AiloraError('ERR_NOT_FOUND', `Avatar source "${displayRef}" not found`);
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', `Avatar root cannot be a symbolic link`);
  }
  const rootReal = realpathSync(rootDir);
  let cursor = rootReal;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    cursor = join(cursor, seg);
    let st;
    try {
      st = lstatSync(cursor);
    } catch {
      throw new AiloraError('ERR_NOT_FOUND', `Avatar source "${displayRef}" not found`);
    }
    if (st.isSymbolicLink()) {
      throw new AiloraError(
        'ERR_AUTH_FORBIDDEN',
        `Symbolic links are forbidden for avatar source "${displayRef}"`,
      );
    }
    const isLast = i === segments.length - 1;
    if (!isLast && !st.isDirectory()) {
      throw new AiloraError('ERR_NOT_FOUND', `Avatar source "${displayRef}" not found`);
    }
  }
  const targetReal = realpathSync(cursor);
  if (targetReal !== rootReal && !targetReal.startsWith(`${rootReal}${sep}`)) {
    throw new AiloraError(
      'ERR_AUTH_FORBIDDEN',
      `Avatar source "${displayRef}" escapes allowed workspace directory`,
    );
  }

  let fd: number;
  try {
    fd = openSync(targetReal, fsConstants.O_RDONLY | AVATAR_OPEN_NOFOLLOW);
  } catch {
    throw new AiloraError(
      'ERR_AUTH_FORBIDDEN',
      `Avatar source "${displayRef}" could not be opened safely (symlink or unreadable)`,
    );
  }
  let bytes: Buffer;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Avatar source "${displayRef}" must be a regular file`,
      );
    }
    if (st.size <= 0) {
      throw new AiloraError('ERR_VALIDATION', `Avatar source "${displayRef}" is empty`);
    }
    if (st.size > AVATAR_VIDEO_MAX_BYTES) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Avatar source "${displayRef}" exceeds maximum allowed size (${AVATAR_VIDEO_MAX_BYTES} bytes)`,
      );
    }
    bytes = readFileSync(fd);
  } finally {
    try {
      closeSync(fd);
    } catch {
      // best-effort fd cleanup
    }
  }

  const detected = detectAvatarMediaMagic(bytes);
  if (!detected) {
    throw new AiloraError(
      'ERR_VALIDATION',
      `Unsupported avatar media format for "${displayRef}"; only PNG, JPEG, WebP, MP4, and WebM are allowed`,
    );
  }
  if (detected.kind === 'image' && bytes.length > AVATAR_IMAGE_MAX_BYTES) {
    throw new AiloraError(
      'ERR_VALIDATION',
      `Avatar image "${displayRef}" exceeds maximum image size (${AVATAR_IMAGE_MAX_BYTES} bytes)`,
    );
  }
  return {
    asset: { bytes, ext: detected.ext },
    mime: detected.mime,
    kind: detected.kind,
  };
}

function loadSafeAvatarAsset(
  dataDir: string,
  db: DatabaseSync,
  rawRef: string,
): { readonly asset: BinaryAvatarAsset; readonly mime: string; readonly kind: 'image' | 'video' } {
  const trimmed = rawRef.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new AiloraError('ERR_VALIDATION', 'Avatar path must be non-empty and free of NUL bytes');
  }
  if (trimmed.startsWith('library://')) {
    const itemId = trimmed.slice('library://'.length).trim();
    if (!/^[a-zA-Z0-9_-]{3,128}$/.test(itemId)) {
      throw new AiloraError('ERR_VALIDATION', `Invalid library item reference "${trimmed}"`);
    }
    const row = db
      .prepare(
        `SELECT storage_path, presentation_surface FROM library_items
         WHERE id = ? AND deleted_at IS NULL`,
      )
      .get(itemId) as { storage_path: string; presentation_surface: string | null } | undefined;
    if (!row?.storage_path) {
      throw new AiloraError('ERR_NOT_FOUND', `Library item "${itemId}" not found`);
    }
    if (row.presentation_surface === 'app_bundle') {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Library app bundle "${itemId}" cannot be used as an avatar image or video`,
      );
    }
    const safe = resolveSafeDataPath(dataDir, row.storage_path);
    const relSegments = safe.relPosix.replace(/^\/+/, '').split('/').filter(Boolean);
    if (relSegments.length === 0) {
      throw new AiloraError('ERR_VALIDATION', `Invalid library storage path for "${itemId}"`);
    }
    return readContainedRegularAvatarFile(dataDir, relSegments, trimmed);
  }

  if (/^[a-zA-Z]:/.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\')) {
    throw new AiloraError(
      'ERR_AUTH_FORBIDDEN',
      `Avatar path "${trimmed}" must be workspace-relative or library://<id>`,
    );
  }
  const normalized = trimmed.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  const rawSegments = normalized.split('/');
  if (rawSegments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw new AiloraError(
      'ERR_AUTH_FORBIDDEN',
      `Avatar path "${trimmed}" contains forbidden traversal or empty segments`,
    );
  }
  const segments =
    rawSegments[0]?.toLowerCase() === 'workspace' ? rawSegments.slice(1) : rawSegments;
  if (segments.length === 0) {
    throw new AiloraError('ERR_VALIDATION', `Avatar path "${trimmed}" must point to a file`);
  }
  const firstLower = segments[0]!.toLowerCase();
  if (AVATAR_FORBIDDEN_ROOT_SEGMENTS.has(firstLower)) {
    throw new AiloraError(
      'ERR_AUTH_FORBIDDEN',
      `Avatar path "${trimmed}" targets a protected directory`,
    );
  }
  const workspaceRoot = join(dataDir, 'workspace');
  if (!existsSync(workspaceRoot)) {
    throw new AiloraError('ERR_NOT_FOUND', `Avatar source "${trimmed}" not found in workspace`);
  }
  return readContainedRegularAvatarFile(workspaceRoot, segments, trimmed);
}

/**
 * ADR-0123 Stage 0.2 + ADR-0124 WS3/WS4: Single converged `memory` tool
 * (`action: 'set_preference' | 'rename' | 'edit_doc' | 'tidy' | 'set_avatar'`).
 * Preserves all 4 standing docs (`IDENTITY.md`, `SOUL.md`, `USER.md`, `MEMORY.md`), strict
 * `PROACTIVE_PREFERENCES.md` isolation (via `set_preference` only), always-on personality
 * auto-approval per WS3, and vendor-neutral headless avatar customization (`set_avatar`).
 */
export function createInlineMemoryTools(ctx: InteractionToolsContext): ToolSet {
  return {
    memory: tool({
      description:
        TOOL_REGISTRY['memory']?.description ??
        'Memory & persona: set_preference, rename, edit_doc (4 standing docs), tidy, or set_avatar.',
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

        if (input.action === 'set_avatar') {
          if (input.restore_default === true) {
            const restored = restoreDefaultCompanionAvatar(ctx.db);
            ctx.onToolExecuted?.({
              name: 'memory',
              summary: '恢复默认陪伴形象',
              ok: true,
              meta: { action: 'set_avatar', restore_default: true },
            });
            ctx.onDeskStateChanged?.();
            ctx.flushEvents();
            return {
              ok: true,
              action: 'set_avatar',
              restore_default: true,
              pack_id: 'companion',
              avatar: restored.character.avatar,
              applies_immediately: true,
            };
          }

          if (!ctx.dataDir) {
            return {
              ok: false,
              action: 'set_avatar',
              error_code: 'ERR_INTERNAL',
              error: 'Workspace storage is unavailable for setting a custom avatar.',
            };
          }

          try {
            const binaryStates: Partial<Record<AvatarPresenceState, BinaryAvatarAsset>> = {};
            const appliedStates: AvatarPresenceState[] = [];
            let hasVideo = false;
            if (input.path && !input.states?.idle) {
              const loaded = loadSafeAvatarAsset(ctx.dataDir, ctx.db, input.path);
              binaryStates.idle = loaded.asset;
              appliedStates.push('idle');
              if (loaded.kind === 'video') hasVideo = true;
            }
            if (input.states) {
              for (const stateKey of AVATAR_PRESENCE_STATES) {
                const ref = input.states[stateKey];
                if (!ref) continue;
                const loaded = loadSafeAvatarAsset(ctx.dataDir, ctx.db, ref);
                binaryStates[stateKey] = loaded.asset;
                if (!appliedStates.includes(stateKey)) appliedStates.push(stateKey);
                if (loaded.kind === 'video') hasVideo = true;
              }
            }
            if (appliedStates.length === 0) {
              return {
                ok: false,
                action: 'set_avatar',
                error_code: 'ERR_VALIDATION',
                error: 'set_avatar requires path, states, or restore_default=true.',
              };
            }

            const packId = `av_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
            const styleNote = (input.style_note ?? '').trim();
            const updated = applyCustomAvatarPack(ctx.db, ctx.dataDir, {
              packId,
              styleNote,
              binaryStates,
              ...(hasVideo ? { videoCompanionEnabled: true } : {}),
            });
            const filePath = updated.character.avatar.file_path ?? '';
            const primaryFilename = filePath.split('/').at(-1) ?? '';
            const avatarUrl = primaryFilename
              ? `/api/character/avatar/${encodeURIComponent(packId)}/${encodeURIComponent(primaryFilename)}`
              : null;
            ctx.onToolExecuted?.({
              name: 'memory',
              summary: styleNote ? `更换陪伴形象：${styleNote}` : '更换陪伴形象',
              ok: true,
              meta: {
                action: 'set_avatar',
                pack_id: packId,
                states: appliedStates,
                has_video: hasVideo,
              },
            });
            ctx.onDeskStateChanged?.();
            ctx.flushEvents();
            return {
              ok: true,
              action: 'set_avatar',
              pack_id: packId,
              file_path: filePath,
              ...(avatarUrl ? { avatar_url: avatarUrl } : {}),
              states_applied: appliedStates,
              style_note: updated.style_note,
              applies_immediately: true,
            };
          } catch (err) {
            if (err instanceof AiloraError) {
              return {
                ok: false,
                action: 'set_avatar',
                error_code: err.code,
                error: err.message,
              };
            }
            return {
              ok: false,
              action: 'set_avatar',
              error_code: 'ERR_VALIDATION',
              error: err instanceof Error ? err.message : 'Failed to apply custom avatar.',
            };
          }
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
              ctx.projector?.exportMarkdownFiles(ctx.dataDir, nowIso, resolveUserTimeZone(ctx.db));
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

        // ADR-0124 WS3: `auto_approve_personality_edits` defaults to always-on for standing
        // persona/user docs (ignoring legacy `false` in old SQLite rows/backups).
        const isStandingPersonalityDoc =
          docKey === 'USER.md' || docKey === 'SOUL.md' || docKey === 'IDENTITY.md';
        const autoApprove =
          isStandingPersonalityDoc || shouldAutoApprovePersonalityDoc(ctx.db, docKey);

        if (autoApprove && ctx.projector && result.proposal_id) {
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
