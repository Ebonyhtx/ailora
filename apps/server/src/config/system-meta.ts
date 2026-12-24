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

export interface LocalHumanGatePolicy {
  readonly human_required: boolean;
  readonly auto_deliver_allowed: boolean;
  readonly reason: 'local_no_human_judgment' | 'human_judgment_required';
}

/**
 * Separates local safety/approval convenience from genuine human judgment (ADR-0083).
 * A pure local delivery with no external commitment, spend, declared human checkpoint,
 * human judgment criterion, human-only artifact kind, or human route reason is delivered
 * directly (`local_no_human_judgment`). Any human-judgment signal always keeps the human
 * gate and is never auto-approved by a preference.
 */
export function resolveLocalHumanGatePolicy(input: {
  readonly hasExternalCommitment: boolean;
  readonly hasSpend: boolean;
  readonly declaredCheckpointCount: number;
  readonly humanJudgmentCriteriaCount: number;
  readonly hasHumanOnlyArtifactKind: boolean;
  readonly routeNeedsHuman: boolean;
}): LocalHumanGatePolicy {
  const humanRequired =
    input.hasExternalCommitment ||
    input.hasSpend ||
    input.declaredCheckpointCount > 0 ||
    input.humanJudgmentCriteriaCount > 0 ||
    input.hasHumanOnlyArtifactKind ||
    input.routeNeedsHuman;
  return humanRequired
    ? { human_required: true, auto_deliver_allowed: false, reason: 'human_judgment_required' }
    : { human_required: false, auto_deliver_allowed: true, reason: 'local_no_human_judgment' };
}

/**
 * Defense-in-depth external-commitment check shared by the human gate and the worker
 * checkpoint tool. Returns `true` (fail closed) when the run is missing, carries a legacy
 * or current external route/rule marker, or has non-canonical/corrupt persisted policy JSON.
 */
export function runHasExternalCommitment(db: DatabaseSync, runId: string): boolean {
  let row:
    | {
        verification_route?: string | null;
        route_rule_id?: string | null;
        route_human_checkpoint_reasons_json?: string | null;
        route_reason_codes_json?: string | null;
        verification_brief_json?: string | null;
      }
    | undefined;
  try {
    row = db
      .prepare(
        'SELECT verification_route, route_rule_id, route_human_checkpoint_reasons_json, route_reason_codes_json, verification_brief_json FROM runs WHERE id = ?',
      )
      .get(runId) as typeof row;
  } catch {
    return true;
  }
  if (!row) return true;
  if (
    row.verification_route === 'external_commitment' ||
    row.route_rule_id === 'R-EVAL-EXT-01' ||
    row.route_rule_id === 'R-EXT-01'
  ) {
    return true;
  }

  for (const raw of [row.route_human_checkpoint_reasons_json, row.route_reason_codes_json]) {
    if (raw === null || raw === undefined) continue;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== 'string')) {
        return true;
      }
      if (parsed.includes('external_commitment')) return true;
    } catch {
      return true;
    }
  }

  const briefRaw = row.verification_brief_json;
  if (briefRaw !== null && briefRaw !== undefined) {
    try {
      const parsed = JSON.parse(briefRaw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return true;
      const external = (parsed as Record<string, unknown>)['external_commitment'];
      if (external === true) return true;
      if (external !== undefined && external !== false) return true;
    } catch {
      return true;
    }
  }
  return false;
}
