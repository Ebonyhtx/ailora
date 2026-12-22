#!/usr/bin/env node
/**
 * Phase 5.2 i18n regression guard (ADR-0067/0068).
 *
 * Scans production web UI modules (excluding typed ZH/EN copy dictionaries, i18n.ts, and tests) for:
 * 1. Inline locale branches (`isEn`, `locale === 'en-US'`, hardcoded `getCopy('en-US')`).
 * 2. Hardcoded CJK text in string/template literals, JSX text, or user-facing attributes.
 * 3. Hardcoded English UI prose in string/template literals, JSX text/expression containers,
 *    user-facing attributes, and UI-labelled object properties.
 *
 * Narrow false-positive exclusions cover technical strings: CSS classes/inline styles, HTML/JS/PDF
 * syntax blobs, JSON/code templates, selectors, MIME types, URLs, identifiers, brand/model names,
 * and numeric/version tokens. Comments and regular-expression literals are ignored by the AST walk.
 * The shrink-only `scripts/i18n-allowlist.json` tracks explicit exceptions with exact occurrence
 * counts; stale entries or count mismatches fail the guard.
 * `--self-test` validates the analyzer against synthetic sources.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WEB_SRC = join(ROOT, 'apps', 'web', 'src');
const ALLOWLIST_PATH = join(ROOT, 'scripts', 'i18n-allowlist.json');
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
const TECHNICAL_WORDS = new Set(
  [
    'Ailora',
    'GitHub',
    'MCP',
    'API',
    'URL',
    'JSON',
    'PDF',
    'TXT',
    'HTML',
    'Markdown',
    'SHA-256',
    'OpenAI',
    'Anthropic',
    'Google',
    'Gemini',
    'DeepSeek',
    'Linux',
    'macOS',
    'Windows',
    'CSS',
    'JS',
    'SQL',
    'HTTP',
    'HTTPS',
    'ZIP',
    'CSV',
    'PPTX',
    'XLSX',
    'DOCX',
    'ID',
    'UTC',
    'AI',
    'LLM',
    'OAuth',
    'PKCE',
    'SVG',
    'PNG',
    'JPG',
    'MP4',
    'WEBM',
    'SDK',
    'CLI',
    'PWA',
    'TTL',
    'OK',
    'TS',
    'UI',
    'UX',
    'LOCAL',
    'DEV',
    'Vault',
    'HTTP-only',
    'Expo',
    'Tauri',
    'Vite',
    'React',
    'ComfyUI',
    'Dify',
    'OpenAI-compatible',
    'Anthropic Messages',
    'OpenRouter',
    'xAI',
    'Groq',
    'SiliconFlow',
    'Ollama',
    'Zhipu',
    'Moonshot',
    'Qwen',
    'GLM',
    'Kimi',
    'Claude',
    'GPT',
    'Doubao',
    'MiniMax',
    'Bailian',
    'OpenAI Responses',
    'Google Gemini',
    'Chat',
    'Messages',
    'Responses',
    'stdio',
    'SSE',
    'IP',
    'DNS',
    'TLS',
    'E2E',
    'SMTP',
    'IMAP',
    'WebSocket',
    'WS',
    'WSS',
    'iOS',
    'Android',
    'SQLite',
    'FTS5',
    'GPU',
    'URLs',
    'OneDrive',
    'iCloud',
    'Git',
    'PR',
    'CI',
    'MIT',
    'Apache',
    'digest',
    'sha256',
    'sha-256',
    'center',
    'en-US',
    'zh-CN',
    'en',
    'zh',
    'us',
    'cn',
  ].map((word) => word.toLowerCase()),
);

const COPY_DICTIONARY_FILES = new Set([
  'apps/web/src/lib/copy/chat.ts',
  'apps/web/src/lib/copy/collection.ts',
  'apps/web/src/lib/copy/common.ts',
  'apps/web/src/lib/copy/errors.ts',
  'apps/web/src/lib/copy/footprint.ts',
  'apps/web/src/lib/copy/models.ts',
  'apps/web/src/lib/copy/settings-search.ts',
  'apps/web/src/lib/copy/settings.ts',
  'apps/web/src/lib/copy/watch.ts',
]);

const CLASS_TOKEN_RE =
  /^(?:flex|grid|block|inline|inline-flex|inline-block|hidden|contents|table|relative|absolute|fixed|sticky|static|truncate|sr-only|italic|underline|uppercase|lowercase|capitalize|antialiased|transition(?:-[^\s]+)?|transform|select-none|pointer-events-none|resize(?:-[a-z]+)?|overflow-[^\s]+|cursor-[^\s]+|rounded(?:-[^\s]+)?|border(?:-[^\s]+)?|shadow(?:-[^\s]+)?|ring(?:-[^\s]+)?|outline(?:-[^\s]+)?|opacity-[^\s]+|z-[^\s]+|order-[^\s]+|col-span-[^\s]+|row-span-[^\s]+|gap-[^\s]+|space-[xy]-[^\s]+|p[xytrbl]?-[^\s]+|m[xytrbl]?-[^\s]+|w-[^\s]+|h-[^\s]+|min-[wh]-[^\s]+|max-[wh]-[^\s]+|text-[^\s]+|bg-[^\s]+|font-[^\s]+|leading-[^\s]+|tracking-[^\s]+|items-[^\s]+|justify-[^\s]+|self-[^\s]+|place-[^\s]+|shrink-?[0-9]*|grow-?[0-9]*|basis-[^\s]+|top-[^\s]+|bottom-[^\s]+|left-[^\s]+|right-[^\s]+|inset-[^\s]+|translate-[^\s]+|scale-[^\s]+|origin-[^\s]+|duration-[^\s]+|delay-[^\s]+|ease-[^\s]+|aspect-[^\s]+|object-[^\s]+|fill-[^\s]+|stroke-[^\s]+|line-clamp-[0-9]+|align-[^\s]+|whitespace-[^\s]+|break-[^\s]+|list-[^\s]+|divide-[^\s]+|decoration-[^\s]+|blur(?:-[^\s]+)?|backdrop-[^\s]+|animate-[^\s]+|group|peer|prose|tabular-nums|flex-col|flex-wrap|flex-1|shrink-0|text-left|text-center|text-right|!?[a-z0-9-]+-[^\s]+|[a-z]+:[a-z0-9:!\-[\]()/.,%#_]+|!?-[a-z0-9-]+)(?:-\[[^\]]*\])?$/;

const CSS_VALUE_UTILITY_RE =
  /^(?:flex|grid|items|gap|space|px|py|pt|pb|pl|pr|mx|my|mt|mb|ml|mr|w|h|min|max|font|leading|tracking|overflow|shrink|grow|absolute|relative|sticky|fixed|inset|top|bottom|left|right|z|opacity|shadow|ring|border|rounded|bg|text|transition|duration|ease|scale|translate|group|peer|hidden|block|inline|select|pointer|cursor|resize|truncate|flex-col|flex-wrap)$/;

const UI_LABEL_PROPERTY_RE =
  /^(?:label|title|text|message|error|description|placeholder|caption|hint|ariaLabel|note|reason|detail|body|heading|subtitle)$/;

function toPosix(filePath) {
  return filePath.split(sep).join('/');
}

function isIgnored(relPath) {
  return (
    relPath === 'apps/web/src/lib/i18n.ts' ||
    COPY_DICTIONARY_FILES.has(relPath) ||
    relPath.includes('/__tests__/') ||
    relPath.endsWith('.test.ts') ||
    relPath.endsWith('.test.tsx') ||
    relPath.endsWith('.d.ts')
  );
}

function walkFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walkFiles(full, out);
    else if (/\.(ts|tsx)$/.test(entry)) out.push(full);
  }
  return out;
}

function isClassString(text) {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  const classy = tokens.filter(
    (token) =>
      CLASS_TOKEN_RE.test(token) ||
      (/^[a-z0-9-]+$/.test(token) && CSS_VALUE_UTILITY_RE.test(token)),
  );
  return classy.length === tokens.length && tokens.length >= 2;
}

function isTechnicalText(text) {
  const s = text.trim();
  if (!s) return true;
  if (/^https?:\/\//i.test(s)) return true;
  if (/^(?:en-US|zh-CN)$/.test(s)) return true;
  if (
    /<\/?[a-z!]/i.test(s) ||
    /@media|@font-face|font-family\s*:|<!doctype|<html|<body|<style|<script/i.test(s)
  ) {
    return true;
  }
  if (
    /(?:<<|>>)|startxref|\/\w+\s+\d+\s+0\s+R|\/Type\b|\/Catalog\b|\/Contents\b|\/ColorSpace\b|\/DeviceRGB\b|\/Filter\b|\/Length\b|\bcm\s+\/|\/Im0\b/i.test(
      s,
    )
  ) {
    return true;
  }
  // JSON/code object literals and JS source blobs.
  if (/"[A-Za-z_][\w-]*"\s*:/.test(s)) return true;
  if (
    /=>|\bfunction\b|\btypeof\b|\breturn\b|\bvar\s|\bconst\s|\blet\s|\bwindow\.|\bdocument\.|\bArray\.isArray\b|\bDate\.now\b|\bString\(/.test(
      s,
    )
  ) {
    return true;
  }
  if (/^[a-z]+\/[a-z0-9.+-]+(?:;\s*charset=[a-z0-9-]+)?$/i.test(s)) return true;
  if (/^\d+(?:\.\d+)?px\s+"/.test(s)) return true;
  if (/^[a-z][a-z0-9]*\[[^\]]+\]|:not\(|::?(?:before|after|hover|focus)/i.test(s)) return true;
  if (/^\s*(?:a\[href|button:|input:|textarea:|select:|\[data-|\[aria-)/i.test(s)) return true;
  if (/^[0-9a-f]{6,}$/i.test(s)) return true;
  if (/^(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?(?:\/\S*)?$/i.test(s)) return true;
  const slashParts = s.split(/\s*\/\s*/);
  if (slashParts.length >= 2 && slashParts.every((part) => /\d/.test(part))) return true;
  // CSS function calls / declarations / inline style fragments.
  if (
    /^(?:var|rgba?|hsla?|color-mix|linear-gradient|radial-gradient|calc|clamp|min|max|minmax|repeat)\(/i.test(
      s,
    )
  ) {
    return true;
  }
  if (/^(?:[0-9.]+(?:px|em|rem|%|vh|dvh|vw)?\s+)?(?:solid|dashed|dotted)\s+/i.test(s)) return true;
  if (/^(?:inset\s+)?(?:[0-9.]+(?:px)?\s+){1,4}(?:var|rgba?\()/i.test(s)) return true;
  if (/^[0-9.]+px\s+[0-9.]+px\s+var\(/i.test(s)) return true;
  if (/^center\s+center$/i.test(s)) return true;
  if (/\(prefers-(?:color-scheme|reduced-motion)/i.test(s)) return true;
  if (/^\((?:pointer|hover|any-pointer|any-hover):\s*[a-z-]+\)$/i.test(s)) return true;
  if (
    /^(?:rotate[XYZ]?|translate[XYZ]?|scale3d|circle|rect|cubic-bezier)\(/i.test(s) ||
    /^stroke-dashoffset(?:\s|$|:)/i.test(s) ||
    /^(?:px|deg|%)\s*(?:\)|,|\s+at\b|\s+circle\s+at\b)/i.test(s) ||
    /color-mix\(in\s+srgb/i.test(s) ||
    /^%,\s*transparent\)/i.test(s)
  ) {
    return true;
  }
  if (/^(?:\.[a-z0-9_-]+|button)\s*,\s*(?:\.[a-z0-9_-]+|\[role=")/i.test(s)) return true;
  if (/^[a-zA-Z_$][\w$]*\s+must be used within\s+a[n]?\s+[A-Z][\w]*$/.test(s)) return true;
  if (/^[;{\s]*--[a-z0-9-]+\s*:\s*/i.test(s)) return true;
  if (/^[}{]?[a-z0-9#.,:[\]\s>+~-]*\{[a-z-]+\s*:/i.test(s)) return true;
  if (/[a-z-]+\s*:\s*[^;{}\n]+;/.test(s) && /[{};]/.test(s)) return true;
  return false;
}

function isUserFacingAttribute(name) {
  return /^(?:aria-label|aria-description|placeholder|title|alt|label)$/.test(name);
}

function isClassContext(node, sf) {
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isJsxAttribute(current) && /^(?:className|class)$/.test(current.name.getText(sf))) {
      return true;
    }
    if (ts.isCallExpression(current)) {
      const expression = current.expression;
      const name = ts.isIdentifier(expression)
        ? expression.text
        : ts.isPropertyAccessExpression(expression)
          ? expression.name.text
          : '';
      if (/^(?:cn|clsx|cx|twMerge|cva|classNames)$/.test(name)) return true;
    }
    if (ts.isJsxExpression(current)) {
      const grandparent = current.parent;
      if (
        grandparent &&
        ts.isJsxAttribute(grandparent) &&
        /^(?:className|class)$/.test(grandparent.name.getText(sf))
      ) {
        return true;
      }
    }
  }
  return false;
}

function isModuleSpecifier(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isImportDeclaration(current) || ts.isExportDeclaration(current)) return true;
    if (
      ts.isCallExpression(current) &&
      ts.isIdentifier(current.expression) &&
      current.expression.text === 'require'
    ) {
      return true;
    }
  }
  return false;
}

function jsxAttributeNameOf(node, sf) {
  const parent = node.parent;
  if (parent && ts.isJsxAttribute(parent)) return parent.name.getText(sf);
  if (parent && ts.isJsxExpression(parent)) {
    const grandparent = parent.parent;
    if (grandparent && ts.isJsxAttribute(grandparent)) return grandparent.name.getText(sf);
  }
  return null;
}

const COMPARISON_OPERATORS = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.GreaterThanEqualsToken,
]);

function isUiValueContext(node) {
  const parent = node.parent;
  if (!parent) return false;
  if (ts.isBinaryExpression(parent) && COMPARISON_OPERATORS.has(parent.operatorToken.kind)) {
    return false;
  }
  if (ts.isPropertyAssignment(parent)) {
    const name =
      ts.isIdentifier(parent.name) || ts.isStringLiteral(parent.name) ? parent.name.text : '';
    return UI_LABEL_PROPERTY_RE.test(name);
  }
  // Only treat rendered conditional/binary/array branches as labels when they feed directly into JSX.
  let child = node;
  let cursor = parent;
  while (cursor) {
    if (ts.isConditionalExpression(cursor)) {
      if (cursor.condition === child) return false;
      child = cursor;
      cursor = cursor.parent;
      continue;
    }
    if (
      ts.isBinaryExpression(cursor) ||
      ts.isArrayLiteralExpression(cursor) ||
      ts.isParenthesizedExpression(cursor)
    ) {
      child = cursor;
      cursor = cursor.parent;
      continue;
    }
    break;
  }
  return !!cursor && ts.isJsxExpression(cursor);
}

function proseKind(text, { allowSingle = false } = {}) {
  const s = text.replace(/\s+/g, ' ').trim();
  if (!s) return null;
  if (CJK_RE.test(s)) return 'cjk';
  if (isTechnicalText(s) || isClassString(s)) return null;
  if (!/\s/.test(s)) {
    if (!allowSingle) return null;
    // Single technical tokens (contain punctuation/digits) are identifiers/versions, not labels.
    if (/[0-9_./:@#%{}\]()|~^*?!<>,]/.test(s)) return null;
  }
  const cleaned = s
    .replace(/\$\{[^}]*\}/g, ' ')
    .replace(/[{}().,:;!?·—–\-+/#%"'`’“”《》「」：，。、_]+/g, ' ')
    .replace(/\b\d+(?:\.\d+)?%?\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  const words = cleaned.split(' ').filter(Boolean);
  const alpha = words.filter((word) => /[A-Za-z]/.test(word) && !/\d/.test(word));
  if (alpha.length === 0) return null;
  const nonTechnical = alpha.filter((word) => !TECHNICAL_WORDS.has(word.toLowerCase()));
  if (nonTechnical.length === 0) return null;
  if (alpha.length < 2) {
    if (!allowSingle) return null;
    const word = alpha[0];
    if (word.length < 2 || !/^[A-Z]/.test(word)) return null;
    return 'en';
  }
  if (!nonTechnical.some((word) => /[a-z]/.test(word))) return null;
  return 'en';
}

/**
 * @param {string} source
 * @param {string} fileName
 */
export function scanSource(source, fileName) {
  const kind = fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind);
  const violations = [];
  const push = (node, type, text) => {
    const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    violations.push({
      file: fileName,
      line: pos.line + 1,
      column: pos.character + 1,
      type,
      text: text.replace(/\s+/g, ' ').trim().slice(0, 140),
    });
  };

  const checkLiteral = (node, text, kindName) => {
    if (!text.trim()) return;
    const attr = jsxAttributeNameOf(node, sf);
    if (attr !== null) {
      if (isUserFacingAttribute(attr) && proseKind(text, { allowSingle: true })) {
        push(node, 'hardcoded-copy', text);
      }
      return;
    }
    if (kindName === 'JSX') {
      if (proseKind(text, { allowSingle: true })) push(node, 'hardcoded-copy', text);
      return;
    }
    if (proseKind(text, { allowSingle: isUiValueContext(node) })) {
      push(node, 'hardcoded-copy', text);
    }
  };

  const visit = (node) => {
    if (ts.isIdentifier(node) && node.text === 'isEn') {
      push(node, 'locale-branch', 'isEn');
    }
    if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
        node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken ||
        node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken)
    ) {
      const left = node.left.getText(sf);
      const right = node.right.getText(sf);
      const isEnComparison =
        (/(?:locale|lang|language)\b/.test(left) && /['"](?:en-US|zh-CN)['"]/.test(right)) ||
        (/(?:locale|lang|language)\b/.test(right) && /['"](?:en-US|zh-CN)['"]/.test(left));
      if (isEnComparison) push(node, 'locale-branch', node.getText(sf));
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'getCopy' &&
      node.arguments.length > 0 &&
      ts.isStringLiteralLike(node.arguments[0]) &&
      /^(?:en-US|zh-CN)$/.test(node.arguments[0].text)
    ) {
      push(node, 'locale-branch', node.getText(sf));
    }

    if (isClassContext(node, sf) || isModuleSpecifier(node)) return;

    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      checkLiteral(node, node.text, 'STR');
    } else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      checkLiteral(node, node.text, 'TPL');
    } else if (ts.isJsxText(node)) {
      checkLiteral(node, node.text.replace(/\s+/g, ' ').trim(), 'JSX');
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

function allowKey(entry) {
  return `${entry.file}:${entry.type}:${entry.text}`;
}

function loadAllowlist() {
  if (!existsSync(ALLOWLIST_PATH)) {
    throw new Error(`Missing i18n allowlist file: ${ALLOWLIST_PATH}`);
  }
  const parsed = JSON.parse(readFileSync(ALLOWLIST_PATH, 'utf8'));
  if (!parsed || !Array.isArray(parsed.entries)) {
    throw new Error('i18n allowlist must contain an "entries" array');
  }
  const entries = parsed.entries.map((entry, index) => {
    if (
      !entry ||
      typeof entry.file !== 'string' ||
      typeof entry.type !== 'string' ||
      typeof entry.text !== 'string' ||
      typeof entry.reason !== 'string' ||
      !Number.isInteger(entry.count) ||
      entry.count < 1
    ) {
      throw new Error(`Invalid i18n allowlist entry at index ${index}`);
    }
    return { ...entry, key: allowKey(entry) };
  });
  const seen = new Set();
  for (const entry of entries) {
    if (seen.has(entry.key)) throw new Error(`Duplicate i18n allowlist key: ${entry.key}`);
    seen.add(entry.key);
  }
  return entries;
}

function runSelfTest() {
  const allowEntries = loadAllowlist();
  const cases = [
    {
      name: 'locale branch detected',
      source: `const x = locale === 'en-US' ? 'a' : 'b';`,
      expect: 1,
    },
    {
      name: 'isEn identifier detected',
      source: `const isEn = true;`,
      expect: 1,
    },
    {
      name: 'hardcoded Chinese string detected',
      source: `export const x = '中文';`,
      expect: 1,
    },
    {
      name: 'comment and regex ignored',
      source: `// 中文注释\nexport const re = /中文|todo/;\n`,
      expect: 0,
    },
    {
      name: 'technical JSX text allowed',
      source: `export const C = () => <span>GitHub · MCP</span>;`,
      expect: 0,
    },
    {
      name: 'English sentence JSX text detected',
      source: `export const C = () => <span>Hello world</span>;`,
      expect: 1,
    },
    {
      name: 'lowercase JSX phrase detected',
      source: `export const C = () => <span>loading data</span>;`,
      expect: 1,
    },
    {
      name: 'JSX expression container English detected',
      source: `export const C = ({x}:{x:boolean}) => <span>{x ? 'Loading data' : ''}</span>;`,
      expect: 1,
    },
    {
      name: 'JSX expression single label detected',
      source: `export const C = ({x}:{x:boolean}) => <span>{x ? 'Copy' : 'Done'}</span>;`,
      expect: 2,
    },
    {
      name: 'template literal English detected',
      source: 'export const f = (status: number) => `Upload failed (${status})`;',
      expect: 1,
    },
    {
      name: 'UI-labelled object property detected',
      source: `export const o = { label: 'Copy' };`,
      expect: 1,
    },
    {
      name: 'comparison keyword ignored',
      source: `export const ok = (value: string) => value === 'RESET';`,
      expect: 0,
    },
    {
      name: 'user-facing placeholder detected',
      source: `export const C = () => <input placeholder="Search" />;`,
      expect: 1,
    },
    {
      name: 'CSS class strings allowed',
      source: `export const C = () => <div className="flex items-center gap-2 text-sm" />;`,
      expect: 0,
    },
    {
      name: 'inline CSS value allowed',
      source: `export const s = '1px solid var(--ailora-border-subtle)';`,
      expect: 0,
    },
    {
      name: 'JSON/code template allowed',
      source: 'export const t = `{ "type": "disabled" }`;',
      expect: 0,
    },
    {
      name: 'technical model placeholder allowed',
      source: `export const C = () => <input placeholder="deepseek-v4.1-flash / GLM-5.4 / gpt-5.6" />;`,
      expect: 0,
    },
  ];
  let failed = 0;
  for (const c of cases) {
    const actual = scanSource(
      c.source,
      c.name.includes('JSX') || c.source.includes('<') ? 'fixture.tsx' : 'fixture.ts',
    ).length;
    if (actual !== c.expect) {
      console.error(`[i18n] self-test FAILED: ${c.name} (expected ${c.expect}, got ${actual})`);
      failed += 1;
    }
  }
  if (allowEntries.length > 10) {
    console.error(
      `[i18n] self-test FAILED: allowlist grew to ${allowEntries.length} entries (shrink-only)`,
    );
    failed += 1;
  }
  if (failed > 0) process.exitCode = 1;
  else {
    console.log(
      `[i18n] self-test OK (${cases.length} cases, ${allowEntries.length} allowlist entries)`,
    );
  }
}

function main() {
  if (process.argv.includes('--self-test')) {
    runSelfTest();
    return;
  }
  const allowEntries = loadAllowlist();
  const remaining = new Map(allowEntries.map((entry) => [entry.key, entry.count]));
  const files = walkFiles(WEB_SRC)
    .map((full) => ({ full, rel: toPosix(relative(ROOT, full)) }))
    .filter((entry) => !isIgnored(entry.rel));
  const violations = [];
  let allowlisted = 0;
  for (const entry of files) {
    const source = readFileSync(entry.full, 'utf8');
    for (const v of scanSource(source, entry.rel)) {
      const key = allowKey(v);
      const left = remaining.get(key) ?? 0;
      if (left > 0) {
        remaining.set(key, left - 1);
        allowlisted += 1;
        continue;
      }
      violations.push({ ...v, key });
    }
  }
  const staleEntries = allowEntries.filter((entry) => (remaining.get(entry.key) ?? 0) !== 0);
  const allowlistSummary = {
    entries: allowEntries.length,
    occurrences: allowEntries.reduce((sum, entry) => sum + entry.count, 0),
    matched: allowlisted,
    stale: staleEntries.length,
  };
  if (process.argv.includes('--json')) {
    process.stdout.write(
      `${JSON.stringify({ files: files.length, allowlist: allowlistSummary, staleEntries, violations }, null, 2)}\n`,
    );
  } else if (violations.length === 0 && staleEntries.length === 0) {
    console.log(
      `[i18n] OK: ${files.length} production web files, 0 inline locale branches/hardcoded copy (allowlist ${allowlistSummary.matched}/${allowlistSummary.occurrences} matches across ${allowlistSummary.entries} entries).`,
    );
  } else {
    if (violations.length > 0) {
      console.error(
        `[i18n] FAILED: ${violations.length} issue(s) across ${new Set(violations.map((v) => v.file)).size} file(s)`,
      );
      for (const v of violations.slice(0, 120)) {
        console.error(`- ${v.file}:${v.line}:${v.column} [${v.type}] ${v.text}`);
      }
      if (violations.length > 120) console.error(`- ... ${violations.length - 120} more`);
    }
    if (staleEntries.length > 0) {
      console.error(
        `[i18n] FAILED: ${staleEntries.length} stale/underused allowlist entr${staleEntries.length === 1 ? 'y' : 'ies'} (remove or update count):`,
      );
      for (const e of staleEntries) {
        console.error(
          `- ${e.file} [${e.type}] ${JSON.stringify(e.text)} expected ${e.count}, remaining ${remaining.get(e.key)}`,
        );
      }
    }
  }
  if (violations.length > 0 || staleEntries.length > 0) process.exitCode = 1;
}

const invoked = process.argv[1] ? resolve(process.argv[1]) : '';
if (fileURLToPath(import.meta.url).toLowerCase() === invoked.toLowerCase()) {
  main();
}
