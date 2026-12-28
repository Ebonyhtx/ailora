/**
 * Ailora Browser Bridge — MV3 service worker.
 * The server dispatches actions only for tabs the user explicitly granted from the Side Panel.
 * No cookie export, no all-tabs control, and no reading of unrelated tabs exists here.
 */

const HEARTBEAT_INTERVAL_MS = 20_000;
const HELLO_TIMEOUT_MS = 10_000;
const KEEPALIVE_ALARM_NAME = 'ailora-bridge-keepalive';
const RECONNECT_DELAYS_MS = [2000, 4000, 8000, 15000, 30000];
const FALLBACK_DEFAULTS = {
  appOrigin: 'http://127.0.0.1:8080',
  bridgeUrl: 'ws://127.0.0.1:8080/browser-bridge',
};

let socket = null;
let socketAuthenticated = false;
let tokenRevokeResolver = null;
let localRevokeInProgress = false;
let heartbeatTimer = null;
let reconnectTimer = null;
let reconnectAttempt = 0;
let manualDisconnect = false;
let connectEpoch = 0;
let cachedDefaults = null;
const tabActiveActionCounts = new Map();
const tabIndicatorEpochs = new Map();

function bumpTabIndicatorEpoch(tabKey) {
  const next = (tabIndicatorEpochs.get(tabKey) || 0) + 1;
  tabIndicatorEpochs.set(tabKey, next);
  return next;
}

// MV3 best practice: ensure clicking the toolbar action icon opens the Side Panel directly.
if (chrome.sidePanel && typeof chrome.sidePanel.setPanelBehavior === 'function') {
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => undefined);
}

function stopHeartbeat() {
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function startHeartbeat(targetSocket) {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    if (socket !== targetSocket || targetSocket.readyState !== WebSocket.OPEN) {
      stopHeartbeat();
      return;
    }
    try {
      targetSocket.send(JSON.stringify({ type: 'heartbeat', ts: Date.now() }));
    } catch {
      stopHeartbeat();
    }
  }, HEARTBEAT_INTERVAL_MS);
}

function clearReconnectTimer() {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

async function syncKeepaliveAlarm(enabled) {
  if (!chrome.alarms) return;
  try {
    if (enabled) {
      await chrome.alarms.create(KEEPALIVE_ALARM_NAME, { periodInMinutes: 1 });
    } else {
      await chrome.alarms.clear(KEEPALIVE_ALARM_NAME);
    }
  } catch {
    // Ignore alarms API errors in restricted test environments.
  }
}

function deriveAppOriginFromBridgeUrl(bridgeUrl) {
  if (typeof bridgeUrl !== 'string' || !bridgeUrl.trim()) return '';
  try {
    const parsed = new URL(bridgeUrl.trim());
    if (parsed.protocol === 'wss:') return `https://${parsed.host}`;
    if (parsed.protocol === 'ws:') return `http://${parsed.host}`;
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.origin;
  } catch {
    // Ignore malformed bridge URL.
  }
  return '';
}

function deriveBridgeUrlFromAppOrigin(appOrigin) {
  if (typeof appOrigin !== 'string' || !appOrigin.trim()) return '';
  try {
    const parsed = new URL(appOrigin.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (parsed.username || parsed.password) return '';
    const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${wsProto}//${parsed.host}/browser-bridge`;
  } catch {
    return '';
  }
}

async function loadServerDefaults() {
  if (cachedDefaults) return cachedDefaults;
  try {
    const res = await fetch(chrome.runtime.getURL('server-defaults.json'));
    if (res.ok) {
      const json = await res.json();
      const appOrigin =
        typeof json?.app_origin === 'string' && /^https?:\/\//.test(json.app_origin.trim())
          ? new URL(json.app_origin.trim()).origin
          : FALLBACK_DEFAULTS.appOrigin;
      const bridgeUrl =
        typeof json?.bridge_url === 'string' && /^wss?:\/\//.test(json.bridge_url.trim())
          ? json.bridge_url.trim()
          : deriveBridgeUrlFromAppOrigin(appOrigin) || FALLBACK_DEFAULTS.bridgeUrl;
      cachedDefaults = { appOrigin, bridgeUrl };
      return cachedDefaults;
    }
  } catch {
    // Fall back to loopback defaults when server-defaults.json is unreadable.
  }
  cachedDefaults = { ...FALLBACK_DEFAULTS };
  return cachedDefaults;
}

function broadcastToPanel(payload) {
  try {
    const result = chrome.runtime.sendMessage(payload);
    if (result && typeof result.catch === 'function') {
      result.catch(() => undefined);
    }
  } catch {
    // Side panel is not open; safe to ignore.
  }
}

async function loadConfig() {
  const defaults = await loadServerDefaults();
  const stored = await chrome.storage.local.get([
    'appOrigin',
    'bridgeUrl',
    'pairingToken',
    'autoConnect',
  ]);
  const bridgeUrl =
    typeof stored.bridgeUrl === 'string' && stored.bridgeUrl.trim()
      ? stored.bridgeUrl.trim()
      : defaults.bridgeUrl;
  const appOrigin =
    typeof stored.appOrigin === 'string' && /^https?:\/\//.test(stored.appOrigin.trim())
      ? new URL(stored.appOrigin.trim()).origin
      : deriveAppOriginFromBridgeUrl(bridgeUrl) || defaults.appOrigin;
  return {
    appOrigin,
    bridgeUrl,
    pairingToken: typeof stored.pairingToken === 'string' ? stored.pairingToken.trim() : '',
    autoConnect: stored.autoConnect === true,
  };
}

async function loadGrantedOrigins() {
  const stored = await chrome.storage.local.get(['grantedOrigins']);
  const raw = stored.grantedOrigins;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const map = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string' && /^https?:\/\//.test(value)) map[key] = value;
  }
  return map;
}

async function saveGrantedOrigins(map) {
  await chrome.storage.local.set({ grantedOrigins: map });
}

async function removeOriginPermissions(origins) {
  for (const origin of new Set(origins)) {
    if (!/^https?:\/\//.test(origin)) continue;
    try {
      await chrome.permissions.remove({ origins: [`${origin}/*`] });
    } catch {
      // Permission removal is best-effort; the server-side grant is still revoked.
    }
  }
}

async function clearLocalPairingState() {
  connectEpoch += 1;
  manualDisconnect = true;
  clearReconnectTimer();
  stopHeartbeat();
  await syncKeepaliveAlarm(false);
  const grantedOrigins = await loadGrantedOrigins();
  for (const key of Object.keys(grantedOrigins)) {
    bumpTabIndicatorEpoch(key);
  }
  await removeOriginPermissions(Object.values(grantedOrigins));
  await chrome.storage.local.remove(['pairingToken', 'grantedOrigins', 'autoConnect']);
  socketAuthenticated = false;
  if (socket) {
    const activeSocket = socket;
    socket = null;
    try {
      activeSocket.close();
    } catch {
      // Ignore close errors during local cleanup.
    }
  }
}

function safeSend(frame) {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(frame));
  }
}

async function showIndicator(tabId, mode, expectedOrigin) {
  const normalizedMode =
    mode === 'active' || mode === true ? 'active' : mode === 'granted' ? 'granted' : 'off';
  try {
    await chrome.action.setBadgeText({ tabId, text: normalizedMode === 'off' ? '' : 'A' });
    await chrome.action.setBadgeBackgroundColor({
      tabId,
      color: normalizedMode === 'active' ? '#b54a32' : '#4a6b53',
    });
    if (!expectedOrigin) {
      return;
    }
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (indicatorMode, origin) => {
        if (origin && window.location.origin !== origin) return;
        const id = '__ailora_bridge_indicator__';
        let node = document.getElementById(id);
        if (indicatorMode === 'off') {
          if (node) node.remove();
          return;
        }
        if (!node) {
          node = document.createElement('div');
          node.id = id;
          Object.assign(node.style, {
            position: 'fixed',
            top: '10px',
            right: '10px',
            zIndex: '2147483647',
            padding: '6px 10px',
            borderRadius: '8px',
            color: '#f7f1e6',
            font: '12px/1.4 sans-serif',
            pointerEvents: 'none',
            boxShadow: '0 2px 10px rgba(28, 25, 23, 0.22)',
          });
          document.documentElement.appendChild(node);
        }
        node.dataset.mode = indicatorMode;
        if (indicatorMode === 'active') {
          node.textContent = 'Ailora 正在操作此标签页 · 可在侧栏点「收回授权」';
          node.style.background = 'rgba(181, 74, 50, 0.92)';
        } else {
          node.textContent = '已共享给 Ailora · 可在侧栏点「收回授权」';
          node.style.background = 'rgba(28, 25, 23, 0.78)';
        }
      },
      args: [normalizedMode, expectedOrigin],
    });
  } catch {
    // Indicator is best-effort on restricted pages.
  }
}

async function assertTabMatchesGrantedOrigin(tabIdNum, grantedOrigin) {
  const tab = await chrome.tabs.get(tabIdNum);
  if (!tab || typeof tab.url !== 'string' || !tab.url) {
    throw new Error('Granted tab URL is unavailable');
  }
  let currentOrigin = '';
  try {
    const parsed = new URL(tab.url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      currentOrigin = parsed.origin;
    }
  } catch {
    currentOrigin = '';
  }
  if (!currentOrigin || currentOrigin !== grantedOrigin) {
    throw new Error(`Tab origin changed outside granted origin (${grantedOrigin})`);
  }
  return tab;
}

async function executeAction(tabId, frame) {
  // Protocol frames carry tab ids as strings ("123"); Chrome tabs APIs require integer ids.
  const tabIdNum = Number(tabId);
  if (!Number.isInteger(tabIdNum) || tabIdNum < 0) {
    throw new Error('Invalid tab id');
  }
  const tabKey = String(tabIdNum);
  const grantedOrigins = await loadGrantedOrigins();
  const grantedOrigin = grantedOrigins[tabKey];
  const { action } = frame;
  if (!grantedOrigin) {
    if (action === 'close') {
      await showIndicator(tabIdNum, false);
      return { ok: true };
    }
    throw new Error('Tab is not explicitly granted to Ailora');
  }
  if (action === 'close' || action === 'takeover') {
    bumpTabIndicatorEpoch(tabKey);
    let stillSameOrigin = false;
    try {
      await assertTabMatchesGrantedOrigin(tabIdNum, grantedOrigin);
      stillSameOrigin = true;
    } catch {
      stillSameOrigin = false;
    }
    await showIndicator(tabIdNum, 'off', stillSameOrigin ? grantedOrigin : undefined);
    if (action === 'close' || !stillSameOrigin) {
      return { ok: true };
    }
    return snapshotTab(tabIdNum, grantedOrigin);
  }
  await assertTabMatchesGrantedOrigin(tabIdNum, grantedOrigin);
  if (action === 'handback') {
    await showIndicator(tabIdNum, 'granted', grantedOrigin);
    return snapshotTab(tabIdNum, grantedOrigin);
  }
  const runWithActiveIndicator = async (work) => {
    const startEpoch = tabIndicatorEpochs.get(tabKey) || 0;
    const prevCount = tabActiveActionCounts.get(tabKey) || 0;
    tabActiveActionCounts.set(tabKey, prevCount + 1);
    await showIndicator(tabIdNum, 'active', grantedOrigin);
    try {
      return await work();
    } finally {
      const nextCount = Math.max(0, (tabActiveActionCounts.get(tabKey) || 1) - 1);
      if (nextCount === 0) tabActiveActionCounts.delete(tabKey);
      else tabActiveActionCounts.set(tabKey, nextCount);
      if (nextCount === 0 && (tabIndicatorEpochs.get(tabKey) || 0) === startEpoch) {
        const latestGranted = await loadGrantedOrigins();
        if (latestGranted[tabKey] === grantedOrigin) {
          let stillMatches = false;
          try {
            await assertTabMatchesGrantedOrigin(tabIdNum, grantedOrigin);
            stillMatches = true;
          } catch {
            stillMatches = false;
          }
          if (
            stillMatches &&
            (tabActiveActionCounts.get(tabKey) || 0) === 0 &&
            (tabIndicatorEpochs.get(tabKey) || 0) === startEpoch
          ) {
            await showIndicator(tabIdNum, 'granted', grantedOrigin);
          }
        }
      }
    }
  };
  if (action === 'navigate') {
    if (!frame.url) throw new Error('Missing URL');
    let parsedUrl;
    try {
      parsedUrl = new URL(frame.url);
    } catch {
      throw new Error('Invalid navigation URL');
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error('Only http/https navigation URLs are permitted');
    }
    if (parsedUrl.origin !== grantedOrigin) {
      throw new Error(`Navigation outside granted origin (${grantedOrigin}) is blocked`);
    }
    return await runWithActiveIndicator(async () => {
      await chrome.tabs.update(tabIdNum, { url: parsedUrl.toString() });
      await waitForTabComplete(tabIdNum, 20000);
      return await snapshotTab(tabIdNum, grantedOrigin);
    });
  }
  return await runWithActiveIndicator(() =>
    executeGrantedTabAction(tabIdNum, frame, grantedOrigin),
  );
}

async function executeGrantedTabAction(tabIdNum, frame, grantedOrigin) {
  const { action } = frame;
  if (action === 'screenshot') {
    const freshTab = await assertTabMatchesGrantedOrigin(tabIdNum, grantedOrigin);
    if (freshTab.active !== true) {
      throw new Error('Screenshot refused: the granted tab is not currently active');
    }
    const dataUrl = await chrome.tabs.captureVisibleTab(freshTab.windowId, { format: 'png' });
    const base64 = dataUrl.includes(',') ? dataUrl.slice(dataUrl.indexOf(',') + 1) : dataUrl;
    return { screenshot_b64: base64 };
  }
  if (action === 'snapshot') return snapshotTab(tabIdNum, grantedOrigin);
  if (action === 'back') {
    const backRes = await runInTab(
      tabIdNum,
      (expectedOrigin) => {
        if (expectedOrigin && window.location.origin !== expectedOrigin) {
          return { origin_mismatch: true };
        }
        window.history.back();
        return { ok: true };
      },
      [grantedOrigin],
      grantedOrigin,
    );
    if (backRes.error) throw new Error(backRes.error);
    await new Promise((r) => setTimeout(r, 400));
    return snapshotTab(tabIdNum, grantedOrigin);
  }
  if (action === 'wait') {
    const ms = Math.min(Math.max(Number(frame.wait_ms) || 1000, 100), 10000);
    await new Promise((r) => setTimeout(r, ms));
    return snapshotTab(tabIdNum, grantedOrigin);
  }
  if (action === 'click') {
    const result = await runInTab(
      tabIdNum,
      (ref, selector, expectedOrigin) => {
        if (expectedOrigin && window.location.origin !== expectedOrigin) {
          return { origin_mismatch: true };
        }
        const reg = globalThis.__ailoraRefs;
        const refEl = ref && reg instanceof Map ? reg.get(ref) : null;
        const el = ref
          ? refEl && refEl.isConnected
            ? refEl
            : null
          : selector
            ? document.querySelector(selector)
            : null;
        if (!el) {
          return {
            error: ref
              ? `Element ref "${ref}" not found or stale; run snapshot first.`
              : 'Element not found',
          };
        }
        el.scrollIntoView?.({ block: 'center', inline: 'center' });
        el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        el.click();
        return { clicked: true };
      },
      [frame.ref || '', frame.selector || '', grantedOrigin],
      grantedOrigin,
    );
    if (result.error) throw new Error(result.error);
    return snapshotTab(tabIdNum, grantedOrigin);
  }
  if (action === 'hover') {
    const result = await runInTab(
      tabIdNum,
      (ref, selector, expectedOrigin) => {
        if (expectedOrigin && window.location.origin !== expectedOrigin) {
          return { origin_mismatch: true };
        }
        const reg = globalThis.__ailoraRefs;
        const refEl = ref && reg instanceof Map ? reg.get(ref) : null;
        const el = ref
          ? refEl && refEl.isConnected
            ? refEl
            : null
          : selector
            ? document.querySelector(selector)
            : null;
        if (!el) return { error: ref ? `Element ref "${ref}" not found` : 'Element not found' };
        el.scrollIntoView?.({ block: 'center', inline: 'center' });
        el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
        return { hovered: true };
      },
      [frame.ref || '', frame.selector || '', grantedOrigin],
      grantedOrigin,
    );
    if (result.error) throw new Error(result.error);
    return snapshotTab(tabIdNum, grantedOrigin);
  }
  if (action === 'type') {
    const result = await runInTab(
      tabIdNum,
      (text, ref, selector, submit, expectedOrigin) => {
        if (expectedOrigin && window.location.origin !== expectedOrigin) {
          return { origin_mismatch: true };
        }
        const reg = globalThis.__ailoraRefs;
        const refEl = ref && reg instanceof Map ? reg.get(ref) : null;
        const el = ref
          ? refEl && refEl.isConnected
            ? refEl
            : null
          : selector
            ? document.querySelector(selector)
            : document.activeElement;
        if (
          !el ||
          !(
            el instanceof HTMLInputElement ||
            el instanceof HTMLTextAreaElement ||
            el.isContentEditable
          )
        ) {
          return { error: 'No editable target' };
        }
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
          el.focus();
          const proto = Object.getPrototypeOf(el);
          const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
          if (desc && typeof desc.set === 'function') desc.set.call(el, text);
          else el.value = text;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        } else {
          el.focus();
          el.textContent = text;
          el.dispatchEvent(new InputEvent('input', { bubbles: true }));
        }
        if (submit) {
          el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
          if (el.form && typeof el.form.requestSubmit === 'function') {
            el.form.requestSubmit();
          }
        }
        return { typed: true };
      },
      [
        frame.text || '',
        frame.ref || '',
        frame.selector || '',
        frame.submit === true,
        grantedOrigin,
      ],
      grantedOrigin,
    );
    if (result.error) throw new Error(result.error);
    return snapshotTab(tabIdNum, grantedOrigin);
  }
  if (action === 'press_key') {
    const key = frame.key || 'Enter';
    await runInTab(
      tabIdNum,
      (rawKey, expectedOrigin) => {
        if (expectedOrigin && window.location.origin !== expectedOrigin) {
          return { origin_mismatch: true };
        }
        const keyMap = {
          ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
          ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
          ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
          ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
          Enter: { key: 'Enter', code: 'Enter', keyCode: 13 },
          Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
          Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
          Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
          Space: { key: ' ', code: 'Space', keyCode: 32 },
          ' ': { key: ' ', code: 'Space', keyCode: 32 },
          PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
          PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
          Home: { key: 'Home', code: 'Home', keyCode: 36 },
          End: { key: 'End', code: 'End', keyCode: 35 },
        };
        let meta = Object.prototype.hasOwnProperty.call(keyMap, rawKey) ? keyMap[rawKey] : null;
        if (!meta) {
          if (rawKey.length === 1 && /^[a-zA-Z]$/.test(rawKey)) {
            const upper = rawKey.toUpperCase();
            meta = { key: rawKey, code: `Key${upper}`, keyCode: upper.charCodeAt(0) };
          } else if (rawKey.length === 1 && /^[0-9]$/.test(rawKey)) {
            meta = { key: rawKey, code: `Digit${rawKey}`, keyCode: rawKey.charCodeAt(0) };
          } else {
            meta = { key: rawKey, code: rawKey, keyCode: 0 };
          }
        }
        const target =
          document.activeElement && document.activeElement !== document.documentElement
            ? document.activeElement
            : document.body || document.documentElement;
        const eventInit = {
          key: meta.key,
          code: meta.code,
          keyCode: meta.keyCode,
          which: meta.keyCode,
          bubbles: true,
          cancelable: true,
          composed: true,
        };
        const allowDefault = target.dispatchEvent(new KeyboardEvent('keydown', eventInit));
        if (allowDefault && (meta.key.length === 1 || meta.key === 'Enter')) {
          target.dispatchEvent(new KeyboardEvent('keypress', eventInit));
        }
        target.dispatchEvent(new KeyboardEvent('keyup', eventInit));
        if (
          allowDefault &&
          meta.key === 'Enter' &&
          target instanceof HTMLInputElement &&
          target.form
        ) {
          target.form.requestSubmit?.();
        }
        return { pressed: meta.key, code: meta.code, keyCode: meta.keyCode };
      },
      [key, grantedOrigin],
      grantedOrigin,
    );
    await new Promise((r) => setTimeout(r, 150));
    return snapshotTab(tabIdNum, grantedOrigin);
  }
  if (action === 'select_option') {
    const result = await runInTab(
      tabIdNum,
      (ref, selector, value, expectedOrigin) => {
        if (expectedOrigin && window.location.origin !== expectedOrigin) {
          return { origin_mismatch: true };
        }
        const reg = globalThis.__ailoraRefs;
        const refEl = ref && reg instanceof Map ? reg.get(ref) : null;
        const el = ref
          ? refEl && refEl.isConnected
            ? refEl
            : null
          : selector
            ? document.querySelector(selector)
            : null;
        if (!(el instanceof HTMLSelectElement)) {
          return { error: 'Target is not a <select> element' };
        }
        const match = Array.from(el.options).find(
          (opt) => opt.value === value || opt.text.trim() === value,
        );
        if (!match) return { error: `Option "${value}" not found` };
        el.value = match.value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { selected: match.value };
      },
      [frame.ref || '', frame.selector || '', frame.value || '', grantedOrigin],
      grantedOrigin,
    );
    if (result.error) throw new Error(result.error);
    return snapshotTab(tabIdNum, grantedOrigin);
  }
  if (action === 'scroll') {
    const scrollRes = await runInTab(
      tabIdNum,
      (direction, expectedOrigin) => {
        if (expectedOrigin && window.location.origin !== expectedOrigin) {
          return { origin_mismatch: true };
        }
        const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
        const vh = window.innerHeight || document.documentElement.clientHeight || 720;
        const cx = Math.floor(vw / 2);
        const cy = Math.floor(vh / 2);
        const findScrollable = (startEl, dir) => {
          let el = startEl;
          while (el && el !== document.documentElement && el !== document.body) {
            const style = window.getComputedStyle(el);
            const overflowY = style.overflowY;
            if (
              (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') &&
              el.scrollHeight > el.clientHeight + 4
            ) {
              const canMove =
                dir === 'up' || dir === 'top'
                  ? el.scrollTop > 2
                  : el.scrollTop + el.clientHeight < el.scrollHeight - 2;
              if (canMove) return el;
            }
            el = el.parentElement;
          }
          return null;
        };
        const centerEl = document.elementFromPoint(cx, cy) || document.body;
        if (direction === 'top' || direction === 'bottom') {
          const beforeWin = window.scrollY;
          window.scrollTo({
            top: direction === 'top' ? 0 : document.documentElement.scrollHeight,
            left: 0,
            behavior: 'instant',
          });
          if (Math.abs(window.scrollY - beforeWin) >= 2) {
            return { scrolled: true, mode: 'window' };
          }
          const container = findScrollable(centerEl, direction);
          if (container) {
            container.scrollTo({
              top: direction === 'top' ? 0 : container.scrollHeight,
              left: 0,
              behavior: 'instant',
            });
            return { scrolled: true, mode: 'container' };
          }
          return { scrolled: true, mode: 'window' };
        }
        const delta = direction === 'up' ? -500 : 500;
        const beforeWin = window.scrollY;
        window.scrollBy({ top: delta, left: 0, behavior: 'instant' });
        if (Math.abs(window.scrollY - beforeWin) >= 2) {
          return { scrolled: true, mode: 'window' };
        }
        const container = findScrollable(centerEl, direction);
        if (container) {
          const beforeTop = container.scrollTop;
          container.scrollBy({ top: delta, left: 0, behavior: 'instant' });
          if (Math.abs(container.scrollTop - beforeTop) >= 2) {
            return { scrolled: true, mode: 'container' };
          }
        }
        const wheelTarget = centerEl || document.body || document.documentElement;
        wheelTarget.dispatchEvent(
          new WheelEvent('wheel', {
            deltaY: delta,
            deltaX: 0,
            deltaMode: 0,
            clientX: cx,
            clientY: cy,
            bubbles: true,
            cancelable: true,
            composed: true,
          }),
        );
        return { scrolled: true, mode: 'wheel' };
      },
      [frame.direction || 'down', grantedOrigin],
      grantedOrigin,
    );
    if (scrollRes && scrollRes.mode === 'wheel') {
      await new Promise((r) => setTimeout(r, 250));
    }
    return snapshotTab(tabIdNum, grantedOrigin);
  }
  throw new Error(`Unsupported action ${action}`);
}

function waitForTabComplete(tabId, timeoutMs) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    }, timeoutMs);
    const listener = (updatedId, info) => {
      if (updatedId === tabId && info.status === 'complete') {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
  });
}

async function runInTab(tabId, func, args, expectedOrigin) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func,
    args,
  });
  const res = results && results[0] ? results[0].result || {} : {};
  if (res && res.origin_mismatch) {
    throw new Error(`Tab origin changed outside granted origin (${expectedOrigin || 'unknown'})`);
  }
  return res;
}

async function snapshotTab(tabId, expectedOrigin) {
  const tab = expectedOrigin
    ? await assertTabMatchesGrantedOrigin(tabId, expectedOrigin)
    : await chrome.tabs.get(tabId);
  const result = await runInTab(
    tabId,
    (originGuard) => {
      if (originGuard && window.location.origin !== originGuard) {
        return { origin_mismatch: true };
      }
      const text = (document.body?.innerText || '').slice(0, 12000);
      // Store ephemeral refs in an isolated-world Map so untrusted page scripts cannot tamper with refs.
      const refRegistry = new Map();
      globalThis.__ailoraRefs = refRegistry;
      const interactiveSel = [
        'a[href]',
        'button',
        'input:not([type="hidden"])',
        'textarea',
        'select',
        '[role="button"]',
        '[role="link"]',
        '[role="textbox"]',
        '[role="combobox"]',
        '[role="checkbox"]',
        '[role="radio"]',
        '[role="tab"]',
        '[contenteditable="true"]',
      ].join(', ');
      const ariaLines = [];
      let refCounter = 0;
      const candidates = document.querySelectorAll(interactiveSel);
      for (const el of candidates) {
        if (refCounter >= 240) break;
        if (el.id === '__ailora_bridge_indicator__') continue;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        const style = window.getComputedStyle(el);
        if (style.visibility === 'hidden' || style.display === 'none') continue;
        const ref = `e${++refCounter}`;
        refRegistry.set(ref, el);
        const tag = el.tagName.toLowerCase();
        const role =
          el.getAttribute('role') ||
          (tag === 'a'
            ? 'link'
            : tag === 'button'
              ? 'button'
              : tag === 'select'
                ? 'combobox'
                : tag === 'textarea'
                  ? 'textbox'
                  : tag === 'input'
                    ? el.type === 'checkbox'
                      ? 'checkbox'
                      : el.type === 'radio'
                        ? 'radio'
                        : el.type === 'submit' || el.type === 'button' || el.type === 'reset'
                          ? 'button'
                          : 'textbox'
                    : 'generic');
        // Per WAI-ARIA accname: NEVER read live user-entered values from password/text inputs.
        const buttonInputValue =
          el instanceof HTMLInputElement &&
          (el.type === 'button' || el.type === 'submit' || el.type === 'reset')
            ? el.value
            : '';
        const rawName =
          el.getAttribute('aria-label') ||
          el.getAttribute('placeholder') ||
          (el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.textContent : '') ||
          el.textContent ||
          buttonInputValue ||
          '';
        const label = rawName.replace(/\s+/g, ' ').trim().slice(0, 80);
        const safeLabel = label.replace(/"/g, '\\"');
        ariaLines.push(`- ${role}${safeLabel ? ` "${safeLabel}"` : ''} [ref=${ref}]`);
      }
      const ariaSnapshot = ariaLines.length > 0 ? ariaLines.join('\n') : undefined;
      const paymentPattern =
        /(?:place\s+order|pay\s+now|complete\s+purchase|buy\s+now|确认支付|立即支付|去结算|提交订单|付款)/i;
      const paymentUrl = /(?:^|\/)(?:checkout|payment|pay|billing|order\/confirm|cart)(?:\/|$|\?)/i;
      const url = location.href;
      const title = document.title || '';
      const looksLikePayment =
        paymentUrl.test(new URL(url).pathname) ||
        paymentPattern.test(text) ||
        paymentPattern.test(title);
      const amountMatch = /(?:\$|USD\s*)(\d+(?:,\d{3})*(?:\.\d{1,2})?)/i.exec(
        `${title} ${text.slice(0, 4000)}`,
      );
      const amount = amountMatch ? Number(amountMatch[1].replaceAll(',', '')) : undefined;
      return {
        url,
        title,
        text,
        ...(ariaSnapshot ? { aria_snapshot: ariaSnapshot } : {}),
        is_login_page:
          /(?:^|\/)(?:login|signin|sign-in|auth|sso)(?:\/|$|\?)/i.test(url) ||
          !!document.querySelector('input[type="password"]'),
        has_captcha:
          !!document.querySelector(
            'iframe[src*="captcha" i], .captcha, #captcha, [data-captcha], [class*="captcha" i]',
          ) || /captcha|验证码|安全验证|人机验证/i.test(title + text.slice(0, 2000)),
        looks_like_payment: looksLikePayment,
        payment_merchant: looksLikePayment
          ? (title.trim() || new URL(url).hostname).slice(0, 120)
          : undefined,
        payment_amount_usd: amount,
      };
    },
    [expectedOrigin || ''],
    expectedOrigin,
  );
  const finalUrl = (result && result.url) || tab.url || '';
  if (expectedOrigin) {
    let actualOrigin = '';
    try {
      const parsed = new URL(finalUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        actualOrigin = parsed.origin;
      }
    } catch {
      actualOrigin = '';
    }
    if (!actualOrigin || actualOrigin !== expectedOrigin) {
      throw new Error(`Tab origin changed outside granted origin (${expectedOrigin})`);
    }
  }
  return {
    ...result,
    url: finalUrl,
    title: (result && result.title) || tab.title || '',
  };
}

async function scheduleReconnect(expectedEpoch = connectEpoch) {
  clearReconnectTimer();
  const config = await loadConfig();
  if (
    expectedEpoch !== connectEpoch ||
    manualDisconnect ||
    !config.autoConnect ||
    !config.pairingToken
  ) {
    if (manualDisconnect || !config.autoConnect || !config.pairingToken) {
      await syncKeepaliveAlarm(false);
    }
    return;
  }
  if (
    socket &&
    (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)
  ) {
    return;
  }
  const delay = RECONNECT_DELAYS_MS[Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (expectedEpoch !== connectEpoch || manualDisconnect) return;
    void connect({ fromAutoReconnect: true, expectedEpoch });
  }, delay);
}

async function reannounceGrantedTabs(targetSocket) {
  if (socket !== targetSocket || targetSocket.readyState !== WebSocket.OPEN) return;
  const grantedOrigins = await loadGrantedOrigins();
  const entries = Object.entries(grantedOrigins);
  if (entries.length === 0) return;
  const staleOrigins = new Set();
  let mutated = false;
  for (const [tabKey, grantedOrigin] of entries) {
    const tabIdNum = Number(tabKey);
    if (!Number.isInteger(tabIdNum) || tabIdNum < 0) {
      delete grantedOrigins[tabKey];
      staleOrigins.add(grantedOrigin);
      mutated = true;
      if (socket === targetSocket && targetSocket.readyState === WebSocket.OPEN) {
        safeSend({ type: 'revoke_tab', tab_id: tabKey });
      }
      continue;
    }
    try {
      const tab = await assertTabMatchesGrantedOrigin(tabIdNum, grantedOrigin);
      if (socket !== targetSocket || targetSocket.readyState !== WebSocket.OPEN) return;
      safeSend({
        type: 'grant_tab',
        tab_id: tabKey,
        origin: grantedOrigin,
        title: tab.title || grantedOrigin,
      });
      await showIndicator(tabIdNum, 'granted', grantedOrigin);
    } catch {
      delete grantedOrigins[tabKey];
      staleOrigins.add(grantedOrigin);
      mutated = true;
      if (socket === targetSocket && targetSocket.readyState === WebSocket.OPEN) {
        safeSend({ type: 'revoke_tab', tab_id: tabKey });
      }
    }
  }
  if (mutated) {
    await saveGrantedOrigins(grantedOrigins);
    const remaining = new Set(Object.values(grantedOrigins));
    await removeOriginPermissions([...staleOrigins].filter((origin) => !remaining.has(origin)));
  }
}

async function connect(options = {}) {
  const fromAutoReconnect = options && options.fromAutoReconnect === true;
  const epoch = fromAutoReconnect
    ? typeof options.expectedEpoch === 'number'
      ? options.expectedEpoch
      : connectEpoch
    : ++connectEpoch;
  if (!fromAutoReconnect) {
    manualDisconnect = false;
    reconnectAttempt = 0;
  }
  const config = await loadConfig();
  if (epoch !== connectEpoch || manualDisconnect) {
    return { ok: false, error: '已断开连接' };
  }
  if (!config.pairingToken) {
    return { ok: false, error: '请先在侧栏粘贴配对令牌' };
  }
  if (fromAutoReconnect && !config.autoConnect) {
    return { ok: false, error: '已断开连接' };
  }
  if (
    fromAutoReconnect &&
    socket &&
    (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)
  ) {
    return { ok: true };
  }
  if (!fromAutoReconnect) {
    await chrome.storage.local.set({ autoConnect: true });
    if (epoch !== connectEpoch || manualDisconnect) {
      return { ok: false, error: '已断开连接' };
    }
    await syncKeepaliveAlarm(true);
    if (epoch !== connectEpoch || manualDisconnect) {
      return { ok: false, error: '已断开连接' };
    }
  }
  clearReconnectTimer();
  stopHeartbeat();
  socketAuthenticated = false;
  if (socket) {
    const prevSocket = socket;
    socket = null;
    try {
      prevSocket.close();
    } catch {
      // ignore
    }
  }
  return await new Promise((resolve) => {
    let settled = false;
    let helloTimer = null;
    const clearHelloTimer = () => {
      if (helloTimer !== null) {
        clearTimeout(helloTimer);
        helloTimer = null;
      }
    };
    const resolveOnce = (result) => {
      clearHelloTimer();
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let currentSocket;
    try {
      currentSocket = new WebSocket(config.bridgeUrl);
    } catch {
      resolveOnce({ ok: false, error: '无法连接到 Ailora，请检查地址' });
      if (epoch === connectEpoch && !manualDisconnect) void scheduleReconnect(epoch);
      return;
    }
    socket = currentSocket;
    currentSocket.addEventListener('open', () => {
      if (socket !== currentSocket || epoch !== connectEpoch || manualDisconnect) {
        resolveOnce({ ok: false, error: '连接已取消' });
        try {
          currentSocket.close();
        } catch {
          // ignore
        }
        return;
      }
      helloTimer = setTimeout(() => {
        if (socket === currentSocket && !socketAuthenticated) {
          resolveOnce({ ok: false, error: 'Ailora 握手超时，请检查配对令牌或网络' });
          try {
            currentSocket.close();
          } catch {
            // ignore
          }
        }
      }, HELLO_TIMEOUT_MS);
      safeSend({
        type: 'hello',
        token: config.pairingToken,
        extension_version: chrome.runtime.getManifest().version,
      });
    });
    currentSocket.addEventListener('error', () => {
      resolveOnce({ ok: false, error: '无法连接到 Ailora，请检查服务是否在线' });
      if (socket !== currentSocket) return;
    });
    currentSocket.addEventListener('close', (event) => {
      const wasAuthError = Boolean(event && event.code === 1008);
      resolveOnce({
        ok: false,
        error: wasAuthError ? '配对令牌无效或已过期，请重新连接' : '连接已关闭',
      });
      if (socket !== currentSocket) return;
      stopHeartbeat();
      socketAuthenticated = false;
      socket = null;
      void loadConfig()
        .then((cfg) => {
          broadcastToPanel({
            type: 'bridge_status',
            connected: false,
            hasToken: Boolean(cfg.pairingToken),
            authError: wasAuthError,
          });
        })
        .catch(() => undefined);
      if (wasAuthError) {
        connectEpoch += 1;
        manualDisconnect = true;
        clearReconnectTimer();
        void chrome.storage.local.set({ autoConnect: false }).catch(() => undefined);
        void syncKeepaliveAlarm(false);
        return;
      }
      if (epoch === connectEpoch && !manualDisconnect) {
        void scheduleReconnect(epoch);
      }
    });
    currentSocket.addEventListener('message', async (event) => {
      if (socket !== currentSocket) return;
      let frame;
      try {
        frame = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (frame.type === 'pong') {
        return;
      }
      if (frame.type === 'hello_ack') {
        socketAuthenticated = true;
        reconnectAttempt = 0;
        startHeartbeat(currentSocket);
        resolveOnce({ ok: true });
        broadcastToPanel({
          type: 'bridge_status',
          connected: true,
          hasToken: true,
        });
        await reannounceGrantedTabs(currentSocket);
        return;
      }
      if (frame.type === 'error') {
        if (!socketAuthenticated) {
          const authMessage =
            frame.code === 'ERR_AUTH_UNAUTHENTICATED'
              ? '配对令牌无效或已过期，请重新连接'
              : frame.message || '配对校验失败';
          resolveOnce({ ok: false, error: authMessage });
        } else {
          broadcastToPanel({
            type: 'bridge_error',
            code: frame.code,
            message: frame.message,
            request_id: frame.request_id,
          });
        }
        return;
      }
      if (frame.type === 'token_revoked') {
        const resolveRevoke = tokenRevokeResolver;
        tokenRevokeResolver = null;
        const initiatedLocally = localRevokeInProgress;
        await clearLocalPairingState();
        broadcastToPanel({
          type: 'bridge_status',
          connected: false,
          hasToken: false,
          revoked: !initiatedLocally,
        });
        if (resolveRevoke) resolveRevoke(true);
        return;
      }
      if (!socketAuthenticated) {
        return;
      }
      if (frame.type === 'chat_history') {
        broadcastToPanel({
          type: 'bridge_chat_history',
          thread_id: frame.thread_id,
          messages: frame.messages,
          pending_approvals: frame.pending_approvals,
        });
        return;
      }
      if (frame.type === 'chat_ack') {
        broadcastToPanel({
          type: 'bridge_chat_ack',
          request_id: frame.request_id,
          thread_id: frame.thread_id,
          user_message_id: frame.user_message_id,
        });
        return;
      }
      if (frame.type === 'chat_event') {
        broadcastToPanel({
          type: 'bridge_chat_event',
          frame: frame.frame,
        });
        return;
      }
      if (frame.type === 'action') {
        try {
          const result = await executeAction(frame.tab_id, frame);
          safeSend({
            type: 'action_result',
            request_id: frame.request_id,
            ok: true,
            result,
          });
        } catch (err) {
          safeSend({
            type: 'action_result',
            request_id: frame.request_id,
            ok: false,
            error: err instanceof Error ? err.message : 'Action failed',
          });
        }
      }
    });
  });
}

async function disconnect() {
  connectEpoch += 1;
  manualDisconnect = true;
  clearReconnectTimer();
  stopHeartbeat();
  socketAuthenticated = false;
  await chrome.storage.local.set({ autoConnect: false });
  await syncKeepaliveAlarm(false);
  if (socket) {
    const activeSocket = socket;
    socket = null;
    try {
      activeSocket.close();
    } catch {
      // ignore
    }
  }
  const config = await loadConfig();
  broadcastToPanel({
    type: 'bridge_status',
    connected: false,
    hasToken: Boolean(config.pairingToken),
    reason: 'disconnected',
  });
  return { ok: true };
}

async function revokeToken() {
  localRevokeInProgress = true;
  try {
    connectEpoch += 1;
    manualDisconnect = true;
    clearReconnectTimer();
    stopHeartbeat();
    await syncKeepaliveAlarm(false);
    const hadOpenSocket = Boolean(
      socket && socket.readyState === WebSocket.OPEN && socketAuthenticated,
    );
    let acked = false;
    if (hadOpenSocket) {
      acked = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (tokenRevokeResolver === resolveAck) tokenRevokeResolver = null;
          resolve(false);
        }, 3000);
        function resolveAck(value) {
          clearTimeout(timer);
          resolve(value);
        }
        tokenRevokeResolver = resolveAck;
        safeSend({ type: 'revoke_token' });
      });
    }
    await clearLocalPairingState();
    broadcastToPanel({
      type: 'bridge_status',
      connected: false,
      hasToken: false,
      revoked: false,
    });
    if (!hadOpenSocket) {
      return { ok: true, warning: '当前离线，已清除本机配对令牌与站点权限' };
    }
    return acked
      ? { ok: true }
      : { ok: true, warning: '服务器未确认撤销，本机配对令牌与站点权限已清除' };
  } finally {
    localRevokeInProgress = false;
  }
}

async function waitForTabLoadComplete(tabId, timeoutMs = 15_000) {
  const existing = await chrome.tabs.get(tabId).catch(() => null);
  if (existing && existing.status === 'complete') return existing;
  return await new Promise((resolve) => {
    let settled = false;
    const finish = (tab) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve(tab);
    };
    const onUpdated = (updatedId, changeInfo, tab) => {
      if (updatedId === tabId && changeInfo.status === 'complete') {
        finish(tab);
      }
    };
    const timer = setTimeout(async () => {
      const latest = await chrome.tabs.get(tabId).catch(() => null);
      finish(latest);
    }, timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
  });
}

async function autoPairFromAiloraTab(payload = {}) {
  const config = await loadConfig();
  const rawOrigin =
    typeof payload.appOrigin === 'string' && payload.appOrigin.trim()
      ? payload.appOrigin.trim()
      : config.appOrigin;
  let parsedOrigin;
  try {
    parsedOrigin = new URL(rawOrigin);
  } catch {
    return { ok: false, error: '无效的 Ailora 地址，请先在设置中确认连接地址' };
  }
  if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') {
    return { ok: false, error: '仅支持 http/https 的 Ailora 地址' };
  }
  const appOrigin = parsedOrigin.origin;
  const bridgeUrl = deriveBridgeUrlFromAppOrigin(appOrigin);
  if (!bridgeUrl) {
    return { ok: false, error: '无法从当前地址推导连接地址' };
  }

  let hasPerm = false;
  try {
    hasPerm = await chrome.permissions.contains({ origins: [`${appOrigin}/*`] });
  } catch {
    hasPerm = false;
  }
  if (!hasPerm) {
    return { ok: false, error: '需要先授予一次访问 Ailora 页面的临时权限才能自动连接' };
  }

  let openedNewTab = false;
  let previousActiveTabId = null;
  let targetTab = null;
  try {
    const [currentActive] = await chrome.tabs.query({ active: true, currentWindow: true });
    previousActiveTabId = typeof currentActive?.id === 'number' ? currentActive.id : null;
    const allTabs = await chrome.tabs.query({});
    const matchingTabs = allTabs.filter(
      (t) =>
        typeof t.id === 'number' &&
        typeof t.url === 'string' &&
        (t.url === appOrigin || t.url.startsWith(`${appOrigin}/`)) &&
        !t.url.startsWith(`${appOrigin}/bundle-preview/`),
    );
    targetTab = matchingTabs.find((t) => t.status === 'complete') ?? matchingTabs[0] ?? null;

    if (!targetTab) {
      openedNewTab = true;
      targetTab = await chrome.tabs.create({ url: appOrigin, active: true });
    }
    if (!targetTab || typeof targetTab.id !== 'number') {
      return { ok: false, error: '无法打开 Ailora 页面，请手动打开后再试' };
    }
    const loadedTab = await waitForTabLoadComplete(targetTab.id, 15_000);
    if (!loadedTab || typeof loadedTab.url !== 'string') {
      return { ok: false, error: 'Ailora 页面加载超时，请确认已登录 Ailora 后重试' };
    }
    let loadedOrigin = '';
    try {
      loadedOrigin = new URL(loadedTab.url).origin;
    } catch {
      loadedOrigin = '';
    }
    if (loadedOrigin !== appOrigin) {
      await chrome.tabs.update(loadedTab.id, { active: true }).catch(() => undefined);
      return {
        ok: false,
        needsLogin: true,
        error: '请先在打开的页面完成登录，完成后回到侧栏再点一次「一键连接 Ailora」',
      };
    }

    const execResults = await chrome.scripting.executeScript({
      target: { tabId: loadedTab.id },
      args: [appOrigin],
      func: async (expectedOrigin) => {
        if (window.location.origin !== expectedOrigin) {
          return { ok: false, needsLogin: true };
        }
        try {
          const res = await fetch('/api/browser/bridge/pair', {
            method: 'POST',
            credentials: 'same-origin',
            redirect: 'manual',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ label: 'Chrome 侧栏助手' }),
          });
          if (
            res.type === 'opaqueredirect' ||
            (res.status >= 300 && res.status < 400) ||
            res.status === 401 ||
            res.status === 403
          ) {
            return { ok: false, needsLogin: true, status: res.status };
          }
          const data = await res.json().catch(() => null);
          if (!res.ok || !data || typeof data.token !== 'string') {
            return {
              ok: false,
              error:
                (data && data.error && data.error.message) || `自动配对失败（HTTP ${res.status}）`,
            };
          }
          return { ok: true, token: data.token };
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : '与 Ailora 通信失败',
          };
        }
      },
    });
    const pairResult = execResults?.[0]?.result;
    if (!pairResult || pairResult.ok !== true || typeof pairResult.token !== 'string') {
      if (pairResult?.needsLogin) {
        await chrome.tabs.update(loadedTab.id, { active: true }).catch(() => undefined);
        return {
          ok: false,
          needsLogin: true,
          error: '请先在 Ailora 标签页完成登录，然后回到侧栏再点一次「一键连接 Ailora」',
        };
      }
      return {
        ok: false,
        error: pairResult?.error || '自动配对未返回令牌，可在「设置」里手动粘贴配对码',
      };
    }

    await chrome.storage.local.set({
      appOrigin,
      bridgeUrl,
      pairingToken: pairResult.token,
      autoConnect: true,
    });
    if (openedNewTab && previousActiveTabId !== null && previousActiveTabId !== loadedTab.id) {
      await chrome.tabs.update(previousActiveTabId, { active: true }).catch(() => undefined);
    }
    return await connect();
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? `自动配对失败：${err.message}`
          : '自动配对失败，请确认已在浏览器登录 Ailora',
    };
  } finally {
    // Drop temporary pairing permission immediately unless user explicitly granted appOrigin as a tab.
    const grantedOrigins = await loadGrantedOrigins();
    if (!Object.values(grantedOrigins).includes(appOrigin)) {
      await removeOriginPermissions([appOrigin]);
    }
  }
}

async function cleanupUnusedRequestedOrigin(origin) {
  if (!origin || !/^https?:\/\//.test(origin)) return;
  const grantedOrigins = await loadGrantedOrigins();
  if (!Object.values(grantedOrigins).includes(origin)) {
    await removeOriginPermissions([origin]);
  }
}

async function grantCurrentTab(payload = {}) {
  const preRequestedOrigin =
    typeof payload.origin === 'string' && /^https?:\/\//.test(payload.origin) ? payload.origin : '';
  let requestedOrigin = preRequestedOrigin;
  let committedOrigin = '';
  try {
    let tab = null;
    if (typeof payload.tabId === 'number' || typeof payload.tabId === 'string') {
      const numericId = Number(payload.tabId);
      if (Number.isInteger(numericId) && numericId >= 0) {
        tab = await chrome.tabs.get(numericId).catch(() => null);
      }
    }
    if (!tab) {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      tab = tabs[0] ?? null;
    }
    if (!tab || typeof tab.id !== 'number') {
      return { ok: false, error: '未找到当前标签页' };
    }
    let origin = '';
    try {
      origin = tab.url ? new URL(tab.url).origin : '';
    } catch {
      origin = '';
    }
    if (!origin || !/^https?:/.test(origin)) {
      return { ok: false, error: '仅支持授权 http/https 标签页' };
    }
    if (preRequestedOrigin && preRequestedOrigin !== origin) {
      return { ok: false, error: '当前标签页地址已变化，请重新点击授权' };
    }

    let hasPerm = false;
    try {
      hasPerm = await chrome.permissions.contains({ origins: [`${origin}/*`] });
    } catch {
      hasPerm = false;
    }
    if (!hasPerm) {
      // Fallback for callers that invoke grant_tab directly without pre-requesting in Side Panel.
      try {
        hasPerm = await chrome.permissions.request({ origins: [`${origin}/*`] });
        if (hasPerm) requestedOrigin = origin;
      } catch {
        return { ok: false, error: '请在侧栏中重新点击授权按钮以允许访问此网站' };
      }
    }
    if (!hasPerm) return { ok: false, error: '未授予站点权限' };

    if (!socket || socket.readyState !== WebSocket.OPEN || !socketAuthenticated) {
      const config = await loadConfig();
      if (config.pairingToken) {
        const reconn = await connect();
        if (!reconn || !reconn.ok) {
          return {
            ok: false,
            error: (reconn && reconn.error) || '尚未连接到 Ailora，请先连接后再授权标签页',
          };
        }
      } else {
        return { ok: false, error: '尚未连接到 Ailora，请先点击「一键连接 Ailora」' };
      }
    }

    const grantedOrigins = await loadGrantedOrigins();
    const tabKey = String(tab.id);
    const previousOrigin = grantedOrigins[tabKey];
    grantedOrigins[tabKey] = origin;
    await saveGrantedOrigins(grantedOrigins);
    committedOrigin = origin;
    if (
      previousOrigin &&
      previousOrigin !== origin &&
      !Object.values(grantedOrigins).includes(previousOrigin)
    ) {
      await removeOriginPermissions([previousOrigin]);
    }
    safeSend({
      type: 'grant_tab',
      tab_id: tabKey,
      origin,
      title: tab.title || origin,
    });
    await showIndicator(tab.id, 'granted', origin);
    broadcastToPanel({
      type: 'bridge_status',
      connected: true,
      hasToken: true,
      grantedOrigins,
    });
    return { ok: true, tabId: tabKey, origin, title: tab.title || origin };
  } finally {
    if (requestedOrigin && requestedOrigin !== committedOrigin) {
      await cleanupUnusedRequestedOrigin(requestedOrigin);
    }
  }
}

async function revokeCurrentTab(payload = {}) {
  let tab = null;
  if (typeof payload.tabId === 'number' || typeof payload.tabId === 'string') {
    const numericId = Number(payload.tabId);
    if (Number.isInteger(numericId) && numericId >= 0) {
      tab = await chrome.tabs.get(numericId).catch(() => null);
    }
  }
  if (!tab) {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    tab = tabs[0] ?? null;
  }
  if (!tab || typeof tab.id !== 'number') return { ok: false, error: '未找到当前标签页' };
  const tabKey = String(tab.id);
  bumpTabIndicatorEpoch(tabKey);
  safeSend({ type: 'revoke_tab', tab_id: tabKey });
  const grantedOrigins = await loadGrantedOrigins();
  const previousOrigin = grantedOrigins[tabKey];
  const candidates = new Set();
  if (previousOrigin) candidates.add(previousOrigin);
  delete grantedOrigins[tabKey];
  if (typeof tab.url === 'string') {
    try {
      const origin = new URL(tab.url).origin;
      if (/^https?:/.test(origin)) candidates.add(origin);
    } catch {
      // Ignore non-http tabs.
    }
  }
  // Persist grant removal first so any in-flight action sees the revoked state immediately,
  // then remove the DOM indicator while host permissions are still active before dropping them.
  await saveGrantedOrigins(grantedOrigins);
  await showIndicator(tab.id, 'off', previousOrigin);
  const remaining = new Set(Object.values(grantedOrigins));
  await removeOriginPermissions([...candidates].filter((origin) => !remaining.has(origin)));
  const config = await loadConfig();
  broadcastToPanel({
    type: 'bridge_status',
    connected: Boolean(socket && socket.readyState === WebSocket.OPEN && socketAuthenticated),
    hasToken: Boolean(config.pairingToken),
    grantedOrigins,
  });
  return { ok: true };
}

async function ensureConnectedForChat() {
  if (socket && socket.readyState === WebSocket.OPEN && socketAuthenticated) {
    return { ok: true };
  }
  const config = await loadConfig();
  if (!config.pairingToken) {
    return { ok: false, error: '请先连接 Ailora' };
  }
  return await connect();
}

async function openOrFocusAiloraTab(payload = {}) {
  const config = await loadConfig();
  const appOrigin = config.appOrigin;
  if (!appOrigin || !/^https?:\/\//.test(appOrigin)) {
    return { ok: false, error: '尚未配置有效的 Ailora 地址' };
  }
  const rawHash = typeof payload.hash === 'string' ? payload.hash.trim() : '';
  const safeHash = /^#[a-zA-Z0-9_/?=&%.-]{1,160}$/.test(rawHash)
    ? rawHash
    : rawHash.startsWith('#approvals')
      ? '#approvals'
      : '';
  const allTabs = await chrome.tabs.query({});
  const existing = allTabs.find(
    (t) =>
      typeof t.id === 'number' &&
      typeof t.url === 'string' &&
      (t.url === appOrigin || t.url.startsWith(`${appOrigin}/`)) &&
      !t.url.startsWith(`${appOrigin}/bundle-preview/`),
  );
  if (existing) {
    const updateProps = { active: true };
    if (safeHash) {
      try {
        const nextUrl = new URL(existing.url);
        nextUrl.hash = safeHash;
        updateProps.url = nextUrl.toString();
      } catch {
        updateProps.url = `${appOrigin}/${safeHash}`;
      }
    }
    await chrome.tabs.update(existing.id, updateProps);
    if (typeof existing.windowId === 'number' && chrome.windows?.update) {
      await chrome.windows.update(existing.windowId, { focused: true }).catch(() => undefined);
    }
    return { ok: true, tabId: existing.id };
  }
  const targetUrl = safeHash ? `${appOrigin}/${safeHash}` : appOrigin;
  const created = await chrome.tabs.create({ url: targetUrl, active: true });
  return { ok: true, tabId: created?.id };
}

async function cleanupClosedTab(tabKey) {
  bumpTabIndicatorEpoch(tabKey);
  const grantedOrigins = await loadGrantedOrigins();
  const origin = grantedOrigins[tabKey];
  if (!origin) return;
  safeSend({ type: 'revoke_tab', tab_id: tabKey });
  delete grantedOrigins[tabKey];
  await saveGrantedOrigins(grantedOrigins);
  if (!Object.values(grantedOrigins).includes(origin)) {
    await removeOriginPermissions([origin]);
  }
  const config = await loadConfig();
  broadcastToPanel({
    type: 'bridge_status',
    connected: Boolean(socket && socket.readyState === WebSocket.OPEN && socketAuthenticated),
    hasToken: Boolean(config.pairingToken),
    grantedOrigins,
  });
}

chrome.tabs.onRemoved.addListener((tabId) => {
  void cleanupClosedTab(String(tabId));
});

if (chrome.alarms && chrome.alarms.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm && alarm.name === KEEPALIVE_ALARM_NAME) {
      void connect({ fromAutoReconnect: true });
    }
  });
}

if (chrome.runtime.onStartup) {
  chrome.runtime.onStartup.addListener(() => {
    void connect({ fromAutoReconnect: true });
  });
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return false;
  const handlers = {
    connect: () => connect(),
    disconnect,
    revoke_token: revokeToken,
    auto_pair: () => autoPairFromAiloraTab(message),
    grant_tab: () => grantCurrentTab(message),
    revoke_tab: () => revokeCurrentTab(message),
    open_ailora: () => openOrFocusAiloraTab(message),
    chat_sync: async () => {
      const ready = await ensureConnectedForChat();
      if (!ready.ok) return ready;
      safeSend({
        type: 'chat_sync',
        thread_id: typeof message.threadId === 'string' ? message.threadId : 'thread_main',
        ...(typeof message.limit === 'number' ? { limit: message.limit } : {}),
      });
      return { ok: true };
    },
    chat_send: async () => {
      const text = typeof message.text === 'string' ? message.text.trim() : '';
      if (!text) return { ok: false, error: '请输入消息内容' };
      const ready = await ensureConnectedForChat();
      if (!ready.ok) return ready;
      safeSend({
        type: 'chat_send',
        ...(typeof message.requestId === 'string' ? { request_id: message.requestId } : {}),
        thread_id: typeof message.threadId === 'string' ? message.threadId : 'thread_main',
        text,
        ...(message.activeTabId ? { active_tab_id: String(message.activeTabId) } : {}),
      });
      return { ok: true };
    },
    chat_stop: async () => {
      if (socket && socket.readyState === WebSocket.OPEN && socketAuthenticated) {
        safeSend({
          type: 'chat_stop',
          thread_id: typeof message.threadId === 'string' ? message.threadId : 'thread_main',
        });
      }
      return { ok: true };
    },
    status: async () => {
      const config = await loadConfig();
      const grantedOrigins = await loadGrantedOrigins();
      return {
        connected: Boolean(socket && socket.readyState === WebSocket.OPEN && socketAuthenticated),
        hasToken: Boolean(config.pairingToken),
        autoConnect: config.autoConnect,
        appOrigin: config.appOrigin,
        bridgeUrl: config.bridgeUrl,
        grantedOrigins,
      };
    },
  };
  const handler = handlers[message.type];
  if (!handler) return false;
  (async () => {
    try {
      const result = await handler();
      sendResponse(result);
    } catch (err) {
      sendResponse({ ok: false, error: err instanceof Error ? err.message : 'Failed' });
    }
  })();
  return true;
});
