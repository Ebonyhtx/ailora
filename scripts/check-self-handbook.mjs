#!/usr/bin/env node
/**
 * Dynamic anti-drift verification gate for Ailora's Self-Handbook (ADR-0124 WS5).
 *
 * Purely structural checks — ZERO hardcoded retired-tool banlists:
 *  1. Verifies `AILORA_HANDBOOK_VERSION` and numbered chapter parity between
 *     `apps/server/src/interaction/self-handbook.ts` and `docs/18-ailora-self-handbook.md`.
 *  2. Dynamically loads compiled `@ailora/protocol` (`TOOL_REGISTRY`, `toolsForMainAgent`,
 *     `MEMORY_TOOL_ACTIONS`) and asserts 100% of active `main` tools and `memory` actions
 *     (including `set_avatar`) are documented in both kernel and public handbooks.
 *  3. Dynamically scans tool-name references across `self-handbook.ts`,
 *     `docs/18-ailora-self-handbook.md`, and `docs/skills/<name>/SKILL.md` files and fails if
 *     ANY referenced tool name is absent from active `TOOL_REGISTRY`.
 *  4. Dynamically parses frontend Settings tab definitions (`SettingsShell.tsx` +
 *     `apps/web/src/lib/copy/settings.ts`) and verifies all 7 Settings tab names appear in
 *     both kernel and public handbooks.
 *
 * Usage:
 *   node scripts/check-self-handbook.mjs [--self-test]
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function toPosix(p) {
  return p.split(sep).join('/');
}

function walkSkillFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkSkillFiles(full, out);
    } else if (entry === 'SKILL.md') {
      out.push(full);
    }
  }
  return out;
}

function parseHandbookSource(filePath) {
  const source = readFileSync(filePath, 'utf8');
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

  let version = null;
  let handbookLines = null;

  const evalStringExpr = (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      return node.text;
    }
    if (ts.isTemplateExpression(node)) {
      let out = node.head.text;
      for (const span of node.templateSpans) {
        const exprText = span.expression.getText(sf).trim();
        if (exprText === 'AILORA_HANDBOOK_VERSION' && version) {
          out += version;
        } else {
          out += '';
        }
        out += span.literal.text;
      }
      return out;
    }
    return null;
  };

  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      if (node.name.text === 'AILORA_HANDBOOK_VERSION' && ts.isStringLiteral(node.initializer)) {
        version = node.initializer.text;
      }
      if (node.name.text === 'AILORA_SELF_HANDBOOK') {
        let arrayNode = null;
        if (
          ts.isCallExpression(node.initializer) &&
          ts.isPropertyAccessExpression(node.initializer.expression) &&
          node.initializer.expression.name.text === 'join' &&
          ts.isArrayLiteralExpression(node.initializer.expression.expression)
        ) {
          arrayNode = node.initializer.expression.expression;
        } else if (ts.isArrayLiteralExpression(node.initializer)) {
          arrayNode = node.initializer;
        }
        if (arrayNode) {
          handbookLines = [];
          for (const elem of arrayNode.elements) {
            const evaluated = evalStringExpr(elem);
            if (evaluated !== null) handbookLines.push(evaluated);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return {
    version,
    handbookText: handbookLines ? handbookLines.join('\n') : null,
  };
}

function extractSettingsTabs(root) {
  const shellPath = join(root, 'apps', 'web', 'src', 'components', 'settings', 'SettingsShell.tsx');
  const copyPath = join(root, 'apps', 'web', 'src', 'lib', 'copy', 'settings.ts');
  const errors = [];

  if (!existsSync(shellPath)) {
    return { tabs: [], errors: ['Missing frontend SettingsShell.tsx'] };
  }
  if (!existsSync(copyPath)) {
    return { tabs: [], errors: ['Missing frontend settings copy dictionary (settings.ts)'] };
  }

  // 1. Dynamically extract ordered tab IDs from `const tabs = [...]` in SettingsShell.tsx
  const shellSrc = readFileSync(shellPath, 'utf8');
  const shellSf = ts.createSourceFile(
    shellPath,
    shellSrc,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const tabIds = [];
  const visitShell = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'tabs' &&
      node.initializer &&
      ts.isArrayLiteralExpression(node.initializer)
    ) {
      for (const elem of node.initializer.elements) {
        if (!ts.isObjectLiteralExpression(elem)) continue;
        for (const prop of elem.properties) {
          if (
            ts.isPropertyAssignment(prop) &&
            ts.isIdentifier(prop.name) &&
            prop.name.text === 'id' &&
            ts.isStringLiteral(prop.initializer)
          ) {
            tabIds.push(prop.initializer.text);
          }
        }
      }
    }
    ts.forEachChild(node, visitShell);
  };
  visitShell(shellSf);

  // 2. Dynamically extract ZH tab labels from `SETTINGS_ZH.shell.tabs` in settings.ts
  const copySrc = readFileSync(copyPath, 'utf8');
  const copySf = ts.createSourceFile(
    copyPath,
    copySrc,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const labelsById = new Map();
  const findProp = (obj, propName) => {
    if (!ts.isObjectLiteralExpression(obj)) return null;
    for (const prop of obj.properties) {
      if (
        ts.isPropertyAssignment(prop) &&
        ((ts.isIdentifier(prop.name) && prop.name.text === propName) ||
          (ts.isStringLiteral(prop.name) && prop.name.text === propName))
      ) {
        return prop.initializer;
      }
    }
    return null;
  };
  const visitCopy = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'SETTINGS_ZH' &&
      node.initializer &&
      ts.isObjectLiteralExpression(node.initializer)
    ) {
      const shellObj = findProp(node.initializer, 'shell');
      const tabsObj = shellObj ? findProp(shellObj, 'tabs') : null;
      if (tabsObj && ts.isObjectLiteralExpression(tabsObj)) {
        for (const prop of tabsObj.properties) {
          if (!ts.isPropertyAssignment(prop)) continue;
          const id = ts.isIdentifier(prop.name)
            ? prop.name.text
            : ts.isStringLiteral(prop.name)
              ? prop.name.text
              : null;
          if (!id || !ts.isObjectLiteralExpression(prop.initializer)) continue;
          const labelExpr = findProp(prop.initializer, 'label');
          if (labelExpr && ts.isStringLiteral(labelExpr)) {
            labelsById.set(id, labelExpr.text);
          }
        }
      }
    }
    ts.forEachChild(node, visitCopy);
  };
  visitCopy(copySf);

  if (tabIds.length === 0) {
    errors.push('Could not extract Settings tab IDs from SettingsShell.tsx');
  }
  const tabs = tabIds.map((id) => ({
    id,
    label: labelsById.get(id) ?? null,
  }));
  for (const tab of tabs) {
    if (!tab.label) {
      errors.push(
        `Missing ZH label for Settings tab "${tab.id}" in apps/web/src/lib/copy/settings.ts`,
      );
    }
  }
  return { tabs, errors };
}

function stripFencedCodeBlocks(markdown) {
  return markdown.replace(/```[\s\S]*?```/g, (block) => {
    // Preserve line count so reported line numbers stay accurate.
    return block.replace(/[^\n]/g, ' ');
  });
}

function stripParentheticalSegments(line) {
  let out = '';
  let depth = 0;
  for (const ch of line) {
    if (ch === '(') {
      depth += 1;
      out += ' ';
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1);
      out += ' ';
    } else if (depth === 0) {
      out += ch;
    } else {
      out += ' ';
    }
  }
  return out;
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text[i] === '\n') line += 1;
  }
  return line;
}

function extractFrontmatterTools(markdown) {
  const refs = [];
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!fmMatch) return refs;
  const fmLines = fmMatch[1].split(/\r?\n/);
  let inListField = false;
  for (let i = 0; i < fmLines.length; i += 1) {
    const line = fmLines[i];
    const lineNum = i + 2;
    const fieldMatch = /^(allowed-tools|tools)\s*:\s*(.*)$/.exec(line.trim());
    if (fieldMatch) {
      const rest = fieldMatch[2].trim();
      if (!rest) {
        inListField = true;
        continue;
      }
      inListField = false;
      const cleaned = rest.replace(/^\[/, '').replace(/\]$/, '');
      for (const rawToken of cleaned.split(/[\s,]+/)) {
        const token = rawToken.replace(/^['"]|['"]$/g, '').trim();
        if (/^[a-z][a-z0-9_]*$/.test(token)) {
          refs.push({ tool: token, line: lineNum, kind: 'frontmatter' });
        }
      }
      continue;
    }
    if (inListField) {
      const itemMatch = /^-\s+['"]?([a-z][a-z0-9_]*)['"]?\s*$/.exec(line.trim());
      if (itemMatch) {
        refs.push({ tool: itemMatch[1], line: lineNum, kind: 'frontmatter' });
      } else if (line.trim() && !line.startsWith(' ')) {
        inListField = false;
      }
    }
  }
  return refs;
}

function extractProseToolReferences(text, { includeToolListLines = false } = {}) {
  const refs = [];
  const stripped = stripFencedCodeBlocks(text);

  // 1. Backticked tool call invocations: `tool_name(...)` starting right after opening backtick
  const callRe = /`([a-z][a-z0-9_]*)\s*\(/g;
  for (let m = callRe.exec(stripped); m !== null; m = callRe.exec(stripped)) {
    refs.push({ tool: m[1], line: lineNumberAt(stripped, m.index), kind: 'call' });
  }

  // 2. Explicit contextual tool phrases: "`foo` tool", "tool `foo`", "call `foo`", "publish via `foo`"
  // Use negative lookahead/lookbehind on `-` so compound adjectives like "19/20-tool `main`" or
  // "`openai_chat` tool-less" are not misread as noun "tool".
  const phrasePatterns = [
    /`([a-z][a-z0-9_]+)`\s+(?:tool|工具)(?![-\w])/g,
    /(?<![-\w])(?:tool|工具)\s+`([a-z][a-z0-9_]+)`/g,
    /(?<![-\w])(?:call|invoke|calling|invoking)\s+`([a-z][a-z0-9_]+)`/g,
    /(?<![-\w])publish\s+via\s+`([a-z][a-z0-9_]+)`/g,
  ];
  for (const re of phrasePatterns) {
    for (let m = re.exec(stripped); m !== null; m = re.exec(stripped)) {
      refs.push({ tool: m[1], line: lineNumberAt(stripped, m.index), kind: 'phrase' });
    }
  }

  // 3. Explicit toolset enumeration lines in handbook / docs/18 (outside parenthetical notes):
  // inspect each comma-separated item whose head token is a backticked lowercase identifier.
  if (includeToolListLines) {
    const toolListLineRe =
      /(?:Core hands|Light perception|Converged recall|Semantic desk tools|Minimal 3-tool async subagents|Conditional deferred MCP|Explicitly excluded from `main`|Core workspace & perception:)/;
    const lines = stripped.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const rawLine = lines[i];
      if (!toolListLineRe.test(rawLine)) continue;
      const colonIdx = rawLine.indexOf(':');
      if (colonIdx === -1) continue;
      const afterColon = stripParentheticalSegments(rawLine.slice(colonIdx + 1));
      for (const segment of afterColon.split(',')) {
        const leading = /^\s*(?:and\s+(?:deferred\s+)?)?`([a-z][a-z0-9_]*)`/.exec(segment);
        if (leading) {
          refs.push({ tool: leading[1], line: i + 1, kind: 'tool-list' });
        }
      }
    }
  }

  return refs;
}

function extractKernelChapterNumbers(handbookText) {
  const nums = [];
  for (const line of handbookText.split(/\r?\n/)) {
    const m = /^##\s+(\d+)\.\s+/.exec(line.trim());
    if (m) nums.push(Number.parseInt(m[1], 10));
  }
  return nums;
}

function extractDocsChapterNumbers(docsText) {
  const sectionStart = docsText.indexOf('## Handbook chapters');
  if (sectionStart === -1) return [];
  const after = docsText.slice(sectionStart + '## Handbook chapters'.length);
  const nextH2 = after.search(/\r?\n##\s+/);
  const section = nextH2 === -1 ? after : after.slice(0, nextH2);
  const nums = [];
  for (const line of section.split(/\r?\n/)) {
    const m = /^(\d+)\.\s+\*\*/.exec(line);
    if (m) nums.push(Number.parseInt(m[1], 10));
  }
  return nums;
}

export async function checkSelfHandbook(root, options = {}) {
  const errors = [];
  const protocolDistPath =
    options.protocolDistPath ?? join(root, 'packages', 'protocol', 'dist', 'index.js');

  if (!existsSync(protocolDistPath)) {
    return {
      ok: false,
      errors: [
        `Compiled @ailora/protocol not found at ${protocolDistPath}; run "pnpm --filter @ailora/protocol build" first.`,
      ],
      stats: null,
    };
  }

  const protocol = await import(pathToFileURL(protocolDistPath).href);
  const { TOOL_REGISTRY, toolsForMainAgent, MEMORY_TOOL_ACTIONS } = protocol;
  if (
    !TOOL_REGISTRY ||
    typeof toolsForMainAgent !== 'function' ||
    !Array.isArray(MEMORY_TOOL_ACTIONS)
  ) {
    return {
      ok: false,
      errors: [
        'Compiled @ailora/protocol is missing required exports (TOOL_REGISTRY, toolsForMainAgent, MEMORY_TOOL_ACTIONS).',
      ],
      stats: null,
    };
  }

  const activeToolNames = new Set(Object.keys(TOOL_REGISTRY));
  const mainTools = toolsForMainAgent({ hasEnabledMcpServers: true });
  const memoryActions = [...MEMORY_TOOL_ACTIONS];

  const kernelPath = join(root, 'apps', 'server', 'src', 'interaction', 'self-handbook.ts');
  const docsPath = join(root, 'docs', '18-ailora-self-handbook.md');

  if (!existsSync(kernelPath)) {
    errors.push('Missing apps/server/src/interaction/self-handbook.ts');
  }
  if (!existsSync(docsPath)) {
    errors.push('Missing docs/18-ailora-self-handbook.md');
  }
  if (errors.length > 0) {
    return { ok: false, errors, stats: null };
  }

  const { version, handbookText } = parseHandbookSource(kernelPath);
  const docsText = readFileSync(docsPath, 'utf8');

  // 1. Version & core chapter parity
  if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
    errors.push(
      `Invalid or missing AILORA_HANDBOOK_VERSION in self-handbook.ts (got ${String(version)})`,
    );
  }
  if (!handbookText) {
    errors.push('Could not extract AILORA_SELF_HANDBOOK array from self-handbook.ts');
  }
  if (version) {
    if (!docsText.includes('AILORA_HANDBOOK_VERSION')) {
      errors.push('docs/18-ailora-self-handbook.md must reference AILORA_HANDBOOK_VERSION');
    }
    if (!docsText.includes(version)) {
      errors.push(
        `Version drift: self-handbook.ts declares AILORA_HANDBOOK_VERSION = "${version}" but docs/18-ailora-self-handbook.md does not include "${version}"`,
      );
    }
  }

  if (handbookText) {
    const kernelChapters = extractKernelChapterNumbers(handbookText);
    const docsChapters = extractDocsChapterNumbers(docsText);
    if (kernelChapters.length < 7) {
      errors.push(
        `self-handbook.ts declares only ${kernelChapters.length} numbered chapter(s); expected at least 7`,
      );
    }
    if (JSON.stringify(kernelChapters) !== JSON.stringify(docsChapters)) {
      errors.push(
        `Chapter parity mismatch: self-handbook.ts has [${kernelChapters.join(', ')}] vs docs/18-ailora-self-handbook.md [${docsChapters.join(', ')}]`,
      );
    }
  }

  // 2. Active main tools & memory actions dynamic coverage
  if (handbookText) {
    for (const toolName of mainTools) {
      const re = new RegExp(`\\b${escapeRegExp(toolName)}\\b`);
      if (!re.test(handbookText)) {
        errors.push(`Active main tool "${toolName}" is missing from self-handbook.ts`);
      }
      if (!re.test(docsText)) {
        errors.push(
          `Active main tool "${toolName}" is missing from docs/18-ailora-self-handbook.md`,
        );
      }
    }
    for (const action of memoryActions) {
      const re = new RegExp(`\\b${escapeRegExp(action)}\\b`);
      if (!re.test(handbookText)) {
        errors.push(`Active memory action "${action}" is missing from self-handbook.ts`);
      }
      if (!re.test(docsText)) {
        errors.push(
          `Active memory action "${action}" is missing from docs/18-ailora-self-handbook.md`,
        );
      }
    }
  }

  // 3. Dynamic unknown tool reference scan (self-handbook.ts, docs/18, docs/skills/**/SKILL.md)
  const validateToolRefs = (relFile, refs) => {
    const seen = new Set();
    for (const ref of refs) {
      if (activeToolNames.has(ref.tool)) continue;
      const dedupeKey = `${relFile}:${ref.line}:${ref.tool}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      errors.push(
        `${relFile}:${ref.line} references unknown/retired tool "${ref.tool}" (${ref.kind}) not in active TOOL_REGISTRY`,
      );
    }
  };

  if (handbookText) {
    validateToolRefs(
      'apps/server/src/interaction/self-handbook.ts',
      extractProseToolReferences(handbookText, { includeToolListLines: true }),
    );
  }
  validateToolRefs(
    'docs/18-ailora-self-handbook.md',
    extractProseToolReferences(docsText, { includeToolListLines: true }),
  );

  const skillFiles = walkSkillFiles(join(root, 'docs', 'skills'));
  for (const skillFile of skillFiles) {
    const skillText = readFileSync(skillFile, 'utf8');
    const relSkill = toPosix(relative(root, skillFile));
    const fmRefs = extractFrontmatterTools(skillText);
    const proseRefs = extractProseToolReferences(skillText, { includeToolListLines: false });
    validateToolRefs(relSkill, [...fmRefs, ...proseRefs]);
  }

  // 4. Dynamic Settings 7-tab parity against frontend SettingsShell.tsx + settings.ts
  const { tabs, errors: tabErrors } = extractSettingsTabs(root);
  errors.push(...tabErrors);
  if (tabs.length !== 7) {
    errors.push(`Expected 7 Settings tabs in SettingsShell.tsx, found ${tabs.length}`);
  }
  if (handbookText) {
    for (const tab of tabs) {
      if (!tab.label) continue;
      if (!handbookText.includes(tab.label)) {
        errors.push(
          `Frontend Settings tab "${tab.label}" (${tab.id}) is missing from self-handbook.ts`,
        );
      }
      if (!docsText.includes(tab.label)) {
        errors.push(
          `Frontend Settings tab "${tab.label}" (${tab.id}) is missing from docs/18-ailora-self-handbook.md`,
        );
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    stats: {
      version,
      activeToolsCount: activeToolNames.size,
      mainToolsCount: mainTools.length,
      memoryActionsCount: memoryActions.length,
      settingsTabsCount: tabs.length,
      skillFilesScanned: skillFiles.length,
    },
  };
}

async function runSelfTest() {
  const protocolDistPath = join(REPO_ROOT, 'packages', 'protocol', 'dist', 'index.js');
  const temp = mkdtempSync(join(tmpdir(), 'ailora-self-handbook-check-'));
  const cases = [];

  try {
    const seedFixture = (name) => {
      const dir = join(temp, name);
      mkdirSync(join(dir, 'apps', 'server', 'src', 'interaction'), { recursive: true });
      mkdirSync(join(dir, 'apps', 'web', 'src', 'components', 'settings'), { recursive: true });
      mkdirSync(join(dir, 'apps', 'web', 'src', 'lib', 'copy'), { recursive: true });
      mkdirSync(join(dir, 'docs', 'skills', 'interactive-app'), { recursive: true });

      copyFileSync(
        join(REPO_ROOT, 'apps', 'server', 'src', 'interaction', 'self-handbook.ts'),
        join(dir, 'apps', 'server', 'src', 'interaction', 'self-handbook.ts'),
      );
      copyFileSync(
        join(REPO_ROOT, 'docs', '18-ailora-self-handbook.md'),
        join(dir, 'docs', '18-ailora-self-handbook.md'),
      );
      copyFileSync(
        join(REPO_ROOT, 'docs', 'skills', 'interactive-app', 'SKILL.md'),
        join(dir, 'docs', 'skills', 'interactive-app', 'SKILL.md'),
      );
      copyFileSync(
        join(REPO_ROOT, 'apps', 'web', 'src', 'components', 'settings', 'SettingsShell.tsx'),
        join(dir, 'apps', 'web', 'src', 'components', 'settings', 'SettingsShell.tsx'),
      );
      copyFileSync(
        join(REPO_ROOT, 'apps', 'web', 'src', 'lib', 'copy', 'settings.ts'),
        join(dir, 'apps', 'web', 'src', 'lib', 'copy', 'settings.ts'),
      );
      return dir;
    };

    // Case 1: valid clean fixture passes
    const validDir = seedFixture('valid');
    const validRes = await checkSelfHandbook(validDir, { protocolDistPath });
    if (!validRes.ok) {
      throw new Error(`valid fixture rejected: ${validRes.errors.join('; ')}`);
    }
    cases.push('valid fixture passes');

    // Case 2: version mismatch between self-handbook.ts and docs/18 fails
    const versionDriftDir = seedFixture('version-drift');
    const docsFile = join(versionDriftDir, 'docs', '18-ailora-self-handbook.md');
    writeFileSync(
      docsFile,
      readFileSync(docsFile, 'utf8').replaceAll(validRes.stats.version, '0.0.1'),
      'utf8',
    );
    const versionDriftRes = await checkSelfHandbook(versionDriftDir, { protocolDistPath });
    if (versionDriftRes.ok || !versionDriftRes.errors.some((e) => e.includes('Version drift'))) {
      throw new Error('version drift fixture should fail');
    }
    cases.push('version mismatch fails');

    // Case 3: missing active main tool fails
    const missingToolDir = seedFixture('missing-tool');
    const kernelMissing = join(
      missingToolDir,
      'apps',
      'server',
      'src',
      'interaction',
      'self-handbook.ts',
    );
    writeFileSync(
      kernelMissing,
      readFileSync(kernelMissing, 'utf8').replaceAll('manage_plugins', 'omitted_entry'),
      'utf8',
    );
    const missingToolRes = await checkSelfHandbook(missingToolDir, { protocolDistPath });
    if (
      missingToolRes.ok ||
      !missingToolRes.errors.some((e) => e.includes('Active main tool "manage_plugins"'))
    ) {
      throw new Error('missing active main tool fixture should fail');
    }
    cases.push('missing active main tool fails');

    // Case 4: missing active memory action (`set_avatar`) fails
    const missingActionDir = seedFixture('missing-action');
    const docsMissingAction = join(missingActionDir, 'docs', '18-ailora-self-handbook.md');
    writeFileSync(
      docsMissingAction,
      readFileSync(docsMissingAction, 'utf8').replaceAll('set_avatar', 'omitted_action'),
      'utf8',
    );
    const missingActionRes = await checkSelfHandbook(missingActionDir, { protocolDistPath });
    if (
      missingActionRes.ok ||
      !missingActionRes.errors.some((e) => e.includes('Active memory action "set_avatar"'))
    ) {
      throw new Error('missing memory action fixture should fail');
    }
    cases.push('missing memory action fails');

    // Case 5: unknown tool call in self-handbook.ts fails dynamically (no hardcoded banlist)
    const unknownCallDir = seedFixture('unknown-call');
    const kernelUnknown = join(
      unknownCallDir,
      'apps',
      'server',
      'src',
      'interaction',
      'self-handbook.ts',
    );
    writeFileSync(
      kernelUnknown,
      readFileSync(kernelUnknown, 'utf8').replace(
        "'## 7. Conduct & maintenance',",
        "'## 7. Conduct & maintenance',\n  '- Call `nonexistent_dynamic_tool({ id: 1 })` when testing.',",
      ),
      'utf8',
    );
    const unknownCallRes = await checkSelfHandbook(unknownCallDir, { protocolDistPath });
    if (
      unknownCallRes.ok ||
      !unknownCallRes.errors.some((e) => e.includes('nonexistent_dynamic_tool'))
    ) {
      throw new Error('unknown tool call fixture should fail');
    }
    cases.push('unknown tool call fails dynamically');

    // Case 6: unknown tool in SKILL.md frontmatter `allowed-tools` fails
    const skillFmDir = seedFixture('skill-fm');
    mkdirSync(join(skillFmDir, 'docs', 'skills', 'sample-skill'), { recursive: true });
    writeFileSync(
      join(skillFmDir, 'docs', 'skills', 'sample-skill', 'SKILL.md'),
      '---\nname: sample\nallowed-tools: read obsolete_ghost_tool\n---\n\n# Sample\n',
      'utf8',
    );
    const skillFmRes = await checkSelfHandbook(skillFmDir, { protocolDistPath });
    if (skillFmRes.ok || !skillFmRes.errors.some((e) => e.includes('obsolete_ghost_tool'))) {
      throw new Error('SKILL.md unknown frontmatter tool fixture should fail');
    }
    cases.push('SKILL.md unknown frontmatter tool fails');

    // Case 7: unknown tool phrase in SKILL.md prose fails
    const skillProseDir = seedFixture('skill-prose');
    mkdirSync(join(skillProseDir, 'docs', 'skills', 'prose-skill'), { recursive: true });
    writeFileSync(
      join(skillProseDir, 'docs', 'skills', 'prose-skill', 'SKILL.md'),
      '---\nname: prose\n---\n\nUse the `phantom_media_tool` tool to display items.\n',
      'utf8',
    );
    const skillProseRes = await checkSelfHandbook(skillProseDir, { protocolDistPath });
    if (skillProseRes.ok || !skillProseRes.errors.some((e) => e.includes('phantom_media_tool'))) {
      throw new Error('SKILL.md unknown prose tool fixture should fail');
    }
    cases.push('SKILL.md unknown prose tool fails');

    // Case 8: missing frontend Settings tab label fails dynamically
    const missingTabDir = seedFixture('missing-tab');
    const kernelMissingTab = join(
      missingTabDir,
      'apps',
      'server',
      'src',
      'interaction',
      'self-handbook.ts',
    );
    writeFileSync(
      kernelMissingTab,
      readFileSync(kernelMissingTab, 'utf8').replaceAll('设备与备份', '设备设置'),
      'utf8',
    );
    const missingTabRes = await checkSelfHandbook(missingTabDir, { protocolDistPath });
    if (
      missingTabRes.ok ||
      !missingTabRes.errors.some((e) => e.includes('Frontend Settings tab "设备与备份"'))
    ) {
      throw new Error('missing Settings tab label fixture should fail');
    }
    cases.push('missing Settings tab label fails');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }

  console.log(`[self-handbook] self-test OK (${cases.length} cases)`);
}

if (resolve(process.argv[1] ?? '') === resolve(fileURLToPath(import.meta.url))) {
  const run = async () => {
    if (process.argv.includes('--self-test')) {
      await runSelfTest();
      return;
    }
    const result = await checkSelfHandbook(process.cwd());
    if (!result.ok) {
      console.error(`[self-handbook] FAILED: ${result.errors.length} issue(s)`);
      for (const err of result.errors) console.error(`- ${err}`);
      process.exit(1);
    }
    const s = result.stats;
    console.log(
      `[self-handbook] OK: v${s.version}, ${s.mainToolsCount} main tools, ${s.memoryActionsCount} memory actions, ${s.settingsTabsCount} Settings tabs, ${s.skillFilesScanned} SKILL.md file(s) verified against ${s.activeToolsCount} active TOOL_REGISTRY tools`,
    );
  };
  run().catch((err) => {
    console.error(`[self-handbook] FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
