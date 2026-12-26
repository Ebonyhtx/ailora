import type { ComposerContextRef, LocaleCode, MessageQuote } from './types.js';

export const SPLIT_LEFT_STORAGE_KEY = 'ailora_split_left_pct';
export const PENDING_SENDS_STORAGE_KEY = 'ailora_pending_sends_v1';

export interface PendingSendMirror {
  readonly client_mutation_id: string;
  readonly thread_id: string;
  readonly text: string;
  readonly attachments?: readonly { readonly library_item_id: string }[] | undefined;
  readonly refs?: readonly ComposerContextRef[] | undefined;
  readonly quote?: MessageQuote | undefined;
  readonly content_json: string;
  readonly created_at: string;
}

export function createMutationId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `mut_${crypto.randomUUID()}`;
  }
  return `mut_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function inferLocaleFromBrowser(): LocaleCode {
  if (typeof navigator !== 'undefined' && navigator.language.toLowerCase().startsWith('en')) {
    return 'en-US';
  }
  return 'zh-CN';
}

export function readPendingSends(): PendingSendMirror[] {
  try {
    const raw = window.sessionStorage.getItem(PENDING_SENDS_STORAGE_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) return [];
    const cutoff = Date.now() - 120_000;
    return arr.filter(
      (x): x is PendingSendMirror =>
        Boolean(x) &&
        typeof x === 'object' &&
        typeof (x as PendingSendMirror).client_mutation_id === 'string' &&
        typeof (x as PendingSendMirror).thread_id === 'string' &&
        Date.parse((x as PendingSendMirror).created_at) >= cutoff,
    );
  } catch {
    return [];
  }
}

export function writePendingSends(items: readonly PendingSendMirror[]): void {
  try {
    if (items.length === 0) {
      window.sessionStorage.removeItem(PENDING_SENDS_STORAGE_KEY);
    } else {
      window.sessionStorage.setItem(PENDING_SENDS_STORAGE_KEY, JSON.stringify(items.slice(-12)));
    }
  } catch {
    // ignore sessionStorage blocks
  }
}

export function addPendingSendMirror(entry: PendingSendMirror): void {
  const cur = readPendingSends().filter((x) => x.client_mutation_id !== entry.client_mutation_id);
  writePendingSends([...cur, entry]);
}

export function removePendingSendMirror(mutationId: string): void {
  const cur = readPendingSends().filter((x) => x.client_mutation_id !== mutationId);
  writePendingSends(cur);
}

export function getSavedSplitPct(): number {
  try {
    const raw = Number.parseFloat(window.localStorage.getItem(SPLIT_LEFT_STORAGE_KEY) ?? '');
    if (Number.isFinite(raw)) return Math.min(68, Math.max(32, raw));
  } catch {
    // ignore
  }
  return 54;
}
