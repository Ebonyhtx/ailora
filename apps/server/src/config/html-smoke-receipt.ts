import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/**
 * Unforgeable host-minted Layer-0 HTML smoke verification receipts (ADR-0113).
 *
 * Stored in `run_context` exclusively by host code after `verifyHtml` passes in a real
 * managed browser (`ok: true && smoke_tested_in_browser: true`), bound to both the raw and
 * sanitized HTML SHA-256 digests so `finish` and the acceptance pipeline never launch a
 * duplicate Chromium pass and never accept forged or stale receipts.
 */
export const HOST_HTML_SMOKE_RECEIPTS_KEY = 'host_html_smoke_receipts_v1';

export interface HostHtmlSmokeReceipt {
  readonly raw_sha256: string;
  readonly sanitized_sha256: string;
  readonly ok: true;
  readonly smoke_tested_in_browser: true;
  readonly verified_at: string;
}

function sha256Utf8(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function loadHostHtmlSmokeReceipts(
  db: DatabaseSync,
  runId: string,
): readonly HostHtmlSmokeReceipt[] {
  try {
    const row = db
      .prepare('SELECT value_json FROM run_context WHERE run_id = ? AND key = ?')
      .get(runId, HOST_HTML_SMOKE_RECEIPTS_KEY) as { value_json?: string } | undefined;
    if (!row?.value_json) return [];
    const parsed = JSON.parse(row.value_json) as { receipts?: unknown };
    if (!Array.isArray(parsed?.receipts)) return [];
    return parsed.receipts.filter((item): item is HostHtmlSmokeReceipt => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
      const obj = item as Record<string, unknown>;
      return (
        typeof obj['raw_sha256'] === 'string' &&
        obj['raw_sha256'].length === 64 &&
        typeof obj['sanitized_sha256'] === 'string' &&
        obj['sanitized_sha256'].length === 64 &&
        obj['ok'] === true &&
        obj['smoke_tested_in_browser'] === true &&
        typeof obj['verified_at'] === 'string'
      );
    });
  } catch {
    return [];
  }
}

export function recordHostHtmlSmokeReceipt(
  db: DatabaseSync,
  runId: string,
  input: {
    readonly rawHtml: string;
    readonly sanitizedHtml: string;
    readonly verifiedAt?: string | undefined;
  },
): HostHtmlSmokeReceipt {
  const receipt: HostHtmlSmokeReceipt = {
    raw_sha256: sha256Utf8(input.rawHtml),
    sanitized_sha256: sha256Utf8(input.sanitizedHtml),
    ok: true,
    smoke_tested_in_browser: true,
    verified_at: input.verifiedAt ?? new Date().toISOString(),
  };
  const existing = loadHostHtmlSmokeReceipts(db, runId).filter(
    (entry) =>
      entry.raw_sha256 !== receipt.raw_sha256 ||
      entry.sanitized_sha256 !== receipt.sanitized_sha256,
  );
  const next = [...existing.slice(-15), receipt];
  try {
    db.prepare(
      `INSERT INTO run_context (run_id, key, value_json, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(run_id, key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_at = excluded.updated_at`,
    ).run(
      runId,
      HOST_HTML_SMOKE_RECEIPTS_KEY,
      JSON.stringify({ version: 1, receipts: next }),
      receipt.verified_at,
    );
  } catch {
    // Non-fatal in minimal test DBs without run_context.
  }
  return receipt;
}

export function hasValidHostHtmlSmokeReceipt(
  db: DatabaseSync,
  runId: string,
  sha256: string | undefined,
): boolean {
  if (!sha256 || sha256.length !== 64) return false;
  const receipts = loadHostHtmlSmokeReceipts(db, runId);
  return receipts.some(
    (entry) =>
      entry.ok === true &&
      entry.smoke_tested_in_browser === true &&
      (entry.raw_sha256 === sha256 || entry.sanitized_sha256 === sha256),
  );
}

export function hasValidHostHtmlSmokeReceiptForHtml(
  db: DatabaseSync,
  runId: string,
  html: string,
): boolean {
  return hasValidHostHtmlSmokeReceipt(db, runId, sha256Utf8(html));
}
