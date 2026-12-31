import type { CapsuleItemRecord, RequestEntry } from './types.js';

export function normalizeReminderTitle(title: string): string {
  return title.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function isCardBackedAttentionItem(item: CapsuleItemRecord): boolean {
  return (
    typeof item.dedupe_key === 'string' &&
    (item.dedupe_key.startsWith('worker_card:') || item.dedupe_key.startsWith('trash_reminder:'))
  );
}

/** True when two attention rows represent the same logical reminder after dedupe. */
export function reminderIdentityMatches(a: CapsuleItemRecord, b: CapsuleItemRecord): boolean {
  return (
    (a.kind === b.kind && a.ref_id === b.ref_id) ||
    normalizeReminderTitle(a.title) === normalizeReminderTitle(b.title)
  );
}

/**
 * Merges capsule and digest attention items into one minimal reminders list:
 * approval rows, card-backed rows and pending-request duplicates stay in the 请示 ledger only,
 * and duplicate rows matching `(kind, ref_id)` or a normalized title collapse to the first occurrence.
 */
export function buildReminderEntries(
  capsuleItems: readonly CapsuleItemRecord[],
  digestItems: readonly CapsuleItemRecord[],
  requests: readonly RequestEntry[],
): readonly CapsuleItemRecord[] {
  const pendingRequests = requests.filter((request) => request.status === 'pending');
  const pendingTitles = new Set(
    pendingRequests.map((request) => normalizeReminderTitle(request.title)),
  );
  const pendingRefs = new Set(
    pendingRequests.flatMap((request) =>
      [request.approval_id, request.checkpoint_id, request.message_id, request.run_id].filter(
        (value): value is string => typeof value === 'string' && value.length > 0,
      ),
    ),
  );
  const seenRefs = new Set<string>();
  const seenTitles = new Set<string>();
  const entries: CapsuleItemRecord[] = [];
  for (const item of [...capsuleItems, ...digestItems]) {
    if (item.kind === 'approval' || isCardBackedAttentionItem(item)) continue;
    if (pendingRefs.has(item.ref_id)) continue;
    const titleKey = normalizeReminderTitle(item.title);
    if (pendingTitles.has(titleKey)) continue;
    const refKey = `${item.kind}\u0000${item.ref_id}`;
    if (seenRefs.has(refKey) || seenTitles.has(titleKey)) continue;
    seenRefs.add(refKey);
    seenTitles.add(titleKey);
    entries.push(item);
  }
  return entries;
}
