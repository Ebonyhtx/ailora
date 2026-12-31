import type {
  BrowserActionRequest,
  BrowserActionResult,
  BrowserArtifactVerificationInput,
  BrowserArtifactVerificationResult,
  BrowserBundleVerificationInput,
  BrowserFillCredentialRequest,
  BrowserHtmlVerificationInput,
  BrowserHtmlVerificationResult,
  BrowserLiveClientFrame,
  BrowserRuntimeStatus,
  BrowserSessionOpenInput,
  BrowserSessionPort,
  BrowserSessionRecord,
  BrowserSiteStateRecord,
  BrowserTabInfo,
} from '@ailora/protocol';
import { PreapprovalStore } from '../approval/index.js';
import {
  PlaywrightCdpBrowserEngine,
  type BrowserLiveFrameListener,
  type ManagedBrowserEngine,
} from '../capabilities/index.js';
import { appendEventLog } from '../db/index.js';
import { BrowserExtensionBridge } from './browser-extension-bridge.js';
import { performAction } from './browser/actions.js';
import { fillCredential } from './browser/credentials.js';
import {
  listActiveExtensionRunIdsForToken,
  listExtensionTabs,
} from './browser/extension-bridge.js';
import { getRuntimeStatus, openSession } from './browser/lifecycle.js';
import {
  deleteSiteState,
  hasSavedSiteState,
  listSiteStates,
  saveSiteLoginState,
} from './browser/site-state.js';
import { getSession, listEvents, listSessions } from './browser/store.js';
import {
  getLiveState,
  handleLiveClientFrame,
  releaseHeldLiveInputs,
  subscribeLiveFrames,
  subscribeLiveState,
} from './browser/takeover.js';
import {
  closeExtensionSessionsForThread,
  closeSession,
  closeSessionsForRun,
  resetForDayZero,
  shutdownManager,
} from './browser/teardown.js';
import {
  SITE_STATE_DEFAULT_TTL_MS,
  type BrowserLiveCardCallbacks,
  type BrowserManagerContext,
  type BrowserSessionManagerOptions,
} from './browser/types.js';
import { verifyArtifact, verifyBundle, verifyHtml } from './browser/verification.js';

export {
  cookieDomainMatchesHost,
  isPrivateOrLocalUrl,
  isSameBaseDomainOrigin,
} from './browser/helpers.js';
export type { BrowserLiveCardCallbacks, BrowserSessionManagerOptions };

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
  private readonly ctx: BrowserManagerContext;

  constructor(private readonly options: BrowserSessionManagerOptions) {
    this.engine = options.managedEngine ?? new PlaywrightCdpBrowserEngine();
    this.bridge = options.bridge ?? new BrowserExtensionBridge(options.db);
    this.preapprovalStore = options.preapprovalStore ?? new PreapprovalStore(options.db);
    this.ctx = {
      options: this.options,
      engine: this.engine,
      bridge: this.bridge,
      preapprovalStore: this.preapprovalStore,
      sessionSecrets: this.sessionSecrets,
      authenticatedSessions: this.authenticatedSessions,
      liveStateListeners: this.liveStateListeners,
      sessionBridgeTokens: this.sessionBridgeTokens,
      nowMs: () => this.nowMs(),
    };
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

  /**
   * ADR-0069 Phase 3: runs the Clean-Room Evaluator artifact verification in an isolated
   * transient managed browser context (fresh BrowserContext, no user cookies/login/extension,
   * synthetic origin only, all non-snapshot requests aborted). Fails closed when no browser
   * is available so the evaluator reports `browser_unavailable` instead of pretending pass.
   */
  async verifyArtifact(
    input: BrowserArtifactVerificationInput,
  ): Promise<BrowserArtifactVerificationResult> {
    return verifyArtifact(this.ctx, input);
  }

  /**
   * Verifies self-contained micro-app HTML inside the managed browser sidecar over CDP.
   * Uses a transient engine session (no persisted `browser_sessions` row, no live card,
   * no network navigation and no approval) and fails closed when no browser is available.
   */
  async verifyHtml(input: BrowserHtmlVerificationInput): Promise<BrowserHtmlVerificationResult> {
    return verifyHtml(this.ctx, input);
  }

  /**
   * Verifies an app bundle (multi-file ESM/WASM/Worker) through route interception in the
   * managed browser; no core filesystem path or main-app origin is exposed to the sidecar.
   */
  async verifyBundle(
    input: BrowserBundleVerificationInput,
  ): Promise<BrowserHtmlVerificationResult> {
    return verifyBundle(this.ctx, input);
  }

  getSession(sessionId: string): BrowserSessionRecord | null {
    return getSession(this.ctx, sessionId);
  }

  listSessions(activeOnly = false): readonly BrowserSessionRecord[] {
    return listSessions(this.ctx, activeOnly);
  }

  listEvents(sessionId: string, limit = 100): readonly Record<string, unknown>[] {
    return listEvents(this.ctx, sessionId, limit);
  }

  async openSession(input: BrowserSessionOpenInput): Promise<BrowserSessionRecord> {
    return openSession(this.ctx, input);
  }

  async closeSession(
    sessionId: string,
    reason = 'user_stopped',
    actor: 'agent' | 'user' | 'system' = 'user',
  ): Promise<BrowserSessionRecord> {
    return closeSession(this.ctx, sessionId, reason, actor);
  }

  /** Closes all active non-user-takeover browser sessions owned by a completed/terminal run (ADR-0109). */
  async closeSessionsForRun(runId: string, reason = 'run_finished'): Promise<number> {
    return closeSessionsForRun(this.ctx, runId, reason);
  }

  /**
   * Lists active run IDs currently owning `extension-tab` sessions bound to a given extension
   * bridge token so Side Panel emergency stop cancels cross-thread/routine runs too.
   */
  listActiveExtensionRunIdsForToken(tokenId: string): string[] {
    return listActiveExtensionRunIdsForToken(this.ctx, tokenId);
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
    return closeExtensionSessionsForThread(this.ctx, threadId, reason, tokenId);
  }

  /** Closes all active sessions and disposes the underlying browser engine / local driver. */
  async shutdown(): Promise<void> {
    return shutdownManager(this.ctx);
  }

  /** Closes active sessions and revokes active extension bridge connections for Day-0 reset. */
  async resetForDayZero(): Promise<void> {
    return resetForDayZero(this.ctx);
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
    return fillCredential(this.ctx, rawInput);
  }

  async performAction(
    rawInput: BrowserActionRequest & {
      readonly actor?: 'agent' | 'user' | undefined;
      readonly caller_run_id?: string | undefined;
      readonly origin_channel?: string | undefined;
    },
  ): Promise<BrowserActionResult> {
    return performAction(this.ctx, rawInput);
  }

  listExtensionTabs(): ReadonlyArray<{
    readonly tab_id: string;
    readonly origin: string;
    readonly title: string;
    readonly token_id: string;
    readonly connected: boolean;
  }> {
    return listExtensionTabs(this.ctx);
  }

  /**
   * Returns a secret-free live capability snapshot of the browser runtime for main-turn
   * and worker prompt discovery (no cookies, tokens, or vault handles are ever exposed).
   */
  getRuntimeStatus(nowMs = this.nowMs()): BrowserRuntimeStatus {
    return getRuntimeStatus(this.ctx, nowMs);
  }

  /** Lists non-secret metadata for active Vault-encrypted site login states (ADR-0065 / ADR-0104). */
  listSiteStates(nowMs = this.nowMs()): readonly BrowserSiteStateRecord[] {
    return listSiteStates(this.ctx, nowMs);
  }

  hasSavedSiteState(origin: string, nowMs = this.nowMs()): boolean {
    return hasSavedSiteState(this.ctx, origin, nowMs);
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
    return saveSiteLoginState(this.ctx, sessionId, actor, ttlMs);
  }

  deleteSiteState(id: string, actor = 'user'): boolean {
    return deleteSiteState(this.ctx, id, actor);
  }

  /** Returns live state payload (session, tabs, viewport, saved-login indicator) for `/ws/browser/:id`. */
  async getLiveState(sessionId: string): Promise<{
    readonly session: BrowserSessionRecord;
    readonly tabs: readonly BrowserTabInfo[];
    readonly viewport: { readonly width: number; readonly height: number };
    readonly has_saved_login: boolean;
  }> {
    return getLiveState(this.ctx, sessionId);
  }

  subscribeLiveState(sessionId: string, listener: () => void): () => void {
    return subscribeLiveState(this.ctx, sessionId, listener);
  }

  /** Releases any mouse buttons held during an interrupted live takeover WebSocket session (ADR-0106). */
  async releaseHeldLiveInputs(sessionId: string): Promise<void> {
    return releaseHeldLiveInputs(this.ctx, sessionId);
  }

  async subscribeLiveFrames(
    sessionId: string,
    listener: BrowserLiveFrameListener,
  ): Promise<() => void> {
    return subscribeLiveFrames(this.ctx, sessionId, listener);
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
    return handleLiveClientFrame(this.ctx, sessionId, frame, (input) => this.performAction(input));
  }
}
