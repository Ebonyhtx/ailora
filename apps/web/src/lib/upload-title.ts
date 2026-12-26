import { getCopy } from './i18n.js';
import type { LocaleCode } from './types.js';

const GENERIC_UPLOAD_NAME_RE =
  /^(?:image|img|blob|photo|screenshot|paste|clipboard|untitled|file)(?:[ _-]?\d+)?\.(?:png|jpe?g|webp|gif|bmp|avif)$/i;

/**
 * Generates a calm, unique display title for uploaded/pasted files so generic clipboard names
 * (e.g. `image.png`) never collide in Collection or Chat.
 */
export function buildUploadTitle(file: File, locale: LocaleCode, used: Set<string>): string {
  const common = getCopy(locale).common;
  const raw = (file.name || '').trim();
  const isGeneric = !raw || GENERIC_UPLOAD_NAME_RE.test(raw) || /^blob$/i.test(raw);
  const seqSuffix = (seq: number) => common.uploadSeqSuffixTemplate.replace('{seq}', String(seq));

  if (!isGeneric) {
    if (!used.has(raw)) {
      used.add(raw);
      return raw;
    }
    const dot = raw.lastIndexOf('.');
    const stem = dot > 0 ? raw.slice(0, dot) : raw;
    const ext = dot > 0 ? raw.slice(dot) : '';
    let seq = 2;
    let candidate = `${stem}${seqSuffix(seq)}${ext}`;
    while (used.has(candidate)) {
      seq += 1;
      candidate = `${stem}${seqSuffix(seq)}${ext}`;
    }
    used.add(candidate);
    return candidate;
  }

  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const isImage = file.type.startsWith('image/');
  const datePart = new Intl.DateTimeFormat(locale, {
    month: common.uploadDateMonth,
    day: 'numeric',
  }).format(now);
  const base = `${isImage ? common.uploadImageLabel : common.uploadFileLabel} · ${datePart} ${hh}:${mm}`;

  let title = base;
  let seq = 2;
  while (used.has(title)) {
    title = `${base}${seqSuffix(seq)}`;
    seq += 1;
  }
  used.add(title);
  return title;
}
