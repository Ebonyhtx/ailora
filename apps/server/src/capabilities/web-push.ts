import { Agent as HttpsAgent } from 'node:https';
import { isIP } from 'node:net';
import type { Logger } from 'pino';
import {
  generateVAPIDKeys,
  sendNotification as webPushSendNotification,
  WebPushError,
  type PushSubscription as WebPushSubscription,
  type RequestOptions as WebPushRequestOptions,
  type SendResult,
} from 'web-push';
import { AiloraError, isEgressEligibleHostname, normalizeEgressHostname } from '@ailora/protocol';
import {
  validateOutboundUrl,
  type DnsLookupFn,
  type ResolvedAddress,
  type SealedVault,
} from '../vault/index.js';

export const WEB_PUSH_VAPID_PRIVATE_HANDLE = 'cred://web_push_vapid_private' as const;
export const WEB_PUSH_DEFAULT_SUBJECT = 'https://ailora.cloud' as const;
export const WEB_PUSH_SEND_TIMEOUT_MS = 10_000;
export const WEB_PUSH_DEFAULT_TTL_SECONDS = 3_600;
const MAX_PUSH_ENDPOINT_LENGTH = 2048;
const BASE64URL_RE = /^[A-Za-z0-9_-]+={0,2}$/;

export type PushNotificationKind = 'approval' | 'checkpoint' | 'run_alert' | 'test';

export interface RedactedPushPayload {
  readonly title: string;
  readonly body: string;
  readonly url: string;
  readonly tag: string;
}

export interface PushSubscriptionRecord {
  readonly id: string;
  readonly device_id: string;
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly user_agent: string;
  readonly enabled: number;
  readonly last_error_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface PushStorePort {
  getVapidPublicKey(): string | null;
  setVapidPublicKey(publicKey: string, nowIso?: string): void;
  deleteVapidPublicKey(): void;
  upsertSubscription(input: {
    readonly deviceId: string;
    readonly endpoint: string;
    readonly p256dh: string;
    readonly auth: string;
    readonly userAgent?: string | undefined;
    readonly nowIso?: string | undefined;
  }): PushSubscriptionRecord;
  deleteSubscription(deviceId: string, endpoint?: string | undefined): number;
  deleteByEndpoint(endpoint: string): number;
  deleteForDevice(deviceId: string): number;
  deleteAll(): number;
  listActiveSubscriptions(filter?: {
    readonly deviceId?: string | undefined;
    readonly endpoint?: string | undefined;
  }): readonly PushSubscriptionRecord[];
  countForDevice(deviceId: string): number;
  hasSubscription(deviceId: string, endpoint?: string | undefined): boolean;
  markDeliveryError(endpoint: string, nowIso?: string): void;
  clearDeliveryError(endpoint: string, nowIso?: string): void;
}

export interface PushVaultPort {
  readonly isUnlocked: boolean;
  setSecret(
    handle: string,
    plaintext: string,
    options?: { readonly namespace?: 'push' | undefined },
  ): void;
  getSecretForNamespace(handle: string, namespace: 'push'): string;
  deleteSecretForNamespace(handle: string, namespace: 'push'): boolean;
}

export interface VapidKeyPair {
  readonly publicKey: string;
  readonly privateKey: string;
}

export interface WebPushDriver {
  generateVAPIDKeys(): VapidKeyPair;
  sendNotification(
    subscription: WebPushSubscription,
    payload: string,
    options: WebPushRequestOptions,
  ): Promise<SendResult>;
}

export interface PushStatusResult {
  readonly supported: boolean;
  readonly public_key: string | null;
  readonly subscribed: boolean;
  readonly subscription_count: number;
}

export interface PushSubscribeInput {
  readonly deviceId: string;
  readonly endpoint: string;
  readonly keys: {
    readonly p256dh: string;
    readonly auth: string;
  };
  readonly userAgent?: string | undefined;
}

export interface PushSubscribeResult {
  readonly ok: true;
  readonly subscribed: true;
  readonly subscription_count: number;
}

export interface PushUnsubscribeResult {
  readonly ok: true;
  readonly subscribed: false;
  readonly subscription_count: number;
}

export interface PushDeliverySummary {
  readonly sent: number;
  readonly failed: number;
  readonly removed: number;
}

export interface PushTestResult extends PushDeliverySummary {
  readonly ok: true;
}

export interface PushCapsuleTriggerEvent {
  readonly kind: 'approval' | 'checkpoint' | 'run_alert' | 'digest';
  readonly requiresExplicitApproval: boolean;
  readonly userRequested: boolean;
  readonly proactiveRemindersEnabled: boolean;
}

export interface ValidatedPushEndpoint {
  readonly url: URL;
  readonly endpoint: string;
  readonly hostname: string;
  readonly pinnedAddress: string;
  readonly family: 4 | 6;
  readonly resolvedAddresses: readonly ResolvedAddress[];
}

export interface WebPushServiceOptions {
  readonly store: PushStorePort;
  readonly vault: Pick<
    SealedVault,
    'isUnlocked' | 'setSecret' | 'getSecretForNamespace' | 'deleteSecretForNamespace'
  >;
  readonly publicOrigin?: string | undefined;
  readonly logger?: Logger | undefined;
  readonly driver?: WebPushDriver | undefined;
  readonly dnsLookup?: DnsLookupFn | undefined;
  readonly sendTimeoutMs?: number | undefined;
}

const DEFAULT_WEB_PUSH_DRIVER: WebPushDriver = {
  generateVAPIDKeys: () => generateVAPIDKeys(),
  sendNotification: (subscription, payload, options) =>
    webPushSendNotification(subscription, payload, options),
};

/**
 * Returns strictly redacted lock-screen notification payloads (ADR-0120).
 * Never carries chat messages, email subjects/senders, approval arguments, titles, or internal IDs.
 */
export function buildRedactedPushPayload(kind: PushNotificationKind): RedactedPushPayload {
  switch (kind) {
    case 'approval':
    case 'checkpoint':
      return {
        title: 'Ailora · 有事等你确认',
        body: '有一项请求等待你确认',
        url: '/#approvals',
        tag: 'ailora-approval',
      };
    case 'run_alert':
      return {
        title: 'Ailora · 托付的事做好了',
        body: '后台任务有了新进展',
        url: '/',
        tag: 'ailora-update',
      };
    case 'test':
      return {
        title: 'Ailora · 锁屏提醒已就绪',
        body: '这是一条测试通知',
        url: '/',
        tag: 'ailora-test',
      };
  }
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validates a browser PushSubscription endpoint strictly against SSRF and private-network targets:
 * requires `https:`, forbids embedded credentials, forbids IP literals / localhost / private suffixes,
 * and resolves DNS via `validateOutboundUrl` with zero private-host exceptions.
 */
export async function validatePushEndpoint(
  rawEndpoint: string,
  options: { readonly dnsLookup?: DnsLookupFn | undefined } = {},
): Promise<ValidatedPushEndpoint> {
  if (
    typeof rawEndpoint !== 'string' ||
    rawEndpoint.length === 0 ||
    rawEndpoint.length > MAX_PUSH_ENDPOINT_LENGTH ||
    rawEndpoint !== rawEndpoint.trim() ||
    hasControlChars(rawEndpoint)
  ) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid push subscription endpoint');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawEndpoint);
  } catch (error) {
    throw new AiloraError('ERR_VALIDATION', 'Malformed push subscription endpoint URL', {
      cause: error,
    });
  }

  if (parsed.protocol !== 'https:') {
    throw new AiloraError('ERR_SSRF_BLOCKED', 'Push subscription endpoint must use https://');
  }
  if (parsed.username || parsed.password) {
    throw new AiloraError(
      'ERR_SSRF_BLOCKED',
      'Push subscription endpoint must not contain embedded credentials',
    );
  }

  const hostname = normalizeEgressHostname(parsed.hostname);
  if (!hostname || isIP(hostname) !== 0 || !isEgressEligibleHostname(hostname)) {
    throw new AiloraError(
      'ERR_SSRF_BLOCKED',
      `Disallowed push subscription endpoint host "${hostname || parsed.hostname}"`,
    );
  }

  const validated = await validateOutboundUrl(parsed.toString(), {
    ...(options.dnsLookup ? { dnsLookup: options.dnsLookup } : {}),
  });

  const resolvedAddresses =
    validated.resolvedAddresses && validated.resolvedAddresses.length > 0
      ? validated.resolvedAddresses
      : [{ address: validated.pinnedAddress, family: validated.family }];

  return {
    url: validated.url,
    endpoint: validated.url.toString(),
    hostname,
    pinnedAddress: validated.pinnedAddress,
    family: validated.family,
    resolvedAddresses,
  };
}

function validatePushKeyField(
  value: string,
  fieldName: 'p256dh' | 'auth',
  minLen: number,
  maxLen: number,
): string {
  const trimmed = value.trim();
  if (trimmed.length < minLen || trimmed.length > maxLen || !BASE64URL_RE.test(trimmed)) {
    throw new AiloraError('ERR_VALIDATION', `Invalid Web Push key "${fieldName}"`);
  }
  return trimmed;
}

function resolveVapidSubject(publicOrigin: string | undefined): string {
  if (!publicOrigin) return WEB_PUSH_DEFAULT_SUBJECT;
  try {
    const parsed = new URL(publicOrigin);
    const host = normalizeEgressHostname(parsed.hostname);
    if (
      parsed.protocol === 'https:' &&
      host &&
      isIP(host) === 0 &&
      isEgressEligibleHostname(host)
    ) {
      return parsed.origin;
    }
  } catch {
    // Fall back to canonical RFC 8292 HTTPS subject for local/IP-only deployments.
  }
  return WEB_PUSH_DEFAULT_SUBJECT;
}

function createPinnedHttpsAgent(target: ValidatedPushEndpoint): HttpsAgent {
  const addresses = target.resolvedAddresses;
  const families = new Set(addresses.map((entry) => entry.family));
  const singleFamily: 4 | 6 | undefined = families.size === 1 ? addresses[0]?.family : undefined;
  return new HttpsAgent({
    keepAlive: false,
    maxSockets: 1,
    ...(singleFamily !== undefined ? { family: singleFamily } : { autoSelectFamily: true }),
    lookup: (
      _lookupHost: string,
      lookupOptions: unknown,
      callback: (
        err: NodeJS.ErrnoException | null,
        address: string | Array<{ address: string; family: number }>,
        family?: number,
      ) => void,
    ) => {
      const wantsAll =
        typeof lookupOptions === 'object' &&
        lookupOptions !== null &&
        (lookupOptions as { all?: boolean }).all === true;
      if (wantsAll) {
        callback(
          null,
          addresses.map((entry) => ({ address: entry.address, family: entry.family })),
        );
      } else {
        const first = addresses[0];
        if (!first) {
          callback(new Error('No pinned push endpoint address available'), '');
          return;
        }
        callback(null, first.address, first.family);
      }
    },
  });
}

function extractPushErrorStatusCode(error: unknown): number | null {
  if (error instanceof WebPushError) {
    return error.statusCode;
  }
  if (error && typeof error === 'object' && 'statusCode' in error) {
    const status = (error as { statusCode?: unknown }).statusCode;
    if (typeof status === 'number' && Number.isFinite(status)) {
      return status;
    }
  }
  return null;
}

/**
 * Backend PWA Web Push / VAPID delivery service (ADR-0120).
 * Stores only the public VAPID key + device subscription records through `PushStorePort`,
 * keeps the private VAPID key exclusively in `SealedVault` under the isolated `'push'` namespace,
 * enforces DNS-pinned SSRF validation on every subscribe and delivery, sends strictly redacted
 * payloads, and automatically cleans up 404/410 expired subscriptions.
 */
export class WebPushService {
  private readonly store: PushStorePort;
  private readonly vault: PushVaultPort;
  private readonly vapidSubject: string;
  private readonly logger: Logger | undefined;
  private readonly driver: WebPushDriver;
  private readonly dnsLookup: DnsLookupFn | undefined;
  private readonly sendTimeoutMs: number;
  private readonly pendingDeliveries = new Set<Promise<void>>();

  constructor(options: WebPushServiceOptions) {
    this.store = options.store;
    this.vault = options.vault;
    this.vapidSubject = resolveVapidSubject(options.publicOrigin);
    this.logger = options.logger;
    this.driver = options.driver ?? DEFAULT_WEB_PUSH_DRIVER;
    this.dnsLookup = options.dnsLookup;
    this.sendTimeoutMs = options.sendTimeoutMs ?? WEB_PUSH_SEND_TIMEOUT_MS;
  }

  ensureVapidKeys(): {
    readonly subject: string;
    readonly publicKey: string;
    readonly privateKey: string;
  } | null {
    if (!this.vault.isUnlocked) return null;

    const existingPublicKey = this.store.getVapidPublicKey()?.trim() || null;
    let existingPrivateKey: string | null = null;
    try {
      existingPrivateKey = this.vault.getSecretForNamespace(WEB_PUSH_VAPID_PRIVATE_HANDLE, 'push');
    } catch {
      existingPrivateKey = null;
    }

    if (existingPublicKey && existingPrivateKey) {
      return {
        subject: this.vapidSubject,
        publicKey: existingPublicKey,
        privateKey: existingPrivateKey,
      };
    }

    const generated = this.driver.generateVAPIDKeys();
    // Write private key into SealedVault first so SQLite never exposes a public key without custody.
    this.vault.setSecret(WEB_PUSH_VAPID_PRIVATE_HANDLE, generated.privateKey, {
      namespace: 'push',
    });
    this.store.setVapidPublicKey(generated.publicKey);
    return {
      subject: this.vapidSubject,
      publicKey: generated.publicKey,
      privateKey: generated.privateKey,
    };
  }

  getStatus(deviceId: string, endpoint?: string | undefined): PushStatusResult {
    const keys = this.ensureVapidKeys();
    if (!keys) {
      return {
        supported: false,
        public_key: null,
        subscribed: false,
        subscription_count: 0,
      };
    }
    const subscriptionCount = this.store.countForDevice(deviceId);
    const subscribed = this.store.hasSubscription(deviceId, endpoint);
    return {
      supported: true,
      public_key: keys.publicKey,
      subscribed,
      subscription_count: subscriptionCount,
    };
  }

  async subscribe(input: PushSubscribeInput): Promise<PushSubscribeResult> {
    const keys = this.ensureVapidKeys();
    if (!keys) {
      throw new AiloraError('ERR_VAULT_LOCKED', 'Vault must be unlocked before enabling push', {
        httpStatus: 503,
      });
    }

    const validated = await validatePushEndpoint(input.endpoint, {
      dnsLookup: this.dnsLookup,
    });
    const p256dh = validatePushKeyField(input.keys.p256dh, 'p256dh', 20, 256);
    const auth = validatePushKeyField(input.keys.auth, 'auth', 12, 128);

    this.store.upsertSubscription({
      deviceId: input.deviceId,
      endpoint: validated.endpoint,
      p256dh,
      auth,
      userAgent: input.userAgent,
    });

    return {
      ok: true,
      subscribed: true,
      subscription_count: this.store.countForDevice(input.deviceId),
    };
  }

  unsubscribe(deviceId: string, endpoint?: string | undefined): PushUnsubscribeResult {
    this.store.deleteSubscription(deviceId, endpoint);
    return {
      ok: true,
      subscribed: false,
      subscription_count: this.store.countForDevice(deviceId),
    };
  }

  async sendTest(deviceId: string, endpoint?: string | undefined): Promise<PushTestResult> {
    const summary = await this.sendNotification('test', {
      deviceId,
      ...(endpoint ? { endpoint } : {}),
    });
    return {
      ok: true,
      ...summary,
    };
  }

  async sendNotification(
    kind: PushNotificationKind,
    filter: { readonly deviceId?: string | undefined; readonly endpoint?: string | undefined } = {},
  ): Promise<PushDeliverySummary> {
    const keys = this.ensureVapidKeys();
    if (!keys) {
      return { sent: 0, failed: 0, removed: 0 };
    }

    const subscriptions = this.store.listActiveSubscriptions(filter);
    if (subscriptions.length === 0) {
      return { sent: 0, failed: 0, removed: 0 };
    }

    const payloadJson = JSON.stringify(buildRedactedPushPayload(kind));
    const urgency = kind === 'approval' || kind === 'checkpoint' ? 'high' : 'normal';
    let sent = 0;
    let failed = 0;
    let removed = 0;

    await Promise.all(
      subscriptions.map(async (sub) => {
        let validated: ValidatedPushEndpoint;
        try {
          validated = await validatePushEndpoint(sub.endpoint, {
            dnsLookup: this.dnsLookup,
          });
        } catch (err) {
          failed += 1;
          this.store.markDeliveryError(sub.endpoint);
          this.logger?.warn(
            {
              kind,
              code: err instanceof AiloraError ? err.code : 'ERR_SSRF_BLOCKED',
            },
            'web_push.endpoint_rejected',
          );
          return;
        }

        const agent = createPinnedHttpsAgent(validated);
        try {
          await this.driver.sendNotification(
            {
              endpoint: validated.endpoint,
              keys: {
                p256dh: sub.p256dh,
                auth: sub.auth,
              },
            },
            payloadJson,
            {
              vapidDetails: {
                subject: keys.subject,
                publicKey: keys.publicKey,
                privateKey: keys.privateKey,
              },
              TTL: WEB_PUSH_DEFAULT_TTL_SECONDS,
              timeout: this.sendTimeoutMs,
              urgency,
              contentEncoding: 'aes128gcm',
              agent,
            },
          );
          this.store.clearDeliveryError(sub.endpoint);
          sent += 1;
        } catch (err) {
          const statusCode = extractPushErrorStatusCode(err);
          if (statusCode === 404 || statusCode === 410) {
            this.store.deleteByEndpoint(sub.endpoint);
            removed += 1;
            this.logger?.info({ kind, status_code: statusCode }, 'web_push.subscription_pruned');
          } else {
            this.store.markDeliveryError(sub.endpoint);
            failed += 1;
            this.logger?.warn(
              {
                kind,
                status_code: statusCode,
                err: err instanceof Error ? err.message : String(err),
              },
              'web_push.delivery_failed',
            );
          }
        } finally {
          agent.destroy();
        }
      }),
    );

    return { sent, failed, removed };
  }

  /**
   * Non-blocking AttentionGate post-commit hook (ADR-0120).
   * - `approval` / `checkpoint` (and `requiresExplicitApproval`): always eligible regardless of proactive switch.
   * - `run_alert`: pushed only when proactive reminders are enabled or explicitly user-requested.
   * - `digest`: never triggers a lock-screen push notification.
   */
  notifyCapsuleEnqueued(event: PushCapsuleTriggerEvent): void {
    let pushKind: PushNotificationKind | null = null;
    if (event.kind === 'approval') {
      pushKind = 'approval';
    } else if (event.kind === 'checkpoint') {
      pushKind = 'checkpoint';
    } else if (event.requiresExplicitApproval) {
      pushKind = 'approval';
    } else if (event.kind === 'run_alert') {
      if (event.proactiveRemindersEnabled || event.userRequested) {
        pushKind = 'run_alert';
      }
    }

    if (!pushKind) return;

    const scheduledKind = pushKind;
    let resolveDone: (() => void) | undefined;
    const tracked = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    this.pendingDeliveries.add(tracked);
    queueMicrotask(() => {
      void this.sendNotification(scheduledKind)
        .catch((err) => {
          this.logger?.warn(
            {
              kind: scheduledKind,
              err: err instanceof Error ? err.message : String(err),
            },
            'web_push.async_dispatch_failed',
          );
        })
        .finally(() => {
          this.pendingDeliveries.delete(tracked);
          resolveDone?.();
        });
    });
  }

  /** Awaits all queued microtask push deliveries (used by tests and clean shutdown). */
  async flushPendingDeliveries(): Promise<void> {
    while (this.pendingDeliveries.size > 0) {
      await Promise.all([...this.pendingDeliveries]);
    }
  }

  removeDeviceSubscriptions(deviceId: string): number {
    return this.store.deleteForDevice(deviceId);
  }

  resetForDayZero(): void {
    if (this.vault.isUnlocked) {
      try {
        this.vault.deleteSecretForNamespace(WEB_PUSH_VAPID_PRIVATE_HANDLE, 'push');
      } catch {
        // Ignore missing handle during Day-0 reset.
      }
    }
    this.store.deleteAll();
    this.store.deleteVapidPublicKey();
  }
}
