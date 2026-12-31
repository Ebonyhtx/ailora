import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { parse as parseDomain } from 'tldts';
import {
  BrowserSessionRecordSchema,
  BrowserSiteStateRecordSchema,
  isBlockedIpAddress,
  isInternalEgressHostname,
  normalizeOrigin,
  originFromUrl,
  wrapUntrustedExternalContent,
  type BrowserSessionRecord,
  type BrowserSiteStateRecord,
  type BrowserSnapshot,
  type BrowserStructuredEffect,
  type BrowserTabInfo,
} from '@ailora/protocol';
import {
  MAX_ARIA_SNAPSHOT_UNTRUSTED_CHARS,
  MAX_SNAPSHOT_TEXT_CHARS,
  type BrowserSessionRow,
  type BrowserSiteStateRow,
} from './types.js';

function isIpOrLocalHost(hostname: string): boolean {
  if (!hostname || hostname === 'localhost' || !hostname.includes('.')) return true;
  if (hostname.includes(':')) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)) return true;
  return false;
}

/**
 * Resolves the registrable base domain (eTLD+1) using Mozilla's Public Suffix List via `tldts`
 * with `allowPrivateDomains: true` so multi-tenant hosting suffixes (`github.io`, `vercel.app`,
 * `pages.dev`, `onrender.com`, etc.) and multi-label ccTLDs isolate per tenant automatically.
 */
function registrableBaseDomain(hostname: string): string | null {
  const clean = hostname.toLowerCase().replace(/\.+$/, '');
  if (isIpOrLocalHost(clean)) return null;
  const parsed = parseDomain(clean, { allowPrivateDomains: true });
  if (parsed.isIp || !parsed.domain) return null;
  return parsed.domain;
}

export function isSameBaseDomainOrigin(originA: string, originB: string): boolean {
  try {
    const urlA = new URL(originA);
    const urlB = new URL(originB);
    // Require exact scheme and port parity (never downgrade https -> http or hop ports).
    if (urlA.protocol !== urlB.protocol) return false;
    if (urlA.port !== urlB.port) return false;
    const hostA = urlA.hostname.toLowerCase().replace(/\.+$/, '');
    const hostB = urlB.hostname.toLowerCase().replace(/\.+$/, '');
    if (hostA === hostB) return true;
    const baseA = registrableBaseDomain(hostA);
    const baseB = registrableBaseDomain(hostB);
    if (!baseA || !baseB) return false;
    return baseA === baseB;
  } catch {
    return false;
  }
}

export function parseStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.map((v) => String(v)) : [];
  } catch {
    return [];
  }
}

export function parseSnapshot(raw: string): BrowserSnapshot | null {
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

export function rowToSession(row: BrowserSessionRow): BrowserSessionRecord {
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

export function siteFromUrl(rawUrl: string): string {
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

export function normalizeAllowedOrigin(raw: string): string | null {
  return normalizeOrigin(raw, { assumeHttps: true });
}

export function originMatchesAllowedDomains(rawUrl: string, allowed: readonly string[]): boolean {
  if (allowed.length === 0) return false;
  const origin = originFromUrl(rawUrl);
  if (!origin) return false;
  return allowed.some((raw) => normalizeAllowedOrigin(raw) === origin);
}

export function rowToSiteState(row: BrowserSiteStateRow): BrowserSiteStateRecord {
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

/**
 * RFC 6265 strict cookie applicability check for `targetHost`:
 * - Host-only cookies (no leading `.`) match ONLY exact `targetHost`.
 * - Explicit domain cookies (leading `.`) match `targetHost` or a registrable parent domain of
 *   `targetHost` (NEVER child subdomains, IP literals, or ICANN/private public suffixes per PSL).
 */
export function cookieDomainMatchesHost(cookieDomain: string, targetHost: string): boolean {
  const raw = cookieDomain.trim().toLowerCase().replace(/\.+$/, '');
  const normalizedTarget = targetHost
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, '');
  if (!raw || !normalizedTarget) return false;
  if (!raw.startsWith('.')) {
    return raw === normalizedTarget;
  }
  const bare = raw.slice(1);
  if (!bare || bare.startsWith('.')) return false;
  if (isIpLiteralHost(normalizedTarget) || isIpLiteralHost(bare)) return false;
  const parsedBare = parseDomain(bare, { allowPrivateDomains: true });
  if (parsedBare.isIp || !parsedBare.domain) return false;
  if (bare === normalizedTarget) return true;
  return normalizedTarget.endsWith(`.${bare}`);
}

export function filterStorageStateForOrigin(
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

export function sanitizeVerificationRunId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  if (/^[a-zA-Z0-9_-]{3,64}$/.test(cleaned)) return cleaned;
  return `verify_${randomUUID().slice(0, 8)}`;
}

export function ensureUntrustedText(snapshot: BrowserSnapshot): BrowserSnapshot {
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

export function describeSiteImpact(
  origin: string,
  _action: 'click' | 'type',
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

export function currentSiteOrigin(session: BrowserSessionRow): string {
  const origin = originFromUrl(session.url);
  if (origin && origin !== 'about:blank') return origin;
  if (session.provider === 'extension-tab') {
    const siteOrigin = originFromUrl(session.site);
    if (siteOrigin && siteOrigin !== 'about:blank') return siteOrigin;
  }
  return '';
}
