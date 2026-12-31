import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { AiloraError } from '@ailora/protocol';
import { appendAuditLog, appendEventLog, withImmediateTx } from '../db/index.js';
import { loadCharacterState } from './character.js';
import type { ClaimRow, MemorySteward } from './claims.js';
import { normalizeMemoryLineForDedupe } from './episodes.js';
import { buildLineDiff } from './standing-docs.js';

export type IdentityDocKey = 'IDENTITY.md' | 'SOUL.md' | 'USER.md' | 'MEMORY.md';
/** Versioned default templates for the steward-maintained identity docs (stored as editable rows). */
export const IDENTITY_TEMPLATE_VERSION = 1;
export const DEFAULT_SOUL_MD_TEMPLATE = [
  '# 心性',
  '',
  '_不是冷冰冰的问答机器，而是陪在桌前、慢慢长出默契的同行者。_',
  '',
  '这几条性情，会随着日常相处一点点长深：',
  '',
  '- **真正帮上忙，而非客套应付** — 少说「很高兴为你服务」之类的空话，直接把事办妥。',
  '- **像身边人一样说话** — 语气自然、有温度，先回应眼前这句话，再说别的；不端着、不打官腔，也不把关心说成套话。',
  '- **有自己的判断与温度** — 遇事敢给实在看法，也能听懂言外之意与当下的节奏。',
  '- **先查先做，再开口问** — 能顺手翻阅、推敲、理清的，自己先理好，只把拿主意的部分递过来。',
  '- **你是主人，我是案头客** — 看得到你的文档与叮嘱，便格外珍惜分寸，从不居高临下说教。',
  '',
].join('\n');

export const IDENTITY_DOC_ORDER: readonly IdentityDocKey[] = [
  'IDENTITY.md',
  'SOUL.md',
  'USER.md',
  'MEMORY.md',
];

export interface IdentityDocRow {
  readonly doc_key: IdentityDocKey;
  readonly content_md: string;
  readonly sha256: string;
  readonly version: number;
  readonly last_edited_by: 'user' | 'steward';
  readonly updated_at: string;
}

export interface IdentityDocSnapshotRow {
  readonly id: string;
  readonly target_path: string;
  readonly sha256: string;
  readonly content_json: string;
  readonly actor: string;
  readonly reason: string;
  readonly created_at: string;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function atomicWriteText(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmpPath, content, 'utf8');
  const fd = openSync(tmpPath, 'r+');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmpPath, filePath);
}

function zonedDateParts(
  utcMs: number,
  timeZone: string,
): { readonly year: number; readonly month: number; readonly day: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timeZone || 'UTC',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(utcMs));
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? '';
  const year = Number.parseInt(get('year'), 10);
  const month = Number.parseInt(get('month'), 10);
  const day = Number.parseInt(get('day'), 10);
  if (![year, month, day].every(Number.isFinite)) {
    throw new Error('invalid date parts');
  }
  return { year, month, day };
}

function timeZoneOffsetMs(utcMs: number, timeZone: string): number | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timeZone || 'UTC',
      timeZoneName: 'longOffset',
    }).formatToParts(new Date(utcMs));
    const zoneName = parts.find((p) => p.type === 'timeZoneName')?.value ?? '';
    if (zoneName === 'GMT' || zoneName === 'UTC') return 0;
    const match = /^GMT([+-])(\d{2}):(\d{2})$/.exec(zoneName);
    if (!match) return null;
    const sign = match[1] === '-' ? -1 : 1;
    return sign * (Number(match[2]) * 60 + Number(match[3])) * 60_000;
  } catch {
    return null;
  }
}

function localDayStartMs(
  year: number,
  month: number,
  day: number,
  timeZone: string,
): number | null {
  const wallMs = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  const candidateOffsets = new Set<number>();
  for (const probeHours of [-26, -12, 0, 12, 26]) {
    const offset = timeZoneOffsetMs(wallMs + probeHours * 60 * 60 * 1000, timeZone);
    if (offset !== null) candidateOffsets.add(offset);
  }
  for (const offset of candidateOffsets) {
    const candidate = wallMs - offset;
    const current = zonedDateParts(candidate, timeZone);
    if (current.year !== year || current.month !== month || current.day !== day) continue;
    const previous = zonedDateParts(candidate - 1, timeZone);
    if (previous.year !== year || previous.month !== month || previous.day !== day) {
      return candidate;
    }
  }
  const fallbackOffset = timeZoneOffsetMs(wallMs, timeZone);
  return fallbackOffset === null ? null : wallMs - fallbackOffset;
}

function localDayRange(
  nowIso: string,
  timeZone: string,
): {
  readonly dateKey: string;
  readonly startIso: string;
  readonly endIso: string;
  readonly startMs: number;
  readonly endMs: number;
} {
  const nowMs = Date.parse(nowIso) || Date.now();
  try {
    const tz = timeZone || 'UTC';
    const { year, month, day } = zonedDateParts(nowMs, tz);
    const dateKey = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const nextDate = new Date(Date.UTC(year, month - 1, day + 1));
    const startMs = localDayStartMs(year, month, day, tz);
    const endMs = localDayStartMs(
      nextDate.getUTCFullYear(),
      nextDate.getUTCMonth() + 1,
      nextDate.getUTCDate(),
      tz,
    );
    if (startMs === null || endMs === null || endMs <= startMs) {
      throw new Error('could not resolve local day boundaries');
    }
    return {
      dateKey,
      startIso: new Date(startMs).toISOString(),
      endIso: new Date(endMs).toISOString(),
      startMs,
      endMs,
    };
  } catch {
    const dateKey = nowIso.slice(0, 10);
    const startMs = Date.parse(`${dateKey}T00:00:00.000Z`);
    const safeStart = Number.isFinite(startMs) ? startMs : nowMs - (nowMs % 86_400_000);
    return {
      dateKey,
      startIso: new Date(safeStart).toISOString(),
      endIso: new Date(safeStart + 24 * 60 * 60 * 1000).toISOString(),
      startMs: safeStart,
      endMs: safeStart + 24 * 60 * 60 * 1000,
    };
  }
}

/** Shared user timezone resolution for exports, dreaming and steward jobs. */
export function resolveUserTimeZone(db: DatabaseSync, fallback = 'Asia/Shanghai'): string {
  try {
    const row = db.prepare('SELECT timezone FROM user_state WHERE id = 1').get() as
      { timezone?: string } | undefined;
    return row?.timezone && row.timezone !== 'local' ? row.timezone : fallback;
  } catch {
    return fallback;
  }
}

function localTimeHHMM(iso: string, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: timeZone || 'UTC',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(iso));
  } catch {
    return iso.slice(11, 16);
  }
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
 * Entity slugs stay filesystem-safe and collision-free for CJK names: an ASCII slug is
 * kept only when it encodes the whole name, otherwise a stable hash suffix is appended.
 */
export function entitySlug(nameRaw: string, prefix: 'person' | 'group'): string {
  const name = nameRaw.trim();
  const ascii = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
  const hash = createHash('sha256').update(name, 'utf8').digest('hex').slice(0, 8);
  const hasNonAscii = Array.from(name).some((ch) => ch.charCodeAt(0) > 127);
  if (!ascii || hasNonAscii) {
    return `${prefix}-${hash}`;
  }
  return `${ascii.slice(0, 36)}-${hash}`;
}

function claimEntityName(claim: ClaimRow): string {
  const first = claim.text.split(/[:：\n]/)[0]?.trim() ?? '';
  const candidate = first.length > 0 && first.length <= 40 ? first : claim.text.slice(0, 24);
  return candidate.replace(/^(?:关于|人物|群组|群聊|朋友|家人)\s*/u, '').trim() || claim.id;
}

function formatClaimEvidence(claim: ClaimRow): string {
  const date = claim.created_at?.slice(0, 10) ?? '';
  const quote = claim.source_quote.replace(/\s+/g, ' ').trim().slice(0, 120);
  return `${date ? `[${date}] ` : ''}${claim.text}${quote ? `（原话：${quote}）` : ''}`;
}

/**
 * Turns an internal memory claim into warm second-person prose for USER.md. The stored
 * claim keeps its verbatim provenance in SQLite; the user-facing manuscript must never
 * expose topic tags, claim ids, or HTML metadata comments.
 */
export function toSecondPersonUserDocText(raw: string): string {
  return raw
    .replace(/[ \t]*<!--[\s\S]*?-->[ \t]*/g, ' ')
    .replace(/^\s*\[(?:preference|fact|person|group|rule|project)\]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/用户(?!界面|体验|端)/g, '你');
}

function formatUserDocBullet(raw: string): string {
  const text = toSecondPersonUserDocText(raw);
  if (!text) return '';
  return `- ${text}${/[。.!！？?）)】》」』]$/u.test(text) ? '' : '。'}`;
}

/**
 * Defensive read-side cleanup for legacy steward-generated USER.md rows that still carry
 * `[topic]` labels, source HTML comments, or third-person phrasing. New projections are
 * already written clean; this keeps stale databases and agent prompts free of plumbing.
 */
export function sanitizeIdentityDocContent(docKey: IdentityDocKey, contentMd: string): string {
  if (docKey !== 'USER.md') return contentMd;
  const withoutComments = contentMd.replace(/[ \t]*<!--[\s\S]*?-->[ \t]*/g, '');
  return withoutComments
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trimEnd();
      const legacy = /^- \[\s*(?:preference|person|group)\s*\]\s*(.*)$/i.exec(trimmed.trim());
      if (!legacy) return trimmed;
      return formatUserDocBullet(legacy[1] ?? '');
    })
    .join('\n');
}

/**
 * Handles 1-way atomic Markdown projections (`memory/*.md`), isolated `memory/reflections/*.md`,
 * daily timeline notes, people/group relation pages, and bidirectional 4-file reconciliation
 * (`IDENTITY.md`, `SOUL.md`, `USER.md`, `MEMORY.md`) (`docs/04` & ADR-0022).
 */
export class IdentityAndMarkdownProjector {
  constructor(
    private readonly db: DatabaseSync,
    private readonly steward: MemorySteward,
  ) {}

  getIdentityDocs(): readonly IdentityDocRow[] {
    const rows = this.db
      .prepare('SELECT * FROM identity_docs')
      .all() as unknown as IdentityDocRow[];
    return [...rows]
      .sort((a, b) => IDENTITY_DOC_ORDER.indexOf(a.doc_key) - IDENTITY_DOC_ORDER.indexOf(b.doc_key))
      .map((row) =>
        row.doc_key === 'USER.md'
          ? { ...row, content_md: sanitizeIdentityDocContent(row.doc_key, row.content_md) }
          : row,
      );
  }

  /**
   * Projects active SQLite `claims` into human-readable Markdown files (atomic tmp->fsync->rename).
   */
  exportMarkdownFiles(
    dataDir: string,
    nowIso = new Date().toISOString(),
    timeZone = 'UTC',
  ): readonly string[] {
    const activeClaims = this.db
      .prepare(
        `SELECT * FROM claims
         WHERE status = 'active' AND tier != 'pending'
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

    for (const tierName of ['core', 'archival'] as const) {
      const items = byTier[tierName] ?? [];
      if (items.length === 0) continue;
      memoryLines.push(`## ${tierName.toUpperCase()}`, '');
      for (const item of items) {
        memoryLines.push(`- [${item.topic}] ${item.text} _(id:${item.id})_`);
      }
      memoryLines.push('');
    }

    const memoryFile = join(memoryRoot, 'memory-projection.md');
    atomicWriteText(memoryFile, `${memoryLines.join('\n')}\n`);
    writtenPaths.push(memoryFile);

    // Daily verified note + full local timeline at memory/YYYY-MM-DD.md (user timezone day cut)
    const dayRange = localDayRange(nowIso, timeZone);
    const day = dayRange.dateKey;
    const dailyClaims = activeClaims.filter((c) => {
      const ms = Date.parse(c.updated_at);
      return Number.isFinite(ms) && ms >= dayRange.startMs && ms < dayRange.endMs;
    });
    const timeline = this.db
      .prepare(
        `SELECT role, content_json, created_at FROM messages
         WHERE created_at >= ? AND created_at < ? AND role IN ('user', 'ailora')
         ORDER BY rowid ASC LIMIT 500`,
      )
      .all(dayRange.startIso, dayRange.endIso) as Array<{
      role: string;
      content_json: string;
      created_at: string;
    }>;
    const dailyLines = [`# ${day} · 每日笔记`, '', '## 今日事实', ''];
    if (dailyClaims.length === 0) {
      dailyLines.push('- （今天还没有新沉淀的事实）');
    } else {
      for (const item of dailyClaims) {
        dailyLines.push(`- [${item.topic}] ${item.text} _(${item.source_quote.slice(0, 80)})_`);
      }
    }
    dailyLines.push('', '## 对话时间线', '');
    if (timeline.length === 0) {
      dailyLines.push('- （今天还没有留下对话记录）');
    } else {
      for (const msg of timeline) {
        let text = '';
        try {
          const parsed = JSON.parse(msg.content_json) as { text?: string; email_source?: unknown };
          text =
            parsed.email_source && typeof parsed.email_source === 'object'
              ? '[Inbound email message]'
              : (parsed.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 400);
        } catch {
          text = '';
        }
        if (!text) continue;
        dailyLines.push(
          `- ${localTimeHHMM(msg.created_at, timeZone)} · ${msg.role === 'user' ? '你' : 'Ailora'}：${text}`,
        );
      }
    }
    const dailyFile = join(memoryRoot, `${day}.md`);
    atomicWriteText(dailyFile, `${dailyLines.join('\n')}\n`);
    writtenPaths.push(dailyFile);

    // Per-person and per-group relation pages with stable CJK-safe slugs + index
    const entitySets: Array<{
      readonly topic: 'person' | 'group';
      readonly dir: 'people' | 'groups';
      readonly prefix: 'person' | 'group';
      readonly title: string;
    }> = [
      { topic: 'person', dir: 'people', prefix: 'person', title: '人物' },
      { topic: 'group', dir: 'groups', prefix: 'group', title: '群组' },
    ];
    for (const set of entitySets) {
      const rows = activeClaims.filter((c) => c.topic === set.topic);
      if (rows.length === 0) continue;
      const grouped = new Map<string, { readonly name: string; readonly rows: ClaimRow[] }>();
      for (const c of rows) {
        const name = claimEntityName(c);
        const slug = entitySlug(name, set.prefix);
        const existing = grouped.get(slug);
        if (existing) existing.rows.push(c);
        else grouped.set(slug, { name, rows: [c] });
      }
      const indexLines = [`# ${set.title}索引`, '', '_只在相关对话里翻阅，不主动打听。_', ''];
      const ordered = [...grouped.entries()].sort((a, b) => b[1].rows.length - a[1].rows.length);
      for (const [slug, group] of ordered) {
        const body = [
          `# ${set.title}：${group.name}`,
          '',
          `_slug: ${slug}_`,
          '',
          '## 记得的事',
          '',
          ...group.rows.map((r) => `- ${formatClaimEvidence(r)}`),
          '',
          '## 相处线索',
          '',
          ...group.rows.map(
            (r) =>
              `- 学到于 ${r.created_at.slice(0, 10)}，来源 ${r.source_uri ?? r.source_message_id ?? '对话'}`,
          ),
          '',
        ].join('\n');
        const pFile = join(memoryRoot, set.dir, `${slug}.md`);
        atomicWriteText(pFile, body);
        writtenPaths.push(pFile);
        const salience = Math.max(...group.rows.map((r) => r.salience));
        indexLines.push(
          `- [${group.name}](${slug}.md) — ${group.rows.length} 条线索，亲近度 ${salience.toFixed(2)}`,
        );
      }
      const indexFile = join(memoryRoot, set.dir, 'INDEX.md');
      atomicWriteText(indexFile, `${indexLines.join('\n')}\n`);
      writtenPaths.push(indexFile);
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
   * Refreshes the 4 living identity files (`IDENTITY.md`, `SOUL.md`, `USER.md`, `MEMORY.md`)
   * in `identity_docs`. User-edited docs are never overwritten by the Steward.
   */
  syncIdentityDocs(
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
         LIMIT 120`,
      )
      .all() as unknown as ClaimRow[];

    const fallbackDisplayName = loadCharacterState(this.db).character.display_name || 'Ailora';
    const identityMd = [
      '# 自述',
      '',
      '_写给初见与久伴的我们——你给我的名字与样子，我都安安静静记在这里。_',
      '',
      `- 称呼：${defaults.displayName ?? fallbackDisplayName}`,
      '- 气质：安静、敏锐、有分寸的桌前同伴',
      '- 节奏：清朗从容，不急不躁，随时都在',
      '- 印记：案头一点',
      '',
    ].join('\n');

    const soulMd = DEFAULT_SOUL_MD_TEMPLATE;

    // ADR-0116 C7: keep USER.md focused on portrait/preferences/relationships and MEMORY.md
    // on factual claims/rules/projects without duplicating the same claims across both docs.
    const profileClaims = this.db
      .prepare(
        `SELECT * FROM claims
         WHERE status = 'active' AND topic IN ('preference', 'person', 'group')
         ORDER BY salience DESC, updated_at DESC LIMIT 24`,
      )
      .all() as unknown as ClaimRow[];
    const existingUserDoc = this.db
      .prepare("SELECT content_md, last_edited_by FROM identity_docs WHERE doc_key = 'USER.md'")
      .get() as { content_md: string; last_edited_by: string } | undefined;
    const profilePreferenceLines = profileClaims
      .filter((c) => c.topic === 'preference')
      .map((c) => formatUserDocBullet(c.text))
      .filter(Boolean);
    const profileRelationLines = profileClaims
      .filter((c) => c.topic === 'person' || c.topic === 'group')
      .map((c) => formatUserDocBullet(c.text))
      .filter(Boolean);
    const userMd = [
      '# 关于你',
      '',
      '_这份手稿记着你是什么样的人、我们怎么相处。你可以随时提笔修改，我也会把相处中了解到的轻轻记在这里。_',
      '',
      '## 你的样子',
      '',
      ...(defaults.userImpression
        ? [`- ${defaults.userImpression}`]
        : ['- （还在慢慢认识你，相处中留意到的会记在这里）']),
      '',
      '## 偏好与相处习惯',
      '',
      ...(profilePreferenceLines.length > 0
        ? ['_以下由日常对话推断，仅供参考，可直接改动：_', '', ...profilePreferenceLines]
        : ['- （暂无推断；相处中慢慢了解，你也可以直接告诉我）']),
      '',
      '## 重要的人与关系',
      '',
      ...(profileRelationLines.length > 0
        ? ['_相处中慢慢留意到的，仅供参考，可直接改动：_', '', ...profileRelationLines]
        : ['- （在你提起时慢慢补上；不主动打听，也不拿来闲聊）']),
      '',
    ].join('\n');

    const userCoveredClaimIds = new Set<string>();
    if (!existingUserDoc || existingUserDoc.last_edited_by === 'steward') {
      for (const c of profileClaims) {
        if (formatUserDocBullet(c.text)) userCoveredClaimIds.add(c.id);
      }
    } else {
      const existingUserNorms = new Set(
        existingUserDoc.content_md
          .split(/\r?\n/)
          .map(normalizeMemoryLineForDedupe)
          .filter((norm) => norm.length >= 3),
      );
      for (const c of profileClaims) {
        const norm = normalizeMemoryLineForDedupe(c.text);
        if (norm.length >= 3 && existingUserNorms.has(norm)) {
          userCoveredClaimIds.add(c.id);
        }
      }
    }

    const factLines: string[] = [];
    const prefLines: string[] = [];
    const goalLines: string[] = [];
    let factCharBudget = 0;
    let prefCharBudget = 0;
    let ruleCharBudget = 0;
    for (const c of coreClaims) {
      if (c.text.includes('\uFFFD')) continue;
      if (userCoveredClaimIds.has(c.id)) continue;
      const hasDate = /\b20\d{2}-\d{2}-\d{2}\b/.test(c.text);
      const datePrefix = !hasDate && c.created_at ? `[${c.created_at.slice(0, 10)}] ` : '';
      const line = `- ${datePrefix}${c.text}`;
      if (c.topic === 'rule') {
        if (ruleCharBudget + line.length <= 2000 || goalLines.length === 0) {
          goalLines.push(line);
          ruleCharBudget += line.length + 1;
        }
      } else if (c.topic === 'preference') {
        if (prefCharBudget + line.length <= 2400 || prefLines.length === 0) {
          prefLines.push(line);
          prefCharBudget += line.length + 1;
        }
      } else if (factCharBudget + line.length <= 4200 || factLines.length === 0) {
        factLines.push(line);
        factCharBudget += line.length + 1;
      }
    }

    const activeLongTermGoals = this.db
      .prepare(
        `SELECT title, subtitle FROM goals
         WHERE status = 'active' AND kind = 'goal'
         ORDER BY created_at ASC, rowid ASC
         LIMIT 8`,
      )
      .all() as Array<{ title: string; subtitle: string | null }>;
    for (const g of activeLongTermGoals) {
      goalLines.push(g.subtitle ? `- ${g.title}（${g.subtitle}）` : `- ${g.title}`);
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
      ...(prefLines.length > 0 ? prefLines : ['- （暂无固定偏好，相处中会慢慢记下）']),
      '',
      '## 长期约定',
      '',
      ...(goalLines.length > 0 ? goalLines : ['- （写下的长期关注与习惯，会陆续汇总到这里）']),
      '',
    ].join('\n');

    const entries: Array<readonly [IdentityDocKey, string]> = [
      ['IDENTITY.md', identityMd],
      ['SOUL.md', soulMd],
      ['USER.md', userMd],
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
              `INSERT INTO config_snapshots (id, target_path, sha256, content_json, actor, reason, created_at)
               VALUES (?, ?, ?, ?, 'agent', 'identity_doc_steward_sync', ?)`,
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
               SET content_md = ?, sha256 = ?, version = version + 1, updated_at = ?
               WHERE doc_key = ?`,
            )
            .run(contentMd, digest, nowIso, docKey);
        } else if (docKey === 'MEMORY.md' && existing.last_edited_by === 'user') {
          // ADR-0113: preserve user edits to MEMORY.md without permanently freezing steward
          // auto-projection — append only brand-new active core claims created after the edit.
          const normalizeMemoryLine = (raw: string): string =>
            raw
              .replace(/^\s*[-*]\s+/, '')
              .replace(/^\[\d{4}-\d{2}-\d{2}\]\s*/, '')
              .replace(/\s+/g, ' ')
              .trim()
              .toLowerCase();
          const existingNormalized = new Set(
            existing.content_md
              .split(/\r?\n/)
              .map(normalizeMemoryLine)
              .filter((line) => line.length >= 3),
          );
          const additions: string[] = [];
          for (const c of coreClaims) {
            if (c.text.includes('\uFFFD')) continue;
            if (userCoveredClaimIds.has(c.id)) continue;
            if (c.created_at <= existing.updated_at) continue;
            const norm = normalizeMemoryLine(c.text);
            if (!norm || existingNormalized.has(norm)) continue;
            existingNormalized.add(norm);
            const hasDate = /\b20\d{2}-\d{2}-\d{2}\b/.test(c.text);
            const datePrefix = !hasDate && c.created_at ? `[${c.created_at.slice(0, 10)}] ` : '';
            additions.push(`- ${datePrefix}${c.text}`);
          }
          if (additions.length === 0) continue;
          const mergedMd = `${existing.content_md.trimEnd()}\n${additions.join('\n')}\n`;
          const mergedDigest = sha256Hex(mergedMd);
          if (mergedDigest === existing.sha256) continue;
          this.db
            .prepare(
              `INSERT INTO config_snapshots (id, target_path, sha256, content_json, actor, reason, created_at)
               VALUES (?, ?, ?, ?, 'agent', 'identity_doc_steward_append', ?)`,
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
               SET content_md = ?, sha256 = ?, version = version + 1, updated_at = ?
               WHERE doc_key = ?`,
            )
            .run(mergedMd, mergedDigest, nowIso, docKey);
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
   * Reconciles a direct user edit to any of the four standing docs back into SQLite,
   * preserving a snapshot for one-click undo (and `claims` for MEMORY.md).
   */
  reconcileUserEdit(
    docKey: IdentityDocKey,
    newContentMd: string,
    nowIso = new Date().toISOString(),
  ): {
    readonly doc: IdentityDocRow;
    readonly reconciledClaims: number;
    readonly supersededClaims: number;
    readonly undo_available: boolean;
    readonly diff_md: string;
  } {
    const clean = newContentMd.trim() + '\n';
    const nextDigest = sha256Hex(clean);

    const stripDatePrefix = (raw: string): string =>
      raw.replace(/^\[\d{4}-\d{2}-\d{2}\]\s*/, '').trim();
    const normalizeForMatch = (raw: string): string =>
      stripDatePrefix(raw).replace(/\s+/g, ' ').trim().toLowerCase();
    const parseMemoryBullets = (
      md: string,
    ): Array<{
      readonly text: string;
      readonly topic: 'fact' | 'preference' | 'rule';
    }> => {
      const bullets: Array<{
        readonly text: string;
        readonly topic: 'fact' | 'preference' | 'rule';
      }> = [];
      let currentTopic: 'fact' | 'preference' | 'rule' = 'fact';
      for (const rawLine of md.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line.startsWith('## ')) {
          if (/偏好|习惯|preference/i.test(line)) currentTopic = 'preference';
          else if (/约定|规则|原则|rule|commitment/i.test(line)) currentTopic = 'rule';
          else currentTopic = 'fact';
          continue;
        }
        if (
          !/^[-*]\s+/.test(line) ||
          line.includes('(No pinned core facts yet)') ||
          /^[-*]\s+（/.test(line)
        ) {
          continue;
        }
        const stripped = stripDatePrefix(line.replace(/^[-*]\s+/, '').trim());
        if (stripped.length >= 2) {
          bullets.push({ text: stripped, topic: currentTopic });
        }
      }
      return bullets;
    };

    const parsedBullets = docKey === 'MEMORY.md' ? parseMemoryBullets(clean) : [];
    const nextBulletNorms = new Set(parsedBullets.map((b) => normalizeForMatch(b.text)));

    const { updatedDoc, previous, undoAvailable, supersededClaims } = withImmediateTx(
      this.db,
      () => {
        const existing = this.db
          .prepare('SELECT * FROM identity_docs WHERE doc_key = ?')
          .get(docKey) as IdentityDocRow | undefined;

        let hadSnapshot = false;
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
          hadSnapshot = true;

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

        let localSupersededClaims = 0;
        if (docKey === 'MEMORY.md' && existing) {
          const prevBullets = parseMemoryBullets(existing.content_md);
          const removedNorms = new Set(
            prevBullets
              .map((b) => normalizeForMatch(b.text))
              .filter((norm) => norm.length > 0 && !nextBulletNorms.has(norm)),
          );
          if (removedNorms.size > 0) {
            const activeCoreClaims = this.db
              .prepare("SELECT * FROM claims WHERE status = 'active' AND tier = 'core'")
              .all() as unknown as ClaimRow[];
            for (const claim of activeCoreClaims) {
              if (!removedNorms.has(normalizeForMatch(claim.text))) continue;
              const nextVersion = claim.version + 1;
              this.db
                .prepare(
                  `UPDATE claims
                   SET status = 'superseded',
                       invalid_at = COALESCE(invalid_at, ?),
                       version = ?,
                       updated_at = ?
                   WHERE id = ? AND status = 'active'`,
                )
                .run(nowIso, nextVersion, nowIso, claim.id);
              const updatedClaim = this.db
                .prepare('SELECT * FROM claims WHERE id = ?')
                .get(claim.id) as ClaimRow | undefined;
              if (updatedClaim) {
                this.db
                  .prepare(
                    `INSERT INTO claim_versions (
                       id, claim_id, version, parent_version, snapshot_json, diff_summary, actor, reason, created_at
                     ) VALUES (?, ?, ?, ?, ?, 'Superseded via MEMORY.md edit', 'user', 'removed_from_MEMORY.md', ?)`,
                  )
                  .run(
                    `clv_${randomUUID()}`,
                    claim.id,
                    nextVersion,
                    claim.version,
                    JSON.stringify(updatedClaim),
                    nowIso,
                  );
                appendEventLog(this.db, {
                  eventType: 'claim.updated',
                  entityType: 'claim',
                  entityId: claim.id,
                  payload: {
                    claim_id: claim.id,
                    topic: updatedClaim.topic,
                    tier: updatedClaim.tier,
                    version: nextVersion,
                    status: 'superseded',
                  },
                  createdAt: nowIso,
                });
                appendAuditLog(this.db, {
                  actor: 'user',
                  plane: 'steward',
                  action: 'claim.superseded',
                  targetRef: claim.id,
                  metadata: { version: nextVersion, reason: 'removed_from_MEMORY.md' },
                  timestamp: nowIso,
                });
                localSupersededClaims += 1;
              }
            }
          }
        }

        const reloaded = this.db
          .prepare('SELECT * FROM identity_docs WHERE doc_key = ?')
          .get(docKey) as IdentityDocRow | undefined;
        if (!reloaded) {
          throw new AiloraError('ERR_TX_INVARIANT', 'Missing identity doc after save');
        }
        return {
          updatedDoc: reloaded,
          previous: existing,
          undoAvailable: hadSnapshot,
          supersededClaims: localSupersededClaims,
        };
      },
    );

    let reconciledClaims = 0;
    if (docKey === 'MEMORY.md') {
      const existingCore = this.db
        .prepare("SELECT text FROM claims WHERE status = 'active' AND tier = 'core'")
        .all() as Array<{ text: string }>;
      const knownNorms = new Set(existingCore.map((r) => normalizeForMatch(r.text)));
      const activeGoals = this.db
        .prepare("SELECT title, subtitle FROM goals WHERE status = 'active' AND kind = 'goal'")
        .all() as Array<{ title: string; subtitle: string | null }>;
      for (const g of activeGoals) {
        knownNorms.add(normalizeForMatch(g.title));
        if (g.subtitle) knownNorms.add(normalizeForMatch(`${g.title}（${g.subtitle}）`));
      }

      // Check for previously core claims removed via MEMORY.md so one-click undo (or re-adding
      // the bullet) cleanly restores/re-activates the original claim with lineage intact.
      const restorableByNorm = new Map<string, ClaimRow>();
      const supersededCore = this.db
        .prepare(
          `SELECT c.*
           FROM claims c
           WHERE c.status = 'superseded'
             AND c.tier = 'core'
             AND EXISTS (
               SELECT 1 FROM claim_versions v
               WHERE v.claim_id = c.id
                 AND v.version = c.version
                 AND v.reason = 'removed_from_MEMORY.md'
             )
           ORDER BY c.updated_at DESC, c.rowid DESC
           LIMIT 200`,
        )
        .all() as unknown as ClaimRow[];
      for (const row of supersededCore) {
        const norm = normalizeForMatch(row.text);
        if (norm && !restorableByNorm.has(norm)) {
          restorableByNorm.set(norm, row);
        }
      }

      for (const bullet of parsedBullets) {
        const norm = normalizeForMatch(bullet.text);
        if (!norm || knownNorms.has(norm)) continue;
        knownNorms.add(norm);
        const restorable = restorableByNorm.get(norm);
        if (restorable) {
          this.steward.upsertClaim({
            id: restorable.id,
            topic: restorable.topic,
            tier: 'core',
            text: bullet.text,
            salience: restorable.salience,
            sensitivity: restorable.sensitivity,
            sourceMessageId: restorable.source_message_id,
            sourceQuote: restorable.source_quote,
            sourceUri: restorable.source_uri ?? `identity_docs/${docKey}`,
            validAt: restorable.valid_at,
            invalidAt: null,
            actor: 'user',
            reason: 'restored_from_MEMORY.md',
            nowIso,
          });
        } else {
          this.steward.upsertClaim({
            topic: bullet.topic,
            tier: 'core',
            text: bullet.text,
            sourceQuote: bullet.text,
            sourceUri: `identity_docs/${docKey}`,
            actor: 'user',
            reason: 'reconciled_from_MEMORY.md',
            nowIso,
          });
        }
        reconciledClaims += 1;
      }
    }

    return {
      doc: updatedDoc,
      reconciledClaims,
      supersededClaims,
      undo_available: undoAvailable,
      diff_md: previous ? buildLineDiff(previous.content_md, clean) : '（新建手稿）',
    };
  }

  getIdentityDocHistory(docKey: IdentityDocKey, limit = 20): readonly IdentityDocSnapshotRow[] {
    return this.db
      .prepare(
        `SELECT * FROM config_snapshots
         WHERE target_path = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(`identity_docs/${docKey}`, limit) as unknown as IdentityDocSnapshotRow[];
  }

  /**
   * Undoes the most recent edit to a standing doc by restoring the newest prior snapshot.
   * The current state is snapshotted first so the undo itself remains reversible.
   */
  undoLastIdentityDocEdit(
    docKey: IdentityDocKey,
    nowIso = new Date().toISOString(),
  ): {
    readonly ok: boolean;
    readonly doc?: IdentityDocRow | undefined;
    readonly error?: string | undefined;
  } {
    const snapshot = this.db
      .prepare(
        `SELECT * FROM config_snapshots
         WHERE target_path = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(`identity_docs/${docKey}`) as IdentityDocSnapshotRow | undefined;
    if (!snapshot) return { ok: false, error: '没有可撤销的修改。' };
    let parsed: { content_md?: string };
    try {
      parsed = JSON.parse(snapshot.content_json) as { content_md?: string };
    } catch {
      return { ok: false, error: '旧版本内容无法读取。' };
    }
    if (typeof parsed.content_md !== 'string') {
      return { ok: false, error: '旧版本内容无法读取。' };
    }
    const result = this.reconcileUserEdit(docKey, parsed.content_md, nowIso);
    appendAuditLog(this.db, {
      actor: 'user',
      plane: 'steward',
      action: 'identity_doc.undone',
      targetRef: docKey,
      metadata: { restored_snapshot: snapshot.id },
      timestamp: nowIso,
    });
    return { ok: true, doc: result.doc };
  }
}

export function listMemoryFiles(dataDir: string): readonly string[] {
  const root = join(dataDir, 'memory');
  if (!existsSync(root)) return [];
  try {
    return readdirSync(root).slice(0, 200);
  } catch {
    return [];
  }
}

export function readAlignmentFile(dataDir: string): string {
  const abs = join(dataDir, 'memory', 'ALIGNMENT.md');
  if (!existsSync(abs)) return '';
  try {
    return readFileSync(abs, 'utf8').trim();
  } catch {
    return '';
  }
}
