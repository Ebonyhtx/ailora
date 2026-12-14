/**
 * Fixed absolute local timestamps for model-facing message history.
 *
 * UI deliberately renders zero per-bubble timestamps (docs/06); the model still
 * needs to know when an earlier message was said. Times must be absolute and
 * stable so the prompt prefix cache is not invalidated every turn.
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
