import type { DatabaseSync } from 'node:sqlite';

/**
 * Registry of persisted `system_meta` keys (ADR-0054). New code must reference these
 * constants instead of repeating raw literals.
 */
export const SYSTEM_META_KEYS = {
  schemaVersion: 'schema_version',
  embeddingModel: 'embedding_model',
  embeddingDim: 'embedding_dim',
  approvalPolicy: 'approval_policy_v1',
  uiPrefs: 'ui_prefs_v1',
  attentionFeedback: 'attention_feedback_v1',
  characterConfig: 'character_config_v1',
  characterStyleNote: 'character_style_note_v1',
  themeId: 'theme_id',
  lastRemDreamDate: 'last_rem_dream_date',
  heartbeatState: 'heartbeat_state_v1',
  trashReminderMuted: 'trash_reminder_muted',
  llmCatalog: 'llm_catalog_v1',
  llmProfiles: 'llm_profiles_v1',
  llmProvidersV2: 'llm_providers_v2',
  migration0023Report: 'migration_0023_report',
  legacyAlignmentSynthesis: 'alignment_synthesis_v1',
  legacyAlignmentVersion: 'alignment_version',
} as const;

export type SystemMetaKey = (typeof SYSTEM_META_KEYS)[keyof typeof SYSTEM_META_KEYS];

export function readSystemMeta(db: DatabaseSync, key: string): string | null {
  const row = db.prepare('SELECT value FROM system_meta WHERE key = ?').get(key) as
    { value: string } | undefined;
  return row?.value ?? null;
}

export function writeSystemMeta(
  db: DatabaseSync,
  key: string,
  value: string,
  nowIso = new Date().toISOString(),
): void {
  db.prepare(
    `INSERT INTO system_meta (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, value, nowIso);
}

export function updateSystemMeta(
  db: DatabaseSync,
  key: string,
  updater: (previous: string | null) => string,
  nowIso = new Date().toISOString(),
): void {
  writeSystemMeta(db, key, updater(readSystemMeta(db, key)), nowIso);
}
