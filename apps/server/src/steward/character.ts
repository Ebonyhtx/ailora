import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AiloraError, CharacterConfigSchema, type CharacterConfig } from '@ailora/protocol';
import { appendAuditLog, appendEventLog, withImmediateTx } from '../db/index.js';

export const CHARACTER_META_KEY = 'character_config_v1';
export const CHARACTER_STYLE_NOTE_KEY = 'character_style_note_v1';

export type PresetAvatarId = 'companion' | 'orb' | 'cat' | 'bot' | 'fox' | 'moon';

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
      video_companion_enabled: false,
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
      character = CharacterConfigSchema.parse(JSON.parse(row.value)) as unknown as CharacterConfig;
    } catch {
      character = getDefaultCharacterConfig();
    }
  }

  return {
    character,
    style_note: noteRow?.value ?? '',
  };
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

  const next = CharacterConfigSchema.parse({
    ...current.character,
    display_name: patch.display_name ?? current.character.display_name,
    locale: patch.locale ?? current.character.locale,
    avatar: {
      ...current.character.avatar,
      kind: 'preset',
      preset_id: patch.preset_id ?? current.character.avatar.preset_id ?? 'companion',
      video_companion_enabled:
        patch.video_companion_enabled ?? current.character.avatar.video_companion_enabled,
    },
    updated_at: nowIso,
  });

  const nextStyleNote =
    patch.style_note !== undefined ? patch.style_note.trim() : current.style_note;
  const serialized = JSON.stringify(next);
  const sha256 = createHash('sha256').update(serialized, 'utf8').digest('hex');

  withImmediateTx(db, () => {
    db.prepare(
      `INSERT INTO system_meta (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(CHARACTER_META_KEY, serialized, nowIso);

    if (patch.style_note !== undefined) {
      db.prepare(
        `INSERT INTO system_meta (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(CHARACTER_STYLE_NOTE_KEY, nextStyleNote, nowIso);
    }

    db.prepare(
      `INSERT INTO config_snapshots (id, target_path, sha256, content_json, actor, reason, created_at)
       VALUES (?, ?, ?, ?, 'user', 'character_config_updated', ?)`,
    ).run(`cfg_${randomUUID()}`, CHARACTER_META_KEY, sha256, serialized, nowIso);

    appendEventLog(db, {
      eventType: 'identity.updated',
      entityType: 'character',
      entityId: 'character',
      payload: {
        preset_id: next.avatar.preset_id,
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
      metadata: { preset_id: next.avatar.preset_id ?? 'companion' },
      timestamp: nowIso,
    });
  });

  return { character: next, style_note: nextStyleNote };
}

export function inferPresetFromLookPrompt(description: string): {
  readonly preset_id?: PresetAvatarId | undefined;
  readonly video_companion_enabled?: boolean | undefined;
} {
  const clean = description.trim().toLowerCase();
  if (!clean) {
    throw new AiloraError('ERR_VALIDATION', 'Persona customization description cannot be empty');
  }

  let preset: PresetAvatarId | undefined;
  if (/猫|cat|kitten/.test(clean)) preset = 'cat';
  else if (/狐|fox/.test(clean)) preset = 'fox';
  else if (/月|moon|crescent/.test(clean)) preset = 'moon';
  else if (/星环|光球|orb|sphere|light/.test(clean)) preset = 'orb';
  else if (/机甲|机器人|bot|robot|pixel/.test(clean)) preset = 'bot';
  else if (/默认|女孩|原样|少女|companion|default/.test(clean)) preset = 'companion';

  let videoToggle: boolean | undefined;
  if (/动态|视频|动图|动起来|video|animated/.test(clean)) videoToggle = true;
  else if (/静图|静止|停下|static|calm still/.test(clean)) videoToggle = false;

  return {
    preset_id: preset ?? 'orb',
    video_companion_enabled: videoToggle,
  };
}
