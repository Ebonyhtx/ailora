#!/usr/bin/env node
/**
 * Foundation verification gate: JSON & Schema parsing, SQLite DDL + 4/4 invariants,
 * Litestream/deploy hygiene, inline HTML script syntax & UI invariants, and Markdown link integrity.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, normalize, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();

function verifyJsonAndSchemas() {
  const jsonFiles = [
    'package.json',
    'turbo.json',
    'tsconfig.base.json',
    '.prettierrc.json',
    '.architecture-baseline.json',
    'packages/design-tokens/theme.tokens.json',
    'docs/schemas/character.schema.json',
    'docs/schemas/mcp.schema.json',
    'docs/schemas/sop.schema.json',
    'docs/schemas/board.schema.json',
    'docs/schemas/skill.schema.json',
    'apps/web/components.json',
  ];
  for (const rel of jsonFiles) {
    JSON.parse(readFileSync(join(ROOT, rel), 'utf8'));
  }

  const tokens = JSON.parse(
    readFileSync(join(ROOT, 'packages/design-tokens/theme.tokens.json'), 'utf8'),
  );
  for (const theme of ['cotton-paper', 'celadon-mist', 'midnight-study', 'ink-slate']) {
    if (!tokens.color?.themes?.[theme]) {
      throw new Error(`theme.tokens.json missing color.themes.${theme}`);
    }
  }
  for (const family of ['serif', 'sans', 'mono']) {
    if (!tokens.font?.[family]) {
      throw new Error(`theme.tokens.json missing font.${family}`);
    }
  }
  console.log(
    `[foundation] OK: parsed ${jsonFiles.length} JSON & Schema files + 4-theme DTCG tokens.`,
  );
}

function verifyDeployAndEvalConfigs() {
  const ls = readFileSync(join(ROOT, 'deploy/litestream.yml'), 'utf8');
  if (/^\s*age\s*:/m.test(ls)) {
    throw new Error('deploy/litestream.yml must not include unsupported age: block in v0.5+');
  }
  const required = [
    'evals/promptfooconfig.yaml',
    'deploy/compose.yaml',
    'deploy/Caddyfile',
    'deploy/docker/Dockerfile.core',
    'deploy/docker/Dockerfile.broker',
    'deploy/docker/Dockerfile.sandbox',
  ];
  for (const rel of required) {
    if (!existsSync(join(ROOT, rel))) {
      throw new Error(`Missing required deployment/eval file: ${rel}`);
    }
  }
  execFileSync(process.execPath, ['--check', join(ROOT, 'eslint.config.mjs')], { stdio: 'pipe' });
  console.log(
    '[foundation] OK: ESLint syntax, Promptfoo config & Docker/Caddy/Litestream files verified.',
  );
}

function verifySqliteDdl() {
  const ddlPath = join(ROOT, 'docs/schemas/0001_initial.sql');
  const ddl = readFileSync(ddlPath, 'utf8');
  const serverMigrationPath = join(ROOT, 'apps/server/src/db/migrations/0001_initial.sql');
  if (existsSync(serverMigrationPath)) {
    const serverDdl = readFileSync(serverMigrationPath, 'utf8');
    if (serverDdl !== ddl) {
      throw new Error(
        'Schema drift: apps/server/src/db/migrations/0001_initial.sql differs from docs/schemas/0001_initial.sql',
      );
    }
  }

  const ddl2Path = join(ROOT, 'docs/schemas/0002_five_layer_runtime.sql');
  const ddl2 = readFileSync(ddl2Path, 'utf8');
  const serverMigration2Path = join(
    ROOT,
    'apps/server/src/db/migrations/0002_five_layer_runtime.sql',
  );
  if (existsSync(serverMigration2Path)) {
    const serverDdl2 = readFileSync(serverMigration2Path, 'utf8');
    if (serverDdl2 !== ddl2) {
      throw new Error(
        'Schema drift: apps/server/src/db/migrations/0002_five_layer_runtime.sql differs from docs/schemas/0002_five_layer_runtime.sql',
      );
    }
  }

  const ddl3Path = join(ROOT, 'docs/schemas/0003_footprint_step_details.sql');
  const ddl3 = readFileSync(ddl3Path, 'utf8');
  const serverMigration3Path = join(
    ROOT,
    'apps/server/src/db/migrations/0003_footprint_step_details.sql',
  );
  if (existsSync(serverMigration3Path)) {
    const serverDdl3 = readFileSync(serverMigration3Path, 'utf8');
    if (serverDdl3 !== ddl3) {
      throw new Error(
        'Schema drift: apps/server/src/db/migrations/0003_footprint_step_details.sql differs from docs/schemas/0003_footprint_step_details.sql',
      );
    }
  }

  const ddl4Path = join(ROOT, 'docs/schemas/0004_trash_and_runtime_evolution.sql');
  const ddl4 = readFileSync(ddl4Path, 'utf8');
  const serverMigration4Path = join(
    ROOT,
    'apps/server/src/db/migrations/0004_trash_and_runtime_evolution.sql',
  );
  if (existsSync(serverMigration4Path)) {
    const serverDdl4 = readFileSync(serverMigration4Path, 'utf8');
    if (serverDdl4 !== ddl4) {
      throw new Error(
        'Schema drift: apps/server/src/db/migrations/0004_trash_and_runtime_evolution.sql differs from docs/schemas/0004_trash_and_runtime_evolution.sql',
      );
    }
  }

  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(ddl);
  db.exec(ddl2);
  db.exec(ddl3);
  db.exec(ddl4);

  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table'")
    .all()
    .map((r) => r.name);
  for (const req of [
    'threads',
    'messages',
    'runs',
    'claims',
    'boards',
    'identity_docs',
    'audit_logs',
    'web_sessions',
    'active_streams',
    'skills',
    'registry_pins',
    'router_signals',
    'watch_findings',
    'interaction_cards',
    'personal_vault_items',
    'memory_dream_runs',
  ]) {
    if (!tables.includes(req)) throw new Error(`Missing SQLite table: ${req}`);
  }

  const views = db
    .prepare("SELECT name FROM sqlite_master WHERE type='view'")
    .all()
    .map((r) => r.name);
  for (const reqView of ['v_active_runs', 'v_run_cost']) {
    if (!views.includes(reqView)) throw new Error(`Missing SQLite view: ${reqView}`);
  }

  const claimCols = db
    .prepare('PRAGMA table_info(claims)')
    .all()
    .map((r) => r.name);
  if (!claimCols.includes('valid_at') || !claimCols.includes('invalid_at')) {
    throw new Error('claims table missing bi-temporal valid_at/invalid_at columns');
  }

  const idxNames = db
    .prepare("SELECT name FROM sqlite_master WHERE type='index'")
    .all()
    .map((r) => r.name);
  if (!idxNames.includes('idx_claims_validity')) {
    throw new Error('Missing bi-temporal index idx_claims_validity');
  }

  db.exec(
    "INSERT INTO threads(id,kind,title,created_at,updated_at) VALUES ('t1','main','Main','2026-01-01','2026-01-01');",
  );
  db.exec(
    "INSERT INTO runs(id,thread_id,idempotency_key,trace_id,title,mode,status,created_at,updated_at) VALUES ('r1','t1','ik1','tr1','Test','sop','running','2026-01-01','2026-01-01');",
  );
  db.exec(
    "INSERT INTO audit_logs(id,timestamp,actor,plane,action) VALUES ('a1','2026-01-01','sys','db','init');",
  );

  const invariantQueries = [
    "UPDATE audit_logs SET action='tamper' WHERE id='a1'",
    "DELETE FROM audit_logs WHERE id='a1'",
    "INSERT INTO threads(id,kind,title,created_at,updated_at) VALUES ('t2','main','Dup','2026-01-01','2026-01-01')",
    "INSERT INTO approvals(id,run_id,card_message_id,connector,destination,use_case,impact_summary,scope,risk_tier,created_at) VALUES ('ap1','r1','m1','pay','x','buy','pay','always','high','2026-01-01')",
  ];
  let caught = 0;
  for (const sql of invariantQueries) {
    try {
      db.exec(sql);
    } catch {
      caught += 1;
    }
  }
  if (caught !== 4) {
    throw new Error(`Expected 4 DB invariant violations to fail, got ${caught}`);
  }
  console.log(
    `[foundation] OK: SQLite DDL verified (${tables.length} tables, bi-temporal claims, 4/4 invariants enforced).`,
  );
}

function verifyHtmlPages() {
  const pages = [
    'docs/prototype/ailora-ui-v4-preview.html',
    'docs/ailora-architecture-overview.html',
    'docs/ailora-landing.html',
    'website/index.html',
    'website/404.html',
  ];
  for (const rel of pages) {
    const html = readFileSync(join(ROOT, rel), 'utf8');
    const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
    if (scripts.length === 0 && !rel.startsWith('website/')) {
      throw new Error(`No inline scripts found in ${rel}`);
    }
    scripts.forEach((match, idx) => {
      if (!match[1].trim()) return;
      try {
        new Function(match[1]);
      } catch (err) {
        throw new Error(`JS syntax error in ${rel} script#${idx}: ${err.message}`);
      }
    });
  }
  execFileSync(process.execPath, ['--check', join(ROOT, 'website/app.js')], { stdio: 'pipe' });

  const proto = readFileSync(join(ROOT, 'docs/prototype/ailora-ui-v4-preview.html'), 'utf8');
  for (const needle of [
    '历史预览',
    'cotton-paper',
    'celadon-mist',
    'midnight-study',
    'ink-slate',
    'startViewTransition',
    'prefers-reduced-motion',
  ]) {
    if (!proto.includes(needle)) {
      throw new Error(`UI prototype missing required v9.0 invariant/token: ${needle}`);
    }
  }
  console.log(
    `[foundation] OK: HTML inline JS syntax & v9.0 UI invariants verified across ${pages.length} interactive HTML files.`,
  );
}

function* walkMarkdown(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (['.git', 'node_modules', 'private-docs'].includes(entry.name)) continue;
      yield* walkMarkdown(full);
    } else if (entry.name.endsWith('.md')) {
      yield full;
    }
  }
}

function verifyMarkdownLinks() {
  const broken = [];
  let checked = 0;

  for (const file of walkMarkdown(ROOT)) {
    const raw = readFileSync(file, 'utf8');
    const stripped = raw.replace(/```[\s\S]*?```/g, '');
    const baseDir = dirname(file);

    for (const match of stripped.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
      const targetRaw = match[1].trim();
      if (!targetRaw || /^(?:https?:|mailto:|#)/i.test(targetRaw)) continue;
      const targetPath = targetRaw.split('#')[0];
      if (!targetPath) continue;
      checked += 1;
      const resolved = normalize(resolve(baseDir, targetPath));
      if (!existsSync(resolved)) {
        broken.push(`${relative(ROOT, file)} -> ${targetRaw}`);
      }
    }

    for (const match of stripped.matchAll(/(?:href|src)=["']([^"']+)["']/gi)) {
      const targetRaw = match[1].trim();
      if (!targetRaw || /^(?:https?:|mailto:|data:|#)/i.test(targetRaw)) continue;
      const targetPath = targetRaw.split('#')[0];
      if (!targetPath) continue;
      checked += 1;
      const resolved = normalize(resolve(baseDir, targetPath));
      if (!existsSync(resolved)) {
        broken.push(`${relative(ROOT, file)} -> ${targetRaw}`);
      }
    }
  }

  for (const htmlRel of [
    'docs/prototype/ailora-ui-v4-preview.html',
    'docs/ailora-architecture-overview.html',
    'docs/ailora-landing.html',
  ]) {
    const htmlFile = join(ROOT, htmlRel);
    const html = readFileSync(htmlFile, 'utf8');
    const baseDir = dirname(htmlFile);
    for (const match of html.matchAll(/<a\b[^>]*href=["']([^"']+)["']/gi)) {
      const targetRaw = match[1].trim();
      if (!targetRaw || /^(?:https?:|mailto:|#)/i.test(targetRaw)) continue;
      const targetPath = targetRaw.split('#')[0];
      if (!targetPath) continue;
      checked += 1;
      const resolved = normalize(resolve(baseDir, targetPath));
      if (!existsSync(resolved)) {
        broken.push(`${htmlRel} -> ${targetRaw}`);
      }
    }
  }

  if (broken.length > 0) {
    throw new Error(`Broken relative links:\n- ${broken.join('\n- ')}`);
  }
  console.log(
    `[foundation] OK: ${checked} relative Markdown & HTML links verified with 0 dead targets.`,
  );
}

function verifyWebsiteBundle() {
  const cname = readFileSync(join(ROOT, 'website/CNAME'), 'utf8').trim();
  if (cname !== 'ailora.cloud') {
    throw new Error(`website/CNAME expected ailora.cloud, got ${cname}`);
  }
  const websiteFiles = [
    'website/index.html',
    'website/404.html',
    'website/styles.css',
    'website/app.js',
    'website/_headers',
    'cloudflare.config.ts',
  ];
  let assetRefs = 0;
  for (const rel of websiteFiles) {
    const content = readFileSync(join(ROOT, rel), 'utf8');
    for (const forbidden of ['ailora-showcase', 'ailora-ui-v4-preview', 'prototype/']) {
      if (content.includes(forbidden)) {
        throw new Error(`${rel} must not expose prototype reference: ${forbidden}`);
      }
    }
    for (const m of content.matchAll(
      /(?:src|href|data-poster|data-src)=["']\/?(assets\/[^"']+)["']/g,
    )) {
      assetRefs += 1;
      const diskPath = join(ROOT, 'docs', m[1]);
      if (!existsSync(diskPath)) {
        throw new Error(`${rel} references missing website asset: ${m[1]}`);
      }
    }
  }
  console.log(
    `[foundation] OK: official website bundle verified (${assetRefs} asset refs, zero prototype leaks).`,
  );
}

function verifyServiceWorkerAssets() {
  const swPath = join(ROOT, 'apps/web/public/sw.js');
  const sw = readFileSync(swPath, 'utf8');
  for (const token of [
    '__AILORA_PRECACHE_VERSION__',
    "const PRECACHE_URLS = ['__AILORA_PRECACHE_URLS__'];",
  ]) {
    if (!sw.includes(token)) {
      throw new Error(`public/sw.js is missing build placeholder: ${token}`);
    }
  }
  const regexMatch = sw.match(/const IMMUTABLE_ASSET_RE = (\/.*\/i);/);
  if (!regexMatch) {
    throw new Error('public/sw.js is missing IMMUTABLE_ASSET_RE');
  }
  const immutableRe = new Function(`return ${regexMatch[1]};`)();
  for (const hashed of [
    '/assets/index-DZYqpPhQ.js',
    '/assets/ModelsSection-gtpXhdlj.js',
    '/assets/index-DMkxpsrU.css',
    '/assets/inter-latin-wght-normal-Dx4kXJAl.woff2',
  ]) {
    if (!immutableRe.test(hashed)) {
      throw new Error(`public/sw.js must treat hashed build asset as immutable: ${hashed}`);
    }
  }
  const publicAssetsDir = join(ROOT, 'apps/web/public/assets');
  const stack = existsSync(publicAssetsDir) ? [publicAssetsDir] : [];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      const publicUrl = `/${relative(join(ROOT, 'apps/web/public'), full).split('\\').join('/')}`;
      if (immutableRe.test(publicUrl)) {
        throw new Error(
          `public/sw.js must NOT treat unhashed public asset as immutable: ${publicUrl}`,
        );
      }
    }
  }
  if (!sw.includes("cache: 'no-cache'")) {
    throw new Error('public/sw.js network-first path must revalidate unhashed media');
  }
  console.log(
    '[foundation] OK: service worker precache placeholders and asset immutability verified.',
  );
}

function main() {
  verifyJsonAndSchemas();
  verifyDeployAndEvalConfigs();
  verifySqliteDdl();
  verifyHtmlPages();
  verifyWebsiteBundle();
  verifyServiceWorkerAssets();
  verifyMarkdownLinks();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
