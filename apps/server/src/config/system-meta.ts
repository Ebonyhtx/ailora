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
  llmUnfitFields: 'llm_unfit_fields_v1',
  voiceConfig: 'voice_config_v1',
  webPushVapidPublicKey: 'web_push_vapid_public_key',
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

export function deleteSystemMeta(db: DatabaseSync, key: string): void {
  db.prepare('DELETE FROM system_meta WHERE key = ?').run(key);
}

export interface LocalHumanGatePolicy {
  readonly human_required: boolean;
  readonly auto_deliver_allowed: boolean;
  readonly reason: 'local_no_human_judgment' | 'human_judgment_required';
}

/**
 * Separates local safety/approval convenience from genuine blocking human gates
 * (ADR-0083, amended by ADR-0116). Pure local reversible deliverables auto-deliver as
 * `local_no_human_judgment` — non-blocking aesthetic/style guidance (`style_notes` or
 * standalone `human_judgment_criteria`) never blocks delivery. Blocking human confirmation
 * requires an external commitment, spend, a declared required checkpoint, a human-only
 * artifact kind, or an explicit blocking human route signal.
 */
export function resolveLocalHumanGatePolicy(input: {
  readonly hasExternalCommitment: boolean;
  readonly hasSpend: boolean;
  readonly declaredCheckpointCount: number;
  readonly humanJudgmentCriteriaCount?: number | undefined;
  readonly hasHumanOnlyArtifactKind: boolean;
  readonly routeNeedsHuman: boolean;
}): LocalHumanGatePolicy {
  const humanRequired =
    input.hasExternalCommitment ||
    input.hasSpend ||
    input.declaredCheckpointCount > 0 ||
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

const READ_ONLY_HTTP_POLICY_USE_CASES: ReadonlySet<string> = new Set([
  'worker_web_fetch',
  'worker_web_search',
  'interaction_web_read',
]);

const READ_ONLY_BROWSER_USE_CASES: ReadonlySet<string> = new Set([
  'browser_navigate',
  'browser_snapshot',
  'browser_scroll',
  'browser_screenshot',
  'browser_back',
  'browser_wait',
  'browser_tabs',
]);

const INTERNAL_AUTO_ALLOW_CONNECTORS: ReadonlySet<string> = new Set(['web', 'sandbox']);

/**
 * Structural host verification for ADR-0113 / ADR-0116 (generalized across email, github,
 * http, mcp:*, and browser): returns `true` ONLY when:
 * 1. Zero `approvals` rows on `runId` have `status IN ('pending', 'denied')` OR
 *    `(status = 'approved' AND consumed_at IS NULL)`.
 * 2. Zero `*.consumption_missed` audit rows exist for `runId`.
 * 3. Every external mutating capability receipt (`plane = 'capabilities'` excluding pure
 *    read/bookkeeping `'web.fetch'`, `'web.search'`, `'worker.finish'`), every external
 *    `permission.auto_allowed` entry (`plane = 'approval'` outside `'web'`/`'sandbox'` and
 *    excluding pure read-only web/browser policy reads), and every `approval.consumed` row
 *    (`plane = 'approval'`, `action = 'approval.consumed'`) carries valid host backing
 *    (`approvals.status = 'approved' AND consumed_at IS NOT NULL` on `runId`, or an active
 *    external `autonomy_grants` row with `revoked_at IS NULL`).
 * 4. At least one verified mutating external action receipt or consumed mutating external
 *    approval exists on `runId` (deduplicated by `approval_id` across `capabilities` and
 *    `approval.consumed`, ignoring internal connectors and pure read-only browser/http
 *    approvals such as `browser_navigate`).
 */
export function isRunExternalCommitmentPreapproved(db: DatabaseSync, runId: string): boolean {
  try {
    const unresolvedOrUnconsumed = db
      .prepare(
        `SELECT 1 AS present FROM approvals
         WHERE run_id = ?
           AND (
             status IN ('pending', 'denied')
             OR (status = 'approved' AND consumed_at IS NULL)
           )
         LIMIT 1`,
      )
      .get(runId) as { present?: number } | undefined;
    if (unresolvedOrUnconsumed) return false;

    const missed = db
      .prepare(
        `SELECT 1 AS present FROM audit_logs
         WHERE action LIKE '%.consumption_missed'
           AND (
             target_ref = ?
             OR (json_valid(metadata_json) AND json_extract(metadata_json, '$.run_id') = ?)
           )
         LIMIT 1`,
      )
      .get(runId, runId) as { present?: number } | undefined;
    if (missed) return false;

    const checkApprovalStmt = db.prepare(
      `SELECT 1 AS ok FROM approvals
       WHERE id = ?
         AND run_id = ?
         AND status = 'approved'
         AND consumed_at IS NOT NULL
       LIMIT 1`,
    );
    const checkExternalGrantStmt = db.prepare(
      `SELECT 1 AS ok FROM autonomy_grants
       WHERE id = ?
         AND revoked_at IS NULL
         AND kind IN ('email_recipient', 'mcp_tool', 'site')
       LIMIT 1`,
    );
    const checkReadGrantStmt = db.prepare(
      `SELECT 1 AS ok FROM autonomy_grants
       WHERE id = ?
         AND revoked_at IS NULL
         AND kind = 'read_source'
       LIMIT 1`,
    );

    const resolveValidBacking = (
      meta: Record<string, unknown>,
    ): { readonly ok: true; readonly approvalId?: string } | { readonly ok: false } => {
      const approvalId = typeof meta['approval_id'] === 'string' ? meta['approval_id'].trim() : '';
      const grantId = typeof meta['grant_id'] === 'string' ? meta['grant_id'].trim() : '';
      const approvalOk = approvalId ? Boolean(checkApprovalStmt.get(approvalId, runId)) : false;
      if (approvalOk) return { ok: true, approvalId };
      const grantOk = grantId ? Boolean(checkExternalGrantStmt.get(grantId)) : false;
      if (grantOk) return { ok: true };
      return { ok: false };
    };

    const verifiedApprovalIds = new Set<string>();
    let verifiedGrantReceipts = 0;

    const capabilityRows = db
      .prepare(
        `SELECT metadata_json FROM audit_logs
         WHERE plane = 'capabilities'
           AND (
             target_ref = ?
             OR (json_valid(metadata_json) AND json_extract(metadata_json, '$.run_id') = ?)
           )
           AND action NOT IN ('web.fetch', 'web.search', 'worker.finish')`,
      )
      .all(runId, runId) as Array<{ metadata_json?: string | null }>;
    for (const row of capabilityRows) {
      if (!row.metadata_json) return false;
      let meta: Record<string, unknown>;
      try {
        meta = JSON.parse(row.metadata_json) as Record<string, unknown>;
      } catch {
        return false;
      }
      if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return false;
      const backing = resolveValidBacking(meta);
      if (!backing.ok) return false;
      if (backing.approvalId) {
        verifiedApprovalIds.add(backing.approvalId);
      } else {
        verifiedGrantReceipts += 1;
      }
    }

    const autoAllowedRows = db
      .prepare(
        `SELECT metadata_json FROM audit_logs
         WHERE plane = 'approval'
           AND action = 'permission.auto_allowed'
           AND (
             target_ref = ?
             OR (json_valid(metadata_json) AND json_extract(metadata_json, '$.run_id') = ?)
           )`,
      )
      .all(runId, runId) as Array<{ metadata_json?: string | null }>;
    for (const row of autoAllowedRows) {
      if (!row.metadata_json) return false;
      let meta: Record<string, unknown>;
      try {
        meta = JSON.parse(row.metadata_json) as Record<string, unknown>;
      } catch {
        return false;
      }
      if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return false;
      const connector =
        typeof meta['connector'] === 'string' ? meta['connector'].trim().toLowerCase() : '';
      if (INTERNAL_AUTO_ALLOW_CONNECTORS.has(connector)) continue;
      if (!connector) return false;

      const useCase = typeof meta['use_case'] === 'string' ? meta['use_case'].trim() : '';
      const policy = typeof meta['policy'] === 'string' ? meta['policy'].trim() : '';
      const reasonCode = typeof meta['reason_code'] === 'string' ? meta['reason_code'].trim() : '';
      const grantKind = typeof meta['kind'] === 'string' ? meta['kind'].trim() : '';

      const isPureReadPolicy =
        (connector === 'http' &&
          policy === 'web_fetch_policy' &&
          READ_ONLY_HTTP_POLICY_USE_CASES.has(useCase)) ||
        (connector === 'browser' &&
          (policy === 'web_fetch_policy' || reasonCode === 'extension_tab_read_only') &&
          READ_ONLY_BROWSER_USE_CASES.has(useCase));
      if (isPureReadPolicy) continue;

      if (
        connector === 'http' &&
        grantKind === 'read_source' &&
        READ_ONLY_HTTP_POLICY_USE_CASES.has(useCase)
      ) {
        const grantId = typeof meta['grant_id'] === 'string' ? meta['grant_id'].trim() : '';
        if (!grantId || !checkReadGrantStmt.get(grantId)) return false;
        continue;
      }

      const backing = resolveValidBacking(meta);
      if (!backing.ok) return false;
      if (connector === 'browser' && READ_ONLY_BROWSER_USE_CASES.has(useCase)) continue;
      if (backing.approvalId) {
        verifiedApprovalIds.add(backing.approvalId);
      } else {
        verifiedGrantReceipts += 1;
      }
    }

    const consumedApprovalRows = db
      .prepare(
        `SELECT target_ref, metadata_json FROM audit_logs
         WHERE plane = 'approval'
           AND action = 'approval.consumed'
           AND (
             target_ref = ?
             OR (json_valid(metadata_json) AND json_extract(metadata_json, '$.run_id') = ?)
           )`,
      )
      .all(runId, runId) as Array<{
      target_ref?: string | null;
      metadata_json?: string | null;
    }>;
    for (const row of consumedApprovalRows) {
      if (!row.metadata_json) return false;
      let meta: Record<string, unknown>;
      try {
        meta = JSON.parse(row.metadata_json) as Record<string, unknown>;
      } catch {
        return false;
      }
      if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return false;
      const targetRef = typeof row.target_ref === 'string' ? row.target_ref.trim() : '';
      const metaApprovalId =
        typeof meta['approval_id'] === 'string' ? meta['approval_id'].trim() : '';
      const approvalId = targetRef && targetRef !== runId ? targetRef : metaApprovalId;
      if (!approvalId || !checkApprovalStmt.get(approvalId, runId)) return false;

      const connector =
        typeof meta['connector'] === 'string' ? meta['connector'].trim().toLowerCase() : '';
      if (!connector) return false;
      if (INTERNAL_AUTO_ALLOW_CONNECTORS.has(connector)) continue;

      const useCase = typeof meta['use_case'] === 'string' ? meta['use_case'].trim() : '';
      if (connector === 'browser' && READ_ONLY_BROWSER_USE_CASES.has(useCase)) continue;
      if (connector === 'http' && READ_ONLY_HTTP_POLICY_USE_CASES.has(useCase)) continue;

      verifiedApprovalIds.add(approvalId);
    }

    return verifiedApprovalIds.size + verifiedGrantReceipts > 0;
  } catch {
    return false;
  }
}
