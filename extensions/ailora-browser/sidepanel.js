const bridgeUrlInput = document.getElementById('bridgeUrl');
const pairingTokenInput = document.getElementById('pairingToken');
const statusEl = document.getElementById('status');
const tabInfoEl = document.getElementById('tabInfo');

function setStatus(text) {
  statusEl.textContent = text;
}

async function refreshStatus() {
  const response = await chrome.runtime.sendMessage({ type: 'status' });
  if (response && response.connected) {
    setStatus('已连接到本机 Ailora');
  } else if (response && response.hasToken) {
    setStatus('已保存令牌，等待连接');
  } else {
    setStatus('尚未配置配对令牌');
  }
}

async function refreshTabInfo() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs[0];
  if (!tab || !tab.url) {
    tabInfoEl.textContent = '未找到当前标签页';
    return;
  }
  let host = tab.url;
  try {
    host = new URL(tab.url).hostname;
  } catch {
    // Keep raw URL text
  }
  tabInfoEl.textContent = `${tab.title || host} · ${host}`;
}

async function init() {
  const stored = await chrome.storage.local.get(['bridgeUrl', 'pairingToken']);
  bridgeUrlInput.value =
    typeof stored.bridgeUrl === 'string' ? stored.bridgeUrl : 'ws://127.0.0.1:8080/browser-bridge';
  pairingTokenInput.value = typeof stored.pairingToken === 'string' ? stored.pairingToken : '';
  await refreshStatus();
  await refreshTabInfo();
  chrome.tabs.onActivated.addListener(() => {
    void refreshTabInfo();
  });
  chrome.tabs.onUpdated.addListener(() => {
    void refreshTabInfo();
  });
  setInterval(() => {
    void refreshStatus().catch(() => undefined);
  }, 3000);
}

document.getElementById('save').addEventListener('click', async () => {
  await chrome.storage.local.set({
    bridgeUrl: bridgeUrlInput.value.trim(),
    pairingToken: pairingTokenInput.value.trim(),
  });
  setStatus('已保存配置');
});

document.getElementById('connect').addEventListener('click', async () => {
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
  await chrome.storage.local.set({
    bridgeUrl: bridgeUrlInput.value.trim(),
    pairingToken: pairingTokenInput.value.trim(),
  });
  const response = await chrome.runtime.sendMessage({ type: 'connect' });
  setStatus(
    response && response.ok ? '已连接到本机 Ailora' : (response && response.error) || '连接失败',
  );
});

document.getElementById('disconnect').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'disconnect' });
  setStatus('已断开连接');
});

document.getElementById('revokeToken').addEventListener('click', async () => {
  if (!window.confirm('确定撤销当前配对令牌？撤销后需在 Ailora 重新生成并粘贴。')) return;
  const response = await chrome.runtime.sendMessage({ type: 'revoke_token' });
  if (response && response.ok) {
    pairingTokenInput.value = '';
    await refreshStatus();
    setStatus(response.warning || '已撤销配对令牌');
  } else {
    setStatus((response && response.error) || '撤销失败');
  }
});

document.getElementById('grant').addEventListener('click', async () => {
  const response = await chrome.runtime.sendMessage({ type: 'grant_tab' });
  if (response && response.ok) {
    setStatus(`已授权：${response.title || response.origin}`);
  } else {
    setStatus((response && response.error) || '授权失败');
  }
});

document.getElementById('revoke').addEventListener('click', async () => {
  const response = await chrome.runtime.sendMessage({ type: 'revoke_tab' });
  setStatus(
    response && response.ok ? '已收回当前标签页授权' : (response && response.error) || '操作失败',
  );
});

void init();
