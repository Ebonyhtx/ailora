/**
 * Ailora Browser Bridge — MV3 service worker.
 * The server dispatches actions only for tabs the user explicitly granted from the Side Panel.
 * No cookie export, no all-tabs control, and no reading of unrelated tabs exists here.
 */

let socket = null;
let connectedToken = null;
let tokenRevokeResolver = null;

async function loadConfig() {
  const stored = await chrome.storage.local.get(['bridgeUrl', 'pairingToken']);
  return {
    bridgeUrl:
      typeof stored.bridgeUrl === 'string'
        ? stored.bridgeUrl
        : 'ws://127.0.0.1:8080/browser-bridge',
    pairingToken: typeof stored.pairingToken === 'string' ? stored.pairingToken : '',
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
  const grantedOrigins = await loadGrantedOrigins();
  await removeOriginPermissions(Object.values(grantedOrigins));
  await chrome.storage.local.remove(['pairingToken', 'grantedOrigins']);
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

async function showIndicator(tabId, active) {
  try {
    await chrome.action.setBadgeText({ tabId, text: active ? 'A' : '' });
    await chrome.action.setBadgeBackgroundColor({ tabId, color: '#b54a32' });
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (on) => {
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
      args: [active],
    });
  } catch {
    // Indicator is best-effort on restricted pages.
  }
}

async function executeAction(tabId, frame) {
  // Protocol frames carry tab ids as strings ("123"); Chrome tabs APIs require integer ids.
  const tabIdNum = Number(tabId);
  if (!Number.isInteger(tabIdNum) || tabIdNum < 0) {
    throw new Error('Invalid tab id');
  }
  const { action } = frame;
  if (action === 'navigate') {
    if (!frame.url) throw new Error('Missing URL');
    await chrome.tabs.update(tabIdNum, { url: frame.url });
    await waitForTabComplete(tabIdNum, 20000);
    return snapshotTab(tabIdNum);
  }
  if (action === 'screenshot') {
    const dataUrl = await chrome.tabs.captureVisibleTab(undefined, { format: 'png' });
    const base64 = dataUrl.includes(',') ? dataUrl.slice(dataUrl.indexOf(',') + 1) : dataUrl;
    return { screenshot_b64: base64 };
  }
  if (action === 'snapshot') return snapshotTab(tabIdNum);
  if (action === 'click') {
    const result = await runInTab(
      tabIdNum,
      (selector) => {
        const el = selector ? document.querySelector(selector) : null;
        if (!el) return { error: 'Element not found' };
        el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        el.click();
        return { clicked: true };
      },
      [frame.selector || ''],
    );
    if (result.error) throw new Error(result.error);
    return snapshotTab(tabIdNum);
  }
  if (action === 'type') {
    const result = await runInTab(
      tabIdNum,
      (text, selector) => {
        const el = selector ? document.querySelector(selector) : document.activeElement;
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
          el.value = text;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        } else {
          el.textContent = text;
          el.dispatchEvent(new InputEvent('input', { bubbles: true }));
        }
        return { typed: true };
      },
      [frame.text || '', frame.selector || ''],
    );
    if (result.error) throw new Error(result.error);
    return snapshotTab(tabIdNum);
  }
  if (action === 'scroll') {
    await runInTab(
      tabIdNum,
      (direction) => {
        if (direction === 'top') window.scrollTo(0, 0);
        else if (direction === 'bottom') window.scrollTo(0, document.body.scrollHeight);
        else window.scrollBy(0, direction === 'up' ? -500 : 500);
      },
      [frame.direction || 'down'],
    );
    return snapshotTab(tabIdNum);
  }
  if (action === 'close' || action === 'handback' || action === 'takeover') {
    await showIndicator(tabIdNum, action === 'takeover');
    return snapshotTab(tabIdNum);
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

async function runInTab(tabId, func, args) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func,
    args,
  });
  return results && results[0] ? results[0].result || {} : {};
}

async function snapshotTab(tabId) {
  const tab = await chrome.tabs.get(tabId);
  const result = await runInTab(tabId, () => {
    const text = (document.body?.innerText || '').slice(0, 12000);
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
  }, []);
  return {
    ...result,
    url: (result && result.url) || tab.url || '',
    title: (result && result.title) || tab.title || '',
  };
}

function connect() {
  return loadConfig().then(
    (config) =>
      new Promise((resolve) => {
        if (!config.pairingToken) {
          resolve({ ok: false, error: '请先在侧栏粘贴配对令牌' });
          return;
        }
        if (socket) {
          try {
            socket.close();
          } catch {
            // ignore
          }
        }
        socket = new WebSocket(config.bridgeUrl);
        connectedToken = config.pairingToken;
        socket.addEventListener('open', () => {
          safeSend({
            type: 'hello',
            token: config.pairingToken,
            extension_version: chrome.runtime.getManifest().version,
          });
          resolve({ ok: true });
        });
        socket.addEventListener('error', () =>
          resolve({ ok: false, error: '无法连接到本机 Ailora' }),
        );
        socket.addEventListener('close', () => resolve({ ok: false, error: '连接已关闭' }));
        socket.addEventListener('message', async (event) => {
          let frame;
          try {
            frame = JSON.parse(String(event.data));
          } catch {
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
              await showIndicator(Number(frame.tab_id), true);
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
      }),
  );
}

async function disconnect() {
  if (socket) {
    try {
      socket.close();
    } catch {
      // ignore
    }
  }
  socket = null;
  connectedToken = null;
  return { ok: true };
}

async function revokeToken() {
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
  await chrome.storage.local.remove(['pairingToken', 'grantedOrigins']);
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
  await showIndicator(tab.id, true);
  return { ok: true, tabId: tabKey, origin, title: tab.title || origin };
}

async function revokeCurrentTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs[0];
  if (!tab || typeof tab.id !== 'number') return { ok: false, error: '未找到当前标签页' };
  const tabKey = String(tab.id);
  safeSend({ type: 'revoke_tab', tab_id: tabKey });
  const grantedOrigins = await loadGrantedOrigins();
  const candidates = new Set();
  if (grantedOrigins[tabKey]) candidates.add(grantedOrigins[tabKey]);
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
  await showIndicator(tab.id, false);
  return { ok: true };
}

async function cleanupClosedTab(tabKey) {
  const grantedOrigins = await loadGrantedOrigins();
  const origin = grantedOrigins[tabKey];
  if (!origin) return;
  delete grantedOrigins[tabKey];
  await saveGrantedOrigins(grantedOrigins);
  if (!Object.values(grantedOrigins).includes(origin)) {
    await removeOriginPermissions([origin]);
  }
}

chrome.tabs.onRemoved.addListener((tabId) => {
  void cleanupClosedTab(String(tabId));
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return false;
  const handlers = {
    connect,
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
  Promise.resolve(handler())
    .then((result) => sendResponse(result))
    .catch((err) =>
      sendResponse({ ok: false, error: err instanceof Error ? err.message : 'Failed' }),
    );
  return true;
});
