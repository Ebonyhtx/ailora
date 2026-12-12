import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { AiloraError, CharacterConfigSchema, type CharacterConfig } from '@ailora/protocol';
import { appendAuditLog, appendEventLog, withImmediateTx } from '../db/index.js';

export const CHARACTER_META_KEY = 'character_config_v1';
export const CHARACTER_STYLE_NOTE_KEY = 'character_style_note_v1';

export type PresetAvatarId = 'companion' | 'orb' | 'cat' | 'bot' | 'fox' | 'moon';

export const AVATAR_STATES = [
  'idle',
  'listening',
  'thinking',
  'working',
  'wait',
  'done',
  'quiet',
] as const;

export type AvatarStateKey = (typeof AVATAR_STATES)[number];

export interface CharacterViewState {
  readonly character: CharacterConfig;
  readonly style_note: string;
}

export function getDefaultCharacterConfig(nowIso = new Date().toISOString()): CharacterConfig {
  return {
    schema_version: '1.0',
    display_name: 'Ailora',
    avatar: {
      kind: 'preset',
      preset_id: 'companion',
      video_companion_enabled: true,
    },
    tone: {
      verbosity: 'balanced',
      warmth: 'companion',
      directness: 'direct',
    },
    stream_visibility: {
      show_thinking: false,
      show_tools: false,
      show_details: false,
    },
    locale: 'zh-CN',
    updated_at: nowIso,
  };
}

export function loadCharacterState(db: DatabaseSync): CharacterViewState {
  const row = db.prepare('SELECT value FROM system_meta WHERE key = ?').get(CHARACTER_META_KEY) as
    { value: string } | undefined;
  const noteRow = db
    .prepare('SELECT value FROM system_meta WHERE key = ?')
    .get(CHARACTER_STYLE_NOTE_KEY) as { value: string } | undefined;

  let character = getDefaultCharacterConfig();
  if (row) {
    try {
      const parsed = CharacterConfigSchema.parse(
        JSON.parse(row.value),
      ) as unknown as CharacterConfig;
      // Gracefully retire legacy hardcoded geometric/animal presets to the real living companion
      if (parsed.avatar.kind === 'preset' && parsed.avatar.preset_id !== 'companion') {
        character = {
          ...parsed,
          avatar: {
            ...parsed.avatar,
            preset_id: 'companion',
          },
        };
      } else {
        character = parsed;
      }
    } catch {
      character = getDefaultCharacterConfig();
    }
  }

  return {
    character,
    style_note: noteRow?.value ?? '',
  };
}

function persistCharacterState(
  db: DatabaseSync,
  next: CharacterConfig,
  nextStyleNote: string,
  reason: string,
  nowIso: string,
): CharacterViewState {
  const serialized = JSON.stringify(next);
  const sha256 = createHash('sha256').update(serialized, 'utf8').digest('hex');

  withImmediateTx(db, () => {
    db.prepare(
      `INSERT INTO system_meta (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(CHARACTER_META_KEY, serialized, nowIso);

    db.prepare(
      `INSERT INTO system_meta (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(CHARACTER_STYLE_NOTE_KEY, nextStyleNote, nowIso);

    db.prepare(
      `INSERT INTO config_snapshots (id, target_path, sha256, content_json, actor, reason, created_at)
       VALUES (?, ?, ?, ?, 'user', ?, ?)`,
    ).run(`cfg_${randomUUID()}`, CHARACTER_META_KEY, sha256, serialized, reason, nowIso);

    appendEventLog(db, {
      eventType: 'identity.updated',
      entityType: 'character',
      entityId: 'character',
      payload: {
        kind: next.avatar.kind,
        preset_id: next.avatar.preset_id,
        file_path: next.avatar.file_path,
        video_companion_enabled: next.avatar.video_companion_enabled,
        style_note: nextStyleNote,
      },
      createdAt: nowIso,
    });

    appendAuditLog(db, {
      actor: 'user',
      plane: 'steward',
      action: 'character.updated',
      targetRef: CHARACTER_META_KEY,
      metadata: {
        kind: next.avatar.kind,
        preset_id: next.avatar.preset_id ?? 'custom_file',
      },
      timestamp: nowIso,
    });
  });

  return { character: next, style_note: nextStyleNote };
}

export function updateCharacterState(
  db: DatabaseSync,
  patch: {
    readonly display_name?: string | undefined;
    readonly preset_id?: PresetAvatarId | undefined;
    readonly video_companion_enabled?: boolean | undefined;
    readonly style_note?: string | undefined;
    readonly locale?: 'zh-CN' | 'en-US' | undefined;
    readonly nowIso?: string | undefined;
  },
): CharacterViewState {
  const nowIso = patch.nowIso ?? new Date().toISOString();
  const current = loadCharacterState(db);

  const nextAvatar =
    patch.preset_id !== undefined
      ? {
          kind: 'preset' as const,
          preset_id: 'companion' as const,
          video_companion_enabled:
            patch.video_companion_enabled ?? current.character.avatar.video_companion_enabled,
        }
      : {
          ...current.character.avatar,
          video_companion_enabled:
            patch.video_companion_enabled ?? current.character.avatar.video_companion_enabled,
        };

  const next = CharacterConfigSchema.parse({
    ...current.character,
    display_name: patch.display_name ?? current.character.display_name,
    locale: patch.locale ?? current.character.locale,
    avatar: nextAvatar,
    updated_at: nowIso,
  });

  const nextStyleNote =
    patch.style_note !== undefined ? patch.style_note.trim() : current.style_note;

  return persistCharacterState(db, next, nextStyleNote, 'character_config_updated', nowIso);
}

/**
 * Strips potentially unsafe script, foreignObject, inline event handlers, and external URLs
 * from procedural avatar SVGs generated by the Companion Avatar Skill.
 */
export function sanitizeAvatarSvg(rawSvg: string): string {
  const cleaned = rawSvg
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<foreignObject\b[^>]*>[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, '')
    .replace(/\bon[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(
      /(?:xlink:)?href\s*=\s*(?:"(?:javascript:|https?:\/\/)[^"]*"|'(?:javascript:|https?:\/\/)[^']*')/gi,
      '',
    )
    .replace(
      /\bsrc\s*=\s*(?:"(?:javascript:|https?:\/\/)[^"]*"|'(?:javascript:|https?:\/\/)[^']*')/gi,
      '',
    )
    .trim();

  const match = cleaned.match(/<svg\b[\s\S]*<\/svg>/i);
  if (!match) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'Generated avatar SVG did not contain a valid <svg> root',
    );
  }
  return match[0];
}

export interface BinaryAvatarAsset {
  readonly bytes: Buffer;
  readonly ext: 'png' | 'jpg' | 'jpeg' | 'webp' | 'mp4' | 'webm';
}

export interface ApplyCustomAvatarInput {
  readonly styleNote: string;
  readonly packId?: string | undefined;
  readonly svgStates?: Partial<Record<AvatarStateKey, string>> | undefined;
  readonly binaryStates?: Partial<Record<AvatarStateKey, BinaryAvatarAsset>> | undefined;
  readonly existingLibraryStates?:
    | Partial<
        Record<
          AvatarStateKey,
          { readonly poster_image: string; readonly loop_video?: string | undefined }
        >
      >
    | undefined;
  readonly videoCompanionEnabled?: boolean | undefined;
  readonly nowIso?: string | undefined;
}

export function applyCustomAvatarPack(
  db: DatabaseSync,
  workspaceDataDir: string,
  input: ApplyCustomAvatarInput,
): CharacterViewState {
  const nowIso = input.nowIso ?? new Date().toISOString();
  const current = loadCharacterState(db);
  const safePackId =
    (input.packId ?? `av_${randomUUID().slice(0, 10)}`)
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '')
      .slice(0, 32) || `av_${randomUUID().slice(0, 8)}`;

  const packDir = resolve(join(workspaceDataDir, 'library', 'avatars', safePackId));
  const allowedRoot = resolve(join(workspaceDataDir, 'library', 'avatars'));
  if (!packDir.startsWith(`${allowedRoot}${sep}`)) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid avatar pack directory path');
  }
  mkdirSync(packDir, { recursive: true });

  const stateMap: Partial<Record<AvatarStateKey, { poster_image: string; loop_video?: string }>> =
    {};

  for (const state of AVATAR_STATES) {
    const pre = input.existingLibraryStates?.[state];
    if (pre) {
      stateMap[state] = {
        poster_image: pre.poster_image,
        ...(pre.loop_video ? { loop_video: pre.loop_video } : {}),
      };
      continue;
    }

    const bin = input.binaryStates?.[state];
    if (bin && bin.bytes.length > 0) {
      const filename = `${state}.${bin.ext}`;
      writeFileSync(join(packDir, filename), bin.bytes);
      const rel = `library/avatars/${safePackId}/${filename}`;
      if (bin.ext === 'mp4' || bin.ext === 'webm') {
        const posterRel = stateMap.idle?.poster_image ?? 'assets/companion/ailora-idle-poster.jpg';
        stateMap[state] = { poster_image: posterRel, loop_video: rel };
      } else {
        stateMap[state] = { poster_image: rel };
      }
      continue;
    }

    const svgRaw = input.svgStates?.[state];
    if (svgRaw && svgRaw.trim().length > 0) {
      const safeSvg = sanitizeAvatarSvg(svgRaw);
      const filename = `${state}.svg`;
      writeFileSync(join(packDir, filename), safeSvg, 'utf8');
      stateMap[state] = { poster_image: `library/avatars/${safePackId}/${filename}` };
    }
  }

  const idleEntry = stateMap.idle ?? Object.values(stateMap)[0];
  if (!idleEntry) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'Custom avatar pack must provide at least one state frame',
    );
  }

  const primaryRelPath = idleEntry.loop_video ?? idleEntry.poster_image;
  const fullOnDisk = resolve(join(workspaceDataDir, primaryRelPath));
  if (!existsSync(fullOnDisk) && primaryRelPath.startsWith('library/')) {
    throw new AiloraError('ERR_VALIDATION', 'Primary avatar file missing after write');
  }

  const normalizedStates: Partial<
    Record<AvatarStateKey, { poster_image: string; loop_video?: string }>
  > = {};
  for (const state of AVATAR_STATES) {
    normalizedStates[state] = stateMap[state] ?? idleEntry;
  }

  const next = CharacterConfigSchema.parse({
    ...current.character,
    avatar: {
      kind: 'custom_file',
      file_path: primaryRelPath,
      video_companion_enabled:
        input.videoCompanionEnabled ?? current.character.avatar.video_companion_enabled,
      states: normalizedStates,
    },
    updated_at: nowIso,
  });

  return persistCharacterState(db, next, input.styleNote.trim(), 'avatar_skill_applied', nowIso);
}

export function restoreDefaultCompanionAvatar(
  db: DatabaseSync,
  nowIso = new Date().toISOString(),
): CharacterViewState {
  const current = loadCharacterState(db);
  const next = CharacterConfigSchema.parse({
    ...current.character,
    avatar: {
      kind: 'preset',
      preset_id: 'companion',
      video_companion_enabled: true,
    },
    updated_at: nowIso,
  });

  return persistCharacterState(db, next, '', 'avatar_restored_default', nowIso);
}
