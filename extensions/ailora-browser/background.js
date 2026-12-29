/**
 * Ailora Browser Companion — MV3 Service Worker (ADR-0109).
 *
 * Uses Chrome DevTools Protocol (`chrome.debugger` 1.3) for real browser-level trusted
 * mouse/wheel/keyboard/text/screenshot primitives plus Chrome `tabGroups` for clean visual
 * workspace organization, with serialized active-tab companion sync and automatic detach.
 *
 * Security invariants preserved:
 * - Never exports cookies, storageState, or password field values.
 * - Never operates on Ailora's own origin (including loopback aliases), browser internal pages,
 *   or private/local network hosts (with loopback-only exception when Ailora itself runs locally).
 * - Multi-tab `tabs` operations stay strictly scoped to companion-synced tabs (never exposing
 *   arbitrary ungranted browser tabs).
 * - Payments, hard deletes, external sends, credentials, and inbound-email runs stay enforced
 *   server-side.
 */

const HEARTBEAT_INTERVAL_MS = 20_000;
const HELLO_TIMEOUT_MS = 10_000;
const DEBUGGER_IDLE_DETACH_MS = 30_000;
const KEEPALIVE_ALARM_NAME = 'ailora-bridge-keepalive';
const RECONNECT_DELAYS_MS = [2000, 4000, 8000, 15000, 30000];
const FALLBACK_DEFAULTS = {
  appOrigin: 'http://127.0.0.1:8080',
  bridgeUrl: 'ws://127.0.0.1:8080/browser-bridge',
};

const ACTION_LABELS = {
  snapshot: '正在查看当前网页…',
  scroll: '正在滑动浏览页面…',
  click: '正在点击页面元素…',
  type: '正在输入内容…',
  press_key: '正在发送按键…',
  select_option: '正在选择下拉选项…',
  hover: '正在悬停查看…',
  navigate: '正在打开网页…',
  back: '正在返回上一页…',
  wait: '正在等待页面加载…',
  screenshot: '正在截取当前画面…',
  tabs: '正在整理标签页…',
};

const CDP_KEY_MAP = {
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ' ': { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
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
let ailoraTabGroupId = null;
let companionSyncQueue = Promise.resolve();

const tabActiveActionCounts = new Map();
const tabIndicatorEpochs = new Map();
const attachedDebuggerTabs = new Set();
const debuggerAttachEpochs = new Map();
const debuggerIdleTimers = new Map();

function bumpTabIndicatorEpoch(tabKey) {
  const next = (tabIndicatorEpochs.get(tabKey) || 0) + 1;
  tabIndicatorEpochs.set(tabKey, next);
  return next;
}

function bumpDebuggerEpoch(tabIdNum) {
  const next = (debuggerAttachEpochs.get(tabIdNum) || 0) + 1;
  debuggerAttachEpochs.set(tabIdNum, next);
  return next;
}

// MV3: clicking the toolbar action icon opens the Side Panel directly.
if (chrome.sidePanel && typeof chrome.sidePanel.setPanelBehavior === 'function') {
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => undefined);
}

if (chrome.debugger && chrome.debugger.onDetach) {
  chrome.debugger.onDetach.addListener((source) => {
    const tabIdNum = source && typeof source.tabId === 'number' ? source.tabId : null;
    if (tabIdNum === null) return;
    bumpDebuggerEpoch(tabIdNum);
    attachedDebuggerTabs.delete(tabIdNum);
    const timer = debuggerIdleTimers.get(tabIdNum);
    if (timer) {
      clearTimeout(timer);
      debuggerIdleTimers.delete(tabIdNum);
    }
  });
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

/* =========================================================================
 * Strict Host / Loopback / SSRF Classification (ADR-0109 BLOCK-3)
 * ========================================================================= */

function normalizeHost(hostname) {
  return (hostname || '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
}

function parseIpv4Octets(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const nums = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums;
}

function decodeIpv4MappedIpv6(host) {
  const dotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i.exec(host);
  if (dotted) return parseIpv4Octets(dotted[1]);
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(host);
  if (hex) {
    const hi = Number.parseInt(hex[1], 16);
    const lo = Number.parseInt(hex[2], 16);
    return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
  }
  return null;
}

function isIpv4PrivateOrSpecial(octets) {
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale 100.64.0.0/10
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a >= 224) return true; // Multicast / reserved
  return false;
}

function isLoopbackHost(hostname) {
  const host = normalizeHost(hostname);
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
  const ipv4 = parseIpv4Octets(host);
  if (ipv4) return ipv4[0] === 127;
  if (host.includes(':')) {
    const mapped = decodeIpv4MappedIpv6(host);
    if (mapped) return mapped[0] === 127;
  }
  return false;
}

function isRestrictedHost(hostname) {
  const host = normalizeHost(hostname);
  if (!host) return true;
  if (host.includes(':')) {
    if (host === '::' || host === '::1' || /^0(?::0){7}$/.test(host)) return true;
    const mapped = decodeIpv4MappedIpv6(host);
    if (mapped) return isIpv4PrivateOrSpecial(mapped);
    if (/^f[cd][0-9a-f]{0,2}:/i.test(host)) return true; // fc00::/7 ULA
    if (/^fe[89ab][0-9a-f]:/i.test(host)) return true; // fe80::/10 link-local
    if (/^ff[0-9a-f]{0,2}:/i.test(host)) return true; // ff00::/8 multicast
    return false;
  }
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  // Reject integer/hex IP encodings and dotless single-label intranet hostnames.
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host) || !host.includes('.')) {
    return true;
  }
  const ipv4 = parseIpv4Octets(host);
  if (ipv4) return isIpv4PrivateOrSpecial(ipv4);
  return false;
}

function effectivePort(parsedUrl) {
  if (parsedUrl.port) return parsedUrl.port;
  return parsedUrl.protocol === 'https:' ? '443' : '80';
}

function isSameAppOrigin(rawUrl, appOrigin) {
  if (!rawUrl || !appOrigin) return false;
  try {
    const u = new URL(rawUrl);
    const app = new URL(appOrigin);
    if (u.origin === app.origin) return true;
    if (
      u.protocol === app.protocol &&
      effectivePort(u) === effectivePort(app) &&
      isLoopbackHost(u.hostname) &&
      isLoopbackHost(app.hostname)
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function extractHttpOrigin(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return '';
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

function isPublicWebUrl(rawUrl, allowLoopbackOnly = false) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (allowLoopbackOnly && isLoopbackHost(parsed.hostname)) return true;
    return !isRestrictedHost(parsed.hostname);
  } catch {
    return false;
  }
}

function isAppOriginLoopback(appOrigin) {
  if (!appOrigin) return false;
  try {
    return isLoopbackHost(new URL(appOrigin).hostname);
  } catch {
    return false;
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
    'companionEnabled',
    'neverShareHosts',
  ]);
  const bridgeUrl =
    typeof stored.bridgeUrl === 'string' && stored.bridgeUrl.trim()
      ? stored.bridgeUrl.trim()
      : defaults.bridgeUrl;
  const appOrigin =
    typeof stored.appOrigin === 'string' && /^https?:\/\//.test(stored.appOrigin.trim())
      ? new URL(stored.appOrigin.trim()).origin
      : deriveAppOriginFromBridgeUrl(bridgeUrl) || defaults.appOrigin;
  const neverShareHosts = Array.isArray(stored.neverShareHosts)
    ? stored.neverShareHosts.map((h) => normalizeNeverShareHost(h)).filter((h) => Boolean(h))
    : [];
  return {
    appOrigin,
    bridgeUrl,
    pairingToken: typeof stored.pairingToken === 'string' ? stored.pairingToken.trim() : '',
    autoConnect: stored.autoConnect === true,
    companionEnabled: stored.companionEnabled !== false,
    neverShareHosts: Array.from(new Set(neverShareHosts)),
  };
}

function normalizeNeverShareHost(raw) {
  if (typeof raw !== 'string') return '';
  let candidate = raw.trim().toLowerCase();
  if (!candidate) return '';
  if (/^https?:\/\//.test(candidate)) {
    try {
      candidate = new URL(candidate).hostname.toLowerCase();
    } catch {
      return '';
    }
  }
  candidate = candidate.replace(/^\.+/, '').replace(/\/.*$/, '').replace(/:\d+$/, '');
  if (!candidate || candidate.length > 253 || /[^a-z0-9.-]/.test(candidate)) return '';
  return candidate;
}

function isNeverShareUrl(rawUrl, neverShareHosts) {
  if (!Array.isArray(neverShareHosts) || neverShareHosts.length === 0) return false;
  let host = '';
  try {
    host = new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (!host) return false;
  return neverShareHosts.some((blocked) => host === blocked || host.endsWith(`.${blocked}`));
}

async function saveNeverShareHosts(hosts) {
  const clean = Array.from(
    new Set(
      (Array.isArray(hosts) ? hosts : [])
        .map((h) => normalizeNeverShareHost(h))
        .filter((h) => Boolean(h)),
    ),
  ).slice(0, 100);
  await chrome.storage.local.set({ neverShareHosts: clean });
  return clean;
}

async function isTabInAiloraGroup(tab) {
  if (!tab || typeof tab.id !== 'number') return false;
  if (!chrome.tabGroups || typeof chrome.tabGroups.get !== 'function') {
    const granted = await loadGrantedOrigins();
    return Boolean(granted[String(tab.id)]);
  }
  const noneId =
    typeof chrome.tabGroups.TAB_GROUP_ID_NONE === 'number'
      ? chrome.tabGroups.TAB_GROUP_ID_NONE
      : -1;
  if (typeof tab.groupId !== 'number' || tab.groupId === noneId || tab.groupId < 0) {
    return false;
  }
  try {
    const group = await chrome.tabGroups.get(tab.groupId);
    if (group && group.title === 'Ailora') {
      ailoraTabGroupId = group.id;
      return true;
    }
    if (ailoraTabGroupId === tab.groupId) {
      ailoraTabGroupId = null;
    }
  } catch {
    if (ailoraTabGroupId === tab.groupId) {
      ailoraTabGroupId = null;
    }
  }
  return false;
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

async function loadAutoSyncedTabKey() {
  const stored = await chrome.storage.local.get(['autoSyncedTabKey']);
  return typeof stored.autoSyncedTabKey === 'string' && stored.autoSyncedTabKey
    ? stored.autoSyncedTabKey
    : null;
}

async function saveAutoSyncedTabKey(tabKey) {
  if (tabKey) {
    await chrome.storage.local.set({ autoSyncedTabKey: String(tabKey) });
  } else {
    await chrome.storage.local.remove(['autoSyncedTabKey']);
  }
}

function safeSend(frame) {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(frame));
  }
}

/* =========================================================================
 * Chrome DevTools Protocol (`chrome.debugger` 1.3) & Tab Groups Engine
 * ========================================================================= */

function scheduleDebuggerIdleDetach(tabIdNum) {
  const existing = debuggerIdleTimers.get(tabIdNum);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    debuggerIdleTimers.delete(tabIdNum);
    if ((tabActiveActionCounts.get(String(tabIdNum)) || 0) === 0) {
      void detachDebugger(tabIdNum);
    }
  }, DEBUGGER_IDLE_DETACH_MS);
  debuggerIdleTimers.set(tabIdNum, timer);
}

async function detachDebugger(tabIdNum) {
  bumpDebuggerEpoch(tabIdNum);
  const timer = debuggerIdleTimers.get(tabIdNum);
  if (timer) {
    clearTimeout(timer);
    debuggerIdleTimers.delete(tabIdNum);
  }
  const wasAttached = attachedDebuggerTabs.has(tabIdNum);
  attachedDebuggerTabs.delete(tabIdNum);
  if (!wasAttached) return;
  if (!chrome.debugger || typeof chrome.debugger.detach !== 'function') return;
  try {
    await chrome.debugger.detach({ tabId: tabIdNum });
  } catch {
    // Tab may already be closed or detached by user.
  }
}

async function detachAllDebuggers() {
  const tabIds = [...attachedDebuggerTabs];
  for (const tabIdNum of tabIds) {
    await detachDebugger(tabIdNum);
  }
}

async function ensureDebuggerAttached(tabIdNum) {
  if (!chrome.debugger || typeof chrome.debugger.attach !== 'function') {
    return false;
  }
  if (attachedDebuggerTabs.has(tabIdNum)) {
    scheduleDebuggerIdleDetach(tabIdNum);
    return true;
  }
  const startEpoch = debuggerAttachEpochs.get(tabIdNum) || 0;
  try {
    await chrome.debugger.attach({ tabId: tabIdNum }, '1.3');
    if ((debuggerAttachEpochs.get(tabIdNum) || 0) !== startEpoch) {
      await chrome.debugger.detach({ tabId: tabIdNum }).catch(() => undefined);
      return false;
    }
    attachedDebuggerTabs.add(tabIdNum);
    scheduleDebuggerIdleDetach(tabIdNum);
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err || '');
    // NEVER treat "Another debugger is already attached" (e.g. user has F12 DevTools open)
    // as our own attachment; gracefully fall back to executeScript instead.
    if (!/another debugger/i.test(msg) && /already attached/i.test(msg)) {
      if ((debuggerAttachEpochs.get(tabIdNum) || 0) !== startEpoch) {
        return false;
      }
      attachedDebuggerTabs.add(tabIdNum);
      scheduleDebuggerIdleDetach(tabIdNum);
      return true;
    }
    return false;
  }
}

async function sendCdp(tabIdNum, method, params = {}) {
  if (!chrome.debugger || typeof chrome.debugger.sendCommand !== 'function') {
    throw new Error('chrome.debugger is unavailable');
  }
  scheduleDebuggerIdleDetach(tabIdNum);
  try {
    return await chrome.debugger.sendCommand({ tabId: tabIdNum }, method, params);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err || '');
    if (/not attached|detached/i.test(msg)) {
      attachedDebuggerTabs.delete(tabIdNum);
    }
    throw err;
  }
}

async function groupCompanionTab(tabIdNum) {
  if (!chrome.tabs || typeof chrome.tabs.group !== 'function' || !chrome.tabGroups) return;
  try {
    const tab = await chrome.tabs.get(tabIdNum).catch(() => null);
    if (!tab || tab.pinned) return;
    if (ailoraTabGroupId !== null && tab.groupId === ailoraTabGroupId) return;
    if (ailoraTabGroupId === null && typeof chrome.tabGroups.query === 'function') {
      const existingGroups = await chrome.tabGroups
        .query({ title: 'Ailora', windowId: tab.windowId })
        .catch(() => []);
      if (existingGroups.length > 0 && typeof existingGroups[0].id === 'number') {
        ailoraTabGroupId = existingGroups[0].id;
      }
    }
    let groupId = null;
    if (ailoraTabGroupId !== null) {
      try {
        groupId = await chrome.tabs.group({ tabIds: [tabIdNum], groupId: ailoraTabGroupId });
      } catch {
        ailoraTabGroupId = null;
      }
    }
    if (groupId === null) {
      groupId = await chrome.tabs.group({ tabIds: [tabIdNum] });
      ailoraTabGroupId = groupId;
      await chrome.tabGroups
        .update(groupId, { title: 'Ailora', color: 'red' })
        .catch(() => undefined);
    }
  } catch {
    // Tab grouping is a progressive visual enhancement; never fail browser actions.
  }
}

function resolveKeyMeta(rawKey) {
  if (Object.prototype.hasOwnProperty.call(CDP_KEY_MAP, rawKey)) {
    return CDP_KEY_MAP[rawKey];
  }
  if (rawKey.length === 1 && /^[a-zA-Z]$/.test(rawKey)) {
    const upper = rawKey.toUpperCase();
    return { key: rawKey, code: `Key${upper}`, keyCode: upper.charCodeAt(0), text: rawKey };
  }
  if (rawKey.length === 1 && /^[0-9]$/.test(rawKey)) {
    return { key: rawKey, code: `Digit${rawKey}`, keyCode: rawKey.charCodeAt(0), text: rawKey };
  }
  if (rawKey.length === 1) {
    return { key: rawKey, code: rawKey, keyCode: rawKey.charCodeAt(0), text: rawKey };
  }
  return { key: rawKey, code: rawKey, keyCode: 0 };
}

/* =========================================================================
 * Transient Activity Indicator & Toolbar Badge (Unobtrusive)
 * ========================================================================= */

async function showIndicator(tabId, mode, actionName, tabTitle) {
  const isActive = mode === 'active' || mode === true;
  try {
    await chrome.action.setBadgeText({ tabId, text: isActive ? '•' : '' });
    if (isActive) {
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#b54a32' });
    }
  } catch {
    // Ignore badge errors on closed/restricted tabs.
  }

  broadcastToPanel({
    type: 'bridge_activity',
    active: isActive,
    action: actionName || '',
    label: isActive ? ACTION_LABELS[actionName] || '正在协助操作当前网页…' : '',
    tabTitle: tabTitle || '',
    tabId: String(tabId),
  });

  if (!chrome.scripting || typeof chrome.scripting.executeScript !== 'function') return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (active, labelText) => {
        const id = '__ailora_bridge_indicator__';
        let node = document.getElementById(id);
        if (!active) {
          if (node) node.remove();
          return;
        }
        if (!node) {
          node = document.createElement('div');
          node.id = id;
          Object.assign(node.style, {
            position: 'fixed',
            bottom: '16px',
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: '2147483647',
            padding: '7px 14px',
            borderRadius: '999px',
            background: 'rgba(250, 247, 242, 0.94)',
            border: '1px solid rgba(181, 74, 50, 0.42)',
            color: '#7c2b1b',
            font: '500 12px/1.35 "PingFang SC", "Microsoft YaHei UI", system-ui, sans-serif',
            pointerEvents: 'none',
            boxShadow: '0 6px 22px rgba(31, 28, 25, 0.16)',
            backdropFilter: 'blur(8px)',
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
          });
          document.documentElement.appendChild(node);
        }
        node.dataset.mode = 'active';
        node.textContent = labelText || 'Ailora 正在协助操作当前网页…';
      },
      args: [
        isActive,
        ACTION_LABELS[actionName]
          ? `Ailora ${ACTION_LABELS[actionName]}`
          : 'Ailora 正在协助操作当前网页…',
      ],
    });
  } catch {
    // Indicator is best-effort on restricted pages.
  }
}

async function clearLocalPairingState() {
  connectEpoch += 1;
  manualDisconnect = true;
  clearReconnectTimer();
  stopHeartbeat();
  await syncKeepaliveAlarm(false);
  await detachAllDebuggers();
  const grantedOrigins = await loadGrantedOrigins();
  for (const key of Object.keys(grantedOrigins)) {
    bumpTabIndicatorEpoch(key);
    const idNum = Number(key);
    if (Number.isInteger(idNum) && idNum >= 0) {
      await showIndicator(idNum, 'off');
    }
  }
  await chrome.storage.local.remove([
    'pairingToken',
    'grantedOrigins',
    'autoConnect',
    'autoSyncedTabKey',
  ]);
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

/* =========================================================================
 * Dedicated `Ailora` Tab-Group Companion Sync (ADR-0112)
 * =========================================================================
 * Only tabs explicitly placed in the `Ailora` Tab Group (and not in `neverShareHosts`)
 * are granted to the bridge. Unrelated tabs outside the group are NEVER silently
 * auto-granted or reported to the VPS.
 */

function syncCompanionActiveTab(options = {}) {
  const task = companionSyncQueue.then(() => syncCompanionActiveTabInternal(options));
  companionSyncQueue = task.catch(() => undefined);
  return task;
}

async function syncCompanionActiveTabInternal(options = {}) {
  const wsReady = Boolean(socket && socket.readyState === WebSocket.OPEN && socketAuthenticated);
  const config = await loadConfig();

  let tab = options.tab || null;
  if (!tab) {
    if (!chrome.tabs || typeof chrome.tabs.query !== 'function') return null;
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
    tab = tabs[0] || null;
    if (!tab) {
      const fallback = await chrome.tabs
        .query({ active: true, currentWindow: true })
        .catch(() => []);
      tab = fallback[0] || null;
    }
  }
  if (!tab || typeof tab.id !== 'number') return null;
  const tabKey = String(tab.id);
  const grantedOrigins = await loadGrantedOrigins();
  const inGroup = await isTabInAiloraGroup(tab);

  if (!inGroup) {
    // ADR-0112 (BLOCK-3): Revoke immediately whenever a previously granted tab leaves the
    // `Ailora` Tab Group — even while the WebSocket is temporarily disconnected.
    if (grantedOrigins[tabKey]) {
      await revokeCurrentTab({ tabId: tab.id, skipUngroup: true });
    }
    return null;
  }

  if (typeof tab.url !== 'string') return null;
  const origin = extractHttpOrigin(tab.url);
  const allowLoopback = isAppOriginLoopback(config.appOrigin);
  if (
    !origin ||
    isSameAppOrigin(tab.url, config.appOrigin) ||
    !isPublicWebUrl(tab.url, allowLoopback) ||
    isNeverShareUrl(tab.url, config.neverShareHosts)
  ) {
    if (grantedOrigins[tabKey]) {
      await revokeCurrentTab({ tabId: tab.id, skipUngroup: true });
    }
    return null;
  }

  if (!wsReady || !config.companionEnabled) {
    return null;
  }

  const prevOrigin = grantedOrigins[tabKey];
  // ADR-0112 (BLOCK-2): Never auto-grant a newly navigated cross-origin URL while an agent
  // action is in flight on this tab; let the server's `assertUrlAllowed` boundary decide.
  if ((tabActiveActionCounts.get(tabKey) || 0) > 0 && prevOrigin && prevOrigin !== origin) {
    return null;
  }

  grantedOrigins[tabKey] = origin;
  await saveGrantedOrigins(grantedOrigins);
  await saveAutoSyncedTabKey(tabKey);

  if (prevOrigin !== origin || options.forceAnnounce) {
    safeSend({
      type: 'grant_tab',
      tab_id: tabKey,
      origin,
      title: tab.title || origin,
    });
  } else if (options.titleChanged && tab.title) {
    safeSend({
      type: 'grant_tab',
      tab_id: tabKey,
      origin,
      title: tab.title,
    });
  }

  broadcastToPanel({
    type: 'bridge_status',
    connected: true,
    hasToken: true,
    companionEnabled: true,
    grantedOrigins,
    neverShareHosts: config.neverShareHosts,
  });
  return { tabId: tabKey, origin, title: tab.title || origin };
}

async function setCompanionEnabled(enabled) {
  const next = Boolean(enabled);
  await chrome.storage.local.set({ companionEnabled: next });
  const config = await loadConfig();
  if (!next) {
    await detachAllDebuggers();
    const grantedOrigins = await loadGrantedOrigins();
    for (const tabKey of Object.keys(grantedOrigins)) {
      bumpTabIndicatorEpoch(tabKey);
      safeSend({ type: 'revoke_tab', tab_id: tabKey });
      const idNum = Number(tabKey);
      if (Number.isInteger(idNum) && idNum >= 0) {
        await showIndicator(idNum, 'off');
        if (chrome.tabs && typeof chrome.tabs.ungroup === 'function') {
          await chrome.tabs.ungroup(idNum).catch(() => undefined);
        }
      }
    }
    ailoraTabGroupId = null;
    await saveAutoSyncedTabKey(null);
    await saveGrantedOrigins({});
    broadcastToPanel({
      type: 'bridge_status',
      connected: Boolean(socket && socket.readyState === WebSocket.OPEN && socketAuthenticated),
      hasToken: Boolean(config.pairingToken),
      companionEnabled: false,
      grantedOrigins: {},
      neverShareHosts: config.neverShareHosts,
    });
    return { ok: true, companionEnabled: false };
  }

  // Re-sync any tabs already sitting in the `Ailora` Tab Group (without touching unrelated tabs).
  if (chrome.tabs && typeof chrome.tabs.query === 'function') {
    const allTabs = await chrome.tabs.query({}).catch(() => []);
    for (const candidate of allTabs) {
      if (await isTabInAiloraGroup(candidate)) {
        await syncCompanionActiveTab({ tab: candidate, forceAnnounce: true });
      }
    }
  }
  const grantedOrigins = await loadGrantedOrigins();
  broadcastToPanel({
    type: 'bridge_status',
    connected: Boolean(socket && socket.readyState === WebSocket.OPEN && socketAuthenticated),
    hasToken: Boolean(config.pairingToken),
    companionEnabled: true,
    grantedOrigins,
    neverShareHosts: config.neverShareHosts,
  });
  return { ok: true, companionEnabled: true };
}

/* =========================================================================
 * Tab Inspection, Origin Sync & Action Execution
 * ========================================================================= */

async function ensureTabAccessible(tabIdNum, options = {}) {
  const requireGroup = options.requireGroup !== false;
  const tab = await chrome.tabs.get(tabIdNum);
  if (!tab || typeof tab.url !== 'string' || !tab.url) {
    throw new Error('Target tab URL is unavailable');
  }
  if (requireGroup) {
    const inGroup = await isTabInAiloraGroup(tab);
    if (!inGroup) {
      await revokeCurrentTab({ tabId: tabIdNum, skipUngroup: true });
      throw new Error('Tab is not inside the Ailora Tab Group');
    }
  }
  const config = await loadConfig();
  const origin = extractHttpOrigin(tab.url);
  if (!origin) {
    throw new Error('Only http/https web pages can be controlled');
  }
  if (isSameAppOrigin(tab.url, config.appOrigin)) {
    throw new Error('Cannot automate Ailora desk tab directly');
  }
  if (isNeverShareUrl(tab.url, config.neverShareHosts)) {
    await revokeCurrentTab({ tabId: tabIdNum, skipUngroup: true });
    throw new Error('This site is on your Never-Share list');
  }
  const allowLoopback = isAppOriginLoopback(config.appOrigin);
  if (!isPublicWebUrl(tab.url, allowLoopback)) {
    throw new Error('Cannot automate private/local network pages');
  }
  return { tab, origin };
}

async function syncTabOriginAfterNavigation(tabIdNum) {
  // ADR-0112 (BLOCK-2): Agent-caused navigations MUST NOT auto-emit `grant_tab` for a new
  // origin. Verify the tab is still in the `Ailora` group, public, and not Never-Share; the
  // server's `assertUrlAllowed` enforces whether the landed cross-origin URL is permitted.
  return await ensureTabAccessible(tabIdNum);
}

async function executeAction(tabId, frame) {
  const tabIdNum = Number(tabId);
  if (!Number.isInteger(tabIdNum) || tabIdNum < 0) {
    throw new Error('Invalid tab id');
  }
  const tabKey = String(tabIdNum);
  const grantedOrigins = await loadGrantedOrigins();
  const isGranted = Boolean(grantedOrigins[tabKey]);
  const { action } = frame;

  if (action === 'close' || action === 'takeover') {
    bumpTabIndicatorEpoch(tabKey);
    await detachDebugger(tabIdNum);
    await showIndicator(tabIdNum, 'off');
    if (action === 'close') {
      return { ok: true };
    }
    try {
      await ensureTabAccessible(tabIdNum);
      return await snapshotTab(tabIdNum);
    } catch {
      return { ok: true };
    }
  }

  if (!isGranted) {
    throw new Error('Tab is not currently synced or granted to Ailora');
  }

  const { tab } = await ensureTabAccessible(tabIdNum);

  if (action === 'handback') {
    await showIndicator(tabIdNum, 'off');
    return await snapshotTab(tabIdNum);
  }

  const runWithActiveIndicator = async (work) => {
    const startEpoch = tabIndicatorEpochs.get(tabKey) || 0;
    const prevCount = tabActiveActionCounts.get(tabKey) || 0;
    tabActiveActionCounts.set(tabKey, prevCount + 1);
    await showIndicator(tabIdNum, 'active', action, tab.title || '');
    try {
      return await work();
    } finally {
      const nextCount = Math.max(0, (tabActiveActionCounts.get(tabKey) || 1) - 1);
      if (nextCount === 0) {
        tabActiveActionCounts.delete(tabKey);
        if (attachedDebuggerTabs.has(tabIdNum)) {
          scheduleDebuggerIdleDetach(tabIdNum);
        }
      } else {
        tabActiveActionCounts.set(tabKey, nextCount);
      }
      if (nextCount === 0 && (tabIndicatorEpochs.get(tabKey) || 0) === startEpoch) {
        await showIndicator(tabIdNum, 'off');
      }
    }
  };

  return await runWithActiveIndicator(() => executeCompanionTabAction(tabIdNum, frame));
}

async function resolveTargetPointInTab(tabIdNum, ref, selector) {
  return await runInTab(
    tabIdNum,
    (targetRef, targetSel) => {
      const reg = globalThis.__ailoraRefs;
      const refEl = targetRef && reg instanceof Map ? reg.get(targetRef) : null;
      const el = targetRef
        ? refEl && refEl.isConnected
          ? refEl
          : null
        : targetSel
          ? document.querySelector(targetSel)
          : null;
      if (!el) {
        return {
          error: targetRef
            ? `Element ref "${targetRef}" not found or stale; run snapshot first.`
            : 'Element not found',
        };
      }
      el.scrollIntoView?.({ block: 'center', inline: 'center', behavior: 'instant' });
      const rect = el.getBoundingClientRect();
      const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
      const vh = window.innerHeight || document.documentElement.clientHeight || 720;
      const x = Math.max(1, Math.min(vw - 1, Math.round(rect.left + rect.width / 2)));
      const y = Math.max(1, Math.min(vh - 1, Math.round(rect.top + rect.height / 2)));
      const editable =
        el instanceof HTMLInputElement ||
        el instanceof HTMLTextAreaElement ||
        Boolean(el.isContentEditable);
      return {
        found: true,
        x,
        y,
        width: rect.width,
        height: rect.height,
        editable,
      };
    },
    [ref || '', selector || ''],
  );
}

/**
 * ADR-0112 (S3): Structural DOM red-line inspection executed BEFORE dispatching CDP input on a
 * companion tab (zero finite prose keyword lists — inspects HTML/ARIA form/input/method structure):
 * - Password, credit-card, or OTP inputs (`password_field`) always pause for user takeover.
 * - Explicit DELETE method (`formmethod="delete"`, `data-method="delete"`) emits `delete`.
 * - Non-GET `<form>` submission containing a compose `<textarea>` / `[contenteditable]` emits
 *   `external_send`; other non-GET `<form>` submissions emit `form_submit`.
 */
async function inspectActionRedLinesInTab(tabIdNum, frame) {
  const action = frame.action;
  if (
    action !== 'click' &&
    action !== 'type' &&
    action !== 'press_key' &&
    action !== 'select_option'
  ) {
    return { blocked: false, effects: ['read_only'] };
  }
  const allowNonSecretRedLines = frame.allow_red_line === true;
  const res = await runInTab(
    tabIdNum,
    (act, targetRef, targetSel, rawKey, submitFlag, allowNonSecret) => {
      const reg = globalThis.__ailoraRefs;
      const refEl = targetRef && reg instanceof Map ? reg.get(targetRef) : null;
      const el =
        act === 'press_key'
          ? document.activeElement
          : targetRef
            ? refEl && refEl.isConnected
              ? refEl
              : null
            : targetSel
              ? document.querySelector(targetSel)
              : document.activeElement;
      if (!el || !(el instanceof Element)) {
        return { blocked: false, effects: ['read_only'] };
      }

      const isSecretField = (node) => {
        const inputEl =
          node instanceof HTMLInputElement ? node : node.closest ? node.closest('input') : null;
        if (!(inputEl instanceof HTMLInputElement)) return false;
        const t = (inputEl.type || '').toLowerCase();
        if (t === 'password') return true;
        const tokens = (inputEl.getAttribute('autocomplete') || '')
          .toLowerCase()
          .trim()
          .split(/\s+/)
          .filter(Boolean);
        return tokens.some(
          (tok) =>
            tok === 'current-password' ||
            tok === 'new-password' ||
            tok === 'one-time-code' ||
            tok.startsWith('cc-'),
        );
      };

      // ADR-0112 (BLOCK-3): Secret fields (password / OTP / credit card) are ALWAYS blocked
      // for human takeover, even when `allow_red_line === true`.
      if ((act === 'type' || act === 'click' || act === 'press_key') && isSecretField(el)) {
        return {
          blocked: true,
          reason: 'password_field',
          effects: ['password_field'],
          url: location.href,
          title: document.title || '',
        };
      }

      if (allowNonSecret) {
        return { blocked: false, effects: ['read_only'] };
      }

      // ADR-0112 (MAJOR-5): Resolve nested icon/span clicks up to the effective button/input
      // control, and honor HTML5 `form="..."` associations as well as ancestor `<form>`.
      const control =
        (el.closest
          ? el.closest('button, input[type="submit"], input[type="image"], a[data-method]')
          : null) || el;

      const effects = [];
      const formMethodAttr = (
        control.getAttribute('formmethod') ||
        control.getAttribute('data-method') ||
        el.getAttribute('formmethod') ||
        el.getAttribute('data-method') ||
        ''
      )
        .toLowerCase()
        .trim();
      if (formMethodAttr === 'delete') {
        effects.push('delete');
      }

      const form =
        ('form' in control && control.form instanceof HTMLFormElement ? control.form : null) ||
        (control.closest ? control.closest('form') : null);
      const isSubmitControl =
        (control instanceof HTMLButtonElement &&
          ((control.getAttribute('type') || '').toLowerCase() === 'submit' ||
            (!control.hasAttribute('type') && Boolean(form)))) ||
        (control instanceof HTMLInputElement &&
          ((control.type || '').toLowerCase() === 'submit' ||
            (control.type || '').toLowerCase() === 'image'));
      const keyStr = String(rawKey || '');
      const isSpaceSubmit =
        act === 'press_key' &&
        isSubmitControl &&
        (keyStr === ' ' || keyStr === 'Space' || keyStr === 'Spacebar');
      const isEnterSubmit =
        Boolean(form) &&
        ((act === 'type' && submitFlag === true) ||
          (act === 'press_key' && (keyStr === 'Enter' || keyStr === '\r' || keyStr === '\n')));

      if (form && ((act === 'click' && isSubmitControl) || isSpaceSubmit || isEnterSubmit)) {
        const method = (formMethodAttr || form.getAttribute('method') || 'get')
          .toLowerCase()
          .trim();
        if (method === 'delete') {
          if (!effects.includes('delete')) effects.push('delete');
        } else if (method === 'post' || method === 'put' || method === 'patch') {
          const hasComposeBody = Boolean(
            form.querySelector(
              'textarea, [contenteditable="true"], [role="textbox"][aria-multiline="true"]',
            ),
          );
          if (hasComposeBody) {
            effects.push('external_send');
          } else {
            effects.push('form_submit');
          }
        }
      }

      if (effects.length > 0) {
        return {
          blocked: true,
          reason: 'red_line_blocked',
          effects,
          url: location.href,
          title: document.title || '',
        };
      }
      return { blocked: false, effects: ['read_only'] };
    },
    [
      action,
      action === 'press_key' ? '' : frame.ref || '',
      action === 'press_key' ? '' : frame.selector || '',
      action === 'press_key' ? frame.key || 'Enter' : frame.key || '',
      frame.submit === true,
      allowNonSecretRedLines,
    ],
  );
  return res && typeof res === 'object' ? res : { blocked: false, effects: ['read_only'] };
}

async function executeCompanionTabAction(tabIdNum, frame) {
  const { action } = frame;
  const config = await loadConfig();
  const allowLoopback = isAppOriginLoopback(config.appOrigin);
  if (
    action === 'click' ||
    action === 'type' ||
    action === 'press_key' ||
    action === 'select_option'
  ) {
    const redLineCheck = await inspectActionRedLinesInTab(tabIdNum, frame);
    if (redLineCheck && redLineCheck.blocked === true) {
      return redLineCheck;
    }
    if (frame.preflight_only === true) {
      return {
        blocked: true,
        reason: 'preflight_inspection',
        effects:
          Array.isArray(redLineCheck?.effects) && redLineCheck.effects.length > 0
            ? redLineCheck.effects
            : ['read_only'],
      };
    }
  }

  if (action === 'navigate') {
    if (!frame.url) throw new Error('Missing URL');
    let parsedUrl;
    try {
      parsedUrl = new URL(frame.url);
    } catch {
      throw new Error('Invalid navigation URL');
    }
    if (isSameAppOrigin(parsedUrl.toString(), config.appOrigin)) {
      throw new Error('Navigation to Ailora desk origin is blocked');
    }
    if (isNeverShareUrl(parsedUrl.toString(), config.neverShareHosts)) {
      throw new Error('This site is on your Never-Share list');
    }
    if (!isPublicWebUrl(parsedUrl.toString(), allowLoopback)) {
      throw new Error('Only public http/https navigation URLs are permitted');
    }
    await chrome.tabs.update(tabIdNum, { url: parsedUrl.toString() });
    await waitForTabComplete(tabIdNum, 20_000);
    await syncTabOriginAfterNavigation(tabIdNum);
    return await snapshotTab(tabIdNum);
  }

  if (action === 'snapshot') {
    await syncTabOriginAfterNavigation(tabIdNum);
    return await snapshotTab(tabIdNum);
  }

  if (action === 'screenshot') {
    const { tab } = await ensureTabAccessible(tabIdNum);
    const liveUrl = typeof tab.url === 'string' ? tab.url : '';
    const cdpReady = await ensureDebuggerAttached(tabIdNum);
    if (cdpReady) {
      try {
        const res = await sendCdp(tabIdNum, 'Page.captureScreenshot', { format: 'png' });
        if (res && typeof res.data === 'string' && res.data.length > 0) {
          return { screenshot_b64: res.data, url: liveUrl };
        }
      } catch {
        // Fall through to captureVisibleTab fallback.
      }
    }
    if (tab.active !== true) {
      await chrome.tabs.update(tabIdNum, { active: true }).catch(() => undefined);
    }
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    const base64 = dataUrl.includes(',') ? dataUrl.slice(dataUrl.indexOf(',') + 1) : dataUrl;
    return { screenshot_b64: base64, url: liveUrl };
  }

  if (action === 'back') {
    await runInTab(tabIdNum, () => {
      window.history.back();
      return { ok: true };
    }, []);
    await new Promise((r) => setTimeout(r, 450));
    await syncTabOriginAfterNavigation(tabIdNum);
    return await snapshotTab(tabIdNum);
  }

  if (action === 'wait') {
    const ms = Math.min(Math.max(Number(frame.wait_ms) || 1000, 100), 10_000);
    await new Promise((r) => setTimeout(r, ms));
    await syncTabOriginAfterNavigation(tabIdNum);
    return await snapshotTab(tabIdNum);
  }

  if (action === 'tabs') {
    // ADR-0109 BLOCK-2: strictly scope multi-tab operations to already-granted companion tabs;
    // NEVER expose or touch arbitrary ungranted user tabs in the window.
    const tabAction = frame.tab_action || 'list';
    const current = await chrome.tabs.get(tabIdNum);
    const grantedOrigins = await loadGrantedOrigins();
    const grantedTabIds = new Set(Object.keys(grantedOrigins));
    const windowTabs = await chrome.tabs.query({ windowId: current.windowId });
    const companionTabs = [];
    for (const t of windowTabs) {
      if (typeof t.id !== 'number' || typeof t.url !== 'string') continue;
      if (!grantedTabIds.has(String(t.id))) continue;
      if (isSameAppOrigin(t.url, config.appOrigin)) continue;
      if (isNeverShareUrl(t.url, config.neverShareHosts)) continue;
      if (!isPublicWebUrl(t.url, allowLoopback)) continue;
      if (!(await isTabInAiloraGroup(t))) continue;
      companionTabs.push(t);
    }
    const toTabList = (list) =>
      list.map((t, index) => ({
        index,
        url: t.url || '',
        title: t.title || t.url || '',
        active: t.active === true,
      }));
    if (tabAction === 'list') {
      const snap = await snapshotTab(tabIdNum);
      return { ...snap, active_tab_id: String(tabIdNum), tabs: toTabList(companionTabs) };
    }
    if (tabAction === 'new') {
      const targetUrl = frame.url || current.url || 'about:blank';
      if (targetUrl !== 'about:blank') {
        if (isSameAppOrigin(targetUrl, config.appOrigin)) {
          throw new Error('Opening Ailora desk origin in a new companion tab is blocked');
        }
        if (isNeverShareUrl(targetUrl, config.neverShareHosts)) {
          throw new Error('This site is on your Never-Share list');
        }
        if (!isPublicWebUrl(targetUrl, allowLoopback)) {
          throw new Error('Only public http/https URLs can be opened in a new tab');
        }
      }
      const expectedOrigin = targetUrl !== 'about:blank' ? extractHttpOrigin(targetUrl) : null;
      const created = await chrome.tabs.create({
        windowId: current.windowId,
        url: targetUrl,
        active: true,
      });
      if (created && typeof created.id === 'number') {
        await waitForTabComplete(created.id, 15_000);
        let loadedNew;
        let newOrigin;
        try {
          // ADR-0112 (BLOCK-NEW-1): Validate accessibility and cross-origin redirect BEFORE
          // adding the new tab to the `Ailora` group or emitting `grant_tab`.
          const checked = await ensureTabAccessible(created.id, { requireGroup: false });
          loadedNew = checked.tab;
          newOrigin = checked.origin;
          if (expectedOrigin && newOrigin !== expectedOrigin) {
            throw new Error('Cross-origin redirect during new tab creation requires confirmation');
          }
        } catch (err) {
          await chrome.tabs.remove(created.id).catch(() => undefined);
          throw err;
        }
        await groupCompanionTab(created.id);
        const nextGranted = await loadGrantedOrigins();
        nextGranted[String(created.id)] = newOrigin;
        await saveGrantedOrigins(nextGranted);
        safeSend({
          type: 'grant_tab',
          tab_id: String(created.id),
          origin: newOrigin,
          title: loadedNew.title || newOrigin,
        });
        const snap = await snapshotTab(created.id);
        return {
          ...snap,
          active_tab_id: String(created.id),
          tabs: toTabList([...companionTabs, loadedNew]),
        };
      }
      return await snapshotTab(tabIdNum);
    }
    if (tabAction === 'switch' && typeof frame.tab_index === 'number') {
      const target = companionTabs[frame.tab_index];
      if (!target || typeof target.id !== 'number') {
        throw new Error(`Companion tab index ${frame.tab_index} out of range`);
      }
      await chrome.tabs.update(target.id, { active: true });
      await syncTabOriginAfterNavigation(target.id);
      const snap = await snapshotTab(target.id);
      return { ...snap, active_tab_id: String(target.id), tabs: toTabList(companionTabs) };
    }
    if (tabAction === 'close' && typeof frame.tab_index === 'number') {
      const target = companionTabs[frame.tab_index];
      if (!target || typeof target.id !== 'number') {
        throw new Error(`Companion tab index ${frame.tab_index} out of range`);
      }
      if (companionTabs.length <= 1) {
        throw new Error('Cannot close the last companion tab');
      }
      await detachDebugger(target.id);
      await chrome.tabs.remove(target.id);
      const remaining = companionTabs.filter((t) => t.id !== target.id);
      const fallback = remaining[Math.min(frame.tab_index, remaining.length - 1)];
      if (fallback && typeof fallback.id === 'number') {
        await ensureTabAccessible(fallback.id);
        const snap = await snapshotTab(fallback.id);
        return { ...snap, active_tab_id: String(fallback.id), tabs: toTabList(remaining) };
      }
      return { ok: true, tabs: toTabList(remaining) };
    }
    return await snapshotTab(tabIdNum);
  }

  if (action === 'click') {
    const point = await resolveTargetPointInTab(tabIdNum, frame.ref, frame.selector);
    if (point.error) throw new Error(point.error);
    const cdpReady =
      point.width > 0 && point.height > 0 && (await ensureDebuggerAttached(tabIdNum));
    if (cdpReady) {
      await sendCdp(tabIdNum, 'Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: point.x,
        y: point.y,
      });
      await sendCdp(tabIdNum, 'Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: point.x,
        y: point.y,
        button: 'left',
        clickCount: 1,
      });
      await sendCdp(tabIdNum, 'Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: point.x,
        y: point.y,
        button: 'left',
        clickCount: 1,
      });
      await new Promise((r) => setTimeout(r, 300));
    } else {
      const domRes = await runInTab(
        tabIdNum,
        (ref, selector) => {
          const reg = globalThis.__ailoraRefs;
          const refEl = ref && reg instanceof Map ? reg.get(ref) : null;
          const el = ref
            ? refEl && refEl.isConnected
              ? refEl
              : null
            : selector
              ? document.querySelector(selector)
              : null;
          if (!el) return { error: 'Element not found' };
          el.scrollIntoView?.({ block: 'center', inline: 'center' });
          el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
          el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
          el.click();
          return { clicked: true };
        },
        [frame.ref || '', frame.selector || ''],
      );
      if (domRes.error) throw new Error(domRes.error);
      await new Promise((r) => setTimeout(r, 200));
    }
    await syncTabOriginAfterNavigation(tabIdNum);
    return await snapshotTab(tabIdNum);
  }

  if (action === 'hover') {
    const point = await resolveTargetPointInTab(tabIdNum, frame.ref, frame.selector);
    if (point.error) throw new Error(point.error);
    const cdpReady =
      point.width > 0 && point.height > 0 && (await ensureDebuggerAttached(tabIdNum));
    if (cdpReady) {
      await sendCdp(tabIdNum, 'Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: point.x,
        y: point.y,
      });
      await new Promise((r) => setTimeout(r, 150));
    } else {
      await runInTab(
        tabIdNum,
        (ref, selector) => {
          const reg = globalThis.__ailoraRefs;
          const refEl = ref && reg instanceof Map ? reg.get(ref) : null;
          const el = ref
            ? refEl && refEl.isConnected
              ? refEl
              : null
            : selector
              ? document.querySelector(selector)
              : null;
          if (!el) return { error: 'Element not found' };
          el.scrollIntoView?.({ block: 'center', inline: 'center' });
          el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
          el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
          return { hovered: true };
        },
        [frame.ref || '', frame.selector || ''],
      );
    }
    await syncTabOriginAfterNavigation(tabIdNum);
    return await snapshotTab(tabIdNum);
  }

  if (action === 'type') {
    const text = typeof frame.text === 'string' ? frame.text : '';
    const hasTarget = Boolean(frame.ref || frame.selector);
    const point = hasTarget
      ? await resolveTargetPointInTab(tabIdNum, frame.ref, frame.selector)
      : { found: true, x: 0, y: 0, width: 0, height: 0, editable: true };
    if (point.error) throw new Error(point.error);

    const cdpReady = await ensureDebuggerAttached(tabIdNum);
    if (cdpReady) {
      if (hasTarget && point.width > 0 && point.height > 0) {
        await sendCdp(tabIdNum, 'Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: point.x,
          y: point.y,
        });
        await sendCdp(tabIdNum, 'Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x: point.x,
          y: point.y,
          button: 'left',
          clickCount: 1,
        });
        await sendCdp(tabIdNum, 'Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x: point.x,
          y: point.y,
          button: 'left',
          clickCount: 1,
        });
      }
      const prep = await runInTab(
        tabIdNum,
        (ref, selector) => {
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
          el.focus();
          if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
            if (typeof el.select === 'function') el.select();
          } else {
            const sel = window.getSelection();
            if (sel) {
              const range = document.createRange();
              range.selectNodeContents(el);
              sel.removeAllRanges();
              sel.addRange(range);
            }
          }
          return { ok: true };
        },
        [frame.ref || '', frame.selector || ''],
      );
      if (prep.error) throw new Error(prep.error);
      if (text.length > 0) {
        await sendCdp(tabIdNum, 'Input.insertText', { text });
      } else {
        await sendCdp(tabIdNum, 'Input.dispatchKeyEvent', {
          type: 'rawKeyDown',
          key: 'Backspace',
          code: 'Backspace',
          windowsVirtualKeyCode: 8,
          nativeVirtualKeyCode: 8,
        });
        await sendCdp(tabIdNum, 'Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: 'Backspace',
          code: 'Backspace',
          windowsVirtualKeyCode: 8,
          nativeVirtualKeyCode: 8,
        });
      }
      if (frame.submit === true) {
        await sendCdp(tabIdNum, 'Input.dispatchKeyEvent', {
          type: 'rawKeyDown',
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
          text: '\r',
          unmodifiedText: '\r',
        });
        await sendCdp(tabIdNum, 'Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
        });
      }
      await new Promise((r) => setTimeout(r, 250));
    } else {
      const fallback = await runInTab(
        tabIdNum,
        (valueText, ref, selector, submit) => {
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
            if (desc && typeof desc.set === 'function') desc.set.call(el, valueText);
            else el.value = valueText;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          } else {
            el.focus();
            el.textContent = valueText;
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
        [text, frame.ref || '', frame.selector || '', frame.submit === true],
      );
      if (fallback.error) throw new Error(fallback.error);
    }
    await syncTabOriginAfterNavigation(tabIdNum);
    return await snapshotTab(tabIdNum);
  }

  if (action === 'press_key') {
    if (typeof frame.key !== 'string' || frame.key.length === 0) {
      throw new Error('press_key requires a non-empty key');
    }
    const rawKey = frame.key;
    const meta = resolveKeyMeta(rawKey);
    const cdpReady = await ensureDebuggerAttached(tabIdNum);
    if (cdpReady) {
      await sendCdp(tabIdNum, 'Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key: meta.key,
        code: meta.code,
        windowsVirtualKeyCode: meta.keyCode,
        nativeVirtualKeyCode: meta.keyCode,
        ...(meta.text ? { text: meta.text, unmodifiedText: meta.text } : {}),
      });
      await sendCdp(tabIdNum, 'Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: meta.key,
        code: meta.code,
        windowsVirtualKeyCode: meta.keyCode,
        nativeVirtualKeyCode: meta.keyCode,
      });
      await new Promise((r) => setTimeout(r, 350));
    } else {
      await runInTab(
        tabIdNum,
        (kMeta) => {
          const target =
            document.activeElement && document.activeElement !== document.documentElement
              ? document.activeElement
              : document.body || document.documentElement;
          const eventInit = {
            key: kMeta.key,
            code: kMeta.code,
            keyCode: kMeta.keyCode,
            which: kMeta.keyCode,
            bubbles: true,
            cancelable: true,
            composed: true,
          };
          const allowDefault = target.dispatchEvent(new KeyboardEvent('keydown', eventInit));
          if (allowDefault && (kMeta.key.length === 1 || kMeta.key === 'Enter')) {
            target.dispatchEvent(new KeyboardEvent('keypress', eventInit));
          }
          target.dispatchEvent(new KeyboardEvent('keyup', eventInit));
          if (
            allowDefault &&
            kMeta.key === 'Enter' &&
            target instanceof HTMLInputElement &&
            target.form
          ) {
            target.form.requestSubmit?.();
          }
          return { pressed: kMeta.key };
        },
        [meta],
      );
      await new Promise((r) => setTimeout(r, 200));
    }
    await syncTabOriginAfterNavigation(tabIdNum);
    return await snapshotTab(tabIdNum);
  }

  if (action === 'select_option') {
    const result = await runInTab(
      tabIdNum,
      (ref, selector, value) => {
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
      [frame.ref || '', frame.selector || '', frame.value || ''],
    );
    if (result.error) throw new Error(result.error);
    await syncTabOriginAfterNavigation(tabIdNum);
    return await snapshotTab(tabIdNum);
  }

  if (action === 'scroll') {
    const direction = frame.direction || 'down';
    const cdpReady = await ensureDebuggerAttached(tabIdNum);
    if (cdpReady) {
      const dims = await runInTab(
        tabIdNum,
        () => ({
          vw: window.innerWidth || document.documentElement.clientWidth || 1280,
          vh: window.innerHeight || document.documentElement.clientHeight || 720,
        }),
        [],
      );
      const cx = Math.max(20, Math.round((dims.vw || 1280) * 0.5));
      const cy = Math.max(20, Math.round((dims.vh || 720) * 0.5));
      if (direction === 'top' || direction === 'bottom') {
        const meta = resolveKeyMeta(direction === 'top' ? 'Home' : 'End');
        await sendCdp(tabIdNum, 'Input.dispatchKeyEvent', {
          type: 'rawKeyDown',
          key: meta.key,
          code: meta.code,
          windowsVirtualKeyCode: meta.keyCode,
          nativeVirtualKeyCode: meta.keyCode,
        });
        await sendCdp(tabIdNum, 'Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: meta.key,
          code: meta.code,
          windowsVirtualKeyCode: meta.keyCode,
          nativeVirtualKeyCode: meta.keyCode,
        });
        await runInTab(
          tabIdNum,
          (dir) => {
            window.scrollTo({
              top: dir === 'top' ? 0 : document.documentElement.scrollHeight,
              left: 0,
              behavior: 'instant',
            });
            return { scrolled: true };
          },
          [direction],
        );
        await new Promise((r) => setTimeout(r, 250));
      } else {
        const deltaY = direction === 'up' ? -620 : 620;
        await sendCdp(tabIdNum, 'Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: cx,
          y: cy,
        });
        await sendCdp(tabIdNum, 'Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: cx,
          y: cy,
          deltaX: 0,
          deltaY,
        });
        await new Promise((r) => setTimeout(r, 480));
      }
    } else {
      const scrollRes = await runInTab(
        tabIdNum,
        (dir) => {
          const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
          const vh = window.innerHeight || document.documentElement.clientHeight || 720;
          const cx = Math.floor(vw / 2);
          const cy = Math.floor(vh / 2);
          const findScrollable = (startEl, d) => {
            let el = startEl;
            while (el && el !== document.documentElement && el !== document.body) {
              const style = window.getComputedStyle(el);
              const overflowY = style.overflowY;
              if (
                (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') &&
                el.scrollHeight > el.clientHeight + 4
              ) {
                const canMove =
                  d === 'up' || d === 'top'
                    ? el.scrollTop > 2
                    : el.scrollTop + el.clientHeight < el.scrollHeight - 2;
                if (canMove) return el;
              }
              el = el.parentElement;
            }
            return null;
          };
          const centerEl = document.elementFromPoint(cx, cy) || document.body;
          if (dir === 'top' || dir === 'bottom') {
            window.scrollTo({
              top: dir === 'top' ? 0 : document.documentElement.scrollHeight,
              left: 0,
              behavior: 'instant',
            });
            return { scrolled: true, mode: 'window' };
          }
          const delta = dir === 'up' ? -500 : 500;
          const beforeWin = window.scrollY;
          window.scrollBy({ top: delta, left: 0, behavior: 'instant' });
          if (Math.abs(window.scrollY - beforeWin) >= 2) {
            return { scrolled: true, mode: 'window' };
          }
          const container = findScrollable(centerEl, dir);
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
        [direction],
      );
      if (scrollRes && scrollRes.mode === 'wheel') {
        await new Promise((r) => setTimeout(r, 300));
      }
    }
    await syncTabOriginAfterNavigation(tabIdNum);
    return await snapshotTab(tabIdNum);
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
      '[data-e2e*="switch" i]',
      '[data-e2e*="btn" i]',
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
                  : 'button');
      // Never read user-entered password/text input values.
      const buttonInputValue =
        el instanceof HTMLInputElement &&
        (el.type === 'button' || el.type === 'submit' || el.type === 'reset')
          ? el.value
          : '';
      const rawName =
        el.getAttribute('aria-label') ||
        el.getAttribute('title') ||
        el.getAttribute('placeholder') ||
        (el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.textContent : '') ||
        el.textContent ||
        buttonInputValue ||
        el.getAttribute('data-e2e') ||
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
    const hasPaymentIframe = Array.from(document.querySelectorAll('iframe')).some((ifr) => {
      const allowAttr = (ifr.getAttribute('allow') || '').toLowerCase();
      if (allowAttr.includes('payment')) return true;
      const src = (ifr.getAttribute('src') || '').toLowerCase();
      return /(?:js\.stripe\.com|checkout\.stripe\.com|paypal\.com\/checkout|checkoutshopper|braintreegateway)/i.test(
        src,
      );
    });
    const looksLikePayment =
      hasPaymentIframe ||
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
  }, []);
  const finalUrl = (result && result.url) || tab.url || '';
  return {
    ...result,
    url: finalUrl,
    title: (result && result.title) || tab.title || '',
  };
}

/* =========================================================================
 * WebSocket Bridge Connection & Auto-Pair
 * ========================================================================= */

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
  const config = await loadConfig();
  const grantedOrigins = await loadGrantedOrigins();
  const entries = Object.entries(grantedOrigins);
  let mutated = false;
  for (const [tabKey] of entries) {
    const tabIdNum = Number(tabKey);
    if (!Number.isInteger(tabIdNum) || tabIdNum < 0) {
      delete grantedOrigins[tabKey];
      mutated = true;
      safeSend({ type: 'revoke_tab', tab_id: tabKey });
      continue;
    }
    try {
      const { tab, origin } = await ensureTabAccessible(tabIdNum);
      if (!(await isTabInAiloraGroup(tab))) {
        throw new Error('Tab is outside Ailora Tab Group');
      }
      if (socket !== targetSocket || targetSocket.readyState !== WebSocket.OPEN) return;
      if (grantedOrigins[tabKey] !== origin) {
        grantedOrigins[tabKey] = origin;
        mutated = true;
      }
      safeSend({
        type: 'grant_tab',
        tab_id: tabKey,
        origin,
        title: tab.title || origin,
      });
    } catch {
      delete grantedOrigins[tabKey];
      mutated = true;
      safeSend({ type: 'revoke_tab', tab_id: tabKey });
    }
  }
  if (mutated) {
    await saveGrantedOrigins(grantedOrigins);
  }
  if (config.companionEnabled && chrome.tabs && typeof chrome.tabs.query === 'function') {
    const allTabs = await chrome.tabs.query({}).catch(() => []);
    for (const candidate of allTabs) {
      if (await isTabInAiloraGroup(candidate)) {
        await syncCompanionActiveTab({ tab: candidate, forceAnnounce: true });
      }
    }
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
    return { ok: false, error: '请先在侧栏连接 Ailora 或粘贴配对令牌' };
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
      const parsedBridge = new URL(config.bridgeUrl);
      const isAllowedBridgeProto =
        parsedBridge.protocol === 'wss:' ||
        (parsedBridge.protocol === 'ws:' && isLoopbackHost(parsedBridge.hostname));
      if (!isAllowedBridgeProto) {
        resolveOnce({ ok: false, error: '远端连接必须使用加密的 wss:// 地址' });
        return;
      }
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
      void detachAllDebuggers();
      void loadConfig()
        .then((cfg) => {
          broadcastToPanel({
            type: 'bridge_status',
            connected: false,
            hasToken: Boolean(cfg.pairingToken),
            companionEnabled: cfg.companionEnabled,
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
      if (frame.type === 'pong') return;
      if (frame.type === 'hello_ack') {
        socketAuthenticated = true;
        reconnectAttempt = 0;
        startHeartbeat(currentSocket);
        resolveOnce({ ok: true });
        const latestCfg = await loadConfig();
        broadcastToPanel({
          type: 'bridge_status',
          connected: true,
          hasToken: true,
          companionEnabled: latestCfg.companionEnabled,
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
      if (!socketAuthenticated) return;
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
  await detachAllDebuggers();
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
    companionEnabled: config.companionEnabled,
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
      return { ok: true, warning: '当前离线，已清除本机配对令牌' };
    }
    return acked ? { ok: true } : { ok: true, warning: '服务器未确认撤销，本机配对令牌已清除' };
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
            body: JSON.stringify({ label: 'Chrome 侧栏伴侣' }),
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
      companionEnabled: true,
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
  }
}

async function grantCurrentTab(payload = {}) {
  let tabIdNum = null;
  if (typeof payload.tabId === 'number' || typeof payload.tabId === 'string') {
    const numericId = Number(payload.tabId);
    if (Number.isInteger(numericId) && numericId >= 0) tabIdNum = numericId;
  }
  if (tabIdNum === null) {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tabs[0] && typeof tabs[0].id === 'number') tabIdNum = tabs[0].id;
  }
  if (tabIdNum === null) {
    return { ok: false, error: '未找到当前标签页' };
  }
  let tab;
  let origin;
  try {
    const checked = await ensureTabAccessible(tabIdNum, { requireGroup: false });
    tab = checked.tab;
    origin = checked.origin;
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '当前标签页不可协同浏览' };
  }
  if (!socket || socket.readyState !== WebSocket.OPEN || !socketAuthenticated) {
    const config = await loadConfig();
    if (config.pairingToken) {
      const reconn = await connect();
      if (!reconn || !reconn.ok) {
        return { ok: false, error: (reconn && reconn.error) || '尚未连接到 Ailora' };
      }
    } else {
      return { ok: false, error: '尚未连接到 Ailora，请先点击「一键连接 Ailora」' };
    }
  }
  await groupCompanionTab(tab.id);
  const grantedOrigins = await loadGrantedOrigins();
  const tabKey = String(tab.id);
  grantedOrigins[tabKey] = origin;
  await saveGrantedOrigins(grantedOrigins);
  await saveAutoSyncedTabKey(tabKey);
  await chrome.storage.local.set({ companionEnabled: true });
  safeSend({
    type: 'grant_tab',
    tab_id: tabKey,
    origin,
    title: tab.title || origin,
  });
  const freshConfig = await loadConfig();
  broadcastToPanel({
    type: 'bridge_status',
    connected: true,
    hasToken: true,
    companionEnabled: true,
    grantedOrigins,
    neverShareHosts: freshConfig.neverShareHosts,
  });
  return { ok: true, tabId: tabKey, origin, title: tab.title || origin };
}

async function revokeCurrentTab(payload = {}) {
  let tab = null;
  const hasExplicitTabId = typeof payload.tabId === 'number' || typeof payload.tabId === 'string';
  if (hasExplicitTabId) {
    const rawStr = String(payload.tabId).trim();
    const numericId = rawStr === '' ? Number.NaN : Number(rawStr);
    if (!Number.isInteger(numericId) || numericId < 0) {
      return { ok: false, error: '无效的标签页 ID' };
    }
    tab = await chrome.tabs.get(numericId).catch(() => null);
    if (!tab) {
      // Never fall back to the active tab when an explicit tabId was already closed;
      // clean up that closed tab's grant cleanly instead.
      await cleanupClosedTab(String(numericId));
      return { ok: true };
    }
  }
  if (!tab) {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    tab = tabs[0] ?? null;
  }
  if (!tab || typeof tab.id !== 'number') return { ok: false, error: '未找到当前标签页' };
  const tabKey = String(tab.id);
  bumpTabIndicatorEpoch(tabKey);
  await detachDebugger(tab.id);
  safeSend({ type: 'revoke_tab', tab_id: tabKey });
  if (
    payload.skipUngroup !== true &&
    chrome.tabs &&
    typeof chrome.tabs.ungroup === 'function' &&
    (await isTabInAiloraGroup(tab))
  ) {
    await chrome.tabs.ungroup(tab.id).catch(() => undefined);
  }
  const grantedOrigins = await loadGrantedOrigins();
  delete grantedOrigins[tabKey];
  if ((await loadAutoSyncedTabKey()) === tabKey) {
    await saveAutoSyncedTabKey(null);
  }
  await saveGrantedOrigins(grantedOrigins);
  await showIndicator(tab.id, 'off');
  const config = await loadConfig();
  broadcastToPanel({
    type: 'bridge_status',
    connected: Boolean(socket && socket.readyState === WebSocket.OPEN && socketAuthenticated),
    hasToken: Boolean(config.pairingToken),
    companionEnabled: config.companionEnabled,
    grantedOrigins,
    neverShareHosts: config.neverShareHosts,
  });
  return { ok: true };
}

async function addNeverShareHost(rawHost) {
  const host = normalizeNeverShareHost(rawHost);
  if (!host) return { ok: false, error: '无效的站点域名' };
  const config = await loadConfig();
  const next = await saveNeverShareHosts([...config.neverShareHosts, host]);
  // Immediately revoke & detach any granted tab matching the newly blocked host.
  const grantedOrigins = await loadGrantedOrigins();
  for (const [tabKey, origin] of Object.entries(grantedOrigins)) {
    if (isNeverShareUrl(origin, [host])) {
      await revokeCurrentTab({ tabId: Number(tabKey) });
    }
  }
  const freshGranted = await loadGrantedOrigins();
  broadcastToPanel({
    type: 'bridge_status',
    connected: Boolean(socket && socket.readyState === WebSocket.OPEN && socketAuthenticated),
    hasToken: Boolean(config.pairingToken),
    companionEnabled: config.companionEnabled,
    grantedOrigins: freshGranted,
    neverShareHosts: next,
  });
  return { ok: true, host, neverShareHosts: next };
}

async function removeNeverShareHost(rawHost) {
  const host = normalizeNeverShareHost(rawHost);
  const config = await loadConfig();
  const next = await saveNeverShareHosts(config.neverShareHosts.filter((h) => h !== host));
  const grantedOrigins = await loadGrantedOrigins();
  broadcastToPanel({
    type: 'bridge_status',
    connected: Boolean(socket && socket.readyState === WebSocket.OPEN && socketAuthenticated),
    hasToken: Boolean(config.pairingToken),
    companionEnabled: config.companionEnabled,
    grantedOrigins,
    neverShareHosts: next,
  });
  return { ok: true, neverShareHosts: next };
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
  const idNum = Number(tabKey);
  if (Number.isInteger(idNum) && idNum >= 0) {
    await detachDebugger(idNum);
  }
  const grantedOrigins = await loadGrantedOrigins();
  if (!grantedOrigins[tabKey]) return;
  safeSend({ type: 'revoke_tab', tab_id: tabKey });
  delete grantedOrigins[tabKey];
  if ((await loadAutoSyncedTabKey()) === tabKey) {
    await saveAutoSyncedTabKey(null);
  }
  await saveGrantedOrigins(grantedOrigins);
  const config = await loadConfig();
  broadcastToPanel({
    type: 'bridge_status',
    connected: Boolean(socket && socket.readyState === WebSocket.OPEN && socketAuthenticated),
    hasToken: Boolean(config.pairingToken),
    companionEnabled: config.companionEnabled,
    grantedOrigins,
  });
}

/* =========================================================================
 * Chrome Lifecycle & Message Listeners
 * ========================================================================= */

if (chrome.tabs && chrome.tabs.onActivated) {
  chrome.tabs.onActivated.addListener((activeInfo) => {
    if (!socket || socket.readyState !== WebSocket.OPEN || !socketAuthenticated) return;
    // ADR-0112: only sync if the tab is ALREADY inside the `Ailora` Tab Group.
    // Unrelated tabs are never auto-granted or reported to the VPS.
    void chrome.tabs
      .get(activeInfo.tabId)
      .then((tab) => syncCompanionActiveTab({ tab }))
      .catch(() => undefined);
  });
}

if (chrome.tabs && chrome.tabs.onUpdated) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (
      changeInfo.groupId === undefined &&
      !changeInfo.url &&
      !changeInfo.title &&
      changeInfo.status !== 'complete'
    ) {
      return;
    }
    if (tab) {
      // ADR-0112 (BLOCK-3): Always run sync even when WS is temporarily offline so ungrouping
      // or navigating onto a Never-Share host revokes local grants and detaches CDP immediately.
      void syncCompanionActiveTab({
        tab,
        forceAnnounce: changeInfo.groupId !== undefined,
        titleChanged: Boolean(changeInfo.title),
      });
    }
  });
}

if (chrome.tabGroups && chrome.tabGroups.onUpdated) {
  chrome.tabGroups.onUpdated.addListener((group) => {
    // ADR-0112 (MAJOR-NEW-2): Never gate on volatile in-memory `ailoraTabGroupId` (which resets
    // on MV3 SW sleep and only tracks one window). Whenever ANY group is renamed away from
    // `'Ailora'`, revoke every previously granted tab inside that group.
    if (group && group.title !== 'Ailora') {
      if (group.id === ailoraTabGroupId) {
        ailoraTabGroupId = null;
      }
      void Promise.all([
        loadGrantedOrigins(),
        chrome.tabs.query({ groupId: group.id }).catch(() => []),
      ])
        .then(async ([granted, tabs]) => {
          for (const t of tabs) {
            if (typeof t.id === 'number' && granted[String(t.id)]) {
              await revokeCurrentTab({ tabId: t.id, skipUngroup: true });
            }
          }
        })
        .catch(() => undefined);
    }
  });
}

if (chrome.tabGroups && chrome.tabGroups.onRemoved) {
  chrome.tabGroups.onRemoved.addListener((group) => {
    if (group && group.id === ailoraTabGroupId) {
      ailoraTabGroupId = null;
    }
    // Unconditionally scan all granted tabs so MV3 SW sleep or multi-window group dissolution
    // never leaves stale grants behind.
    void loadGrantedOrigins()
      .then(async (granted) => {
        for (const key of Object.keys(granted)) {
          const idNum = Number(key);
          if (!Number.isInteger(idNum)) continue;
          const tab = await chrome.tabs.get(idNum).catch(() => null);
          if (!tab) {
            await cleanupClosedTab(key);
          } else if (!(await isTabInAiloraGroup(tab))) {
            await revokeCurrentTab({ tabId: idNum, skipUngroup: true });
          }
        }
      })
      .catch(() => undefined);
  });
}

if (chrome.tabs && chrome.tabs.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    void cleanupClosedTab(String(tabId));
  });
}

if (chrome.alarms && chrome.alarms.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm && alarm.name === KEEPALIVE_ALARM_NAME) {
      void loadConfig().then((config) => {
        if (
          !manualDisconnect &&
          config.autoConnect &&
          config.pairingToken &&
          (!socket || socket.readyState !== WebSocket.OPEN)
        ) {
          void connect({ fromAutoReconnect: true });
        }
      });
    }
  });
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    if (!message || typeof message.type !== 'string') {
      sendResponse({ ok: false, error: 'Invalid message' });
      return;
    }
    if (message.type === 'status') {
      const config = await loadConfig();
      const grantedOrigins = await loadGrantedOrigins();
      sendResponse({
        ok: true,
        connected: Boolean(socket && socket.readyState === WebSocket.OPEN && socketAuthenticated),
        hasToken: Boolean(config.pairingToken),
        autoConnect: config.autoConnect,
        companionEnabled: config.companionEnabled,
        appOrigin: config.appOrigin,
        bridgeUrl: config.bridgeUrl,
        grantedOrigins,
        neverShareHosts: config.neverShareHosts,
      });
      return;
    }
    if (message.type === 'connect') {
      sendResponse(await connect());
      return;
    }
    if (message.type === 'disconnect') {
      sendResponse(await disconnect());
      return;
    }
    if (message.type === 'revoke_token') {
      sendResponse(await revokeToken());
      return;
    }
    if (message.type === 'auto_pair') {
      sendResponse(await autoPairFromAiloraTab(message));
      return;
    }
    if (message.type === 'set_companion_enabled') {
      sendResponse(await setCompanionEnabled(message.enabled));
      return;
    }
    if (message.type === 'sync_active_tab') {
      const synced = await syncCompanionActiveTab({ forceAnnounce: true });
      sendResponse({ ok: true, synced });
      return;
    }
    if (message.type === 'grant_tab') {
      sendResponse(await grantCurrentTab(message));
      return;
    }
    if (message.type === 'revoke_tab') {
      sendResponse(await revokeCurrentTab(message));
      return;
    }
    if (message.type === 'add_never_share_host') {
      sendResponse(await addNeverShareHost(message.host));
      return;
    }
    if (message.type === 'remove_never_share_host') {
      sendResponse(await removeNeverShareHost(message.host));
      return;
    }
    if (message.type === 'open_ailora') {
      sendResponse(await openOrFocusAiloraTab(message));
      return;
    }
    if (message.type === 'chat_sync') {
      const ready = await ensureConnectedForChat();
      if (!ready.ok) {
        sendResponse(ready);
        return;
      }
      safeSend({
        type: 'chat_sync',
        thread_id: message.threadId || 'thread_main',
        limit: typeof message.limit === 'number' ? message.limit : 30,
      });
      sendResponse({ ok: true });
      return;
    }
    if (message.type === 'chat_send') {
      const ready = await ensureConnectedForChat();
      if (!ready.ok) {
        sendResponse(ready);
        return;
      }
      const config = await loadConfig();
      let activeTabId =
        typeof message.activeTabId === 'string' && message.activeTabId
          ? message.activeTabId
          : undefined;
      if (!activeTabId && config.companionEnabled) {
        const synced = await syncCompanionActiveTab();
        if (synced && synced.tabId) activeTabId = synced.tabId;
      }
      safeSend({
        type: 'chat_send',
        ...(message.requestId ? { request_id: message.requestId } : {}),
        thread_id: message.threadId || 'thread_main',
        text: String(message.text || ''),
        ...(activeTabId ? { active_tab_id: activeTabId } : {}),
      });
      sendResponse({ ok: true });
      return;
    }
    if (message.type === 'chat_stop') {
      await detachAllDebuggers();
      const grantedOrigins = await loadGrantedOrigins();
      for (const tabKey of Object.keys(grantedOrigins)) {
        bumpTabIndicatorEpoch(tabKey);
        const idNum = Number(tabKey);
        if (Number.isInteger(idNum) && idNum >= 0) {
          await showIndicator(idNum, 'off');
        }
      }
      if (socket && socket.readyState === WebSocket.OPEN && socketAuthenticated) {
        safeSend({
          type: 'chat_stop',
          thread_id: message.threadId || 'thread_main',
        });
      }
      sendResponse({ ok: true });
      return;
    }
    sendResponse({ ok: false, error: `Unknown message type: ${message.type}` });
  })().catch((err) => {
    sendResponse({ ok: false, error: err instanceof Error ? err.message : 'Operation failed' });
  });
  return true;
});

// Auto-reconnect on service worker wake if previously paired.
void loadConfig().then((config) => {
  if (config.autoConnect && config.pairingToken && !manualDisconnect) {
    void connect({ fromAutoReconnect: true });
  }
});
