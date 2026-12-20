import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  BrowserActionRequestSchema,
  BrowserFillCredentialRequestSchema,
  BrowserHtmlVerificationResultSchema,
  BrowserSessionRecordSchema,
  normalizeOrigin,
  originFromUrl,
  redactBrowserSnapshotSecret,
  type BrowserActionRequest,
  type BrowserActionResult,
  type BrowserArtifactVerificationInput,
  type BrowserArtifactVerificationResult,
  type BrowserBundleVerificationInput,
  type BrowserFillCredentialRequest,
  type BrowserHtmlVerificationInput,
  type BrowserHtmlVerificationResult,
  type BrowserProvider,
  type BrowserSessionOpenInput,
  type BrowserSessionRecord,
  type BrowserSnapshot,
  type BrowserSessionPort,
  wrapUntrustedExternalContent,
} from '@ailora/protocol';
import {
  ActionAuthorizer,
  BrowserSessionGrantStore,
  CheckpointStore,
  PreapprovalStore,
  loadApprovalPolicy,
  normalizeSpendFacts,
  spendCheckpointRequiredError,
  spendPaymentExpiredError,
  type ApprovalGate,
  type ConnectorPolicyStore,
  type SpendPaymentContext,
} from '../approval/index.js';
import {
  PlaywrightCdpBrowserEngine,
  type BrowserHtmlEngineVerification,
  type ManagedBrowserEngine,
} from '../capabilities/index.js';
import type { SandboxBrokerClient } from '../capabilities/index.js';
import { appendAuditLog, appendEventLog, withImmediateTx } from '../db/index.js';
import { projectModelText } from '../llm/index.js';
import { BrowserExtensionBridge } from './browser-extension-bridge.js';

interface BrowserSessionRow {
  id: string;
  run_id: string | null;
  thread_id: string | null;
  provider: BrowserProvider;
  state: BrowserSessionRecord['state'];
  pause_reason: string | null;
  url: string;
  title: string;
  site: string;
  allowed_domains_json: string;
  profile_key: string | null;
  control_actor: 'agent' | 'user';
  tab_id: string | null;
  card_id: string | null;
  card_message_id: string | null;
  last_screenshot_path: string | null;
  last_snapshot_json: string;
  last_action_json: string;
  created_at: string;
  last_activity_at: string;
  ended_at: string | null;
  end_reason: string | null;
  updated_at: string;
}

export interface BrowserLiveCardCallbacks {
  create(input: { readonly session: BrowserSessionRecord; readonly threadId: string }): {
    readonly cardId: string;
    readonly messageId: string;
  };
  update(input: {
    readonly session: BrowserSessionRecord;
    readonly cardId: string | null;
    readonly messageId: string | null;
  }): void;
}

export interface BrowserSessionManagerOptions {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly approvalGate: ApprovalGate;
  readonly preapprovalStore?: PreapprovalStore | undefined;
  readonly connectorPolicy: ConnectorPolicyStore;
  readonly managedEngine?: ManagedBrowserEngine | undefined;
  readonly sandboxClient?: SandboxBrokerClient | undefined;
  readonly cdpUrl?: string | undefined;
  /** Shared control token for the browser sidecar CDP bridge, when configured. */
  readonly cdpToken?: string | undefined;
  /** ADR-0069 default-on managed browser; false yields honest verification-unavailable. */
  readonly browserEnabled?: boolean | undefined;
  readonly bridge?: BrowserExtensionBridge | undefined;
  readonly liveCards?: BrowserLiveCardCallbacks | undefined;
  readonly defaultProvider?: BrowserProvider | undefined;
  readonly now?: (() => number) | undefined;
  /** Host-side vault resolver used only by managed-CDP credential autofill (ADR-0064). */
  readonly resolveCredentialSecret?: ((handle: string) => string) | undefined;
  /** Defense-in-depth registration of a filled secret with the logger redactor. */
  readonly registerSecret?: ((secret: string) => void) | undefined;
}

const PRIVATE_HOST_RE =
  /^(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|169\.254\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|\[?::1\]?|.*\.local)$/i;

function parseStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.map((v) => String(v)) : [];
  } catch {
    return [];
  }
}

function parseSnapshot(raw: string): BrowserSnapshot | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const obj = parsed as Record<string, unknown>;
    if (typeof obj['url'] !== 'string' || typeof obj['title'] !== 'string') return null;
    return {
      url: obj['url'],
      title: obj['title'],
      text: typeof obj['text'] === 'string' ? obj['text'] : '',
      is_login_page: obj['is_login_page'] === true,
      has_captcha: obj['has_captcha'] === true,
      looks_like_payment: obj['looks_like_payment'] === true,
      ...(typeof obj['payment_merchant'] === 'string'
        ? { payment_merchant: obj['payment_merchant'] }
        : {}),
      ...(typeof obj['payment_amount_usd'] === 'number'
        ? { payment_amount_usd: obj['payment_amount_usd'] }
        : {}),
    };
  } catch {
    return null;
  }
}

function rowToSession(row: BrowserSessionRow): BrowserSessionRecord {
  return BrowserSessionRecordSchema.parse({
    id: row.id,
    run_id: row.run_id,
    thread_id: row.thread_id,
    provider: row.provider,
    state: row.state,
    pause_reason: row.pause_reason,
    url: row.url,
    title: row.title,
    site: row.site,
    allowed_domains: parseStringArray(row.allowed_domains_json),
    profile_key: row.profile_key,
    control_actor: row.control_actor,
    tab_id: row.tab_id,
    card_id: row.card_id,
    card_message_id: row.card_message_id,
    last_screenshot_path: row.last_screenshot_path,
    created_at: row.created_at,
    last_activity_at: row.last_activity_at,
    ended_at: row.ended_at,
    end_reason: row.end_reason,
    updated_at: row.updated_at,
  });
}

function siteFromUrl(rawUrl: string): string {
  return originFromUrl(rawUrl) ?? '';
}

export function isPrivateOrLocalUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return true;
    const host = u.hostname.toLowerCase();
    return PRIVATE_HOST_RE.test(host) || host.endsWith('.internal') || host.endsWith('.localhost');
  } catch {
    return true;
  }
}

function normalizeAllowedOrigin(raw: string): string | null {
  return normalizeOrigin(raw, { assumeHttps: true });
}

function originMatchesAllowedDomains(rawUrl: string, allowed: readonly string[]): boolean {
  if (allowed.length === 0) return false;
  const origin = originFromUrl(rawUrl);
  if (!origin) return false;
  return allowed.some((raw) => normalizeAllowedOrigin(raw) === origin);
}

const MAX_SNAPSHOT_TEXT_CHARS = 12_000;

function sanitizeVerificationRunId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  if (/^[a-zA-Z0-9_-]{3,64}$/.test(cleaned)) return cleaned;
  return `verify_${randomUUID().slice(0, 8)}`;
}

function ensureUntrustedText(snapshot: BrowserSnapshot): BrowserSnapshot {
  return {
    ...snapshot,
    text: wrapUntrustedExternalContent(snapshot.url, snapshot.text, {
      maxContentChars: MAX_SNAPSHOT_TEXT_CHARS,
    }),
  };
}

export type BrowserActionIntent = 'none' | 'payment' | 'send' | 'delete';

const PAYMENT_INTENT_TEXT_RE =
  /(?:\b(?:pay|payment|checkout|purchase|buy|subscribe|billing|place\s+order)\b|支付|付款|下单|购买|结算|确认支付)/i;
const DELETE_INTENT_TEXT_RE =
  /(?:\b(?:delete|remove|trash|erase|discard|destroy|clear\s+all|deactivate|close\s+account|unsubscribe)\b|注销|删除|清空|移除|销毁|退订)/i;
const SEND_INTENT_TEXT_RE =
  /(?:\b(?:send|submit|publish|share|tweet|reply|comment|upload|transfer|invite|message|email|mail|post)\b|提交|发送|发布|分享|回复|评论|私信|邮件|上传|投稿|转发)/i;

export function looksLikePaymentPath(rawUrl: string): boolean {
  try {
    return /(?:^|\/)(?:checkout|payment|pay|billing|order\/confirm|cart)(?:\/|$|\?)/i.test(
      new URL(rawUrl).pathname,
    );
  } catch {
    return false;
  }
}

/**
 * Deterministic browser intent classifier (ADR-0046). Red-line intents fail closed; benign
 * `click`/`type` remains eligible for allow-policy/session grants.
 */
export function classifyBrowserActionIntent(input: {
  readonly action: 'click' | 'type';
  readonly selector?: string | undefined;
  readonly text?: string | undefined;
  readonly url?: string | undefined;
  readonly snapshot?: BrowserSnapshot | null | undefined;
}): BrowserActionIntent {
  if (
    input.snapshot?.looks_like_payment === true ||
    (input.url !== undefined && looksLikePaymentPath(input.url))
  ) {
    return 'payment';
  }
  const signal = `${input.selector ?? ''}\n${input.text ?? ''}`;
  if (PAYMENT_INTENT_TEXT_RE.test(signal)) return 'payment';
  if (DELETE_INTENT_TEXT_RE.test(signal)) return 'delete';
  if (SEND_INTENT_TEXT_RE.test(signal)) return 'send';
  return 'none';
}

/**
 * One BrowserSessionManager for every surface (`ADR-0023`): managed Chromium sidecar, desktop MV3
 * extension tabs, mobile remote viewing/takeover, and local/WSL bridge. Sessions own a
 * persisted lease, the takeover state machine, download quarantine, 429 hard stops, and
 * purchase pre-approval/fresh-confirmation checks.
 */
export class BrowserSessionManager implements BrowserSessionPort {
  private readonly engine: ManagedBrowserEngine;
  readonly bridge: BrowserExtensionBridge;
  private readonly preapprovalStore: PreapprovalStore;
  private readonly sessionGrantStore: BrowserSessionGrantStore;
  /** Secrets filled into managed sessions, kept in memory only to redact every later snapshot. */
  private readonly sessionSecrets = new Map<string, Set<string>>();

  constructor(private readonly options: BrowserSessionManagerOptions) {
    this.engine = options.managedEngine ?? new PlaywrightCdpBrowserEngine();
    this.bridge = options.bridge ?? new BrowserExtensionBridge(options.db);
    this.preapprovalStore = options.preapprovalStore ?? new PreapprovalStore(options.db);
    this.sessionGrantStore = new BrowserSessionGrantStore(options.db);
  }

  private nowMs(): number {
    return this.options.now?.() ?? Date.now();
  }

  private redactSessionSnapshot(sessionId: string, snapshot: BrowserSnapshot): BrowserSnapshot {
    const secrets = this.sessionSecrets.get(sessionId);
    if (!secrets || secrets.size === 0) return snapshot;
    let safe = snapshot;
    for (const secret of [...secrets].sort((left, right) => right.length - left.length)) {
      safe = redactBrowserSnapshotSecret(safe, secret);
    }
    return safe;
  }

  /**
   * ADR-0069 Phase 3: runs the Clean-Room Evaluator artifact verification in an isolated
   * transient managed browser context (fresh BrowserContext, no user cookies/login/extension,
   * synthetic origin only, all non-snapshot requests aborted). Fails closed when no browser
   * is available so the evaluator reports `browser_unavailable` instead of pretending pass.
   */
  async verifyArtifact(
    input: BrowserArtifactVerificationInput,
  ): Promise<BrowserArtifactVerificationResult> {
    const unavailable = (reason: string): BrowserArtifactVerificationResult => ({
      ok: false,
      verifiable: false,
      url: '',
      title: '',
      console_errors: [],
      page_errors: [],
      failed_requests: [],
      screenshots: [],
      findings: [],
      unavailable_reason: 'browser_unavailable',
      error: `Browser verification unavailable: ${reason}`,
    });
    if (typeof this.engine.verifyArtifact !== 'function') {
      return unavailable('managed browser engine does not support artifact verification.');
    }
    if (this.options.browserEnabled === false) {
      return unavailable('browser verification is disabled (AILORA_BROWSER_ENABLED=false).');
    }
    const cdpUrl = this.options.cdpUrl?.trim() ?? '';
    if (!cdpUrl) {
      return unavailable('managed browser sidecar CDP URL is not configured.');
    }
    const sessionId = `verify_${randomUUID().slice(0, 12)}`;
    const runId = sanitizeVerificationRunId(input.runId);
    let opened = false;
    let browserConnected = false;
    let leaseAcquired = false;
    const leaseOwner = `browser:${sessionId}`;
    const overall = Number.isFinite(input.timeout_ms)
      ? Math.min(Math.max(input.timeout_ms ?? 60_000, 1000), 90_000)
      : 60_000;
    try {
      if (this.options.sandboxClient) {
        await this.options.sandboxClient.acquireBrowser(leaseOwner);
        leaseAcquired = true;
      }
      await this.engine.open({
        sessionId,
        runId,
        dataDir: this.options.dataDir,
        cdpUrl,
        ...(this.options.cdpToken ? { cdpToken: this.options.cdpToken } : {}),
        onConnected: () => {
          browserConnected = true;
        },
      });
      opened = true;
      browserConnected = true;
      return await this.engine.verifyArtifact(sessionId, {
        ...input,
        runId,
        timeout_ms: overall,
      });
    } catch (err) {
      const message =
        err instanceof Error && err.message ? err.message : 'browser verification failed.';
      if (!opened && !browserConnected) {
        return unavailable(message);
      }
      return {
        ok: false,
        verifiable: true,
        url: '',
        title: '',
        console_errors: [],
        page_errors: [`Browser verification failed: ${message}`],
        failed_requests: [],
        screenshots: [],
        findings: [],
      };
    } finally {
      await this.engine.close(sessionId).catch(() => undefined);
      if (leaseAcquired) {
        await this.options.sandboxClient?.releaseBrowser(leaseOwner).catch(() => undefined);
      }
    }
  }

  private async runTransientVerification(input: {
    readonly runId: string;
    readonly capability: 'html' | 'bundle';
    readonly invoke: (sessionId: string) => Promise<BrowserHtmlEngineVerification>;
  }): Promise<BrowserHtmlVerificationResult> {
    const unavailable = (reason: string): BrowserHtmlVerificationResult => ({
      ok: false,
      verifiable: false,
      errors: [`Browser verification unavailable: ${reason}`],
      warnings: [],
      smoke_tested_in_browser: false,
    });
    if (this.options.browserEnabled === false) {
      return unavailable('browser verification is disabled (AILORA_BROWSER_ENABLED=false).');
    }
    const cdpUrl = this.options.cdpUrl?.trim() ?? '';
    if (!cdpUrl) {
      return unavailable('managed browser sidecar CDP URL is not configured.');
    }
    const sessionId = `verify_${randomUUID().slice(0, 12)}`;
    const runId = sanitizeVerificationRunId(input.runId);
    let opened = false;
    let browserConnected = false;
    let leaseAcquired = false;
    const leaseOwner = `browser:${sessionId}`;
    try {
      if (this.options.sandboxClient) {
        await this.options.sandboxClient.acquireBrowser(leaseOwner);
        leaseAcquired = true;
      }
      await this.engine.open({
        sessionId,
        runId,
        dataDir: this.options.dataDir,
        cdpUrl,
        ...(this.options.cdpToken ? { cdpToken: this.options.cdpToken } : {}),
        onConnected: () => {
          browserConnected = true;
        },
      });
      opened = true;
      browserConnected = true;
      const result = await input.invoke(sessionId);
      const parsed = BrowserHtmlVerificationResultSchema.safeParse({
        ok: result.ok && result.errors.length === 0,
        verifiable: true,
        errors: [...result.errors],
        warnings: [...result.warnings],
        smoke_tested_in_browser: true,
        interactive_count: result.interactive_count,
      });
      if (!parsed.success) {
        return {
          ok: false,
          verifiable: true,
          errors: ['Browser verification failed: invalid result returned by the browser engine.'],
          warnings: [],
          smoke_tested_in_browser: true,
        };
      }
      return parsed.data;
    } catch (err) {
      const message =
        err instanceof Error && err.message ? err.message : 'browser verification failed.';
      if (!opened && !browserConnected) {
        // The sidecar/CDP endpoint could not be reached at all; callers may use the static floor.
        return unavailable(message);
      }
      // The browser did start: a crash, timeout or verification exception is a real failure,
      // never a reason to treat the app as statically passing.
      return {
        ok: false,
        verifiable: true,
        errors: [`Browser verification failed: ${message}`],
        warnings: [],
        smoke_tested_in_browser: true,
      };
    } finally {
      await this.engine.close(sessionId).catch(() => undefined);
      if (leaseAcquired) {
        await this.options.sandboxClient?.releaseBrowser(leaseOwner).catch(() => undefined);
      }
    }
  }

  /**
   * Verifies self-contained micro-app HTML inside the managed browser sidecar over CDP.
   * Uses a transient engine session (no persisted `browser_sessions` row, no live card,
   * no network navigation and no approval) and fails closed when no browser is available.
   */
  async verifyHtml(input: BrowserHtmlVerificationInput): Promise<BrowserHtmlVerificationResult> {
    if (typeof this.engine.verifyHtml !== 'function') {
      return {
        ok: false,
        verifiable: false,
        errors: [
          'Browser verification unavailable: managed browser engine does not support HTML verification.',
        ],
        warnings: [],
        smoke_tested_in_browser: false,
      };
    }
    return this.runTransientVerification({
      runId: input.runId,
      capability: 'html',
      invoke: (sessionId) => this.engine.verifyHtml!(sessionId, input.html),
    });
  }

  /**
   * Verifies an app bundle (multi-file ESM/WASM/Worker) through route interception in the
   * managed browser; no core filesystem path or main-app origin is exposed to the sidecar.
   */
  async verifyBundle(
    input: BrowserBundleVerificationInput,
  ): Promise<BrowserHtmlVerificationResult> {
    if (typeof this.engine.verifyBundle !== 'function') {
      return {
        ok: false,
        verifiable: false,
        errors: [
          'Browser verification unavailable: managed browser engine does not support bundle verification.',
        ],
        warnings: [],
        smoke_tested_in_browser: false,
      };
    }
    return this.runTransientVerification({
      runId: input.runId,
      capability: 'bundle',
      invoke: (sessionId) => this.engine.verifyBundle!(sessionId, input),
    });
  }

  private getRow(sessionId: string): BrowserSessionRow | null {
    const row = this.options.db
      .prepare('SELECT * FROM browser_sessions WHERE id = ?')
      .get(sessionId) as BrowserSessionRow | undefined;
    return row ?? null;
  }

  private requireRow(sessionId: string): BrowserSessionRow {
    const row = this.getRow(sessionId);
    if (!row) throw new AiloraError('ERR_NOT_FOUND', `Browser session "${sessionId}" not found`);
    return row;
  }

  getSession(sessionId: string): BrowserSessionRecord | null {
    const row = this.getRow(sessionId);
    return row ? rowToSession(row) : null;
  }

  listSessions(activeOnly = false): readonly BrowserSessionRecord[] {
    const rows = (activeOnly
      ? this.options.db
          .prepare(
            "SELECT * FROM browser_sessions WHERE state != 'closed' ORDER BY updated_at DESC",
          )
          .all()
      : this.options.db
          .prepare('SELECT * FROM browser_sessions ORDER BY updated_at DESC LIMIT 200')
          .all()) as unknown as BrowserSessionRow[];
    return rows.map(rowToSession);
  }

  listEvents(sessionId: string, limit = 100): readonly Record<string, unknown>[] {
    this.requireRow(sessionId);
    return this.options.db
      .prepare(
        `SELECT * FROM browser_session_events WHERE session_id = ?
         ORDER BY rowid DESC LIMIT ?`,
      )
      .all(sessionId, Math.min(Math.max(limit, 1), 500)) as unknown as Record<string, unknown>[];
  }

  private recordEvent(
    sessionId: string,
    actor: 'agent' | 'user' | 'system',
    action: string,
    url: string | null,
    ok: boolean,
    detail: Record<string, unknown>,
    nowIso: string,
  ): void {
    this.options.db
      .prepare(
        `INSERT INTO browser_session_events (id, session_id, actor, action, url, ok, detail_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `bev_${randomUUID().slice(0, 12)}`,
        sessionId,
        actor,
        action,
        url,
        ok ? 1 : 0,
        JSON.stringify(detail),
        nowIso,
      );
  }

  private emitUpdate(
    row: BrowserSessionRow,
    action: string,
    detail: Record<string, unknown> = {},
    nowIso = new Date(this.nowMs()).toISOString(),
  ): BrowserSessionRecord {
    const session = rowToSession(row);
    appendEventLog(this.options.db, {
      eventType: 'browser.session.updated',
      entityType: 'browser_session',
      entityId: session.id,
      payload: {
        session_id: session.id,
        run_id: session.run_id,
        thread_id: session.thread_id,
        provider: session.provider,
        state: session.state,
        pause_reason: session.pause_reason,
        url: session.url,
        title: session.title,
        site: session.site,
        card_id: session.card_id,
        card_message_id: session.card_message_id,
        action,
        ...detail,
      },
      createdAt: nowIso,
    });
    this.options.liveCards?.update({
      session,
      cardId: session.card_id,
      messageId: session.card_message_id,
    });
    return session;
  }

  private updateSessionRow(
    sessionId: string,
    fields: Partial<{
      state: BrowserSessionRecord['state'];
      pause_reason: string | null;
      url: string;
      title: string;
      site: string;
      control_actor: 'agent' | 'user';
      card_id: string | null;
      card_message_id: string | null;
      last_screenshot_path: string | null;
      last_snapshot_json: string;
      last_action_json: string;
      lease_owner: string | null;
      ended_at: string | null;
      end_reason: string | null;
    }>,
    nowIso: string,
  ): BrowserSessionRow {
    const sets: string[] = ['last_activity_at = ?', 'updated_at = ?'];
    const values: Array<string | number | null> = [nowIso, nowIso];
    for (const [key, value] of Object.entries(fields)) {
      sets.push(`${key} = ?`);
      values.push(value ?? null);
    }
    values.push(sessionId);
    withImmediateTx(this.options.db, () => {
      this.options.db
        .prepare(`UPDATE browser_sessions SET ${sets.join(', ')} WHERE id = ?`)
        .run(...values);
    });
    return this.requireRow(sessionId);
  }

  /**
   * ADR-0040 Phase 1: only a root worker Run may project a user-visible live browser card.
   * Legacy child runs and verifier runs keep sessions internal; direct user sessions
   * without a Run id remain card-eligible.
   */
  private liveCardAllowedForRun(runId: string | null | undefined): boolean {
    if (!runId) return true;
    const row = this.options.db
      .prepare('SELECT parent_run_id, agent_role FROM runs WHERE id = ?')
      .get(runId) as { parent_run_id: string | null; agent_role: string | null } | undefined;
    if (!row) return false;
    return row.parent_run_id === null && (row.agent_role ?? 'worker') === 'worker';
  }

  async openSession(input: BrowserSessionOpenInput): Promise<BrowserSessionRecord> {
    const policy = this.options.connectorPolicy.assertNotDenied('browser');
    if (this.options.browserEnabled === false) {
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        'Managed browser is disabled (AILORA_BROWSER_ENABLED=false)',
      );
    }
    const provider: BrowserProvider =
      input.provider ?? this.options.defaultProvider ?? 'server-headless';
    const nowMs = this.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const tabId = input.tabId ?? null;
    let origin = '';
    if (provider === 'extension-tab') {
      if (!tabId) {
        throw new AiloraError('ERR_VALIDATION', 'extension-tab sessions require a granted tab_id');
      }
      const grant = this.bridge.listActiveGrants().find((g) => g.tab_id === tabId);
      if (!grant) {
        throw new AiloraError(
          'ERR_BROWSER_BRIDGE_UNAVAILABLE',
          `Tab "${tabId}" has not been granted by the browser extension`,
        );
      }
      origin = grant.origin;
    }
    const allowedDomains = (input.allowedDomains ?? [])
      .map((entry) => normalizeAllowedOrigin(entry))
      .filter((entry): entry is string => entry !== null);
    if (provider !== 'extension-tab' && allowedDomains.length === 0 && input.url) {
      const initialOrigin = originFromUrl(input.url);
      if (initialOrigin) allowedDomains.push(initialOrigin);
    }
    if (provider === 'extension-tab' && origin) {
      const normalizedOrigin = normalizeAllowedOrigin(origin);
      if (normalizedOrigin && !allowedDomains.includes(normalizedOrigin)) {
        allowedDomains.push(normalizedOrigin);
      }
    }
    const sessionId = `brs_${randomUUID().slice(0, 12)}`;
    const leaseOwner = `browser:${sessionId}`;
    this.options.db
      .prepare(
        `INSERT INTO browser_sessions (
           id, run_id, thread_id, provider, state, pause_reason, url, title, site,
           allowed_domains_json, profile_key, control_actor, tab_id, lease_owner, card_id, card_message_id,
           last_screenshot_path, last_snapshot_json, last_action_json,
           created_at, last_activity_at, ended_at, end_reason, updated_at
         ) VALUES (?, ?, ?, ?, 'starting', NULL, 'about:blank', ?, ?, ?, ?, 'agent', ?, ?, NULL, NULL, NULL, '{}', '{}', ?, ?, NULL, NULL, ?)`,
      )
      .run(
        sessionId,
        input.runId,
        input.threadId ?? null,
        provider,
        provider === 'extension-tab' ? origin : '',
        provider === 'extension-tab' ? siteFromUrl(origin) : '',
        JSON.stringify(allowedDomains),
        input.profileKey ?? null,
        tabId,
        leaseOwner,
        nowIso,
        nowIso,
        nowIso,
      );
    this.recordEvent(sessionId, 'system', 'open', null, true, { provider }, nowIso);

    try {
      if (provider !== 'extension-tab') {
        if (this.options.sandboxClient) {
          await this.options.sandboxClient.acquireBrowser(leaseOwner);
        }
        await this.engine.open({
          sessionId,
          runId: input.runId,
          dataDir: this.options.dataDir,
          cdpUrl: this.options.cdpUrl ?? '',
          ...(this.options.cdpToken ? { cdpToken: this.options.cdpToken } : {}),
          ...(input.profileKey ? { profileKey: input.profileKey } : {}),
          ...(allowedDomains.length > 0 ? { allowedDomains } : {}),
          onDownload: (download) => {
            const dlIso = new Date(this.nowMs()).toISOString();
            this.recordEvent(
              sessionId,
              'agent',
              'download',
              this.getRow(sessionId)?.url ?? null,
              true,
              { ...download },
              dlIso,
            );
          },
        });
      }
      let row = this.updateSessionRow(
        sessionId,
        {
          state: 'agent_control',
          ...(provider === 'extension-tab' ? { title: origin, site: siteFromUrl(origin) } : {}),
        },
        nowIso,
      );
      if (input.threadId && this.options.liveCards && this.liveCardAllowedForRun(input.runId)) {
        const created = this.options.liveCards.create({
          session: rowToSession(row),
          threadId: input.threadId,
        });
        row = this.updateSessionRow(
          sessionId,
          { card_id: created.cardId, card_message_id: created.messageId },
          nowIso,
        );
      }
      const session = this.emitUpdate(row, 'open', { provider, policy }, nowIso);
      if (input.url) {
        const navResult = await this.performAction({
          session_id: sessionId,
          action: 'navigate',
          url: input.url,
        });
        return navResult.session;
      }
      return session;
    } catch (err) {
      const failIso = new Date(this.nowMs()).toISOString();
      const reason = err instanceof Error ? err.message.slice(0, 240) : 'open failed';
      this.updateSessionRow(
        sessionId,
        {
          state: 'closed',
          lease_owner: null,
          ended_at: failIso,
          end_reason: 'open_failed',
          last_action_json: JSON.stringify({ error: reason }),
        },
        failIso,
      );
      this.recordEvent(sessionId, 'system', 'open_failed', null, false, { error: reason }, failIso);
      if (provider !== 'extension-tab') {
        await this.engine.close(sessionId).catch(() => undefined);
        if (this.options.sandboxClient) {
          await this.options.sandboxClient.releaseBrowser(leaseOwner).catch(() => undefined);
        }
      }
      throw err;
    }
  }

  private assertUrlAllowed(session: BrowserSessionRow, rawUrl: string): string {
    if (isPrivateOrLocalUrl(rawUrl)) {
      throw new AiloraError(
        'ERR_SSRF_BLOCKED',
        'Browser navigation to private/local URLs is blocked',
      );
    }
    const url = new URL(rawUrl);
    const origin = originFromUrl(url.toString());
    const allowed = parseStringArray(session.allowed_domains_json);
    if (!origin || !originMatchesAllowedDomains(url.toString(), allowed)) {
      throw new AiloraError(
        'ERR_SSRF_BLOCKED',
        `Browser navigation to "${origin ?? url.hostname.toLowerCase()}" is outside allowed_domains`,
        { details: { origin, allowed_domains: allowed } },
      );
    }
    return url.toString();
  }

  private applySnapshot(
    sessionId: string,
    snapshot: BrowserSnapshot,
    nowIso: string,
    options?: {
      readonly pauseOnLogin?: boolean | undefined;
      readonly clearLoginPause?: boolean | undefined;
    },
  ): { row: BrowserSessionRow; pausedReason: string | null } {
    const redactedSnapshot = this.redactSessionSnapshot(sessionId, snapshot);
    if (
      redactedSnapshot.url &&
      redactedSnapshot.url !== 'about:blank' &&
      isPrivateOrLocalUrl(redactedSnapshot.url)
    ) {
      throw new AiloraError(
        'ERR_SSRF_BLOCKED',
        'Browser snapshot URL resolved to a private/local address',
        { details: { url: redactedSnapshot.url } },
      );
    }
    const safeSnapshot = ensureUntrustedText(redactedSnapshot);
    const row = this.requireRow(sessionId);
    let pauseReason: string | null = null;
    let state = row.state;
    if (safeSnapshot.has_captcha) {
      state = 'paused';
      pauseReason = 'captcha';
    } else if (safeSnapshot.is_login_page && options?.pauseOnLogin !== false) {
      state = 'paused';
      pauseReason = 'login';
    } else if (options?.clearLoginPause && row.state === 'paused' && row.pause_reason === 'login') {
      state = 'agent_control';
      pauseReason = null;
    }
    const updated = this.updateSessionRow(
      sessionId,
      {
        state,
        pause_reason: pauseReason,
        url: safeSnapshot.url,
        title: safeSnapshot.title,
        site: siteFromUrl(safeSnapshot.url) || row.site,
        last_snapshot_json: JSON.stringify(safeSnapshot),
      },
      nowIso,
    );
    return { row: updated, pausedReason: pauseReason };
  }

  private async verifyActionApproval(
    session: BrowserSessionRow,
    input: BrowserActionRequest,
    action: 'click' | 'type',
    policy: 'allow' | 'ask' | 'deny',
    actor: 'agent' | 'user',
  ): Promise<void> {
    if (policy === 'deny') {
      throw new AiloraError('ERR_APPROVAL_DENIED', 'Browser connector is denied by policy');
    }
    const snapshot = parseSnapshot(session.last_snapshot_json);
    const intent = classifyBrowserActionIntent({
      action,
      selector: input.selector,
      text: input.text,
      url: session.url,
      snapshot,
    });
    const runId = session.run_id ?? 'browser';
    const destination = siteFromUrl(session.url) || session.site || 'browser';
    const approvalPolicy = loadApprovalPolicy(this.options.db);
    const authorizer = new ActionAuthorizer({
      approvalGate: this.options.approvalGate,
      preapprovalStore: this.preapprovalStore,
    });
    const nowMs = this.nowMs();

    if (intent === 'payment') {
      if (approvalPolicy.payment_and_delete !== 'always_once') {
        throw new AiloraError(
          'ERR_APPROVAL_HIGH_RISK_SCOPE',
          'Payment and delete red lines cannot be weakened',
        );
      }
      const merchant = snapshot?.payment_merchant ?? destination;
      const pre = this.preapprovalStore.assertPaymentPreapproval({
        connector: 'browser',
        destination,
        use_case: 'browser_purchase',
        merchant,
        ...(snapshot?.payment_amount_usd !== undefined
          ? { amountUsd: snapshot.payment_amount_usd }
          : {}),
        ...(input.preapproval_id ? { preapprovalId: input.preapproval_id } : {}),
        nowMs,
      });
      const amountText =
        snapshot?.payment_amount_usd !== undefined ? ` $${snapshot.payment_amount_usd}` : '';
      const spendFacts = normalizeSpendFacts(
        {
          ...(snapshot?.payment_amount_usd !== undefined
            ? { amount: snapshot.payment_amount_usd, currency: 'USD' }
            : {}),
          target: merchant,
        },
        destination,
      );
      const spendContext: SpendPaymentContext = {
        connector: 'browser',
        destination,
        use_case: 'browser_purchase',
        impact_summary: `确认支付${amountText}给 ${merchant}`,
      };
      const spendStore = new CheckpointStore(this.options.approvalGate.getDatabase());
      const spendResolution = spendStore.resolveSpendAction({
        runId,
        facts: spendFacts,
        expectedTuple: {
          connector: 'browser',
          destination,
          use_case: 'browser_purchase',
        },
        nowMs,
      });
      if (spendResolution.status === 'missing') {
        throw spendCheckpointRequiredError({ facts: spendFacts, context: spendContext });
      }
      if (spendResolution.status === 'payment_expired') {
        throw spendPaymentExpiredError({ resolution: spendResolution, context: spendContext });
      }
      if (spendResolution.status === 'payment_pending') {
        throw new AiloraError(
          'ERR_APPROVAL_REQUIRED',
          'Payment confirmation for this spend checkpoint is still pending',
          {
            details: {
              approval_pending: true,
              existing_approval_id: spendResolution.approvalId,
              approval_request: {
                ...spendResolution.paymentRequest,
                allowed_scopes: ['once'],
              },
            },
          },
        );
      }
      if (spendResolution.status === 'approved_with_payment') {
        if (input.approval_id && input.approval_id !== spendResolution.approvalId) {
          throw new AiloraError(
            'ERR_APPROVAL_MISMATCH',
            'The supplied approval id is not bound to this spend checkpoint',
          );
        }
        withImmediateTx(this.options.db, () => {
          this.options.approvalGate.verifyAndConsumeGrant(spendResolution.approvalId, {
            connector: 'browser',
            destination,
            use_case: 'browser_purchase',
            run_id: runId,
            risk_tier: 'high',
            actor: 'orchestrator:browser-session-manager',
            nowMs,
          });
          spendStore.markConsumed(spendResolution.checkpoint.id, {
            actor: 'orchestrator:browser-session-manager',
            approvalId: spendResolution.approvalId,
            nowMs,
          });
        });
        return;
      }
      const spendCheckpointId =
        spendResolution.status === 'approved_spend_only'
          ? spendResolution.checkpoint.id
          : undefined;
      const activeApproval = input.approval_id
        ? this.options.approvalGate.getById(input.approval_id)
        : this.options.approvalGate.findActiveApprovalForRun({
            connector: 'browser',
            destination,
            use_case: 'browser_purchase',
            run_id: runId,
            risk_tier: 'high',
            nowMs,
          });
      if (!activeApproval || !input.approval_id) {
        // Either no approval has been decided yet, or the caller supplied only a
        // pre-approval envelope; in both cases a fresh per-action once card is required.
        if (!activeApproval) {
          throw new AiloraError(
            'ERR_APPROVAL_REQUIRED',
            'Fresh once payment confirmation is required at checkout',
            {
              details: {
                fresh_payment_confirmation_required: true,
                preapproval_id: pre.preapproval.id,
                use_case: 'browser_purchase',
                merchant,
                ...(spendCheckpointId ? { spend_checkpoint_id: spendCheckpointId } : {}),
                approval_request: {
                  connector: 'browser',
                  destination,
                  use_case: 'browser_purchase',
                  impact_summary: `确认支付${amountText}给 ${merchant}`,
                  risk_tier: 'high',
                  allowed_scopes: ['once'],
                },
              },
            },
          );
        }
      }
      const approvalId = input.approval_id ?? activeApproval!.id;
      const approval = this.options.approvalGate.getById(approvalId);
      if (!approval) {
        throw new AiloraError('ERR_APPROVAL_REQUIRED', 'Payment approval not found');
      }
      if (approval.scope !== 'once' || approval.risk_tier !== 'high') {
        throw new AiloraError(
          'ERR_APPROVAL_HIGH_RISK_SCOPE',
          'Payments require a fresh high-risk once confirmation only',
        );
      }
      const decidedAt = Date.parse(approval.decided_at ?? approval.created_at);
      if (!Number.isFinite(decidedAt) || nowMs - decidedAt > 15 * 60 * 1000) {
        throw new AiloraError(
          'ERR_APPROVAL_EXPIRED',
          'Payment confirmation must be fresh (within 15 minutes)',
        );
      }
      const consumeApproval = (): void => {
        this.options.approvalGate.verifyAndConsumeGrant(approvalId, {
          connector: 'browser',
          destination,
          use_case: 'browser_purchase',
          run_id: runId,
          risk_tier: 'high',
          actor: 'orchestrator:browser-session-manager',
          nowMs,
        });
      };
      if (spendCheckpointId) {
        withImmediateTx(this.options.db, () => {
          consumeApproval();
          spendStore.markConsumed(spendCheckpointId, {
            actor: 'orchestrator:browser-session-manager',
            approvalId,
            nowMs,
          });
        });
      } else {
        consumeApproval();
      }
      return;
    }

    // Human direct actions (browser UI / takeover) are the user's own decision once the
    // payment red line above has been checked; only agent actions need approval gating.
    if (actor !== 'agent') return;

    if (intent === 'send' || intent === 'delete') {
      if (intent === 'send' && approvalPolicy.external_message !== 'always_ask') {
        throw new AiloraError(
          'ERR_APPROVAL_HIGH_RISK_SCOPE',
          'External send red lines cannot be weakened',
        );
      }
      if (intent === 'delete' && approvalPolicy.payment_and_delete !== 'always_once') {
        throw new AiloraError(
          'ERR_APPROVAL_HIGH_RISK_SCOPE',
          'Payment and delete red lines cannot be weakened',
        );
      }
      const redLineUseCase = intent === 'send' ? 'browser_send' : 'browser_delete';
      authorizer.authorize({
        connector: 'browser',
        destination,
        use_case: redLineUseCase,
        run_id: runId,
        ...(input.approval_id ? { approval_id: input.approval_id } : {}),
        ...(input.routine_id ? { routine_id: input.routine_id } : {}),
        ...(input.permission_mode ? { permission_mode: input.permission_mode } : {}),
        risk_tier: 'high',
        impact_summary:
          intent === 'send'
            ? `在 ${destination} 发送或发布内容，需要你本次确认`
            : `在 ${destination} 执行删除操作，需要你本次确认`,
        actor: 'orchestrator:browser-session-manager',
        nowMs,
      });
      return;
    }

    // Benign click/type: allow policy is default-allowed; ask policy accepts a session grant
    // for the exact run + site + action class or falls through to per-action approval.
    if (policy === 'allow') return;
    const sessionGrant = this.sessionGrantStore.useActive({
      runId,
      site: destination,
      actionClass: action,
      actor: 'orchestrator:browser-session-manager',
      nowMs,
    });
    if (sessionGrant) return;
    authorizer.authorize({
      connector: 'browser',
      destination,
      use_case: `browser_${action}`,
      run_id: runId,
      ...(input.approval_id ? { approval_id: input.approval_id } : {}),
      ...(input.routine_id ? { routine_id: input.routine_id } : {}),
      ...(input.permission_mode ? { permission_mode: input.permission_mode } : {}),
      risk_tier: 'medium',
      impact_summary: `在 ${destination} 执行浏览器操作：${
        {
          click: '点击',
          type: '输入',
        }[action]
      }`,
      actor: 'orchestrator:browser-session-manager',
      nowMs,
    });
  }

  private looksLikePaymentUrl(rawUrl: string): boolean {
    return looksLikePaymentPath(rawUrl);
  }

  private saveScreenshot(session: BrowserSessionRow, data: Buffer, nowIso: string): string {
    const runSegment = (session.run_id ?? 'browser').replace(/[^a-zA-Z0-9_-]/g, '');
    const relPath = `tasks/${runSegment}/browser/${session.id}.png`;
    const fullPath = join(
      this.options.dataDir,
      'tasks',
      runSegment,
      'browser',
      `${session.id}.png`,
    );
    mkdirSync(join(this.options.dataDir, 'tasks', runSegment, 'browser'), { recursive: true });
    writeFileSync(fullPath, data);
    this.updateSessionRow(session.id, { last_screenshot_path: relPath }, nowIso);
    return relPath;
  }

  private async performManagedAction(
    session: BrowserSessionRow,
    input: BrowserActionRequest,
    nowIso: string,
  ): Promise<{
    result: BrowserActionResult;
    pauseReason?: string | null;
  }> {
    const sessionId = session.id;
    let snapshot: BrowserSnapshot | null = null;
    let extra: Partial<BrowserActionResult> = {};
    switch (input.action) {
      case 'navigate': {
        if (!input.url) throw new AiloraError('ERR_VALIDATION', 'navigate requires url');
        const safeUrl = this.assertUrlAllowed(session, input.url);
        try {
          const nav = await this.engine.navigate(sessionId, safeUrl);
          if (nav.url && nav.url !== 'about:blank') {
            this.assertUrlAllowed(session, nav.url);
          }
          snapshot = nav.snapshot;
          extra = { url: nav.url, title: nav.title };
        } catch (err) {
          if (err instanceof AiloraError && err.code === 'ERR_SSRF_BLOCKED') {
            const blocked = this.updateSessionRow(
              sessionId,
              { state: 'paused', pause_reason: 'navigation_blocked' },
              nowIso,
            );
            this.recordEvent(
              sessionId,
              'agent',
              'navigate',
              safeUrl,
              false,
              { blocked: true, error: err.message },
              nowIso,
            );
            const updated = this.emitUpdate(
              blocked,
              'navigation_blocked',
              { pause_reason: 'navigation_blocked' },
              nowIso,
            );
            return {
              result: {
                ok: false,
                session: updated,
                needs_takeover: true,
                reason: 'navigation_blocked',
                error: err.message,
              },
              pauseReason: 'navigation_blocked',
            };
          }
          if (err instanceof AiloraError && err.code === 'ERR_CONNECTOR_RATE_LIMITED') {
            const stopped = this.updateSessionRow(
              sessionId,
              { state: 'paused', pause_reason: 'rate_limited' },
              nowIso,
            );
            this.recordEvent(
              sessionId,
              'agent',
              'navigate',
              safeUrl,
              false,
              { hard_stop: true, reason: 'rate_limited' },
              nowIso,
            );
            const updated = this.emitUpdate(stopped, 'rate_limited', { hard_stop: true }, nowIso);
            return {
              result: {
                ok: false,
                session: updated,
                hard_stop: true,
                reason: 'rate_limited',
                error: err.message,
              },
              pauseReason: 'rate_limited',
            };
          }
          throw err;
        }
        break;
      }
      case 'snapshot':
        snapshot = await this.engine.snapshot(sessionId);
        break;
      case 'click': {
        if (!input.selector) throw new AiloraError('ERR_VALIDATION', 'click requires selector');
        snapshot = await this.engine.click(sessionId, input.selector);
        break;
      }
      case 'type':
        snapshot = await this.engine.type(sessionId, input.text ?? '', input.selector);
        break;
      case 'scroll':
        snapshot = await this.engine.scroll(sessionId, input.direction ?? 'down');
        break;
      case 'screenshot': {
        const shot = await this.engine.screenshot(sessionId);
        const relPath = this.saveScreenshot(session, shot.data, nowIso);
        const current = this.requireRow(sessionId);
        const updated = this.emitUpdate(
          current,
          'screenshot',
          { screenshot_path: relPath },
          nowIso,
        );
        return {
          result: {
            ok: true,
            session: updated,
            screenshot_path: relPath,
            screenshot_b64: shot.data.toString('base64'),
          },
        };
      }
      default:
        throw new AiloraError('ERR_VALIDATION', `Unsupported browser action "${input.action}"`);
    }

    const applied = this.applySnapshot(sessionId, snapshot, nowIso);
    const safeSnapshot =
      parseSnapshot(applied.row.last_snapshot_json) ??
      this.redactSessionSnapshot(sessionId, snapshot);
    const updated = this.emitUpdate(
      applied.row,
      input.action,
      {
        ...(extra.url ? { url: safeSnapshot.url } : {}),
        ...(applied.pausedReason ? { pause_reason: applied.pausedReason } : {}),
      },
      nowIso,
    );
    return {
      result: {
        ok: true,
        session: updated,
        url: safeSnapshot.url,
        title: safeSnapshot.title,
        text: safeSnapshot.text,
        ...(applied.pausedReason ? { needs_takeover: true, reason: applied.pausedReason } : {}),
      },
      pauseReason: applied.pausedReason,
    };
  }

  private recordFootprint(session: BrowserSessionRow, reason: string, nowIso: string): void {
    if (!session.run_id) return;
    const runRow = this.options.db
      .prepare('SELECT id FROM runs WHERE id = ?')
      .get(session.run_id) as { id: string } | undefined;
    if (!runRow) return;
    const maxRow = this.options.db
      .prepare('SELECT COALESCE(MAX(step_index), -1) AS max_idx FROM run_steps WHERE run_id = ?')
      .get(session.run_id) as { max_idx: number };
    const events = this.options.db
      .prepare('SELECT COUNT(*) AS cnt FROM browser_session_events WHERE session_id = ?')
      .get(session.id) as { cnt: number };
    const detail = projectModelText(
      [
        `结束了网页会话 **${session.title || session.url}**（${session.site || session.url}）。`,
        session.last_screenshot_path ? `最近截图：\`${session.last_screenshot_path}\`` : '',
        `操作记录 ${events.cnt} 条 · 结束原因：${reason}`,
      ]
        .filter(Boolean)
        .join('\n'),
      { stripXmlTags: true },
    );
    try {
      this.options.db
        .prepare(
          `INSERT OR IGNORE INTO run_steps (
             id, run_id, step_index, name, capability, status, idempotency_key,
             started_at, finished_at, detail_md, meta_json, tool_name
           ) VALUES (?, ?, ?, ?, 'worker.browser', 'succeeded', ?, ?, ?, ?, ?, 'browser')`,
        )
        .run(
          `rstep_${randomUUID().slice(0, 12)}`,
          session.run_id,
          maxRow.max_idx + 1,
          projectModelText(`浏览结束：${session.title || session.site || '网页会话'}`, {
            stripXmlTags: true,
          }).slice(0, 120),
          `browser_close:${session.id}`,
          session.created_at,
          nowIso,
          detail,
          JSON.stringify({
            session_id: session.id,
            url: session.url,
            site: session.site,
            end_reason: reason,
          }),
        );
    } catch {
      // Footprint projection is best-effort; session close must still succeed.
    }
  }

  async closeSession(
    sessionId: string,
    reason = 'user_stopped',
    actor: 'agent' | 'user' | 'system' = 'user',
  ): Promise<BrowserSessionRecord> {
    const row = this.requireRow(sessionId);
    if (row.state === 'closed') {
      this.sessionSecrets.delete(sessionId);
      return rowToSession(row);
    }
    const nowIso = new Date(this.nowMs()).toISOString();
    if (row.provider !== 'extension-tab') {
      try {
        await this.engine.close(sessionId);
      } catch {
        // Still mark session closed and release the broker lease idempotently.
      } finally {
        if (this.options.sandboxClient) {
          await this.options.sandboxClient
            .releaseBrowser(`browser:${sessionId}`)
            .catch(() => undefined);
        }
      }
    }
    const closed = this.updateSessionRow(
      sessionId,
      {
        state: 'closed',
        pause_reason: null,
        control_actor: 'agent',
        lease_owner: null,
        ended_at: nowIso,
        end_reason: reason,
      },
      nowIso,
    );
    this.recordEvent(sessionId, actor, 'close', closed.url, true, { reason }, nowIso);
    this.recordFootprint(closed, reason, nowIso);
    appendAuditLog(this.options.db, {
      actor: `browser:${actor}`,
      plane: 'orchestrator',
      action: 'browser.session.closed',
      targetRef: sessionId,
      metadata: { run_id: closed.run_id, reason, site: closed.site },
      timestamp: nowIso,
    });
    const session = this.emitUpdate(closed, 'close', { reason }, nowIso);
    this.sessionSecrets.delete(sessionId);
    return session;
  }

  /**
   * Managed-CDP-only personal vault autofill (ADR-0064). Requires an exact origin match
   * between the request, the stored vault item, and the current top-level page origin;
   * resolves the secret host-side, requires a fresh high-risk once approval, fills through
   * the managed engine and returns no secret material. Extension tabs are rejected here.
   */
  async fillCredential(rawInput: BrowserFillCredentialRequest): Promise<BrowserActionResult> {
    const parsed = BrowserFillCredentialRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new AiloraError('ERR_VALIDATION', 'Invalid credential fill request', {
        details: { issues: parsed.error.issues },
      });
    }
    const input = parsed.data;
    const row = this.requireRow(input.session_id);
    if (row.provider === 'extension-tab') {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Credential autofill is only available in managed browser sessions',
      );
    }
    if (row.state === 'closed') {
      throw new AiloraError('ERR_CONFLICT', `Browser session "${row.id}" is already closed`);
    }
    if (row.pause_reason === 'rate_limited') {
      throw new AiloraError(
        'ERR_CONNECTOR_RATE_LIMITED',
        'Browser session is hard-stopped after rate limiting; close it instead',
        { retryable: false, httpStatus: 429 },
      );
    }
    this.options.connectorPolicy.assertNotDenied('browser');
    if (row.state === 'user_takeover') {
      throw new AiloraError(
        'ERR_BROWSER_TAKEOVER_REQUIRED',
        'The user currently controls this browser session; wait for handback',
      );
    }
    const loginPaused = row.state === 'paused' && row.pause_reason === 'login';
    if (row.state === 'paused' && !loginPaused) {
      throw new AiloraError(
        'ERR_BROWSER_TAKEOVER_REQUIRED',
        `Browser session is waiting for user takeover (${row.pause_reason ?? 'intervention'})`,
      );
    }

    const requestedOrigin = originFromUrl(input.origin);
    if (!requestedOrigin) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Credential autofill origin must be an absolute http(s) origin',
      );
    }
    const item = this.options.db
      .prepare(
        `SELECT id, name, site_url, origin, username, credential_handle
         FROM personal_vault_items WHERE id = ?`,
      )
      .get(input.credential_item_id) as
      | {
          id: string;
          name: string;
          site_url: string;
          origin: string | null;
          username: string;
          credential_handle: string;
        }
      | undefined;
    if (!item) {
      throw new AiloraError(
        'ERR_NOT_FOUND',
        `Personal vault item "${input.credential_item_id}" not found`,
      );
    }
    const itemOrigin = item.origin
      ? normalizeOrigin(item.origin)
      : normalizeOrigin(item.site_url, { assumeHttps: true });
    if (!itemOrigin) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'This personal vault item has no valid site origin to match',
      );
    }
    if (requestedOrigin !== itemOrigin) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Requested credential origin does not match the saved vault item origin',
      );
    }
    const currentOrigin = originFromUrl(row.url);
    if (!currentOrigin || currentOrigin !== itemOrigin) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Current browser page origin does not exactly match the saved credential origin',
      );
    }
    this.assertUrlAllowed(row, row.url);
    if (!this.options.resolveCredentialSecret) {
      throw new AiloraError(
        'ERR_VAULT_LOCKED',
        'Credential autofill requires an unlocked vault credential resolver',
      );
    }
    if (
      typeof this.engine.fillCredential !== 'function' ||
      typeof this.engine.preflightFillCredential !== 'function'
    ) {
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        'Managed browser engine does not support credential autofill preflight',
      );
    }

    const nowMs = this.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const markOriginBlocked = (eventUrl: string | null): BrowserActionResult => {
      const failed = this.updateSessionRow(
        row.id,
        { state: 'paused', pause_reason: 'navigation_blocked' },
        nowIso,
      );
      this.recordEvent(
        row.id,
        'agent',
        'fill_credential',
        eventUrl || row.url,
        false,
        { blocked: true, origin_mismatch: true, credential_id: item.id },
        nowIso,
      );
      const session = this.emitUpdate(
        failed,
        'credential_origin_mismatch',
        { pause_reason: 'navigation_blocked', credential_id: item.id, origin: itemOrigin },
        nowIso,
      );
      return {
        ok: false,
        session,
        needs_takeover: true,
        reason: 'navigation_blocked',
        error: 'Credential autofill stopped because the page origin changed',
      };
    };

    // Preflight (engine session, exact current origin, password field) and host-side vault
    // resolution happen BEFORE consuming the single-use approval so a missing field, locked
    // vault or unavailable engine never burns the user's confirmation.
    try {
      await this.engine.preflightFillCredential(row.id, itemOrigin);
    } catch (err) {
      if (err instanceof AiloraError && err.code === 'ERR_SSRF_BLOCKED') {
        return markOriginBlocked(null);
      }
      if (err instanceof AiloraError) throw err;
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        'Managed browser credential autofill failed',
      );
    }
    let secret: string;
    try {
      secret = this.options.resolveCredentialSecret(item.credential_handle);
    } catch (err) {
      if (err instanceof AiloraError) throw err;
      throw new AiloraError(
        'ERR_VAULT_LOCKED',
        'The personal vault is locked or the credential is unavailable',
      );
    }
    if (!secret) {
      throw new AiloraError('ERR_VAULT_HANDLE_MISSING', 'Stored credential value is empty');
    }
    this.options.registerSecret?.(secret);

    const authorizer = new ActionAuthorizer({
      approvalGate: this.options.approvalGate,
      preapprovalStore: this.preapprovalStore,
    });
    authorizer.authorize({
      connector: 'browser',
      destination: itemOrigin,
      use_case: 'browser_fill_credential',
      run_id: row.run_id ?? 'browser',
      ...(input.approval_id ? { approval_id: input.approval_id } : {}),
      ...(input.routine_id ? { routine_id: input.routine_id } : {}),
      ...(input.permission_mode ? { permission_mode: input.permission_mode } : {}),
      risk_tier: 'high',
      impact_summary: `在 ${item.name}（${itemOrigin}）填充个人凭据，需要你本次确认`,
      actor: 'orchestrator:browser-session-manager',
      nowMs,
    });

    const activeSecrets = this.sessionSecrets.get(row.id) ?? new Set<string>();
    activeSecrets.add(secret);
    this.sessionSecrets.set(row.id, activeSecrets);

    let snapshot: BrowserSnapshot;
    try {
      snapshot = await this.engine.fillCredential(row.id, {
        origin: itemOrigin,
        username: item.username,
        secret,
      });
    } catch (err) {
      if (err instanceof AiloraError && err.code === 'ERR_SSRF_BLOCKED') {
        return markOriginBlocked(null);
      }
      if (err instanceof AiloraError) throw err;
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        'Managed browser credential autofill failed',
      );
    }
    const finalOrigin = originFromUrl(snapshot.url);
    snapshot = redactBrowserSnapshotSecret(snapshot, secret);
    if (!finalOrigin || finalOrigin !== itemOrigin) {
      return markOriginBlocked(snapshot.url || null);
    }
    const applied = this.applySnapshot(row.id, snapshot, nowIso, { clearLoginPause: true });
    const updated = this.emitUpdate(
      applied.row,
      'fill_credential',
      {
        credential_id: item.id,
        origin: itemOrigin,
        ...(applied.pausedReason ? { pause_reason: applied.pausedReason } : {}),
      },
      nowIso,
    );
    this.recordEvent(
      row.id,
      'agent',
      'fill_credential',
      snapshot.url || row.url,
      true,
      { credential_id: item.id, origin: itemOrigin },
      nowIso,
    );
    appendAuditLog(this.options.db, {
      actor: 'browser:agent',
      plane: 'vault',
      action: 'personal_vault.used',
      targetRef: item.id,
      metadata: {
        name: item.name,
        origin: itemOrigin,
        session_id: row.id,
        run_id: row.run_id,
      },
      timestamp: nowIso,
    });
    const safe = parseSnapshot(applied.row.last_snapshot_json) ?? snapshot;
    return {
      ok: true,
      session: updated,
      url: safe.url,
      title: safe.title,
      ...(applied.pausedReason ? { needs_takeover: true, reason: applied.pausedReason } : {}),
    };
  }

  async performAction(
    rawInput: BrowserActionRequest & { readonly actor?: 'agent' | 'user' | undefined },
  ): Promise<BrowserActionResult> {
    const { actor: rawActor, ...actionInput } = rawInput;
    const parsed = BrowserActionRequestSchema.safeParse(actionInput);
    if (!parsed.success) {
      throw new AiloraError('ERR_VALIDATION', 'Invalid browser action payload', {
        details: { issues: parsed.error.issues },
      });
    }
    const input = parsed.data;
    const actor = rawActor ?? 'agent';
    const row = this.requireRow(input.session_id);
    const nowMs = this.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    if (input.action === 'close') {
      const session = await this.closeSession(input.session_id, 'closed_by_action', actor);
      return { ok: true, session };
    }
    if (row.state === 'closed') {
      throw new AiloraError('ERR_CONFLICT', `Browser session "${row.id}" is already closed`);
    }
    if (row.pause_reason === 'rate_limited') {
      throw new AiloraError(
        'ERR_CONNECTOR_RATE_LIMITED',
        'Browser session is hard-stopped after rate limiting; close it instead of bypassing',
        { retryable: false, httpStatus: 429 },
      );
    }
    if (input.action === 'takeover') {
      const updated = this.updateSessionRow(
        row.id,
        { state: 'user_takeover', control_actor: 'user' },
        nowIso,
      );
      this.recordEvent(row.id, actor, 'takeover', updated.url, true, {}, nowIso);
      const session = this.emitUpdate(updated, 'takeover', {}, nowIso);
      return { ok: true, session, needs_takeover: true };
    }
    if (input.action === 'handback') {
      if (row.pause_reason === 'rate_limited') {
        throw new AiloraError(
          'ERR_CONNECTOR_RATE_LIMITED',
          'Browser session is hard-stopped after rate limiting; close it instead of bypassing',
          { retryable: false, httpStatus: 429 },
        );
      }
      if (row.provider === 'extension-tab') {
        const result = await this.bridge.dispatchAction({
          tabId: row.tab_id ?? '',
          action: 'snapshot',
        });
        const snapshot = this.snapshotFromBridgeResult(row, result);
        const applied = this.applySnapshot(row.id, snapshot, nowIso);
        const safeSnapshot =
          parseSnapshot(applied.row.last_snapshot_json) ??
          this.redactSessionSnapshot(row.id, snapshot);
        if (applied.pausedReason) {
          this.recordEvent(
            row.id,
            'user',
            'handback',
            safeSnapshot.url,
            false,
            { reason: applied.pausedReason },
            nowIso,
          );
          const session = this.emitUpdate(
            applied.row,
            'handback',
            { pause_reason: applied.pausedReason },
            nowIso,
          );
          return {
            ok: false,
            session,
            needs_takeover: true,
            reason: applied.pausedReason,
            error: 'Page still needs user takeover after handback',
          };
        }
        const ready = this.updateSessionRow(
          row.id,
          { state: 'agent_control', control_actor: 'agent', pause_reason: null },
          nowIso,
        );
        this.recordEvent(row.id, 'user', 'handback', safeSnapshot.url, true, {}, nowIso);
        const session = this.emitUpdate(ready, 'handback', {}, nowIso);
        const safe = parseSnapshot(ready.last_snapshot_json) ?? safeSnapshot;
        return { ok: true, session, url: safe.url, title: safe.title, text: safe.text };
      }
      const snapshot = await this.engine.handback(row.id);
      const applied = this.applySnapshot(row.id, snapshot, nowIso);
      const safeSnapshot =
        parseSnapshot(applied.row.last_snapshot_json) ??
        this.redactSessionSnapshot(row.id, snapshot);
      if (applied.pausedReason) {
        this.recordEvent(
          row.id,
          'user',
          'handback',
          safeSnapshot.url,
          false,
          { reason: applied.pausedReason },
          nowIso,
        );
        const session = this.emitUpdate(
          applied.row,
          'handback',
          { pause_reason: applied.pausedReason },
          nowIso,
        );
        return {
          ok: false,
          session,
          needs_takeover: true,
          reason: applied.pausedReason,
          error: 'Page still needs user takeover after handback',
        };
      }
      const ready = this.updateSessionRow(
        row.id,
        { state: 'agent_control', control_actor: 'agent', pause_reason: null },
        nowIso,
      );
      this.recordEvent(row.id, 'user', 'handback', safeSnapshot.url, true, {}, nowIso);
      const session = this.emitUpdate(ready, 'handback', {}, nowIso);
      const safe = parseSnapshot(ready.last_snapshot_json) ?? safeSnapshot;
      return { ok: true, session, url: safe.url, title: safe.title, text: safe.text };
    }

    const policy = this.options.connectorPolicy.assertNotDenied('browser');
    if (actor === 'agent' && row.state === 'user_takeover') {
      throw new AiloraError(
        'ERR_BROWSER_TAKEOVER_REQUIRED',
        'The user currently controls this browser session; wait for handback',
      );
    }
    if (row.state === 'paused') {
      if (row.pause_reason === 'rate_limited') {
        throw new AiloraError(
          'ERR_CONNECTOR_RATE_LIMITED',
          'Browser session is hard-stopped after rate limiting; no retry/bypass is permitted',
          { retryable: false, httpStatus: 429 },
        );
      }
      throw new AiloraError(
        'ERR_BROWSER_TAKEOVER_REQUIRED',
        `Browser session is waiting for user takeover (${row.pause_reason ?? 'intervention'})`,
      );
    }
    if (input.action === 'navigate') {
      if (!input.url) throw new AiloraError('ERR_VALIDATION', 'navigate requires url');
      this.assertUrlAllowed(row, input.url);
    }
    if (input.action === 'click' || input.action === 'type') {
      await this.verifyActionApproval(row, input, input.action, policy, actor);
    }
    if (row.provider === 'extension-tab') {
      const result = await this.runExtensionAction(row, input, nowIso);
      return result;
    }
    const { result } = await this.performManagedAction(row, input, nowIso);
    this.recordEvent(
      row.id,
      actor,
      input.action,
      result.session.url,
      result.ok,
      result.error ? { error: result.error } : {},
      nowIso,
    );
    return result;
  }

  private snapshotFromBridgeResult(
    session: BrowserSessionRow,
    raw: Record<string, unknown>,
  ): BrowserSnapshot {
    return {
      url: typeof raw['url'] === 'string' && raw['url'] ? raw['url'] : session.url,
      title: typeof raw['title'] === 'string' ? raw['title'] : session.title,
      text: typeof raw['text'] === 'string' ? raw['text'] : '',
      is_login_page: raw['is_login_page'] === true,
      has_captcha: raw['has_captcha'] === true,
      looks_like_payment: raw['looks_like_payment'] === true,
      ...(typeof raw['payment_merchant'] === 'string'
        ? { payment_merchant: raw['payment_merchant'] }
        : {}),
      ...(typeof raw['payment_amount_usd'] === 'number'
        ? { payment_amount_usd: raw['payment_amount_usd'] }
        : {}),
    };
  }

  private async runExtensionAction(
    session: BrowserSessionRow,
    input: BrowserActionRequest,
    nowIso: string,
  ): Promise<BrowserActionResult> {
    let raw: Record<string, unknown>;
    try {
      raw = await this.bridge.dispatchAction({
        tabId: session.tab_id ?? '',
        action: input.action,
        ...(input.url ? { url: input.url } : {}),
        ...(input.selector ? { selector: input.selector } : {}),
        ...(input.text ? { text: input.text } : {}),
        ...(input.direction ? { direction: input.direction } : {}),
      });
    } catch (err) {
      if (err instanceof AiloraError && err.code === 'ERR_CONNECTOR_RATE_LIMITED') {
        const stopped = this.updateSessionRow(
          session.id,
          { state: 'paused', pause_reason: 'rate_limited' },
          nowIso,
        );
        this.recordEvent(
          session.id,
          'agent',
          input.action,
          session.url,
          false,
          { hard_stop: true },
          nowIso,
        );
        const updated = this.emitUpdate(stopped, 'rate_limited', { hard_stop: true }, nowIso);
        return {
          ok: false,
          session: updated,
          hard_stop: true,
          reason: 'rate_limited',
          error: err.message,
        };
      }
      throw err;
    }
    if (input.action === 'screenshot' && typeof raw['screenshot_b64'] === 'string') {
      const data = Buffer.from(raw['screenshot_b64'], 'base64');
      const relPath = this.saveScreenshot(session, data, nowIso);
      const current = this.requireRow(session.id);
      const updated = this.emitUpdate(current, 'screenshot', { screenshot_path: relPath }, nowIso);
      this.recordEvent(session.id, 'agent', 'screenshot', current.url, true, {}, nowIso);
      return {
        ok: true,
        session: updated,
        screenshot_path: relPath,
        screenshot_b64: raw['screenshot_b64'],
      };
    }
    const snapshot = this.snapshotFromBridgeResult(session, raw);
    const applied = this.applySnapshot(session.id, snapshot, nowIso);
    const safeSnapshot =
      parseSnapshot(applied.row.last_snapshot_json) ??
      this.redactSessionSnapshot(session.id, snapshot);
    const updated = this.emitUpdate(
      applied.row,
      input.action,
      applied.pausedReason ? { pause_reason: applied.pausedReason } : {},
      nowIso,
    );
    this.recordEvent(session.id, 'agent', input.action, safeSnapshot.url, true, {}, nowIso);
    const safe = parseSnapshot(applied.row.last_snapshot_json) ?? safeSnapshot;
    return {
      ok: true,
      session: updated,
      url: safe.url,
      title: safe.title,
      text: safe.text,
      ...(applied.pausedReason ? { needs_takeover: true, reason: applied.pausedReason } : {}),
    };
  }
}
