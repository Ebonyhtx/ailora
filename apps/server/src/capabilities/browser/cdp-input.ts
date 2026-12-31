import type { BrowserLiveClientFrame } from '@ailora/protocol';
import {
  DEFAULT_SCREEN_SIZE,
  DEFAULT_VIEWPORT,
  MIN_SCREENCAST_FRAME_INTERVAL_MS,
  type ActivePageSession,
  type BrowserLiveFrame,
  type BrowserLiveFrameListener,
  type PlaywrightPage,
} from './types.js';

function mouseButtonBitmask(button: 'left' | 'middle' | 'right'): number {
  if (button === 'right') return 2;
  if (button === 'middle') return 4;
  return 1;
}

export function getSessionViewportSize(active: ActivePageSession | undefined): {
  readonly width: number;
  readonly height: number;
} {
  const size = active?.page.viewportSize?.();
  if (size && size.width > 0 && size.height > 0) return size;
  return active?.viewportSize ?? { width: DEFAULT_VIEWPORT.width, height: DEFAULT_VIEWPORT.height };
}

export async function restoreDesktopScreenMetrics(
  active: ActivePageSession,
  page: PlaywrightPage,
  width: number,
  height: number,
): Promise<void> {
  const cdp = active.cdpByPage.get(page);
  if (!cdp || page.isClosed?.()) return;
  const screenWidth = Math.max(DEFAULT_SCREEN_SIZE.width, width);
  const screenHeight = Math.max(DEFAULT_SCREEN_SIZE.height, height);
  await cdp
    .send('Emulation.setDeviceMetricsOverride', {
      mobile: false,
      width,
      height,
      deviceScaleFactor: 1,
      screenWidth,
      screenHeight,
      screenOrientation:
        width >= height
          ? { angle: 0, type: 'landscapePrimary' }
          : { angle: 0, type: 'portraitPrimary' },
    })
    .catch(() => undefined);
}

export async function syncPageViewport(
  active: ActivePageSession,
  page: PlaywrightPage,
): Promise<void> {
  if (typeof page.setViewportSize !== 'function' || page.isClosed?.()) return;
  const curSize = page.viewportSize?.();
  if (
    !curSize ||
    curSize.width !== active.viewportSize.width ||
    curSize.height !== active.viewportSize.height
  ) {
    try {
      await page.setViewportSize(active.viewportSize);
      await restoreDesktopScreenMetrics(
        active,
        page,
        active.viewportSize.width,
        active.viewportSize.height,
      );
    } catch {
      // Ignore transient viewport sync failures while a page is closing.
    }
  }
}

export function enqueueLiveOp(active: ActivePageSession, op: () => Promise<void>): Promise<void> {
  const next = active.liveOpChain.then(op, op);
  active.liveOpChain = next.catch(() => undefined);
  return next;
}

function emitLiveFrame(active: ActivePageSession, frame: BrowserLiveFrame): void {
  active.lastLiveFrame = frame;
  for (const listener of active.liveListeners) {
    try {
      listener(frame);
    } catch {
      // Isolate misbehaving subscriber from other viewers.
    }
  }
}

async function captureAndEmitSingleLiveFrame(active: ActivePageSession): Promise<void> {
  if (active.liveListeners.size === 0 || active.page.isClosed?.()) return;
  const targetPage = active.page;
  try {
    let data: Buffer | null = null;
    let cdpTimedOut = false;
    const cdp = active.cdp;
    if (cdp) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // Prefer unclipped CDP Page.captureScreenshot so Chromium never saves/restores
        // Emulation device metrics and avoids Playwright's slower stability-wait roundtrips.
        const res = (await Promise.race([
          cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 72 }),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              cdpTimedOut = true;
              reject(new Error('cdp_capture_timeout'));
            }, 4_000);
            timer.unref?.();
          }),
        ])) as { readonly data?: unknown } | null;
        if (res && typeof res.data === 'string' && res.data.length > 0) {
          const decoded = Buffer.from(res.data, 'base64');
          if (decoded.byteLength > 0) data = decoded;
        }
      } catch {
        // Fall back to Playwright page.screenshot() unless the renderer timed out.
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    if (!data && !cdpTimedOut) {
      if (
        active.liveListeners.size === 0 ||
        active.page !== targetPage ||
        targetPage.isClosed?.()
      ) {
        return;
      }
      data = await targetPage.screenshot({ type: 'jpeg', quality: 72, timeout: 4_000 });
    }
    if (
      !data ||
      data.byteLength === 0 ||
      active.liveListeners.size === 0 ||
      active.page !== targetPage ||
      targetPage.isClosed?.()
    ) {
      return;
    }
    const size = targetPage.viewportSize?.() ?? active.viewportSize;
    emitLiveFrame(active, {
      data,
      mimeType: 'image/jpeg',
      viewportWidth: size.width,
      viewportHeight: size.height,
      timestamp: Date.now(),
    });
  } catch {
    // Ignore transient capture errors while page is navigating.
  }
}

function scheduleLiveFramePulse(
  sessions: ReadonlyMap<string, ActivePageSession>,
  active: ActivePageSession,
): void {
  if (active.liveListeners.size === 0 || active.liveRefreshTimer !== null) return;
  active.liveRefreshTimer = setTimeout(() => {
    active.liveRefreshTimer = null;
    void enqueueLiveOp(active, async () => {
      if (
        !sessions.has(active.sessionId) ||
        active.liveStreamActive ||
        active.liveListeners.size === 0
      ) {
        return;
      }
      await captureAndEmitSingleLiveFrame(active);
    }).catch(() => undefined);
  }, 120);
  active.liveRefreshTimer.unref?.();
}

export async function stopLiveStreamLocked(active: ActivePageSession): Promise<void> {
  active.liveStreamGen += 1;
  active.liveStreamActive = false;
  if (active.liveRefreshTimer !== null) {
    clearTimeout(active.liveRefreshTimer);
    active.liveRefreshTimer = null;
  }
  const stopper = active.liveStopper;
  active.liveStopper = null;
  if (stopper) {
    await stopper().catch(() => undefined);
  }
}

export async function stopLiveStream(active: ActivePageSession): Promise<void> {
  await enqueueLiveOp(active, () => stopLiveStreamLocked(active));
}

export async function startLiveStreamLocked(
  sessions: ReadonlyMap<string, ActivePageSession>,
  active: ActivePageSession,
): Promise<void> {
  if (active.liveStopper || active.liveListeners.size === 0) return;
  const gen = ++active.liveStreamGen;
  const targetPage = active.page;
  const isStale = () =>
    active.liveStreamGen !== gen ||
    active.liveListeners.size === 0 ||
    active.page !== targetPage ||
    !sessions.has(active.sessionId) ||
    Boolean(targetPage.isClosed?.());
  const size = targetPage.viewportSize?.() ?? active.viewportSize;
  // Always push an immediate frame so static pages render instantaneously on connect.
  await captureAndEmitSingleLiveFrame(active);
  if (isStale()) return;

  // ADR-0106: prefer direct CDP `Page.startScreencast` (`everyNthFrame: 1`) with paced
  // `Page.screencastFrameAck` (~22 FPS ceiling) instead of Playwright's `page.screencast.start`,
  // which ignores `fps` on Chromium and floods ~60-76 FPS with 5 in-flight frames.
  const cdp = active.cdp;
  if (cdp) {
    let nextAckAt = 0;
    let ackTimer: ReturnType<typeof setTimeout> | null = null;
    const pendingAcks: Array<{ readonly ackId: number; readonly dueAt: number }> = [];
    const flushAllPendingAcks = (): void => {
      if (ackTimer !== null) {
        clearTimeout(ackTimer);
        ackTimer = null;
      }
      while (pendingAcks.length > 0) {
        const entry = pendingAcks.shift()!;
        void cdp.send('Page.screencastFrameAck', { sessionId: entry.ackId }).catch(() => undefined);
      }
    };
    const drainDueAcks = (): void => {
      ackTimer = null;
      const now = Date.now();
      while (pendingAcks.length > 0 && pendingAcks[0]!.dueAt <= now) {
        const entry = pendingAcks.shift()!;
        void cdp.send('Page.screencastFrameAck', { sessionId: entry.ackId }).catch(() => undefined);
      }
      if (pendingAcks.length > 0) {
        const waitMs = Math.max(1, pendingAcks[0]!.dueAt - Date.now());
        ackTimer = setTimeout(drainDueAcks, waitMs);
        ackTimer.unref?.();
      }
    };
    const scheduleAck = (ackId: number, dueAt: number, now: number): void => {
      if (dueAt <= now && pendingAcks.length === 0) {
        void cdp.send('Page.screencastFrameAck', { sessionId: ackId }).catch(() => undefined);
        return;
      }
      pendingAcks.push({ ackId, dueAt });
      if (ackTimer === null) {
        const waitMs = Math.max(1, pendingAcks[0]!.dueAt - now);
        ackTimer = setTimeout(drainDueAcks, waitMs);
        ackTimer.unref?.();
      }
    };
    const onFrame = (params: unknown): void => {
      if (!params || typeof params !== 'object') return;
      const p = params as {
        readonly data?: unknown;
        readonly sessionId?: unknown;
        readonly metadata?: {
          readonly deviceWidth?: unknown;
          readonly deviceHeight?: unknown;
          readonly timestamp?: unknown;
        };
      };
      const ackId = typeof p.sessionId === 'number' ? p.sessionId : null;
      if (isStale()) {
        if (ackId !== null) {
          void cdp.send('Page.screencastFrameAck', { sessionId: ackId }).catch(() => undefined);
        }
        return;
      }
      if (typeof p.data !== 'string' || !p.data) {
        if (ackId !== null) scheduleAck(ackId, Date.now(), Date.now());
        return;
      }
      const decodedBytes = Buffer.from(p.data, 'base64');
      if (decodedBytes.byteLength === 0) {
        if (ackId !== null) scheduleAck(ackId, Date.now(), Date.now());
        return;
      }
      const now = Date.now();
      nextAckAt =
        nextAckAt === 0 ? now : Math.max(now, nextAckAt + MIN_SCREENCAST_FRAME_INTERVAL_MS);
      const vw =
        typeof p.metadata?.deviceWidth === 'number' && p.metadata.deviceWidth > 0
          ? p.metadata.deviceWidth
          : size.width;
      const vh =
        typeof p.metadata?.deviceHeight === 'number' && p.metadata.deviceHeight > 0
          ? p.metadata.deviceHeight
          : size.height;
      emitLiveFrame(active, {
        data: decodedBytes,
        mimeType: 'image/jpeg',
        viewportWidth: vw,
        viewportHeight: vh,
        timestamp: now,
      });
      if (ackId !== null) {
        scheduleAck(ackId, nextAckAt, now);
      }
    };
    try {
      if (active.guardMode === 'guarded') {
        await targetPage.screencast
          ?.showActions?.({ cursor: 'pointer', duration: 600 })
          .catch(() => undefined);
      }
      if (isStale()) {
        await targetPage.screencast?.hideActions?.().catch(() => undefined);
        return;
      }
      cdp.on('Page.screencastFrame', onFrame);
      await cdp.send('Page.startScreencast', {
        format: 'jpeg',
        quality: 68,
        maxWidth: size.width,
        maxHeight: size.height,
        everyNthFrame: 1,
      });
      const stopper = async () => {
        active.liveStreamActive = false;
        flushAllPendingAcks();
        cdp.off?.('Page.screencastFrame', onFrame);
        await cdp.send('Page.stopScreencast').catch(() => undefined);
        await targetPage.screencast?.hideActions?.().catch(() => undefined);
      };
      if (isStale()) {
        await stopper().catch(() => undefined);
        return;
      }
      active.liveStreamActive = true;
      active.liveStopper = stopper;
      return;
    } catch {
      flushAllPendingAcks();
      cdp.off?.('Page.screencastFrame', onFrame);
      await targetPage.screencast?.hideActions?.().catch(() => undefined);
      // Fall through to Playwright screencast fallback when raw CDP is unsupported.
    }
  }

  if (isStale()) return;
  if (targetPage.screencast && typeof targetPage.screencast.start === 'function') {
    try {
      if (active.guardMode === 'guarded') {
        await targetPage.screencast
          .showActions?.({ cursor: 'pointer', duration: 600 })
          .catch(() => undefined);
      }
      if (isStale()) {
        await targetPage.screencast.hideActions?.().catch(() => undefined);
        return;
      }
      let lastFallbackFrameAt = 0;
      await targetPage.screencast.start({
        quality: 68,
        fps: 15,
        size: { width: size.width, height: size.height },
        onFrame: async (frame) => {
          if (isStale() || !frame.data || frame.data.byteLength === 0) return;
          const now = Date.now();
          const delay = Math.max(0, MIN_SCREENCAST_FRAME_INTERVAL_MS - (now - lastFallbackFrameAt));
          lastFallbackFrameAt = now;
          emitLiveFrame(active, {
            data: frame.data,
            mimeType: 'image/jpeg',
            viewportWidth: frame.viewportWidth || size.width,
            viewportHeight: frame.viewportHeight || size.height,
            timestamp: frame.timestamp || now,
          });
          if (delay > 0) {
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, delay);
              t.unref?.();
            });
          }
        },
      });
      const stopper = async () => {
        active.liveStreamActive = false;
        await targetPage.screencast?.hideActions?.().catch(() => undefined);
        await targetPage.screencast?.stop().catch(() => undefined);
      };
      if (isStale()) {
        await stopper().catch(() => undefined);
        return;
      }
      active.liveStreamActive = true;
      active.liveStopper = stopper;
    } catch {
      await targetPage.screencast?.hideActions?.().catch(() => undefined);
      // Keep single-shot capture fallback if screencast is unsupported (e.g. test fakes).
    }
  }
}

export async function syncActivePageAndRestartLiveStream(
  sessions: ReadonlyMap<string, ActivePageSession>,
  active: ActivePageSession,
  targetPage: PlaywrightPage,
  options?: { readonly bringToFront?: boolean | undefined },
): Promise<void> {
  await enqueueLiveOp(active, async () => {
    if (!sessions.has(active.sessionId) || active.page !== targetPage || targetPage.isClosed?.()) {
      return;
    }
    if (active.liveListeners.size > 0 || active.liveStopper) {
      await stopLiveStreamLocked(active).catch(() => undefined);
    }
    if (!sessions.has(active.sessionId) || active.page !== targetPage || targetPage.isClosed?.()) {
      return;
    }
    await syncPageViewport(active, targetPage);
    if (options?.bringToFront) {
      await targetPage.bringToFront?.().catch(() => undefined);
    }
    if (
      sessions.has(active.sessionId) &&
      active.page === targetPage &&
      !targetPage.isClosed?.() &&
      active.liveListeners.size > 0
    ) {
      await startLiveStreamLocked(sessions, active).catch(() => undefined);
    }
  });
}

export async function resizeSessionViewport(
  sessions: ReadonlyMap<string, ActivePageSession>,
  sessionId: string,
  active: ActivePageSession,
  width: number,
  height: number,
): Promise<{ readonly width: number; readonly height: number }> {
  const clampedWidth = Math.min(1600, Math.max(320, Math.round(width))) & ~1;
  const clampedHeight = Math.min(1000, Math.max(360, Math.round(height))) & ~1;
  await enqueueLiveOp(active, async () => {
    const targetPage = active.page;
    if (!sessions.has(sessionId) || targetPage.isClosed?.()) return;
    const current = getSessionViewportSize(sessions.get(sessionId));
    if (
      Math.abs(current.width - clampedWidth) <= 4 &&
      Math.abs(current.height - clampedHeight) <= 4 &&
      Math.abs(active.viewportSize.width - clampedWidth) <= 4 &&
      Math.abs(active.viewportSize.height - clampedHeight) <= 4
    ) {
      return;
    }
    if (typeof targetPage.setViewportSize !== 'function') return;
    // Serialize viewport changes inside liveOpChain and stop any active capture/screencast
    // BEFORE mutating device metrics so Chromium's Page.captureScreenshot cannot restore
    // stale pre-resize Emulation metrics on top of the new viewport.
    if (active.liveListeners.size > 0 || active.liveStopper) {
      await stopLiveStreamLocked(active).catch(() => undefined);
    }
    if (!sessions.has(sessionId)) {
      return;
    }
    if (active.page !== targetPage) {
      // A concurrent tab switch moved active.page while stopping the old stream: persist
      // the requested viewport so the queued syncActivePageAndRestartLiveStream applies it.
      active.viewportSize = { width: clampedWidth, height: clampedHeight };
      return;
    }
    if (targetPage.isClosed?.()) {
      return;
    }
    try {
      await targetPage.setViewportSize({ width: clampedWidth, height: clampedHeight });
      await restoreDesktopScreenMetrics(active, targetPage, clampedWidth, clampedHeight);
      active.viewportSize = { width: clampedWidth, height: clampedHeight };
    } finally {
      // Restart live streaming even if setViewportSize threw transiently; if a concurrent
      // tab switch already moved active.page to another tab, let the queued
      // syncActivePageAndRestartLiveStream handle the newly active tab cleanly.
      if (
        sessions.has(sessionId) &&
        active.page === targetPage &&
        !targetPage.isClosed?.() &&
        active.liveListeners.size > 0 &&
        !active.liveStopper
      ) {
        await startLiveStreamLocked(sessions, active).catch(() => undefined);
      }
    }
  });
  return getSessionViewportSize(sessions.get(sessionId));
}

export async function subscribeSessionLiveFrames(
  sessions: ReadonlyMap<string, ActivePageSession>,
  active: ActivePageSession,
  listener: BrowserLiveFrameListener,
): Promise<() => void> {
  active.liveListeners.add(listener);
  if (active.lastLiveFrame) {
    try {
      listener(active.lastLiveFrame);
    } catch {
      // ignore listener failure
    }
  }
  await enqueueLiveOp(active, () => startLiveStreamLocked(sessions, active));
  let unsubscribed = false;
  return () => {
    if (unsubscribed) return;
    unsubscribed = true;
    active.liveListeners.delete(listener);
    if (active.liveListeners.size === 0) {
      void stopLiveStream(active);
    }
  };
}

export async function releaseSessionHeldLiveInputs(active: ActivePageSession): Promise<void> {
  if (active.pressedMouseButtons === 0) return;
  const held = active.pressedMouseButtons;
  active.pressedMouseButtons = 0;
  const size = getSessionViewportSize(active);
  const x = Math.round(size.width / 2);
  const y = Math.round(size.height / 2);
  const buttons: Array<{ readonly name: 'left' | 'right' | 'middle'; readonly bit: number }> = [
    { name: 'left', bit: 1 },
    { name: 'right', bit: 2 },
    { name: 'middle', bit: 4 },
  ];
  let remaining = held;
  for (const { name, bit } of buttons) {
    if ((held & bit) === 0) continue;
    remaining &= ~bit;
    if (active.cdp) {
      await active.cdp
        .send('Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x,
          y,
          button: name,
          buttons: remaining,
          modifiers: 0,
          clickCount: 1,
        })
        .catch(() => undefined);
    } else {
      await active.page.mouse.up?.({ button: name, clickCount: 1 }).catch(() => undefined);
    }
  }
}

export async function dispatchSessionLiveInput(
  sessions: ReadonlyMap<string, ActivePageSession>,
  active: ActivePageSession,
  frame: BrowserLiveClientFrame,
): Promise<void> {
  const page = active.page;
  const cdp = active.cdp;
  switch (frame.type) {
    case 'mouse': {
      const button = frame.button ?? 'left';
      const clickCount = frame.click_count ?? 1;
      const modifiers = frame.modifiers ?? 0;
      if (cdp) {
        const mask = mouseButtonBitmask(button);
        if (frame.event === 'move') {
          await cdp.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: frame.x,
            y: frame.y,
            button: 'none',
            buttons: active.pressedMouseButtons,
            modifiers,
          });
        } else if (frame.event === 'down') {
          const nextButtons = active.pressedMouseButtons | mask;
          await cdp.send('Input.dispatchMouseEvent', {
            type: 'mousePressed',
            x: frame.x,
            y: frame.y,
            button,
            buttons: nextButtons,
            modifiers,
            clickCount,
          });
          active.pressedMouseButtons = nextButtons;
        } else if (frame.event === 'up') {
          const nextButtons = active.pressedMouseButtons & ~mask;
          await cdp.send('Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x: frame.x,
            y: frame.y,
            button,
            buttons: nextButtons,
            modifiers,
            clickCount,
          });
          active.pressedMouseButtons = nextButtons;
        } else if (frame.event === 'dblclick') {
          for (const c of [1, 2]) {
            const pressed = active.pressedMouseButtons | mask;
            await cdp.send('Input.dispatchMouseEvent', {
              type: 'mousePressed',
              x: frame.x,
              y: frame.y,
              button,
              buttons: pressed,
              modifiers,
              clickCount: c,
            });
            active.pressedMouseButtons = pressed;
            const released = active.pressedMouseButtons & ~mask;
            await cdp.send('Input.dispatchMouseEvent', {
              type: 'mouseReleased',
              x: frame.x,
              y: frame.y,
              button,
              buttons: released,
              modifiers,
              clickCount: c,
            });
            active.pressedMouseButtons = released;
          }
        } else {
          const pressed = active.pressedMouseButtons | mask;
          await cdp.send('Input.dispatchMouseEvent', {
            type: 'mousePressed',
            x: frame.x,
            y: frame.y,
            button,
            buttons: pressed,
            modifiers,
            clickCount,
          });
          active.pressedMouseButtons = pressed;
          const released = active.pressedMouseButtons & ~mask;
          await cdp.send('Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x: frame.x,
            y: frame.y,
            button,
            buttons: released,
            modifiers,
            clickCount,
          });
          active.pressedMouseButtons = released;
        }
      } else if (frame.event === 'move') {
        await page.mouse.move?.(frame.x, frame.y);
      } else if (frame.event === 'down') {
        await page.mouse.move?.(frame.x, frame.y);
        await page.mouse.down?.({ button, clickCount });
        active.pressedMouseButtons |= mouseButtonBitmask(button);
      } else if (frame.event === 'up') {
        await page.mouse.move?.(frame.x, frame.y);
        await page.mouse.up?.({ button, clickCount });
        active.pressedMouseButtons &= ~mouseButtonBitmask(button);
      } else if (frame.event === 'dblclick') {
        await page.mouse.dblclick?.(frame.x, frame.y, { button });
      } else {
        await page.mouse.click?.(frame.x, frame.y, { button, clickCount });
      }
      if (!active.liveStreamActive) scheduleLiveFramePulse(sessions, active);
      return;
    }
    case 'wheel': {
      if (cdp) {
        await cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: frame.x,
          y: frame.y,
          deltaX: frame.delta_x,
          deltaY: frame.delta_y,
          modifiers: frame.modifiers ?? 0,
        });
      } else {
        await page.mouse.move?.(frame.x, frame.y);
        await page.mouse.wheel(frame.delta_x, frame.delta_y);
      }
      if (!active.liveStreamActive) scheduleLiveFramePulse(sessions, active);
      return;
    }
    case 'key': {
      if (frame.event === 'down') {
        await page.keyboard.down?.(frame.key);
      } else if (frame.event === 'up') {
        await page.keyboard.up?.(frame.key);
      } else {
        await page.keyboard.press(frame.key);
      }
      if (!active.liveStreamActive) scheduleLiveFramePulse(sessions, active);
      return;
    }
    case 'insert_text': {
      // Direct CDP Input.insertText handles CJK IME composition & pasted text cleanly without Playwright wrapper overhead.
      if (cdp) {
        await cdp.send('Input.insertText', { text: frame.text });
      } else {
        await page.keyboard.insertText(frame.text);
      }
      if (!active.liveStreamActive) scheduleLiveFramePulse(sessions, active);
      return;
    }
    default:
      return;
  }
}
