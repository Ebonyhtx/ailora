import {
  AiloraError,
  MICRO_CARD_CSP,
  buildPrimaryBundleCsp,
  type BrowserActionEffectReport,
  type BrowserArtifactVerificationInput,
  type BrowserArtifactVerificationResult,
  type BrowserBundleVerificationInput,
  type BrowserLiveClientFrame,
  type BrowserSnapshot,
  type BrowserTabInfo,
} from '@ailora/protocol';
import type { LocalBrowserDriver } from './local-browser-driver.js';
import {
  captureSessionSnapshot,
  clickSessionTarget,
  collectSessionTabs,
  consumeSessionActionEffects,
  exportSessionStorageState,
  fillSessionCredential,
  goBackSession,
  goForwardSession,
  handbackSession,
  hoverSessionTarget,
  navigateSession,
  preflightSessionFillCredential,
  pressSessionKey,
  reloadSession,
  screenshotSession,
  scrollSession,
  selectSessionOption,
  typeSessionText,
  waitSession,
} from './browser/aria-actions.js';
import {
  dispatchSessionLiveInput,
  getSessionViewportSize,
  releaseSessionHeldLiveInputs,
  resizeSessionViewport,
  subscribeSessionLiveFrames,
} from './browser/cdp-input.js';
import {
  closeBrowserSession,
  closeSessionTab,
  openBrowserSession,
  openSessionTab,
  setSessionGuardMode,
  switchSessionTab,
} from './browser/discovery.js';
import type {
  ActivePageSession,
  BrowserActionGuardOptions,
  BrowserEffectGuardMode,
  BrowserHtmlEngineVerification,
  BrowserLiveFrameListener,
  BrowserNavigateResult,
  BrowserOpenInput,
  BrowserTargetSpec,
  ManagedBrowserEngine,
  PlaywrightBrowserEngineOptions,
  PlaywrightLoader,
} from './browser/types.js';
import { runVerifyBundle, runVerifyHtml } from './browser/verify-artifacts.js';
import { runVerifyArtifact } from './browser/verify-clean-room.js';

export type {
  BrowserActionGuardOptions,
  BrowserEffectGuardMode,
  BrowserHtmlEngineVerification,
  BrowserLiveFrame,
  BrowserLiveFrameListener,
  BrowserNavigateResult,
  BrowserTargetSpec,
  ManagedBrowserEngine,
  PlaywrightBrowserEngineOptions,
  PlaywrightLoader,
} from './browser/types.js';
export {
  deriveCleanChromeUserAgentFromVersion,
  sanitizeHeadlessUserAgent,
  validateBrowserRequestUrl,
} from './browser/url-ssrf.js';
export { extractPaymentAmountUsd } from './browser/aria-actions.js';
export { MICRO_CARD_BRIDGE_BOOTSTRAP, injectMicroCardBridge } from './browser/verify-artifacts.js';

/**
 * Clean-room artifact verification CSP: single-file micro cards run inline script/style under the
 * same no-egress MICRO_CARD_CSP used by the live preview iframe; multi-file app bundles keep the
 * stricter `'self'` primary bundle CSP. Unknown surfaces default by file count (one file = card).
 */
export function resolveArtifactVerificationCsp(
  presentationSurface: 'micro_card' | 'app_bundle' | undefined,
  fileCount: number,
  verifyOrigin: string,
): string {
  const surface = presentationSurface ?? (fileCount === 1 ? 'micro_card' : 'app_bundle');
  return surface === 'micro_card' ? MICRO_CARD_CSP : buildPrimaryBundleCsp(verifyOrigin);
}

/**
 * Playwright + Chromium engine supporting both the isolated `ailora-browser` CDP sidecar and
 * the zero-Docker on-demand local Playwright browser driver (`LocalPlaywrightBrowserDriver`,
 * ADR-0092). All downloads are validated into per-run quarantine, and outbound network egress is
 * enforced structurally by the DNS-pinned SSRF proxy plus Playwright route guards.
 */
export class PlaywrightCdpBrowserEngine implements ManagedBrowserEngine {
  private readonly sessions = new Map<string, ActivePageSession>();
  private readonly loadPlaywright?: PlaywrightLoader | undefined;
  private readonly localDriver?: LocalBrowserDriver | undefined;
  private readonly userAgentProbeTimeoutMs: number;

  constructor(loaderOrOptions?: PlaywrightLoader | PlaywrightBrowserEngineOptions) {
    if (typeof loaderOrOptions === 'function') {
      this.loadPlaywright = loaderOrOptions;
      this.userAgentProbeTimeoutMs = 3_000;
    } else if (loaderOrOptions) {
      this.loadPlaywright = loaderOrOptions.loadPlaywright;
      this.localDriver = loaderOrOptions.localDriver;
      this.userAgentProbeTimeoutMs = loaderOrOptions.userAgentProbeTimeoutMs ?? 3_000;
    } else {
      this.userAgentProbeTimeoutMs = 3_000;
    }
  }

  get supportsLocalLaunch(): boolean {
    return Boolean(this.localDriver);
  }

  isLocalBrowserAvailable(): boolean {
    return this.localDriver ? (this.localDriver.isAvailable?.() ?? true) : false;
  }

  async open(input: BrowserOpenInput): Promise<void> {
    await openBrowserSession(
      this.sessions,
      {
        loadPlaywright: this.loadPlaywright,
        localDriver: this.localDriver,
        userAgentProbeTimeoutMs: this.userAgentProbeTimeoutMs,
      },
      input,
    );
  }

  setGuardMode(sessionId: string, mode: BrowserEffectGuardMode): Promise<void> | void {
    return setSessionGuardMode(this.sessions, sessionId, mode);
  }

  private requireSession(sessionId: string): ActivePageSession {
    const active = this.sessions.get(sessionId);
    if (!active) {
      throw new AiloraError('ERR_NOT_FOUND', `Managed browser session "${sessionId}" is not open`);
    }
    return active;
  }

  async navigate(sessionId: string, url: string): Promise<BrowserNavigateResult> {
    return await navigateSession(this.requireSession(sessionId), url);
  }

  async snapshot(sessionId: string): Promise<BrowserSnapshot> {
    return await captureSessionSnapshot(this.requireSession(sessionId));
  }

  consumeActionEffects(sessionId: string): BrowserActionEffectReport | null {
    return consumeSessionActionEffects(this.sessions.get(sessionId));
  }

  async click(
    sessionId: string,
    target: string | BrowserTargetSpec,
    options?: BrowserActionGuardOptions,
  ): Promise<BrowserSnapshot> {
    return await clickSessionTarget(this.requireSession(sessionId), target, options);
  }

  async type(
    sessionId: string,
    text: string,
    target?: string | BrowserTargetSpec,
    options?: BrowserActionGuardOptions & { readonly submit?: boolean | undefined },
  ): Promise<BrowserSnapshot> {
    return await typeSessionText(this.requireSession(sessionId), text, target, options);
  }

  async pressKey(
    sessionId: string,
    key: string,
    options?: BrowserActionGuardOptions,
  ): Promise<BrowserSnapshot> {
    return await pressSessionKey(this.requireSession(sessionId), key, options);
  }

  async selectOption(
    sessionId: string,
    target: string | BrowserTargetSpec,
    value: string,
    options?: BrowserActionGuardOptions,
  ): Promise<BrowserSnapshot> {
    return await selectSessionOption(this.requireSession(sessionId), target, value, options);
  }

  async hover(sessionId: string, target: string | BrowserTargetSpec): Promise<BrowserSnapshot> {
    return await hoverSessionTarget(this.requireSession(sessionId), target);
  }

  async goBack(sessionId: string): Promise<BrowserSnapshot> {
    return await goBackSession(this.requireSession(sessionId));
  }

  async goForward(sessionId: string): Promise<BrowserSnapshot> {
    return await goForwardSession(this.requireSession(sessionId));
  }

  async reload(sessionId: string): Promise<BrowserSnapshot> {
    return await reloadSession(this.requireSession(sessionId));
  }

  async wait(sessionId: string, waitMs: number): Promise<BrowserSnapshot> {
    return await waitSession(this.requireSession(sessionId), waitMs);
  }

  async listTabs(sessionId: string): Promise<readonly BrowserTabInfo[]> {
    return await collectSessionTabs(this.requireSession(sessionId));
  }

  async switchTab(sessionId: string, index: number): Promise<BrowserSnapshot> {
    await switchSessionTab(this.sessions, this.requireSession(sessionId), index);
    return await this.snapshot(sessionId);
  }

  async closeTab(sessionId: string, index: number): Promise<BrowserSnapshot> {
    await closeSessionTab(this.sessions, this.requireSession(sessionId), index);
    return await this.snapshot(sessionId);
  }

  async openTab(sessionId: string, url?: string): Promise<BrowserSnapshot> {
    await openSessionTab(this.sessions, this.requireSession(sessionId), url);
    return await this.snapshot(sessionId);
  }

  getViewportSize(sessionId: string): { readonly width: number; readonly height: number } {
    return getSessionViewportSize(this.sessions.get(sessionId));
  }

  async resizeViewport(
    sessionId: string,
    width: number,
    height: number,
  ): Promise<{ readonly width: number; readonly height: number }> {
    return await resizeSessionViewport(
      this.sessions,
      sessionId,
      this.requireSession(sessionId),
      width,
      height,
    );
  }

  async subscribeLiveFrames(
    sessionId: string,
    listener: BrowserLiveFrameListener,
  ): Promise<() => void> {
    return await subscribeSessionLiveFrames(
      this.sessions,
      this.requireSession(sessionId),
      listener,
    );
  }

  async releaseHeldLiveInputs(sessionId: string): Promise<void> {
    const active = this.sessions.get(sessionId);
    if (!active) return;
    await releaseSessionHeldLiveInputs(active);
  }

  async dispatchLiveInput(sessionId: string, frame: BrowserLiveClientFrame): Promise<void> {
    await dispatchSessionLiveInput(this.sessions, this.requireSession(sessionId), frame);
  }

  async exportStorageState(sessionId: string): Promise<unknown> {
    return await exportSessionStorageState(this.requireSession(sessionId));
  }

  async preflightFillCredential(sessionId: string, origin: string): Promise<void> {
    await preflightSessionFillCredential(this.requireSession(sessionId), origin);
  }

  async fillCredential(
    sessionId: string,
    input: { readonly origin: string; readonly username: string; readonly secret: string },
  ): Promise<BrowserSnapshot> {
    return await fillSessionCredential(this.requireSession(sessionId), input);
  }

  async scroll(
    sessionId: string,
    direction: 'up' | 'down' | 'top' | 'bottom',
  ): Promise<BrowserSnapshot> {
    return await scrollSession(this.requireSession(sessionId), direction);
  }

  async screenshot(
    sessionId: string,
  ): Promise<{ readonly data: Buffer; readonly mimeType: string }> {
    return await screenshotSession(this.requireSession(sessionId));
  }

  async handback(sessionId: string): Promise<BrowserSnapshot> {
    return await handbackSession(this.requireSession(sessionId));
  }

  async close(sessionId: string): Promise<void> {
    await closeBrowserSession(this.sessions, sessionId);
  }

  async dispose(): Promise<void> {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map((id) => this.close(id).catch(() => undefined)));
    await this.localDriver?.dispose().catch(() => undefined);
  }

  async verifyHtml(sessionId: string, html: string): Promise<BrowserHtmlEngineVerification> {
    return await runVerifyHtml(this.requireSession(sessionId), html, MICRO_CARD_CSP);
  }

  async verifyBundle(
    sessionId: string,
    input: BrowserBundleVerificationInput,
  ): Promise<BrowserHtmlEngineVerification> {
    return await runVerifyBundle(this.requireSession(sessionId), input);
  }

  async verifyArtifact(
    sessionId: string,
    input: BrowserArtifactVerificationInput,
  ): Promise<BrowserArtifactVerificationResult> {
    return await runVerifyArtifact(
      this.requireSession(sessionId),
      input,
      resolveArtifactVerificationCsp,
    );
  }
}
