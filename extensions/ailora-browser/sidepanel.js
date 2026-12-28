const statusEl = document.getElementById('status');
const noticeBanner = document.getElementById('noticeBanner');
const noticeText = document.getElementById('noticeText');
const noticeDismiss = document.getElementById('noticeDismiss');

const settingsToggleBtn = document.getElementById('settingsToggle');
const settingsDrawer = document.getElementById('settingsDrawer');
const drawerOriginHint = document.getElementById('drawerOriginHint');
const openDeskBtn = document.getElementById('openDesk');
const openManualSettingsBtn = document.getElementById('openManualSettings');

const bridgeUrlInput = document.getElementById('bridgeUrl');
const pairingTokenInput = document.getElementById('pairingToken');
const saveBtn = document.getElementById('save');
const connectBtn = document.getElementById('connect');
const disconnectBtn = document.getElementById('disconnect');
const revokeTokenBtn = document.getElementById('revokeToken');

const onboardingCard = document.getElementById('onboardingCard');
const targetServerHint = document.getElementById('targetServerHint');
const autoPairBtn = document.getElementById('autoPair');

const companionView = document.getElementById('companionView');
const tabInfoEl = document.getElementById('tabInfo');
const tabBadgeEl = document.getElementById('tabBadge');
const grantBtn = document.getElementById('grant');
const revokeBtn = document.getElementById('revoke');

const approvalBar = document.getElementById('approvalBar');
const approvalTitle = document.getElementById('approvalTitle');
const approvalSummary = document.getElementById('approvalSummary');
const openApprovalsBtn = document.getElementById('openApprovals');

const chatScroll = document.getElementById('chatScroll');
const chatEmpty = document.getElementById('chatEmpty');
const chatMessagesEl = document.getElementById('chatMessages');
const chatForm = document.getElementById('chatForm');
const chatInput = document.getElementById('chatInput');
const chatSendBtn = document.getElementById('chatSend');
const chatStopBtn = document.getElementById('chatStop');
const composerHint = document.getElementById('composerHint');

const TURN_ERROR_LABELS = {
  model_unconfigured: '尚未配置模型，请先到 Ailora 工作台完成模型设置',
  model_auth_failed: '模型密钥校验失败，请到 Ailora 设置中检查凭证',
  model_rate_limited: '模型请求触发限流，请稍后再试',
  model_timeout: '模型响应超时，请重试',
  model_context_overflow: '当前对话上下文过长，请到工作台新建或整理对话',
  model_unavailable: '模型服务暂时不可用，请稍后再试',
  turn_response_invalid: '模型返回格式异常，请重试',
  presentation_unavailable: '结果整理暂时不可用，请重试',
  internal_error: '暂时无法完成回复，请稍后再试',
};

const SYSTEM_NOTICE_LABELS = {
  turn_stopped: '已停止当前回复',
  run_stopped: '已停止进行中的任务',
  no_active_turn: '当前没有进行中的回复',
  run_paused: '任务已暂停',
  run_already_paused: '任务已处于暂停状态',
  run_pause_blocked: '当前步骤暂不可暂停',
  need_run_choice: '有多个进行中的任务，请到 Ailora 工作台选择要处理的任务',
  run_started: 'Ailora 已在后台开始执行任务',
};

const state = {
  initialized: false,
  connected: false,
  hasToken: false,
  autoConnect: false,
  appOrigin: 'http://127.0.0.1:8080',
  bridgeUrl: 'ws://127.0.0.1:8080/browser-bridge',
  grantedOrigins: {},
  currentTab: null,
  messages: [],
  pendingApprovals: [],
  streaming: null,
  busyConnecting: false,
  busySending: false,
  disconnectedManually: false,
  syncTimer: null,
};

function showNotice(text) {
  if (!text) return;
  noticeText.textContent = text;
  noticeBanner.hidden = false;
}

function clearNotice() {
  noticeText.textContent = '';
  noticeBanner.hidden = true;
}

function setStatusDisplay(text, mode) {
  statusEl.textContent = text;
  statusEl.dataset.state = mode || 'idle';
}

function setDrawerOpen(open) {
  settingsDrawer.hidden = !open;
  settingsToggleBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
}

function deriveAppOrigin(bridgeUrl, fallbackOrigin) {
  try {
    const u = new URL(bridgeUrl);
    if (u.protocol === 'wss:') return `https://${u.host}`;
    if (u.protocol === 'ws:') return `http://${u.host}`;
    if (u.protocol === 'https:' || u.protocol === 'http:') return u.origin;
  } catch {
    // Keep fallback origin.
  }
  return fallbackOrigin || 'http://127.0.0.1:8080';
}

function formatHost(url) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function isCurrentTabGranted() {
  const tab = state.currentTab;
  if (!tab || typeof tab.id !== 'number' || !tab.origin) return false;
  return state.grantedOrigins[String(tab.id)] === tab.origin;
}

function renderConnectionViews() {
  const host = formatHost(state.appOrigin);
  targetServerHint.textContent = `目标服务：${host}`;
  drawerOriginHint.textContent = host;
  autoPairBtn.disabled = !state.initialized || state.busyConnecting;

  if (state.connected) {
    state.disconnectedManually = false;
    setStatusDisplay('已连接到本机 Ailora', 'connected');
    onboardingCard.hidden = true;
    companionView.hidden = false;
  } else if (state.busyConnecting) {
    setStatusDisplay('正在连接 Ailora…', 'connecting');
  } else if (!state.hasToken) {
    state.disconnectedManually = false;
    setStatusDisplay('尚未连接 Ailora', 'idle');
    onboardingCard.hidden = false;
    companionView.hidden = true;
  } else if (state.disconnectedManually) {
    setStatusDisplay('已断开连接', 'idle');
    onboardingCard.hidden = false;
    companionView.hidden = true;
  } else {
    setStatusDisplay('已保存令牌，等待连接', 'idle');
    onboardingCard.hidden = false;
    companionView.hidden = true;
  }
}

function renderTabState() {
  const tab = state.currentTab;
  if (!tab || !tab.url) {
    tabInfoEl.textContent = '未找到当前标签页';
    tabBadgeEl.textContent = '不可共享';
    tabBadgeEl.dataset.granted = 'false';
    grantBtn.disabled = true;
    grantBtn.hidden = false;
    revokeBtn.hidden = true;
    composerHint.textContent = '仅纯对话 · 当前标签页不是可共享网页';
    return;
  }
  const canGrant = Boolean(tab.origin && /^https?:$/.test(tab.protocol || ''));
  const granted = isCurrentTabGranted();
  tabInfoEl.textContent = `${tab.title || tab.host} · ${tab.host}`;

  if (!canGrant) {
    tabBadgeEl.textContent = '内置页';
    tabBadgeEl.dataset.granted = 'false';
    grantBtn.disabled = true;
    grantBtn.hidden = false;
    revokeBtn.hidden = true;
    composerHint.textContent = '当前是浏览器内置页 · 仅支持纯对话';
    return;
  }

  grantBtn.disabled = false;
  tabBadgeEl.textContent = granted ? '已共享' : '未共享';
  tabBadgeEl.dataset.granted = granted ? 'true' : 'false';
  grantBtn.hidden = granted;
  revokeBtn.hidden = !granted;
  composerHint.textContent = granted
    ? `已共享当前标签页 · ${tab.host}（随时可点上方「收回授权」）`
    : '当前标签页未共享 · 仅纯对话（点上方「授权此标签页」即可协同浏览）';
}

function renderApprovals() {
  const items = state.pendingApprovals;
  if (!items || items.length === 0) {
    approvalBar.hidden = true;
    return;
  }
  approvalTitle.textContent =
    items.length === 1 ? '有 1 项待你确认的操作' : `有 ${items.length} 项待你确认的操作`;
  approvalSummary.textContent = items[0]?.summary || '请在 Ailora 页面查看并确认。';
  approvalBar.hidden = false;
}

function renderChat() {
  const isStreaming = Boolean(state.streaming && state.streaming.text !== undefined);
  chatStopBtn.hidden = !isStreaming || state.streaming.done === true;
  chatSendBtn.disabled = state.busySending || !state.connected;

  const hasContent = state.messages.length > 0 || isStreaming;
  chatEmpty.hidden = hasContent;

  const atBottom = chatScroll.scrollHeight - chatScroll.scrollTop - chatScroll.clientHeight < 64;

  chatMessagesEl.textContent = '';
  for (const msg of state.messages) {
    const bubble = document.createElement('div');
    bubble.className = `sp-msg sp-msg-${msg.role}`;
    bubble.textContent = msg.text;
    chatMessagesEl.appendChild(bubble);
  }
  if (isStreaming) {
    const bubble = document.createElement('div');
    bubble.className = state.streaming.done
      ? 'sp-msg sp-msg-ailora'
      : 'sp-msg sp-msg-ailora sp-msg-streaming';
    bubble.textContent = state.streaming.text || '正在思考…';
    chatMessagesEl.appendChild(bubble);
  }

  if (atBottom) {
    chatScroll.scrollTop = chatScroll.scrollHeight;
  }
}

function scheduleChatSync(delayMs = 200) {
  if (!state.connected) return;
  if (state.syncTimer !== null) clearTimeout(state.syncTimer);
  state.syncTimer = setTimeout(() => {
    state.syncTimer = null;
    if (state.connected) {
      void chrome.runtime.sendMessage({ type: 'chat_sync', threadId: 'thread_main', limit: 30 });
    }
  }, delayMs);
}

async function refreshTabInfo() {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs[0];
    if (!tab || typeof tab.id !== 'number' || !tab.url) {
      state.currentTab = null;
      renderTabState();
      return;
    }
    let origin = '';
    let host = tab.url;
    let protocol = '';
    try {
      const parsed = new URL(tab.url);
      protocol = parsed.protocol;
      host = parsed.host || parsed.hostname || tab.url;
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        origin = parsed.origin;
      }
    } catch {
      // Keep raw URL fallback.
    }
    state.currentTab = {
      id: tab.id,
      url: tab.url,
      origin,
      host,
      protocol,
      title: tab.title || host,
    };
  } catch {
    state.currentTab = null;
  }
  renderTabState();
}

async function refreshStatus(options = {}) {
  const response = await chrome.runtime.sendMessage({ type: 'status' });
  if (!response) return;
  const wasConnected = state.connected;
  state.connected = Boolean(response.connected);
  state.hasToken = Boolean(response.hasToken);
  state.autoConnect = Boolean(response.autoConnect);
  if (typeof response.appOrigin === 'string' && response.appOrigin) {
    state.appOrigin = response.appOrigin;
  }
  if (typeof response.bridgeUrl === 'string' && response.bridgeUrl) {
    state.bridgeUrl = response.bridgeUrl;
    if (!options.preserveInputs) {
      bridgeUrlInput.value = response.bridgeUrl;
    }
  }
  if (response.grantedOrigins && typeof response.grantedOrigins === 'object') {
    state.grantedOrigins = response.grantedOrigins;
  }
  renderConnectionViews();
  renderTabState();
  renderChat();
  if (state.connected && (!wasConnected || options.forceSync)) {
    scheduleChatSync(0);
  }
}

async function finishAutoPair(origin, permPromise) {
  state.busyConnecting = true;
  renderConnectionViews();
  let permGranted = false;
  try {
    permGranted = Boolean(await permPromise);
    if (!permGranted) {
      showNotice('需要允许一次访问 Ailora 页面的临时权限才能自动配对；也可点下方手动粘贴配对码。');
      return;
    }
    const response = await chrome.runtime.sendMessage({
      type: 'auto_pair',
      appOrigin: origin,
    });
    if (response && response.ok) {
      clearNotice();
      setDrawerOpen(false);
      await refreshStatus({ forceSync: true });
    } else {
      showNotice((response && response.error) || '自动连接未完成，请重试或改用手动配置');
      await refreshStatus({ preserveInputs: true });
    }
  } catch (err) {
    if (permGranted && !Object.values(state.grantedOrigins).includes(origin)) {
      await chrome.permissions.remove({ origins: [`${origin}/*`] }).catch(() => undefined);
    }
    showNotice(err instanceof Error ? err.message : '请求权限失败，请重试');
  } finally {
    state.busyConnecting = false;
    renderConnectionViews();
  }
}

async function finishGrantTab(tab, permPromise) {
  grantBtn.disabled = true;
  let permGranted = false;
  try {
    permGranted = Boolean(await permPromise);
    if (!permGranted) {
      showNotice('未授予此网站访问权限，Ailora 不会读取该标签页。');
      return;
    }
    const response = await chrome.runtime.sendMessage({
      type: 'grant_tab',
      tabId: tab.id,
      origin: tab.origin,
      title: tab.title,
    });
    if (response && response.ok) {
      clearNotice();
      state.grantedOrigins[String(tab.id)] = response.origin || tab.origin;
      setStatusDisplay(`已授权：${response.title || response.origin}`, 'connected');
      renderTabState();
    } else {
      showNotice((response && response.error) || '授权失败，请重试');
    }
  } catch (err) {
    if (permGranted && !Object.values(state.grantedOrigins).includes(tab.origin)) {
      await chrome.permissions.remove({ origins: [`${tab.origin}/*`] }).catch(() => undefined);
    }
    showNotice(err instanceof Error ? err.message : '授权当前标签页失败');
  } finally {
    grantBtn.disabled = false;
    renderTabState();
  }
}

async function sendChatText(rawText) {
  const text = rawText.trim();
  if (!text || !state.connected || state.busySending) return;
  clearNotice();
  state.busySending = true;
  const requestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  state.messages = [
    ...state.messages,
    { id: `local_${requestId}`, role: 'user', text, created_at: new Date().toISOString() },
  ];
  state.streaming = { streamId: null, text: '' };
  renderChat();

  try {
    const activeTabId =
      isCurrentTabGranted() && state.currentTab ? String(state.currentTab.id) : undefined;
    const response = await chrome.runtime.sendMessage({
      type: 'chat_send',
      requestId,
      threadId: 'thread_main',
      text,
      ...(activeTabId ? { activeTabId } : {}),
    });
    if (!response || !response.ok) {
      state.streaming = null;
      showNotice((response && response.error) || '发送失败');
      renderChat();
    }
  } catch (err) {
    state.streaming = null;
    showNotice(err instanceof Error ? err.message : '发送消息失败');
    renderChat();
  } finally {
    state.busySending = false;
    renderChat();
  }
}

function handleRuntimeBroadcast(message) {
  if (!message || typeof message.type !== 'string') return;
  if (message.type === 'bridge_status') {
    state.connected = Boolean(message.connected);
    if (state.connected) {
      state.disconnectedManually = false;
    } else if (message.reason === 'disconnected') {
      state.disconnectedManually = true;
    }
    if (typeof message.hasToken === 'boolean') state.hasToken = message.hasToken;
    if (message.grantedOrigins && typeof message.grantedOrigins === 'object') {
      state.grantedOrigins = message.grantedOrigins;
    }
    if (message.revoked) {
      pairingTokenInput.value = '';
      state.messages = [];
      state.pendingApprovals = [];
      state.streaming = null;
      showNotice('当前配对令牌已在 Ailora 中撤销，可点击「一键连接 Ailora」重新连接。');
    } else if (message.authError) {
      showNotice('配对令牌无效或已过期，请点击「一键连接 Ailora」重新配对。');
    }
    renderConnectionViews();
    renderTabState();
    renderApprovals();
    renderChat();
    if (state.connected) {
      scheduleChatSync(0);
    }
    return;
  }

  if (message.type === 'bridge_chat_history') {
    state.messages = Array.isArray(message.messages) ? message.messages : [];
    state.pendingApprovals = Array.isArray(message.pending_approvals)
      ? message.pending_approvals
      : [];
    if (state.streaming && state.streaming.done) {
      state.streaming = null;
    }
    renderApprovals();
    renderChat();
    return;
  }

  if (message.type === 'bridge_chat_ack') {
    if (state.streaming) {
      state.streaming.done = true;
    }
    scheduleChatSync(80);
    renderChat();
    return;
  }

  if (message.type === 'bridge_error') {
    state.streaming = null;
    showNotice(message.message || '操作未完成');
    renderChat();
    return;
  }

  if (message.type === 'bridge_chat_event' && message.frame && typeof message.frame === 'object') {
    const frame = message.frame;
    if (frame.kind === 'chat.delta') {
      const chunk = typeof frame.text === 'string' ? frame.text : '';
      const streamId = typeof frame.stream_id === 'string' ? frame.stream_id : null;
      const done = frame.done === true;
      if (frame.snapshot === true || !state.streaming || state.streaming.streamId !== streamId) {
        state.streaming = { streamId, text: chunk, done };
      } else {
        state.streaming = { streamId, text: state.streaming.text + chunk, done };
      }
      if (done) {
        if (!state.streaming.text) state.streaming = null;
        scheduleChatSync(80);
      }
      renderChat();
      return;
    }
    if (frame.kind === 'chat.error') {
      state.streaming = null;
      const errCode =
        frame.error && typeof frame.error.code === 'string' ? frame.error.code : 'internal_error';
      showNotice(TURN_ERROR_LABELS[errCode] || TURN_ERROR_LABELS.internal_error);
      renderChat();
      return;
    }
    if (frame.kind === 'system.notice') {
      const code = typeof frame.notice === 'string' ? frame.notice : '';
      const label = SYSTEM_NOTICE_LABELS[code];
      if (label) showNotice(label);
      if (code === 'run_started' || code === 'turn_stopped' || code === 'run_stopped') {
        state.streaming = null;
        renderChat();
      }
      scheduleChatSync(120);
      return;
    }
    if (frame.kind === 'event' && frame.event) {
      const et = frame.event.event_type;
      if (et === 'message.created' || et === 'message.updated') {
        if (frame.event.payload?.role === 'ailora') {
          state.streaming = null;
        }
        scheduleChatSync(120);
      } else if (et === 'card.updated' || et === 'approval.dismissed') {
        scheduleChatSync(120);
      } else if (et === 'browser.bridge.updated') {
        void refreshStatus({ preserveInputs: true });
      }
    }
  }
}

noticeDismiss.addEventListener('click', () => clearNotice());

settingsToggleBtn.addEventListener('click', () => {
  setDrawerOpen(settingsDrawer.hidden);
});

openManualSettingsBtn.addEventListener('click', () => {
  setDrawerOpen(true);
  bridgeUrlInput.focus();
});

openDeskBtn.addEventListener('click', async () => {
  const res = await chrome.runtime.sendMessage({ type: 'open_ailora' });
  if (res && !res.ok && res.error) showNotice(res.error);
});

openApprovalsBtn.addEventListener('click', async () => {
  const firstId = state.pendingApprovals[0]?.id;
  const hash =
    typeof firstId === 'string' && firstId.trim()
      ? `#approvals?id=${encodeURIComponent(firstId.trim())}`
      : '#approvals';
  const res = await chrome.runtime.sendMessage({ type: 'open_ailora', hash });
  if (res && !res.ok && res.error) showNotice(res.error);
});

// MV3 Rule 20: call chrome.permissions.request synchronously in the click turn (zero await before it).
autoPairBtn.addEventListener('click', () => {
  clearNotice();
  const origin = deriveAppOrigin(bridgeUrlInput.value.trim(), state.appOrigin);
  if (!origin || !/^https?:\/\//.test(origin)) {
    showNotice('请先在「设置」中填写有效的 Ailora 地址');
    setDrawerOpen(true);
    return;
  }
  const permPromise = chrome.permissions.request({ origins: [`${origin}/*`] });
  void finishAutoPair(origin, permPromise);
});

saveBtn.addEventListener('click', async () => {
  clearNotice();
  const bridgeUrl = bridgeUrlInput.value.trim();
  const pairingToken = pairingTokenInput.value.trim();
  const appOrigin = deriveAppOrigin(bridgeUrl, state.appOrigin);
  await chrome.storage.local.set({ appOrigin, bridgeUrl, pairingToken });
  state.appOrigin = appOrigin;
  state.bridgeUrl = bridgeUrl;
  state.hasToken = Boolean(pairingToken);
  setStatusDisplay('已保存配置', state.connected ? 'connected' : 'idle');
  renderConnectionViews();
});

connectBtn.addEventListener('click', async () => {
  clearNotice();
  // Support pasting a 1-click pairing bundle JSON (`{"ws_url":"...","token":"brg_..."}`) into either field.
  for (const candidate of [pairingTokenInput.value.trim(), bridgeUrlInput.value.trim()]) {
    if (!candidate.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(candidate);
      if (typeof parsed.ws_url === 'string' && parsed.ws_url) {
        bridgeUrlInput.value = parsed.ws_url.trim();
      }
      if (typeof parsed.token === 'string' && parsed.token) {
        pairingTokenInput.value = parsed.token.trim();
      }
      break;
    } catch {
      // Keep literal value when not valid JSON.
    }
  }
  const bridgeUrl = bridgeUrlInput.value.trim();
  const pairingToken = pairingTokenInput.value.trim();
  const appOrigin = deriveAppOrigin(bridgeUrl, state.appOrigin);
  await chrome.storage.local.set({ appOrigin, bridgeUrl, pairingToken });
  state.disconnectedManually = false;
  state.busyConnecting = true;
  renderConnectionViews();
  const response = await chrome.runtime.sendMessage({ type: 'connect' });
  state.busyConnecting = false;
  if (response && response.ok) {
    clearNotice();
    setDrawerOpen(false);
    await refreshStatus({ forceSync: true });
  } else {
    showNotice((response && response.error) || '连接失败');
    await refreshStatus({ preserveInputs: true });
  }
});

disconnectBtn.addEventListener('click', async () => {
  clearNotice();
  await chrome.runtime.sendMessage({ type: 'disconnect' });
  state.connected = false;
  state.disconnectedManually = true;
  state.streaming = null;
  renderConnectionViews();
});

revokeTokenBtn.addEventListener('click', async () => {
  if (!window.confirm('确定撤销当前配对令牌？撤销后可重新一键连接或粘贴新配对码。')) return;
  clearNotice();
  const response = await chrome.runtime.sendMessage({ type: 'revoke_token' });
  if (response && response.ok) {
    pairingTokenInput.value = '';
    state.connected = false;
    state.hasToken = false;
    state.grantedOrigins = {};
    state.messages = [];
    state.pendingApprovals = [];
    state.streaming = null;
    await refreshStatus({ preserveInputs: true });
    setStatusDisplay(response.warning || '已撤销配对令牌', 'idle');
  } else {
    showNotice((response && response.error) || '撤销失败');
  }
});

// MV3 Rule 20: call chrome.permissions.request synchronously in the click turn (zero await before it).
grantBtn.addEventListener('click', () => {
  clearNotice();
  const tab = state.currentTab;
  if (!tab || typeof tab.id !== 'number' || !tab.origin) {
    showNotice('仅支持授权 http/https 网页标签页');
    return;
  }
  const permPromise = chrome.permissions.request({ origins: [`${tab.origin}/*`] });
  void finishGrantTab(tab, permPromise);
});

revokeBtn.addEventListener('click', async () => {
  clearNotice();
  const tab = state.currentTab;
  const response = await chrome.runtime.sendMessage({
    type: 'revoke_tab',
    ...(tab && typeof tab.id === 'number' ? { tabId: tab.id } : {}),
  });
  if (response && response.ok) {
    if (tab && typeof tab.id === 'number') {
      delete state.grantedOrigins[String(tab.id)];
    }
    setStatusDisplay('已收回当前标签页授权', state.connected ? 'connected' : 'idle');
    renderTabState();
  } else {
    showNotice((response && response.error) || '收回授权失败');
  }
});

chatForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const text = chatInput.value;
  if (!text.trim()) return;
  chatInput.value = '';
  chatInput.style.height = 'auto';
  await sendChatText(text);
});

chatInput.addEventListener('input', () => {
  chatInput.style.height = 'auto';
  chatInput.style.height = `${Math.min(chatInput.scrollHeight, 110)}px`;
});

chatInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    chatForm.requestSubmit();
  }
});

chatStopBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'chat_stop', threadId: 'thread_main' });
  state.streaming = null;
  renderChat();
});

for (const chip of document.querySelectorAll('.sp-chip')) {
  chip.addEventListener('click', () => {
    const prompt = chip.getAttribute('data-prompt') || '';
    if (prompt) void sendChatText(prompt);
  });
}

async function init() {
  const stored = await chrome.storage.local.get(['pairingToken']);
  pairingTokenInput.value = typeof stored.pairingToken === 'string' ? stored.pairingToken : '';

  chrome.runtime.onMessage.addListener(handleRuntimeBroadcast);
  chrome.tabs.onActivated.addListener(() => {
    void refreshTabInfo();
  });
  chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
    if (changeInfo.url || changeInfo.title || changeInfo.status === 'complete') {
      void refreshTabInfo();
    }
  });

  await refreshTabInfo();
  await refreshStatus({ forceSync: true });
  state.initialized = true;
  renderConnectionViews();

  if (!state.connected && state.hasToken && state.autoConnect) {
    state.busyConnecting = true;
    renderConnectionViews();
    const res = await chrome.runtime.sendMessage({ type: 'connect' });
    state.busyConnecting = false;
    if (res && res.ok) {
      await refreshStatus({ forceSync: true });
    } else {
      await refreshStatus({ preserveInputs: true });
    }
  }
}

void init();
