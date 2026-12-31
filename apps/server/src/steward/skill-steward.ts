import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { appendAuditLog, appendEventLog, withImmediateTx } from '../db/index.js';
import { PluginService } from '../db/plugin-store.js';

export type SkillStatus = 'candidate' | 'active' | 'quarantined' | 'deprecated';
export type SkillSource = 'system' | 'user';

export interface SkillRegistryRow {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly source: SkillSource;
  readonly status: SkillStatus;
  readonly manifest_sha256: string | null;
  readonly allowed_tools_json: string;
  readonly egress_domains_json: string;
  readonly version: string;
  readonly usage_count: number;
  readonly success_count: number;
  readonly failure_count: number;
  readonly score: number;
  readonly quarantine_reason: string | null;
  readonly last_used_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface SkillComponentProjectionRow {
  readonly plugin_name: string;
  readonly component_type: string;
  readonly component_key: string;
  readonly display_name: string;
  readonly status: string;
  readonly enabled: number;
  readonly config_json: string;
  readonly allowed_tools_json: string;
  readonly egress_domains_json: string;
  readonly vetting_status: string | null;
  readonly quarantine_reason: string | null;
  readonly error_json: string;
  readonly digest: string;
  readonly usage_count: number;
  readonly success_count: number;
  readonly failure_count: number;
  readonly score: number;
  readonly last_used_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly plugin_source_type: string;
  readonly plugin_version: string;
}

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function projectRow(row: SkillComponentProjectionRow): SkillRegistryRow {
  const error = parseJson<Record<string, unknown>>(row.error_json, {});
  const config = parseJson<Record<string, unknown>>(row.config_json, {});
  let status: SkillStatus;
  if (row.status === 'quarantined' || row.vetting_status === 'untrusted_quarantined') {
    status = 'quarantined';
  } else if (row.status === 'disabled' || error['lifecycle_status'] === 'deprecated') {
    status = 'deprecated';
  } else if (error['lifecycle_status'] === 'candidate') {
    status = 'candidate';
  } else {
    status = 'active';
  }
  return {
    slug: row.component_key,
    name: String(config['skill_name'] ?? row.display_name),
    description: String(config['skill_description'] ?? row.display_name),
    source: row.plugin_source_type === 'builtin' ? 'system' : 'user',
    status,
    manifest_sha256: String(config['skill_sha256'] ?? row.digest),
    allowed_tools_json: row.allowed_tools_json,
    egress_domains_json: row.egress_domains_json,
    version: String(config['plugin_version'] ?? row.plugin_version ?? '1.0.0'),
    usage_count: row.usage_count,
    success_count: row.success_count,
    failure_count: row.failure_count,
    score: row.score,
    quarantine_reason: row.quarantine_reason,
    last_used_at: row.last_used_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/**
 * Skill Steward lifecycle, now projected from unified plugin components (ADR-0062).
 * `skill_registry` is a legacy archival table; all reads/writes go through `plugin_components`.
 */
export class SkillSteward {
  private readonly plugins: PluginService;

  constructor(
    private readonly db: DatabaseSync,
    private readonly dataDir?: string | undefined,
  ) {
    this.plugins = new PluginService(db, dataDir ?? process.cwd());
  }

  /** Compatibility alias: runs idempotent plugin migration and returns the projected rows. */
  syncRegistry(dataDir: string, nowIso = new Date().toISOString()): readonly SkillRegistryRow[] {
    new PluginService(this.db, dataDir).ensureMigrated(nowIso);
    return this.list();
  }

  list(): readonly SkillRegistryRow[] {
    if (this.dataDir) {
      try {
        this.plugins.ensureMigrated();
      } catch {
        // Projection below still works if tables exist but builtins are unavailable.
      }
    }
    const rows = this.db
      .prepare(
        `SELECT c.plugin_name, c.component_type, c.component_key, c.display_name, c.status,
                c.enabled, c.config_json, c.allowed_tools_json, c.egress_domains_json,
                c.vetting_status, c.quarantine_reason, c.error_json, c.digest,
                c.usage_count, c.success_count, c.failure_count, c.score, c.last_used_at,
                c.created_at, c.updated_at,
                p.source_type AS plugin_source_type, p.version AS plugin_version
         FROM plugin_components c JOIN plugins p ON p.name = c.plugin_name
         WHERE c.component_type = 'skill'
         ORDER BY CASE WHEN p.source_type = 'builtin' THEN 1 ELSE 0 END, c.component_key ASC`,
      )
      .all() as unknown as SkillComponentProjectionRow[];
    return rows.map(projectRow);
  }

  /** Audits plugin skill components through the unified plugin service. */
  audit(
    dataDir: string,
    nowIso = new Date().toISOString(),
  ): {
    readonly quarantined: readonly string[];
    readonly deprecated: readonly string[];
    readonly active: number;
  } {
    const service = new PluginService(this.db, dataDir);
    const result = service.audit('system:skill_steward', nowIso);
    const quarantined = result.quarantined.map((ref) => ref.split('/').pop() ?? ref);
    for (const row of this.list()) {
      if (row.source !== 'system' && row.status === 'deprecated') {
        // already reflected in projected status
      }
    }
    const active = this.list().filter((r) => r.status === 'active').length;
    return { quarantined, deprecated: [], active };
  }

  /**
   * Records a terminal run outcome (`completed` vs `failed`, decoupled from excised acceptance
   * pipelines under ADR-0123) while preserving 3-strike automatic quarantine on user skills.
   */
  recordOutcome(
    slug: string,
    ok: boolean,
    nowIso = new Date().toISOString(),
  ): SkillRegistryRow | null {
    const cleanSlug = slug.trim().toLowerCase();
    if (this.dataDir) {
      try {
        this.plugins.ensureMigrated(nowIso);
      } catch {
        // continue with raw update
      }
    }
    this.plugins.recordSkillOutcome(cleanSlug, ok, nowIso);
    const updated = this.list().find((r) => r.slug === cleanSlug) ?? null;
    // Enforce 3-strike automatic quarantine for non-system skills when 3+ failures accumulate
    // with zero successes (or failure_count >= 3 and failure ratio >= 75%).
    if (
      !ok &&
      updated &&
      updated.source !== 'system' &&
      updated.status !== 'quarantined' &&
      updated.failure_count >= 3 &&
      updated.failure_count >= updated.success_count * 3
    ) {
      withImmediateTx(this.db, () => {
        this.db
          .prepare(
            `UPDATE plugin_components
             SET status = 'quarantined',
                 vetting_status = 'untrusted_quarantined',
                 quarantine_reason = 'auto_quarantine_3_strikes',
                 error_json = ?,
                 updated_at = ?
             WHERE component_type = 'skill' AND component_key = ?`,
          )
          .run(
            JSON.stringify({
              reason: 'auto_quarantine_3_strikes',
              failure_count: updated.failure_count,
              success_count: updated.success_count,
            }),
            nowIso,
            cleanSlug,
          );
        appendEventLog(this.db, {
          eventType: 'skill.updated',
          entityType: 'skill',
          entityId: cleanSlug,
          payload: { slug: cleanSlug, status: 'quarantined', reason: 'auto_quarantine_3_strikes' },
          createdAt: nowIso,
        });
        appendAuditLog(this.db, {
          actor: 'system:skill_steward',
          plane: 'steward',
          action: 'skill.quarantined',
          targetRef: cleanSlug,
          metadata: {
            reason: 'auto_quarantine_3_strikes',
            failure_count: updated.failure_count,
            success_count: updated.success_count,
          },
          timestamp: nowIso,
        });
      });
      return this.list().find((r) => r.slug === cleanSlug) ?? null;
    }
    return updated;
  }

  /** User-controlled status change; system built-ins are immutable. */
  setStatus(
    slug: string,
    status: SkillStatus,
    nowIso = new Date().toISOString(),
  ): SkillRegistryRow {
    const cleanSlug = slug.trim().toLowerCase();
    const target = this.db
      .prepare(
        `SELECT c.plugin_name, c.component_key, c.status, c.enabled, p.source_type
         FROM plugin_components c JOIN plugins p ON p.name = c.plugin_name
         WHERE c.component_type = 'skill' AND c.component_key = ?
         ORDER BY CASE WHEN p.source_type = 'builtin' THEN 0 ELSE 1 END LIMIT 1`,
      )
      .get(cleanSlug) as
      | {
          plugin_name: string;
          component_key: string;
          status: string;
          enabled: number;
          source_type: string;
        }
      | undefined;
    if (!target) throw new Error(`Unknown skill "${slug}"`);
    if (target.source_type === 'builtin') {
      throw new Error(`System skill "${slug}" is read-only`);
    }
    withImmediateTx(this.db, () => {
      if (status === 'active') {
        this.db
          .prepare(
            `UPDATE plugin_components SET enabled = 1, status = 'ready',
               quarantine_reason = NULL, error_json = '{}', updated_at = ?
             WHERE plugin_name = ? AND component_type = 'skill' AND component_key = ?`,
          )
          .run(nowIso, target.plugin_name, target.component_key);
      } else if (status === 'quarantined') {
        this.db
          .prepare(
            `UPDATE plugin_components SET status = 'quarantined',
               vetting_status = 'untrusted_quarantined', quarantine_reason = 'manual_status_change',
               error_json = ?, updated_at = ?
             WHERE plugin_name = ? AND component_type = 'skill' AND component_key = ?`,
          )
          .run(
            JSON.stringify({ reason: 'manual_status_change' }),
            nowIso,
            target.plugin_name,
            target.component_key,
          );
      } else {
        this.db
          .prepare(
            `UPDATE plugin_components SET enabled = 0, status = 'disabled',
               error_json = ?, updated_at = ?
             WHERE plugin_name = ? AND component_type = 'skill' AND component_key = ?`,
          )
          .run(
            JSON.stringify({ lifecycle_status: status, reason: 'manual_status_change' }),
            nowIso,
            target.plugin_name,
            target.component_key,
          );
      }
      appendEventLog(this.db, {
        eventType: 'skill.updated',
        entityType: 'skill',
        entityId: cleanSlug,
        payload: { slug: cleanSlug, status, reason: 'manual_status_change' },
        createdAt: nowIso,
      });
      appendAuditLog(this.db, {
        actor: 'user',
        plane: 'steward',
        action: `skill.${status}`,
        targetRef: cleanSlug,
        metadata: { reason: 'manual_status_change' },
        timestamp: nowIso,
      });
    });
    const updated = this.list().find((r) => r.slug === cleanSlug);
    if (!updated) throw new Error(`Unknown skill "${slug}"`);
    return updated;
  }
}

/** Legacy helper retained for compatibility; routes/projection now read plugin components. */
export function registerUserSkillRow(input: {
  readonly db: DatabaseSync;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly manifestSha256: string;
  readonly allowedTools: readonly string[];
  readonly egressDomains?: readonly string[];
  readonly nowIso?: string | undefined;
}): void {
  const nowIso = input.nowIso ?? new Date().toISOString();
  try {
    input.db
      .prepare(
        `UPDATE plugin_components SET display_name = ?, allowed_tools_json = ?,
           egress_domains_json = ?, updated_at = ?
         WHERE component_type = 'skill' AND component_key = ?`,
      )
      .run(
        input.name,
        JSON.stringify(input.allowedTools),
        JSON.stringify(input.egressDomains ?? []),
        nowIso,
        input.slug,
      );
  } catch {
    // Legacy helper is a no-op when plugin tables are unavailable.
  }
}

export function skillCatalogStatusMap(db: DatabaseSync): Map<string, SkillStatus> {
  try {
    const rows = db
      .prepare(
        `SELECT c.component_key, c.status, c.vetting_status, c.error_json
         FROM plugin_components c WHERE c.component_type = 'skill'`,
      )
      .all() as Array<{
      component_key: string;
      status: string;
      vetting_status: string | null;
      error_json: string;
    }>;
    return new Map(
      rows.map((r) => {
        const error = parseJson<Record<string, unknown>>(r.error_json, {});
        const status: SkillStatus =
          r.status === 'quarantined' || r.vetting_status === 'untrusted_quarantined'
            ? 'quarantined'
            : r.status === 'disabled' || error['lifecycle_status'] === 'deprecated'
              ? 'deprecated'
              : error['lifecycle_status'] === 'candidate'
                ? 'candidate'
                : 'active';
        return [r.component_key, status];
      }),
    );
  } catch {
    return new Map();
  }
}

export function newSkillAuditId(): string {
  return `skl_${randomUUID()}`;
}
