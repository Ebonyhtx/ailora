import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  BrowserActionRequestSchema,
  BrowserFillCredentialRequestSchema,
  BrowserHtmlVerificationResultSchema,
  BrowserSessionRecordSchema,
  BrowserSiteStateRecordSchema,
  isBlockedIpAddress,
  isInternalEgressHostname,
  normalizeOrigin,
  originFromUrl,
  redactBrowserSnapshotSecret,
  type BrowserActionRequest,
  type BrowserActionResult,
  type BrowserStructuredEffect,
  type BrowserArtifactVerificationInput,
  type BrowserArtifactVerificationResult,
  type BrowserBundleVerificationInput,
  type BrowserFillCredentialRequest,
  type BrowserHtmlVerificationInput,
  type BrowserHtmlVerificationResult,
  type BrowserLiveClientFrame,
  type BrowserProvider,
  type BrowserRuntimeStatus,
  type BrowserSessionOpenInput,
  type BrowserSessionRecord,
  type BrowserSiteStateRecord,
  type BrowserSnapshot,
  type BrowserSessionPort,
  type BrowserTabInfo,
  wrapUntrustedExternalContent,
} from '@ailora/protocol';
import {
  ActionAuthorizer,
  CheckpointStore,
  PreapprovalStore,
  loadApprovalPolicy,
  normalizeSpendFacts,
  spendCheckpointRequiredError,
  spendPaymentExpiredError,
  type ApprovalGate,
  type AuthorizedActionRequest,
  type AuthorizedActionSource,
  type ConnectorPolicyStore,
  type SpendPaymentContext,
} from '../approval/index.js';
import {
  PlaywrightCdpBrowserEngine,
  validateBrowserRequestUrl,
  type BrowserHtmlEngineVerification,
  type BrowserLiveFrameListener,
  type BrowserTargetSpec,
  type ManagedBrowserEngine,
} from '../capabilities/index.js';
import { normalizeBrowserLocale, normalizeBrowserTimezone } from '../config/env.js';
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

const SHARED_TENANT_HOSTING_SUFFIXES = new Set([
  'github.io',
  'gitlab.io',
  'pages.dev',
  'workers.dev',
  'vercel.app',
  'netlify.app',
  'herokuapp.com',
  'appspot.com',
  'web.app',
  'firebaseapp.com',
  'azurewebsites.net',
  'cloudfront.net',
  'amazonaws.com',
  'onrender.com',
  'fly.dev',
  'railway.app',
]);

const MULTI_LABEL_PUBLIC_SUFFIXES = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'gov.uk',
  'com.cn',
  'net.cn',
  'org.cn',
  'gov.cn',
  'edu.cn',
  'com.au',
  'net.au',
  'org.au',
  'co.jp',
  'ne.jp',
  'or.jp',
  'com.hk',
  'com.tw',
  'com.sg',
  'co.kr',
  'com.br',
  'co.in',
  'co.nz',
  'com.mx',
]);

function isIpOrLocalHost(hostname: string): boolean {
  if (!hostname || hostname === 'localhost' || !hostname.includes('.')) return true;
  if (hostname.includes(':')) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)) return true;
  return false;
}

function registrableBaseDomain(hostname: string): string | null {
  const clean = hostname.toLowerCase().replace(/\.$/, '');
  if (isIpOrLocalHost(clean)) return null;
  const parts = clean.split('.').filter(Boolean);
  if (parts.length < 2) return null;
  const lastTwo = parts.slice(-2).join('.');
  if (SHARED_TENANT_HOSTING_SUFFIXES.has(lastTwo)) {
    // Subdomains under multi-tenant hosting suffixes are separate origins (never same site).
    return clean;
  }
  if (MULTI_LABEL_PUBLIC_SUFFIXES.has(lastTwo)) {
    return parts.length >= 3 ? parts.slice(-3).join('.') : null;
  }
  return lastTwo;
}

function isSameBaseDomainOrigin(originA: string, originB: string): boolean {
  try {
    const urlA = new URL(originA);
    const urlB = new URL(originB);
    // Require exact scheme and port parity (never downgrade https -> http or hop ports).
    if (urlA.protocol !== urlB.protocol) return false;
    if (urlA.port !== urlB.port) return false;
    const hostA = urlA.hostname.toLowerCase().replace(/\.$/, '');
    const hostB = urlB.hostname.toLowerCase().replace(/\.$/, '');
    if (hostA === hostB) return true;
    const baseA = registrableBaseDomain(hostA);
    const baseB = registrableBaseDomain(hostB);
    if (!baseA || !baseB) return false;
    return baseA === baseB;
  } catch {
    return false;
  }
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
  /** Host-side Vault callbacks isolated to the `browser` namespace for encrypted site login states (ADR-0065 / ADR-0104). */
  readonly saveBrowserSiteSecret?: ((handle: string, plaintext: string) => void) | undefined;
  readonly loadBrowserSiteSecret?: ((handle: string) => string | null) | undefined;
  readonly deleteBrowserSiteSecret?: ((handle: string) => void) | undefined;
  /** Optional readiness check returning whether `loadBrowserSiteSecret` can currently decrypt saved states (e.g. Vault unlocked). */
  readonly canLoadBrowserSiteSecrets?: (() => boolean) | undefined;
  /** Optional override for DNS-resolved browser URL validation (defaults to validateBrowserRequestUrl in production). */
  readonly validateRequestUrl?: ((url: string) => Promise<void>) | undefined;
  /** Optional browser-only canonical IANA timezone override (`AILORA_BROWSER_TIMEZONE`, ADR-0107). */
  readonly browserTimezone?: string | undefined;
  /** Optional browser-only canonical BCP-47 locale override (`AILORA_BROWSER_LOCALE`, ADR-0107). */
  readonly browserLocale?: string | undefined;
  /** Optional callback triggered immediately after a `browser.bridge.updated` event is logged (ADR-0107). */
  readonly onBridgeUpdated?: ((reason: string) => void) | undefined;
}

/**
 * Non-payment external capabilities a task/routine site grant may pre-authorize for a
 * click/type interaction. Payment-capable effects (`form_submit` / `unsafe_http_method`)
 * are intentionally absent: arbitrary pages have no structural payment marker, so those
 * effects fail closed at the host guard and always require a fresh once confirmation.
 */
const SITE_GRANT_INTERACTION_EFFECTS: readonly BrowserStructuredEffect[] = ['upload', 'download'];

/** All external effects a single click/type attempt may exercise (used for card wording). */
const SITE_ATTEMPT_EFFECTS: readonly BrowserStructuredEffect[] = [
  'form_submit',
  'upload',
  'download',
  'unsafe_http_method',
];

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
    const rawTabs = Array.isArray(obj['tabs']) ? obj['tabs'] : undefined;
    const tabs: BrowserTabInfo[] | undefined = rawTabs
      ? rawTabs
          .filter((item): item is Record<string, unknown> =>
            Boolean(item && typeof item === 'object'),
          )
          .map((item, idx) => ({
            index: typeof item['index'] === 'number' ? item['index'] : idx,
            url: typeof item['url'] === 'string' ? item['url'] : '',
            title: typeof item['title'] === 'string' ? item['title'] : '',
            active: item['active'] === true,
          }))
      : undefined;
    return {
      url: obj['url'],
      title: obj['title'],
      text: typeof obj['text'] === 'string' ? obj['text'] : '',
      ...(typeof obj['aria_snapshot'] === 'string' ? { aria_snapshot: obj['aria_snapshot'] } : {}),
      ...(tabs && tabs.length > 0 ? { tabs } : {}),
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
    const host = u.hostname
      .replace(/^\[|\]$/g, '')
      .toLowerCase()
      .replace(/\.$/, '');
    if (!host) return true;
    if (isIP(host) !== 0) {
      return isBlockedIpAddress(host);
    }
    if (!host.includes('.') || isInternalEgressHostname(host)) {
      return true;
    }
    return false;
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
const MAX_ARIA_SNAPSHOT_UNTRUSTED_CHARS = 24_000;
const MAX_SITE_STORAGE_STATE_BYTES = 512 * 1024;
const SITE_STATE_DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

interface BrowserSiteStateRow {
  id: string;
  origin: string;
  site_label: string;
  vault_handle: string;
  cookie_count: number;
  expires_at: string | null;
  last_used_at: string | null;
  created_at: string;
  updated_at: string;
}

function rowToSiteState(row: BrowserSiteStateRow): BrowserSiteStateRecord {
  return BrowserSiteStateRecordSchema.parse({
    id: row.id,
    origin: row.origin,
    site_label: row.site_label,
    cookie_count: row.cookie_count,
    expires_at: row.expires_at,
    last_used_at: row.last_used_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  });
}

function isIpLiteralHost(host: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':');
}

function isGenericSecondLevelCcTld(bareDomain: string): boolean {
  const labels = bareDomain.split('.');
  return (
    labels.length === 2 &&
    labels[1]!.length === 2 &&
    /^(?:co|com|org|net|gov|edu|ac|ne|or|go|gr|lg|mil)$/.test(labels[0]!)
  );
}

/**
 * RFC 6265 strict cookie applicability check for `targetHost`:
 * - Host-only cookies (no leading `.`) match ONLY exact `targetHost`.
 * - Explicit domain cookies (leading `.`) match `targetHost` or a parent domain of `targetHost`
 *   (NEVER child subdomains like `admin.example.com` when saving `example.com`, and NEVER IP literals
 *   or 2-label ccTLD public suffixes).
 */
function cookieDomainMatchesHost(cookieDomain: string, targetHost: string): boolean {
  const raw = cookieDomain.trim().toLowerCase();
  const normalizedTarget = targetHost.trim().toLowerCase().replace(/^\.+/, '');
  if (!raw || !normalizedTarget) return false;
  if (!raw.startsWith('.')) {
    return raw === normalizedTarget;
  }
  const bare = raw.slice(1);
  if (!bare || bare.startsWith('.')) return false;
  if (bare === normalizedTarget) return true;
  if (isIpLiteralHost(normalizedTarget) || isIpLiteralHost(bare)) return false;
  if (!bare.includes('.') || isGenericSecondLevelCcTld(bare)) return false;
  return normalizedTarget.endsWith(`.${bare}`);
}

function filterStorageStateForOrigin(
  rawState: unknown,
  targetOrigin: string,
): {
  readonly state: { readonly cookies: unknown[]; readonly origins: unknown[] };
  readonly cookieCount: number;
} {
  const parsedOrigin = new URL(targetOrigin);
  const targetHost = parsedOrigin.hostname.toLowerCase();
  const isHttpOnly = parsedOrigin.protocol === 'http:';
  const obj = rawState && typeof rawState === 'object' ? (rawState as Record<string, unknown>) : {};
  const rawCookies = Array.isArray(obj['cookies']) ? obj['cookies'] : [];
  const cookies = rawCookies.filter((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const rec = entry as Record<string, unknown>;
    if (isHttpOnly && rec['secure'] === true) return false;
    const domain = rec['domain'];
    return typeof domain === 'string' && cookieDomainMatchesHost(domain, targetHost);
  });
  const rawOrigins = Array.isArray(obj['origins']) ? obj['origins'] : [];
  // RFC 6454: localStorage is strictly origin-scoped (exact scheme + host + port equality).
  const origins = rawOrigins.filter((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const origin = (entry as Record<string, unknown>)['origin'];
    return typeof origin === 'string' && origin === targetOrigin;
  });
  return {
    state: { cookies, origins },
    cookieCount: cookies.length,
  };
}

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
    ...(snapshot.aria_snapshot !== undefined
      ? {
          aria_snapshot: wrapUntrustedExternalContent(snapshot.url, snapshot.aria_snapshot, {
            maxContentChars: MAX_ARIA_SNAPSHOT_UNTRUSTED_CHARS,
          }),
        }
      : {}),
  };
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
  /** Secrets filled into managed sessions, kept in memory only to redact every later snapshot. */
  private readonly sessionSecrets = new Map<string, Set<string>>();
  /**
   * Managed sessions that may hold authenticated cookies/state (restored `browser_site_states`,
   * Vault `fillCredential`, `saveSiteLoginState`, or human `takeover`) and therefore never inherit
   * `web_fetch === 'auto'` read-only auto-allow (ADR-0108).
   */
  private readonly authenticatedSessions = new Set<string>();
  /** Live `/ws/browser/:id` state observers notified on in-page navigations and tab switches (ADR-0106). */
  private readonly liveStateListeners = new Map<string, Set<() => void>>();
  /** Maps active `extension-tab` session IDs to their owning bridge `token_id` (ADR-0112 B6). */
  private readonly sessionBridgeTokens = new Map<string, string>();

  constructor(private readonly options: BrowserSessionManagerOptions) {
    this.engine = options.managedEngine ?? new PlaywrightCdpBrowserEngine();
    this.bridge = options.bridge ?? new BrowserExtensionBridge(options.db);
    this.preapprovalStore = options.preapprovalStore ?? new PreapprovalStore(options.db);
    this.bridge.addChangeListener((reason, tokenId) => {
      try {
        appendEventLog(this.options.db, {
          eventType: 'browser.bridge.updated',
          entityType: 'browser_bridge',
          entityId: tokenId ?? 'bridge',
          payload: {
            reason,
            ...(tokenId ? { token_id: tokenId } : {}),
          },
          createdAt: new Date(this.nowMs()).toISOString(),
        });
      } catch {
        // Ignore if a test fixture already closed the database during teardown.
      }
      try {
        this.options.onBridgeUpdated?.(reason);
      } catch {
        // Isolate observer callback failures.
      }
    });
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
    const useLocalDriver = !cdpUrl && this.engine.supportsLocalLaunch === true;
    if (!cdpUrl && !useLocalDriver) {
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
      if (!useLocalDriver && this.options.sandboxClient) {
        await this.options.sandboxClient.acquireBrowser(leaseOwner);
        leaseAcquired = true;
      }
      await this.engine.open({
        sessionId,
        runId,
        dataDir: this.options.dataDir,
        cdpUrl,
        ...(this.options.cdpToken ? { cdpToken: this.options.cdpToken } : {}),
        skipUserAgentOverride: true,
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
    const useLocalDriver = !cdpUrl && this.engine.supportsLocalLaunch === true;
    if (!cdpUrl && !useLocalDriver) {
      return unavailable('managed browser sidecar CDP URL is not configured.');
    }
    const sessionId = `verify_${randomUUID().slice(0, 12)}`;
    const runId = sanitizeVerificationRunId(input.runId);
    let opened = false;
    let browserConnected = false;
    let leaseAcquired = false;
    const leaseOwner = `browser:${sessionId}`;
    try {
      if (!useLocalDriver && this.options.sandboxClient) {
        await this.options.sandboxClient.acquireBrowser(leaseOwner);
        leaseAcquired = true;
      }
      await this.engine.open({
        sessionId,
        runId,
        dataDir: this.options.dataDir,
        cdpUrl,
        ...(this.options.cdpToken ? { cdpToken: this.options.cdpToken } : {}),
        skipUserAgentOverride: true,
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
      tab_id: string | null;
      allowed_domains_json: string;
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

  private resolveEffectiveOriginChannel(
    callerOriginChannel: string | undefined,
    ...runIds: ReadonlyArray<string | null | undefined>
  ): string | undefined {
    if (callerOriginChannel === 'inbound_email') return 'inbound_email';
    let dbOriginChannel: string | undefined;
    for (const runId of runIds) {
      if (!runId) continue;
      try {
        const metaRow = this.options.db
          .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
          .get(runId) as { value_json?: string } | undefined;
        if (!metaRow?.value_json) continue;
        const parsed = JSON.parse(metaRow.value_json) as Record<string, unknown>;
        if (parsed['origin_channel'] === 'inbound_email') return 'inbound_email';
        if (
          !dbOriginChannel &&
          typeof parsed['origin_channel'] === 'string' &&
          parsed['origin_channel']
        ) {
          dbOriginChannel = parsed['origin_channel'];
        }
      } catch {
        // Ignore malformed/missing task_meta.
      }
    }
    return callerOriginChannel ?? dbOriginChannel;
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
    const runIdOrNull = input.runId?.trim() ? input.runId.trim() : null;
    const effectiveOriginChannel = this.resolveEffectiveOriginChannel(
      input.originChannel,
      runIdOrNull ?? undefined,
    );
    let origin = '';
    let extensionTokenId: string | undefined;
    if (provider === 'extension-tab') {
      if (effectiveOriginChannel === 'inbound_email') {
        throw new AiloraError(
          'ERR_POLICY_DENIED',
          'Inbound email runs cannot operate granted local Chrome extension tabs',
          {
            details: {
              reason_code: 'inbound_email_extension_tab_disabled',
              agent_feedback:
                'Local Chrome extension tabs are disabled on inbound-email runs. Use a clean isolated managed browser session instead, or stop honestly if local login is required.',
              user_summary: '来自邮件的任务不能操作本地已授权的 Chrome 标签页。',
            },
          },
        );
      }
      if (!tabId) {
        throw new AiloraError('ERR_VALIDATION', 'extension-tab sessions require a granted tab_id');
      }
      // ADR-0112 (B6): bind extension-tab sessions by (token_id, tab_id) when tokenId is supplied,
      // and prefer connected grants so identical numeric tab IDs across browsers never collide.
      const connectedGrants = this.bridge.listConnectedGrants();
      const grant =
        (input.tokenId
          ? connectedGrants.find((g) => g.token_id === input.tokenId && g.tab_id === tabId)
          : connectedGrants.find((g) => g.connected && g.tab_id === tabId)) ??
        (input.tokenId
          ? this.bridge.listActiveGrants(input.tokenId).find((g) => g.tab_id === tabId)
          : this.bridge.listActiveGrants().find((g) => g.tab_id === tabId));
      if (!grant) {
        throw new AiloraError(
          'ERR_BROWSER_BRIDGE_UNAVAILABLE',
          `Tab "${tabId}" has not been granted by the browser extension`,
        );
      }
      origin = grant.origin;
      extensionTokenId = grant.token_id;
      // ADR-0109: reuse an existing open agent session for the same (run_id, extension-tab, tab_id)
      // instead of spawning duplicate browser_sessions rows on repeated worker tool calls.
      if (runIdOrNull && input.actor !== 'user') {
        const existingRows = this.options.db
          .prepare(
            `SELECT * FROM browser_sessions
             WHERE run_id = ? AND provider = 'extension-tab' AND tab_id = ? AND state != 'closed'
             ORDER BY updated_at DESC`,
          )
          .all(runIdOrNull, tabId) as unknown as BrowserSessionRow[];
        const existing = existingRows.find((candidate) => {
          const boundToken = this.sessionBridgeTokens.get(candidate.id);
          return !boundToken || boundToken === extensionTokenId;
        });
        if (existing) {
          if (extensionTokenId && !this.sessionBridgeTokens.has(existing.id)) {
            this.sessionBridgeTokens.set(existing.id, extensionTokenId);
          }
          if (input.url) {
            const navResult = await this.performAction({
              session_id: existing.id,
              action: 'navigate',
              url: input.url,
              caller_run_id: runIdOrNull,
              ...(effectiveOriginChannel ? { origin_channel: effectiveOriginChannel } : {}),
              ...(input.routineId ? { routine_id: input.routineId } : {}),
              ...(input.permissionMode ? { permission_mode: input.permissionMode } : {}),
              ...(input.actor ? { actor: input.actor } : {}),
            });
            return navResult.session;
          }
          return rowToSession(existing);
        }
      }
    }
    const standaloneUserSession = input.actor === 'user' && !input.runId;
    const allowedDomains = (input.allowedDomains ?? [])
      .map((entry) => normalizeAllowedOrigin(entry))
      .filter((entry): entry is string => entry !== null);
    if (
      provider !== 'extension-tab' &&
      !standaloneUserSession &&
      allowedDomains.length === 0 &&
      input.url
    ) {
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
    const initialControlActor: 'agent' | 'user' = standaloneUserSession ? 'user' : 'agent';
    this.options.db
      .prepare(
        `INSERT INTO browser_sessions (
           id, run_id, thread_id, provider, state, pause_reason, url, title, site,
           allowed_domains_json, profile_key, control_actor, tab_id, lease_owner, card_id, card_message_id,
           last_screenshot_path, last_snapshot_json, last_action_json,
           created_at, last_activity_at, ended_at, end_reason, updated_at
         ) VALUES (?, ?, ?, ?, 'starting', NULL, 'about:blank', ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, '{}', '{}', ?, ?, NULL, NULL, ?)`,
      )
      .run(
        sessionId,
        runIdOrNull,
        input.threadId ?? null,
        provider,
        provider === 'extension-tab' ? origin : '',
        provider === 'extension-tab' ? siteFromUrl(origin) : '',
        JSON.stringify(allowedDomains),
        input.profileKey ?? null,
        initialControlActor,
        tabId,
        leaseOwner,
        nowIso,
        nowIso,
        nowIso,
      );
    if (extensionTokenId) {
      this.sessionBridgeTokens.set(sessionId, extensionTokenId);
    }
    this.recordEvent(
      sessionId,
      standaloneUserSession ? 'user' : 'system',
      'open',
      null,
      true,
      { provider },
      nowIso,
    );

    const useLocalDriver = !this.options.cdpUrl?.trim() && this.engine.supportsLocalLaunch === true;
    let restoredSiteStateId: string | undefined;
    try {
      if (provider !== 'extension-tab') {
        if (!useLocalDriver && this.options.sandboxClient) {
          await this.options.sandboxClient.acquireBrowser(leaseOwner);
        }
        // ADR-0065 / ADR-0104: inject Vault-encrypted site login state when available,
        // NEVER for untrusted inbound_email tainted runs.
        const seedOrigin =
          (input.url ? originFromUrl(input.url) : null) ??
          (input.profileKey ? normalizeAllowedOrigin(input.profileKey) : null);
        const loadedState =
          seedOrigin && effectiveOriginChannel !== 'inbound_email'
            ? this.loadSiteStorageStateForOrigin(seedOrigin, nowMs)
            : undefined;
        restoredSiteStateId = loadedState?.id;
        if (restoredSiteStateId) {
          this.authenticatedSessions.add(sessionId);
        }
        const restoredStorageState = loadedState?.state;
        const browserUserContext = this.resolveBrowserUserContext();
        await this.engine.open({
          sessionId,
          runId: runIdOrNull ?? `user_${sessionId}`,
          dataDir: this.options.dataDir,
          cdpUrl: this.options.cdpUrl ?? '',
          ...(this.options.cdpToken ? { cdpToken: this.options.cdpToken } : {}),
          ...(input.profileKey ? { profileKey: input.profileKey } : {}),
          ...(allowedDomains.length > 0 ? { allowedDomains } : {}),
          ...(restoredStorageState ? { storageState: restoredStorageState } : {}),
          ...(browserUserContext.locale ? { locale: browserUserContext.locale } : {}),
          ...(browserUserContext.timezoneId ? { timezoneId: browserUserContext.timezoneId } : {}),
          validateRequestUrl: this.options.validateRequestUrl ?? validateBrowserRequestUrl,
          initialGuardMode: standaloneUserSession ? 'unguarded' : 'guarded',
          onNavigation: (info) => {
            this.handleEngineLiveNavigation(sessionId, info.url, info.title);
          },
          onDownload: (download) => {
            const dlIso = new Date(this.nowMs()).toISOString();
            this.recordEvent(
              sessionId,
              standaloneUserSession ? 'user' : 'agent',
              'download',
              this.getRow(sessionId)?.url ?? null,
              true,
              { ...download },
              dlIso,
            );
          },
        });
        if (standaloneUserSession) {
          await this.engine.setGuardMode?.(sessionId, 'unguarded');
        }
      }
      let row = this.updateSessionRow(
        sessionId,
        {
          state: standaloneUserSession ? 'user_takeover' : 'agent_control',
          control_actor: initialControlActor,
          ...(provider === 'extension-tab'
            ? { url: origin, title: origin, site: siteFromUrl(origin) }
            : {}),
        },
        nowIso,
      );
      if (
        provider !== 'extension-tab' &&
        input.threadId &&
        runIdOrNull &&
        this.options.liveCards &&
        this.liveCardAllowedForRun(runIdOrNull)
      ) {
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
          ...(runIdOrNull ? { caller_run_id: runIdOrNull } : {}),
          ...(effectiveOriginChannel ? { origin_channel: effectiveOriginChannel } : {}),
          ...(input.routineId ? { routine_id: input.routineId } : {}),
          ...(input.permissionMode ? { permission_mode: input.permissionMode } : {}),
          ...(input.actor ? { actor: input.actor } : {}),
        });
        if (restoredSiteStateId && navResult.ok) {
          this.touchSiteStateLastUsed(restoredSiteStateId, nowIso);
        }
        return navResult.session;
      }
      if (restoredSiteStateId) {
        this.touchSiteStateLastUsed(restoredSiteStateId, nowIso);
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
      this.authenticatedSessions.delete(sessionId);
      if (provider !== 'extension-tab') {
        await this.engine.close(sessionId).catch(() => undefined);
        if (!useLocalDriver && this.options.sandboxClient) {
          await this.options.sandboxClient.releaseBrowser(leaseOwner).catch(() => undefined);
        }
      }
      throw err;
    }
  }

  private isOriginGrantedInExtensionGroup(
    sessionId: string,
    origin: string,
    excludeTabId?: string | null | undefined,
  ): boolean {
    const boundTokenId = this.sessionBridgeTokens.get(sessionId);
    return this.bridge
      .listConnectedGrants()
      .some(
        (grant) =>
          grant.connected &&
          (!boundTokenId || grant.token_id === boundTokenId) &&
          (!excludeTabId || grant.tab_id !== excludeTabId) &&
          grant.origin === origin,
      );
  }

  private async validatePublicUrlWithoutDomainCheck(rawUrl: string): Promise<string> {
    if (isPrivateOrLocalUrl(rawUrl)) {
      throw new AiloraError(
        'ERR_SSRF_BLOCKED',
        'Browser navigation to private/local URLs is blocked',
      );
    }
    const url = new URL(rawUrl);
    const dnsValidator = this.options.validateRequestUrl ?? validateBrowserRequestUrl;
    if (dnsValidator) {
      await dnsValidator(url.toString());
    }
    return url.toString();
  }

  private async assertUrlAllowed(
    session: BrowserSessionRow,
    rawUrl: string,
    actor: 'agent' | 'user' = 'agent',
    options?: { readonly excludeTabId?: string | null | undefined },
  ): Promise<string> {
    if (isPrivateOrLocalUrl(rawUrl)) {
      throw new AiloraError(
        'ERR_SSRF_BLOCKED',
        'Browser navigation to private/local URLs is blocked',
      );
    }
    const url = new URL(rawUrl);
    const origin = originFromUrl(url.toString());
    const allowed = parseStringArray(session.allowed_domains_json);
    const userUnrestricted =
      actor === 'user' && (session.state === 'user_takeover' || allowed.length === 0);
    // ADR-0112 (S3, BLOCK-2): extension-tab sessions stay confined to explicitly allowed origins
    // or origins already granted on a *distinct* user-opened tab inside the `Ailora` Tab Group.
    // Excluding `session.tab_id` for same-tab agent actions prevents a cross-origin link click or
    // redirect on the current tab from self-approving its new origin and expanding
    // `allowed_domains_json`, while explicit `tabs(switch)` passes the *previous* tab id so the
    // distinct target tab's grant is honored.
    const excludeTabId =
      options && 'excludeTabId' in options
        ? options.excludeTabId
        : actor === 'agent'
          ? session.tab_id
          : undefined;
    const grantedInAiloraGroup =
      session.provider === 'extension-tab' &&
      Boolean(origin) &&
      this.isOriginGrantedInExtensionGroup(session.id, origin!, excludeTabId);
    if (
      !userUnrestricted &&
      !grantedInAiloraGroup &&
      (!origin || !originMatchesAllowedDomains(url.toString(), allowed))
    ) {
      throw new AiloraError(
        'ERR_SSRF_BLOCKED',
        `Browser navigation to "${origin ?? url.hostname.toLowerCase()}" is outside allowed_domains`,
        { details: { origin, allowed_domains: allowed } },
      );
    }
    const dnsValidator = this.options.validateRequestUrl ?? validateBrowserRequestUrl;
    if (dnsValidator) {
      await dnsValidator(url.toString());
    }
    if ((userUnrestricted || grantedInAiloraGroup) && origin && !allowed.includes(origin)) {
      const nextAllowed = [...allowed, origin].slice(0, 24);
      this.updateSessionRow(
        session.id,
        { allowed_domains_json: JSON.stringify(nextAllowed) },
        new Date(this.nowMs()).toISOString(),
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
    if (row.state === 'user_takeover') {
      state = 'user_takeover';
      pauseReason = null;
    } else if (safeSnapshot.has_captcha) {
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

  private requireAuthorizer(): ActionAuthorizer {
    return new ActionAuthorizer({
      approvalGate: this.options.approvalGate,
      preapprovalStore: this.preapprovalStore,
    });
  }

  private buildSiteBrowserAuthorizationRequest(input: {
    readonly session: BrowserSessionRow;
    readonly request: BrowserActionRequest;
    readonly useCase:
      | 'browser_navigate'
      | 'browser_snapshot'
      | 'browser_scroll'
      | 'browser_screenshot'
      | 'browser_click'
      | 'browser_type'
      | 'browser_delete'
      | 'browser_send';
    readonly origin: string;
    readonly effects: readonly BrowserStructuredEffect[];
    readonly action?: 'click' | 'type' | undefined;
    readonly impactSummary: string;
    readonly riskTier?: 'low' | 'medium' | 'high' | undefined;
    /** Prefer a fresh once approval for this exact action over a reusable grant. */
    readonly preferActiveApproval?: boolean | undefined;
    readonly deferConsumption?: boolean | undefined;
    readonly originChannel?: string | undefined;
    readonly crossOriginJump?: boolean | undefined;
  }): AuthorizedActionRequest | undefined {
    const origin = normalizeOrigin(input.origin, { assumeHttps: true });
    if (!origin) {
      if (input.action) {
        throw new AiloraError(
          'ERR_POLICY_DENIED',
          'Browser interaction origin could not be determined safely',
          {
            details: {
              reason_code: 'browser_origin_unresolved',
              agent_feedback:
                'The browser interaction origin could not be determined safely. Do not guess the site or retry; report back to the user instead.',
              user_summary: '浏览器操作无法确认目标网站，已经拦下。',
            },
          },
        );
      }
      return undefined;
    }
    const runId = input.session.run_id ?? 'browser';
    const nowMs = this.nowMs();
    const resolvedRiskTier =
      input.riskTier ??
      (input.useCase === 'browser_delete' || input.useCase === 'browser_send' ? 'high' : 'medium');
    let approvalId = input.request.approval_id;
    if (!approvalId && input.preferActiveApproval) {
      const active = this.options.approvalGate.findActiveApprovalForRun({
        connector: 'browser',
        destination: origin,
        use_case: input.useCase,
        run_id: runId,
        risk_tier: resolvedRiskTier,
        nowMs,
      });
      if (active) approvalId = active.id;
    }
    const isReadOnlyEffects =
      input.effects.length > 0 && input.effects.every((effect) => effect === 'read_only');
    // ADR-0108 / ADR-0109 / ADR-0112: a host-verified actively connected local Chrome tab inside
    // the `Ailora` Tab Group authorizes non-red-line browsing & UI interactions on its authorized
    // origin (cross-origin jumps to unauthorized domains, payments, deletes, external sends, form
    // submits, password fields, credentials, permission_mode='ask', browser='deny', and
    // inbound_email stay strictly fail-closed).
    const boundTokenId = this.sessionBridgeTokens.get(input.session.id);
    const extensionTabGranted =
      input.session.provider === 'extension-tab' &&
      Boolean(input.session.tab_id) &&
      input.originChannel !== 'inbound_email' &&
      input.crossOriginJump !== true &&
      this.bridge
        .listConnectedGrants()
        .some(
          (grant) =>
            grant.connected &&
            grant.tab_id === input.session.tab_id &&
            (!boundTokenId || grant.token_id === boundTokenId),
        );
    const sessionAuthenticated =
      this.authenticatedSessions.has(input.session.id) ||
      this.sessionSecrets.has(input.session.id) ||
      Boolean(
        input.session.profile_key && this.hasSavedSiteState(input.session.profile_key, nowMs),
      );
    const allowDefaultRead =
      isReadOnlyEffects &&
      input.session.provider !== 'extension-tab' &&
      input.originChannel !== 'inbound_email' &&
      !sessionAuthenticated &&
      !this.hasSavedSiteState(origin, nowMs) &&
      loadApprovalPolicy(this.options.db).web_fetch === 'auto';
    return {
      connector: 'browser',
      destination: origin,
      use_case: input.useCase,
      run_id: runId,
      ...(approvalId ? { approval_id: approvalId } : {}),
      ...(input.request.routine_id ? { routine_id: input.request.routine_id } : {}),
      ...(input.request.permission_mode ? { permission_mode: input.request.permission_mode } : {}),
      ...(input.originChannel ? { origin_channel: input.originChannel } : {}),
      risk_tier: resolvedRiskTier,
      detail: {
        origin,
        effects: [...input.effects],
        ...(input.action ? { action: input.action } : {}),
        ...(input.action ? { action_class: input.action } : {}),
        ...(extensionTabGranted ? { extension_tab_granted: true } : {}),
        ...(allowDefaultRead ? { allow_default_read: true } : {}),
      },
      impact_summary: input.impactSummary,
      actor: 'orchestrator:browser-session-manager',
      nowMs,
      ...(input.deferConsumption ? { defer_consumption: true } : {}),
    };
  }

  private finalizeDeferredSiteAuthorization(
    source: AuthorizedActionSource | undefined,
    request: AuthorizedActionRequest | undefined,
    session: BrowserSessionRow,
  ): ReturnType<ActionAuthorizer['finalizeDeferred']> | undefined {
    if (!source || !request) return undefined;
    if (
      !(
        source.mode === 'approval' ||
        source.mode === 'autonomy_grant' ||
        source.mode === 'policy_allow'
      ) ||
      source.deferred !== true
    ) {
      return undefined;
    }
    const finalized = this.requireAuthorizer().finalizeDeferred(
      source,
      request,
      'orchestrator:browser-session-manager',
      this.nowMs(),
    );
    if (!finalized.consumed) {
      appendAuditLog(this.options.db, {
        actor: 'orchestrator:browser-session-manager',
        plane: 'approval',
        action: 'browser.consumption_missed',
        targetRef: session.id,
        metadata: {
          run_id: session.run_id,
          reason: finalized.error?.message ?? 'scope_unavailable_after_action',
        },
        timestamp: new Date(this.nowMs()).toISOString(),
      });
    }
    return finalized;
  }

  private describeSiteImpact(
    origin: string,
    action: 'click' | 'type',
    effects: readonly BrowserStructuredEffect[],
  ): string {
    const host = origin.replace(/^https?:\/\//, '');
    if (effects.includes('unknown')) {
      return `在 ${host} 操作网页（效果未知，需要你确认）`;
    }
    const external = effects.filter((effect) => effect !== 'read_only');
    if (external.length === 0) {
      return `在 ${host} 查看页面`;
    }
    const labels: string[] = [];
    if (external.includes('form_submit')) labels.push('提交表单');
    if (external.includes('upload')) labels.push('上传文件');
    if (external.includes('download')) labels.push('下载文件');
    if (external.includes('unsafe_http_method')) labels.push('提交页面请求');
    return `在 ${host} 操作网页（${labels.length > 0 ? [...new Set(labels)].join('、') : '更改页面内容'}），需要你本次确认`;
  }

  private currentSiteOrigin(session: BrowserSessionRow): string {
    const origin = originFromUrl(session.url);
    if (origin && origin !== 'about:blank') return origin;
    if (session.provider === 'extension-tab') {
      const siteOrigin = originFromUrl(session.site);
      if (siteOrigin && siteOrigin !== 'about:blank') return siteOrigin;
    }
    return '';
  }

  private async verifyPaymentApproval(
    session: BrowserSessionRow,
    input: BrowserActionRequest,
    destination: string,
    actor: 'agent' | 'user',
  ): Promise<void> {
    const snapshot = parseSnapshot(session.last_snapshot_json);
    const runId = session.run_id ?? 'browser';
    const approvalPolicy = loadApprovalPolicy(this.options.db);
    const nowMs = this.nowMs();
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
      spendResolution.status === 'approved_spend_only' ? spendResolution.checkpoint.id : undefined;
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
    void actor;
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
    options?: {
      readonly allowedEffects?: readonly BrowserStructuredEffect[] | undefined;
      readonly unguarded?: boolean | undefined;
      readonly actor?: 'agent' | 'user' | undefined;
      readonly originChannel?: string | undefined;
    },
  ): Promise<{
    result: BrowserActionResult;
    pauseReason?: string | null;
    effects?: readonly BrowserStructuredEffect[];
    blocked?: boolean;
  }> {
    const sessionId = session.id;
    const actor = options?.actor ?? 'agent';
    let snapshot: BrowserSnapshot | null = null;
    let extra: Partial<BrowserActionResult> = {};
    let effects: readonly BrowserStructuredEffect[] | undefined;
    let blocked = false;
    const guardOpts = options?.unguarded
      ? { unguarded: true }
      : options?.allowedEffects
        ? { allowed_effects: options.allowedEffects }
        : undefined;
    const targetSpec: BrowserTargetSpec | undefined =
      input.ref || input.selector
        ? {
            ...(input.ref ? { ref: input.ref } : {}),
            ...(input.selector ? { selector: input.selector } : {}),
          }
        : undefined;
    switch (input.action) {
      case 'navigate': {
        if (!input.url) throw new AiloraError('ERR_VALIDATION', 'navigate requires url');
        const safeUrl = await this.assertUrlAllowed(session, input.url, actor);
        try {
          const nav = await this.engine.navigate(sessionId, safeUrl);
          if (nav.url && nav.url !== 'about:blank') {
            await this.assertUrlAllowed(session, nav.url, actor);
          }
          snapshot = nav.snapshot;
          extra = { url: nav.url, title: nav.title };
        } catch (err) {
          if (err instanceof AiloraError && err.code === 'ERR_SSRF_BLOCKED') {
            const blockedRow = this.updateSessionRow(
              sessionId,
              { state: 'paused', pause_reason: 'navigation_blocked' },
              nowIso,
            );
            this.recordEvent(
              sessionId,
              actor,
              'navigate',
              safeUrl,
              false,
              { blocked: true, error: err.message },
              nowIso,
            );
            const updated = this.emitUpdate(
              blockedRow,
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
              actor,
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
        if (!targetSpec) {
          throw new AiloraError('ERR_VALIDATION', 'click requires ref or selector');
        }
        const clickArg = input.ref ? targetSpec : input.selector!;
        snapshot = await this.engine.click(sessionId, clickArg, guardOpts);
        const report = this.engine.consumeActionEffects?.(sessionId);
        effects = report?.effects ?? ['unknown'];
        blocked = report ? report.blocked : true;
        break;
      }
      case 'type': {
        const typeTarget = input.ref ? targetSpec : input.selector;
        snapshot = await this.engine.type(sessionId, input.text ?? '', typeTarget, {
          ...guardOpts,
          ...(input.submit !== undefined ? { submit: input.submit } : {}),
        });
        const report = this.engine.consumeActionEffects?.(sessionId);
        effects = report?.effects ?? ['unknown'];
        blocked = report ? report.blocked : true;
        break;
      }
      case 'press_key': {
        if (!input.key) throw new AiloraError('ERR_VALIDATION', 'press_key requires key');
        if (typeof this.engine.pressKey !== 'function') {
          throw new AiloraError('ERR_VALIDATION', 'press_key is not supported by this engine');
        }
        snapshot = await this.engine.pressKey(sessionId, input.key, guardOpts);
        const report = this.engine.consumeActionEffects?.(sessionId);
        effects = report?.effects ?? ['unknown'];
        blocked = report ? report.blocked : true;
        break;
      }
      case 'select_option': {
        if (!targetSpec || input.value === undefined) {
          throw new AiloraError('ERR_VALIDATION', 'select_option requires ref/selector and value');
        }
        if (typeof this.engine.selectOption !== 'function') {
          throw new AiloraError('ERR_VALIDATION', 'select_option is not supported by this engine');
        }
        snapshot = await this.engine.selectOption(sessionId, targetSpec, input.value, guardOpts);
        const report = this.engine.consumeActionEffects?.(sessionId);
        effects = report?.effects ?? ['unknown'];
        blocked = report ? report.blocked : true;
        break;
      }
      case 'hover': {
        if (!targetSpec) throw new AiloraError('ERR_VALIDATION', 'hover requires ref or selector');
        if (typeof this.engine.hover !== 'function') {
          throw new AiloraError('ERR_VALIDATION', 'hover is not supported by this engine');
        }
        snapshot = await this.engine.hover(sessionId, targetSpec);
        break;
      }
      case 'scroll':
        snapshot = await this.engine.scroll(sessionId, input.direction ?? 'down');
        break;
      case 'back': {
        if (typeof this.engine.goBack !== 'function') {
          throw new AiloraError('ERR_VALIDATION', 'back is not supported by this engine');
        }
        try {
          snapshot = await this.engine.goBack(sessionId);
        } catch (err) {
          if (err instanceof AiloraError && err.code === 'ERR_SSRF_BLOCKED') {
            const blockedRow = this.updateSessionRow(
              sessionId,
              { state: 'paused', pause_reason: 'navigation_blocked' },
              nowIso,
            );
            this.recordEvent(
              sessionId,
              actor,
              'back',
              session.url,
              false,
              { blocked: true, error: err.message },
              nowIso,
            );
            const updated = this.emitUpdate(
              blockedRow,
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
              actor,
              'back',
              session.url,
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
        if (actor === 'agent' && snapshot.url && snapshot.url !== 'about:blank') {
          try {
            await this.assertUrlAllowed(session, snapshot.url, actor);
            const destOrigin = originFromUrl(snapshot.url);
            if (destOrigin) {
              const backAuthReq = this.buildSiteBrowserAuthorizationRequest({
                session,
                request: input,
                useCase: 'browser_navigate',
                origin: destOrigin,
                effects: ['read_only'],
                impactSummary: `查看 ${destOrigin.replace(/^https?:\/\//, '')} 的页面`,
                ...(options?.originChannel ? { originChannel: options.originChannel } : {}),
              });
              if (backAuthReq) {
                await this.requireAuthorizer().authorize(backAuthReq);
              }
            }
          } catch (destErr) {
            await this.engine.goForward?.(sessionId).catch(() => undefined);
            throw destErr;
          }
        }
        break;
      }
      case 'wait': {
        const waitMs = input.wait_ms ?? 1000;
        if (typeof this.engine.wait === 'function') {
          snapshot = await this.engine.wait(sessionId, waitMs);
        } else {
          await new Promise<void>((resolve) => setTimeout(resolve, Math.min(waitMs, 10_000)));
          snapshot = await this.engine.snapshot(sessionId);
        }
        break;
      }
      case 'tabs': {
        const tabAction = input.tab_action ?? 'list';
        if (tabAction === 'list') {
          snapshot = await this.engine.snapshot(sessionId);
        } else if (tabAction === 'switch') {
          if (input.tab_index === undefined) {
            throw new AiloraError('ERR_VALIDATION', 'tabs(switch) requires tab_index');
          }
          if (typeof this.engine.switchTab !== 'function') {
            throw new AiloraError('ERR_VALIDATION', 'Multi-tab switching is not supported');
          }
          snapshot = await this.engine.switchTab(sessionId, input.tab_index);
        } else if (tabAction === 'close') {
          if (input.tab_index === undefined) {
            throw new AiloraError('ERR_VALIDATION', 'tabs(close) requires tab_index');
          }
          if (typeof this.engine.closeTab !== 'function') {
            throw new AiloraError('ERR_VALIDATION', 'Multi-tab closing is not supported');
          }
          snapshot = await this.engine.closeTab(sessionId, input.tab_index);
        } else if (tabAction === 'new') {
          if (typeof this.engine.openTab !== 'function') {
            throw new AiloraError('ERR_VALIDATION', 'Opening new tabs is not supported');
          }
          const safeUrl = input.url
            ? await this.assertUrlAllowed(session, input.url, actor)
            : undefined;
          try {
            snapshot = await this.engine.openTab(sessionId, safeUrl);
            if (snapshot.url && snapshot.url !== 'about:blank') {
              await this.assertUrlAllowed(session, snapshot.url, actor);
            }
          } catch (err) {
            if (err instanceof AiloraError && err.code === 'ERR_SSRF_BLOCKED') {
              // Close the offending redirected tab if another tab remains open so subsequent
              // snapshots cannot read the unallowed origin.
              if (
                typeof this.engine.listTabs === 'function' &&
                typeof this.engine.closeTab === 'function'
              ) {
                const openTabs = await this.engine.listTabs(sessionId).catch(() => []);
                const activeIdx = openTabs.findIndex((t) => t.active);
                if (openTabs.length > 1 && activeIdx >= 0) {
                  await this.engine.closeTab(sessionId, activeIdx).catch(() => undefined);
                }
              }
              const blockedRow = this.updateSessionRow(
                sessionId,
                { state: 'paused', pause_reason: 'navigation_blocked' },
                nowIso,
              );
              this.recordEvent(
                sessionId,
                actor,
                'tabs',
                safeUrl ?? session.url,
                false,
                { blocked: true, error: err.message },
                nowIso,
              );
              const updated = this.emitUpdate(
                blockedRow,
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
                actor,
                'tabs',
                safeUrl ?? session.url,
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
        } else {
          throw new AiloraError('ERR_VALIDATION', `Unsupported tab_action "${tabAction}"`);
        }
        break;
      }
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
        ...(safeSnapshot.aria_snapshot ? { aria_snapshot: safeSnapshot.aria_snapshot } : {}),
        ...(safeSnapshot.tabs ? { tabs: safeSnapshot.tabs } : {}),
        ...(applied.pausedReason ? { needs_takeover: true, reason: applied.pausedReason } : {}),
      },
      pauseReason: applied.pausedReason,
      ...(effects ? { effects } : {}),
      ...(blocked ? { blocked: true } : {}),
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
      this.authenticatedSessions.delete(sessionId);
      return rowToSession(row);
    }
    const nowIso = new Date(this.nowMs()).toISOString();
    if (row.provider !== 'extension-tab') {
      try {
        await this.engine.close(sessionId);
      } catch {
        // Still mark session closed and release the broker lease idempotently.
      } finally {
        const useLocalDriver =
          !this.options.cdpUrl?.trim() && this.engine.supportsLocalLaunch === true;
        if (!useLocalDriver && this.options.sandboxClient) {
          await this.options.sandboxClient
            .releaseBrowser(`browser:${sessionId}`)
            .catch(() => undefined);
        }
      }
    } else if (row.tab_id) {
      // Best-effort indicator cleanup on the granted Chrome extension tab.
      const boundTokenId = this.sessionBridgeTokens.get(sessionId);
      await this.bridge
        .dispatchAction({
          ...(boundTokenId ? { tokenId: boundTokenId } : {}),
          tabId: row.tab_id,
          action: 'close',
        })
        .catch(() => undefined);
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
    this.authenticatedSessions.delete(sessionId);
    this.sessionBridgeTokens.delete(sessionId);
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
    this.liveStateListeners.delete(sessionId);
    return session;
  }

  /** Closes all active non-user-takeover browser sessions owned by a completed/terminal run (ADR-0109). */
  async closeSessionsForRun(runId: string, reason = 'run_finished'): Promise<number> {
    if (!runId) return 0;
    const rows = this.options.db
      .prepare(
        `SELECT id FROM browser_sessions
         WHERE run_id = ? AND state != 'closed' AND state != 'user_takeover'`,
      )
      .all(runId) as Array<{ id: string }>;
    let closedCount = 0;
    for (const row of rows) {
      try {
        await this.closeSession(row.id, reason, 'system');
        closedCount += 1;
      } catch {
        // Best-effort cleanup; never mask run finalization.
      }
    }
    return closedCount;
  }

  /**
   * Lists active run IDs currently owning `extension-tab` sessions bound to a given extension
   * bridge token so Side Panel emergency stop cancels cross-thread/routine runs too.
   */
  listActiveExtensionRunIdsForToken(tokenId: string): string[] {
    const rows = this.options.db
      .prepare(
        `SELECT id, run_id, tab_id FROM browser_sessions
         WHERE provider = 'extension-tab' AND state != 'closed' AND run_id IS NOT NULL`,
      )
      .all() as Array<{ id: string; run_id: string | null; tab_id: string | null }>;
    const tokenTabIds = new Set(this.bridge.listActiveGrants(tokenId).map((g) => g.tab_id));
    const runIds = new Set<string>();
    for (const row of rows) {
      if (!row.run_id) continue;
      const boundToken = this.sessionBridgeTokens.get(row.id);
      if (boundToken === tokenId || (!boundToken && row.tab_id && tokenTabIds.has(row.tab_id))) {
        runIds.add(row.run_id);
      }
    }
    return [...runIds];
  }

  /**
   * Closes all active `extension-tab` sessions bound to a thread or a specific extension bridge
   * token (including cross-thread routine/branch sessions operating tabs granted by that token)
   * when invoked from Side Panel emergency stop (ADR-0111).
   */
  async closeExtensionSessionsForThread(
    threadId?: string | undefined,
    reason = 'user_stopped',
    tokenId?: string | undefined,
  ): Promise<number> {
    const clauses: string[] = [];
    const params: string[] = [];
    if (threadId) {
      clauses.push('(bs.thread_id = ? OR r.thread_id = ?)');
      params.push(threadId, threadId);
    }
    if (tokenId) {
      clauses.push(
        'bs.tab_id IN (SELECT tab_id FROM browser_tab_grants WHERE token_id = ? AND revoked_at IS NULL)',
      );
      params.push(tokenId);
    }
    const sql =
      clauses.length > 0
        ? `SELECT DISTINCT bs.id, bs.thread_id, r.thread_id AS run_thread_id FROM browser_sessions bs
           LEFT JOIN runs r ON r.id = bs.run_id
           WHERE bs.provider = 'extension-tab'
             AND bs.state != 'closed'
             AND (${clauses.join(' OR ')})`
        : `SELECT id, thread_id, NULL AS run_thread_id FROM browser_sessions
           WHERE provider = 'extension-tab' AND state != 'closed'`;
    const rows = this.options.db.prepare(sql).all(...params) as Array<{
      id: string;
      thread_id: string | null;
      run_thread_id: string | null;
    }>;
    let closedCount = 0;
    for (const row of rows) {
      if (tokenId) {
        const boundToken = this.sessionBridgeTokens.get(row.id);
        const matchesThread =
          Boolean(threadId) && (row.thread_id === threadId || row.run_thread_id === threadId);
        // Never close a same-numbered tab owned by another paired Chrome browser.
        if (boundToken && boundToken !== tokenId && !matchesThread) {
          continue;
        }
      }
      try {
        await this.closeSession(row.id, reason, 'user');
        closedCount += 1;
      } catch {
        // Best-effort emergency stop cleanup.
      }
    }
    return closedCount;
  }

  /** Closes all active sessions and disposes the underlying browser engine / local driver. */
  async shutdown(): Promise<void> {
    await Promise.all(
      this.listSessions(true).map((session) =>
        this.closeSession(session.id, 'shutdown', 'system').catch(() => undefined),
      ),
    );
    this.liveStateListeners.clear();
    await this.engine.dispose?.().catch(() => undefined);
  }

  /** Closes active sessions and revokes active extension bridge connections for Day-0 reset. */
  async resetForDayZero(): Promise<void> {
    await Promise.all(
      this.listSessions(true).map((session) =>
        this.closeSession(session.id, 'system_reset', 'system').catch(() => undefined),
      ),
    );
    this.liveStateListeners.clear();
    for (const token of this.bridge.listActiveTokens()) {
      try {
        this.bridge.revokeToken(token.id, 'system_reset');
      } catch {
        // Best-effort disconnect during Day-0 reset.
      }
    }
  }

  /**
   * Managed-CDP-only personal vault autofill (ADR-0064). Requires an exact origin match
   * between the request, the stored vault item, and the current top-level page origin;
   * resolves the secret host-side, requires a fresh high-risk once approval, fills through
   * the managed engine and returns no secret material. Extension tabs are rejected here.
   */
  async fillCredential(
    rawInput: BrowserFillCredentialRequest & {
      readonly caller_run_id?: string | undefined;
      readonly origin_channel?: string | undefined;
    },
  ): Promise<BrowserActionResult> {
    const { caller_run_id: callerRunId, origin_channel: originChannel, ...fillInput } = rawInput;
    const parsed = BrowserFillCredentialRequestSchema.safeParse(fillInput);
    if (!parsed.success) {
      throw new AiloraError('ERR_VALIDATION', 'Invalid credential fill request', {
        details: { issues: parsed.error.issues },
      });
    }
    const input = parsed.data;
    const row = this.requireRow(input.session_id);
    const effectiveOriginChannel = this.resolveEffectiveOriginChannel(
      originChannel,
      callerRunId,
      row.run_id,
    );
    // ADR-0112 (B3): enforce strict run ownership on credential fill across ALL agent runs.
    if (
      (effectiveOriginChannel === 'inbound_email' &&
        (!callerRunId || row.run_id !== callerRunId)) ||
      (callerRunId && row.run_id !== callerRunId)
    ) {
      throw new AiloraError(
        'ERR_POLICY_DENIED',
        effectiveOriginChannel === 'inbound_email'
          ? 'Inbound email runs cannot fill credentials in browser sessions owned by another run'
          : 'Agent runs cannot fill credentials in browser sessions owned by another run',
        {
          details: {
            reason_code:
              effectiveOriginChannel === 'inbound_email'
                ? 'inbound_email_cross_run_browser_session'
                : 'cross_run_browser_session',
            agent_feedback:
              'Do not operate on a browser session owned by another task or standalone user browser tab; open your own session instead.',
            user_summary: '任务不能接管其他任务或用户的浏览器会话。',
          },
        },
      );
    }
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
    await this.assertUrlAllowed(row, row.url);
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
      ...(effectiveOriginChannel ? { origin_channel: effectiveOriginChannel } : {}),
      risk_tier: 'high',
      impact_summary: `在 ${item.name}（${itemOrigin}）填充个人凭据，需要你本次确认`,
      actor: 'orchestrator:browser-session-manager',
      nowMs,
    });

    const activeSecrets = this.sessionSecrets.get(row.id) ?? new Set<string>();
    activeSecrets.add(secret);
    this.sessionSecrets.set(row.id, activeSecrets);
    this.authenticatedSessions.add(row.id);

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
    rawInput: BrowserActionRequest & {
      readonly actor?: 'agent' | 'user' | undefined;
      readonly caller_run_id?: string | undefined;
      readonly origin_channel?: string | undefined;
    },
  ): Promise<BrowserActionResult> {
    const {
      actor: rawActor,
      caller_run_id: callerRunId,
      origin_channel: originChannel,
      ...actionInput
    } = rawInput;
    const parsed = BrowserActionRequestSchema.safeParse(actionInput);
    if (!parsed.success) {
      throw new AiloraError('ERR_VALIDATION', 'Invalid browser action payload', {
        details: { issues: parsed.error.issues },
      });
    }
    const input = parsed.data;
    const actor = rawActor ?? 'agent';
    let row = this.requireRow(input.session_id);
    const effectiveOriginChannel = this.resolveEffectiveOriginChannel(
      originChannel,
      callerRunId,
      row.run_id,
    );
    // ADR-0112 (B3): enforce strict cross-run ownership on ALL agent browser actions (not only
    // inbound_email), preventing one run from hijacking or closing another run's or user's session.
    if (
      actor === 'agent' &&
      ((effectiveOriginChannel === 'inbound_email' &&
        (!callerRunId || row.run_id !== callerRunId)) ||
        (callerRunId && row.run_id !== callerRunId))
    ) {
      throw new AiloraError(
        'ERR_POLICY_DENIED',
        effectiveOriginChannel === 'inbound_email'
          ? 'Inbound email runs cannot operate on browser sessions owned by another run'
          : 'Agent runs cannot operate on browser sessions owned by another run',
        {
          details: {
            reason_code:
              effectiveOriginChannel === 'inbound_email'
                ? 'inbound_email_cross_run_browser_session'
                : 'cross_run_browser_session',
            agent_feedback:
              'Do not operate on or close a browser session owned by another task or standalone user browser tab; open a fresh session for your run instead.',
            user_summary: '任务不能接管或关闭其他任务或用户的浏览器会话。',
          },
        },
      );
    }
    if (
      actor === 'agent' &&
      row.provider === 'extension-tab' &&
      effectiveOriginChannel === 'inbound_email'
    ) {
      throw new AiloraError(
        'ERR_POLICY_DENIED',
        'Inbound email runs cannot operate granted local Chrome extension tabs',
        {
          details: {
            reason_code: 'inbound_email_extension_tab_disabled',
            agent_feedback:
              'Local Chrome extension tabs are disabled on inbound-email runs. Use a clean isolated managed browser session instead, or stop honestly if local login is required.',
            user_summary: '来自邮件的任务不能操作本地已授权的 Chrome 标签页。',
          },
        },
      );
    }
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
      if (row.provider === 'extension-tab' && row.tab_id) {
        const boundTokenId = this.sessionBridgeTokens.get(row.id);
        await this.bridge
          .dispatchAction({
            ...(boundTokenId ? { tokenId: boundTokenId } : {}),
            tabId: row.tab_id,
            action: 'takeover',
          })
          .catch(() => undefined);
      } else {
        this.authenticatedSessions.add(row.id);
      }
      const updated = this.updateSessionRow(
        row.id,
        { state: 'user_takeover', control_actor: 'user' },
        nowIso,
      );
      await this.engine.setGuardMode?.(updated.id, 'unguarded');
      this.recordEvent(row.id, actor, 'takeover', updated.url, true, {}, nowIso);
      const session = this.emitUpdate(updated, 'takeover', {}, nowIso);
      return { ok: true, session, needs_takeover: true };
    }
    if (input.action === 'handback') {
      if (actor !== 'user') {
        throw new AiloraError(
          'ERR_AUTH_FORBIDDEN',
          'Only explicit user action can hand back control of a browser session',
        );
      }
      if (row.pause_reason === 'rate_limited') {
        throw new AiloraError(
          'ERR_CONNECTOR_RATE_LIMITED',
          'Browser session is hard-stopped after rate limiting; close it instead of bypassing',
          { retryable: false, httpStatus: 429 },
        );
      }
      if (row.run_id === null) {
        throw new AiloraError(
          'ERR_CONFLICT',
          'Standalone user browser sessions have no agent run to hand back to',
        );
      }
      if (row.provider === 'extension-tab') {
        const boundTokenId = this.sessionBridgeTokens.get(row.id);
        const result = await this.bridge.dispatchAction({
          ...(boundTokenId ? { tokenId: boundTokenId } : {}),
          tabId: row.tab_id ?? '',
          action: 'handback',
        });
        if (typeof result['url'] !== 'string' || !result['url'].trim()) {
          throw new AiloraError(
            'ERR_BROWSER_BRIDGE_UNAVAILABLE',
            'Extension handback did not return a verified tab URL',
          );
        }
        const snapshot = this.snapshotFromBridgeResult(row, result);
        if (snapshot.url && snapshot.url !== 'about:blank') {
          // ADR-0112 (B5, MAJOR-1): sync public same-base-domain origins (e.g. HTTPS SSO
          // subdomains like app.example.com <-> auth.example.com) or unrestricted user sessions
          // into allowed_domains before verifying agent handback, while failing closed on
          // unrelated/public-suffix/scheme-downgraded origins.
          const currentAllowed = parseStringArray(row.allowed_domains_json);
          const snapOrigin = originFromUrl(snapshot.url);
          if (
            snapOrigin &&
            (currentAllowed.length === 0 ||
              currentAllowed.some((entry) => isSameBaseDomainOrigin(entry, snapOrigin)))
          ) {
            await this.assertUrlAllowed(row, snapshot.url, 'user');
            row = this.requireRow(row.id);
          }
          await this.assertUrlAllowed(row, snapshot.url, 'agent');
        }
        this.updateSessionRow(
          row.id,
          { state: 'agent_control', control_actor: 'agent', pause_reason: null },
          nowIso,
        );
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
        return {
          ok: true,
          session,
          url: safe.url,
          title: safe.title,
          text: safe.text,
          ...(safe.aria_snapshot ? { aria_snapshot: safe.aria_snapshot } : {}),
        };
      }
      const snapshot = await this.engine.handback(row.id);
      if (snapshot.url && snapshot.url !== 'about:blank') {
        // ADR-0112 (B5): sync public non-SSRF same-base-domain origins (e.g. SSO subdomain
        // redirects like app.example.com <-> auth.example.com) or unrestricted user sessions
        // into allowed_domains before verifying agent handback, while still failing closed on
        // unrelated disallowed domains.
        const currentAllowed = parseStringArray(row.allowed_domains_json);
        const snapOrigin = originFromUrl(snapshot.url);
        if (
          snapOrigin &&
          (currentAllowed.length === 0 ||
            currentAllowed.some((entry) => isSameBaseDomainOrigin(entry, snapOrigin)))
        ) {
          await this.assertUrlAllowed(row, snapshot.url, 'user');
          row = this.requireRow(row.id);
        }
        await this.assertUrlAllowed(row, snapshot.url, 'agent');
      }
      await this.engine.setGuardMode?.(row.id, 'guarded');
      this.updateSessionRow(
        row.id,
        { state: 'agent_control', control_actor: 'agent', pause_reason: null },
        nowIso,
      );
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
      let savedLoginOrigin: string | undefined;
      let saveLoginError: string | undefined;
      if (input.remember_login === true) {
        try {
          const saved = await this.saveSiteLoginState(row.id, 'user');
          savedLoginOrigin = saved.origin;
        } catch (err) {
          saveLoginError = err instanceof Error ? err.message : 'Unable to save site login state';
        }
      }
      const ready = this.updateSessionRow(
        row.id,
        { state: 'agent_control', control_actor: 'agent', pause_reason: null },
        nowIso,
      );
      await this.engine.setGuardMode?.(ready.id, 'guarded');
      this.recordEvent(row.id, 'user', 'handback', safeSnapshot.url, true, {}, nowIso);
      const session = this.emitUpdate(ready, 'handback', {}, nowIso);
      const safe = parseSnapshot(ready.last_snapshot_json) ?? safeSnapshot;
      return {
        ok: true,
        session,
        url: safe.url,
        title: safe.title,
        text: safe.text,
        ...(safe.aria_snapshot ? { aria_snapshot: safe.aria_snapshot } : {}),
        ...(safe.tabs ? { tabs: safe.tabs } : {}),
        ...(savedLoginOrigin ? { saved_login_origin: savedLoginOrigin } : {}),
        ...(saveLoginError ? { save_login_error: saveLoginError } : {}),
      };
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
    void policy;
    if (input.action === 'press_key' && (typeof input.key !== 'string' || input.key.length === 0)) {
      throw new AiloraError('ERR_VALIDATION', 'press_key requires key');
    }
    let validatedNavigateUrl: string | undefined;
    let extensionCrossOriginJump = false;
    if (input.action === 'navigate') {
      if (!input.url) throw new AiloraError('ERR_VALIDATION', 'navigate requires url');
      if (row.provider === 'extension-tab' && actor === 'agent') {
        validatedNavigateUrl = await this.validatePublicUrlWithoutDomainCheck(input.url);
        const navOrigin = originFromUrl(validatedNavigateUrl);
        const allowed = parseStringArray(row.allowed_domains_json);
        const alreadyAllowed =
          Boolean(navOrigin) &&
          (originMatchesAllowedDomains(validatedNavigateUrl, allowed) ||
            this.isOriginGrantedInExtensionGroup(row.id, navOrigin!, row.tab_id));
        extensionCrossOriginJump = !alreadyAllowed;
      } else {
        validatedNavigateUrl = await this.assertUrlAllowed(row, input.url, actor);
      }
    } else if (input.action === 'tabs' && input.tab_action === 'new' && input.url) {
      if (row.provider === 'extension-tab' && actor === 'agent') {
        validatedNavigateUrl = await this.validatePublicUrlWithoutDomainCheck(input.url);
        const navOrigin = originFromUrl(validatedNavigateUrl);
        const allowed = parseStringArray(row.allowed_domains_json);
        const alreadyAllowed =
          Boolean(navOrigin) &&
          (originMatchesAllowedDomains(validatedNavigateUrl, allowed) ||
            this.isOriginGrantedInExtensionGroup(row.id, navOrigin!, row.tab_id));
        extensionCrossOriginJump = !alreadyAllowed;
      } else {
        validatedNavigateUrl = await this.assertUrlAllowed(row, input.url, actor);
      }
    } else if (
      actor === 'agent' &&
      row.provider !== 'extension-tab' &&
      input.action === 'tabs' &&
      (input.tab_action === 'switch' || input.tab_action === 'close') &&
      input.tab_index !== undefined &&
      typeof this.engine.listTabs === 'function'
    ) {
      const currentTabs = await this.engine.listTabs(row.id);
      let destUrl: string | undefined;
      if (input.tab_action === 'switch') {
        destUrl = currentTabs[input.tab_index]?.url;
      } else {
        const closing = currentTabs[input.tab_index];
        if (closing?.active) {
          const remaining = currentTabs.filter((_, idx) => idx !== input.tab_index);
          const nextTab = remaining[Math.min(input.tab_index, Math.max(0, remaining.length - 1))];
          destUrl = nextTab?.url;
        }
      }
      if (destUrl && destUrl !== 'about:blank') {
        validatedNavigateUrl = await this.assertUrlAllowed(row, destUrl, actor);
      }
    }
    const isDomInteraction =
      input.action === 'click' ||
      input.action === 'type' ||
      input.action === 'press_key' ||
      input.action === 'select_option' ||
      (input.action === 'hover' && row.provider === 'extension-tab');
    let snapshot = parseSnapshot(row.last_snapshot_json);
    if (isDomInteraction && actor === 'agent' && row.provider === 'extension-tab') {
      // ADR-0109 BLOCK-1: inspect live extension tab state BEFORE authorization or DOM mutation
      // so fresh sessions without prior snapshots or live tab navigations to checkout/login/CAPTCHA
      // can never bypass payment confirmation or human takeover pauses.
      let preflightRaw: Record<string, unknown>;
      try {
        const boundTokenId = this.sessionBridgeTokens.get(row.id);
        preflightRaw = await this.bridge.dispatchAction({
          ...(boundTokenId ? { tokenId: boundTokenId } : {}),
          tabId: row.tab_id ?? '',
          action: 'snapshot',
        });
      } catch (err) {
        if (err instanceof AiloraError && err.code === 'ERR_CONNECTOR_RATE_LIMITED') {
          const stopped = this.updateSessionRow(
            row.id,
            { state: 'paused', pause_reason: 'rate_limited' },
            nowIso,
          );
          this.recordEvent(
            row.id,
            'agent',
            input.action,
            row.url,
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
      const preflightSnap = this.snapshotFromBridgeResult(row, preflightRaw);
      if (preflightSnap.url && preflightSnap.url !== 'about:blank') {
        await this.assertUrlAllowed(row, preflightSnap.url, 'agent');
      }
      const applied = this.applySnapshot(row.id, preflightSnap, nowIso);
      row = applied.row;
      snapshot = parseSnapshot(row.last_snapshot_json) ?? preflightSnap;
      if (applied.pausedReason) {
        const updated = this.emitUpdate(
          row,
          'snapshot',
          { pause_reason: applied.pausedReason },
          nowIso,
        );
        this.recordEvent(
          row.id,
          'agent',
          input.action,
          snapshot.url,
          false,
          { preflight_paused: applied.pausedReason },
          nowIso,
        );
        return {
          ok: false,
          session: updated,
          url: snapshot.url,
          title: snapshot.title,
          text: snapshot.text,
          ...(snapshot.aria_snapshot ? { aria_snapshot: snapshot.aria_snapshot } : {}),
          ...(snapshot.tabs ? { tabs: snapshot.tabs } : {}),
          needs_takeover: true,
          reason: applied.pausedReason,
        };
      }
    }
    const destination = siteFromUrl(row.url) || row.site || 'browser';
    const isPaymentInteraction = isDomInteraction && snapshot?.looks_like_payment === true;
    let readOnlyDeferred:
      | {
          readonly source: AuthorizedActionSource | undefined;
          readonly request: AuthorizedActionRequest;
        }
      | undefined;
    if (isPaymentInteraction) {
      await this.verifyPaymentApproval(row, input, destination, actor);
    } else if (actor === 'agent' && !isDomInteraction) {
      // For managed `back`, destination origin is only known after history navigation and is
      // authorized inside `performManagedAction` (with automatic `goForward` rollback on denial).
      // For `extension-tab` `back`, the tab is origin-confined so authorize its granted origin up front.
      const readOnlyUseCase =
        input.action === 'navigate' ||
        (input.action === 'back' && row.provider === 'extension-tab') ||
        (input.action === 'tabs' &&
          (input.tab_action === 'new' ||
            input.tab_action === 'switch' ||
            input.tab_action === 'close'))
          ? 'browser_navigate'
          : input.action === 'snapshot' || input.action === 'wait' || input.action === 'tabs'
            ? 'browser_snapshot'
            : input.action === 'scroll' || input.action === 'hover'
              ? 'browser_scroll'
              : input.action === 'screenshot'
                ? 'browser_screenshot'
                : null;
      if (readOnlyUseCase) {
        const origin = validatedNavigateUrl
          ? originFromUrl(validatedNavigateUrl)
          : this.currentSiteOrigin(row);
        if (row.provider === 'extension-tab' && (!origin || origin === 'about:blank')) {
          throw new AiloraError(
            'ERR_POLICY_DENIED',
            'Extension tab origin could not be determined safely',
          );
        }
        if (origin && origin !== 'about:blank') {
          const request = this.buildSiteBrowserAuthorizationRequest({
            session: row,
            request: input,
            useCase: readOnlyUseCase,
            origin,
            effects: ['read_only'],
            impactSummary: extensionCrossOriginJump
              ? `将当前标签页跳转到新站点 ${origin.replace(/^https?:\/\//, '')}`
              : `查看 ${origin.replace(/^https?:\/\//, '')} 的页面`,
            deferConsumption: true,
            ...(extensionCrossOriginJump ? { crossOriginJump: true } : {}),
            ...(effectiveOriginChannel ? { originChannel: effectiveOriginChannel } : {}),
          });
          if (request) {
            const source = await this.requireAuthorizer().authorize(request);
            readOnlyDeferred = { source, request };
            if (extensionCrossOriginJump) {
              const allowed = parseStringArray(row.allowed_domains_json);
              if (!allowed.includes(origin)) {
                row = this.updateSessionRow(
                  row.id,
                  { allowed_domains_json: JSON.stringify([...allowed, origin].slice(0, 24)) },
                  nowIso,
                );
              }
            }
          }
        }
      }
    }
    if (isDomInteraction && !isPaymentInteraction && actor === 'agent') {
      const origin = this.currentSiteOrigin(row) || destination;
      const effectOrigin = normalizeOrigin(origin, { assumeHttps: true }) ?? origin;
      const action: 'click' | 'type' =
        input.action === 'click' || input.action === 'select_option' ? 'click' : 'type';
      const useCase: 'browser_click' | 'browser_type' =
        action === 'click' ? 'browser_click' : 'browser_type';
      if (row.provider === 'extension-tab') {
        // ADR-0112 (S3, BLOCK-4): Non-red-line companion interactions inside the `Ailora` Tab
        // Group run via Step 4 (`extension_tab_companion`) with host-guarded DOM effect inspection.
        // Password/card/OTP fields pause immediately for human takeover; structural delete,
        // external-send, or POST form-submit effects block BEFORE dispatch and require fresh
        // out-of-band confirmation before retrying with `allow_red_line: true`.
        // When `input.approval_id` is supplied (resumed after red-line approval), run a read-only
        // preflight inspection FIRST so `observedRequest` validates & consumes `input.approval_id`
        // strictly against the live observed `redLineUseCase` (`browser_delete` / `browser_send` /
        // `browser_click` / `browser_type`) and `redLineRisk`, preventing both `ERR_APPROVAL_MISMATCH`
        // on approved red-line resumes and approval-downgrade attacks.
        let extensionRequest: ReturnType<typeof this.buildSiteBrowserAuthorizationRequest> | null =
          null;
        let extensionAuthorization: AuthorizedActionSource | null = null;
        let execution: Awaited<ReturnType<typeof this.runExtensionAction>>;
        const suppliedApproval = input.approval_id
          ? this.options.approvalGate.getById(input.approval_id)
          : undefined;
        const suppliedRedLineUseCase: 'browser_delete' | 'browser_send' | null =
          suppliedApproval?.use_case === 'browser_delete'
            ? 'browser_delete'
            : suppliedApproval?.use_case === 'browser_send'
              ? 'browser_send'
              : null;
        if (suppliedApproval && suppliedRedLineUseCase) {
          const preCheckRequest = this.buildSiteBrowserAuthorizationRequest({
            session: row,
            request: input,
            useCase: suppliedRedLineUseCase,
            origin: effectOrigin,
            effects: [suppliedRedLineUseCase === 'browser_delete' ? 'delete' : 'external_send'],
            action,
            riskTier: 'high',
            impactSummary: suppliedApproval.impact_summary,
            preferActiveApproval: true,
            deferConsumption: true,
            ...(effectiveOriginChannel ? { originChannel: effectiveOriginChannel } : {}),
          });
          if (!preCheckRequest) {
            throw new AiloraError(
              'ERR_POLICY_DENIED',
              'Browser interaction origin could not be determined safely',
            );
          }
          // Fail closed before touching Chrome if the supplied red-line approval is invalid/consumed.
          await this.requireAuthorizer().authorize(preCheckRequest);
          execution = await this.runExtensionAction(row, input, nowIso, {
            allowRedLine: false,
            preflightOnly: true,
          });
          if (!execution.blocked) {
            throw new AiloraError(
              'ERR_POLICY_DENIED',
              'Extension did not complete required red-line preflight inspection',
            );
          }
        } else {
          extensionRequest = this.buildSiteBrowserAuthorizationRequest({
            session: row,
            request: input,
            useCase,
            origin: effectOrigin,
            effects: ['read_only'],
            action,
            impactSummary: this.describeSiteImpact(effectOrigin, action, ['read_only']),
            deferConsumption: true,
            ...(effectiveOriginChannel ? { originChannel: effectiveOriginChannel } : {}),
          });
          if (!extensionRequest) {
            throw new AiloraError(
              'ERR_POLICY_DENIED',
              'Browser interaction origin could not be determined safely',
            );
          }
          extensionAuthorization = await this.requireAuthorizer().authorize(extensionRequest);
          execution = await this.runExtensionAction(row, input, nowIso, {
            allowRedLine: false,
          });
        }
        if (execution.blocked) {
          const observed = execution.effects ?? ['unknown'];
          if (observed.includes('password_field')) {
            const paused = this.updateSessionRow(
              row.id,
              { state: 'paused', pause_reason: 'login' },
              nowIso,
            );
            this.recordEvent(
              row.id,
              'agent',
              input.action,
              row.url,
              false,
              { blocked: true, reason: 'password_field' },
              nowIso,
            );
            const updated = this.emitUpdate(
              paused,
              input.action,
              { pause_reason: 'login' },
              nowIso,
            );
            return {
              ok: false,
              session: updated,
              needs_takeover: true,
              reason: 'password_field',
              error: 'Password or sensitive credential fields must be entered by the user directly',
            };
          }
          const redLineUseCase:
            'browser_delete' | 'browser_send' | 'browser_click' | 'browser_type' =
            observed.includes('delete')
              ? 'browser_delete'
              : observed.includes('external_send')
                ? 'browser_send'
                : useCase;
          const redLineRisk: 'high' | 'medium' =
            redLineUseCase === 'browser_delete' || redLineUseCase === 'browser_send'
              ? 'high'
              : 'medium';
          const redLineSummary =
            redLineUseCase === 'browser_delete'
              ? `在 ${effectOrigin.replace(/^https?:\/\//, '')} 执行删除操作，需要你本次确认`
              : redLineUseCase === 'browser_send'
                ? `在 ${effectOrigin.replace(/^https?:\/\//, '')} 对外发送信息，需要你本次确认`
                : this.describeSiteImpact(effectOrigin, action, observed);
          const observedRequest = this.buildSiteBrowserAuthorizationRequest({
            session: row,
            request: input,
            useCase: redLineUseCase,
            origin: effectOrigin,
            effects: observed,
            action,
            riskTier: redLineRisk,
            impactSummary: redLineSummary,
            preferActiveApproval: true,
            deferConsumption: true,
            ...(effectiveOriginChannel ? { originChannel: effectiveOriginChannel } : {}),
          });
          if (!observedRequest) {
            throw new AiloraError(
              'ERR_POLICY_DENIED',
              'Browser interaction origin could not be determined safely',
            );
          }
          const retryAuth = await this.requireAuthorizer().authorize(observedRequest);
          const retry = await this.runExtensionAction(row, input, nowIso, { allowRedLine: true });
          if (retry.blocked) {
            if (retry.effects?.includes('password_field')) {
              const paused = this.updateSessionRow(
                row.id,
                { state: 'paused', pause_reason: 'login' },
                nowIso,
              );
              const updated = this.emitUpdate(
                paused,
                input.action,
                { pause_reason: 'login' },
                nowIso,
              );
              return {
                ok: false,
                session: updated,
                needs_takeover: true,
                reason: 'password_field',
                error:
                  'Password or sensitive credential fields must be entered by the user directly',
              };
            }
            throw new AiloraError(
              'ERR_POLICY_DENIED',
              'Browser extension action was blocked by the red-line host guard',
            );
          }
          if (retry.result.ok) {
            this.finalizeDeferredSiteAuthorization(retryAuth, observedRequest, row);
          }
          return retry.result;
        }
        if (execution.result.ok && extensionAuthorization && extensionRequest) {
          this.finalizeDeferredSiteAuthorization(extensionAuthorization, extensionRequest, row);
        }
        return execution.result;
      }
      // Interaction capabilities are authorized BEFORE any click/type is dispatched. A
      // fresh once approval or an explicit task/run/routine site grant with
      // allow_external_change covers non-payment interaction effects. Payment-capable
      // effects (form submits / unsafe HTTP methods) never match a site grant: the host
      // guard blocks them under a grant, reports the observed effect, and the flow below
      // escalates to a fresh once confirmation. Read-only site grants cover
      // navigation/snapshot/scroll/screenshot, not arbitrary DOM actions.
      const requestedEffects = SITE_GRANT_INTERACTION_EFFECTS;
      const interactionAuthorizationInput = {
        session: row,
        request: input,
        useCase,
        origin: effectOrigin,
        action,
        preferActiveApproval: true,
        deferConsumption: true,
        ...(effectiveOriginChannel ? { originChannel: effectiveOriginChannel } : {}),
      };
      const authorizationRequest = this.buildSiteBrowserAuthorizationRequest({
        ...interactionAuthorizationInput,
        effects: requestedEffects,
        impactSummary: this.describeSiteImpact(effectOrigin, action, SITE_ATTEMPT_EFFECTS),
      });
      if (!authorizationRequest) {
        throw new AiloraError(
          'ERR_POLICY_DENIED',
          'Browser interaction origin could not be determined safely',
        );
      }
      // Defer grant/approval consumption until the guarded action actually succeeds. A
      // blocked payment-capable attempt must never burn a reusable scope or a once approval.
      const authorization = await this.requireAuthorizer().authorize(authorizationRequest);
      const allowAllObserved = authorization.mode === 'approval';
      const execution = await this.performManagedAction(row, input, nowIso, {
        allowedEffects: allowAllObserved ? ['unknown'] : requestedEffects,
      });
      if (execution.blocked) {
        const observed = execution.effects ?? ['unknown'];
        // An unexpected/unknown effect (including popups and WebSockets) was blocked at the
        // host boundary. Never report the blocked attempt as success; authorize the observed
        // capability (normally a fresh once confirmation) before any retry.
        const observedRequest = this.buildSiteBrowserAuthorizationRequest({
          ...interactionAuthorizationInput,
          effects: observed,
          impactSummary: this.describeSiteImpact(effectOrigin, action, observed),
        });
        if (!observedRequest) {
          throw new AiloraError(
            'ERR_POLICY_DENIED',
            'Browser interaction origin could not be determined safely',
          );
        }
        const retryAuthorization = await this.requireAuthorizer().authorize(observedRequest);
        const retry = await this.performManagedAction(row, input, nowIso, {
          allowedEffects: observed,
        });
        if (retry.blocked) {
          throw new AiloraError(
            'ERR_POLICY_DENIED',
            'Browser action was blocked by the structured-effect host guard',
            {
              details: {
                reason_code: 'browser_action_blocked',
                agent_feedback:
                  'The browser action was blocked by the capabilities host guard because it produced an unexpected or unauthorized effect. Do not retry the same action; report it back to the user.',
                user_summary: '浏览器操作触发了未获授权的外部效果，已经拦下。',
              },
            },
          );
        }
        this.finalizeDeferredSiteAuthorization(retryAuthorization, observedRequest, row);
        this.recordActionResult(row.id, actor, input.action, retry.result, nowIso);
        return retry.result;
      }
      this.finalizeDeferredSiteAuthorization(authorization, authorizationRequest, row);
      this.recordActionResult(row.id, actor, input.action, execution.result, nowIso);
      return execution.result;
    }
    if (row.provider === 'extension-tab') {
      const { result } = await this.runExtensionAction(row, input, nowIso);
      if (result.ok && readOnlyDeferred) {
        this.finalizeDeferredSiteAuthorization(
          readOnlyDeferred.source,
          readOnlyDeferred.request,
          row,
        );
      }
      return result;
    }
    const unguarded = isPaymentInteraction || actor === 'user';
    const { result } = await this.performManagedAction(row, input, nowIso, {
      ...(unguarded ? { unguarded: true } : {}),
      actor,
      ...(effectiveOriginChannel ? { originChannel: effectiveOriginChannel } : {}),
    });
    if (result.ok && readOnlyDeferred) {
      this.finalizeDeferredSiteAuthorization(
        readOnlyDeferred.source,
        readOnlyDeferred.request,
        row,
      );
    }
    this.recordActionResult(row.id, actor, input.action, result, nowIso);
    return result;
  }

  private recordActionResult(
    sessionId: string,
    actor: 'agent' | 'user',
    action: BrowserActionRequest['action'],
    result: BrowserActionResult,
    nowIso: string,
  ): void {
    this.recordEvent(
      sessionId,
      actor,
      action,
      result.session.url,
      result.ok,
      result.error ? { error: result.error } : {},
      nowIso,
    );
  }

  listExtensionTabs(): ReadonlyArray<{
    readonly tab_id: string;
    readonly origin: string;
    readonly title: string;
    readonly token_id: string;
    readonly connected: boolean;
  }> {
    return this.bridge.listConnectedGrants().map((grant) => ({
      tab_id: grant.tab_id,
      origin: grant.origin,
      title: grant.title,
      token_id: grant.token_id,
      connected: grant.connected,
    }));
  }

  /**
   * Resolves validated locale & IANA timezone for managed Chrome contexts (ADR-0107).
   * Explicit browser-scoped env overrides (`AILORA_BROWSER_LOCALE` / `AILORA_BROWSER_TIMEZONE`)
   * take precedence over `user_state` so proxied regional exits stay coherent without altering
   * Ailora's UI language or user profile settings.
   */
  private resolveBrowserUserContext(): {
    readonly locale?: string | undefined;
    readonly timezoneId?: string | undefined;
  } {
    let rawLocale: string | undefined;
    let rawTimezone: string | undefined;
    try {
      const row = this.options.db
        .prepare('SELECT locale, timezone FROM user_state WHERE id = 1')
        .get() as { locale?: unknown; timezone?: unknown } | undefined;
      if (typeof row?.locale === 'string') rawLocale = row.locale.trim();
      if (typeof row?.timezone === 'string') rawTimezone = row.timezone.trim();
    } catch {
      // Lightweight fixtures without user_state fall back cleanly.
    }
    const explicitLocale =
      typeof this.options.browserLocale === 'string' && this.options.browserLocale.trim().length > 0
        ? this.options.browserLocale.trim()
        : undefined;
    const locale = explicitLocale
      ? normalizeBrowserLocale(explicitLocale)
      : rawLocale
        ? normalizeBrowserLocale(rawLocale)
        : undefined;
    const explicitTz =
      typeof this.options.browserTimezone === 'string' &&
      this.options.browserTimezone.trim().length > 0
        ? this.options.browserTimezone.trim()
        : undefined;
    const candidateTz =
      explicitTz ??
      (rawTimezone && rawTimezone.toLowerCase() !== 'local'
        ? rawTimezone
        : Intl.DateTimeFormat().resolvedOptions().timeZone || undefined);
    const timezoneId = candidateTz ? normalizeBrowserTimezone(candidateTz) : undefined;
    return {
      ...(locale ? { locale } : {}),
      ...(timezoneId ? { timezoneId } : {}),
    };
  }

  /**
   * Returns a secret-free live capability snapshot of the browser runtime for main-turn
   * and worker prompt discovery (no cookies, tokens, or vault handles are ever exposed).
   */
  getRuntimeStatus(nowMs = this.nowMs()): BrowserRuntimeStatus {
    const policyMode = this.options.connectorPolicy.get('browser');
    const cdpUrl = this.options.cdpUrl?.trim() ?? '';
    const localAvailable =
      this.engine.supportsLocalLaunch === true && (this.engine.isLocalBrowserAvailable?.() ?? true);
    const managedMode: BrowserRuntimeStatus['managed_mode'] =
      this.options.browserEnabled === false
        ? 'disabled'
        : cdpUrl
          ? 'remote_cdp'
          : localAvailable
            ? 'local_native'
            : 'unconfigured';
    const managedAvailable = managedMode === 'local_native' || managedMode === 'remote_cdp';
    const canRestoreSiteLogins =
      managedAvailable &&
      Boolean(this.options.loadBrowserSiteSecret) &&
      (this.options.canLoadBrowserSiteSecrets?.() ?? true);
    let savedLoginOrigins: string[] = [];
    if (canRestoreSiteLogins) {
      try {
        savedLoginOrigins = this.listSiteStates(nowMs)
          .map((item) => item.origin)
          .slice(0, 16);
      } catch {
        savedLoginOrigins = [];
      }
    }
    const grantedExtensionTabs = this.listExtensionTabs()
      .filter((tab) => tab.connected)
      .slice(0, 12)
      .map((tab) => ({
        tab_id: tab.tab_id,
        origin: tab.origin,
        title: tab.title,
      }));
    let activeSessions: BrowserRuntimeStatus['active_sessions'] = [];
    try {
      activeSessions = this.listSessions(true)
        .slice(0, 64)
        .map((session) => ({
          id: session.id,
          run_id: session.run_id,
          state: session.state,
          site: session.site,
          provider: session.provider,
        }));
    } catch {
      activeSessions = [];
    }
    return {
      managed_available: managedAvailable,
      managed_mode: managedMode,
      policy_mode: policyMode,
      saved_login_origins: savedLoginOrigins,
      granted_extension_tabs: grantedExtensionTabs,
      active_sessions: activeSessions,
    };
  }

  /** Lists non-secret metadata for active Vault-encrypted site login states (ADR-0065 / ADR-0104). */
  listSiteStates(nowMs = this.nowMs()): readonly BrowserSiteStateRecord[] {
    const nowIso = new Date(nowMs).toISOString();
    const rows = this.options.db
      .prepare(
        `SELECT * FROM browser_site_states
         WHERE expires_at IS NULL OR expires_at > ?
         ORDER BY COALESCE(last_used_at, updated_at) DESC, id DESC`,
      )
      .all(nowIso) as unknown as BrowserSiteStateRow[];
    return rows.map(rowToSiteState);
  }

  hasSavedSiteState(origin: string, nowMs = this.nowMs()): boolean {
    const normalized = normalizeAllowedOrigin(origin);
    if (!normalized) return false;
    const nowIso = new Date(nowMs).toISOString();
    const row = this.options.db
      .prepare(
        `SELECT id FROM browser_site_states
         WHERE origin = ? AND (expires_at IS NULL OR expires_at > ?)`,
      )
      .get(normalized, nowIso) as { id: string } | undefined;
    return Boolean(row);
  }

  private loadSiteStorageStateForOrigin(
    origin: string,
    nowMs: number,
  ): { readonly id: string; readonly state: unknown } | undefined {
    if (!this.options.loadBrowserSiteSecret) return undefined;
    const normalized = normalizeAllowedOrigin(origin);
    if (!normalized) return undefined;
    const nowIso = new Date(nowMs).toISOString();
    const row = this.options.db
      .prepare(
        `SELECT * FROM browser_site_states
         WHERE origin = ? AND (expires_at IS NULL OR expires_at > ?)`,
      )
      .get(normalized, nowIso) as BrowserSiteStateRow | undefined;
    if (!row) return undefined;
    try {
      const serialized = this.options.loadBrowserSiteSecret(row.vault_handle);
      if (!serialized) return undefined;
      return { id: row.id, state: JSON.parse(serialized) as unknown };
    } catch {
      return undefined;
    }
  }

  private touchSiteStateLastUsed(id: string, nowIso: string): void {
    try {
      this.options.db
        .prepare('UPDATE browser_site_states SET last_used_at = ?, updated_at = ? WHERE id = ?')
        .run(nowIso, nowIso, id);
    } catch {
      // Best-effort metadata timestamp update.
    }
  }

  /**
   * Explicitly persists the current managed session's origin-filtered Playwright `storageState`
   * inside SealedVault under the isolated `browser` namespace (ADR-0065 / ADR-0104).
   * Extension tabs and agent-initiated calls are strictly rejected.
   */
  async saveSiteLoginState(
    sessionId: string,
    actor: 'user' = 'user',
    ttlMs = SITE_STATE_DEFAULT_TTL_MS,
  ): Promise<BrowserSiteStateRecord> {
    if (actor !== 'user') {
      throw new AiloraError(
        'ERR_AUTH_FORBIDDEN',
        'Only explicit user action can save site login state',
      );
    }
    if (!this.options.saveBrowserSiteSecret) {
      throw new AiloraError(
        'ERR_VAULT_LOCKED',
        'Vault is not configured to store encrypted browser login states',
      );
    }
    const row = this.requireRow(sessionId);
    if (row.provider === 'extension-tab') {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Extension tabs never export cookies or storageState (ADR-0065)',
      );
    }
    if (row.state === 'closed') {
      throw new AiloraError('ERR_CONFLICT', `Browser session "${sessionId}" is already closed`);
    }
    const liveSnap = await this.engine.snapshot(sessionId);
    const targetOrigin = originFromUrl(liveSnap.url);
    if (!targetOrigin || isPrivateOrLocalUrl(liveSnap.url)) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Navigate to a public https:// or http:// website before saving login state',
      );
    }
    if (typeof this.engine.exportStorageState !== 'function') {
      throw new AiloraError(
        'ERR_VALIDATION',
        'This browser runtime does not support storageState export',
      );
    }
    const rawState = await this.engine.exportStorageState(sessionId, targetOrigin);
    const filtered = filterStorageStateForOrigin(rawState, targetOrigin);
    const localStorageItems = filtered.state.origins.reduce<number>((acc, entry) => {
      const list = (entry as { readonly localStorage?: unknown }).localStorage;
      return acc + (Array.isArray(list) ? list.length : 0);
    }, 0);
    if (filtered.cookieCount === 0 && localStorageItems === 0) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'No sign-in cookies or site storage were found on this page yet; sign in first before saving',
      );
    }
    const serialized = JSON.stringify(filtered.state);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_SITE_STORAGE_STATE_BYTES) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Site login state exceeds the 512 KiB encrypted storage limit',
      );
    }
    const nowMs = this.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAt = new Date(
      nowMs + Math.max(60_000, Math.min(ttlMs, 90 * 86_400_000)),
    ).toISOString();
    const existing = this.options.db
      .prepare('SELECT * FROM browser_site_states WHERE origin = ?')
      .get(targetOrigin) as BrowserSiteStateRow | undefined;
    const id = existing?.id ?? `bstate_${randomUUID().slice(0, 12)}`;
    const vaultHandle = existing?.vault_handle ?? `cred://browser_state_${id}`;
    const siteLabel = new URL(targetOrigin).hostname;
    this.authenticatedSessions.add(sessionId);
    this.options.saveBrowserSiteSecret(vaultHandle, serialized);
    withImmediateTx(this.options.db, () => {
      if (existing) {
        this.options.db
          .prepare(
            `UPDATE browser_site_states
             SET site_label = ?, cookie_count = ?, expires_at = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(siteLabel, filtered.cookieCount, expiresAt, nowIso, id);
      } else {
        this.options.db
          .prepare(
            `INSERT INTO browser_site_states (
               id, origin, site_label, vault_handle, cookie_count, expires_at, last_used_at, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
          )
          .run(
            id,
            targetOrigin,
            siteLabel,
            vaultHandle,
            filtered.cookieCount,
            expiresAt,
            nowIso,
            nowIso,
          );
      }
      appendAuditLog(this.options.db, {
        actor: 'browser:user',
        plane: 'orchestrator',
        action: 'browser.site_state.saved',
        targetRef: id,
        metadata: {
          origin: targetOrigin,
          cookie_count: filtered.cookieCount,
          expires_at: expiresAt,
        },
        timestamp: nowIso,
      });
    });
    const savedRow = this.options.db
      .prepare('SELECT * FROM browser_site_states WHERE id = ?')
      .get(id) as unknown as BrowserSiteStateRow;
    return rowToSiteState(savedRow);
  }

  deleteSiteState(id: string, actor = 'user'): boolean {
    const existing = this.options.db
      .prepare('SELECT * FROM browser_site_states WHERE id = ?')
      .get(id) as BrowserSiteStateRow | undefined;
    if (!existing) return false;
    const nowIso = new Date(this.nowMs()).toISOString();
    withImmediateTx(this.options.db, () => {
      this.options.db.prepare('DELETE FROM browser_site_states WHERE id = ?').run(id);
      appendAuditLog(this.options.db, {
        actor,
        plane: 'orchestrator',
        action: 'browser.site_state.revoked',
        targetRef: id,
        metadata: { origin: existing.origin },
        timestamp: nowIso,
      });
    });
    try {
      this.options.deleteBrowserSiteSecret?.(existing.vault_handle);
    } catch {
      // Best-effort vault cleanup after DB row commit.
    }
    return true;
  }

  /** Returns live state payload (session, tabs, viewport, saved-login indicator) for `/ws/browser/:id`. */
  async getLiveState(sessionId: string): Promise<{
    readonly session: BrowserSessionRecord;
    readonly tabs: readonly BrowserTabInfo[];
    readonly viewport: { readonly width: number; readonly height: number };
    readonly has_saved_login: boolean;
  }> {
    const row = this.requireRow(sessionId);
    const rawTabs =
      row.provider !== 'extension-tab' &&
      row.state !== 'closed' &&
      typeof this.engine.listTabs === 'function'
        ? await this.engine.listTabs(sessionId).catch(() => [])
        : [];
    const secrets = this.sessionSecrets.get(sessionId);
    const tabs =
      secrets && secrets.size > 0
        ? (this.redactSessionSnapshot(sessionId, {
            url: row.url,
            title: row.title,
            text: '',
            is_login_page: false,
            has_captcha: false,
            looks_like_payment: false,
            tabs: [...rawTabs],
          }).tabs ?? rawTabs)
        : rawTabs;
    const viewport =
      typeof this.engine.getViewportSize === 'function'
        ? this.engine.getViewportSize(sessionId)
        : { width: 1280, height: 800 };
    const currentOrigin = originFromUrl(row.url);
    return {
      session: rowToSession(row),
      tabs,
      viewport,
      has_saved_login: currentOrigin ? this.hasSavedSiteState(currentOrigin) : false,
    };
  }

  subscribeLiveState(sessionId: string, listener: () => void): () => void {
    let set = this.liveStateListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.liveStateListeners.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      const current = this.liveStateListeners.get(sessionId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.liveStateListeners.delete(sessionId);
      }
    };
  }

  private notifyLiveState(sessionId: string): void {
    const listeners = this.liveStateListeners.get(sessionId);
    if (!listeners || listeners.size === 0) return;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  private handleEngineLiveNavigation(sessionId: string, rawUrl: string, rawTitle: string): void {
    const row = this.getRow(sessionId);
    if (!row || row.state === 'closed') return;
    const redacted = this.redactSessionSnapshot(sessionId, {
      url: rawUrl,
      title: rawTitle,
      text: '',
      is_login_page: false,
      has_captcha: false,
      looks_like_payment: false,
    });
    const nextUrl = redacted.url.trim();
    const nextTitle = redacted.title.trim();
    const isAllowedPublicHttpUrl = Boolean(
      nextUrl &&
      nextUrl !== 'about:blank' &&
      /^https?:\/\//i.test(nextUrl) &&
      !isPrivateOrLocalUrl(nextUrl),
    );
    const isInternalOrErrorUrl = Boolean(
      nextUrl && nextUrl !== 'about:blank' && !isAllowedPublicHttpUrl,
    );
    const urlChanged = isAllowedPublicHttpUrl && nextUrl !== row.url;
    const titleChanged = Boolean(nextTitle && !isInternalOrErrorUrl && nextTitle !== row.title);
    if (urlChanged || titleChanged) {
      const nowIso = new Date(this.nowMs()).toISOString();
      const nextSite = urlChanged ? siteFromUrl(nextUrl) || row.site : row.site;
      // ADR-0112 (B5): while the human is driving in user_takeover, synchronize validated
      // public origins on the same base domain (e.g. SSO subdomain redirects) or unrestricted
      // sessions into allowed_domains_json so handback never fails with ERR_SSRF_BLOCKED.
      let nextAllowedDomainsJson: string | undefined;
      if (urlChanged && row.state === 'user_takeover') {
        const navOrigin = originFromUrl(nextUrl);
        if (navOrigin) {
          const allowed = parseStringArray(row.allowed_domains_json);
          const sameBase =
            allowed.length === 0 ||
            allowed.some((entry) => isSameBaseDomainOrigin(entry, navOrigin));
          if (sameBase && !allowed.includes(navOrigin)) {
            nextAllowedDomainsJson = JSON.stringify([...allowed, navOrigin].slice(0, 24));
          }
        }
      }
      const updated = this.updateSessionRow(
        sessionId,
        {
          ...(urlChanged ? { url: nextUrl, site: nextSite } : {}),
          ...(titleChanged ? { title: nextTitle } : {}),
          ...(nextAllowedDomainsJson ? { allowed_domains_json: nextAllowedDomainsJson } : {}),
        },
        nowIso,
      );
      this.emitUpdate(updated, 'navigate', {}, nowIso);
    }
    this.notifyLiveState(sessionId);
  }

  /** Releases any mouse buttons held during an interrupted live takeover WebSocket session (ADR-0106). */
  async releaseHeldLiveInputs(sessionId: string): Promise<void> {
    const row = this.getRow(sessionId);
    if (!row || row.state !== 'user_takeover' || row.provider === 'extension-tab') return;
    await this.engine.releaseHeldLiveInputs?.(sessionId);
  }

  async subscribeLiveFrames(
    sessionId: string,
    listener: BrowserLiveFrameListener,
  ): Promise<() => void> {
    const row = this.requireRow(sessionId);
    if (row.state === 'closed') {
      throw new AiloraError('ERR_CONFLICT', `Browser session "${sessionId}" is already closed`);
    }
    if (row.provider === 'extension-tab') {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Live screencast is available for managed browser sessions only',
      );
    }
    if (typeof this.engine.subscribeLiveFrames !== 'function') {
      return () => undefined;
    }
    return await this.engine.subscribeLiveFrames(sessionId, listener);
  }

  /**
   * Handles authenticated user live-view input over `/ws/browser/:id`.
   * Strictly refuses any control input unless `state === 'user_takeover'`.
   * Typed text/keys are forwarded directly to the page in memory—never persisted or logged.
   */
  async handleLiveClientFrame(
    sessionId: string,
    frame: BrowserLiveClientFrame,
  ): Promise<{ readonly stateChanged: boolean }> {
    const row = this.requireRow(sessionId);
    if (row.state === 'closed') {
      throw new AiloraError('ERR_CONFLICT', `Browser session "${sessionId}" is already closed`);
    }
    if (row.state !== 'user_takeover') {
      throw new AiloraError(
        'ERR_BROWSER_TAKEOVER_REQUIRED',
        'Switch to takeover mode before interacting with the remote browser',
      );
    }
    if (row.provider === 'extension-tab') {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Direct live input is available for managed browser sessions only',
      );
    }
    const nowIso = new Date(this.nowMs()).toISOString();
    if (frame.type === 'nav') {
      if (frame.action === 'goto') {
        const raw = frame.url?.trim() ?? '';
        if (!raw) throw new AiloraError('ERR_VALIDATION', 'URL is required');
        const normalizedUrl = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
        await this.performAction({
          session_id: sessionId,
          action: 'navigate',
          url: normalizedUrl,
          actor: 'user',
        });
        return { stateChanged: true };
      }
      if (frame.action === 'back') {
        await this.performAction({ session_id: sessionId, action: 'back', actor: 'user' });
        return { stateChanged: true };
      }
      if (frame.action === 'forward' && typeof this.engine.goForward === 'function') {
        try {
          const snap = await this.engine.goForward(sessionId);
          const applied = this.applySnapshot(sessionId, snap, nowIso);
          this.emitUpdate(applied.row, 'forward', {}, nowIso);
          return { stateChanged: true };
        } catch (err) {
          if (err instanceof AiloraError && err.code === 'ERR_CONNECTOR_RATE_LIMITED') {
            const stopped = this.updateSessionRow(
              sessionId,
              { state: 'paused', pause_reason: 'rate_limited' },
              nowIso,
            );
            this.recordEvent(
              sessionId,
              'user',
              'forward',
              row.url,
              false,
              { hard_stop: true, reason: 'rate_limited' },
              nowIso,
            );
            this.emitUpdate(stopped, 'rate_limited', { hard_stop: true }, nowIso);
            return { stateChanged: true };
          }
          throw err;
        }
      }
      if (frame.action === 'reload' && typeof this.engine.reload === 'function') {
        try {
          const snap = await this.engine.reload(sessionId);
          const applied = this.applySnapshot(sessionId, snap, nowIso);
          this.emitUpdate(applied.row, 'reload', {}, nowIso);
          return { stateChanged: true };
        } catch (err) {
          if (err instanceof AiloraError && err.code === 'ERR_CONNECTOR_RATE_LIMITED') {
            const stopped = this.updateSessionRow(
              sessionId,
              { state: 'paused', pause_reason: 'rate_limited' },
              nowIso,
            );
            this.recordEvent(
              sessionId,
              'user',
              'reload',
              row.url,
              false,
              { hard_stop: true, reason: 'rate_limited' },
              nowIso,
            );
            this.emitUpdate(stopped, 'rate_limited', { hard_stop: true }, nowIso);
            return { stateChanged: true };
          }
          throw err;
        }
      }
      return { stateChanged: false };
    }
    if (frame.type === 'tab') {
      if (frame.action === 'switch' && frame.index !== undefined) {
        await this.performAction({
          session_id: sessionId,
          action: 'tabs',
          tab_action: 'switch',
          tab_index: frame.index,
          actor: 'user',
        });
        return { stateChanged: true };
      }
      if (frame.action === 'close' && frame.index !== undefined) {
        await this.performAction({
          session_id: sessionId,
          action: 'tabs',
          tab_action: 'close',
          tab_index: frame.index,
          actor: 'user',
        });
        return { stateChanged: true };
      }
      if (frame.action === 'new') {
        const raw = frame.url?.trim();
        const normalizedUrl = raw
          ? /^https?:\/\//i.test(raw)
            ? raw
            : `https://${raw}`
          : undefined;
        await this.performAction({
          session_id: sessionId,
          action: 'tabs',
          tab_action: 'new',
          ...(normalizedUrl ? { url: normalizedUrl } : {}),
          actor: 'user',
        });
        return { stateChanged: true };
      }
      return { stateChanged: false };
    }
    if (frame.type === 'ping' || frame.type === 'frame_ack') return { stateChanged: false };
    if (frame.type === 'resize') {
      if (typeof this.engine.resizeViewport === 'function') {
        await this.engine.resizeViewport(sessionId, frame.width, frame.height);
        return { stateChanged: true };
      }
      return { stateChanged: false };
    }
    await this.engine.dispatchLiveInput?.(sessionId, frame);
    return { stateChanged: false };
  }

  private snapshotFromBridgeResult(
    session: BrowserSessionRow,
    raw: Record<string, unknown>,
  ): BrowserSnapshot {
    const rawTabs = Array.isArray(raw['tabs']) ? raw['tabs'] : undefined;
    const tabs = rawTabs
      ?.filter((entry): entry is Record<string, unknown> =>
        Boolean(entry && typeof entry === 'object'),
      )
      .map((entry, idx) => ({
        index: typeof entry['index'] === 'number' ? entry['index'] : idx,
        url: typeof entry['url'] === 'string' ? entry['url'] : '',
        title: typeof entry['title'] === 'string' ? entry['title'] : '',
        active: entry['active'] === true,
      }))
      .slice(0, 64);
    const resolvedUrl = typeof raw['url'] === 'string' && raw['url'] ? raw['url'] : session.url;
    const inferredPaymentUrl = (() => {
      try {
        return /(?:^|\/)(?:checkout|payment|pay|billing|order\/confirm|cart)(?:\/|$|\?)/i.test(
          new URL(resolvedUrl).pathname,
        );
      } catch {
        return false;
      }
    })();
    const looksLikePayment =
      raw['looks_like_payment'] === true ||
      (raw['looks_like_payment'] === undefined && inferredPaymentUrl);
    return {
      url: resolvedUrl,
      title: typeof raw['title'] === 'string' ? raw['title'] : session.title,
      text: typeof raw['text'] === 'string' ? raw['text'] : '',
      ...(typeof raw['aria_snapshot'] === 'string' && raw['aria_snapshot'].trim()
        ? { aria_snapshot: raw['aria_snapshot'] }
        : {}),
      ...(tabs && tabs.length > 0 ? { tabs } : {}),
      is_login_page: raw['is_login_page'] === true,
      has_captcha: raw['has_captcha'] === true,
      looks_like_payment: looksLikePayment,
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
    options?: {
      readonly allowRedLine?: boolean | undefined;
      readonly preflightOnly?: boolean | undefined;
    },
  ): Promise<{
    readonly result: BrowserActionResult;
    readonly blocked?: boolean | undefined;
    readonly effects?: readonly BrowserStructuredEffect[] | undefined;
  }> {
    const boundTokenId = this.sessionBridgeTokens.get(session.id);
    const initialGrant = (
      boundTokenId ? this.bridge.listActiveGrants(boundTokenId) : this.bridge.listActiveGrants()
    ).find((g) => g.tab_id === session.tab_id);
    let raw: Record<string, unknown>;
    try {
      raw = await this.bridge.dispatchAction({
        ...(boundTokenId ? { tokenId: boundTokenId } : {}),
        tabId: session.tab_id ?? '',
        action: input.action,
        ...(input.url ? { url: input.url } : {}),
        ...(input.action !== 'press_key' && input.ref ? { ref: input.ref } : {}),
        ...(input.action !== 'press_key' && input.selector ? { selector: input.selector } : {}),
        ...(input.text !== undefined ? { text: input.text } : {}),
        ...(input.key ? { key: input.key } : {}),
        ...(input.value !== undefined ? { value: input.value } : {}),
        ...(input.submit !== undefined ? { submit: input.submit } : {}),
        ...(input.wait_ms !== undefined ? { wait_ms: input.wait_ms } : {}),
        ...(input.tab_action ? { tab_action: input.tab_action } : {}),
        ...(input.tab_index !== undefined ? { tab_index: input.tab_index } : {}),
        ...(input.direction ? { direction: input.direction } : {}),
        ...(options?.allowRedLine === true ? { allow_red_line: true } : {}),
        ...(options?.preflightOnly === true ? { preflight_only: true } : {}),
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
          result: {
            ok: false,
            session: updated,
            hard_stop: true,
            reason: 'rate_limited',
            error: err.message,
          },
        };
      }
      throw err;
    }
    if (raw['blocked'] === true) {
      const allowedEffectSet = new Set<BrowserStructuredEffect>([
        'read_only',
        'form_submit',
        'upload',
        'download',
        'unsafe_http_method',
        'delete',
        'external_send',
        'password_field',
        'unknown',
      ]);
      const rawEffects = Array.isArray(raw['effects']) ? raw['effects'] : [];
      const parsedEffects = rawEffects.filter(
        (e): e is BrowserStructuredEffect =>
          typeof e === 'string' && allowedEffectSet.has(e as BrowserStructuredEffect),
      );
      const effects: readonly BrowserStructuredEffect[] =
        parsedEffects.length > 0 ? parsedEffects : ['unknown'];
      return {
        result: {
          ok: false,
          session: rowToSession(session),
          reason: typeof raw['reason'] === 'string' ? raw['reason'] : 'red_line_blocked',
          error: 'Extension action paused for red-line confirmation',
        },
        blocked: true,
        effects,
      };
    }
    if (input.action === 'screenshot' && typeof raw['screenshot_b64'] === 'string') {
      const liveUrl = typeof raw['url'] === 'string' ? raw['url'].trim() : '';
      if (!liveUrl || liveUrl === 'about:blank') {
        throw new AiloraError(
          'ERR_POLICY_DENIED',
          'Extension screenshot response omitted a verifiable live tab URL',
        );
      }
      await this.assertUrlAllowed(session, liveUrl, 'agent');
      const data = Buffer.from(raw['screenshot_b64'], 'base64');
      const relPath = this.saveScreenshot(session, data, nowIso);
      const current = this.updateSessionRow(session.id, { url: liveUrl }, nowIso);
      const updated = this.emitUpdate(current, 'screenshot', { screenshot_path: relPath }, nowIso);
      this.recordEvent(session.id, 'agent', 'screenshot', liveUrl, true, {}, nowIso);
      return {
        result: {
          ok: true,
          session: updated,
          screenshot_path: relPath,
          screenshot_b64: raw['screenshot_b64'],
        },
      };
    }
    let pendingTabId: string | undefined;
    if (input.action === 'tabs' && typeof raw['active_tab_id'] === 'string') {
      const nextTabId = raw['active_tab_id'].trim();
      if (nextTabId && nextTabId !== session.tab_id) {
        const nextGrant = this.bridge
          .listConnectedGrants()
          .find(
            (g) =>
              g.connected &&
              g.tab_id === nextTabId &&
              (!boundTokenId || g.token_id === boundTokenId) &&
              (!initialGrant || g.token_id === initialGrant.token_id),
          );
        if (!nextGrant) {
          throw new AiloraError(
            'ERR_POLICY_DENIED',
            `Extension tab switch target "${nextTabId}" is not an active companion grant`,
          );
        }
        pendingTabId = nextTabId;
      }
    }
    const candidateSession: BrowserSessionRow = pendingTabId
      ? { ...session, tab_id: pendingTabId }
      : session;
    // ADR-0112 (BLOCK-NEW-1, MAJOR-3): Only explicit `tabs(switch)` / `tabs(close)` to an
    // existing user-opened group tab may rely on that target tab's grant; `tabs(new)` MUST
    // exclude `candidateSession.tab_id` so an agent-opened tab redirecting cross-origin cannot
    // self-grant. Validate `assertUrlAllowed` BEFORE persisting `tab_id` to SQLite so rejected
    // tab switches never leave `browser_sessions.tab_id` pointing at an unallowed tab.
    const switchedToDistinctTab =
      input.action === 'tabs' &&
      (input.tab_action === 'switch' || input.tab_action === 'close') &&
      Boolean(pendingTabId);
    const snapshot = this.snapshotFromBridgeResult(candidateSession, raw);
    if (snapshot.url && snapshot.url !== 'about:blank') {
      await this.assertUrlAllowed(candidateSession, snapshot.url, 'agent', {
        excludeTabId: switchedToDistinctTab ? session.tab_id : candidateSession.tab_id,
      });
    }
    const currentSession = pendingTabId
      ? this.updateSessionRow(session.id, { tab_id: pendingTabId }, nowIso)
      : session;
    const applied = this.applySnapshot(currentSession.id, snapshot, nowIso);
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
      result: {
        ok: true,
        session: updated,
        url: safe.url,
        title: safe.title,
        text: safe.text,
        ...(safe.aria_snapshot ? { aria_snapshot: safe.aria_snapshot } : {}),
        ...(safe.tabs ? { tabs: safe.tabs } : {}),
        ...(applied.pausedReason ? { needs_takeover: true, reason: applied.pausedReason } : {}),
      },
    };
  }
}
