import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  INLINE_MEMORY_DOCUMENTS,
  PERSONALITY_PROPOSAL_DOCUMENTS,
  type InlineMemoryDocument,
  type PersonalityProposalDocument,
} from '@ailora/protocol';
import {
  SYSTEM_META_KEYS,
  parseDailyBudgetDirective,
  readSystemMeta,
} from '../config/system-meta.js';
import { appendAuditLog, appendEventLog, withImmediateTx } from '../db/index.js';
import type { IdentityDocKey, IdentityDocRow, IdentityAndMarkdownProjector } from './projector.js';

export const PROACTIVE_PREFERENCES_RELATIVE_PATH = 'memory/PROACTIVE_PREFERENCES.md';
export const PROACTIVE_PREFERENCES_HEADER = [
  '# 主动联系偏好',
  '',
  '> 这份文件由 Ailora 在对话里维护，你也可以直接修改。只记录「什么时候找你、什么时候别打扰」。',
  '',
].join('\n');

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function normalizeMarkdown(text: string): string {
  return `${text.trim()}\n`;
}

function sanitizePreferenceKey(raw: string): string {
  const key = raw
    .replace(/[\r\n#]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  if (!key) {
    throw new AiloraError('ERR_VALIDATION', 'Preference key must not be empty');
  }
  return key;
}

function sanitizePreferenceValue(raw: string): string {
  const value = raw.trim().slice(0, 2000);
  if (!value) {
    throw new AiloraError('ERR_VALIDATION', 'Preference value must not be empty');
  }
  return value;
}

function readOrInitPreferences(absPath: string): string {
  if (!existsSync(absPath)) return PROACTIVE_PREFERENCES_HEADER;
  const raw = readFileSync(absPath, 'utf8');
  return raw.trim().length > 0 ? raw : PROACTIVE_PREFERENCES_HEADER;
}

export function readProactivePreferences(dataDir: string, maxChars = 4000): string {
  const absPath = join(dataDir, PROACTIVE_PREFERENCES_RELATIVE_PATH);
  if (!existsSync(absPath)) return '';
  try {
    return readFileSync(absPath, 'utf8').trim().slice(0, maxChars);
  } catch {
    return '';
  }
}

function replacePreferenceSection(
  existing: string,
  key: string,
  value: string,
  nowIso: string,
): string {
  const body = existing.trimEnd();
  const section = [`## ${key}`, '', value, '', `_更新于 ${nowIso.slice(0, 10)}_`, ''].join('\n');
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const sectionPattern = new RegExp(`^## ${escaped}\\s*$[\\s\\S]*?(?=^## |(?![\\s\\S]))`, 'm');
  if (sectionPattern.test(body)) {
    return `${body.replace(sectionPattern, section)}\n`;
  }
  const separator = body.length > 0 ? `${body}\n\n` : '';
  return `${separator}${section}`;
}

/**
 * A simple line diff used for readable preference and personality review. It is not a
 * patch format; it exists so the user sees exactly what will change before approving.
 */
export function buildLineDiff(before: string, after: string, contextLines = 2): string {
  const beforeLines = before.split('\n').slice(0, 600);
  const afterLines = after.split('\n').slice(0, 600);
  const n = beforeLines.length;
  const m = afterLines.length;
  const lcs: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));

  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      lcs[i]![j] =
        beforeLines[i] === afterLines[j]
          ? (lcs[i + 1]![j + 1] ?? 0) + 1
          : Math.max(lcs[i + 1]![j] ?? 0, lcs[i]![j + 1] ?? 0);
    }
  }

  type Op = { readonly kind: 'same' | 'add' | 'del'; readonly text: string };
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (beforeLines[i] === afterLines[j]) {
      ops.push({ kind: 'same', text: beforeLines[i] ?? '' });
      i += 1;
      j += 1;
    } else if ((lcs[i + 1]![j] ?? 0) >= (lcs[i]![j + 1] ?? 0)) {
      ops.push({ kind: 'del', text: beforeLines[i] ?? '' });
      i += 1;
    } else {
      ops.push({ kind: 'add', text: afterLines[j] ?? '' });
      j += 1;
    }
  }
  while (i < n) {
    ops.push({ kind: 'del', text: beforeLines[i] ?? '' });
    i += 1;
  }
  while (j < m) {
    ops.push({ kind: 'add', text: afterLines[j] ?? '' });
    j += 1;
  }

  const changed = ops
    .map((op, index) => ({ ...op, index }))
    .filter((op) => op.kind !== 'same')
    .map((op) => op.index);

  if (changed.length === 0) return '（没有变化）';

  const keep = new Set<number>();
  for (const index of changed) {
    for (let k = index - contextLines; k <= index + contextLines; k += 1) {
      if (k >= 0 && k < ops.length) keep.add(k);
    }
  }

  const lines: string[] = [];
  let last = -1;
  for (let index = 0; index < ops.length; index += 1) {
    if (!keep.has(index)) continue;
    if (last !== -1 && index > last + 1) lines.push('…');
    const op = ops[index]!;
    lines.push(`${op.kind === 'add' ? '+' : op.kind === 'del' ? '-' : ' '}${op.text}`);
    last = index;
  }
  return ['```diff', ...lines, '```'].join('\n');
}

export interface PreferenceUpdateResult {
  readonly ok: true;
  readonly key: string;
  readonly path: string;
  readonly changed: boolean;
  readonly before: string;
  readonly after: string;
  readonly diff_md: string;
}

/**
 * Updates one managed section of `memory/PROACTIVE_PREFERENCES.md`. This is the only
 * preference write path the conversational Turn may call; arbitrary file paths are rejected
 * before this function is reached.
 */
export function updateProactivePreference(params: {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly key: string;
  readonly value: string;
  readonly note?: string | undefined;
  readonly threadId?: string | undefined;
  readonly nowIso?: string | undefined;
}): PreferenceUpdateResult {
  const key = sanitizePreferenceKey(params.key);
  const value = sanitizePreferenceValue(params.value);
  const nowIso = params.nowIso ?? new Date().toISOString();
  const memoryDir = join(params.dataDir, 'memory');
  const absPath = join(params.dataDir, PROACTIVE_PREFERENCES_RELATIVE_PATH);
  mkdirSync(memoryDir, { recursive: true });

  const before = readOrInitPreferences(absPath);
  const after = replacePreferenceSection(before, key, value, nowIso);
  const changed = before.trimEnd() !== after.trimEnd();
  const diff = buildLineDiff(before, after);

  if (changed) {
    const tempPath = `${absPath}.tmp-${process.pid}`;
    writeFileSync(tempPath, after, 'utf8');
    renameSync(tempPath, absPath);
  }

  const budgetDirective =
    parseDailyBudgetDirective(value) ?? parseDailyBudgetDirective(`${key} ${value}`);

  withImmediateTx(params.db, () => {
    if (budgetDirective !== null) {
      let prefs: Record<string, unknown> = {};
      const rawPrefs = readSystemMeta(params.db, SYSTEM_META_KEYS.uiPrefs);
      if (rawPrefs) {
        try {
          const parsed = JSON.parse(rawPrefs) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            prefs = parsed as Record<string, unknown>;
          }
        } catch {
          prefs = {};
        }
      }
      prefs['max_proactive_per_day'] = budgetDirective;
      params.db
        .prepare(
          `INSERT INTO system_meta (key, value, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        )
        .run(SYSTEM_META_KEYS.uiPrefs, JSON.stringify(prefs), nowIso);
    }
    appendAuditLog(params.db, {
      actor: 'user',
      plane: 'interaction',
      action: 'memory.preference.updated',
      targetRef: PROACTIVE_PREFERENCES_RELATIVE_PATH,
      metadata: {
        key,
        value,
        note: params.note ?? null,
        thread_id: params.threadId ?? null,
        diff,
      },
      timestamp: nowIso,
    });
    appendEventLog(params.db, {
      eventType: 'identity.updated',
      entityType: 'standing_doc',
      entityId: PROACTIVE_PREFERENCES_RELATIVE_PATH,
      payload: {
        doc_key: PROACTIVE_PREFERENCES_RELATIVE_PATH,
        kind: 'preference',
        key,
        actor: 'user',
      },
      createdAt: nowIso,
    });
  });

  return {
    ok: true,
    key,
    path: PROACTIVE_PREFERENCES_RELATIVE_PATH,
    changed,
    before,
    after,
    diff_md: diff,
  };
}

export interface PersonalityProposalRow {
  readonly id: string;
  readonly thread_id: string | null;
  readonly run_id: string | null;
  readonly doc_key: PersonalityProposalDocument;
  readonly base_sha256: string;
  readonly proposed_content_md: string;
  readonly diff_md: string;
  readonly reason_md: string;
  readonly status: 'pending' | 'approved' | 'rejected' | 'stale';
  readonly decided_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly card_id?: string | null | undefined;
  readonly card_message_id?: string | null | undefined;
}

function isProposalDocKey(value: string): value is PersonalityProposalDocument {
  return (PERSONALITY_PROPOSAL_DOCUMENTS as readonly string[]).includes(value);
}

/**
 * Familiarity updates are on by default and govern the three conversational manuscripts
 * (USER.md / SOUL.md / IDENTITY.md). MEMORY.md keeps its own automatic lifecycle.
 */
export function isPersonalityAutoApproveEnabled(db: DatabaseSync): boolean {
  try {
    const raw = readSystemMeta(db, SYSTEM_META_KEYS.uiPrefs);
    if (!raw) return true;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return parsed['auto_approve_personality_edits'] !== false;
  } catch {
    return true;
  }
}

export function shouldAutoApprovePersonalityDoc(db: DatabaseSync, docKey: string): boolean {
  return (
    (docKey === 'USER.md' || docKey === 'SOUL.md' || docKey === 'IDENTITY.md') &&
    isPersonalityAutoApproveEnabled(db)
  );
}

export function linkPersonalityProposalCard(
  db: DatabaseSync,
  proposalId: string,
  cardId: string,
  cardMessageId: string,
): void {
  db.prepare(
    'UPDATE personality_proposals SET card_id = ?, card_message_id = ?, updated_at = ? WHERE id = ?',
  ).run(cardId, cardMessageId, new Date().toISOString(), proposalId);
}

function resolveLinkedProposalCard(
  db: DatabaseSync,
  proposal: PersonalityProposalRow,
  cardStatus: 'answered' | 'expired',
  decision: 'approve' | 'reject' | null,
  nowIso: string,
): void {
  if (!proposal.card_id && !proposal.card_message_id) return;
  const card = db
    .prepare(
      `SELECT id, message_id FROM interaction_cards
       WHERE id = ? OR message_id = ? LIMIT 1`,
    )
    .get(proposal.card_id ?? '', proposal.card_message_id ?? '') as
    { id: string; message_id: string } | undefined;
  if (!card) return;
  db.prepare(
    `UPDATE interaction_cards
     SET status = ?, resolved_at = COALESCE(resolved_at, ?), updated_at = ?
     WHERE id = ?`,
  ).run(cardStatus, nowIso, nowIso, card.id);
  const msgRow = db
    .prepare('SELECT content_json FROM messages WHERE id = ?')
    .get(card.message_id) as { content_json: string } | undefined;
  if (msgRow) {
    try {
      const obj = JSON.parse(msgRow.content_json) as Record<string, unknown>;
      obj['status'] = cardStatus;
      obj['resolved_at'] = nowIso;
      if (decision) obj['selected_value'] = decision;
      db.prepare('UPDATE messages SET content_json = ? WHERE id = ?').run(
        JSON.stringify(obj),
        card.message_id,
      );
    } catch {
      // Ignore malformed legacy content
    }
  }
  appendEventLog(db, {
    eventType: 'card.updated',
    entityType: 'card',
    entityId: card.id,
    payload: {
      card_id: card.id,
      message_id: card.message_id,
      thread_id: proposal.thread_id,
      status: cardStatus,
      decision,
    },
    createdAt: nowIso,
  });
}

/**
 * Creates a pending edit proposal. It never writes the standing document: an authenticated
 * out-of-band decision must approve it first (`POST /api/identity/proposals/:id/decide`).
 */
export function createPersonalityProposal(params: {
  readonly db: DatabaseSync;
  readonly docKey: string;
  readonly proposedContentMd: string;
  readonly reason?: string | undefined;
  readonly threadId?: string | undefined;
  readonly runId?: string | undefined;
  readonly nowIso?: string | undefined;
}): {
  readonly ok: boolean;
  readonly proposal_id?: string;
  readonly doc_key?: PersonalityProposalDocument;
  readonly diff_md?: string;
  readonly requires_confirmation?: true;
  readonly error?: string;
} {
  if (!isProposalDocKey(params.docKey)) {
    return {
      ok: false,
      error: `只可提议修改 ${PERSONALITY_PROPOSAL_DOCUMENTS.join(' 或 ')}。`,
    };
  }
  const nowIso = params.nowIso ?? new Date().toISOString();
  const current = params.db
    .prepare('SELECT * FROM identity_docs WHERE doc_key = ?')
    .get(params.docKey) as IdentityDocRow | undefined;
  if (!current) {
    return { ok: false, error: '这份文档还没有生成，暂时无法提议修改。' };
  }
  const proposed = normalizeMarkdown(params.proposedContentMd);
  if (proposed.trim() === current.content_md.trim()) {
    return { ok: false, error: '提议内容与现在一致，没有需要修改的地方。' };
  }
  const id = `pp_${randomUUID()}`;
  const diff = buildLineDiff(current.content_md, proposed);
  const reason = (params.reason ?? '').trim().slice(0, 1000);

  withImmediateTx(params.db, () => {
    params.db
      .prepare(
        `INSERT INTO personality_proposals (
           id, thread_id, run_id, doc_key, base_sha256, proposed_content_md,
           diff_md, reason_md, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(
        id,
        params.threadId ?? null,
        params.runId ?? null,
        params.docKey,
        current.sha256,
        proposed,
        diff,
        reason,
        nowIso,
        nowIso,
      );
    appendAuditLog(params.db, {
      actor: 'user',
      plane: 'interaction',
      action: 'identity.proposal.created',
      targetRef: id,
      metadata: { doc_key: params.docKey, base_sha256: current.sha256, reason },
      timestamp: nowIso,
    });
    appendEventLog(params.db, {
      eventType: 'identity.updated',
      entityType: 'identity_proposal',
      entityId: id,
      payload: { proposal_id: id, doc_key: params.docKey, status: 'pending' },
      createdAt: nowIso,
    });
  });

  return {
    ok: true,
    proposal_id: id,
    doc_key: params.docKey,
    diff_md: diff,
    requires_confirmation: true,
  };
}

export function getPersonalityProposal(
  db: DatabaseSync,
  proposalId: string,
): PersonalityProposalRow | null {
  const row = db.prepare('SELECT * FROM personality_proposals WHERE id = ?').get(proposalId) as
    PersonalityProposalRow | undefined;
  return row ?? null;
}

/**
 * Applies or rejects a proposal. Approval re-reads the live document and refuses to
 * clobber an edit that landed after the proposal was created (status becomes `stale`).
 */
export function decidePersonalityProposal(params: {
  readonly db: DatabaseSync;
  readonly projector: IdentityAndMarkdownProjector;
  readonly proposalId: string;
  readonly decision: 'approve' | 'reject';
  readonly actor?: 'user' | 'system' | undefined;
  readonly nowIso?: string | undefined;
}): {
  readonly ok: boolean;
  readonly status: 'approved' | 'rejected' | 'stale' | 'missing' | 'already_decided';
  readonly doc?: IdentityDocRow | undefined;
} {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const actor = params.actor ?? 'user';
  const proposal = getPersonalityProposal(params.db, params.proposalId);
  if (!proposal) return { ok: false, status: 'missing' };
  if (proposal.status !== 'pending') return { ok: false, status: 'already_decided' };

  if (params.decision === 'reject') {
    withImmediateTx(params.db, () => {
      params.db
        .prepare(
          `UPDATE personality_proposals
           SET status = 'rejected', decided_at = ?, updated_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .run(nowIso, nowIso, proposal.id);
      appendAuditLog(params.db, {
        actor,
        plane: 'interaction',
        action: 'identity.proposal.rejected',
        targetRef: proposal.id,
        metadata: { doc_key: proposal.doc_key },
        timestamp: nowIso,
      });
      resolveLinkedProposalCard(params.db, proposal, 'answered', 'reject', nowIso);
      appendEventLog(params.db, {
        eventType: 'identity.updated',
        entityType: 'identity_proposal',
        entityId: proposal.id,
        payload: { proposal_id: proposal.id, doc_key: proposal.doc_key, status: 'rejected' },
        createdAt: nowIso,
      });
    });
    return { ok: true, status: 'rejected' };
  }

  const current = params.db
    .prepare('SELECT * FROM identity_docs WHERE doc_key = ?')
    .get(proposal.doc_key) as IdentityDocRow | undefined;
  if (!current || current.sha256 !== proposal.base_sha256) {
    withImmediateTx(params.db, () => {
      params.db
        .prepare(
          `UPDATE personality_proposals
           SET status = 'stale', decided_at = ?, updated_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .run(nowIso, nowIso, proposal.id);
      appendAuditLog(params.db, {
        actor: 'system',
        plane: 'interaction',
        action: 'identity.proposal.stale',
        targetRef: proposal.id,
        metadata: { doc_key: proposal.doc_key },
        timestamp: nowIso,
      });
      resolveLinkedProposalCard(params.db, proposal, 'expired', null, nowIso);
    });
    return { ok: false, status: 'stale' };
  }

  const reconciled = params.projector.reconcileUserEdit(
    proposal.doc_key as IdentityDocKey,
    proposal.proposed_content_md,
    nowIso,
  );
  withImmediateTx(params.db, () => {
    params.db
      .prepare(
        `UPDATE personality_proposals
         SET status = 'approved', decided_at = ?, updated_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(nowIso, nowIso, proposal.id);
    appendAuditLog(params.db, {
      actor,
      plane: 'interaction',
      action: actor === 'system' ? 'identity.proposal.auto_approved' : 'identity.proposal.approved',
      targetRef: proposal.id,
      metadata: { doc_key: proposal.doc_key, sha256: reconciled.doc.sha256 },
      timestamp: nowIso,
    });
    resolveLinkedProposalCard(params.db, proposal, 'answered', 'approve', nowIso);
    appendEventLog(params.db, {
      eventType: 'identity.updated',
      entityType: 'identity_proposal',
      entityId: proposal.id,
      payload: {
        proposal_id: proposal.id,
        doc_key: proposal.doc_key,
        status: 'approved',
        sha256: reconciled.doc.sha256,
      },
      createdAt: nowIso,
    });
  });

  return { ok: true, status: 'approved', doc: reconciled.doc };
}

export function isInlineMemoryDocument(value: string): value is InlineMemoryDocument {
  return (INLINE_MEMORY_DOCUMENTS as readonly string[]).includes(value);
}

export function preferenceDigest(dataDir: string): string {
  return sha256Hex(readProactivePreferences(dataDir, 4000));
}
