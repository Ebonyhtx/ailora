import type { DatabaseSync } from 'node:sqlite';
import { isSurfaceOnlyArtifactKind, stripInlineMarkdownForPlainTitle } from '@ailora/protocol';
import { projectModelText } from '../llm/index.js';
function boundedLevenshtein(a: string, b: string, maxDistance: number): number {
  if (Math.abs(a.length - b.length) > maxDistance) return maxDistance + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const val = Math.min((prev[j] ?? 0) + 1, (cur[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
      cur.push(val);
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDistance) return maxDistance + 1;
    prev = cur;
  }
  return prev[b.length] ?? a.length;
}

/**
 * Canonicalize `lib_` context references against the live Collection. Models occasionally
 * copy a UUID with a one-character typo; resolving a unique near-match to the stored id
 * keeps the worker's initial library prehydration intact. Unknown refs fail closed so the
 * Main agent can correct its brief instead of silently omitting referenced source text.
 */
export function resolveDelegatedContextRefs(
  db: DatabaseSync,
  refs: readonly string[] | undefined,
): { readonly refs: string[]; readonly unresolved: string[] } {
  if (!refs || refs.length === 0) return { refs: [], unresolved: [] };
  const exactStmt = db.prepare('SELECT id FROM library_items WHERE id = ? AND deleted_at IS NULL');
  let candidates: string[] | null = null;
  const loadCandidates = (): string[] => {
    if (candidates) return candidates;
    const rows = db
      .prepare(
        `SELECT id FROM library_items WHERE deleted_at IS NULL
         ORDER BY created_at DESC LIMIT 500`,
      )
      .all() as Array<{ id: string }>;
    candidates = rows.map((row) => row.id);
    return candidates;
  };
  const out: string[] = [];
  const unresolved: string[] = [];
  const seen = new Set<string>();
  for (const rawRef of refs) {
    const ref = rawRef.trim();
    if (!ref) continue;
    let canonical = ref;
    const libToken = /(?<![a-z0-9_])lib_[a-z0-9_-]{4,64}/i.exec(ref)?.[0];
    if (libToken) {
      const exact = exactStmt.get(libToken) as { id: string } | undefined;
      if (exact) {
        canonical = exact.id;
      } else {
        const lowered = libToken.toLowerCase();
        const items = loadCandidates();
        const caseInsensitive = items.find((id) => id.toLowerCase() === lowered);
        if (caseInsensitive) {
          canonical = caseInsensitive;
        } else {
          let best: string | null = null;
          let bestDistance = 2;
          let tied = false;
          for (const item of items) {
            const distance = boundedLevenshtein(lowered, item.toLowerCase(), 1);
            if (distance < bestDistance) {
              bestDistance = distance;
              best = item;
              tied = false;
            } else if (distance === bestDistance && distance <= 1) {
              tied = true;
            }
          }
          if (best && !tied && bestDistance <= 1) {
            canonical = best;
          } else {
            unresolved.push(libToken);
            continue;
          }
        }
      }
    }
    if (!seen.has(canonical)) {
      seen.add(canonical);
      out.push(canonical);
    }
  }
  return { refs: out, unresolved };
}

export function cleanModelText(value: string | null | undefined): string {
  return value ? projectModelText(value, { stripXmlTags: true }).trim() : '';
}

export function deriveDelegatedTitle(goal: string): string {
  const projected = projectModelText(goal, { stripXmlTags: true }).trim();
  const firstLine = projected.split(/\n|[。！？!?]/)[0]?.trim() ?? projected;
  let text = stripInlineMarkdownForPlainTitle(firstLine);
  // Strip machine identifiers and ID-only parentheticals so task titles stay human-readable.
  text = text.replace(
    /[（(][^（）()]*(?:\b(?:brd|lib|gol|rtn|run|msg|clm|req|crd)_[A-Za-z0-9_-]+)[^（）()]*[）)]/g,
    '',
  );
  text = text
    .replace(/\b(?:brd|lib|gol|rtn|run|msg|clm|req|crd)_[A-Za-z0-9_-]+\b/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  text = text.replace(/^[#>*\-\s]+/, '');
  text = text.replace(
    /^(?:请|麻烦|帮我|替我|给我|你)?\s*(?:先|再)?\s*(?:写|撰写|起草|生成|创建|新建|做|整理|准备|输出|完成)\s*(?:一篇|一份|一个)?\s*/,
    '',
  );
  text = text.split(/(?:并|，|,|；|;)/)[0]?.trim() ?? text;
  const quoted = /^[《「『"“](.+?)[》」』"”]/.exec(text);
  if (quoted?.[1]) return stripInlineMarkdownForPlainTitle(quoted[1]).slice(0, 64);
  text = text.replace(/^[《「『"“]|[》」』"”]$/g, '').trim();
  return stripInlineMarkdownForPlainTitle(text).slice(0, 64) || '台下任务';
}

/**
 * Structural task-kind derivation from explicit brief fields only (ADR-0113).
 * Never guesses task kinds from prose keywords (so a document discussing calculators or apps
 * is never misclassified into `interactive_app`).
 */
export function inferDelegatedTaskKind(input: {
  readonly goal: string;
  readonly deliverables?:
    | readonly {
        readonly kind: string;
        readonly path_hint?: string | undefined;
        readonly artifact_kind?: string | undefined;
      }[]
    | undefined;
  readonly artifactKind?: string | undefined;
  readonly artifactKinds?: readonly string[] | undefined;
}): 'general' | 'interactive_app' | 'document' | 'avatar_pack' | 'research' {
  const declaredKinds = [
    ...(input.artifactKinds ?? []),
    ...(input.artifactKind ? [input.artifactKind] : []),
    ...(input.deliverables ?? []).map((d) => d.artifact_kind ?? ''),
  ]
    .map((k) => k.trim())
    .filter((k) => k.length > 0);

  if (
    input.deliverables?.some(
      (d) =>
        d.kind === 'app' ||
        d.artifact_kind?.trim() === 'static_html' ||
        /\.x?html?$/i.test(d.path_hint?.trim() ?? ''),
    ) ||
    declaredKinds.includes('static_html')
  ) {
    return 'interactive_app';
  }
  if (
    input.deliverables?.some((d) => d.kind === 'report' || d.kind === 'file') ||
    (declaredKinds.length > 0 && declaredKinds.every((k) => isSurfaceOnlyArtifactKind(k)))
  ) {
    return 'document';
  }
  return 'general';
}

export function latestUserMessageText(db: DatabaseSync, threadId: string): string {
  // Exclude inbound email rows so asynchronous email arrival can never cross-contaminate
  // overlapping interactive Desk turns with raw unwrapped email text (ADR-0100).
  const rows = db
    .prepare(
      `SELECT content_json FROM messages
       WHERE thread_id = ? AND role = 'user'
         AND json_extract(content_json, '$.email_source') IS NULL
       ORDER BY created_at DESC LIMIT 5`,
    )
    .all(threadId) as Array<{ content_json: string }>;
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.content_json) as { text?: unknown; email_source?: unknown };
      if (parsed.email_source && typeof parsed.email_source === 'object') continue;
      if (typeof parsed.text === 'string') return parsed.text;
    } catch {
      continue;
    }
  }
  return '';
}
