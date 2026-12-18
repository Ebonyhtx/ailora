import { getCopy } from './i18n.js';
import type { EphemeralSlipPayload, LocaleCode, MessageRecord, RequestEntry } from './types.js';

export interface WaitQueueItem {
  readonly messageId: string;
  readonly slip: EphemeralSlipPayload;
  readonly kind: 'approval' | 'checkpoint';
  readonly createdAtMs: number;
  readonly expiresAtMs: number | null;
}

export function parseSlipPayload(raw: string): EphemeralSlipPayload | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed['kind'] !== 'string' || typeof parsed['id'] !== 'string') return null;
    return parsed as unknown as EphemeralSlipPayload;
  } catch {
    return null;
  }
}

export function isApprovalSlip(slip: EphemeralSlipPayload): boolean {
  return slip.kind === 'approval' && Boolean(slip.approval_id);
}

export function isCheckpointSlip(slip: EphemeralSlipPayload): boolean {
  return slip.kind === 'checkpoint' && Boolean(slip.checkpoint_id);
}

export function isApprovalExpired(slip: EphemeralSlipPayload, nowMs: number): boolean {
  if (slip.status === 'expired' || slip.approval_status === 'expired') return true;
  if (slip.status && slip.status !== 'pending') return false;
  if (!slip.expires_at) return false;
  const expiresMs = Date.parse(slip.expires_at);
  return Number.isFinite(expiresMs) && expiresMs <= nowMs;
}

/**
 * Queueable human-wait slips (approval + checkpoint): pending approvals/checkpoints plus expired
 * approvals that have not been dismissed or superseded by a reissue (D4 keeps expired heads
 * visible until the user reissues or ignores them).
 */
export function isQueueableSlip(slip: EphemeralSlipPayload): boolean {
  if (isApprovalSlip(slip)) {
    if (slip.dismissed_at) return false;
    if (slip.status === 'expired' || slip.approval_status === 'expired') return true;
    if (slip.status === 'pending' || (!slip.status && slip.approval_status === undefined)) {
      return true;
    }
    return false;
  }
  if (isCheckpointSlip(slip)) {
    return slip.status === 'pending' || slip.status === undefined;
  }
  return false;
}

export function waitQueueItemFromMessage(
  msg: MessageRecord,
  slip: EphemeralSlipPayload,
): WaitQueueItem | null {
  if (!isQueueableSlip(slip)) return null;
  const createdAtMs = Date.parse(slip.created_at ?? msg.created_at);
  const expiresAtMs = slip.expires_at ? Date.parse(slip.expires_at) : null;
  return {
    messageId: msg.id,
    slip,
    kind: slip.kind === 'checkpoint' ? 'checkpoint' : 'approval',
    createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : 0,
    expiresAtMs: expiresAtMs !== null && Number.isFinite(expiresAtMs) ? expiresAtMs : null,
  };
}

/**
 * D4 expiry-first ordering: expiring approvals sort by earliest expires_at ascending (missing
 * expiry sorts as +infinity); non-expiring checkpoints follow in created_at order.
 */
export function compareWaitQueueItems(a: WaitQueueItem, b: WaitQueueItem): number {
  const aExp = a.expiresAtMs ?? Number.POSITIVE_INFINITY;
  const bExp = b.expiresAtMs ?? Number.POSITIVE_INFINITY;
  if (aExp !== bExp) return aExp - bExp;
  if (a.createdAtMs !== b.createdAtMs) return a.createdAtMs - b.createdAtMs;
  return a.messageId.localeCompare(b.messageId);
}

export function buildWaitQueue(
  messages: readonly MessageRecord[],
  nowMs: number,
  dismissedIds?: ReadonlySet<string>,
): WaitQueueItem[] {
  const items: WaitQueueItem[] = [];
  for (const msg of messages) {
    if (msg.role !== 'card' || dismissedIds?.has(msg.id)) continue;
    const slip = parseSlipPayload(msg.content_json);
    if (!slip) continue;
    const item = waitQueueItemFromMessage(msg, slip);
    if (item) items.push(item);
  }
  return items.sort(compareWaitQueueItems);
}

export function findUrgentApproval(
  queue: readonly WaitQueueItem[],
  visibleMessageId: string | null,
  nowMs: number,
): { readonly item: WaitQueueItem; readonly remainingMs: number } | null {
  let best: { item: WaitQueueItem; remainingMs: number } | null = null;
  for (const item of queue) {
    if (item.messageId === visibleMessageId) continue;
    if (item.kind !== 'approval' || item.expiresAtMs === null) continue;
    if (isApprovalExpired(item.slip, nowMs)) continue;
    const remainingMs = item.expiresAtMs - nowMs;
    if (remainingMs <= 0 || remainingMs > 2 * 60 * 1000) continue;
    if (!best || remainingMs < best.remainingMs) best = { item, remainingMs };
  }
  return best;
}

export function formatCountdown(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

export function formatWaitElapsed(createdAtIso: string, nowMs: number, locale: LocaleCode): string {
  const createdMs = Date.parse(createdAtIso);
  if (!Number.isFinite(createdMs)) return '';
  const diffMs = Math.max(0, nowMs - createdMs);
  const common = getCopy(locale).common;
  if (diffMs < 60_000) return common.justNow;
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 60) return common.minutesShortTemplate.replace('{n}', String(minutes));
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return common.hoursShortTemplate.replace('{n}', String(hours));
  const days = Math.floor(hours / 24);
  return common.daysShortTemplate.replace('{n}', String(days));
}

/** D2: weak long-pending hint only once a wait has crossed 24 hours (never auto-expires). */
export function formatLongPendingHint(
  createdAtIso: string | undefined,
  nowMs: number,
  locale: LocaleCode,
): string | null {
  if (!createdAtIso) return null;
  const createdMs = Date.parse(createdAtIso);
  if (!Number.isFinite(createdMs)) return null;
  const diffMs = nowMs - createdMs;
  if (diffMs < 24 * 60 * 60 * 1000) return null;
  const days = Math.max(1, Math.floor(diffMs / (24 * 60 * 60 * 1000)));
  const common = getCopy(locale).common;
  return days === 1
    ? common.waitingLongOne
    : common.waitingLongTemplate.replace('{days}', String(days));
}

/** Shared wait-head ordering used by ActiveRunsBoard (4.5) for pending request entries. */
export function comparePendingRequests(a: RequestEntry, b: RequestEntry): number {
  const aExp = a.expires_at ? Date.parse(a.expires_at) : Number.POSITIVE_INFINITY;
  const bExp = b.expires_at ? Date.parse(b.expires_at) : Number.POSITIVE_INFINITY;
  const safeA = Number.isFinite(aExp) ? aExp : Number.POSITIVE_INFINITY;
  const safeB = Number.isFinite(bExp) ? bExp : Number.POSITIVE_INFINITY;
  if (safeA !== safeB) return safeA - safeB;
  const aCreated = Date.parse(a.created_at);
  const bCreated = Date.parse(b.created_at);
  if (aCreated !== bCreated) return aCreated - bCreated;
  return a.id.localeCompare(b.id);
}
