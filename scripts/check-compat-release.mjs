#!/usr/bin/env node
/**
 * ADR-0043 compatibility cutover release gate.
 *
 * Enforces:
 * - manifest schema/stage matches `COMPAT_RELEASE_STAGE` in packages/protocol/src/compat.ts;
 * - stage N: every active legacy adapter exists, and no runtime code writes the frozen
 *   `run_handoffs` table outside the migration allowlist;
 * - stage N+1: every deletion target is absent/removed and no retired pattern is referenced
 *   outside the migration allowlist.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const ROOT = process.cwd();
const MANIFEST_PATH = join(ROOT, 'compat-release.json');
const PROTOCOL_COMPAT_PATH = join(ROOT, 'packages/protocol/src/compat.ts');

function fail(message) {
  console.error(`[check-compat-release] FAIL: ${message}`);
  process.exit(1);
}

function readManifest() {
  if (!existsSync(MANIFEST_PATH)) fail('compat-release.json is missing');
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
  } catch (err) {
    fail(`compat-release.json is not valid JSON: ${err.message}`);
  }
  if (manifest.stage !== 'N' && manifest.stage !== 'N+1') {
    fail(`unexpected stage "${manifest.stage}"`);
  }
  for (const key of [
    'legacy_adapters',
    'deletion_targets',
    'migration_allowlist',
    'covered_data',
    'retired_patterns',
    'retired_pattern_checks',
  ]) {
    if (!Array.isArray(manifest[key])) fail(`manifest.${key} must be an array`);
  }
  return manifest;
}

function readProtocolCompat() {
  if (!existsSync(PROTOCOL_COMPAT_PATH)) fail('packages/protocol/src/compat.ts is missing');
  const source = readFileSync(PROTOCOL_COMPAT_PATH, 'utf8');
  const stageMatch = /COMPAT_RELEASE_STAGE[^=]*=\s*['"]([^'"]+)['"]/.exec(source);
  const schemaMatch = /COMPAT_RELEASE_SCHEMA[^=]*=\s*['"]([^'"]+)['"]/.exec(source);
  if (!stageMatch) fail('COMPAT_RELEASE_STAGE constant not found');
  if (!schemaMatch) fail('COMPAT_RELEASE_SCHEMA constant not found');
  return { stage: stageMatch[1], schema: schemaMatch[1] };
}

function validateRetiredPatternChecks(manifest) {
  const patterns = new Set(manifest.retired_patterns);
  const seen = new Set();
  for (const check of manifest.retired_pattern_checks) {
    if (!check || typeof check !== 'object' || typeof check.pattern !== 'string') {
      fail('retired_pattern_checks entries must have a string pattern');
    }
    if (!patterns.has(check.pattern)) {
      fail(`retired_pattern_checks references unknown pattern ${check.pattern}`);
    }
    seen.add(check.pattern);
    let regex;
    try {
      regex = new RegExp(check.pattern);
    } catch (err) {
      fail(`invalid retired pattern ${check.pattern}: ${err.message}`);
    }
    const matches = Array.isArray(check.matches) ? check.matches : [];
    const rejects = Array.isArray(check.rejects) ? check.rejects : [];
    if (matches.length === 0) {
      fail(`retired_pattern_checks for ${check.pattern} needs at least one matching sample`);
    }
    for (const sample of matches) {
      if (typeof sample !== 'string' || !regex.test(sample)) {
        fail(
          `retired pattern /${check.pattern}/ does not match positive sample ${JSON.stringify(sample)} (over-escaped?)`,
        );
      }
    }
    for (const sample of rejects) {
      if (typeof sample !== 'string' || regex.test(sample)) {
        fail(
          `retired pattern /${check.pattern}/ falsely matches negative sample ${JSON.stringify(sample)}`,
        );
      }
    }
  }
  for (const pattern of manifest.retired_patterns) {
    if (!seen.has(pattern)) {
      fail(`retired pattern ${pattern} has no self-test in retired_pattern_checks`);
    }
  }
}

function normalize(relPath) {
  return relPath.split(sep).join('/');
}

function withinAllowlist(relPath, allowlist) {
  const normalized = normalize(relPath);
  return allowlist.some((entry) => {
    const normalizedEntry = normalize(entry).replace(/\/+$/, '');
    return normalized === normalizedEntry || normalized.startsWith(`${normalizedEntry}/`);
  });
}

function listScanFiles() {
  const roots = ['apps/server/src', 'apps/web/src', 'packages', 'scripts', 'evals'];
  const files = [];
  const walk = (absDir) => {
    if (!existsSync(absDir)) return;
    for (const entry of readdirSync(absDir)) {
      if (entry === 'node_modules' || entry === 'dist' || entry === '.turbo') continue;
      const abs = join(absDir, entry);
      const stat = statSync(abs);
      if (stat.isDirectory()) walk(abs);
      else if (/\.(?:ts|tsx|js|mjs|cjs|json|sql)$/.test(entry)) {
        files.push(normalize(relative(ROOT, abs)));
      }
    }
  };
  for (const root of roots) walk(join(ROOT, root));
  return files;
}

function fileContainsSymbol(relPath, symbol) {
  const abs = join(ROOT, relPath);
  if (!existsSync(abs)) return false;
  const source = readFileSync(abs, 'utf8');
  return new RegExp(`\\b${symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(source);
}

function fileMatchesPattern(relPath, pattern) {
  const abs = join(ROOT, relPath);
  if (!existsSync(abs)) return false;
  try {
    return new RegExp(pattern).test(readFileSync(abs, 'utf8'));
  } catch (err) {
    fail(`invalid regex pattern ${pattern}: ${err.message}`);
  }
}

const manifest = readManifest();
const protocolCompat = readProtocolCompat();
if (manifest.schema_version !== protocolCompat.schema) {
  fail(
    `manifest schema_version "${manifest.schema_version}" != COMPAT_RELEASE_SCHEMA "${protocolCompat.schema}"`,
  );
}
if (manifest.stage !== protocolCompat.stage) {
  fail(`manifest stage "${manifest.stage}" != COMPAT_RELEASE_STAGE "${protocolCompat.stage}"`);
}
if (manifest.covered_data.length === 0) fail('covered_data must not be empty');
if (manifest.migration_allowlist.length === 0) fail('migration_allowlist must not be empty');
validateRetiredPatternChecks(manifest);

const files = listScanFiles();
const allowlist = manifest.migration_allowlist;

if (manifest.stage === 'N') {
  if (manifest.legacy_adapters.length === 0) {
    fail('stage N requires at least one declared legacy adapter');
  }
  if (manifest.deletion_targets.length === 0) {
    fail('stage N requires deletion_targets for N+1');
  }
  for (const adapter of manifest.legacy_adapters) {
    if (!adapter.file || !existsSync(join(ROOT, adapter.file))) {
      fail(`declared legacy adapter file is missing: ${adapter.file}`);
    }
    for (const symbol of adapter.symbols ?? []) {
      if (!fileContainsSymbol(adapter.file, symbol)) {
        fail(`declared legacy adapter symbol ${symbol} not found in ${adapter.file}`);
      }
    }
    for (const pattern of adapter.patterns ?? []) {
      if (!fileMatchesPattern(adapter.file, pattern)) {
        fail(`declared legacy adapter pattern /${pattern}/ not found in ${adapter.file}`);
      }
    }
  }
  const frozenWritePattern =
    /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM|REPLACE\s+INTO)\s+(?:main\.)?["`]?run_handoffs["`]?\b/i;
  for (const relPath of files) {
    if (withinAllowlist(relPath, allowlist)) continue;
    if (relPath.includes('__tests__')) continue;
    if (!relPath.endsWith('.ts') && !relPath.endsWith('.tsx') && !relPath.endsWith('.mjs'))
      continue;
    const source = readFileSync(join(ROOT, relPath), 'utf8');
    if (frozenWritePattern.test(source)) {
      fail(`runtime write to frozen legacy run_handoffs table in ${relPath}`);
    }
  }
  console.log(
    `[check-compat-release] OK stage=N adapters=${manifest.legacy_adapters.length} deletion_targets=${manifest.deletion_targets.length}`,
  );
  process.exit(0);
}

// Stage N+1
if (manifest.legacy_adapters.length !== 0) {
  fail('stage N+1 must not declare active legacy_adapters');
}
for (const target of manifest.deletion_targets) {
  if (!target.path) fail('deletion_targets entry missing path');
  const abs = join(ROOT, target.path);
  const hasSymbols = Array.isArray(target.symbols) && target.symbols.length > 0;
  const hasPatterns = Array.isArray(target.patterns) && target.patterns.length > 0;
  if ((hasSymbols || hasPatterns) && !existsSync(abs)) {
    fail(
      `deletion target file is missing (update compat-release.json after a rename): ${target.path}`,
    );
  }
  if (hasSymbols) {
    for (const symbol of target.symbols) {
      if (fileContainsSymbol(target.path, symbol)) {
        fail(`deletion target symbol ${symbol} still exists in ${target.path}`);
      }
    }
  }
  if (hasPatterns) {
    for (const pattern of target.patterns) {
      if (fileMatchesPattern(target.path, pattern)) {
        fail(`deletion target pattern /${pattern}/ still exists in ${target.path}`);
      }
    }
  }
  if (!hasSymbols && !hasPatterns && existsSync(abs)) {
    fail(`deletion target file still exists: ${target.path}`);
  }
}
for (const pattern of manifest.retired_patterns) {
  let regex;
  try {
    regex = new RegExp(pattern);
  } catch (err) {
    fail(`invalid retired pattern ${pattern}: ${err.message}`);
  }
  for (const relPath of files) {
    if (withinAllowlist(relPath, allowlist)) continue;
    if (relPath === 'scripts/check-compat-release.mjs') continue;
    const source = readFileSync(join(ROOT, relPath), 'utf8');
    if (regex.test(source)) {
      fail(`retired pattern /${pattern}/ still referenced in ${relPath}`);
    }
  }
}
console.log(
  `[check-compat-release] OK stage=N+1 deletion_targets=${manifest.deletion_targets.length} retired_patterns=${manifest.retired_patterns.length}`,
);
