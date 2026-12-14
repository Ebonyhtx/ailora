/**
 * Absolute local timestamps returned only by explicit `recall_messages` reads.
 *
 * UI deliberately renders zero per-bubble timestamps (docs/06), and prompt history
 * carries no timestamps so replies stay natural. The model must actively query when
 * the user asks when something happened.
 */
export function formatMessageLocalTime(createdAt: string, timeZone: string): string {
  const date = new Date(createdAt);
  if (!Number.isFinite(date.getTime())) return '';
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone || 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(date);
    const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
    const rawHour = pick('hour');
    const hour = rawHour === '24' ? '00' : rawHour;
    const year = pick('year');
    const month = pick('month');
    const day = pick('day');
    const minute = pick('minute');
    if (!year || !month || !day) return '';
    return `${year}-${month}-${day} ${hour}:${minute}`;
  } catch {
    return createdAt.slice(0, 16).replace('T', ' ');
  }
}
