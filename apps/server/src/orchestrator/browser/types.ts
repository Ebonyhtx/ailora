import type { DatabaseSync } from 'node:sqlite';
import type {
  BrowserProvider,
  BrowserSessionRecord,
  BrowserStructuredEffect,
} from '@ailora/protocol';
import type { ApprovalGate, ConnectorPolicyStore, PreapprovalStore } from '../../approval/index.js';
import type { ManagedBrowserEngine, SandboxBrokerClient } from '../../capabilities/index.js';
import type { BrowserExtensionBridge } from '../browser-extension-bridge.js';

export interface BrowserSessionRow {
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

export type BrowserSessionUpdateFields = Partial<{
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
}>;

export interface BrowserSiteStateRow {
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

export interface BrowserManagerContext {
  readonly options: BrowserSessionManagerOptions;
  readonly engine: ManagedBrowserEngine;
  readonly bridge: BrowserExtensionBridge;
  readonly preapprovalStore: PreapprovalStore;
  /** Secrets filled into managed sessions, kept in memory only to redact every later snapshot. */
  readonly sessionSecrets: Map<string, Set<string>>;
  /**
   * Managed sessions that may hold authenticated cookies/state (restored `browser_site_states`,
   * Vault `fillCredential`, `saveSiteLoginState`, or human `takeover`) and therefore never inherit
   * `web_fetch === 'auto'` read-only auto-allow (ADR-0108).
   */
  readonly authenticatedSessions: Set<string>;
  /** Live `/ws/browser/:id` state observers notified on in-page navigations and tab switches (ADR-0106). */
  readonly liveStateListeners: Map<string, Set<() => void>>;
  /** Maps active `extension-tab` session IDs to their owning bridge `token_id` (ADR-0112 B6). */
  readonly sessionBridgeTokens: Map<string, string>;
  nowMs(): number;
}

/**
 * Non-payment external capabilities a task/routine site grant may pre-authorize for a
 * click/type interaction. Payment-capable effects (`form_submit` / `unsafe_http_method`)
 * are intentionally absent: arbitrary pages have no structural payment marker, so those
 * effects fail closed at the host guard and always require a fresh once confirmation.
 */
export const SITE_GRANT_INTERACTION_EFFECTS: readonly BrowserStructuredEffect[] = [
  'upload',
  'download',
];

/** All external effects a single click/type attempt may exercise (used for card wording). */
export const SITE_ATTEMPT_EFFECTS: readonly BrowserStructuredEffect[] = [
  'form_submit',
  'upload',
  'download',
  'unsafe_http_method',
];

export const MAX_SNAPSHOT_TEXT_CHARS = 12_000;
export const MAX_ARIA_SNAPSHOT_UNTRUSTED_CHARS = 24_000;
export const MAX_SITE_STORAGE_STATE_BYTES = 512 * 1024;
export const SITE_STATE_DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
