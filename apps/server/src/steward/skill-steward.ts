import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { appendAuditLog, appendEventLog, withImmediateTx } from '../db/index.js';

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

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/;

const UNSAFE_SKILL_PATTERNS: ReadonlyArray<{ readonly label: string; readonly re: RegExp }> = [
  { label: 'docker_socket_access', re: /\/var\/run\/docker\.sock/i },
  { label: 'vault_file_access', re: /vault\.enc\b/i },
  { label: 'master_key_reference', re: /\bAILORA_MASTER_KEY\b/ },
  { label: 'prototype_pollution_token', re: /\b__proto__\b/ },
  { label: 'pipe_remote_shell_exec', re: /(?:curl|wget)[^\n|]{1,120}\|\s*(?:sh|bash|zsh)\b/i },
  {
    label: 'child_process_import',
    re: /\bnode:child_process\b|\brequire\(['"]child_process['"]\)/,
  },
];

function resolveSystemSkillRoots(): string[] {
  const roots: string[] = [];
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  for (const rel of [
    resolve(process.cwd(), 'docs', 'skills'),
    resolve(moduleDir, '..', '..', '..', '..', 'docs', 'skills'),
    resolve(moduleDir, '..', '..', 'docs', 'skills'),
  ]) {
    if (existsSync(rel) && !roots.includes(rel)) roots.push(rel);
  }
  return roots;
}

function parseFrontmatter(
  markdown: string,
  fallbackSlug: string,
): {
  readonly name: string;
  readonly description: string;
} {
  let name = fallbackSlug;
  let description = '';
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  if (match?.[1]) {
    for (const line of match[1].split(/\r?\n/)) {
      const m = /^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/.exec(line.trim());
      if (!m) continue;
      const key = m[1]!.toLowerCase();
      const val = m[2]!.trim().replace(/^["']|["']$/g, '');
      if (key === 'name' && val) name = val;
      if (key === 'description' && val) description = val;
    }
  }
  if (!description) {
    const body = match ? markdown.slice(match[0].length) : markdown;
    const first = body
      .split(/\r?\n/)
      .map((l) => l.replace(/^#+\s*/, '').trim())
      .find(Boolean);
    description = (first ?? name).slice(0, 140);
  }
  return { name, description };
}

function scanDir(root: string): Array<{
  readonly slug: string;
  readonly dir: string;
  readonly file: string;
  readonly name: string;
  readonly description: string;
}> {
  if (!existsSync(root)) return [];
  const out: Array<{
    readonly slug: string;
    readonly dir: string;
    readonly file: string;
    readonly name: string;
    readonly description: string;
  }> = [];
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const slug = ent.name.trim();
    if (!SLUG_RE.test(slug)) continue;
    const file = join(root, slug, 'SKILL.md');
    if (!existsSync(file)) continue;
    try {
      const st = statSync(file);
      if (!st.isFile() || st.size > 128 * 1024) continue;
      const raw = readFileSync(file, 'utf8');
      const meta = parseFrontmatter(raw, slug);
      out.push({ slug, dir: join(root, slug), file, ...meta });
    } catch {
      // ignore unreadable skill
    }
  }
  return out;
}

/**
 * Skill Steward lifecycle (`ADR-0022`): registers system/user skill bundles, runs static
 * vetting on custom manifests, tracks success rate, and isolates low-quality or unsafe
 * skills (quarantined/deprecated) so the worker catalog stops loading them. System skills
 * are read-only and always sourced from deployment docs.
 */
export class SkillSteward {
  constructor(private readonly db: DatabaseSync) {}

  syncRegistry(dataDir: string, nowIso = new Date().toISOString()): readonly SkillRegistryRow[] {
    const entries = [
      ...resolveSystemSkillRoots().flatMap((root) =>
        scanDir(root).map((e) => ({ ...e, source: 'system' as const })),
      ),
      ...scanDir(join(dataDir, 'workspace', 'custom-skills')).map((e) => ({
        ...e,
        source: 'user' as const,
      })),
    ];
    const seen = new Set<string>();
    withImmediateTx(this.db, () => {
      for (const entry of entries) {
        if (seen.has(entry.slug)) continue;
        seen.add(entry.slug);
        const existing = this.db
          .prepare('SELECT * FROM skill_registry WHERE slug = ?')
          .get(entry.slug) as SkillRegistryRow | undefined;
        if (existing && existing.source === 'system' && entry.source === 'user') continue;
        if (existing) {
          this.db
            .prepare(
              `UPDATE skill_registry SET name = ?, description = ?, source = ?, updated_at = ? WHERE slug = ?`,
            )
            .run(entry.name, entry.description, entry.source, nowIso, entry.slug);
        } else {
          this.db
            .prepare(
              `INSERT INTO skill_registry (
                 slug, name, description, source, status, manifest_sha256,
                 allowed_tools_json, egress_domains_json, version, score, created_at, updated_at
               ) VALUES (?, ?, ?, ?, 'active', NULL, '["read"]', '[]', '1.0', 1.0, ?, ?)`,
            )
            .run(entry.slug, entry.name, entry.description, entry.source, nowIso, nowIso);
        }
      }
    });
    return this.list();
  }

  list(): readonly SkillRegistryRow[] {
    return this.db
      .prepare('SELECT * FROM skill_registry ORDER BY source ASC, slug ASC')
      .all() as unknown as SkillRegistryRow[];
  }

  private vetCustomEntry(entry: {
    readonly slug: string;
    readonly dir: string;
    readonly file: string;
  }): {
    readonly ok: boolean;
    readonly reasons: readonly string[];
    readonly manifestSha: string | null;
  } {
    const reasons: string[] = [];
    let raw = '';
    try {
      raw = readFileSync(entry.file, 'utf8');
    } catch {
      return { ok: false, reasons: ['unreadable_skill_file'], manifestSha: null };
    }
    for (const rule of UNSAFE_SKILL_PATTERNS) {
      if (rule.re.test(raw)) reasons.push(rule.label);
    }
    const computed = createHash('sha256').update(raw, 'utf8').digest('hex');
    const manifestPath = join(entry.dir, 'manifest.json');
    if (!existsSync(manifestPath)) {
      reasons.push('missing_manifest');
      return { ok: false, reasons, manifestSha: computed };
    }
    let manifest: Record<string, unknown> = {};
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    } catch {
      reasons.push('manifest_invalid_json');
      return { ok: false, reasons, manifestSha: computed };
    }
    if (manifest['sha256'] !== computed) reasons.push('sha256_mismatch');
    if (manifest['vetting_status'] !== 'verified') reasons.push('manifest_not_verified');
    const tools = manifest['allowed_tools'];
    if (
      !Array.isArray(tools) ||
      tools.length === 0 ||
      tools.some((t) => typeof t !== 'string' || t.trim() === '*' || t.trim().length < 2)
    ) {
      reasons.push('invalid_allowed_tools');
    }
    const domains = manifest['egress_domains'];
    if (Array.isArray(domains) && domains.some((d) => typeof d === 'string' && d.trim() === '*')) {
      reasons.push('wildcard_egress_domain');
    }
    return { ok: reasons.length === 0, reasons, manifestSha: computed };
  }

  /** Audits all registered skills and isolates unsafe or low-quality entries. */
  audit(
    dataDir: string,
    nowIso = new Date().toISOString(),
  ): {
    readonly quarantined: readonly string[];
    readonly deprecated: readonly string[];
    readonly active: number;
  } {
    this.syncRegistry(dataDir, nowIso);
    const customRoot = join(dataDir, 'workspace', 'custom-skills');
    const quarantined: string[] = [];
    const deprecated: string[] = [];
    const rows = this.list();
    withImmediateTx(this.db, () => {
      for (const row of rows) {
        if (row.source === 'system') {
          // System skills are read-only deployment assets; never quarantine by heuristics.
          if (row.status !== 'active') {
            this.db
              .prepare(
                "UPDATE skill_registry SET status = 'active', quarantine_reason = NULL, updated_at = ? WHERE slug = ?",
              )
              .run(nowIso, row.slug);
          }
          continue;
        }
        const entry = scanDir(customRoot).find((e) => e.slug === row.slug);
        if (!entry) {
          this.db
            .prepare(
              "UPDATE skill_registry SET status = 'deprecated', quarantine_reason = 'missing_skill_file', updated_at = ? WHERE slug = ?",
            )
            .run(nowIso, row.slug);
          deprecated.push(row.slug);
          continue;
        }
        const vet = this.vetCustomEntry(entry);
        const usage = row.usage_count;
        const successRate = usage > 0 ? row.success_count / usage : 1;
        if (!vet.ok) {
          this.db
            .prepare(
              `UPDATE skill_registry
               SET status = 'quarantined', quarantine_reason = ?, manifest_sha256 = ?, updated_at = ?
               WHERE slug = ?`,
            )
            .run(vet.reasons.join(','), vet.manifestSha, nowIso, row.slug);
          this.appendLifecycleEvent(row.slug, 'quarantined', vet.reasons.join(','), nowIso);
          quarantined.push(row.slug);
          continue;
        }
        if (usage >= 5 && successRate < 0.4) {
          this.db
            .prepare(
              `UPDATE skill_registry
               SET status = 'deprecated', score = ?, quarantine_reason = 'low_success_rate', updated_at = ?
               WHERE slug = ?`,
            )
            .run(successRate, nowIso, row.slug);
          this.appendLifecycleEvent(row.slug, 'deprecated', 'low_success_rate', nowIso);
          deprecated.push(row.slug);
          continue;
        }
        if (row.status === 'quarantined') {
          this.db
            .prepare(
              "UPDATE skill_registry SET status = 'active', quarantine_reason = NULL, updated_at = ? WHERE slug = ?",
            )
            .run(nowIso, row.slug);
        }
      }
    });
    const active = this.list().filter((r) => r.status === 'active').length;
    return { quarantined, deprecated, active };
  }

  private appendLifecycleEvent(
    slug: string,
    status: SkillStatus,
    reason: string,
    nowIso: string,
  ): void {
    appendEventLog(this.db, {
      eventType: 'skill.updated',
      entityType: 'skill',
      entityId: slug,
      payload: { slug, status, reason },
      createdAt: nowIso,
    });
    appendAuditLog(this.db, {
      actor: 'system:skill_steward',
      plane: 'steward',
      action: `skill.${status}`,
      targetRef: slug,
      metadata: { reason },
      timestamp: nowIso,
    });
  }

  recordOutcome(
    slug: string,
    ok: boolean,
    nowIso = new Date().toISOString(),
  ): SkillRegistryRow | null {
    const existing = this.db.prepare('SELECT * FROM skill_registry WHERE slug = ?').get(slug) as
      SkillRegistryRow | undefined;
    if (!existing) return null;
    const usage = existing.usage_count + 1;
    const success = existing.success_count + (ok ? 1 : 0);
    const failure = existing.failure_count + (ok ? 0 : 1);
    const score = success / usage;
    let status = existing.status;
    let reason = existing.quarantine_reason;
    if (existing.source === 'user' && usage >= 5 && score < 0.4) {
      status = 'deprecated';
      reason = 'low_success_rate';
    }
    withImmediateTx(this.db, () => {
      this.db
        .prepare(
          `UPDATE skill_registry
           SET usage_count = ?, success_count = ?, failure_count = ?, score = ?,
               status = ?, quarantine_reason = ?, last_used_at = ?, updated_at = ?
           WHERE slug = ?`,
        )
        .run(usage, success, failure, score, status, reason, nowIso, nowIso, slug);
      if (status !== existing.status) {
        this.appendLifecycleEvent(slug, status, reason ?? 'quality_change', nowIso);
      }
    });
    return this.db
      .prepare('SELECT * FROM skill_registry WHERE slug = ?')
      .get(slug) as unknown as SkillRegistryRow | null;
  }

  /** User-controlled status change; system skills are immutable and cannot be retired here. */
  setStatus(
    slug: string,
    status: SkillStatus,
    nowIso = new Date().toISOString(),
  ): SkillRegistryRow {
    const existing = this.db.prepare('SELECT * FROM skill_registry WHERE slug = ?').get(slug) as
      SkillRegistryRow | undefined;
    if (!existing) throw new Error(`Unknown skill "${slug}"`);
    if (existing.source === 'system') {
      throw new Error(`System skill "${slug}" is read-only`);
    }
    withImmediateTx(this.db, () => {
      this.db
        .prepare('UPDATE skill_registry SET status = ?, updated_at = ? WHERE slug = ?')
        .run(status, nowIso, slug);
      this.appendLifecycleEvent(slug, status, 'manual_status_change', nowIso);
    });
    return this.db
      .prepare('SELECT * FROM skill_registry WHERE slug = ?')
      .get(slug) as unknown as SkillRegistryRow;
  }
}

/** Helper used by worker skill persistence to register a newly vetted user playbook. */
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
  const existing = input.db
    .prepare('SELECT source FROM skill_registry WHERE slug = ?')
    .get(input.slug) as { source: string } | undefined;
  if (existing?.source === 'system') return;
  withImmediateTx(input.db, () => {
    input.db
      .prepare(
        `INSERT INTO skill_registry (
           slug, name, description, source, status, manifest_sha256,
           allowed_tools_json, egress_domains_json, version, score, created_at, updated_at
         ) VALUES (?, ?, ?, 'user', 'active', ?, ?, ?, '1.0', 1.0, ?, ?)
         ON CONFLICT(slug) DO UPDATE SET
           name = excluded.name,
           description = excluded.description,
           status = 'active',
           manifest_sha256 = excluded.manifest_sha256,
           allowed_tools_json = excluded.allowed_tools_json,
           egress_domains_json = excluded.egress_domains_json,
           quarantine_reason = NULL,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.slug,
        input.name,
        input.description,
        input.manifestSha256,
        JSON.stringify(input.allowedTools),
        JSON.stringify(input.egressDomains ?? []),
        nowIso,
        nowIso,
      );
    appendAuditLog(input.db, {
      actor: 'user',
      plane: 'steward',
      action: 'skill.saved',
      targetRef: input.slug,
      metadata: { manifest_sha256: input.manifestSha256 },
      timestamp: nowIso,
    });
  });
}

export function skillCatalogStatusMap(db: DatabaseSync): Map<string, SkillStatus> {
  const rows = db.prepare('SELECT slug, status FROM skill_registry').all() as Array<{
    slug: string;
    status: SkillStatus;
  }>;
  return new Map(rows.map((r) => [r.slug, r.status]));
}

export function newSkillAuditId(): string {
  return `skl_${randomUUID()}`;
}
