const statusEl = document.getElementById('status');
const statusDotEl = document.getElementById('statusDot');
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
const threadBar = document.getElementById('threadBar');
const threadLabel = document.getElementById('threadLabel');
const threadSelect = document.getElementById('threadSelect');
const reconnectBanner = document.getElementById('reconnectBanner');
const reconnectText = document.getElementById('reconnectText');
const reconnectRetryBtn = document.getElementById('reconnectRetry');
const tabInfoEl = document.getElementById('tabInfo');
const tabBadgeEl = document.getElementById('tabBadge');
const companionToggleBtn = document.getElementById('companionToggle');
const companionToggleLabel = document.getElementById('companionToggleLabel');
const neverShareBtn = document.getElementById('neverShareBtn');
const neverShareListEl = document.getElementById('neverShareList');
const neverShareEmptyEl = document.getElementById('neverShareEmpty');

const approvalBar = document.getElementById('approvalBar');
const approvalTitle = document.getElementById('approvalTitle');
const approvalSummary = document.getElementById('approvalSummary');
const openApprovalsBtn = document.getElementById('openApprovals');

const activityBar = document.getElementById('activityBar');
const activityText = document.getElementById('activityText');
const activityStopBtn = document.getElementById('activityStop');

const chatScroll = document.getElementById('chatScroll');
const chatEmpty = document.getElementById('chatEmpty');
const chatMessagesEl = document.getElementById('chatMessages');
const chatForm = document.getElementById('chatForm');
const chatInput = document.getElementById('chatInput');
const chatSendBtn = document.getElementById('chatSend');
const chatStopBtn = document.getElementById('chatStop');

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
  run_started: 'Ailora 正在执行任务…',
};

const UI_COPY = {
  'zh-CN': {
    connected: '已连接 · 在线陪伴',
    connecting: '正在连接 Ailora…',
    reconnecting: '连接已暂时断开，正在自动重连…',
    idle: '尚未连接',
    disconnected: '已断开连接',
    waiting: '等待连接…',
    threadLabel: '对话',
    mainThread: '主对话',
    retry: '重试',
    thinking: '正在思考…',
    working: 'Ailora 正在处理任务…',
    onePending: '有 1 项待你确认的事项',
    manyPending: (n) => `有 ${n} 项待你确认的事项`,
    openDeskHint: '请在 Ailora 工作台查看并确认。',
    placeholder: '给 Ailora 发消息，或让我操作当前网页…',
  },
  'en-US': {
    connected: 'Connected · Companion ready',
    connecting: 'Connecting to Ailora…',
    reconnecting: 'Connection paused — reconnecting automatically…',
    idle: 'Not connected',
    disconnected: 'Disconnected',
    waiting: 'Waiting to connect…',
    threadLabel: 'Thread',
    mainThread: 'Main dialogue',
    retry: 'Retry',
    thinking: 'Thinking…',
    working: 'Ailora is working…',
    onePending: '1 item waiting for your review',
    manyPending: (n) => `${n} items waiting for your review`,
    openDeskHint: 'Open Ailora Desk to review and confirm.',
    placeholder: 'Message Ailora, or ask me to work on this page…',
  },
};

const state = {
  initialized: false,
  connected: false,
  hasToken: false,
  hasLoadedCompanion: false,
  autoConnect: false,
  companionEnabled: true,
  appOrigin: 'http://127.0.0.1:8080',
  bridgeUrl: 'ws://127.0.0.1:8080/browser-bridge',
  theme: undefined,
  locale: 'zh-CN',
  activeThreadId: 'thread_main',
  threads: [],
  grantedOrigins: {},
  neverShareHosts: [],
  currentTab: null,
  messages: [],
  pendingApprovals: [],
  pendingCheckpoints: [],
  threadProgress: null,
  streaming: null,
  liveActivity: null,
  busyConnecting: false,
  busySending: false,
  disconnectedManually: false,
  syncTimer: null,
  lastRenderedMessageSig: '',
  pendingSendsByRequestId: {},
};

let streamingBubbleEl = null;

function copy() {
  return UI_COPY[state.locale] || UI_COPY['zh-CN'];
}

function applyUiPrefs(prefs = {}) {
  if (typeof prefs.theme === 'string' && prefs.theme) {
    state.theme = prefs.theme;
    if (prefs.theme === 'midnight-study' || prefs.theme === 'ink-slate') {
      document.documentElement.dataset.theme = 'dark';
    } else if (prefs.theme === 'cotton-paper' || prefs.theme === 'celadon-mist') {
      document.documentElement.dataset.theme = 'light';
    } else {
      delete document.documentElement.dataset.theme;
    }
  }
  if (typeof prefs.locale === 'string' && prefs.locale) {
    state.locale = prefs.locale.toLowerCase().startsWith('en') ? 'en-US' : 'zh-CN';
    document.documentElement.lang = state.locale;
    if (threadLabel) threadLabel.textContent = copy().threadLabel;
    if (reconnectText) reconnectText.textContent = copy().reconnecting;
    if (reconnectRetryBtn) reconnectRetryBtn.textContent = copy().retry;
    chatInput.placeholder = copy().placeholder;
  }
}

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
  const m = mode || 'idle';
  statusEl.textContent = text;
  statusEl.dataset.state = m;
  statusDotEl.dataset.state = m;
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

function isAiloraDeskTab(tab) {
  if (!tab || !tab.origin || !state.appOrigin) return false;
  return tab.origin === state.appOrigin;
}

/* =========================================================================
 * Safe DOM-Only Markdown Renderer (Zero innerHTML)
 * ========================================================================= */

function appendInlineMarkdown(parent, line) {
  const tokenRe = /(\*\*[^*]+\*\*|`[^`]+`|https?:\/\/[^\s)<>]+)/g;
  let lastIndex = 0;
  let match;
  while ((match = tokenRe.exec(line)) !== null) {
    if (match.index > lastIndex) {
      parent.appendChild(document.createTextNode(line.slice(lastIndex, match.index)));
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
      const strong = document.createElement('strong');
      strong.textContent = token.slice(2, -2);
      parent.appendChild(strong);
    } else if (token.startsWith('`') && token.endsWith('`') && token.length > 2) {
      const code = document.createElement('code');
      code.textContent = token.slice(1, -1);
      parent.appendChild(code);
    } else if (token.startsWith('http://') || token.startsWith('https://')) {
      const trailingMatch = /[.,;:!?)}\]"'。，、；：！？）】》]+$/.exec(token);
      const trailing = trailingMatch ? trailingMatch[0] : '';
      const candidate = trailing ? token.slice(0, -trailing.length) : token;
      let safeHref = '';
      try {
        const parsed = new URL(candidate);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          safeHref = parsed.href;
        }
      } catch {
        safeHref = '';
      }
      if (safeHref) {
        const link = document.createElement('a');
        link.href = safeHref;
        link.textContent = candidate;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.style.color = 'var(--vermilion)';
        link.style.textDecoration = 'underline';
        parent.appendChild(link);
        if (trailing) {
          parent.appendChild(document.createTextNode(trailing));
        }
      } else {
        parent.appendChild(document.createTextNode(token));
      }
    } else {
      parent.appendChild(document.createTextNode(token));
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < line.length) {
    parent.appendChild(document.createTextNode(line.slice(lastIndex)));
  }
}

function renderSafeMarkdown(container, rawText) {
  container.textContent = '';
  container.classList.add('sp-md');
  const lines = String(rawText || '')
    .replace(/\r\n/g, '\n')
    .split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim().startsWith('```')) {
      const codeLines = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = codeLines.join('\n');
      pre.appendChild(code);
      container.appendChild(pre);
      continue;
    }
    if (!line.trim()) {
      i += 1;
      continue;
    }
    if (/^\s*[-*•]\s+/.test(line)) {
      const ul = document.createElement('ul');
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        const li = document.createElement('li');
        appendInlineMarkdown(li, lines[i].replace(/^\s*[-*•]\s+/, ''));
        ul.appendChild(li);
        i += 1;
      }
      container.appendChild(ul);
      continue;
    }
    if (/^\s*\d+[.)、]\s+/.test(line)) {
      const ol = document.createElement('ol');
      while (i < lines.length && /^\s*\d+[.)、]\s+/.test(lines[i])) {
        const li = document.createElement('li');
        appendInlineMarkdown(li, lines[i].replace(/^\s*\d+[.)、]\s+/, ''));
        ol.appendChild(li);
        i += 1;
      }
      container.appendChild(ol);
      continue;
    }
    const p = document.createElement('p');
    const cleanHeading = line.replace(/^#{1,4}\s+/, '');
    if (cleanHeading !== line) {
      const strong = document.createElement('strong');
      appendInlineMarkdown(strong, cleanHeading);
      p.appendChild(strong);
      container.appendChild(p);
      i += 1;
      continue;
    }
    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !lines[i].trim().startsWith('```') &&
      !/^\s*[-*•]\s+/.test(lines[i]) &&
      !/^\s*\d+[.)、]\s+/.test(lines[i]) &&
      !/^#{1,4}\s+/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    paraLines.forEach((pl, idx) => {
      if (idx > 0) p.appendChild(document.createElement('br'));
      appendInlineMarkdown(p, pl);
    });
    container.appendChild(p);
  }
}

/* =========================================================================
 * UI Rendering
 * ========================================================================= */

function renderConnectionViews() {
  const host = formatHost(state.appOrigin);
  targetServerHint.textContent = host;
  drawerOriginHint.textContent = host;
  autoPairBtn.disabled = !state.initialized || state.busyConnecting;
  disconnectBtn.disabled = !state.connected;
  revokeTokenBtn.disabled = !state.hasToken && !state.connected;

  const t = copy();
  if (state.connected) {
    state.disconnectedManually = false;
    state.hasLoadedCompanion = true;
    setStatusDisplay(t.connected, 'connected');
    onboardingCard.hidden = true;
    companionView.hidden = false;
    if (reconnectBanner) reconnectBanner.hidden = true;
  } else if (state.hasToken && !state.disconnectedManually && state.hasLoadedCompanion) {
    // ADR-0114: Keep mounted chat history intact behind a calm reconnect banner across
    // brief disconnects or MV3 service worker wakes instead of bouncing to onboarding.
    setStatusDisplay(state.busyConnecting ? t.connecting : t.waiting, 'connecting');
    onboardingCard.hidden = true;
    companionView.hidden = false;
    if (reconnectBanner) reconnectBanner.hidden = false;
  } else if (state.busyConnecting) {
    setStatusDisplay(t.connecting, 'connecting');
    if (reconnectBanner) reconnectBanner.hidden = true;
  } else if (!state.hasToken) {
    state.disconnectedManually = false;
    state.hasLoadedCompanion = false;
    setStatusDisplay(t.idle, 'idle');
    onboardingCard.hidden = false;
    companionView.hidden = true;
    if (reconnectBanner) reconnectBanner.hidden = true;
  } else if (state.disconnectedManually) {
    setStatusDisplay(t.disconnected, 'idle');
    onboardingCard.hidden = false;
    companionView.hidden = true;
    if (reconnectBanner) reconnectBanner.hidden = true;
  } else {
    setStatusDisplay(t.waiting, 'connecting');
    onboardingCard.hidden = false;
    companionView.hidden = true;
    if (reconnectBanner) reconnectBanner.hidden = true;
  }
}

function renderThreadSwitcher() {
  if (!threadBar || !threadSelect) return;
  const list = Array.isArray(state.threads) ? state.threads : [];
  if (list.length === 0) {
    threadBar.hidden = true;
    return;
  }
  const hasCurrent = list.some((th) => th.id === state.activeThreadId);
  if (!hasCurrent) {
    state.activeThreadId = list[0].id;
  }
  threadSelect.textContent = '';
  for (const th of list) {
    const opt = document.createElement('option');
    opt.value = th.id;
    opt.textContent = th.kind === 'main' ? th.title || copy().mainThread : th.title || th.id;
    if (th.id === state.activeThreadId) opt.selected = true;
    threadSelect.appendChild(opt);
  }
  threadBar.hidden = false;
}

function isCurrentTabNeverShared() {
  const tab = state.currentTab;
  if (!tab || !tab.origin) return false;
  let host = '';
  try {
    host = new URL(tab.origin).hostname.toLowerCase();
  } catch {
    return false;
  }
  return (state.neverShareHosts || []).some(
    (blocked) => host === blocked || host.endsWith(`.${blocked}`),
  );
}

function renderNeverShareList() {
  if (!neverShareListEl || !neverShareEmptyEl) return;
  const hosts = Array.isArray(state.neverShareHosts) ? state.neverShareHosts : [];
  neverShareListEl.textContent = '';
  neverShareEmptyEl.hidden = hosts.length > 0;
  for (const host of hosts) {
    const chip = document.createElement('span');
    chip.className = 'sp-never-share-chip';
    const label = document.createElement('span');
    label.textContent = host;
    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.textContent = '×';
    removeBtn.setAttribute('aria-label', `移除 ${host}`);
    removeBtn.addEventListener('click', async () => {
      const res = await chrome.runtime.sendMessage({ type: 'remove_never_share_host', host });
      if (res && res.ok) {
        state.neverShareHosts = res.neverShareHosts || [];
        renderNeverShareList();
        renderTabState();
      }
    });
    chip.appendChild(label);
    chip.appendChild(removeBtn);
    neverShareListEl.appendChild(chip);
  }
}

function renderTabState() {
  renderNeverShareList();
  const tab = state.currentTab;
  const grantedKeys = Object.keys(state.grantedOrigins || {});
  const synced = isCurrentTabGranted();
  const blocked = isCurrentTabNeverShared();

  if (!tab || !tab.url) {
    companionToggleBtn.setAttribute('aria-checked', 'false');
    companionToggleLabel.textContent = '加入标签组';
    if (neverShareBtn) neverShareBtn.hidden = true;
    tabBadgeEl.dataset.granted = grantedKeys.length > 0 ? 'true' : 'false';
    tabInfoEl.textContent =
      grantedKeys.length > 0
        ? `Ailora 标签组内已有 ${grantedKeys.length} 个网页`
        : '打开网页并加入 Ailora 标签组即可协同';
    return;
  }

  if (isAiloraDeskTab(tab)) {
    companionToggleBtn.setAttribute('aria-checked', 'false');
    companionToggleLabel.textContent = '加入标签组';
    if (neverShareBtn) neverShareBtn.hidden = true;
    const otherSynced = grantedKeys.length > 0;
    tabBadgeEl.dataset.granted = otherSynced ? 'true' : 'false';
    tabInfoEl.textContent = otherSynced
      ? `Ailora 工作台 · 标签组内保持 ${grantedKeys.length} 个网页协同`
      : '当前在 Ailora 工作台 · 切到网页后可加入标签组';
    return;
  }

  const canBrowse = Boolean(tab.origin && /^https?:$/.test(tab.protocol || ''));
  if (!canBrowse) {
    companionToggleBtn.setAttribute('aria-checked', 'false');
    companionToggleLabel.textContent = '加入标签组';
    if (neverShareBtn) neverShareBtn.hidden = true;
    tabBadgeEl.dataset.granted = 'false';
    tabInfoEl.textContent = '浏览器内置页 · 仅支持对话';
    return;
  }

  if (neverShareBtn) {
    neverShareBtn.hidden = false;
    neverShareBtn.dataset.blocked = blocked ? 'true' : 'false';
    neverShareBtn.textContent = blocked ? '已禁共享' : '永不共享';
  }

  if (blocked) {
    companionToggleBtn.setAttribute('aria-checked', 'false');
    companionToggleLabel.textContent = '已禁共享';
    tabBadgeEl.dataset.granted = 'false';
    tabInfoEl.textContent = `${tab.host} · 已加入永不共享名单`;
    return;
  }

  companionToggleBtn.setAttribute('aria-checked', synced ? 'true' : 'false');
  companionToggleLabel.textContent = synced ? '已加入标签组' : '加入标签组';
  tabBadgeEl.dataset.granted = synced ? 'true' : 'false';
  tabInfoEl.textContent = synced
    ? `Ailora 标签组 · ${tab.title || tab.host}`
    : `${tab.title || tab.host}（未共享）`;
}

function renderActivity() {
  if (state.liveActivity && state.liveActivity.active) {
    const label = state.liveActivity.label || '正在协助操作当前网页…';
    const title = state.liveActivity.tabTitle ? ` · ${state.liveActivity.tabTitle}` : '';
    activityText.textContent = `${label}${title}`;
    activityBar.hidden = false;
    return;
  }
  if (
    state.threadProgress &&
    state.threadProgress.state &&
    state.threadProgress.state !== 'idle' &&
    state.threadProgress.state !== 'done'
  ) {
    activityText.textContent = state.threadProgress.label || copy().working;
    activityBar.hidden = false;
    return;
  }
  activityBar.hidden = true;
}

function renderApprovals() {
  const approvals = Array.isArray(state.pendingApprovals) ? state.pendingApprovals : [];
  const checkpoints = Array.isArray(state.pendingCheckpoints) ? state.pendingCheckpoints : [];
  const total = approvals.length + checkpoints.length;
  if (total === 0) {
    approvalBar.hidden = true;
    return;
  }
  approvalTitle.textContent = total === 1 ? copy().onePending : copy().manyPending(total);
  approvalSummary.textContent =
    approvals[0]?.summary || checkpoints[0]?.title || copy().openDeskHint;
  approvalBar.hidden = false;
}

function updateSendButtonState() {
  chatSendBtn.disabled =
    state.busySending || !state.connected || chatInput.value.trim().length === 0;
}

function computeMessagesSignature(messages) {
  return messages
    .map((m) => {
      const attKey = Array.isArray(m.attachments)
        ? m.attachments.map((a) => `${a.title}:${a.board_id || a.library_item_id || ''}`).join(',')
        : '';
      return `${m.id}|${m.role}|${m.text}|${attKey}`;
    })
    .join('\u001e');
}

function renderAttachmentChips(container, attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return;
  const wrap = document.createElement('div');
  wrap.className = 'sp-attachments';
  for (const att of attachments) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'sp-attachment-chip';
    chip.textContent = `${att.title} ↗`;
    chip.title = att.title;
    chip.addEventListener('click', async () => {
      const hash = att.board_id
        ? `#collection?board=${encodeURIComponent(att.board_id)}`
        : att.library_item_id
          ? `#collection?item=${encodeURIComponent(att.library_item_id)}`
          : '#collection';
      const res = await chrome.runtime.sendMessage({ type: 'open_ailora', hash });
      if (res && !res.ok && res.error) showNotice(res.error);
    });
    wrap.appendChild(chip);
  }
  container.appendChild(wrap);
}

function renderChat() {
  const isStreaming = Boolean(state.streaming && state.streaming.text !== undefined);
  const showStop =
    (isStreaming && state.streaming.done !== true) ||
    Boolean(state.liveActivity?.active) ||
    Boolean(
      state.threadProgress &&
      state.threadProgress.state !== 'idle' &&
      state.threadProgress.state !== 'done',
    );
  chatStopBtn.hidden = !showStop;
  chatSendBtn.hidden = false;
  updateSendButtonState();

  const hasContent = state.messages.length > 0 || isStreaming;
  chatEmpty.hidden = hasContent;

  const atBottom = chatScroll.scrollHeight - chatScroll.scrollTop - chatScroll.clientHeight < 64;

  // ADR-0114: Only rebuild committed message DOM nodes when `state.messages` actually changes.
  // Streaming deltas update a single dedicated `#streamingBubble` node in place, preserving
  // user text selection and avoiding full-list rebuilds on every token.
  const nextSig = computeMessagesSignature(state.messages);
  if (nextSig !== state.lastRenderedMessageSig) {
    state.lastRenderedMessageSig = nextSig;
    chatMessagesEl.textContent = '';
    streamingBubbleEl = null;
    for (const msg of state.messages) {
      const bubble = document.createElement('div');
      bubble.className = `sp-msg sp-msg-${msg.role}`;
      bubble.dataset.messageId = msg.id;
      if (msg.role === 'ailora') {
        if (msg.text) {
          renderSafeMarkdown(bubble, msg.text);
        }
        renderAttachmentChips(bubble, msg.attachments);
      } else {
        bubble.textContent = msg.text;
        renderAttachmentChips(bubble, msg.attachments);
      }
      chatMessagesEl.appendChild(bubble);
    }
  }

  if (isStreaming) {
    if (!streamingBubbleEl || streamingBubbleEl.parentNode !== chatMessagesEl) {
      streamingBubbleEl = document.createElement('div');
      streamingBubbleEl.id = 'streamingBubble';
      chatMessagesEl.appendChild(streamingBubbleEl);
    }
    streamingBubbleEl.className = state.streaming.done
      ? 'sp-msg sp-msg-ailora'
      : 'sp-msg sp-msg-ailora sp-msg-streaming';
    renderSafeMarkdown(streamingBubbleEl, state.streaming.text || copy().thinking);
  } else if (streamingBubbleEl) {
    streamingBubbleEl.remove();
    streamingBubbleEl = null;
  }

  if (atBottom) {
    chatScroll.scrollTop = chatScroll.scrollHeight;
  }
}

function scheduleChatSync(delayMs = 180) {
  if (!state.connected) return;
  if (state.syncTimer !== null) clearTimeout(state.syncTimer);
  const targetThreadId = state.activeThreadId || 'thread_main';
  state.syncTimer = setTimeout(() => {
    state.syncTimer = null;
    if (state.connected) {
      void chrome.runtime.sendMessage({ type: 'chat_sync', threadId: targetThreadId, limit: 30 });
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
  state.companionEnabled = response.companionEnabled !== false;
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
  if (Array.isArray(response.neverShareHosts)) {
    state.neverShareHosts = response.neverShareHosts;
  }
  applyUiPrefs({ theme: response.theme, locale: response.locale });
  renderConnectionViews();
  renderThreadSwitcher();
  renderTabState();
  renderActivity();
  renderChat();
  if (state.connected && (!wasConnected || options.forceSync)) {
    scheduleChatSync(0);
  }
}

async function sendChatText(rawText) {
  const text = rawText.trim();
  if (!text || !state.connected || state.busySending) return false;
  clearNotice();
  state.busySending = true;
  const requestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const localMsgId = `local_${requestId}`;
  const targetThreadId = state.activeThreadId || 'thread_main';
  state.messages = [
    ...state.messages,
    { id: localMsgId, role: 'user', text, created_at: new Date().toISOString() },
  ];
  state.pendingSendsByRequestId[requestId] = {
    localMsgId,
    text,
    threadId: targetThreadId,
  };
  if (!state.streaming || state.streaming.done === true) {
    state.streaming = { streamId: null, text: '', done: false };
  }
  renderChat();

  try {
    const activeTabId =
      state.companionEnabled && isCurrentTabGranted() && state.currentTab
        ? String(state.currentTab.id)
        : undefined;
    const response = await chrome.runtime.sendMessage({
      type: 'chat_send',
      requestId,
      threadId: targetThreadId,
      text,
      ...(activeTabId ? { activeTabId } : {}),
    });
    if (!response || !response.ok) {
      delete state.pendingSendsByRequestId[requestId];
      state.streaming = null;
      state.messages = state.messages.filter((m) => m.id !== localMsgId);
      showNotice((response && response.error) || '发送失败');
      renderChat();
      return false;
    }
    return true;
  } catch (err) {
    delete state.pendingSendsByRequestId[requestId];
    state.streaming = null;
    state.messages = state.messages.filter((m) => m.id !== localMsgId);
    showNotice(err instanceof Error ? err.message : '发送消息失败');
    renderChat();
    return false;
  } finally {
    state.busySending = false;
    renderChat();
  }
}

function handleRuntimeBroadcast(message) {
  if (!message || typeof message.type !== 'string') return;
  if (message.type === 'bridge_activity') {
    state.liveActivity = message.active
      ? { active: true, label: message.label || '', tabTitle: message.tabTitle || '' }
      : null;
    renderActivity();
    renderChat();
    return;
  }

  if (message.type === 'bridge_status') {
    state.connected = Boolean(message.connected);
    if (state.connected) {
      state.disconnectedManually = false;
    } else if (message.reason === 'disconnected') {
      state.disconnectedManually = true;
    }
    if (typeof message.hasToken === 'boolean') state.hasToken = message.hasToken;
    if (typeof message.companionEnabled === 'boolean') {
      state.companionEnabled = message.companionEnabled;
    }
    if (message.grantedOrigins && typeof message.grantedOrigins === 'object') {
      state.grantedOrigins = message.grantedOrigins;
    }
    if (Array.isArray(message.neverShareHosts)) {
      state.neverShareHosts = message.neverShareHosts;
    }
    applyUiPrefs({ theme: message.theme, locale: message.locale });
    if (message.revoked) {
      pairingTokenInput.value = '';
      state.hasLoadedCompanion = false;
      state.threads = [];
      state.activeThreadId = 'thread_main';
      state.messages = [];
      state.pendingApprovals = [];
      state.pendingCheckpoints = [];
      state.pendingSendsByRequestId = {};
      state.threadProgress = null;
      state.streaming = null;
      state.liveActivity = null;
      showNotice('当前配对令牌已在 Ailora 中撤销，可点击「一键连接 Ailora」重新连接。');
    } else if (message.authError) {
      state.hasLoadedCompanion = false;
      showNotice('配对令牌无效或已过期，请点击「一键连接 Ailora」重新连接。');
    }
    renderConnectionViews();
    renderThreadSwitcher();
    renderTabState();
    renderApprovals();
    renderActivity();
    renderChat();
    if (state.connected) {
      scheduleChatSync(0);
    }
    return;
  }

  if (message.type === 'bridge_chat_history') {
    // Ignore stale in-flight history from a previously selected thread (MAJOR-7).
    if (
      typeof message.thread_id === 'string' &&
      message.thread_id &&
      state.activeThreadId &&
      message.thread_id !== state.activeThreadId
    ) {
      return;
    }
    if (typeof message.thread_id === 'string' && message.thread_id) {
      state.activeThreadId = message.thread_id;
    }
    state.hasLoadedCompanion = true;
    const serverMessages = Array.isArray(message.messages) ? message.messages : [];
    const serverIds = new Set(serverMessages.map((m) => m.id));
    const pendingLocals = Object.values(state.pendingSendsByRequestId)
      .filter((entry) => entry.threadId === state.activeThreadId)
      .map((entry) => state.messages.find((m) => m.id === entry.localMsgId))
      .filter((m) => Boolean(m) && !serverIds.has(m.id));
    state.messages = [...serverMessages, ...pendingLocals];
    state.pendingApprovals = Array.isArray(message.pending_approvals)
      ? message.pending_approvals
      : [];
    state.pendingCheckpoints = Array.isArray(message.pending_checkpoints)
      ? message.pending_checkpoints
      : [];
    if (Array.isArray(message.threads)) {
      state.threads = message.threads;
    }
    state.threadProgress = message.progress || null;
    applyUiPrefs({ theme: message.theme, locale: message.locale });
    if (state.streaming && state.streaming.done === true) {
      state.streaming = null;
    }
    renderThreadSwitcher();
    renderApprovals();
    renderActivity();
    renderChat();
    return;
  }

  if (message.type === 'bridge_chat_ack') {
    // ADR-0123 Pillar E: `bridge_chat_ack` acknowledges async 202 enqueue ONLY.
    // Never mark `state.streaming.done = true` here — stream completion is signaled
    // strictly by `chat.delta(done: true)` / `chat.error` / `system.notice`.
    const reqId = typeof message.request_id === 'string' ? message.request_id : '';
    const pendingEntry = reqId ? state.pendingSendsByRequestId[reqId] : null;
    if (pendingEntry) {
      delete state.pendingSendsByRequestId[reqId];
      if (typeof message.user_message_id === 'string' && message.user_message_id) {
        const confirmedId = message.user_message_id;
        const alreadyPresent = state.messages.some((m) => m.id === confirmedId);
        state.messages = alreadyPresent
          ? state.messages.filter((m) => m.id !== pendingEntry.localMsgId)
          : state.messages.map((m) =>
              m.id === pendingEntry.localMsgId ? { ...m, id: confirmedId } : m,
            );
      }
    }
    scheduleChatSync(80);
    renderChat();
    return;
  }

  if (message.type === 'bridge_error') {
    state.streaming = null;
    state.liveActivity = null;
    const reqId = typeof message.request_id === 'string' ? message.request_id : '';
    const pendingEntry = reqId ? state.pendingSendsByRequestId[reqId] : null;
    if (pendingEntry) {
      delete state.pendingSendsByRequestId[reqId];
      state.messages = state.messages.filter((m) => m.id !== pendingEntry.localMsgId);
      if (!chatInput.value.trim()) {
        chatInput.value = pendingEntry.text;
        chatInput.style.height = 'auto';
        chatInput.style.height = `${Math.min(chatInput.scrollHeight, 116)}px`;
        updateSendButtonState();
      }
    }
    // Auto-recover if a previously persisted branch thread was archived or deleted on Desk.
    if (message.code === 'ERR_NOT_FOUND' && state.activeThreadId !== 'thread_main') {
      state.activeThreadId = 'thread_main';
      state.threadProgress = null;
      void chrome.storage.local.set({ activeThreadId: 'thread_main' }).catch(() => undefined);
      scheduleChatSync(0);
    } else {
      showNotice(message.message || '操作未完成');
    }
    renderActivity();
    renderChat();
    return;
  }

  if (message.type === 'bridge_chat_event' && message.frame && typeof message.frame === 'object') {
    const frame = message.frame;
    if (
      typeof frame.thread_id === 'string' &&
      frame.thread_id &&
      frame.thread_id !== state.activeThreadId
    ) {
      return;
    }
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
      state.liveActivity = null;
      const errCode =
        frame.error && typeof frame.error.code === 'string' ? frame.error.code : 'internal_error';
      showNotice(TURN_ERROR_LABELS[errCode] || TURN_ERROR_LABELS.internal_error);
      renderActivity();
      renderChat();
      return;
    }
    if (frame.kind === 'system.notice') {
      const code = typeof frame.notice === 'string' ? frame.notice : '';
      if (code === 'turn_stopped' || code === 'run_stopped') {
        state.streaming = null;
        state.liveActivity = null;
        renderActivity();
        renderChat();
      } else if (code === 'run_started') {
        state.streaming = null;
        renderChat();
      }
      const label = SYSTEM_NOTICE_LABELS[code];
      if (label && code !== 'run_started') showNotice(label);
      scheduleChatSync(120);
      return;
    }
    if (frame.kind === 'progress.state') {
      const nextState = typeof frame.state === 'string' ? frame.state : 'idle';
      state.threadProgress =
        nextState === 'idle' || nextState === 'done'
          ? null
          : { state: nextState, label: state.threadProgress?.label || copy().working };
      renderActivity();
      renderChat();
      return;
    }
    if (frame.kind === 'inbox.updated') {
      if (frame.status === 'processed' && (!state.streaming || state.streaming.done === true)) {
        scheduleChatSync(120);
      }
      return;
    }
    if (frame.kind === 'subagent.status' || frame.kind === 'subagent.message') {
      scheduleChatSync(180);
      return;
    }
    if (frame.kind === 'event' && frame.event) {
      const et = frame.event.event_type;
      const evThreadId =
        frame.event.payload && typeof frame.event.payload.thread_id === 'string'
          ? frame.event.payload.thread_id
          : '';
      if (evThreadId && evThreadId !== state.activeThreadId) {
        return;
      }
      if (et === 'message.created' || et === 'message.updated') {
        if (frame.event.payload?.role === 'ailora') {
          state.streaming = null;
        }
        scheduleChatSync(120);
      } else if (
        et === 'card.updated' ||
        et === 'approval.dismissed' ||
        et === 'checkpoint.decided' ||
        et === 'checkpoint.rejected' ||
        et === 'run.updated' ||
        et === 'settings.updated'
      ) {
        scheduleChatSync(120);
      } else if (et === 'browser.bridge.updated') {
        void refreshStatus({ preserveInputs: true });
      }
    }
  }
}

/* =========================================================================
 * Event Listeners
 * ========================================================================= */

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
  const firstApprovalId = state.pendingApprovals[0]?.id;
  const hash =
    typeof firstApprovalId === 'string' && firstApprovalId.trim()
      ? `#approvals?id=${encodeURIComponent(firstApprovalId.trim())}`
      : '#approvals';
  const res = await chrome.runtime.sendMessage({ type: 'open_ailora', hash });
  if (res && !res.ok && res.error) showNotice(res.error);
});

if (threadSelect) {
  threadSelect.addEventListener('change', () => {
    const nextId = threadSelect.value;
    if (!nextId || nextId === state.activeThreadId) return;
    state.activeThreadId = nextId;
    state.streaming = null;
    state.threadProgress = null;
    void chrome.storage.local.set({ activeThreadId: nextId }).catch(() => undefined);
    renderActivity();
    renderChat();
    scheduleChatSync(0);
  });
}

if (reconnectRetryBtn) {
  reconnectRetryBtn.addEventListener('click', async () => {
    clearNotice();
    state.busyConnecting = true;
    renderConnectionViews();
    const res = await chrome.runtime.sendMessage({ type: 'connect' });
    state.busyConnecting = false;
    if (res && res.ok) {
      await refreshStatus({ forceSync: true });
    } else {
      showNotice((res && res.error) || '重连失败');
      await refreshStatus({ preserveInputs: true });
    }
  });
}

autoPairBtn.addEventListener('click', async () => {
  clearNotice();
  const origin = deriveAppOrigin(bridgeUrlInput.value.trim(), state.appOrigin);
  if (!origin || !/^https?:\/\//.test(origin)) {
    showNotice('请先在「设置」中填写有效的 Ailora 地址');
    setDrawerOpen(true);
    return;
  }
  state.busyConnecting = true;
  renderConnectionViews();
  try {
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
    showNotice(err instanceof Error ? err.message : '连接失败，请重试');
  } finally {
    state.busyConnecting = false;
    renderConnectionViews();
  }
});

companionToggleBtn.addEventListener('click', async () => {
  clearNotice();
  if (!state.currentTab || typeof state.currentTab.id !== 'number') {
    showNotice('请先切换到想要协同的普通网页标签');
    return;
  }
  if (isCurrentTabNeverShared()) {
    showNotice('当前网站在「永不共享」名单中，请先点击「已禁共享」移出名单');
    return;
  }
  const currentlyGranted = isCurrentTabGranted();
  companionToggleBtn.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage({
      type: currentlyGranted ? 'revoke_tab' : 'grant_tab',
      tabId: state.currentTab.id,
    });
    if (res && res.ok) {
      await refreshStatus({ preserveInputs: true });
    } else {
      showNotice((res && res.error) || '更新标签组状态失败');
    }
  } finally {
    companionToggleBtn.disabled = false;
    renderTabState();
  }
});

if (neverShareBtn) {
  neverShareBtn.addEventListener('click', async () => {
    clearNotice();
    const tab = state.currentTab;
    if (!tab || !tab.origin) return;
    let host = '';
    try {
      host = new URL(tab.origin).hostname.toLowerCase();
    } catch {
      return;
    }
    if (!host) return;
    const blocked = isCurrentTabNeverShared();
    const res = await chrome.runtime.sendMessage({
      type: blocked ? 'remove_never_share_host' : 'add_never_share_host',
      host,
    });
    if (res && res.ok) {
      state.neverShareHosts = res.neverShareHosts || [];
      await refreshStatus({ preserveInputs: true });
    } else {
      showNotice((res && res.error) || '更新永不共享名单失败');
    }
  });
}

saveBtn.addEventListener('click', async () => {
  clearNotice();
  const bridgeUrl = bridgeUrlInput.value.trim();
  const typedToken = pairingTokenInput.value.trim();
  const appOrigin = deriveAppOrigin(bridgeUrl, state.appOrigin);
  // Preserve existing saved pairingToken when user edits bridgeUrl without re-typing token.
  const patch = { appOrigin, bridgeUrl };
  if (typedToken) {
    patch.pairingToken = typedToken;
    state.hasToken = true;
  }
  await chrome.storage.local.set(patch);
  state.appOrigin = appOrigin;
  state.bridgeUrl = bridgeUrl;
  setStatusDisplay('已保存配置', state.connected ? 'connected' : 'idle');
  renderConnectionViews();
});

connectBtn.addEventListener('click', async () => {
  clearNotice();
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
  const typedToken = pairingTokenInput.value.trim();
  const appOrigin = deriveAppOrigin(bridgeUrl, state.appOrigin);
  // Preserve existing saved pairingToken when connecting without re-typing token (MINOR-5).
  const patch = { appOrigin, bridgeUrl };
  if (typedToken) {
    patch.pairingToken = typedToken;
    state.hasToken = true;
  }
  await chrome.storage.local.set(patch);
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
  state.liveActivity = null;
  renderActivity();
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
    state.hasLoadedCompanion = false;
    state.grantedOrigins = {};
    state.threads = [];
    state.activeThreadId = 'thread_main';
    state.messages = [];
    state.pendingApprovals = [];
    state.pendingCheckpoints = [];
    state.pendingSendsByRequestId = {};
    state.threadProgress = null;
    state.streaming = null;
    state.liveActivity = null;
    await refreshStatus({ preserveInputs: true });
    setStatusDisplay(response.warning || '已撤销配对令牌', 'idle');
  } else {
    showNotice((response && response.error) || '撤销失败');
  }
});

async function handleStopCurrent() {
  await chrome.runtime.sendMessage({
    type: 'chat_stop',
    threadId: state.activeThreadId || 'thread_main',
  });
  state.streaming = null;
  state.liveActivity = null;
  state.threadProgress = null;
  renderActivity();
  renderChat();
}

chatStopBtn.addEventListener('click', () => {
  void handleStopCurrent();
});

activityStopBtn.addEventListener('click', () => {
  void handleStopCurrent();
});

chatForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const text = chatInput.value;
  if (!text.trim()) return;
  const ok = await sendChatText(text);
  if (ok) {
    chatInput.value = '';
    chatInput.style.height = 'auto';
    updateSendButtonState();
  }
});

chatInput.addEventListener('input', () => {
  chatInput.style.height = 'auto';
  chatInput.style.height = `${Math.min(chatInput.scrollHeight, 116)}px`;
  updateSendButtonState();
});

chatInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    chatForm.requestSubmit();
  }
});

for (const chip of document.querySelectorAll('.sp-chip')) {
  chip.addEventListener('click', () => {
    const prompt = chip.getAttribute('data-prompt') || '';
    if (prompt) void sendChatText(prompt);
  });
}

async function init() {
  const stored = await chrome.storage.local.get(['pairingToken', 'activeThreadId']);
  pairingTokenInput.value = typeof stored.pairingToken === 'string' ? stored.pairingToken : '';
  if (typeof stored.activeThreadId === 'string' && stored.activeThreadId.trim()) {
    state.activeThreadId = stored.activeThreadId.trim();
  }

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
