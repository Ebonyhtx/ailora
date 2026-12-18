import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const ALIGNMENT_RELATIVE_PATH = 'memory/ALIGNMENT.md';

export interface AlignmentDocument {
  readonly exists: boolean;
  readonly content_md: string;
  readonly body: string;
  readonly version: number;
}

export function renderAlignmentDocument(body: string, version: number, nowIso: string): string {
  return [
    '<!-- provenance: inferred; 可以查看和修正，不会变成刻板印象 -->',
    '---',
    'inferred: true',
    `version: ${Math.max(1, version)}`,
    `updated_at: ${nowIso}`,
    '---',
    '',
    body.trim(),
    '',
  ].join('\n');
}

function parseAlignmentDocument(raw: string): { readonly body: string; readonly version: number } {
  let rest = raw.replace(/^\s*<!--[\s\S]*?-->\s*/, '');
  let version = 1;
  if (rest.startsWith('---')) {
    const end = rest.indexOf('\n---', 3);
    if (end !== -1) {
      const frontmatter = rest.slice(3, end);
      const versionMatch = /^\s*version:\s*(\d+)\s*$/m.exec(frontmatter);
      if (versionMatch?.[1]) version = Math.max(1, Number.parseInt(versionMatch[1], 10) || 1);
      rest = rest.slice(end + 4);
    }
  }
  return { body: rest.trim(), version };
}

/**
 * `memory/ALIGNMENT.md` is the single source of truth for inferred relational alignment
 * (content + version). Legacy `system_meta.alignment_synthesis_v1` / `alignment_version`
 * caches were removed by migration 0036 (ADR-0067 Phase 2 cleanup).
 */
export function readAlignmentDocument(dataDir: string): AlignmentDocument {
  const abs = join(dataDir, ALIGNMENT_RELATIVE_PATH);
  if (!existsSync(abs)) {
    return { exists: false, content_md: '', body: '', version: 1 };
  }
  try {
    const content = readFileSync(abs, 'utf8');
    const parsed = parseAlignmentDocument(content);
    return { exists: true, content_md: content, body: parsed.body, version: parsed.version };
  } catch {
    return { exists: false, content_md: '', body: '', version: 1 };
  }
}
