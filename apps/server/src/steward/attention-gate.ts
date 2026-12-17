import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { AiloraError, shouldSurfaceAttention, type FocusMode } from '@ailora/protocol';
import { SYSTEM_META_KEYS, readSystemMeta } from '../config/system-meta.js';
import { appendAuditLog, appendEventLog, withImmediateTx } from '../db/index.js';

export type AttentionKind = 'approval' | 'digest' | 'run_alert';
export type SurfaceTarget = 'capsule' | 'digest' | 'goals' | 'archive';
export type AttentionFeedback = 'accepted' | 'ignored' | 'snoozed';

export interface AttentionQueueRow {
  readonly id: string;
  readonly kind: AttentionKind;
  readonly ref_id: string;
  readonly title: string;
  readonly urgency: number;
  readonly actionability: number;
  readonly surface_target: SurfaceTarget;
  readonly min_focus_mode: FocusMode;
  readonly expires_at: string | null;
  readonly resolved_at: string | null;
  readonly created_at: string;
  readonly dedupe_key?: string | null;
  readonly suppressed_reason?: string | null;
  readonly feedback?: AttentionFeedback | null;
  readonly feedback_at?: string | null;
  readonly score?: number;
}

export interface AttentionCandidateInput {
  readonly kind: AttentionKind;
  readonly refId: string;
  readonly title: string;
  readonly urgency: number;
  readonly actionability: number;
  readonly requiresExplicitApproval?: boolean | undefined;
  readonly userRequested?: boolean | undefined;
  readonly isGoalTrackerUpdate?: boolean | undefined;
  readonly dedupeKey?: string | null | undefined;
  readonly expiresAt?: string | null | undefined;
  readonly cooldownHours?: number | undefined;
  readonly nowIso?: string | undefined;
}

export interface ProactivePolicy {
  readonly quietStart: string | null;
  readonly quietEnd: string | null;
  readonly proactiveDisabled: boolean;
}

/**
 * Parses the human-edited `memory/PROACTIVE_PREFERENCES.md` for optional numeric/quiet-hour
 * directives. The file is always readable by the user and writable through chat only.
 */
export function readProactivePolicy(dataDir: string | undefined): ProactivePolicy {
  const empty: ProactivePolicy = {
    quietStart: null,
    quietEnd: null,
    proactiveDisabled: false,
  };
  if (!dataDir) return empty;
  const abs = join(dataDir, 'memory', 'PROACTIVE_PREFERENCES.md');
  if (!existsSync(abs)) return empty;
  let text = '';
  try {
    text = readFileSync(abs, 'utf8');
  } catch {
    return empty;
  }
  const quietMatch =
    /静默(?:时段|时间)\s*[:：]?\s*(\d{1,2}:\d{2})\s*[-~至到–]\s*(\d{1,2}:\d{2})/.exec(text) ??
    /quiet\s+hours\s*[:：]?\s*(\d{1,2}:\d{2})\s*[-~to]+\s*(\d{1,2}:\d{2})/i.exec(text);
  const disabled = /(?:暂停|关闭|停止)主动(?:联系|提醒|打扰)/.test(text);
  return {
    quietStart: quietMatch?.[1] ?? null,
    quietEnd: quietMatch?.[2] ?? null,
    proactiveDisabled: disabled,
  };
}

interface AttentionWeights {
  readonly debt: number;
  readonly accepted: number;
  readonly ignored: number;
}

function readWeights(db: DatabaseSync): AttentionWeights {
  const raw = readSystemMeta(db, SYSTEM_META_KEYS.attentionFeedback);
  if (!raw) return { debt: 0, accepted: 0, ignored: 0 };
  try {
    const parsed = JSON.parse(raw) as Partial<AttentionWeights>;
    return {
      debt: Math.max(0, Math.min(20, Number(parsed.debt ?? 0) || 0)),
      accepted: Math.max(0, Number(parsed.accepted ?? 0) || 0),
      ignored: Math.max(0, Number(parsed.ignored ?? 0) || 0),
    };
  } catch {
    return { debt: 0, accepted: 0, ignored: 0 };
  }
}

function writeWeights(db: DatabaseSync, weights: AttentionWeights, nowIso: string): void {
  db.prepare(
    `INSERT INTO system_meta (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(SYSTEM_META_KEYS.attentionFeedback, JSON.stringify(weights), nowIso);
}

/**
 * Standalone Attention Gate (ADR-0022): decides whether a candidate may interrupt the user.
 * It enforces focus mode, quiet hours, daily interruption budget, dedupe/cooldown, expiry and
 * feedback-learned debt. It never composes or rewrites user-facing prose.
 */
export class AttentionGate {
  constructor(
    private readonly db: DatabaseSync,
    private readonly options: { readonly dataDir?: string | undefined } = {},
  ) {}

  evaluateAndEnqueue(input: AttentionCandidateInput): AttentionQueueRow {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso) || Date.now();
    const todayDate = nowIso.slice(0, 10);

    return withImmediateTx(this.db, () => {
      // Expire unresolved items whose shelf-life has passed before dedupe.
      this.db
        .prepare(
          `UPDATE attention_queue
           SET resolved_at = ?, suppressed_reason = COALESCE(suppressed_reason, 'expired')
           WHERE resolved_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?`,
        )
        .run(nowIso, nowIso);

      let cooldownRecent: AttentionQueueRow | undefined;
      if (input.dedupeKey) {
        const existing = this.db
          .prepare(
            `SELECT * FROM attention_queue
             WHERE dedupe_key = ? AND resolved_at IS NULL
             ORDER BY created_at DESC LIMIT 1`,
          )
          .get(input.dedupeKey) as AttentionQueueRow | undefined;
        if (existing) {
          appendAuditLog(this.db, {
            actor: 'system:attention-gate',
            plane: 'steward',
            action: 'attention.deduplicated',
            targetRef: existing.id,
            metadata: {
              kind: input.kind,
              ref_id: input.refId,
              dedupe_key: input.dedupeKey,
              reused_attention_id: existing.id,
              surface_target: existing.surface_target,
            },
            timestamp: nowIso,
          });
          return existing;
        }

        if (input.cooldownHours && input.cooldownHours > 0) {
          const cutoff = new Date(nowMs - input.cooldownHours * 60 * 60 * 1000).toISOString();
          // Cooldown suppresses a fresh alert in the window; it never returns/reuses a
          // resolved or expired row (which would resurface stale content).
          cooldownRecent = this.db
            .prepare(
              `SELECT * FROM attention_queue
               WHERE dedupe_key = ? AND created_at >= ?
               ORDER BY created_at DESC LIMIT 1`,
            )
            .get(input.dedupeKey, cutoff) as AttentionQueueRow | undefined;
        }
      }

      const state = this.db
        .prepare(
          `SELECT focus_mode, timezone, interruption_budget_daily, interrupts_today, budget_reset_date
           FROM user_state WHERE id = 1`,
        )
        .get() as
        | {
            focus_mode: FocusMode;
            timezone: string;
            interruption_budget_daily: number;
            interrupts_today: number;
            budget_reset_date: string;
          }
        | undefined;
      if (!state) {
        throw new AiloraError('ERR_TX_INVARIANT', 'Singleton user_state row missing');
      }

      const prefs = loadUiPrefs(this.db);
      const filePolicy = readProactivePolicy(this.options.dataDir);

      let interruptsToday = state.interrupts_today;
      if (state.budget_reset_date !== todayDate) {
        interruptsToday = 0;
        this.db
          .prepare(
            'UPDATE user_state SET interrupts_today = 0, budget_reset_date = ?, updated_at = ? WHERE id = 1',
          )
          .run(todayDate, nowIso);
      }

      const baseLimit = resolveEffectiveDailyLimit(this.db);
      const proactiveAllowed = prefs.proactive_reminders_enabled && !filePolicy.proactiveDisabled;
      const effectiveDailyLimit = proactiveAllowed ? Math.max(0, Math.min(999, baseLimit)) : 0;
      const quietStart = filePolicy.quietStart ?? prefs.quiet_hours_start;
      const quietEnd = filePolicy.quietEnd ?? prefs.quiet_hours_end;
      const quietEnabled = Boolean(filePolicy.quietStart) || prefs.quiet_hours_enabled;
      const inQuietHours =
        quietEnabled && isIsoInQuietHours(nowIso, quietStart, quietEnd, state.timezone);

      const weights = readWeights(this.db);
      const rawScore =
        Math.max(0, Math.min(1, input.urgency)) * Math.max(0, Math.min(1, input.actionability));
      const score = Math.max(0, Math.min(1, rawScore - weights.debt * 0.035));
      const requiresApproval = input.requiresExplicitApproval === true;
      const userRequested = input.userRequested === true;
      const surfaceNow = shouldSurfaceAttention(state.focus_mode, input.urgency, requiresApproval);
      const budgetRemaining = interruptsToday < effectiveDailyLimit;
      const cooldownPenalty = weights.ignored >= 5 && weights.ignored > weights.accepted * 2;

      let surfaceTarget: SurfaceTarget = 'archive';
      let minFocusMode: FocusMode = 'life';
      let suppressedReason: string | null = null;

      if (input.expiresAt && Date.parse(input.expiresAt) <= nowMs) {
        // Expiry is checked before every exemption: an expired candidate must never surface
        // as a capsule (including explicit reminders and approval-required cards).
        surfaceTarget = 'archive';
        suppressedReason = 'expired';
      } else if (cooldownRecent) {
        surfaceTarget = 'archive';
        suppressedReason = 'cooldown';
      } else if (userRequested) {
        // Explicit user-requested reminders are exempt from proactive preferences/quiet hours.
        surfaceTarget = 'capsule';
        minFocusMode = 'deep_focus';
      } else if (requiresApproval && (surfaceNow || input.urgency >= 0.85)) {
        surfaceTarget = 'capsule';
        minFocusMode = 'deep_focus';
      } else if (input.isGoalTrackerUpdate) {
        surfaceTarget = 'goals';
        minFocusMode = 'work';
      } else if (inQuietHours && input.urgency < 0.95) {
        surfaceTarget = 'archive';
        suppressedReason = 'quiet_hours';
      } else if (!proactiveAllowed) {
        surfaceTarget = 'archive';
        suppressedReason = 'proactive_preferences';
      } else if (!budgetRemaining) {
        surfaceTarget = 'digest';
        suppressedReason = 'daily_budget_exhausted';
      } else if (!surfaceNow) {
        surfaceTarget = 'digest';
        suppressedReason = 'focus_mode';
      } else if (cooldownPenalty && input.urgency < 0.9) {
        surfaceTarget = 'digest';
        suppressedReason = 'feedback_cooldown';
      } else if (input.actionability >= 0.6 && score > 0.08) {
        surfaceTarget = 'capsule';
        minFocusMode = state.focus_mode;
      } else {
        surfaceTarget = 'digest';
        suppressedReason = 'low_actionability';
      }

      const id = `att_${randomUUID()}`;
      this.db
        .prepare(
          `INSERT INTO attention_queue (
             id, kind, ref_id, title, urgency, actionability,
             surface_target, min_focus_mode, expires_at, created_at,
             dedupe_key, suppressed_reason, score, resolved_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.kind,
          input.refId,
          input.title,
          input.urgency,
          input.actionability,
          surfaceTarget,
          minFocusMode,
          input.expiresAt ?? null,
          nowIso,
          input.dedupeKey ?? null,
          suppressedReason,
          score,
          suppressedReason === 'cooldown' ? nowIso : null,
        );

      if (surfaceTarget === 'capsule') {
        this.db
          .prepare(
            'UPDATE user_state SET interrupts_today = interrupts_today + 1, updated_at = ? WHERE id = 1',
          )
          .run(nowIso);
      }

      appendEventLog(this.db, {
        eventType: 'capsule.updated',
        entityType: 'attention',
        entityId: id,
        payload: {
          attention_id: id,
          kind: input.kind,
          surface_target: surfaceTarget,
          suppressed_reason: suppressedReason,
          title: input.title,
        },
        createdAt: nowIso,
      });
      appendAuditLog(this.db, {
        actor: 'system:attention-gate',
        plane: 'steward',
        action: 'attention.enqueued',
        targetRef: id,
        metadata: {
          kind: input.kind,
          ref_id: input.refId,
          surface_target: surfaceTarget,
          suppressed_reason: suppressedReason,
          user_requested: userRequested,
          requires_explicit_approval: requiresApproval,
        },
        timestamp: nowIso,
      });

      if (cooldownRecent) {
        appendAuditLog(this.db, {
          actor: 'system:attention-gate',
          plane: 'steward',
          action: 'attention.cooldown_suppressed',
          targetRef: cooldownRecent.id,
          metadata: {
            kind: input.kind,
            ref_id: input.refId,
            dedupe_key: input.dedupeKey ?? null,
            cooldown_hours: input.cooldownHours ?? null,
            new_attention_id: id,
            surface_target: surfaceTarget,
            suppressed_reason: suppressedReason,
          },
          timestamp: nowIso,
        });
      }

      const created = this.db.prepare('SELECT * FROM attention_queue WHERE id = ?').get(id) as
        AttentionQueueRow | undefined;
      if (!created) {
        throw new AiloraError('ERR_TX_INVARIANT', 'Missing attention_queue row after insert');
      }
      return created;
    });
  }

  getCapsuleItems(limit = 20, nowIso = new Date().toISOString()): readonly AttentionQueueRow[] {
    return this.db
      .prepare(
        `SELECT * FROM attention_queue
         WHERE resolved_at IS NULL AND surface_target = 'capsule'
           AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY urgency DESC, created_at DESC LIMIT ?`,
      )
      .all(nowIso, limit) as unknown as AttentionQueueRow[];
  }

  /** Non-intrusive digest items the user can revisit when they open the panel. */
  getDigestItems(limit = 30, nowIso = new Date().toISOString()): readonly AttentionQueueRow[] {
    return this.db
      .prepare(
        `SELECT * FROM attention_queue
         WHERE resolved_at IS NULL AND surface_target = 'digest'
           AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(nowIso, limit) as unknown as AttentionQueueRow[];
  }

  /** Records accept/ignore/snooze feedback and adjusts interruption debt (no UI nagging). */
  recordFeedback(
    attentionId: string,
    feedback: AttentionFeedback,
    nowIso = new Date().toISOString(),
  ): AttentionQueueRow {
    return withImmediateTx(this.db, () => {
      const row = this.db.prepare('SELECT * FROM attention_queue WHERE id = ?').get(attentionId) as
        AttentionQueueRow | undefined;
      if (!row) {
        throw new AiloraError('ERR_NOT_FOUND', `Attention item "${attentionId}" not found`);
      }
      const weights = readWeights(this.db);
      const next: AttentionWeights =
        feedback === 'accepted'
          ? {
              debt: Math.max(0, weights.debt - 1),
              accepted: weights.accepted + 1,
              ignored: weights.ignored,
            }
          : {
              debt: Math.min(20, weights.debt + (feedback === 'ignored' ? 2 : 1)),
              accepted: weights.accepted,
              ignored: weights.ignored + (feedback === 'ignored' ? 1 : 0),
            };
      this.db
        .prepare('UPDATE attention_queue SET feedback = ?, feedback_at = ? WHERE id = ?')
        .run(feedback, nowIso, attentionId);
      writeWeights(this.db, next, nowIso);
      const updated = this.db
        .prepare('SELECT * FROM attention_queue WHERE id = ?')
        .get(attentionId) as AttentionQueueRow | undefined;
      if (!updated) {
        throw new AiloraError('ERR_TX_INVARIANT', 'Missing attention row after feedback');
      }
      return updated;
    });
  }

  /**
   * Resolves the attention row(s) tied to a request card/message once the user decides,
   * dismisses, or deletes it, so capsule/digest never keeps showing a handled request.
   */
  resolveAttention(
    filter: {
      readonly attentionId?: string | undefined;
      readonly refId?: string | undefined;
      readonly kind?: AttentionKind | undefined;
      readonly dedupeKey?: string | undefined;
    },
    nowIso = new Date().toISOString(),
    reason = 'resolved',
  ): number {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.attentionId) {
      clauses.push('id = ?');
      params.push(filter.attentionId);
    }
    if (filter.dedupeKey) {
      clauses.push('dedupe_key = ?');
      params.push(filter.dedupeKey);
    }
    if (filter.refId) {
      clauses.push('ref_id = ?');
      params.push(filter.refId);
      if (filter.kind) {
        clauses.push('kind = ?');
        params.push(filter.kind);
      }
    }
    if (clauses.length === 0) return 0;
    return withImmediateTx(this.db, () => {
      const res = this.db
        .prepare(
          `UPDATE attention_queue
           SET resolved_at = ?, suppressed_reason = COALESCE(suppressed_reason, ?)
           WHERE resolved_at IS NULL AND (${clauses.join(' OR ')})`,
        )
        .run(nowIso, reason, ...params);
      return Number(res.changes);
    });
  }

  /** Marks expired unread items resolved so they cannot surface late. */
  expireStale(nowIso = new Date().toISOString()): number {
    return withImmediateTx(this.db, () => {
      const res = this.db
        .prepare(
          `UPDATE attention_queue
           SET resolved_at = ?, suppressed_reason = COALESCE(suppressed_reason, 'expired')
           WHERE resolved_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?`,
        )
        .run(nowIso, nowIso);
      return Number(res.changes);
    });
  }
}

export const DEFAULT_DAILY_PROACTIVE_BUDGET = 3;

export interface UiPrefs {
  readonly quiet_hours_enabled: boolean;
  readonly quiet_hours_start: string;
  readonly quiet_hours_end: string;
  readonly proactive_reminders_enabled: boolean;
  readonly max_proactive_per_day: number;
  readonly heartbeat_enabled: boolean;
  readonly heartbeat_checks_per_day: number;
}

export function loadUiPrefs(db: DatabaseSync): UiPrefs {
  const raw = readSystemMeta(db, SYSTEM_META_KEYS.uiPrefs);
  const defaults: UiPrefs = {
    quiet_hours_enabled: true,
    quiet_hours_start: '23:00',
    quiet_hours_end: '07:30',
    proactive_reminders_enabled: true,
    max_proactive_per_day: DEFAULT_DAILY_PROACTIVE_BUDGET,
    heartbeat_enabled: true,
    heartbeat_checks_per_day: 3,
  };
  if (!raw) return defaults;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      quiet_hours_enabled:
        parsed['quiet_hours_enabled'] === undefined ? true : Boolean(parsed['quiet_hours_enabled']),
      quiet_hours_start:
        typeof parsed['quiet_hours_start'] === 'string' ? parsed['quiet_hours_start'] : '23:00',
      quiet_hours_end:
        typeof parsed['quiet_hours_end'] === 'string' ? parsed['quiet_hours_end'] : '07:30',
      proactive_reminders_enabled:
        parsed['proactive_reminders_enabled'] === undefined
          ? true
          : Boolean(parsed['proactive_reminders_enabled']),
      max_proactive_per_day:
        typeof parsed['max_proactive_per_day'] === 'number'
          ? parsed['max_proactive_per_day']
          : DEFAULT_DAILY_PROACTIVE_BUDGET,
      heartbeat_enabled:
        parsed['heartbeat_enabled'] === undefined ? true : Boolean(parsed['heartbeat_enabled']),
      heartbeat_checks_per_day:
        typeof parsed['heartbeat_checks_per_day'] === 'number' &&
        Number.isFinite(parsed['heartbeat_checks_per_day'])
          ? Math.max(1, Math.min(4, Math.round(parsed['heartbeat_checks_per_day'])))
          : 3,
    };
  } catch {
    return defaults;
  }
}

/** Single source of truth for the effective daily proactive interruption budget. */
export function resolveEffectiveDailyLimit(
  db: DatabaseSync,
  _options: { readonly dataDir?: string | undefined } = {},
): number {
  void _options;
  // Single authoritative budget: ui_prefs_v1.max_proactive_per_day. Chat preference updates
  // synchronize into the same field; PROACTIVE_PREFERENCES.md is never parsed for a budget.
  return Math.max(0, Math.min(999, loadUiPrefs(db).max_proactive_per_day));
}

export function parseMinutes(hhmm: string): number {
  const [hStr, mStr] = hhmm.split(':');
  const h = Number.parseInt(hStr ?? '0', 10);
  const m = Number.parseInt(mStr ?? '0', 10);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return 0;
  return ((h % 24) * 60 + (m % 60) + 1440) % 1440;
}

export function isIsoInQuietHours(
  iso: string,
  startHHMM: string,
  endHHMM: string,
  timeZone?: string,
): boolean {
  let curMinutes = 0;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: timeZone || 'Asia/Shanghai',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date(iso));
    const h = Number.parseInt(parts.find((p) => p.type === 'hour')?.value ?? '0', 10) % 24;
    const m = Number.parseInt(parts.find((p) => p.type === 'minute')?.value ?? '0', 10) % 60;
    curMinutes = h * 60 + m;
  } catch {
    const d = new Date(iso);
    curMinutes = d.getUTCHours() * 60 + d.getUTCMinutes();
  }
  const start = parseMinutes(startHHMM);
  const end = parseMinutes(endHHMM);
  if (start === end) return false;
  if (start < end) return curMinutes >= start && curMinutes < end;
  return curMinutes >= start || curMinutes < end;
}
