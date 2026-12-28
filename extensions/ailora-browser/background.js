/**
 * Ailora Browser Bridge — MV3 service worker.
 * The server dispatches actions only for tabs the user explicitly granted from the Side Panel.
 * No cookie export, no all-tabs control, and no reading of unrelated tabs exists here.
 */

const HEARTBEAT_INTERVAL_MS = 20_000;
const KEEPALIVE_ALARM_NAME = 'ailora-bridge-keepalive';
const RECONNECT_DELAYS_MS = [2000, 4000, 8000, 15000, 30000];

let socket = null;
let connectedToken = null;
let tokenRevokeResolver = null;
let heartbeatTimer = null;
let reconnectTimer = null;
let reconnectAttempt = 0;
let manualDisconnect = false;
let connectEpoch = 0;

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

async function loadConfig() {
  const stored = await chrome.storage.local.get(['bridgeUrl', 'pairingToken', 'autoConnect']);
  return {
    bridgeUrl:
      typeof stored.bridgeUrl === 'string'
        ? stored.bridgeUrl
        : 'ws://127.0.0.1:8080/browser-bridge',
    pairingToken: typeof stored.pairingToken === 'string' ? stored.pairingToken : '',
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
  await removeOriginPermissions(Object.values(grantedOrigins));
  await chrome.storage.local.remove(['pairingToken', 'grantedOrigins', 'autoConnect']);
  connectedToken = null;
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

async function showIndicator(tabId, active, expectedOrigin) {
  try {
    await chrome.action.setBadgeText({ tabId, text: active ? 'A' : '' });
    await chrome.action.setBadgeBackgroundColor({ tabId, color: '#b54a32' });
    if (!expectedOrigin) {
      return;
    }
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (on, origin) => {
        if (origin && window.location.origin !== origin) return;
        const id = '__ailora_bridge_indicator__';
        let node = document.getElementById(id);
        if (!on) {
          if (node) node.remove();
          return;
        }
        if (!node) {
          node = document.createElement('div');
          node.id = id;
          node.textContent = 'Ailora 正在操作此标签页 · 可在侧栏点「停止」或接管';
          Object.assign(node.style, {
            position: 'fixed',
            top: '10px',
            right: '10px',
            zIndex: '2147483647',
            padding: '6px 10px',
            borderRadius: '6px',
            background: 'rgba(28, 25, 23, 0.86)',
            color: '#f7f1e6',
            font: '12px/1.4 sans-serif',
            pointerEvents: 'none',
          });
          document.documentElement.appendChild(node);
        }
      },
      args: [active, expectedOrigin],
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
    let stillSameOrigin = false;
    try {
      await assertTabMatchesGrantedOrigin(tabIdNum, grantedOrigin);
      stillSameOrigin = true;
    } catch {
      stillSameOrigin = false;
    }
    await showIndicator(tabIdNum, false, stillSameOrigin ? grantedOrigin : undefined);
    if (action === 'close' || !stillSameOrigin) {
      return { ok: true };
    }
    return snapshotTab(tabIdNum, grantedOrigin);
  }
  await assertTabMatchesGrantedOrigin(tabIdNum, grantedOrigin);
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
    await chrome.tabs.update(tabIdNum, { url: parsedUrl.toString() });
    await waitForTabComplete(tabIdNum, 20000);
    const snap = await snapshotTab(tabIdNum, grantedOrigin);
    await showIndicator(tabIdNum, true, grantedOrigin);
    return snap;
  }
  if (action === 'handback') {
    await showIndicator(tabIdNum, true, grantedOrigin);
    return snapshotTab(tabIdNum, grantedOrigin);
  }
  await showIndicator(tabIdNum, true, grantedOrigin);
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
      (k, expectedOrigin) => {
        if (expectedOrigin && window.location.origin !== expectedOrigin) {
          return { origin_mismatch: true };
        }
        const target = document.activeElement || document.body;
        target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));
        target.dispatchEvent(new KeyboardEvent('keypress', { key: k, bubbles: true }));
        target.dispatchEvent(new KeyboardEvent('keyup', { key: k, bubbles: true }));
        if (k === 'Enter' && target instanceof HTMLInputElement && target.form) {
          target.form.requestSubmit?.();
        }
        return { pressed: k };
      },
      [key, grantedOrigin],
      grantedOrigin,
    );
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
    await runInTab(
      tabIdNum,
      (direction, expectedOrigin) => {
        if (expectedOrigin && window.location.origin !== expectedOrigin) {
          return { origin_mismatch: true };
        }
        if (direction === 'top') window.scrollTo(0, 0);
        else if (direction === 'bottom') window.scrollTo(0, document.body.scrollHeight);
        else window.scrollBy(0, direction === 'up' ? -500 : 500);
        return { scrolled: true };
      },
      [frame.direction || 'down', grantedOrigin],
      grantedOrigin,
    );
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
      await showIndicator(tabIdNum, true, grantedOrigin);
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
    const resolveOnce = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let currentSocket;
    try {
      currentSocket = new WebSocket(config.bridgeUrl);
    } catch {
      resolveOnce({ ok: false, error: '无法连接到本机 Ailora' });
      if (epoch === connectEpoch && !manualDisconnect) void scheduleReconnect(epoch);
      return;
    }
    socket = currentSocket;
    connectedToken = config.pairingToken;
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
      safeSend({
        type: 'hello',
        token: config.pairingToken,
        extension_version: chrome.runtime.getManifest().version,
      });
      startHeartbeat(currentSocket);
      resolveOnce({ ok: true });
    });
    currentSocket.addEventListener('error', () => {
      resolveOnce({ ok: false, error: '无法连接到本机 Ailora' });
      if (socket !== currentSocket) return;
    });
    currentSocket.addEventListener('close', (event) => {
      resolveOnce({ ok: false, error: '连接已关闭' });
      if (socket !== currentSocket) return;
      stopHeartbeat();
      socket = null;
      if (event && event.code === 1008) {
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
        reconnectAttempt = 0;
        await reannounceGrantedTabs(currentSocket);
        return;
      }
      if (frame.type === 'token_revoked') {
        const resolveRevoke = tokenRevokeResolver;
        tokenRevokeResolver = null;
        await clearLocalPairingState();
        if (resolveRevoke) resolveRevoke(true);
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
  connectedToken = null;
  return { ok: true };
}

async function revokeToken() {
  connectEpoch += 1;
  manualDisconnect = true;
  clearReconnectTimer();
  stopHeartbeat();
  await syncKeepaliveAlarm(false);
  const hadOpenSocket = Boolean(socket && socket.readyState === WebSocket.OPEN);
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
  await disconnect();
  const grantedOrigins = await loadGrantedOrigins();
  await removeOriginPermissions(Object.values(grantedOrigins));
  await chrome.storage.local.remove(['pairingToken', 'grantedOrigins', 'autoConnect']);
  if (!hadOpenSocket) {
    return { ok: true, warning: '当前离线，已清除本机配对令牌与站点权限' };
  }
  return acked
    ? { ok: true }
    : { ok: true, warning: '服务器未确认撤销，本机配对令牌与站点权限已清除' };
}

async function grantCurrentTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs[0];
  if (!tab || typeof tab.id !== 'number') {
    return { ok: false, error: '未找到当前标签页' };
  }
  const origin = tab.url ? new URL(tab.url).origin : '';
  if (!origin || !/^https?:/.test(origin)) {
    return { ok: false, error: '仅支持授权 http/https 标签页' };
  }
  const granted = await chrome.permissions.request({ origins: [`${origin}/*`] });
  if (!granted) return { ok: false, error: '未授予站点权限' };
  const grantedOrigins = await loadGrantedOrigins();
  const tabKey = String(tab.id);
  const previousOrigin = grantedOrigins[tabKey];
  grantedOrigins[tabKey] = origin;
  await saveGrantedOrigins(grantedOrigins);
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
  await showIndicator(tab.id, true, origin);
  return { ok: true, tabId: tabKey, origin, title: tab.title || origin };
}

async function revokeCurrentTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs[0];
  if (!tab || typeof tab.id !== 'number') return { ok: false, error: '未找到当前标签页' };
  const tabKey = String(tab.id);
  safeSend({ type: 'revoke_tab', tab_id: tabKey });
  const grantedOrigins = await loadGrantedOrigins();
  const previousOrigin = grantedOrigins[tabKey];
  // Remove the DOM indicator while host permissions are still active.
  await showIndicator(tab.id, false, previousOrigin);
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
  await saveGrantedOrigins(grantedOrigins);
  const remaining = new Set(Object.values(grantedOrigins));
  await removeOriginPermissions([...candidates].filter((origin) => !remaining.has(origin)));
  return { ok: true };
}

async function cleanupClosedTab(tabKey) {
  const grantedOrigins = await loadGrantedOrigins();
  const origin = grantedOrigins[tabKey];
  if (!origin) return;
  safeSend({ type: 'revoke_tab', tab_id: tabKey });
  delete grantedOrigins[tabKey];
  await saveGrantedOrigins(grantedOrigins);
  if (!Object.values(grantedOrigins).includes(origin)) {
    await removeOriginPermissions([origin]);
  }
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
    grant_tab: grantCurrentTab,
    revoke_tab: revokeCurrentTab,
    status: async () => {
      const config = await loadConfig();
      return {
        connected: Boolean(socket && socket.readyState === WebSocket.OPEN),
        hasToken: Boolean(config.pairingToken || connectedToken),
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
