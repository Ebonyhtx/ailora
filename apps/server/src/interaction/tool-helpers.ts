import type { DatabaseSync } from 'node:sqlite';
import { stripInlineMarkdownForPlainTitle } from '@ailora/protocol';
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

export function inferDelegatedTaskKind(input: {
  readonly goal: string;
  readonly deliverables?:
    readonly { readonly kind: string; readonly path_hint?: string | undefined }[] | undefined;
}): 'general' | 'interactive_app' | 'document' | 'avatar_pack' | 'research' {
  const goal = input.goal;
  if (/(?:头像|立绘|虚拟形象|avatar\s*(?:pack|gallery|redesign))/i.test(goal)) return 'avatar_pack';
  if (
    input.deliverables?.some((d) => d.kind === 'app' || d.path_hint?.endsWith('.html')) ||
    /(?:(?:创建|做|写|生成|制作|开发|搭|建)\s*(?:[一二两三四五六七八九十0-9]+\s*个)?\s*(?:(?:彼此独立|相互独立|独立|轻快|小巧|小)的?)*\s*(?:应用|小应用|微应用|网页应用|交互应用)|交互(?:网页|应用)|计算器|网页应用|html\s*app|interactive\s*app|(?:修改|更新|优化|调整).{0,12}应用|\bapp\b)/i.test(
      goal,
    )
  ) {
    return 'interactive_app';
  }
  if (
    input.deliverables?.some((d) => d.kind === 'report' || d.kind === 'file') ||
    /(?:写|撰写|起草|生成|整理|输出|报告|文章|笔记|散文|手册|文档|\.md\b)/i.test(goal)
  ) {
    return 'document';
  }
  if (/(?:调研|研究|搜集|对比|research|investigate)/i.test(goal)) return 'research';
  return 'general';
}

const NUMERIC_LENGTH_RANGE_RE =
  /(\d+(?:\.\d+)?)\s*(?:[-–—~～]|至|到)\s*(\d+(?:\.\d+)?)\s*(?:个)?(?:汉字|字|词|words?|characters?)/gi;
const NUMERIC_LENGTH_SINGLE_RE = /(\d+(?:\.\d+)?)\s*(?:个)?(?:汉字|字|词|words?|characters?)/gi;
const VAGUE_CJK_LENGTH_RE = /(?:几百|几千|几十|数[百千万]|上百|上千)\s*(?:个)?字/;
const PRECISE_CJK_LENGTH_RE = /[一二两三四五六七八九十百千万零]+\s*(?:个)?字/;

function extractNumericTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const match of text.matchAll(/\d+(?:\.\d+)?/g)) {
    out.add(String(Number(match[0])));
  }
  return out;
}

function lengthNumbersIn(text: string): readonly number[] {
  const nums: number[] = [];
  for (const match of text.matchAll(NUMERIC_LENGTH_RANGE_RE)) {
    const a = Number(match[1]);
    const b = Number(match[2]);
    if (Number.isFinite(a)) nums.push(a);
    if (Number.isFinite(b)) nums.push(b);
  }
  // Avoid double-counting numbers already consumed by range matches; single regex still
  // matches the trailing "600 字" of "400–600 字", so filter by scan order is unnecessary
  // for the equality check.
  for (const match of text.matchAll(NUMERIC_LENGTH_SINGLE_RE)) {
    const a = Number(match[1]);
    if (Number.isFinite(a)) nums.push(a);
  }
  return nums;
}

function userAllowsNumericLength(userText: string, text: string): boolean {
  const needed = lengthNumbersIn(text);
  if (needed.length === 0) return true;
  const userDigits = extractNumericTokens(userText);
  const allPresent = needed.every((n) => userDigits.has(String(Number(n))));
  if (allPresent) return true;
  const hasPreciseCjk = PRECISE_CJK_LENGTH_RE.test(userText) && !VAGUE_CJK_LENGTH_RE.test(userText);
  return hasPreciseCjk;
}

export function hasUnsupportedNumericLength(text: string, userText: string): boolean {
  const needed = lengthNumbersIn(text);
  if (needed.length === 0) return false;
  return !userAllowsNumericLength(userText, text);
}

export function softenUnsupportedLengthBounds(text: string, userText: string): string {
  if (!hasUnsupportedNumericLength(text, userText)) return text;
  const stripped = text
    .replace(NUMERIC_LENGTH_RANGE_RE, '篇幅适中')
    .replace(NUMERIC_LENGTH_SINGLE_RE, '篇幅适中');
  return stripped
    .replace(/[ \t]+([，。；、])/g, '$1')
    .replace(/([，、；])\s*篇幅适中\s*([，。；])/g, '$1$2')
    .replace(/ {2,}/g, ' ')
    .trim();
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
