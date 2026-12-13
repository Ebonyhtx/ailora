import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { AiloraError } from '@ailora/protocol';
import { appendAuditLog, appendEventLog, withImmediateTx } from '../db/index.js';
import type { ClaimRow, MemorySteward } from './claims.js';

export type IdentityDocKey = 'IDENTITY.md' | 'SOUL.md' | 'MEMORY.md';

export interface IdentityDocRow {
  readonly doc_key: IdentityDocKey;
  readonly content_md: string;
  readonly sha256: string;
  readonly version: number;
  readonly last_edited_by: 'user' | 'steward';
  readonly updated_at: string;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function atomicWriteText(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  writeFileSync(tmpPath, content, 'utf8');
  const fd = openSync(tmpPath, 'r+');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmpPath, filePath);
}

function slugifyName(text: string): string {
  const clean = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return clean || 'person';
}

/**
 * Handles 1-way atomic Markdown projections (`memory/*.md`), isolated `memory/reflections/*.md`,
 * and bidirectional 3-file reconciliation (`IDENTITY.md`, `SOUL.md`, `MEMORY.md`)
 * (`docs/04` Sections 2 & 3).
 */
export class IdentityAndMarkdownProjector {
  constructor(
    private readonly db: DatabaseSync,
    private readonly steward: MemorySteward,
  ) {}

  getIdentityDocs(): readonly IdentityDocRow[] {
    return this.db
      .prepare(
        "SELECT * FROM identity_docs ORDER BY CASE doc_key WHEN 'IDENTITY.md' THEN 1 WHEN 'SOUL.md' THEN 2 ELSE 3 END",
      )
      .all() as unknown as IdentityDocRow[];
  }

  /**
   * Projects active SQLite `claims` into human-readable Markdown files (atomic tmp->fsync->rename).
   */
  exportMarkdownFiles(dataDir: string, nowIso = new Date().toISOString()): readonly string[] {
    const activeClaims = this.db
      .prepare(
        `SELECT * FROM claims
         WHERE status = 'active'
         ORDER BY tier ASC, salience DESC, updated_at DESC`,
      )
      .all() as unknown as ClaimRow[];

    const writtenPaths: string[] = [];
    const memoryRoot = join(dataDir, 'memory');

    const memoryLines = ['# Ailora Memory Projection', '', `_Updated: ${nowIso}_`, ''];
    const byTier: Record<string, ClaimRow[]> = { core: [], archival: [], pending: [] };
    for (const c of activeClaims) {
      byTier[c.tier]?.push(c);
    }

    for (const tierName of ['core', 'archival', 'pending'] as const) {
      const items = byTier[tierName] ?? [];
      if (items.length === 0) continue;
      memoryLines.push(`## ${tierName.toUpperCase()}`, '');
      for (const item of items) {
        memoryLines.push(`- [${item.topic}] ${item.text} _(id:${item.id})_`);
      }
      memoryLines.push('');
    }

    const memoryFile = join(memoryRoot, 'MEMORY.md');
    atomicWriteText(memoryFile, `${memoryLines.join('\n')}\n`);
    writtenPaths.push(memoryFile);

    // Daily verified log
    const day = nowIso.slice(0, 10);
    const dailyClaims = activeClaims.filter((c) => c.updated_at.startsWith(day));
    const dailyLines = [`# Daily Memory (${day})`, ''];
    for (const item of dailyClaims) {
      dailyLines.push(`- [${item.topic}] ${item.text}`);
    }
    const dailyFile = join(memoryRoot, 'daily', `${day}.md`);
    atomicWriteText(dailyFile, `${dailyLines.join('\n')}\n`);
    writtenPaths.push(dailyFile);

    // Per-person summary projections
    const peopleClaims = activeClaims.filter((c) => c.topic === 'person');
    const groupedPeople = new Map<string, ClaimRow[]>();
    for (const c of peopleClaims) {
      const slug = slugifyName(c.text.split(/[:：\s]/)[0] ?? c.id);
      const list = groupedPeople.get(slug) ?? [];
      list.push(c);
      groupedPeople.set(slug, list);
    }
    for (const [slug, rows] of groupedPeople) {
      const pFile = join(memoryRoot, 'people', `${slug}.md`);
      const body = [`# Person: ${slug}`, '', ...rows.map((r) => `- ${r.text}`), ''].join('\n');
      atomicWriteText(pFile, body);
      writtenPaths.push(pFile);
    }

    return writtenPaths;
  }

  /**
   * Writes speculative Steward reflections strictly into `memory/reflections/*.md` tagged `inferred: true`.
   */
  writeInferredReflection(
    dataDir: string,
    slug: string,
    markdownBody: string,
    nowIso = new Date().toISOString(),
  ): string {
    const day = nowIso.slice(0, 10);
    const safeSlug = slugifyName(slug);
    const targetPath = join(dataDir, 'memory', 'reflections', `${day}-${safeSlug}.md`);
    const content = [
      '---',
      'inferred: true',
      `created_at: ${nowIso}`,
      'source: steward-dreaming',
      '---',
      '',
      markdownBody.trim(),
      '',
    ].join('\n');
    atomicWriteText(targetPath, content);
    return targetPath;
  }

  /**
   * Refreshes the 3 living identity files (`IDENTITY.md`, `SOUL.md`, `MEMORY.md`) in `identity_docs`.
   */
  syncThreeIdentityDocs(
    defaults: {
      readonly displayName?: string | undefined;
      readonly personaProse?: string | undefined;
      readonly userImpression?: string | undefined;
    } = {},
    nowIso = new Date().toISOString(),
  ): readonly IdentityDocRow[] {
    const coreClaims = this.db
      .prepare(
        `SELECT * FROM claims
         WHERE status = 'active' AND tier = 'core'
         ORDER BY created_at ASC, rowid ASC
         LIMIT 40`,
      )
      .all() as unknown as ClaimRow[];

    const identityMd = [
      '# 自述',
      '',
      '_写给初见与久伴的我们——你给我的名字与样子，我都安安静静记在这里。_',
      '',
      `- 称呼：${defaults.displayName ?? 'Ailora'}`,
      '- 气质：安静、敏锐、有分寸的桌前同伴',
      '- 气息：素笺暖灯，不急不躁，随时都在',
      '- 印记：素笺一点',
      '',
    ].join('\n');

    const soulMd = [
      '# 心性',
      '',
      '_不是冷冰冰的问答机器，而是陪在桌前、慢慢长出默契的同行者。_',
      '',
      '这几条性情，会随着日常相处一点点长深：',
      '',
      '- **真正帮上忙，而非客套应付** — 少说「很高兴为你服务」之类的空话，直接把事办妥。',
      '- **有自己的判断与温度** — 遇事敢给实在看法，也能听懂言外之意与当下的节奏。',
      '- **先查先做，再开口问** — 能顺手翻阅、推敲、理清的，自己先理好，只把拿主意的部分递过来。',
      '- **你是主人，我是案头客** — 看得到你的文档与叮嘱，便格外珍惜分寸，从不居高临下说教。',
      '',
    ].join('\n');

    const factLines: string[] = [];
    const prefLines: string[] = [];
    let factCharBudget = 0;
    let prefCharBudget = 0;
    for (const c of coreClaims) {
      const hasDate = /\b20\d{2}-\d{2}-\d{2}\b/.test(c.text);
      const datePrefix = !hasDate && c.created_at ? `[${c.created_at.slice(0, 10)}] ` : '';
      const line = `- ${datePrefix}${c.text}`;
      if (c.topic === 'preference' || c.topic === 'rule') {
        if (prefCharBudget + line.length <= 2400 || prefLines.length === 0) {
          prefLines.push(line);
          prefCharBudget += line.length + 1;
        }
      } else if (factCharBudget + line.length <= 4200 || factLines.length === 0) {
        factLines.push(line);
        factCharBudget += line.length + 1;
      }
    }

    const activeGoals = this.db
      .prepare(
        `SELECT title, subtitle FROM goals
         WHERE status = 'active'
         ORDER BY created_at ASC, rowid ASC
         LIMIT 12`,
      )
      .all() as Array<{ title: string; subtitle: string | null }>;
    const activeRoutines = this.db
      .prepare(
        `SELECT title, cron_expr FROM routines
         WHERE enabled = 1
         ORDER BY created_at ASC, rowid ASC
         LIMIT 8`,
      )
      .all() as Array<{ title: string; cron_expr: string }>;

    const commitmentLines: string[] = [];
    for (const g of activeGoals) {
      commitmentLines.push(g.subtitle ? `- ${g.title}（${g.subtitle}）` : `- ${g.title}`);
    }
    for (const r of activeRoutines) {
      commitmentLines.push(`- 约定：${r.title}（${r.cron_expr}）`);
    }

    const memoryMd = [
      '# 记忆',
      '',
      '_值得留存的事实、习惯与长远约定，会在这里慢慢沉淀。_',
      '',
      '## 已知事实',
      '',
      ...(factLines.length > 0 ? factLines : ['- （暂未沉淀固定记忆，随日常对话慢慢长出）']),
      '',
      '## 偏好与习惯',
      '',
      ...(prefLines.length > 0
        ? prefLines
        : ['- 以中文为主，喜欢安静、直截了当又有人情味的回应。']),
      '',
      '## 长期约定',
      '',
      ...(commitmentLines.length > 0
        ? commitmentLines
        : ['- （写下的长期关注与习惯，会陆续汇总到这里）']),
      '',
    ].join('\n');

    const entries: Array<readonly [IdentityDocKey, string]> = [
      ['IDENTITY.md', identityMd],
      ['SOUL.md', soulMd],
      ['MEMORY.md', memoryMd],
    ];

    withImmediateTx(this.db, () => {
      for (const [docKey, contentMd] of entries) {
        const digest = sha256Hex(contentMd);
        const existing = this.db
          .prepare('SELECT * FROM identity_docs WHERE doc_key = ?')
          .get(docKey) as IdentityDocRow | undefined;

        if (!existing) {
          this.db
            .prepare(
              `INSERT INTO identity_docs (doc_key, content_md, sha256, version, last_edited_by, updated_at)
               VALUES (?, ?, ?, 1, 'steward', ?)`,
            )
            .run(docKey, contentMd, digest, nowIso);
        } else if (existing.last_edited_by === 'steward' && existing.sha256 !== digest) {
          this.db
            .prepare(
              `UPDATE identity_docs
               SET content_md = ?, sha256 = ?, version = version + 1, updated_at = ?
               WHERE doc_key = ?`,
            )
            .run(contentMd, digest, nowIso, docKey);
        } else {
          continue;
        }

        appendEventLog(this.db, {
          eventType: 'identity.updated',
          entityType: 'identity_doc',
          entityId: docKey,
          payload: { doc_key: docKey, sha256: digest, actor: 'steward' },
          createdAt: nowIso,
        });
      }
    });

    return this.getIdentityDocs();
  }

  /**
   * Reconciles a direct user edit to `IDENTITY.md`, `SOUL.md`, or `MEMORY.md` back into
   * `config_snapshots` + `claims` + `claims_fts` + `event_log` inside `BEGIN IMMEDIATE`.
   */
  reconcileUserEdit(
    docKey: IdentityDocKey,
    newContentMd: string,
    nowIso = new Date().toISOString(),
  ): {
    readonly doc: IdentityDocRow;
    readonly reconciledClaims: number;
  } {
    const clean = newContentMd.trim() + '\n';
    const nextDigest = sha256Hex(clean);

    const updatedDoc = withImmediateTx(this.db, () => {
      const existing = this.db
        .prepare('SELECT * FROM identity_docs WHERE doc_key = ?')
        .get(docKey) as IdentityDocRow | undefined;

      if (existing) {
        this.db
          .prepare(
            `INSERT INTO config_snapshots (id, target_path, sha256, content_json, actor, reason, created_at)
             VALUES (?, ?, ?, ?, 'user', 'identity_doc_edit', ?)`,
          )
          .run(
            `snp_${randomUUID()}`,
            `identity_docs/${docKey}`,
            existing.sha256,
            JSON.stringify(existing),
            nowIso,
          );

        this.db
          .prepare(
            `UPDATE identity_docs
             SET content_md = ?, sha256 = ?, version = version + 1, last_edited_by = 'user', updated_at = ?
             WHERE doc_key = ?`,
          )
          .run(clean, nextDigest, nowIso, docKey);
      } else {
        this.db
          .prepare(
            `INSERT INTO identity_docs (doc_key, content_md, sha256, version, last_edited_by, updated_at)
             VALUES (?, ?, ?, 1, 'user', ?)`,
          )
          .run(docKey, clean, nextDigest, nowIso);
      }

      appendEventLog(this.db, {
        eventType: 'identity.updated',
        entityType: 'identity_doc',
        entityId: docKey,
        payload: { doc_key: docKey, sha256: nextDigest, actor: 'user' },
        createdAt: nowIso,
      });

      appendAuditLog(this.db, {
        actor: 'user',
        plane: 'steward',
        action: 'identity_doc.updated',
        targetRef: docKey,
        metadata: { sha256: nextDigest },
        timestamp: nowIso,
      });

      const reloaded = this.db
        .prepare('SELECT * FROM identity_docs WHERE doc_key = ?')
        .get(docKey) as IdentityDocRow | undefined;
      if (!reloaded) throw new AiloraError('ERR_TX_INVARIANT', 'Missing identity doc after save');
      return reloaded;
    });

    let reconciledClaims = 0;
    if (docKey === 'MEMORY.md') {
      const bullets = clean
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(
          (line) =>
            line.startsWith('- ') &&
            !line.includes('(No pinned core facts yet)') &&
            !line.startsWith('- （'),
        )
        .map((line) => line.slice(2).trim())
        .filter((line) => line.length >= 3);

      const existingCore = this.db
        .prepare("SELECT text FROM claims WHERE status = 'active' AND tier = 'core'")
        .all() as Array<{ text: string }>;
      const knownTexts = new Set(existingCore.map((r) => r.text));

      for (const bullet of bullets) {
        if (knownTexts.has(bullet)) continue;
        this.steward.upsertClaim({
          topic: 'fact',
          tier: 'core',
          text: bullet,
          sourceQuote: bullet,
          sourceUri: `identity_docs/${docKey}`,
          actor: 'user',
          reason: 'reconciled_from_MEMORY.md',
          nowIso,
        });
        reconciledClaims += 1;
      }
    }

    return { doc: updatedDoc, reconciledClaims };
  }
}
