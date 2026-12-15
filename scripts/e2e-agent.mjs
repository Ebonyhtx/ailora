#!/usr/bin/env node
/* global document, window */
/**
 * Ailora Fixed Real-Model Agent Acceptance Flow (A01–A11, one continuous session).
 *
 * Boots an isolated Ailora server with a REAL model provider, runs the fixed,
 * non-trivial long-term real-user scenario flow continuously in one day/session
 * (companion memory, multi-article delivery group + adaptive downloads, app
 * generation from collection articles, app iteration, coding deliverable,
 * one-shot + recurring reminders, routine setup slip, approval gate,
 * long-term continuity), enforces hard USD/total/per-scenario token budgets,
 * audits the backend DB + logs (redacted), clicks through every footprint plan
 * step/evidence record and every request record in the foreground, captures
 * desktop/mobile screenshots, and enforces the warm prompt-cache floor (97%
 * default on long multi-call runs, cold first call excluded; ADR-0036). Writes:
 *
 *   - report.json / REPORT.md        scenario verdicts + failures
 *   - backend-audit.json             DB/log/data-flow snapshot
 *   - ui-audit.json                  every clicked footprint/request/self record
 *   - efficiency.md                  per-scenario latency/token/tool efficiency
 *   - screenshots/*.png              desktop + mobile visual evidence
 *
 * Provider credentials are NEVER accepted in chat/committed files. Load them
 * from a gitignored local env file (default `.env.e2e-agent`),
 * process env vars, or a local `--seed-data-dir` holding a sealed vault and a
 * `seed-models.json` studio snapshot. The script never prints secret values.
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright-core';

const ROOT = process.cwd();
let activeE2eDbPath = '';
const DEFAULT_ENV_FILE = join(ROOT, '.env.e2e-agent');
const FALLBACK_ENV_FILE = join(ROOT, '.env.e2e-live');

const BANNED_LABELS = [
  '端侧语音',
  '书案目录',
  '开卷对照',
  '旁聊',
  '深专注',
  'Ailora 要做的事',
  '行迹记录',
  'Ailora 的家',
  '惦记',
  'Ailora 的请求',
  '本地加密保险箱（Vault）',
  '身份',
  '画板',
];
const BANNED_JARGON = [
  'Fast Path',
  'Outbox',
  'Prompt Cache',
  'SQLite',
  'Durable Run',
  'ask_first',
  'allow_auto',
];
const RAW_JSON_MARKERS = ['"selected_value"', '"card_id"', '"thread_id"', '{"', '[{"'];
const INTERNAL_MEMORY_MARKERS = ['[preference]', '<!--', 'clm_'];

let runtimeRedactionSecrets = [];
const SECRET_VALUE_PATTERNS = [/sk-[A-Za-z0-9_-]{16,}/, /Bearer\s+[A-Za-z0-9._-]{20,}/];

function normalizeSecrets(list) {
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const value = raw.trim();
    if (value.length < 8 || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out.sort((a, b) => b.length - a.length);
}

function updateRuntimeSecrets(list) {
  runtimeRedactionSecrets = normalizeSecrets([...runtimeRedactionSecrets, ...list]);
}

function redactSecrets(text, secrets = runtimeRedactionSecrets) {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (!secret) continue;
    out = out.split(secret).join('[REDACTED]');
  }
  for (const pattern of SECRET_VALUE_PATTERNS) {
    out = out.replace(new RegExp(pattern.source, `${pattern.flags}g`), '[REDACTED]');
  }
  return out;
}

function assertNoSecretLeak(text, label, secrets = runtimeRedactionSecrets) {
  const value = String(text ?? '');
  for (const secret of secrets) {
    if (secret && value.includes(secret)) {
      throw new Error(`Secret material leaked into ${label}`);
    }
  }
  for (const pattern of SECRET_VALUE_PATTERNS) {
    if (pattern.test(value)) {
      throw new Error(`Secret-like token pattern leaked into ${label}`);
    }
  }
}

function writeRedactedArtifact(filePath, content, label = filePath) {
  const redacted = redactSecrets(String(content ?? ''));
  assertNoSecretLeak(redacted, label);
  writeFileSync(filePath, redacted, 'utf8');
  const persisted = readFileSync(filePath, 'utf8');
  assertNoSecretLeak(persisted, label);
}

function timestampSlug() {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function parseEnvFile(filePath) {
  const out = {};
  if (!filePath || !existsSync(filePath)) return out;
  const text = readFileSync(filePath, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

function parseCliArgs(argv) {
  const fileEnv = {
    ...parseEnvFile(FALLBACK_ENV_FILE),
    ...parseEnvFile(DEFAULT_ENV_FILE),
  };
  const readEnv = (key, fallbackKey) =>
    process.env[key] ??
    fileEnv[key] ??
    (fallbackKey ? (process.env[fallbackKey] ?? fileEnv[fallbackKey] ?? '') : '');
  const opts = {
    outDir: '',
    port: 18091,
    seedDataDir: readEnv('AILORA_AGENT_E2E_SEED_DATA_DIR', 'AILORA_E2E_SEED_DATA_DIR'),
    envFile: DEFAULT_ENV_FILE,
    vaultMasterKey: readEnv('AILORA_AGENT_E2E_VAULT_MASTER_KEY', 'AILORA_E2E_VAULT_MASTER_KEY'),
    provider: readEnv('AILORA_AGENT_E2E_PROVIDER', 'AILORA_E2E_PROVIDER'),
    apiProtocol: readEnv('AILORA_AGENT_E2E_PROTOCOL', 'AILORA_E2E_PROTOCOL'),
    baseUrl: readEnv('AILORA_AGENT_E2E_BASE_URL', 'AILORA_E2E_BASE_URL'),
    model: readEnv('AILORA_AGENT_E2E_MODEL', 'AILORA_E2E_MODEL'),
    reasoningEffort: readEnv('AILORA_AGENT_E2E_REASONING_EFFORT', 'AILORA_E2E_REASONING_EFFORT'),
    apiKey: readEnv('AILORA_AGENT_E2E_API_KEY', 'AILORA_E2E_API_KEY'),
    maxBudgetUsd: Number(readEnv('AILORA_AGENT_E2E_MAX_BUDGET_USD') || '3'),
    maxTokens: Number(readEnv('AILORA_AGENT_E2E_MAX_TOKENS') || '2500000'),
    maxScenarioTokens: Number(readEnv('AILORA_AGENT_E2E_MAX_SCENARIO_TOKENS') || '800000'),
    minWarmCacheHit: Number(readEnv('AILORA_AGENT_E2E_MIN_WARM_CACHE_HIT') || '0.97'),
    maxScenarioMs: Number(readEnv('AILORA_AGENT_E2E_MAX_SCENARIO_MS') || '480000'),
    timeoutMs: Number(readEnv('AILORA_AGENT_E2E_TIMEOUT_MS') || '360000'),
    headed: false,
    scenariosFilter: null,
    browserCdpUrl: readEnv('AILORA_AGENT_E2E_BROWSER_CDP_URL', 'AILORA_BROWSER_CDP_URL'),
    browserCdpPort: Number(readEnv('AILORA_AGENT_E2E_BROWSER_CDP_PORT') || '19222'),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const nextVal = () => (i + 1 < argv.length ? argv[++i] : '');
    const valueOf = (prefix) => arg.slice(prefix.length);
    if (arg === '--out') opts.outDir = nextVal();
    else if (arg.startsWith('--out=')) opts.outDir = valueOf('--out=');
    else if (arg === '--port') opts.port = Number.parseInt(nextVal(), 10) || opts.port;
    else if (arg.startsWith('--port='))
      opts.port = Number.parseInt(valueOf('--port='), 10) || opts.port;
    else if (arg === '--seed-data-dir') opts.seedDataDir = nextVal();
    else if (arg.startsWith('--seed-data-dir=')) opts.seedDataDir = valueOf('--seed-data-dir=');
    else if (arg === '--env-file') opts.envFile = nextVal();
    else if (arg.startsWith('--env-file=')) opts.envFile = valueOf('--env-file=');
    else if (arg === '--vault-master-key') opts.vaultMasterKey = nextVal();
    else if (arg.startsWith('--vault-master-key='))
      opts.vaultMasterKey = valueOf('--vault-master-key=');
    else if (arg === '--api-key') opts.apiKey = nextVal();
    else if (arg.startsWith('--api-key=')) opts.apiKey = valueOf('--api-key=');
    else if (arg === '--provider') opts.provider = nextVal();
    else if (arg.startsWith('--provider=')) opts.provider = valueOf('--provider=');
    else if (arg === '--protocol') opts.apiProtocol = nextVal();
    else if (arg.startsWith('--protocol=')) opts.apiProtocol = valueOf('--protocol=');
    else if (arg === '--base-url') opts.baseUrl = nextVal();
    else if (arg.startsWith('--base-url=')) opts.baseUrl = valueOf('--base-url=');
    else if (arg === '--model') opts.model = nextVal();
    else if (arg.startsWith('--model=')) opts.model = valueOf('--model=');
    else if (arg === '--reasoning-effort') opts.reasoningEffort = nextVal();
    else if (arg.startsWith('--reasoning-effort='))
      opts.reasoningEffort = valueOf('--reasoning-effort=');
    else if (arg === '--max-budget-usd') opts.maxBudgetUsd = Number(nextVal()) || opts.maxBudgetUsd;
    else if (arg.startsWith('--max-budget-usd='))
      opts.maxBudgetUsd = Number(valueOf('--max-budget-usd=')) || opts.maxBudgetUsd;
    else if (arg === '--max-tokens') opts.maxTokens = Number(nextVal()) || opts.maxTokens;
    else if (arg.startsWith('--max-tokens='))
      opts.maxTokens = Number(valueOf('--max-tokens=')) || opts.maxTokens;
    else if (arg === '--max-scenario-tokens')
      opts.maxScenarioTokens = Number(nextVal()) || opts.maxScenarioTokens;
    else if (arg.startsWith('--max-scenario-tokens='))
      opts.maxScenarioTokens = Number(valueOf('--max-scenario-tokens=')) || opts.maxScenarioTokens;
    else if (arg === '--min-warm-cache-hit')
      opts.minWarmCacheHit = Number(nextVal()) || opts.minWarmCacheHit;
    else if (arg.startsWith('--min-warm-cache-hit='))
      opts.minWarmCacheHit = Number(valueOf('--min-warm-cache-hit=')) || opts.minWarmCacheHit;
    else if (arg === '--max-scenario-ms')
      opts.maxScenarioMs = Number(nextVal()) || opts.maxScenarioMs;
    else if (arg.startsWith('--max-scenario-ms='))
      opts.maxScenarioMs = Number(valueOf('--max-scenario-ms=')) || opts.maxScenarioMs;
    else if (arg === '--timeout-ms') opts.timeoutMs = Number(nextVal()) || opts.timeoutMs;
    else if (arg.startsWith('--timeout-ms='))
      opts.timeoutMs = Number(valueOf('--timeout-ms=')) || opts.timeoutMs;
    else if (arg === '--headed') opts.headed = true;
    else if (arg === '--browser-cdp-url') opts.browserCdpUrl = nextVal();
    else if (arg.startsWith('--browser-cdp-url='))
      opts.browserCdpUrl = valueOf('--browser-cdp-url=');
    else if (arg === '--browser-cdp-port')
      opts.browserCdpPort = Number.parseInt(nextVal(), 10) || opts.browserCdpPort;
    else if (arg.startsWith('--browser-cdp-port='))
      opts.browserCdpPort =
        Number.parseInt(valueOf('--browser-cdp-port='), 10) || opts.browserCdpPort;
    else if (arg === '--scenarios') {
      opts.scenariosFilter = new Set(
        nextVal()
          .split(',')
          .map((v) => v.trim().toUpperCase())
          .filter(Boolean),
      );
    } else if (arg.startsWith('--scenarios=')) {
      opts.scenariosFilter = new Set(
        valueOf('--scenarios=')
          .split(',')
          .map((v) => v.trim().toUpperCase())
          .filter(Boolean),
      );
    }
  }
  if (opts.envFile && resolve(opts.envFile) !== DEFAULT_ENV_FILE) {
    // Re-read an explicitly provided env file without overriding explicit CLI flags.
    const flagged = new Set(
      argv
        .filter((a) => a.startsWith('--'))
        .join(' ')
        .split(/\s+/),
    );
    void flagged;
    const explicit = parseEnvFile(resolve(ROOT, opts.envFile));
    for (const [key, val] of Object.entries(explicit)) {
      if (!(key in process.env)) {
        if (key === 'AILORA_AGENT_E2E_API_KEY' && !argv.some((a) => a.startsWith('--api-key')))
          opts.apiKey = val;
        if (
          key === 'AILORA_AGENT_E2E_VAULT_MASTER_KEY' &&
          !argv.some((a) => a.startsWith('--vault-master-key'))
        )
          opts.vaultMasterKey = val;
        if (
          key === 'AILORA_AGENT_E2E_SEED_DATA_DIR' &&
          !argv.some((a) => a.startsWith('--seed-data-dir'))
        )
          opts.seedDataDir = val;
        if (key === 'AILORA_AGENT_E2E_PROVIDER' && !argv.some((a) => a.startsWith('--provider')))
          opts.provider = val;
        if (key === 'AILORA_AGENT_E2E_PROTOCOL' && !argv.some((a) => a.startsWith('--protocol')))
          opts.apiProtocol = val;
        if (key === 'AILORA_AGENT_E2E_BASE_URL' && !argv.some((a) => a.startsWith('--base-url')))
          opts.baseUrl = val;
        if (key === 'AILORA_AGENT_E2E_MODEL' && !argv.some((a) => a.startsWith('--model')))
          opts.model = val;
        if (
          key === 'AILORA_AGENT_E2E_REASONING_EFFORT' &&
          !argv.some((a) => a.startsWith('--reasoning-effort'))
        )
          opts.reasoningEffort = val;
      }
    }
  }
  opts.outDir = opts.outDir
    ? resolve(ROOT, opts.outDir)
    : resolve(ROOT, '.ailora-e2e-runs', `agent-${timestampSlug()}`);
  opts.seedDataDir = opts.seedDataDir ? resolve(ROOT, opts.seedDataDir) : '';
  return opts;
}

function sha(text) {
  return createHash('sha256').update(text).digest('hex');
}

function parseStoredZip(buf) {
  const entries = [];
  let off = 0;
  while (off + 30 <= buf.length) {
    if (buf.readUInt32LE(off) !== 0x04034b50) break;
    const flags = buf.readUInt16LE(off + 6);
    const method = buf.readUInt16LE(off + 8);
    const compSize = buf.readUInt32LE(off + 18);
    const nameLen = buf.readUInt16LE(off + 26);
    const extraLen = buf.readUInt16LE(off + 28);
    const name = buf
      .subarray(off + 30, off + 30 + nameLen)
      .toString(flags & 0x800 ? 'utf8' : 'latin1');
    const dataStart = off + 30 + nameLen + extraLen;
    if (dataStart + compSize > buf.length) break;
    entries.push({ name, method, bytes: buf.subarray(dataStart, dataStart + compSize) });
    off = dataStart + compSize;
  }
  return entries;
}

async function launchBrowser(headed) {
  try {
    return await chromium.launch({ headless: !headed });
  } catch {
    for (const channel of ['msedge', 'chrome']) {
      try {
        return await chromium.launch({ channel, headless: !headed });
      } catch {
        // try next install
      }
    }
    throw new Error('Could not launch Chromium, Microsoft Edge, or Chrome via playwright-core');
  }
}

function findBrowserExecutable() {
  const override = process.env['AILORA_E2E_BROWSER_EXECUTABLE'];
  const candidates = [
    override,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/microsoft-edge',
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(String(candidate))) ?? null;
}

async function startBrowserSidecar(outDir, port) {
  const executable = findBrowserExecutable();
  if (!executable) {
    throw new Error(
      'No Chromium/Edge executable found for the managed browser sidecar. Set AILORA_E2E_BROWSER_EXECUTABLE to a Chromium/Edge binary.',
    );
  }
  const profileDir = join(outDir, 'browser-sidecar-profile');
  mkdirSync(profileDir, { recursive: true });
  const child = spawn(
    executable,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  const cdpUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15_000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${cdpUrl}/json/version`);
      if (res.ok) {
        ready = true;
        break;
      }
    } catch {
      // booting
    }
    await sleep(250);
  }
  if (!ready) {
    child.kill('SIGTERM');
    throw new Error(`Browser sidecar did not expose CDP at ${cdpUrl}`);
  }
  return {
    cdpUrl,
    executable,
    stop: () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    },
  };
}

async function waitForHealthz(url, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch {
      // booting
    }
    await sleep(250);
  }
  return false;
}

class BudgetError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BudgetError';
  }
}

class BudgetGuard {
  constructor({ dbPath, maxBudgetUsd, maxTokens, maxScenarioTokens, onExceeded }) {
    this.dbPath = dbPath;
    this.maxBudgetUsd = maxBudgetUsd;
    this.maxTokens = maxTokens;
    this.maxScenarioTokens = maxScenarioTokens;
    this.onExceeded = onExceeded;
    this.exceededMessage = null;
    this.scenarioBaseline = null;
    this.timer = null;
  }

  totals() {
    if (!existsSync(this.dbPath)) {
      return {
        costUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 0,
        calls: 0,
      };
    }
    let db;
    try {
      db = new DatabaseSync(this.dbPath, { readOnly: true });
      const row = db
        .prepare(
          `SELECT COALESCE(SUM(cost_usd), 0) AS cost,
                  COALESCE(SUM(input_tokens), 0) AS input,
                  COALESCE(SUM(output_tokens), 0) AS output,
                  COALESCE(SUM(cache_read_tokens), 0) AS cache_read,
                  COUNT(*) AS calls
           FROM model_usage`,
        )
        .get();
      return {
        costUsd: Number(row?.cost ?? 0),
        inputTokens: Number(row?.input ?? 0),
        outputTokens: Number(row?.output ?? 0),
        cacheReadTokens: Number(row?.cache_read ?? 0),
        totalTokens: Number(row?.input ?? 0) + Number(row?.output ?? 0),
        calls: Number(row?.calls ?? 0),
      };
    } catch {
      return {
        costUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 0,
        calls: 0,
      };
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  beginScenario() {
    this.scenarioBaseline = this.totals();
    return this.scenarioBaseline;
  }

  endScenario() {
    this.scenarioBaseline = null;
  }

  check() {
    if (this.exceededMessage) throw new BudgetError(this.exceededMessage);
    const t = this.totals();
    if (t.costUsd > this.maxBudgetUsd) {
      this.exceededMessage = `Budget exceeded: cost $${t.costUsd.toFixed(4)} > limit $${this.maxBudgetUsd.toFixed(4)}`;
    } else if (t.totalTokens > this.maxTokens) {
      this.exceededMessage = `Budget exceeded: tokens ${t.totalTokens} > limit ${this.maxTokens}`;
    } else if (
      this.scenarioBaseline &&
      t.totalTokens - this.scenarioBaseline.totalTokens > this.maxScenarioTokens
    ) {
      this.exceededMessage = `Scenario budget exceeded: tokens ${t.totalTokens - this.scenarioBaseline.totalTokens} > per-scenario limit ${this.maxScenarioTokens}`;
    }
    if (this.exceededMessage) {
      void this.onExceeded?.(this.exceededMessage);
      throw new BudgetError(this.exceededMessage);
    }
    return t;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      try {
        this.check();
      } catch {
        // scenario wait loop will surface the BudgetError
      }
    }, 1000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

function dbQuery(dbPath, sql, params = []) {
  if (!existsSync(dbPath)) return [];
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    return db.prepare(sql).all(...params);
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

function assertLatestRunHealthy(dbPath, label) {
  const r = dbQuery(
    dbPath,
    `SELECT id, title, status, acceptance_status, created_at
     FROM runs ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  )[0];
  if (!r) throw new Error(`${label}: no worker run recorded`);
  if (r.status !== 'completed') {
    throw new Error(`${label}: latest run ${r.id} ended with status ${r.status} (${r.title})`);
  }
  if (r.acceptance_status && !['passed', 'not_applicable'].includes(String(r.acceptance_status))) {
    throw new Error(`${label}: latest run ${r.id} acceptance ${r.acceptance_status} (${r.title})`);
  }
  return r;
}

async function apiGet(page, path) {
  return page.evaluate(async (p) => {
    const res = await fetch(p, { credentials: 'include' });
    const text = await res.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    return { status: res.status, body, text };
  }, path);
}

async function apiSend(page, method, path, body) {
  return page.evaluate(
    async ({ m, p, b }) => {
      const init = { method: m, credentials: 'include' };
      if (b !== undefined && b !== null) {
        init.headers = { 'content-type': 'application/json' };
        init.body = JSON.stringify(b);
      }
      const res = await fetch(p, init);
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      return { status: res.status, body: json, text };
    },
    { m: method, p: path, b: body ?? null },
  );
}

async function ensureRibbonOpen(page) {
  const nav = page.locator('nav.bookmark-ribbon');
  if ((await nav.getAttribute('data-open')) !== 'true') {
    const compactTrigger = page.locator('.top-companion-anchor button[id="topCompanionTrigger"]');
    if (
      (await compactTrigger.count()) > 0 &&
      (await compactTrigger.isVisible().catch(() => false))
    ) {
      await compactTrigger.click();
      await page.waitForTimeout(260);
    }
  }
}

async function openCompanionPanel(page) {
  const aside = page.locator('aside[aria-label="Companion Panel"]');
  for (let i = 0; i < 4; i += 1) {
    if ((await aside.getAttribute('data-open')) === 'true') return;
    const trigger = page.locator('#topCompanionTrigger').first();
    if (await trigger.isVisible().catch(() => false)) {
      await trigger.click();
      await page.waitForTimeout(280);
    } else break;
  }
  await page
    .locator('aside[aria-label="Companion Panel"][data-open="true"]')
    .waitFor({ state: 'visible', timeout: 4000 });
}

async function closeCompanionPanel(page) {
  const openAside = page.locator('aside[aria-label="Companion Panel"][data-open="true"]');
  if ((await openAside.count()) > 0) {
    const closeBtn = openAside.locator('button[aria-label="收合"]').first();
    if ((await closeBtn.count()) > 0) {
      await closeBtn.click().catch(() => undefined);
      await page.waitForTimeout(220);
    }
  }
}

async function ensureDialogueView(page) {
  const closeDialogBtn = page.locator('dialog[open] button[aria-label="收合"]');
  if (
    (await closeDialogBtn.count()) > 0 &&
    (await closeDialogBtn
      .first()
      .isVisible()
      .catch(() => false))
  ) {
    await closeDialogBtn.first().click();
    await page.waitForTimeout(160);
  }
  const composer = page.locator('#ailoraComposer');
  if (await composer.isVisible().catch(() => false)) return;
  await closeCompanionPanel(page);
  await ensureRibbonOpen(page);
  const dialogueBtn = page.locator('nav.bookmark-ribbon button[aria-label="对话"]');
  if ((await dialogueBtn.count()) > 0) {
    await dialogueBtn.click();
    await page.waitForTimeout(260);
  }
  await composer.waitFor({ state: 'visible', timeout: 10_000 });
}

async function sendChat(page, text) {
  await ensureDialogueView(page);
  const textarea = page.locator('#ailoraComposer');
  await textarea.waitFor({ state: 'visible', timeout: 10_000 });
  await textarea.fill(text);
  const sendBtn = page.locator(
    '.composer-pill button[aria-label="寄出"], .composer-pill button[aria-label="送出"], .composer-pill button[aria-label="Send"]',
  );
  await sendBtn.click();
}

async function messageStats(page) {
  return page.evaluate(async () => {
    const [msgRes, runsRes] = await Promise.all([
      fetch('/api/threads/thread_main/messages?limit=60', { credentials: 'include' }),
      fetch('/api/runs', { credentials: 'include' }),
    ]);
    const msgJson = await msgRes.json().catch(() => ({}));
    const runsJson = await runsRes.json().catch(() => ({}));
    const items = Array.isArray(msgJson.items) ? msgJson.items : [];
    const ailora = items.filter((m) => m.role === 'ailora');
    const last = ailora.at(-1);
    let lastText = '';
    if (last) {
      try {
        const parsed = JSON.parse(String(last.content_json ?? '{}'));
        lastText = typeof parsed.text === 'string' ? parsed.text.trim() : '';
      } catch {
        lastText = '';
      }
    }
    return {
      ailoraCount: ailora.length,
      messageCount: items.length,
      lastAiloraText: lastText,
      lastMessageId: items.at(-1)?.id ?? null,
      activeStream: Boolean(msgJson.active_stream),
      activeRuns: (Array.isArray(runsJson.items) ? runsJson.items : [])
        .filter((r) => ['queued', 'running', 'awaiting_approval'].includes(r.status))
        .map((r) => ({ id: r.id, status: r.status, title: r.title })),
    };
  });
}

async function waitForSettled(
  page,
  budget,
  { minAilora, timeoutMs, allowAwaitingApproval = false, stopWhen = null },
) {
  const deadline = Date.now() + timeoutMs;
  let lastSignature = '';
  let stable = 0;
  let lastSnapshot = null;
  while (Date.now() < deadline) {
    budget?.check();
    const stats = await messageStats(page);
    // `/api/runs` lists top-level footprint rows only; follow-up app edits can create child runs
    // under the original run, so also read active rows directly from the isolated database.
    const activeRuns = [...stats.activeRuns];
    if (activeE2eDbPath) {
      const dbActive = dbQuery(
        activeE2eDbPath,
        `SELECT id, status, title FROM runs
         WHERE status IN ('queued', 'running', 'awaiting_approval')`,
      );
      for (const row of dbActive) {
        if (!activeRuns.some((r) => r.id === row.id)) {
          activeRuns.push({
            id: String(row.id),
            status: String(row.status),
            title: String(row.title ?? ''),
          });
        }
      }
    }
    stats.activeRuns = activeRuns;
    if (stopWhen && stopWhen(stats)) return stats;
    if (!allowAwaitingApproval && activeRuns.some((r) => r.status === 'awaiting_approval')) {
      throw new Error(`Run is awaiting approval unexpectedly: ${JSON.stringify(activeRuns)}`);
    }
    const signature = `${stats.messageCount}:${stats.lastMessageId}:${stats.ailoraCount}`;
    // Delivery-group and app-preview messages can have empty prose; settle on stable message
    // count + zero active runs/stream instead of requiring the last ailora message to be text.
    const settled =
      !stats.activeStream && activeRuns.length === 0 && stats.ailoraCount >= minAilora;
    if (settled && signature === lastSignature) {
      stable += 1;
      if (stable >= 2) return stats;
    } else {
      stable = 0;
      lastSignature = signature;
    }
    lastSnapshot = stats;
    await sleep(650);
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for agent turn/run completion (last=${JSON.stringify(lastSnapshot)})`,
  );
}

async function assertChatDomIntegrity(page) {
  return page.evaluate(() => {
    const scroller = document.querySelector('#chatScroll');
    const rows = Array.from(document.querySelectorAll('.bubble-row'));
    const overlaps = [];
    for (let i = 1; i < rows.length; i += 1) {
      const prev = rows[i - 1].getBoundingClientRect();
      const curr = rows[i].getBoundingClientRect();
      if (prev.height > 0 && curr.height > 0 && prev.bottom > curr.top + 2) {
        overlaps.push({
          index: i,
          prevBottom: Math.round(prev.bottom),
          currTop: Math.round(curr.top),
        });
      }
    }
    const horizOverflow = scroller
      ? scroller.scrollWidth - scroller.clientWidth
      : document.documentElement.scrollWidth - document.documentElement.clientWidth;
    return { rowCount: rows.length, overlaps, horizOverflow };
  });
}

function assertHumanText(label, text, { allowEmpty = false } = {}) {
  const trimmed = String(text ?? '').trim();
  if (!allowEmpty && trimmed.length === 0) {
    throw new Error(`${label}: readable text is empty`);
  }
  for (const banned of BANNED_LABELS) {
    if (trimmed.includes(banned)) throw new Error(`${label}: retired label "${banned}" leaked`);
  }
  for (const jargon of BANNED_JARGON) {
    if (trimmed.includes(jargon)) throw new Error(`${label}: backend jargon "${jargon}" leaked`);
  }
  for (const marker of RAW_JSON_MARKERS) {
    if (trimmed.includes(marker)) throw new Error(`${label}: raw JSON marker "${marker}" leaked`);
  }
  for (const marker of INTERNAL_MEMORY_MARKERS) {
    if (trimmed.includes(marker))
      throw new Error(`${label}: internal memory marker "${marker}" leaked`);
  }
}

function assertNoBannedLabelsInText(label, text) {
  for (const banned of BANNED_LABELS) {
    if (String(text).includes(banned)) {
      throw new Error(`${label}: retired label "${banned}" leaked`);
    }
  }
  for (const jargon of BANNED_JARGON) {
    if (String(text).includes(jargon)) {
      throw new Error(`${label}: backend jargon "${jargon}" leaked`);
    }
  }
}

async function downloadFromMenu(page, menuItem, downloadDir, label) {
  mkdirSync(downloadDir, { recursive: true });
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 120_000 }),
    menuItem.click(),
  ]);
  const suggested = download.suggestedFilename();
  const filePath = join(downloadDir, `${label}-${suggested}`.replace(/[\\/:*?"<>|]/g, '_'));
  await download.saveAs(filePath);
  const bytes = readFileSync(filePath);
  return { suggested, filePath, bytes };
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  updateRuntimeSecrets([opts.apiKey, opts.vaultMasterKey]);
  const outDir = opts.outDir;
  const fixturesDir = join(outDir, 'fixtures');
  const screenshotsDir = join(outDir, 'screenshots');
  const downloadsDir = join(outDir, 'downloads');
  const dataDir = join(outDir, 'ailora-data');
  mkdirSync(fixturesDir, { recursive: true });
  mkdirSync(screenshotsDir, { recursive: true });
  mkdirSync(downloadsDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const serverMain = resolve(ROOT, 'apps', 'server', 'dist', 'main.js');
  const webDist = resolve(ROOT, 'apps', 'web', 'dist');
  if (!existsSync(serverMain) || !existsSync(join(webDist, 'index.html'))) {
    throw new Error('Built artifacts missing. Run `pnpm build` before running the agent E2E flow.');
  }

  const explicitKey = Boolean(opts.apiKey && opts.apiKey.trim());
  let seedMeta = null;
  let resolvedMasterKey = opts.vaultMasterKey;
  if (opts.seedDataDir && !explicitKey) {
    if (!existsSync(opts.seedDataDir)) {
      throw new Error(`Seed data directory not found: ${opts.seedDataDir}`);
    }
    const seedVaultSrc = join(opts.seedDataDir, 'vault', 'vault.enc');
    if (existsSync(seedVaultSrc)) {
      mkdirSync(join(dataDir, 'vault'), { recursive: true });
      copyFileSync(seedVaultSrc, join(dataDir, 'vault', 'vault.enc'));
    }
    const seedSealSrc = join(opts.seedDataDir, 'vault', '.local-seal.key');
    if (existsSync(seedSealSrc)) {
      mkdirSync(join(dataDir, 'vault'), { recursive: true });
      copyFileSync(seedSealSrc, join(dataDir, 'vault', '.local-seal.key'));
      if (!resolvedMasterKey) resolvedMasterKey = readFileSync(seedSealSrc, 'utf8').trim();
    }
    const seedModelsPath = join(opts.seedDataDir, 'seed-models.json');
    if (existsSync(seedModelsPath)) {
      seedMeta = JSON.parse(readFileSync(seedModelsPath, 'utf8'));
    }
  }
  if (!seedMeta?.studio && !explicitKey) {
    throw new Error(
      'No real-model credentials configured. Put AILORA_AGENT_E2E_API_KEY (and optional provider/model/base-url/protocol) in the gitignored .env.e2e-agent file, export env vars, or pass --seed-data-dir pointing at a gitignored local vault + seed-models.json. Never paste keys into chat or tracked files.',
    );
  }
  const providerMode = explicitKey
    ? 'explicit_key_quick_setup'
    : seedMeta?.studio
      ? 'seeded_vault_studio'
      : 'onboarding_key';
  if (!resolvedMasterKey) resolvedMasterKey = randomBytes(32).toString('hex');
  updateRuntimeSecrets([opts.apiKey, resolvedMasterKey]);

  const serverJsonlPath = join(outDir, 'server.jsonl');
  const serverErrPath = join(outDir, 'server.err.log');
  const serverLogChunks = [];
  const serverErrChunks = [];
  let browserSidecar = null;
  if (!opts.browserCdpUrl) {
    browserSidecar = await startBrowserSidecar(outDir, opts.browserCdpPort);
    opts.browserCdpUrl = browserSidecar.cdpUrl;
  }

  const child = spawn(process.execPath, [serverMain], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NODE_ENV: 'development',
      AILORA_PORT: String(opts.port),
      AILORA_HOST: '127.0.0.1',
      AILORA_DOMAIN: 'localhost',
      AILORA_DATA_DIR: dataDir,
      AILORA_PUBLIC_DIR: webDist,
      AILORA_MASTER_KEY: resolvedMasterKey,
      AILORA_LOG_LEVEL: 'info',
      ...(opts.browserCdpUrl ? { AILORA_BROWSER_CDP_URL: opts.browserCdpUrl } : {}),
    },
  });
  child.stdout.on('data', (chunk) => serverLogChunks.push(chunk.toString('utf8')));
  child.stderr.on('data', (chunk) => serverErrChunks.push(chunk.toString('utf8')));

  const baseHttpUrl = `http://127.0.0.1:${opts.port}`;
  const dbPath = join(dataDir, 'data', 'ailora.db');
  const results = [];
  const metrics = [];
  const consoleErrors = [];
  const pageErrors = [];
  const screenshots = [];
  const uiAudit = {
    footprints: [],
    requests: [],
    personality: [],
    commitments: [],
    runs_audited: 0,
    plan_steps_clicked: 0,
    evidence_records_expanded: 0,
  };
  let browser = null;
  let page = null;
  let abortScenarios = false;

  const shot = async (name, targetPage = page) => {
    const file = join(screenshotsDir, name);
    await targetPage.screenshot({ path: file });
    screenshots.push(name);
    return file;
  };

  const stopActiveRuns = async () => {
    if (!page) return;
    try {
      await page.evaluate(async () => {
        const res = await fetch('/api/runs', { credentials: 'include' });
        const json = await res.json().catch(() => ({}));
        const active = (Array.isArray(json.items) ? json.items : []).filter((r) =>
          ['queued', 'running', 'awaiting_approval'].includes(r.status),
        );
        for (const run of active) {
          await fetch(`/api/runs/${encodeURIComponent(run.id)}/stop`, {
            method: 'POST',
            credentials: 'include',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          }).catch(() => undefined);
        }
        await fetch('/api/threads/thread_main/stop', {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        }).catch(() => undefined);
      });
    } catch {
      // best-effort emergency cancel
    }
  };

  const budget = new BudgetGuard({
    dbPath,
    maxBudgetUsd: opts.maxBudgetUsd,
    maxTokens: opts.maxTokens,
    maxScenarioTokens: opts.maxScenarioTokens,
    onExceeded: stopActiveRuns,
  });

  const contextState = {
    articles: [],
    appBoard: null,
    appHtmlBefore: '',
    codeFiles: [],
    oneShotRoutine: null,
    recurringRoutine: null,
    agentRoutine: null,
    approvalId: null,
    routineSetupCardId: null,
  };

  const buildRunMetrics = (runsBefore) => {
    const allRunsAfter = dbQuery(dbPath, 'SELECT id FROM runs').map((row) => String(row.id));
    const newRunIds = allRunsAfter.filter((rid) => !runsBefore.has(rid));
    return newRunIds.map((runId) => {
      const runRows = dbQuery(
        dbPath,
        `SELECT id, title, status, current_round, max_rounds, worker_adapter, created_at, updated_at
         FROM runs WHERE id = ?`,
        [runId],
      );
      const run = runRows[0] ?? {};
      const steps = dbQuery(
        dbPath,
        `SELECT capability, name, status FROM run_steps WHERE run_id = ? ORDER BY step_index ASC`,
        [runId],
      );
      const readCaps = new Set([
        'worker.read',
        'worker.read_library',
        'worker.read_skill',
        'worker.glob',
        'worker.grep',
        'worker.web_search',
        'worker.web_fetch',
        'worker.git',
      ]);
      const capCounts = {};
      for (const step of steps) {
        const cap = String(step.capability ?? '');
        capCounts[cap] = (capCounts[cap] ?? 0) + 1;
      }
      const readOnlySteps = steps.filter((s) => readCaps.has(String(s.capability ?? ''))).length;
      const loopGuardSteps = steps.filter((s) =>
        String(s.capability ?? '').startsWith('worker.loop_guard'),
      ).length;
      const usageRows = dbQuery(
        dbPath,
        `SELECT COUNT(*) AS calls, COALESCE(SUM(input_tokens),0) AS input,
                COALESCE(SUM(output_tokens),0) AS output,
                COALESCE(SUM(cache_read_tokens),0) AS cache_read,
                COALESCE(SUM(cost_usd),0) AS cost
         FROM model_usage WHERE run_id = ?`,
        [runId],
      );
      const usage = usageRows[0] ?? {};
      const calls = Number(usage.calls ?? 0);
      const inputTokens = Number(usage.input ?? 0);
      const cacheReadTokens = Number(usage.cache_read ?? 0);
      return {
        run_id: runId,
        title: run.title ?? '',
        status: run.status ?? '',
        worker_adapter: run.worker_adapter ?? '',
        current_round: Number(run.current_round ?? 0),
        max_rounds: Number(run.max_rounds ?? 0),
        created_at: run.created_at ?? '',
        updated_at: run.updated_at ?? '',
        step_count: steps.length,
        read_only_steps: readOnlySteps,
        loop_guard_steps: loopGuardSteps,
        capability_counts: capCounts,
        model_calls: calls,
        input_tokens: inputTokens,
        output_tokens: Number(usage.output ?? 0),
        cache_read_tokens: cacheReadTokens,
        cache_hit_rate: inputTokens > 0 ? Number((cacheReadTokens / inputTokens).toFixed(4)) : 0,
        cost_usd: Number(usage.cost ?? 0),
      };
    });
  };

  const recordScenario = async (id, title, fn) => {
    if (opts.scenariosFilter && !opts.scenariosFilter.has(id)) return;
    if (abortScenarios) {
      results.push({ id, title, status: 'skipped', duration_ms: 0, error: 'budget exceeded' });
      return;
    }
    const started = performance.now();
    const usageBefore = budget.beginScenario();
    const runsBefore = new Set(dbQuery(dbPath, 'SELECT id FROM runs').map((row) => String(row.id)));
    let details = {};
    let caughtError = null;
    try {
      budget.check();
      details = (await fn({ startedAt: Date.now() })) ?? {};
    } catch (err) {
      caughtError = err;
    } finally {
      budget.endScenario();
    }
    const durationMs = Math.round(performance.now() - started);
    const usageAfter = budget.totals();
    const runMetrics = buildRunMetrics(runsBefore);
    const inputDelta = usageAfter.inputTokens - usageBefore.inputTokens;
    const cacheReadDelta = usageAfter.cacheReadTokens - usageBefore.cacheReadTokens;
    const scenarioMetrics = {
      id,
      title,
      duration_ms: durationMs,
      usage_before: usageBefore,
      usage_after: usageAfter,
      case_count: 0,
      cost_usd: Number((usageAfter.costUsd - usageBefore.costUsd).toFixed(6)),
      tokens: usageAfter.totalTokens - usageBefore.totalTokens,
      input_tokens: inputDelta,
      output_tokens: usageAfter.outputTokens - usageBefore.outputTokens,
      cache_read_tokens: cacheReadDelta,
      cache_hit_rate: inputDelta > 0 ? Number((cacheReadDelta / inputDelta).toFixed(4)) : 0,
      calls: usageAfter.calls - usageBefore.calls,
      runs: runMetrics,
    };
    metrics.push(scenarioMetrics);
    if (caughtError) {
      const isBudget = caughtError instanceof BudgetError || budget.exceededMessage;
      results.push({
        id,
        title,
        status: 'failed',
        duration_ms: durationMs,
        error: caughtError instanceof Error ? caughtError.message : String(caughtError),
        budget_exceeded: Boolean(isBudget),
        new_runs: runMetrics.map((r) => r.run_id),
      });
      if (isBudget) {
        abortScenarios = true;
        await stopActiveRuns();
      }
      try {
        if (page) await shot(`${id}-FAILED.png`);
      } catch {
        // ignore screenshot failure
      }
      return;
    }
    results.push({
      id,
      title,
      status: 'passed',
      duration_ms: durationMs,
      details,
      new_runs: runMetrics.map((r) => r.run_id),
    });
  };

  try {
    const healthy = await waitForHealthz(`${baseHttpUrl}/healthz`, 25_000);
    if (!healthy) throw new Error(`Ailora server failed healthz on ${baseHttpUrl}`);

    browser = await launchBrowser(opts.headed);
    const context = await browser.newContext({
      viewport: { width: 1360, height: 860 },
      permissions: ['clipboard-read', 'clipboard-write'],
      acceptDownloads: true,
    });
    page = await context.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => pageErrors.push(err.message));

    budget.start();

    // A01: Day-0 onboarding and real-model readiness
    await recordScenario('A01', '实机启程 · 真实模型就绪', async () => {
      await page.goto(baseHttpUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(
        () =>
          Boolean(document.querySelector('#ailoraComposer')) ||
          Array.from(document.querySelectorAll('button')).some((b) =>
            /开始同桌|Sit down together/.test(b.textContent ?? ''),
          ),
        { timeout: 15_000 },
      );
      const startBtn = page.getByRole('button', { name: /开始同桌|Sit down together/ });
      if (await startBtn.isVisible().catch(() => false)) {
        await startBtn.click();
        const step2Heading = page.getByRole('heading', {
          name: /挑一个趁手的大模型|Choose a model to talk with/,
        });
        await step2Heading.waitFor({ state: 'visible', timeout: 10_000 });
        await page.getByRole('button', { name: /稍后再配，先看看|Skip for now/ }).click();
      }
      await page.locator('#ailoraComposer').waitFor({ state: 'visible', timeout: 15_000 });
      await page.waitForTimeout(350);

      if (explicitKey) {
        const payload = {
          provider: opts.provider || 'openai_compatible',
          api_key: opts.apiKey.trim(),
          model_id: opts.model || 'deepseek-v4.1-flash-1214',
          ...(opts.baseUrl ? { base_url: opts.baseUrl } : {}),
          ...(opts.apiProtocol ? { api_protocol: opts.apiProtocol } : {}),
          ...(opts.reasoningEffort ? { reasoning_effort: opts.reasoningEffort } : {}),
        };
        const configured = await page.evaluate(async (setup) => {
          const res = await fetch('/api/models/quick-setup', {
            method: 'POST',
            credentials: 'include',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(setup),
          });
          const json = await res.json().catch(() => ({}));
          if (!res.ok || !json.ok) {
            return { ok: false, stage: 'quick-setup', status: res.status, error: json.error ?? '' };
          }
          return { ok: true, vault_unlocked: Boolean(json.vault_unlocked) };
        }, payload);
        if (!configured.ok) {
          throw new Error(`Explicit real-model setup failed: ${JSON.stringify(configured)}`);
        }
        const tested = await page.evaluate(async () => {
          const res = await fetch('/api/models/test', {
            method: 'POST',
            credentials: 'include',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
          });
          const body = await res.json().catch(() => ({}));
          return { ok: Boolean(body.ok), status: res.status, message: body.message };
        });
        if (!tested.ok) {
          throw new Error(`Explicit real-model readiness test failed: ${JSON.stringify(tested)}`);
        }
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.locator('#ailoraComposer').waitFor({ state: 'visible', timeout: 15_000 });
        await page.waitForTimeout(350);
      } else if (seedMeta?.studio) {
        const applied = await page.evaluate(async (studioPayload) => {
          const putRes = await fetch('/api/models/studio', {
            method: 'PUT',
            credentials: 'include',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ studio: studioPayload }),
          });
          if (!putRes.ok) return { ok: false, status: putRes.status, text: await putRes.text() };
          const testRes = await fetch('/api/models/test', {
            method: 'POST',
            credentials: 'include',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
          });
          const testJson = await testRes.json().catch(() => ({}));
          return { ok: Boolean(testJson.ok), status: testRes.status, test: testJson };
        }, seedMeta.studio);
        if (!applied.ok) {
          throw new Error(`Seeded real model test failed: ${JSON.stringify(applied)}`);
        }
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.locator('#ailoraComposer').waitFor({ state: 'visible', timeout: 15_000 });
        await page.waitForTimeout(350);
      } else {
        const tested = await page.evaluate(async () => {
          const res = await fetch('/api/models/test', {
            method: 'POST',
            credentials: 'include',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
          });
          return { status: res.status, body: await res.json().catch(() => ({})) };
        });
        if (!tested.body?.ok) {
          throw new Error(`Real model readiness test failed: ${JSON.stringify(tested)}`);
        }
      }
      const deskText = await page.locator('#chatScroll').innerText();
      assertNoBannedLabelsInText('A01 desk', deskText);
      await shot('A01-01-desk-ready.png');
      return { provider_mode: providerMode };
    });

    // A02: Daily dialogue + persistent memory/name preference
    await recordScenario('A02', '日常对话 · 称呼与偏好记忆', async () => {
      const before = await messageStats(page);
      await sendChat(
        page,
        '以后请称呼我为「阿澈」。我偏爱温和、简洁、不绕弯子的回答，请通过记忆工具把这件事记住。',
      );
      await waitForSettled(page, budget, {
        minAilora: before.ailoraCount + 1,
        timeoutMs: opts.timeoutMs,
      });
      const docsRes = await apiGet(page, '/api/identity/files');
      const docs = docsRes.body?.items ?? [];
      const docText = docs.map((d) => `${d.doc_key}\n${d.content_md ?? ''}`).join('\n');
      const prefPath = join(dataDir, 'memory', 'PROACTIVE_PREFERENCES.md');
      const prefText = existsSync(prefPath) ? readFileSync(prefPath, 'utf8') : '';
      const claimRows = dbQuery(
        dbPath,
        "SELECT text FROM claims WHERE status = 'active' AND (text LIKE '%阿澈%' OR text LIKE '%温和%' OR text LIKE '%简洁%')",
      );
      const claimText = claimRows.map((r) => String(r.text)).join('\n');
      const persisted = [docText, prefText, claimText].some(
        (text) => text.includes('阿澈') && /温和|简洁|偏好|称呼/.test(text),
      );
      if (!persisted) {
        throw new Error(
          `Memory tool did not persist the user's preferred name/tone. docs=${docText.slice(0, 400)} pref=${prefText.slice(0, 200)} claims=${claimText.slice(0, 200)}`,
        );
      }
      const chatText = await page.locator('#chatScroll').innerText();
      assertNoBannedLabelsInText('A02 chat', chatText);
      await shot('A02-01-memory-reply.png');
      return {
        persisted,
        docs: docs.map((d) => ({ doc_key: d.doc_key, chars: String(d.content_md ?? '').length })),
        preference_file_chars: prefText.length,
        matched_claims: claimRows.length,
      };
    });

    // A03: Three standalone articles -> Collection + delivery cards + adaptive ZIP download
    await recordScenario('A03', '三篇文章交付 · 交付组与自适应下载', async () => {
      const before = await messageStats(page);
      const beforeLib = (await apiGet(page, '/api/library')).body?.items ?? [];
      const beforeIds = new Set(beforeLib.map((it) => it.id));
      await sendChat(
        page,
        '请写三篇独立的短文并分别保存到收藏，标题分别是《留一盏灯》《冬晨的物候》《开始这件小事》，每篇 300 字左右，文字安静克制。请把三篇放在同一个交付组里一起交给我（共三份文档，不要拆成几条消息）。',
      );
      await waitForSettled(page, budget, {
        minAilora: before.ailoraCount + 1,
        timeoutMs: opts.timeoutMs,
      });
      assertLatestRunHealthy(dbPath, 'A03');

      const lib = (await apiGet(page, '/api/library')).body?.items ?? [];
      const newItems = lib.filter((it) => !beforeIds.has(it.id));
      const expectedTitles = ['留一盏灯', '冬晨的物候', '开始这件小事'];
      const articles = [];
      for (const title of expectedTitles) {
        const found = newItems.find((it) => String(it.title ?? '').includes(title));
        if (!found) {
          throw new Error(
            `Expected article "${title}" in new Collection items: ${JSON.stringify(newItems.map((i) => i.title))}`,
          );
        }
        const raw = await apiGet(page, `/api/library/${encodeURIComponent(found.id)}/raw`);
        const content = raw.text;
        if (content.length < 120) {
          throw new Error(`Article "${found.title}" content too short (${content.length} chars)`);
        }
        articles.push({ id: found.id, title: found.title, content_chars: content.length, content });
      }
      contextState.articles = articles;

      // Verify delivery group message and clip-free cards without expand controls.
      await page.locator('.delivery-group').last().waitFor({ state: 'visible', timeout: 10_000 });
      const groups = await page.evaluate(() => {
        const nodes = Array.from(document.querySelectorAll('.delivery-group'));
        return nodes.map((node) => ({
          total: node.getAttribute('data-total'),
          cards: node.querySelectorAll('.deliverable-doc-card').length,
          expandButtons: Array.from(node.querySelectorAll('button')).filter((b) =>
            /展开|收起|预览/.test(b.textContent ?? ''),
          ).length,
        }));
      });
      const articleGroup = groups.find((g) => Number(g.total) >= 3);
      if (!articleGroup)
        throw new Error(`No 3+ delivery group rendered: ${JSON.stringify(groups)}`);
      if (articleGroup.expandButtons > 0) {
        throw new Error('Delivery cards still expose inline expand/preview buttons');
      }
      const groupLocator = page.locator('.delivery-group').filter({ hasText: '留一盏灯' }).last();
      const groupText = await groupLocator.innerText();
      assertHumanText('A03 delivery group', groupText);
      await groupLocator.scrollIntoViewIfNeeded();
      await page.waitForTimeout(300);
      await shot('A03-01-delivery-group.png');

      // Click a delivered card -> opens the Collection reader; then return to dialogue.
      await groupLocator
        .getByRole('button', { name: /打开.*留一盏灯/ })
        .first()
        .click();
      await page.locator('.workspace-surface').waitFor({ state: 'visible', timeout: 8000 });
      await page.waitForTimeout(500);
      const readerText = await page.locator('.workspace-surface').innerText();
      if (!readerText.includes('留一盏灯')) {
        throw new Error('Clicking a delivery card did not open the article reader');
      }
      await shot('A03-02-article-reader.png');
      await ensureDialogueView(page);

      // Open the three-dot download menu on the delivery bubble.
      const bubbleRow = page
        .locator('.bubble-row[data-role="ailora"]')
        .filter({ has: page.locator('.delivery-group') })
        .last();
      await bubbleRow.locator('.bubble-wrap').hover();
      await page.waitForTimeout(220);
      const trigger = bubbleRow.locator('.bubble-download-trigger').first();
      await trigger.waitFor({ state: 'visible', timeout: 5000 });
      const peerButtons = await bubbleRow
        .locator('.bubble-actions button')
        .evaluateAll((nodes) => nodes.map((n) => n.getAttribute('aria-label')));
      for (const required of ['复制', '回复', '下载成果']) {
        if (!peerButtons.includes(required)) {
          throw new Error(`Delivery bubble missing peer action "${required}": ${peerButtons}`);
        }
      }
      await trigger.click();
      const menu = page.getByRole('menu', { name: '下载成果' });
      await menu.waitFor({ state: 'visible', timeout: 5000 });
      await page.waitForTimeout(260);
      const menuLabels = await menu.getByRole('menuitem').allInnerTexts();
      if (
        !menuLabels.some((l) => l.includes('原文件') && l.includes('ZIP')) ||
        !menuLabels.some((l) => l.includes('PDF') && l.includes('ZIP')) ||
        !menuLabels.some((l) => l.includes('HTML') && l.includes('ZIP'))
      ) {
        throw new Error(
          `Unexpected multi-file download menu labels: ${JSON.stringify(menuLabels)}`,
        );
      }
      await shot('A03-03-download-menu.png');

      const originalZip = await downloadFromMenu(
        page,
        menu.getByRole('menuitem', { name: /原文件.*ZIP/ }).first(),
        downloadsDir,
        'A03-original',
      );
      if (!originalZip.suggested.endsWith('.zip')) {
        throw new Error(`Multi-file download was not a ZIP: ${originalZip.suggested}`);
      }
      const origEntries = parseStoredZip(originalZip.bytes);
      if (origEntries.length < 3) {
        throw new Error(
          `ZIP should contain 3 articles, got ${JSON.stringify(origEntries.map((e) => e.name))}`,
        );
      }
      for (const title of expectedTitles) {
        const entry = origEntries.find((e) => e.name.includes(title));
        if (!entry) throw new Error(`ZIP missing article "${title}"`);
        if (entry.bytes.toString('utf8').trim().length < 120) {
          throw new Error(`ZIP article "${title}" content unexpectedly short`);
        }
      }

      // Reopen menu and export all three as PDFs inside a ZIP.
      await bubbleRow.locator('.bubble-wrap').hover();
      await page.waitForTimeout(180);
      await trigger.click();
      const pdfMenu = page.getByRole('menu', { name: '下载成果' });
      await pdfMenu.waitFor({ state: 'visible', timeout: 5000 });
      const pdfZip = await downloadFromMenu(
        page,
        pdfMenu.getByRole('menuitem', { name: /PDF.*ZIP/ }).first(),
        downloadsDir,
        'A03-pdf',
      );
      const pdfEntries = parseStoredZip(pdfZip.bytes);
      if (pdfEntries.length < 3) {
        throw new Error(
          `PDF ZIP expected 3 files, got ${JSON.stringify(pdfEntries.map((e) => e.name))}`,
        );
      }
      for (const entry of pdfEntries) {
        if (!entry.name.endsWith('.pdf')) throw new Error(`PDF ZIP contains non-PDF ${entry.name}`);
        if (entry.bytes.subarray(0, 5).toString('ascii') !== '%PDF-') {
          throw new Error(`Generated PDF "${entry.name}" lacks %PDF- header`);
        }
      }

      // Mobile delivery layout check
      await ensureDialogueView(page);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(350);
      const mobileIntegrity = await assertChatDomIntegrity(page);
      if (mobileIntegrity.overlaps.length > 0 || mobileIntegrity.horizOverflow > 4) {
        throw new Error(`Mobile delivery layout violation: ${JSON.stringify(mobileIntegrity)}`);
      }
      await shot('A03-04-delivery-mobile.png');
      await page.setViewportSize({ width: 1360, height: 860 });
      await page.waitForTimeout(250);
      await ensureDialogueView(page);

      return {
        articles: articles.map((a) => ({ id: a.id, title: a.title, chars: a.content_chars })),
        menuLabels,
        zipEntries: origEntries.map((e) => e.name),
        pdfEntries: pdfEntries.map((e) => ({ name: e.name, bytes: e.bytes.length })),
        mobileIntegrity,
        deliveryGroup: articleGroup,
      };
    });

    // A04: Build a reading app from the three collection articles (previously looped forever)
    await recordScenario('A04', '三篇文章生成应用 · 防重复读取死循环', async () => {
      await ensureDialogueView(page);
      const before = await messageStats(page);
      const beforeBoards = (await apiGet(page, '/api/boards')).body?.items ?? [];
      const beforeBoardIds = new Set(beforeBoards.map((b) => b.id));
      const beforeRuns = (await apiGet(page, '/api/runs')).body?.items ?? [];
      const beforeRunIds = new Set(beforeRuns.map((r) => r.id));
      const startedAt = Date.now();
      await sendChat(
        page,
        '请把刚才收藏的三篇文章《留一盏灯》《冬晨的物候》《开始这件小事》做成一个可以翻阅的应用：能切换三篇文章、显示每篇全文，风格温暖安静。直接用应用交付，不要只给说明。',
      );
      await waitForSettled(page, budget, {
        minAilora: before.ailoraCount + 1,
        timeoutMs: opts.timeoutMs,
      });
      const wallMs = Date.now() - startedAt;
      const boards = (await apiGet(page, '/api/boards')).body?.items ?? [];
      const newBoards = boards.filter((b) => !beforeBoardIds.has(b.id));
      if (newBoards.length !== 1) {
        throw new Error(
          `Expected exactly one new app board, got ${JSON.stringify(newBoards.map((b) => b.title))}`,
        );
      }
      const board = newBoards[0];
      const cfg = JSON.parse(String(board.config_json ?? '{}'));
      const html = String(cfg.html ?? '');
      if (html.length < 500) throw new Error(`Generated app HTML too small (${html.length} chars)`);
      for (const title of ['留一盏灯', '冬晨的物候', '开始这件小事']) {
        const keyword = title.replace(/^《|》$/g, '');
        if (!html.includes(keyword)) {
          throw new Error(`Generated app HTML is missing article "${keyword}"`);
        }
      }
      if (/\beval\s*\(|new\s+Function\s*\(/.test(html)) {
        throw new Error('Generated app contains forbidden eval/new Function');
      }
      contextState.appBoard = board;
      contextState.appHtmlBefore = html;

      // Inspect that the worker did not get stuck re-reading Collection items.
      const runsAfter = (await apiGet(page, '/api/runs')).body?.items ?? [];
      const newRuns = runsAfter.filter((r) => !beforeRunIds.has(r.id));
      const appRun = newRuns[0];
      const runId = String(appRun?.id ?? '');
      if (!runId) throw new Error('No worker run recorded for app generation');
      const steps = dbQuery(
        dbPath,
        'SELECT capability, name, status FROM run_steps WHERE run_id = ? ORDER BY step_index ASC',
        [runId],
      );
      const readLibrarySteps = steps.filter((s) => s.capability === 'worker.read_library').length;
      const loopGuardSteps = steps.filter((s) =>
        String(s.capability ?? '').startsWith('worker.loop_guard'),
      ).length;
      const stuckStep = steps.some((s) => String(s.name ?? '').includes('陷入重复读取'));
      const runRow = dbQuery(
        dbPath,
        'SELECT status, acceptance_status, current_round, max_rounds FROM runs WHERE id = ?',
        [runId],
      )[0];
      if (
        runRow?.status !== 'completed' ||
        !['passed', 'not_applicable'].includes(String(runRow?.acceptance_status))
      ) {
        throw new Error(
          `App generation run did not complete/pass acceptance: ${JSON.stringify(runRow)}`,
        );
      }
      if (loopGuardSteps > 0 || stuckStep) {
        throw new Error(`App run hit the repeated-read loop guard: ${JSON.stringify(steps)}`);
      }
      if (readLibrarySteps > 9) {
        throw new Error(
          `App run read Collection items ${readLibrarySteps} times (expected cached reads <= 9): ${JSON.stringify(
            steps.map((s) => s.name),
          )}`,
        );
      }

      // Delivery bubble contains a sandboxed app preview card.
      await page
        .locator('.board-preview-card')
        .last()
        .waitFor({ state: 'visible', timeout: 10_000 });
      const previewCardText = await page.locator('.board-preview-card').last().innerText();
      assertHumanText('A04 app preview card', previewCardText);
      if (/画板/.test(previewCardText)) throw new Error('App preview leaked retired label 画板');
      await page.locator('.board-preview-card').last().scrollIntoViewIfNeeded();
      await page.waitForTimeout(450);
      await shot('A04-01-app-delivery-preview.png');

      // Open the app and interact inside the sandboxed iframe.
      await page.locator('.board-preview-card').last().click();
      await page.locator('.workspace-surface').waitFor({ state: 'visible', timeout: 10_000 });
      await page.waitForTimeout(700);
      const frame = page.frameLocator('iframe[sandbox="allow-scripts"]');
      await frame.locator('body').waitFor({ state: 'visible', timeout: 10_000 });
      const frameText = await frame.locator('body').innerText();
      for (const keyword of ['留一盏灯', '冬晨的物候', '开始这件小事']) {
        if (!frameText.includes(keyword) && !html.includes(keyword)) {
          throw new Error(`App iframe missing article "${keyword}"`);
        }
      }
      const clickableArticleButtons = frame.locator('button, [role="tab"], nav a').filter({
        hasText: /冬晨的物候/,
      });
      const switcherCount = await clickableArticleButtons.count();
      let clickedVisibleSwitcher = false;
      for (let i = 0; i < switcherCount; i += 1) {
        const candidate = clickableArticleButtons.nth(i);
        if (await candidate.isVisible()) {
          await candidate.click({ timeout: 5000 });
          clickedVisibleSwitcher = true;
          break;
        }
      }
      if (!clickedVisibleSwitcher) {
        throw new Error(
          'App has no visible clickable article switcher for 冬晨的物候; interaction could not be verified',
        );
      }
      await page.waitForTimeout(450);
      const afterClick = await frame.locator('body').innerText();
      const morning = (contextState.articles ?? []).find((a) => String(a.title).includes('冬晨'));
      const snippet = morning
        ? String(morning.content ?? '')
            .replace(/^#.*$/m, '')
            .replace(/\s+/g, '')
            .slice(0, 12)
        : '';
      if (!snippet) {
        throw new Error('Missing 冬晨的物候 article body for switcher content verification');
      }
      if (!afterClick.replace(/\s+/g, '').includes(snippet)) {
        throw new Error('Clicking article switcher inside app did not render 冬晨的物候 content');
      }
      await shot('A04-02-app-opened-desktop.png');
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(400);
      const appOverflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      if (appOverflow.scrollWidth > appOverflow.innerWidth + 4) {
        throw new Error(`App mobile view overflows: ${JSON.stringify(appOverflow)}`);
      }
      await shot('A04-03-app-mobile.png');
      await page.setViewportSize({ width: 1360, height: 860 });
      await page.waitForTimeout(250);
      await ensureDialogueView(page);

      return {
        boardId: board.id,
        boardTitle: board.title,
        html_chars: html.length,
        runId,
        wall_ms: wallMs,
        max_rounds: Number(runRow?.max_rounds ?? 0),
        rounds: Number(runRow?.current_round ?? 0),
        step_count: steps.length,
        read_library_steps: readLibrarySteps,
        loop_guard_steps: loopGuardSteps,
        step_names: steps.map((s) => String(s.name ?? '')),
      };
    });

    // A05: Iterative app edit updates the same board in place
    await recordScenario('A05', '应用迭代修改 · 原位更新不重复', async () => {
      const board = contextState.appBoard;
      if (!board) throw new Error('No app board from A04 to iterate on');
      await ensureDialogueView(page);
      const before = await messageStats(page);
      const beforeBoards = (await apiGet(page, '/api/boards')).body?.items ?? [];
      await sendChat(
        page,
        `请帮我把应用「${board.title}」修改一下：增加按标题搜索或书签收藏功能，并把配色调整得更温暖。保持三篇文章都能正常切换阅读。`,
      );
      await waitForSettled(page, budget, {
        minAilora: before.ailoraCount + 1,
        timeoutMs: opts.timeoutMs,
      });
      assertLatestRunHealthy(dbPath, 'A05');
      const boardsAfter = (await apiGet(page, '/api/boards')).body?.items ?? [];
      const same = boardsAfter.find((b) => b.id === board.id);
      if (!same) throw new Error('Iterative edit deleted or replaced the original board');
      if (boardsAfter.length !== beforeBoards.length) {
        throw new Error(
          `Iterative edit should update in place, board count ${beforeBoards.length} -> ${boardsAfter.length}`,
        );
      }
      const cfg = JSON.parse(String(same.config_json ?? '{}'));
      const htmlAfter = String(cfg.html ?? '');
      if (!htmlAfter || sha(htmlAfter) === sha(contextState.appHtmlBefore)) {
        throw new Error('App HTML did not change after iterative edit');
      }
      contextState.appBoard = same;
      contextState.appHtmlAfter = htmlAfter;
      for (const keyword of ['留一盏灯', '冬晨的物候', '开始这件小事']) {
        if (!htmlAfter.includes(keyword)) {
          throw new Error(`Edited app lost article "${keyword}"`);
        }
      }
      const hasSearchInput =
        /<input\b/i.test(htmlAfter) &&
        /(?:type\s*=\s*["']search["']|placeholder\s*=\s*["'][^"']*(?:搜索|search)|addEventListener\(\s*["']input|oninput\s*=)/i.test(
          htmlAfter,
        );
      const hasBookmarkInteraction =
        /(?:书签|收藏|bookmark)/i.test(htmlAfter) &&
        /(?:localStorage|sessionStorage|aria-pressed|classList\.toggle|addEventListener\(\s*["']click|onclick\s*=)/i.test(
          htmlAfter,
        );
      if (!hasSearchInput && !hasBookmarkInteraction) {
        throw new Error(
          'Edited app HTML lacks an interactive search input or bookmark control (static input check failed)',
        );
      }
      if (/\beval\s*\(|new\s+Function\s*\(/.test(htmlAfter)) {
        throw new Error('Edited app contains forbidden eval/new Function');
      }
      await page
        .locator('.board-preview-card')
        .last()
        .waitFor({ state: 'visible', timeout: 8000 })
        .catch(() => undefined);
      await page.locator('#chatScroll').evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await page.waitForTimeout(350);
      await shot('A05-01-app-iterated.png');
      return {
        boardId: same.id,
        boardTitle: same.title,
        html_chars_before: contextState.appHtmlBefore.length,
        html_chars_after: htmlAfter.length,
        board_count: boardsAfter.length,
      };
    });

    // A06: Coding deliverable (runtime script + README) saved into Collection
    await recordScenario('A06', '编程开发交付 · 可运行脚本与说明', async () => {
      await ensureDialogueView(page);
      const before = await messageStats(page);
      const beforeLib = (await apiGet(page, '/api/library')).body?.items ?? [];
      const beforeIds = new Set(beforeLib.map((it) => it.id));
      await sendChat(
        page,
        '请写一个能直接运行的 Node.js 记账脚本 ledger.mjs：支持 `node ledger.mjs add 午餐 35` 和 `node ledger.mjs list`，数据保存在同目录 ledger.json。再写一份简洁的 README.md 说明用法。两份文件都保存到收藏并交给我。',
      );
      await waitForSettled(page, budget, {
        minAilora: before.ailoraCount + 1,
        timeoutMs: opts.timeoutMs,
      });
      assertLatestRunHealthy(dbPath, 'A06');
      const lib = (await apiGet(page, '/api/library')).body?.items ?? [];
      const newItems = lib.filter((it) => !beforeIds.has(it.id));
      const scriptItem = newItems.find(
        (it) => /\.m?js$/i.test(String(it.title)) || /ledger/i.test(String(it.title)),
      );
      const readmeItem = newItems.find(
        (it) => /readme/i.test(String(it.title)) || /说明/.test(String(it.title)),
      );
      if (!scriptItem || !readmeItem) {
        throw new Error(
          `Expected ledger script + README deliverable, got ${JSON.stringify(newItems.map((i) => i.title))}`,
        );
      }
      const scriptRaw = (
        await apiGet(page, `/api/library/${encodeURIComponent(scriptItem.id)}/raw`)
      ).text;
      const readmeRaw = (
        await apiGet(page, `/api/library/${encodeURIComponent(readmeItem.id)}/raw`)
      ).text;
      if (!/ledger\.json/.test(scriptRaw) || !/add/.test(scriptRaw) || !/list/.test(scriptRaw)) {
        throw new Error('Delivered ledger script is missing add/list/ledger.json behavior');
      }
      if (scriptRaw.length < 300 || readmeRaw.length < 80) {
        throw new Error('Delivered code/README content unexpectedly short');
      }
      // Static syntax validation only; never execute model-generated code in the harness.
      const tmpDir = mkdtempSync(join(tmpdir(), 'ailora-ledger-check-'));
      try {
        const checkFile = join(tmpDir, 'ledger.mjs');
        writeFileSync(checkFile, scriptRaw, 'utf8');
        const check = spawnSync(process.execPath, ['--check', checkFile], { encoding: 'utf8' });
        if (check.status !== 0) {
          throw new Error(`Delivered ledger.mjs failed node --check: ${check.stderr}`);
        }
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
      contextState.codeFiles = [
        { id: scriptItem.id, title: scriptItem.title, kind: 'code', chars: scriptRaw.length },
        { id: readmeItem.id, title: readmeItem.title, kind: 'markdown', chars: readmeRaw.length },
      ];

      const codeGroup = page.locator('.delivery-group').last();
      await codeGroup.waitFor({ state: 'visible', timeout: 10_000 });
      await codeGroup.scrollIntoViewIfNeeded();
      await page.waitForTimeout(350);
      await shot('A06-01-code-delivery.png');

      // Two heterogeneous files (script + markdown): menu should offer original ZIP only.
      const bubbleRow = page
        .locator('.bubble-row[data-role="ailora"]')
        .filter({ has: page.locator('.delivery-group') })
        .last();
      await bubbleRow.locator('.bubble-wrap').hover();
      await page.waitForTimeout(200);
      await bubbleRow.locator('.bubble-download-trigger').first().click();
      const menu = page.getByRole('menu', { name: '下载成果' });
      await menu.waitFor({ state: 'visible', timeout: 5000 });
      await page.waitForTimeout(260);
      const labels = await menu.getByRole('menuitem').allInnerTexts();
      if (labels.length !== 1 || !labels[0].includes('原文件') || !labels[0].includes('ZIP')) {
        throw new Error(
          `Expected only the original-file ZIP option for code+README, got: ${JSON.stringify(labels)}`,
        );
      }
      const codeZip = await downloadFromMenu(
        page,
        menu.getByRole('menuitem', { name: /原文件.*ZIP/ }).first(),
        downloadsDir,
        'A06-code',
      );
      const entries = parseStoredZip(codeZip.bytes);
      if (entries.length < 2) throw new Error(`Code ZIP expected 2 entries, got ${entries.length}`);
      return {
        script: { id: scriptItem.id, title: scriptItem.title, chars: scriptRaw.length },
        readme: { id: readmeItem.id, title: readmeItem.title, chars: readmeRaw.length },
        menuLabels: labels,
        zipEntries: entries.map((e) => e.name),
      };
    });

    // A07: One-shot reminder + recurring reminder through the real model
    await recordScenario('A07', '提醒与周期约定 · 约定列表与到点送达', async () => {
      await ensureDialogueView(page);
      const before = await messageStats(page);
      const beforeRoutines = (await apiGet(page, '/api/routines')).body?.routines ?? [];
      const beforeIds = new Set(beforeRoutines.map((r) => r.id));
      await sendChat(
        page,
        '请帮我设一个 1 小时后的一次性提醒：起身活动一下。只设提醒，不要写文件。',
      );
      await waitForSettled(page, budget, {
        minAilora: before.ailoraCount + 1,
        timeoutMs: opts.timeoutMs,
      });
      const routinesAfterOne = (await apiGet(page, '/api/routines')).body?.routines ?? [];
      const oneShot = routinesAfterOne.find((r) => !beforeIds.has(r.id) && r.cron_expr === '@once');
      if (!oneShot) {
        throw new Error(
          `One-shot reminder was not registered: ${JSON.stringify(routinesAfterOne.map((r) => [r.title, r.cron_expr]))}`,
        );
      }
      contextState.oneShotRoutine = oneShot;

      // Trigger the one-shot immediately to verify the reminder delivery pipeline end-to-end.
      const beforeTrigger = await messageStats(page);
      const triggered = await apiSend(
        page,
        'POST',
        `/api/routines/${encodeURIComponent(oneShot.id)}/trigger`,
        {},
      );
      if (triggered.status >= 400) {
        throw new Error(
          `Triggering reminder routine failed: ${triggered.status} ${triggered.text}`,
        );
      }
      await waitForSettled(page, budget, {
        minAilora: beforeTrigger.ailoraCount + 1,
        timeoutMs: Math.min(opts.timeoutMs, 120_000),
      });
      const recentText = await page.locator('#chatScroll').innerText();
      if (!/活动|起身|提醒/.test(recentText)) {
        throw new Error('Triggered reminder did not deliver a readable reminder message');
      }
      await shot('A07-01-reminder-delivered.png');

      // Recurring reminder with an exact local cron expression.
      const beforeSecond = await messageStats(page);
      await sendChat(page, '再帮我设一个每天 22:30 提醒我收好书桌的周期约定。');
      await waitForSettled(page, budget, {
        minAilora: beforeSecond.ailoraCount + 1,
        timeoutMs: opts.timeoutMs,
      });
      const routinesAfterTwo = (await apiGet(page, '/api/routines')).body?.routines ?? [];
      const recurring = routinesAfterTwo.find(
        (r) => !beforeIds.has(r.id) && r.id !== oneShot.id && r.cron_expr === '30 22 * * *',
      );
      if (!recurring) {
        throw new Error(
          `Recurring 22:30 reminder was not registered with cron "30 22 * * *": ${JSON.stringify(
            routinesAfterTwo.map((r) => [r.title, r.cron_expr]),
          )}`,
        );
      }
      contextState.recurringRoutine = recurring;

      // Verify Commitments appear in the Companion Panel 足迹 tab.
      await ensureDialogueView(page);
      await openCompanionPanel(page);
      await page
        .locator('aside[aria-label="Companion Panel"][data-open="true"]')
        .getByRole('tab', { name: /足迹|Footprints/ })
        .first()
        .click();
      await page.waitForTimeout(350);
      const panelText = await page
        .locator('aside[aria-label="Companion Panel"][data-open="true"]')
        .innerText();
      if (!panelText.includes('约定')) {
        throw new Error('Companion 足迹 panel missing 约定 section after routine creation');
      }
      const commitmentButtons = await page
        .locator('aside[aria-label="Companion Panel"][data-open="true"] ul button')
        .allInnerTexts();
      uiAudit.commitments = commitmentButtons.slice(0, 12);
      await shot('A07-02-commitments-panel.png');
      await closeCompanionPanel(page);
      await ensureDialogueView(page);
      return {
        oneShot: { id: oneShot.id, title: oneShot.title, cron: oneShot.cron_expr },
        recurring: { id: recurring.id, title: recurring.title, cron: recurring.cron_expr },
        reminderTextPreview: recentText.slice(-200),
      };
    });

    // A08: Scheduled automatic agent task -> routine_setup slip -> 请示 ledger
    await recordScenario('A08', '自动定时任务与请示闭环', async () => {
      await ensureDialogueView(page);
      const before = await messageStats(page);
      const beforeRoutines = (await apiGet(page, '/api/routines')).body?.routines ?? [];
      const beforeIds = new Set(beforeRoutines.map((r) => r.id));
      await sendChat(
        page,
        '请创建一个每天 18:00 自动整理收藏的定时任务，到点自动运行；创建前先弹确认让我选权限。',
      );
      await waitForSettled(page, budget, {
        minAilora: before.ailoraCount + 1,
        timeoutMs: opts.timeoutMs,
      });
      const cards = await page.evaluate(() =>
        Array.from(document.querySelectorAll('.ephemeral-slip, .slip-card')).map(
          (el) => el.textContent ?? '',
        ),
      );
      const slip = page
        .locator('.slip-card')
        .filter({ hasText: /18:00|整理收藏|自动/ })
        .last();
      if ((await slip.count()) === 0) {
        const cardRows = dbQuery(
          dbPath,
          "SELECT id, card_kind, title, status FROM interaction_cards WHERE card_kind = 'routine_setup' ORDER BY created_at DESC LIMIT 5",
        );
        throw new Error(
          `Expected a routine_setup confirmation slip, got cards=${JSON.stringify(cardRows)} slips=${JSON.stringify(cards)}`,
        );
      }
      await slip.scrollIntoViewIfNeeded();
      await page.waitForTimeout(350);
      await shot('A08-01-routine-setup-slip.png');
      const cardRow = dbQuery(
        dbPath,
        "SELECT id, message_id, title, status FROM interaction_cards WHERE card_kind = 'routine_setup' ORDER BY created_at DESC LIMIT 1",
      )[0];
      if (!cardRow) throw new Error('Routine setup card missing from DB');
      contextState.routineSetupCardId = String(cardRow.id);

      // Open 请示 tab and inspect the pending request detail.
      await openCompanionPanel(page);
      const openAside = page.locator('aside[aria-label="Companion Panel"][data-open="true"]');
      await openAside
        .getByRole('tab', { name: /请示|Requests/ })
        .first()
        .click();
      await page.waitForTimeout(350);
      const requestBtn = openAside
        .locator('ul button')
        .filter({ hasText: /18:00|整理收藏/ })
        .first();
      if ((await requestBtn.count()) === 0) {
        const reqList = (await apiGet(page, '/api/requests')).body?.items ?? [];
        throw new Error(
          `Routine setup request missing from 请示 ledger: ${JSON.stringify(reqList.map((r) => r.title))}`,
        );
      }
      await requestBtn.click();
      const reqDialog = page.locator('dialog.ailora-dialog-request[open]');
      await reqDialog.waitFor({ state: 'visible', timeout: 5000 });
      await page.waitForTimeout(300);
      const reqDetailText = await reqDialog.innerText();
      assertHumanText('A08 request detail', reqDetailText);
      await shot('A08-02-request-detail.png');
      await reqDialog.locator('button[aria-label="收合"]').click();
      await page.waitForTimeout(220);
      await closeCompanionPanel(page);
      await ensureDialogueView(page);

      // Decide the slip in the foreground (ask-first permission mode).
      const askFirstBtn = slip.getByRole('button', { name: '只创建，每次先问我' });
      await askFirstBtn.click();
      await page.waitForTimeout(900);
      const routinesAfter = (await apiGet(page, '/api/routines')).body?.routines ?? [];
      const agentRoutine = routinesAfter.find(
        (r) => !beforeIds.has(r.id) && r.kind === 'agent' && r.cron_expr === '0 18 * * *',
      );
      if (!agentRoutine) {
        throw new Error(
          `Routine setup decision did not create ask-first agent routine: ${JSON.stringify(
            routinesAfter.map((r) => [r.title, r.cron_expr, r.kind, r.permission_mode]),
          )}`,
        );
      }
      if (agentRoutine.permission_mode !== 'ask') {
        throw new Error(`Expected permission_mode=ask, got ${agentRoutine.permission_mode}`);
      }
      contextState.agentRoutine = agentRoutine;
      const cardAfter = dbQuery(dbPath, 'SELECT status FROM interaction_cards WHERE id = ?', [
        contextState.routineSetupCardId,
      ])[0];
      if (cardAfter?.status === 'pending') {
        throw new Error('Routine setup card stayed pending after foreground decision');
      }
      return {
        cardId: contextState.routineSetupCardId,
        agentRoutine: {
          id: agentRoutine.id,
          title: agentRoutine.title,
          cron: agentRoutine.cron_expr,
          permission_mode: agentRoutine.permission_mode,
        },
        cardStatus: cardAfter?.status ?? '',
      };
    });

    // A09: Approval gate (web fetch ask -> approval slip -> 请示 ledger -> deny -> cancelled)
    await recordScenario('A09', '审批门禁 · 网页访问请示与拒绝取消', async () => {
      await ensureDialogueView(page);
      const policyBefore = (await apiGet(page, '/api/approval-policy')).body;
      await apiSend(page, 'PATCH', '/api/approval-policy', { web_fetch: 'ask' });
      const before = await messageStats(page);
      const beforeApprovals = (await apiGet(page, '/api/approvals')).body?.items ?? [];
      const beforeIds = new Set(beforeApprovals.map((a) => a.id));
      try {
        await sendChat(
          page,
          '请把这个任务交给后台 worker 执行，不要自己直接读网页：让 worker 用 web_fetch 工具打开 https://example.com 并总结页面内容。',
        );
        // Wait until an approval is pending or the turn settles with a clear failure.
        const deadline = Date.now() + opts.timeoutMs;
        let approval = null;
        let lastStats = null;
        while (Date.now() < deadline) {
          budget.check();
          const approvals = (await apiGet(page, '/api/approvals')).body?.items ?? [];
          approval = approvals.find((a) => !beforeIds.has(a.id));
          const stats = await messageStats(page);
          lastStats = stats;
          if (approval && approval.status === 'pending') break;
          if (
            !approval &&
            !stats.activeStream &&
            stats.activeRuns.length === 0 &&
            stats.ailoraCount > before.ailoraCount &&
            stats.lastAiloraText
          ) {
            await sleep(1500);
            const retryApprovals = (await apiGet(page, '/api/approvals')).body?.items ?? [];
            approval = retryApprovals.find((a) => !beforeIds.has(a.id));
            if (!approval) {
              throw new Error(
                `Model did not trigger a web_fetch approval request. Last reply: ${stats.lastAiloraText.slice(0, 300)}`,
              );
            }
            break;
          }
          await sleep(700);
        }
        if (!approval) {
          throw new Error(
            `No approval request appeared before timeout: ${JSON.stringify(lastStats)}`,
          );
        }
        contextState.approvalId = approval.id;

        // Run should be durably suspended awaiting approval.
        const runRow = dbQuery(dbPath, 'SELECT id, status FROM runs WHERE id = ?', [
          approval.run_id,
        ])[0];
        if (runRow?.status !== 'awaiting_approval') {
          throw new Error(
            `Run linked to approval should be awaiting_approval, got ${JSON.stringify(runRow)}`,
          );
        }

        // Foreground approval slip in chat + 请示 ledger detail.
        const approvalSlip = page
          .locator('.ephemeral-slip, .slip-card')
          .filter({ hasText: /example\.com|网页|读取|http/i })
          .last();
        await approvalSlip.waitFor({ state: 'visible', timeout: 8000 });
        await approvalSlip.scrollIntoViewIfNeeded();
        await page.waitForTimeout(350);
        await shot('A09-01-approval-slip.png');

        await openCompanionPanel(page);
        const openAside = page.locator('aside[aria-label="Companion Panel"][data-open="true"]');
        await openAside
          .getByRole('tab', { name: /请示|Requests/ })
          .first()
          .click();
        await page.waitForTimeout(350);
        const reqBtn = openAside
          .locator('ul button')
          .filter({ hasText: /example\.com|网页|Read webpage/i })
          .first();
        if ((await reqBtn.count()) === 0) {
          throw new Error('Approval request missing from 请示 ledger');
        }
        await reqBtn.click();
        const reqDialog = page.locator('dialog.ailora-dialog-request[open]');
        await reqDialog.waitFor({ state: 'visible', timeout: 5000 });
        await page.waitForTimeout(300);
        const approvalDetail = await reqDialog.innerText();
        assertHumanText('A09 approval request detail', approvalDetail);
        await shot('A09-02-approval-request-detail.png');
        await reqDialog.locator('button[aria-label="收合"]').click();
        await page.waitForTimeout(200);
        await closeCompanionPanel(page);
        await ensureDialogueView(page);

        // Decide via authenticated out-of-band endpoint: deny -> run cancelled, fail-closed.
        const decided = await apiSend(
          page,
          'POST',
          `/api/approvals/${encodeURIComponent(approval.id)}/decide`,
          { decision: 'deny', scope: 'once' },
        );
        if (decided.status >= 400) {
          throw new Error(`Approval deny failed: ${decided.status} ${decided.text}`);
        }
        await waitForSettled(page, budget, {
          minAilora: before.ailoraCount,
          timeoutMs: 60_000,
        });
        const approvalAfter = dbQuery(dbPath, 'SELECT status FROM approvals WHERE id = ?', [
          approval.id,
        ])[0];
        const runAfter = dbQuery(dbPath, 'SELECT status FROM runs WHERE id = ?', [
          approval.run_id,
        ])[0];
        if (approvalAfter?.status !== 'denied') {
          throw new Error(`Approval status expected denied, got ${JSON.stringify(approvalAfter)}`);
        }
        if (runAfter?.status !== 'cancelled') {
          throw new Error(`Denied run expected cancelled, got ${JSON.stringify(runAfter)}`);
        }
        await shot('A09-03-after-approval-denied.png');
        return {
          approvalId: approval.id,
          runId: approval.run_id,
          approvalStatus: approvalAfter.status,
          runStatus: runAfter.status,
          title: approval.impact_summary,
        };
      } finally {
        await apiSend(page, 'PATCH', '/api/approval-policy', {
          web_fetch: policyBefore?.web_fetch === 'ask' ? 'ask' : 'auto',
        }).catch(() => undefined);
      }
    });

    // A10: Long-session continuity — memory/name preference and accumulated state after many turns
    await recordScenario('A10', '长期连续性 · 跨场景记忆与状态回访', async () => {
      await ensureDialogueView(page);
      const before = await messageStats(page);
      await sendChat(
        page,
        '我们最开始说好怎么称呼我？请用一句话回答，再顺便说说现在收藏里最值得留下的成果有哪些。',
      );
      await waitForSettled(page, budget, {
        minAilora: before.ailoraCount + 1,
        timeoutMs: opts.timeoutMs,
      });
      const chatText = await page.locator('#chatScroll').innerText();
      const lastAilora = await page.evaluate(() => {
        const nodes = Array.from(document.querySelectorAll('.bubble-row[data-role="ailora"]'));
        return nodes.at(-1)?.innerText ?? '';
      });
      assertHumanText('A10 continuity reply', lastAilora);
      if (!lastAilora.includes('阿澈')) {
        throw new Error(
          `Long-session reply lost the user's preferred name 阿澈: ${lastAilora.slice(0, 300)}`,
        );
      }
      if (!/留一盏灯|冬晨|开始这件小事|应用|收藏/.test(lastAilora)) {
        throw new Error(
          `Long-session reply lost accumulated collection context: ${lastAilora.slice(0, 300)}`,
        );
      }
      await page.locator('#chatScroll').evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await page.waitForTimeout(250);
      await shot('A10-01-continuity-reply.png');
      return {
        mentions_preferred_name: true,
        mentions_collection_context: true,
        reply_preview: lastAilora.slice(0, 360),
        chat_chars: chatText.length,
      };
    });

    // A11: Full backend data-flow audit + click every footprint/request/self record + final UI audit
    await recordScenario('A11', '全量后台审计 · 足迹/请示/自述逐项点开验收', async () => {
      budget.check();
      const dbPathLocal = join(dataDir, 'data', 'ailora.db');
      activeE2eDbPath = dbPathLocal;
      const counts = {};
      for (const table of [
        'runs',
        'run_steps',
        'run_plan_steps',
        'run_checkpoints',
        'run_context',
        'model_usage',
        'messages',
        'interaction_cards',
        'approvals',
        'library_items',
        'boards',
        'routines',
        'goals',
        'claims',
        'identity_docs',
        'event_log',
        'audit_logs',
      ]) {
        try {
          counts[table] = Number(
            dbQuery(dbPathLocal, `SELECT COUNT(*) AS count FROM ${table}`)[0]?.count ?? 0,
          );
        } catch {
          counts[table] = null;
        }
      }

      // Backend data-flow invariants.
      const runs = dbQuery(
        dbPathLocal,
        `SELECT id, title, status, current_round, max_rounds, worker_adapter, created_at, updated_at
         FROM runs ORDER BY created_at ASC`,
      );
      const loopGuardSteps = dbQuery(
        dbPathLocal,
        "SELECT run_id, name, capability FROM run_steps WHERE capability = 'worker.loop_guard'",
      );
      if (loopGuardSteps.length > 0) {
        throw new Error(
          `Unexpected loop guard steps in real run audit: ${JSON.stringify(loopGuardSteps)}`,
        );
      }
      const titles = dbQuery(
        dbPathLocal,
        'SELECT title, COUNT(*) AS count FROM library_items WHERE deleted_at IS NULL GROUP BY title HAVING COUNT(*) > 1',
      );
      if (titles.length > 0) {
        throw new Error(`Duplicate Collection titles found: ${JSON.stringify(titles)}`);
      }
      const runningStale = runs.filter((r) => ['running', 'queued'].includes(String(r.status)));
      if (runningStale.length > 0) {
        throw new Error(
          `Stale active runs remain after flow: ${JSON.stringify(runningStale.map((r) => r.id))}`,
        );
      }
      const planPending = dbQuery(
        dbPathLocal,
        `SELECT p.run_id, p.title, p.status FROM run_plan_steps p
         JOIN runs r ON r.id = p.run_id
         WHERE r.status = 'completed' AND p.status IN ('pending', 'running', 'blocked')`,
      );
      if (planPending.length > 0) {
        throw new Error(
          `Completed runs still have open plan steps: ${JSON.stringify(planPending)}`,
        );
      }

      // Log + secret audit.
      const rawLogs = `${serverLogChunks.join('')}\n${serverErrChunks.join('')}`;
      const logLines = rawLogs
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const parsedLogs = [];
      const errorLines = [];
      for (const line of logLines) {
        try {
          const obj = JSON.parse(line);
          parsedLogs.push(obj);
          const level = Number(obj.level ?? obj.levelCode ?? 0);
          if (level >= 50 || obj.level === 'error') errorLines.push(obj.msg ?? obj.message ?? line);
        } catch {
          // non-JSON line
        }
      }
      const secretsToCheck = [opts.apiKey, resolvedMasterKey].filter(Boolean);
      for (const secret of secretsToCheck) {
        if (secret && secret.length >= 8 && rawLogs.includes(secret)) {
          throw new Error('Secret material leaked into server logs');
        }
      }
      if (/(?:sk-[A-Za-z0-9_-]{16,}|Bearer\s+[A-Za-z0-9._-]{20,})/.test(rawLogs)) {
        throw new Error('API key pattern leaked into server logs');
      }
      if (errorLines.length > 0) {
        throw new Error(
          `Server logged errors during real flow: ${JSON.stringify(errorLines.slice(0, 5))}`,
        );
      }

      // Token & prompt-cache audit across every run (including worker internal tool steps).
      const usageRows = dbQuery(
        dbPathLocal,
        `SELECT run_id, plane, input_tokens, output_tokens, cache_read_tokens, cost_usd, created_at
         FROM model_usage ORDER BY rowid ASC`,
      );
      const usageByRun = new Map();
      let allInput = 0;
      let allOutput = 0;
      let allCache = 0;
      let allCost = 0;
      for (const row of usageRows) {
        const input = Number(row.input_tokens ?? 0);
        const output = Number(row.output_tokens ?? 0);
        const cacheRead = Number(row.cache_read_tokens ?? 0);
        allInput += input;
        allOutput += output;
        allCache += cacheRead;
        allCost += Number(row.cost_usd ?? 0);
        const runId = row.run_id ? String(row.run_id) : '__interaction__';
        const plane = String(row.plane ?? 'unknown');
        const groupKey = `${runId}::${plane}`;
        if (!usageByRun.has(groupKey)) usageByRun.set(groupKey, { runId, plane, rows: [] });
        usageByRun.get(groupKey).rows.push(row);
      }
      const cacheViolations = [];
      // Small/quick tasks and short turn-by-turn chat have an unavoidable uncached tail relative
      // to their small prompt (~12-40k), so the 97% floor applies to substantial long task runs
      // (>=80k provider input across multiple calls, cold first call excluded). Short chat groups
      // must preserve their cached prefix (>=90%) so prefix-invalidating regressions (steward
      // memory updates used to drop to ~68%) are still caught.
      const shortGroupCacheFloor = 0.9;
      const cacheAudit = [...usageByRun.values()].map(({ runId, plane, rows }) => {
        const input = rows.reduce((sum, r) => sum + Number(r.input_tokens ?? 0), 0);
        const output = rows.reduce((sum, r) => sum + Number(r.output_tokens ?? 0), 0);
        const cacheRead = rows.reduce((sum, r) => sum + Number(r.cache_read_tokens ?? 0), 0);
        const cost = rows.reduce((sum, r) => sum + Number(r.cost_usd ?? 0), 0);
        const bigRows = rows.filter((r) => Number(r.input_tokens ?? 0) >= 1024);
        const warmRows = bigRows.length >= 2 ? bigRows.slice(1) : bigRows;
        const warmInput = warmRows.reduce((sum, r) => sum + Number(r.input_tokens ?? 0), 0);
        const warmCache = warmRows.reduce((sum, r) => sum + Number(r.cache_read_tokens ?? 0), 0);
        const warmHit = warmInput > 0 ? warmCache / warmInput : 1;
        const isRunGroup = runId !== '__interaction__';
        const isLongRun = isRunGroup && bigRows.length >= 2 && input >= 80_000;
        const isShortChatGroup =
          !isRunGroup && plane === 'interaction' && bigRows.length >= 2 && input >= 20_000;
        let violation = null;
        if (isLongRun && warmHit < opts.minWarmCacheHit) {
          violation = `${runId}/${plane}: warm cache hit ${(warmHit * 100).toFixed(1)}% < ${(opts.minWarmCacheHit * 100).toFixed(1)}%`;
        } else if (isShortChatGroup && warmHit < shortGroupCacheFloor) {
          violation = `${runId}/${plane}: short-chat prefix cache reuse ${(warmHit * 100).toFixed(1)}% < ${(shortGroupCacheFloor * 100).toFixed(1)}%`;
        }
        if (violation) cacheViolations.push(violation);
        return {
          run_id: runId,
          plane,
          provider_calls: rows.length,
          input_tokens: input,
          output_tokens: output,
          cache_read_tokens: cacheRead,
          cost_usd: Number(cost.toFixed(6)),
          cache_hit_rate: input > 0 ? Number((cacheRead / input).toFixed(4)) : 0,
          long_run: isLongRun,
          short_chat_group: isShortChatGroup,
          warm_cache_hit_rate: Number(warmHit.toFixed(4)),
          floor_applied: isLongRun
            ? opts.minWarmCacheHit
            : isShortChatGroup
              ? shortGroupCacheFloor
              : null,
          gate_status: violation ? violation : 'ok',
          is_scheduler_or_interaction: runId === '__interaction__',
        };
      });
      const overallCacheHit = allInput > 0 ? Number((allCache / allInput).toFixed(4)) : 0;

      // Save structured backend audit (redacted/summarised; no raw secrets).
      const backendAudit = {
        generated_at: new Date().toISOString(),
        counts,
        budget: {
          max_budget_usd: opts.maxBudgetUsd,
          max_tokens: opts.maxTokens,
          totals: budget.totals(),
        },
        runs: runs.map((r) => ({
          ...r,
          steps: dbQuery(
            dbPathLocal,
            `SELECT step_index, name, capability, status, error_code FROM run_steps WHERE run_id = ? ORDER BY step_index ASC`,
            [String(r.id)],
          ),
          plan_steps: dbQuery(
            dbPathLocal,
            `SELECT seq, title, status, owner_run_id FROM run_plan_steps WHERE run_id = ? ORDER BY seq ASC`,
            [String(r.id)],
          ),
          usage: dbQuery(
            dbPathLocal,
            `SELECT COUNT(*) AS calls, COALESCE(SUM(input_tokens),0) AS input_tokens,
                    COALESCE(SUM(output_tokens),0) AS output_tokens, COALESCE(SUM(cost_usd),0) AS cost_usd
             FROM model_usage WHERE run_id = ?`,
            [String(r.id)],
          )[0],
          context_keys: dbQuery(
            dbPathLocal,
            'SELECT key, LENGTH(value_json) AS chars FROM run_context WHERE run_id = ?',
            [String(r.id)],
          ),
        })),
        library_items: dbQuery(
          dbPathLocal,
          `SELECT id, title, artifact_kind, mime_type, bytes, source_run_id, created_at
           FROM library_items WHERE deleted_at IS NULL ORDER BY created_at ASC`,
        ),
        boards: dbQuery(
          dbPathLocal,
          `SELECT id, slug, title, kind, entry_library_item_id, updated_at,
                  LENGTH(config_json) AS config_chars
           FROM boards WHERE deleted_at IS NULL ORDER BY created_at ASC`,
        ),
        routines: dbQuery(
          dbPathLocal,
          `SELECT id, title, cron_expr, sop_id, enabled, next_run_at, last_run_at, last_status, config_json, created_at
           FROM routines ORDER BY created_at ASC`,
        ),
        approvals: dbQuery(
          dbPathLocal,
          `SELECT id, run_id, connector, destination, use_case, impact_summary, risk_tier, scope, status, created_at, decided_at
           FROM approvals ORDER BY created_at ASC`,
        ),
        interaction_cards: dbQuery(
          dbPathLocal,
          `SELECT id, card_kind, title, status, created_at, resolved_at FROM interaction_cards ORDER BY created_at ASC`,
        ),
        identity_docs: dbQuery(
          dbPathLocal,
          'SELECT doc_key, LENGTH(content_md) AS chars, updated_at FROM identity_docs ORDER BY doc_key',
        ),
        model_usage_total: budget.totals(),
        token_cache_audit: {
          overall_input_tokens: allInput,
          overall_output_tokens: allOutput,
          overall_cache_read_tokens: allCache,
          overall_cache_hit_rate: overallCacheHit,
          overall_cost_usd: Number(allCost.toFixed(6)),
          min_warm_cache_hit_threshold: opts.minWarmCacheHit,
          violations: cacheViolations,
          runs: cacheAudit,
        },
        server_log_summary: {
          lines: logLines.length,
          parsed_json_lines: parsedLogs.length,
          error_lines: errorLines.length,
          stderr_chars: serverErrChunks.join('').length,
        },
        data_flow: {
          pipeline: [
            'user chat -> interaction router/turn or delegate_worker -> orchestrator run',
            'orchestrator -> worker ReAct loop -> canonical tools (read_library cache, write/finish, manage_commitment, web_fetch approval)',
            'worker deliverables -> library_items + delivery_group message -> Collection/delivery cards/download menu',
            'board publish -> boards + board_preview message -> sandboxed iframe app',
            'routines -> scheduler/setup slip -> 约定/请示; approvals -> approval gate -> fail-closed cancel',
          ],
        },
      };
      writeRedactedArtifact(
        join(outDir, 'backend-audit.json'),
        `${JSON.stringify(backendAudit, null, 2)}\n`,
        'backend-audit.json',
      );

      // ---------- Foreground UI audit ----------
      await ensureDialogueView(page);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('#ailoraComposer').waitFor({ state: 'visible', timeout: 15_000 });
      await page.waitForTimeout(450);
      const finalChatText = await page.locator('#chatScroll').innerText();
      assertNoBannedLabelsInText('A10 final chat', finalChatText);
      const finalIntegrity = await assertChatDomIntegrity(page);
      if (finalIntegrity.overlaps.length > 0 || finalIntegrity.horizOverflow > 4) {
        throw new Error(
          `Final chat layout violation after reload: ${JSON.stringify(finalIntegrity)}`,
        );
      }
      await shot('A11-01-desk-reloaded.png');

      // 1) Footprint audit: open every run, click every plan step/record, expand every evidence row.
      await openCompanionPanel(page);
      const asideOpen = page.locator('aside[aria-label="Companion Panel"][data-open="true"]');
      await asideOpen
        .getByRole('tab', { name: /足迹|Footprints/ })
        .first()
        .click();
      await page.waitForTimeout(300);
      // Expand any collapsed date buckets.
      const runSections = asideOpen.locator('.space-y-4 section');
      for (let i = 0; i < (await runSections.count()); i += 1) {
        const sec = runSections.nth(i);
        if ((await sec.locator('ul').count()) === 0) {
          await sec
            .locator('button')
            .first()
            .click()
            .catch(() => undefined);
          await page.waitForTimeout(220);
        }
      }
      const runButtons = asideOpen.locator('.space-y-4 section ul li button');
      const runEntries = await runButtons.count();
      if (runEntries === 0) {
        throw new Error('Footprint panel lists no run records for audit');
      }
      for (let i = 0; i < runEntries; i += 1) {
        const panel = page.locator('aside[aria-label="Companion Panel"][data-open="true"]');
        if ((await panel.count()) === 0) {
          await openCompanionPanel(page);
        }
        const buttons = panel.locator('.space-y-4 section ul li button');
        const countNow = await buttons.count();
        if (i >= countNow) break;
        const btn = buttons.nth(i);
        const label = (await btn.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
        if (!label) continue;
        await btn.click();
        const fpDialog = page.locator('dialog.ailora-dialog-footprint[open]');
        await fpDialog.waitFor({ state: 'visible', timeout: 6000 });
        await page.waitForTimeout(300);
        const dialogTitle = await fpDialog.locator('h2').first().innerText();
        const planBtnCount = await fpDialog.locator('.footprint-plan-btn').count();
        const record = {
          title: dialogTitle,
          button_label: label.slice(0, 120),
          plan_steps: [],
          raw_steps: [],
        };
        if (planBtnCount > 0) {
          for (let s = 0; s < planBtnCount; s += 1) {
            const stepBtn = fpDialog.locator('.footprint-plan-btn').nth(s);
            const stepTitle = (await stepBtn.innerText()).replace(/\s+/g, ' ').trim();
            const status = await stepBtn.getAttribute('data-status');
            await stepBtn.click();
            await page.waitForTimeout(120);
            const rightPane = fpDialog.locator('section').last();
            let detailText = await rightPane.innerText();
            assertHumanText(`footprint ${dialogTitle} step ${stepTitle}`, detailText, {
              allowEmpty: true,
            });
            const evidenceButtons = rightPane.locator('button[aria-expanded]');
            const evCount = await evidenceButtons.count();
            const evidenceTexts = [];
            for (let e = 0; e < evCount; e += 1) {
              const evBtn = rightPane.locator('button[aria-expanded]').nth(e);
              const wasExpanded = (await evBtn.getAttribute('aria-expanded')) === 'true';
              if (!wasExpanded) {
                await evBtn.click();
                await page.waitForTimeout(80);
              }
              const expandedText = await rightPane.innerText();
              assertHumanText(`evidence ${dialogTitle} / ${stepTitle}`, expandedText, {
                allowEmpty: true,
              });
              evidenceTexts.push(expandedText.slice(0, 500));
              uiAudit.evidence_records_expanded += 1;
              if (!wasExpanded) await evBtn.click();
            }
            const itemText = dialogTitle;
            void itemText;
            detailText = await rightPane.innerText();
            record.plan_steps.push({
              title: stepTitle,
              status,
              detail_preview: detailText.slice(0, 700),
              evidence_count: evCount,
              evidence_previews: evidenceTexts,
            });
            if (s < 8) {
              await shot(
                `footprint-${String(uiAudit.runs_audited).padStart(2, '0')}-${String(s).padStart(2, '0')}.png`,
              );
            }
            uiAudit.plan_steps_clicked += 1;
          }
        } else {
          const rawButtons = fpDialog.locator('aside ul button');
          const rawCount = await rawButtons.count();
          for (let s = 0; s < rawCount; s += 1) {
            const rawBtn = rawButtons.nth(s);
            const stepTitle = (await rawBtn.innerText()).replace(/\s+/g, ' ').trim();
            await rawBtn.click();
            await page.waitForTimeout(100);
            const detailText = await fpDialog.locator('section').last().innerText();
            assertHumanText(`legacy footprint ${dialogTitle} ${stepTitle}`, detailText, {
              allowEmpty: true,
            });
            record.raw_steps.push({ title: stepTitle, detail_preview: detailText.slice(0, 500) });
            uiAudit.plan_steps_clicked += 1;
          }
        }
        if (planBtnCount <= 8) {
          await shot(`footprint-run-${String(uiAudit.runs_audited).padStart(2, '0')}.png`);
        }
        uiAudit.footprints.push(record);
        uiAudit.runs_audited += 1;
        await fpDialog.locator('button[aria-label="收合"]').click();
        await page.waitForTimeout(200);
      }

      // 2) Requests audit: open every 请示 ledger entry and inspect its clean detail dialog.
      await page.waitForTimeout(250);
      await openCompanionPanel(page);
      const reqAside = page.locator('aside[aria-label="Companion Panel"][data-open="true"]');
      await reqAside
        .getByRole('tab', { name: /请示|Requests/ })
        .first()
        .click();
      await page.waitForTimeout(350);
      const requestButtons = await reqAside.locator('ul button').count();
      const requestList = (await apiGet(page, '/api/requests')).body?.items ?? [];
      if (requestButtons === 0 && requestList.length > 0) {
        throw new Error(`请示 panel renders no entries while API has ${requestList.length}`);
      }
      await shot('A11-02-requests-panel.png');
      for (let i = 0; i < requestButtons; i += 1) {
        const panel = page.locator('aside[aria-label="Companion Panel"][data-open="true"]');
        if ((await panel.count()) === 0) await openCompanionPanel(page);
        const buttons = panel.locator('ul button');
        if (i >= (await buttons.count())) break;
        const btn = buttons.nth(i);
        const label = (await btn.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
        await btn.click();
        const dlg = page.locator('dialog.ailora-dialog-request[open]');
        await dlg.waitFor({ state: 'visible', timeout: 6000 });
        await page.waitForTimeout(320);
        const detailText = await dlg.innerText();
        assertHumanText(`request ${i}`, detailText);
        await shot(`request-${String(i).padStart(2, '0')}.png`);
        uiAudit.requests.push({
          label: label.slice(0, 120),
          title: (
            await dlg
              .locator('h2')
              .first()
              .innerText()
              .catch(() => '')
          ).trim(),
          detail_preview: detailText.slice(0, 900),
        });
        await dlg.locator('button[aria-label="收合"]').click();
        await page.waitForTimeout(220);
      }
      if (requestList.length > 0 && uiAudit.requests.length === 0) {
        throw new Error('No request detail entry was clicked during 请示 audit');
      }
      await closeCompanionPanel(page);

      // 3) Personality / self-handbook audit: click all four literary cards.
      await ensureDialogueView(page);
      await openCompanionPanel(page);
      const selfAside = page.locator('aside[aria-label="Companion Panel"][data-open="true"]');
      await selfAside
        .getByRole('tab', { name: /性格|Personality/ })
        .first()
        .click();
      await page.waitForTimeout(300);
      const selfLabels = ['自述', '心性', '关于你', '记忆'];
      for (const label of selfLabels) {
        const cardBtn = selfAside.locator('section button').filter({ hasText: label }).first();
        if ((await cardBtn.count()) === 0) {
          throw new Error(`Personality tab missing card "${label}"`);
        }
        await cardBtn.click();
        const dlg = page.locator('dialog.ailora-dialog-wide[open]');
        await dlg.waitFor({ state: 'visible', timeout: 5000 });
        await page.waitForTimeout(260);
        const text = await dlg.innerText();
        assertHumanText(`self card ${label}`, text);
        for (const marker of INTERNAL_MEMORY_MARKERS) {
          if (text.includes(marker)) {
            throw new Error(`Self card ${label} leaked internal marker "${marker}"`);
          }
        }
        await shot(`self-${selfLabels.indexOf(label) + 1}.png`);
        uiAudit.personality.push({ label, chars: text.length, preview: text.slice(0, 400) });
        await dlg.locator('button[aria-label="收合"]').click();
        await page.waitForTimeout(200);
      }
      await closeCompanionPanel(page);

      // 4) Mobile companion/panel screenshot + overflow check.
      await ensureDialogueView(page);
      await openCompanionPanel(page);
      await page.waitForTimeout(250);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(350);
      const mobilePanelOverflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      if (mobilePanelOverflow.scrollWidth > mobilePanelOverflow.innerWidth + 4) {
        throw new Error(`Mobile companion panel overflows: ${JSON.stringify(mobilePanelOverflow)}`);
      }
      await shot('A11-03-companion-mobile.png');
      await page.setViewportSize({ width: 1360, height: 860 });
      await page.waitForTimeout(200);
      await closeCompanionPanel(page);
      await ensureDialogueView(page);

      writeRedactedArtifact(
        join(outDir, 'ui-audit.json'),
        `${JSON.stringify(uiAudit, null, 2)}\n`,
        'ui-audit.json',
      );

      // 5) Efficiency analysis written to efficiency.md; failures if any run was inefficient.
      const effLines = [
        '# Ailora Real-Model Agent Acceptance — Efficiency & Token Cache Notes',
        '',
        `Generated: ${new Date().toISOString()}`,
        `Budget caps: $${opts.maxBudgetUsd} / ${opts.maxTokens} total tokens / ${opts.maxScenarioTokens} tokens per scenario`,
        `Warm prompt-cache floor (long task runs, >=2 provider calls after the cold first call): ${(opts.minWarmCacheHit * 100).toFixed(1)}%`,
        `Short-chat prefix-reuse floor (unavoidable new user/assistant tail excluded from 97% run floor): ${(shortGroupCacheFloor * 100).toFixed(1)}%`,
        `Overall cache hit: ${(overallCacheHit * 100).toFixed(1)}% (${allCache} cached / ${allInput} input; output ${allOutput}; cost $${allCost.toFixed(4)})`,
        `Cache gate violations: ${cacheViolations.length ? cacheViolations.join('; ') : 'none'}`,
        '',
        '| Scenario | Wall | Calls | Input | Output | Cache hit | Cost (USD) | Runs | Steps | Read-only | Loop guards |',
        '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
      ];
      for (const m of metrics) {
        const stepCount = m.runs.reduce((sum, r) => sum + r.step_count, 0);
        const readOnly = m.runs.reduce((sum, r) => sum + r.read_only_steps, 0);
        const loopGuard = m.runs.reduce((sum, r) => sum + r.loop_guard_steps, 0);
        effLines.push(
          `| ${m.id} ${m.title} | ${(m.duration_ms / 1000).toFixed(1)}s | ${m.calls} | ${m.input_tokens} | ${m.output_tokens} | ${(m.cache_hit_rate * 100).toFixed(1)}% | ${m.cost_usd.toFixed(4)} | ${m.runs.length} | ${stepCount} | ${readOnly} | ${loopGuard} |`,
        );
      }
      effLines.push('', '## Per-Run Prompt Cache Audit', '');
      effLines.push(
        '| Run | Plane | Long run | Calls | Input | Cache read | Hit | Warm hit | Floor | Gate |',
      );
      effLines.push('| :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- |');
      for (const entry of cacheAudit) {
        effLines.push(
          `| ${entry.run_id} | ${entry.plane} | ${entry.long_run ? 'yes' : entry.short_chat_group ? 'chat' : 'no'} | ${entry.provider_calls} | ${entry.input_tokens} | ${entry.cache_read_tokens} | ${(entry.cache_hit_rate * 100).toFixed(1)}% | ${(entry.warm_cache_hit_rate * 100).toFixed(1)}% | ${entry.floor_applied ? `${(entry.floor_applied * 100).toFixed(0)}%` : '—'} | ${entry.gate_status === 'ok' ? 'ok' : entry.gate_status} |`,
        );
      }
      effLines.push('', '## Observations & Optimisation Opportunities', '');
      const slow = metrics.filter((m) => m.duration_ms > 120_000);
      const highToken = metrics.filter((m) => m.tokens > 200_000);
      const readHeavy = metrics.filter(
        (m) => m.runs.reduce((sum, r) => sum + r.read_only_steps, 0) > 12,
      );
      effLines.push(
        `- Slowest scenarios (>120s): ${slow.length ? slow.map((m) => `${m.id} (${(m.duration_ms / 1000).toFixed(0)}s)`).join(', ') : 'none'}.`,
      );
      effLines.push(
        `- Heaviest token scenarios (>200k): ${highToken.length ? highToken.map((m) => `${m.id} (${m.tokens})`).join(', ') : 'none'}.`,
      );
      effLines.push(
        `- Read-heavy scenarios (>12 read-only tool steps): ${readHeavy.length ? readHeavy.map((m) => m.id).join(', ') : 'none'}.`,
      );
      effLines.push(
        '- Product/flow friction surfaced by this run: verify each scenario wall time, run rounds, tool step count and model call count above; keep interactive-app generation on the cached <library_cache> path and avoid repeated collection reads.',
      );
      effLines.push(
        `- Cache violations (long-run warm hit < ${(opts.minWarmCacheHit * 100).toFixed(1)}% / short-chat prefix reuse < ${(shortGroupCacheFloor * 100).toFixed(1)}%): ${cacheViolations.length ? cacheViolations.join('; ') : 'none'}.`,
      );
      effLines.push(
        '- Efficiency guardrails now enforced by this flow: hard USD + total/scenario token budget (cancels active runs on breach), per-scenario timeout, stagnant read-only loop breaker, 97% long-run warm prompt-cache floor, and duplicate-title/board-count invariants.',
      );
      effLines.push(
        '- Cache-stability invariants: worker system prompt and tool schemas are frozen per run; provider responseMessages carry tool results across rounds; interaction baseline prefix is frozen per thread with steward memory updates delivered as suffix deltas.',
      );
      writeRedactedArtifact(
        join(outDir, 'efficiency.md'),
        `${effLines.join('\n')}\n`,
        'efficiency.md',
      );

      if (cacheViolations.length > 0) {
        throw new Error(
          `Prompt-cache gate failed (long-run warm hit < ${(opts.minWarmCacheHit * 100).toFixed(1)}%): ${cacheViolations.join('; ')}`,
        );
      }

      return {
        counts,
        budget: budget.totals(),
        backend_log_lines: logLines.length,
        backend_error_lines: errorLines.length,
        ui_audit: {
          runs_audited: uiAudit.runs_audited,
          plan_steps_clicked: uiAudit.plan_steps_clicked,
          evidence_records_expanded: uiAudit.evidence_records_expanded,
          requests_clicked: uiAudit.requests.length,
          self_cards_clicked: uiAudit.personality.length,
          commitments: uiAudit.commitments.length,
        },
        final_integrity: finalIntegrity,
        mobile_panel_overflow: mobilePanelOverflow,
        token_cache_audit: {
          overall_cache_hit_rate: overallCacheHit,
          overall_input_tokens: allInput,
          overall_output_tokens: allOutput,
          overall_cache_read_tokens: allCache,
          overall_cost_usd: Number(allCost.toFixed(6)),
          min_warm_cache_hit: opts.minWarmCacheHit,
          violations: cacheViolations,
        },
      };
    });
  } finally {
    budget.stop();
    if (browser) await browser.close().catch(() => undefined);
    child.kill('SIGTERM');
    await sleep(500);
    browserSidecar?.stop();
    writeRedactedArtifact(serverJsonlPath, serverLogChunks.join(''), 'server.jsonl');
    writeRedactedArtifact(serverErrPath, serverErrChunks.join(''), 'server.err.log');
  }

  const passedCount = results.filter((r) => r.status === 'passed').length;
  const failedCount = results.filter((r) => r.status === 'failed').length;
  const report = {
    mode: 'agent-real',
    ran_at: new Date().toISOString(),
    port: opts.port,
    budget_caps: {
      max_budget_usd: opts.maxBudgetUsd,
      max_tokens: opts.maxTokens,
      max_scenario_tokens: opts.maxScenarioTokens,
      min_warm_cache_hit: opts.minWarmCacheHit,
    },
    token_cache_audit: (() => {
      const t = budget.totals();
      return {
        total_input_tokens: t.inputTokens,
        total_output_tokens: t.outputTokens,
        total_cache_read_tokens: t.cacheReadTokens,
        overall_cache_hit_rate:
          t.inputTokens > 0 ? Number((t.cacheReadTokens / t.inputTokens).toFixed(4)) : 0,
        total_cost_usd: Number(t.costUsd.toFixed(6)),
        model_calls: t.calls,
      };
    })(),
    provider_mode: providerMode,
    passed: passedCount,
    failed: failedCount,
    console_errors: consoleErrors,
    page_errors: pageErrors,
    scenarios: results,
    metrics,
    screenshots,
    artifacts_dir: outDir,
  };
  writeRedactedArtifact(
    join(outDir, 'report.json'),
    `${JSON.stringify(report, null, 2)}\n`,
    'report.json',
  );
  const mdLines = [
    '# Ailora Real-Model Agent Acceptance Report',
    '',
    `- Ran at: ${report.ran_at}`,
    `- Provider mode: ${report.provider_mode}`,
    `- Budget caps: $${opts.maxBudgetUsd} / ${opts.maxTokens} total tokens / ${opts.maxScenarioTokens} per scenario; warm cache floor ${(opts.minWarmCacheHit * 100).toFixed(1)}%`,
    `- Tokens: input ${budget.totals().inputTokens}, output ${budget.totals().outputTokens}, cache read ${budget.totals().cacheReadTokens}, cache hit ${(budget.totals().inputTokens > 0 ? (budget.totals().cacheReadTokens / budget.totals().inputTokens) * 100 : 0).toFixed(1)}%, cost $${budget.totals().costUsd.toFixed(4)}`,
    `- Passed: ${passedCount} / ${results.length}`,
    `- Failed: ${failedCount}`,
    `- Console Errors: ${consoleErrors.length}`,
    `- Page Errors: ${pageErrors.length}`,
    `- Screenshots: ${screenshots.length}`,
    '',
    '| Scenario | Title | Status | Duration | Notes |',
    '| :--- | :--- | :--- | :--- | :--- |',
    ...results.map(
      (r) =>
        `| ${r.id} | ${r.title} | ${r.status} | ${r.duration_ms}ms | ${
          r.error ? String(r.error).replace(/\|/g, '/').slice(0, 240) : 'OK'
        } |`,
    ),
    '',
    'See `backend-audit.json`, `ui-audit.json`, `efficiency.md`, and `screenshots/` for the full audit trail.',
    '',
  ];
  writeRedactedArtifact(join(outDir, 'REPORT.md'), mdLines.join('\n'), 'REPORT.md');
  for (const artifactName of [
    'report.json',
    'REPORT.md',
    'backend-audit.json',
    'ui-audit.json',
    'efficiency.md',
    'server.jsonl',
    'server.err.log',
  ]) {
    const artifactPath = join(outDir, artifactName);
    if (!existsSync(artifactPath)) continue;
    assertNoSecretLeak(readFileSync(artifactPath, 'utf8'), artifactName);
  }
  process.stdout.write(`${redactSecrets(mdLines.join('\n'))}\nArtifacts: ${outDir}\n`);
  if (failedCount > 0 || pageErrors.length > 0 || consoleErrors.length > 0) {
    process.exitCode = 1;
  }
}

void main().catch((err) => {
  const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
  process.stderr.write(`${redactSecrets(message)}\n`);
  process.exit(1);
});
