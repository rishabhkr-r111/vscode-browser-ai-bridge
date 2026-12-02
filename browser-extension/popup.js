document.addEventListener('DOMContentLoaded', async () => {
  const statusBadge = document.getElementById('statusBadge');
  const statusDetails = document.getElementById('statusDetails');
  const wsUrlInput = document.getElementById('wsUrl');
  const authTokenInput = document.getElementById('authToken');
  const toggleTokenBtn = document.getElementById('toggleTokenBtn');
  const saveConnectBtn = document.getElementById('saveConnectBtn');
  const saveSelectorsBtn = document.getElementById('saveSelectorsBtn');
  const resetSelectorsBtn = document.getElementById('resetSelectorsBtn');
  const toast = document.getElementById('toast');

  const selectorFields = {
    promptInput: document.getElementById('selPromptInput'),
    sendButton: document.getElementById('selSendButton'),
    responseContainer: document.getElementById('selResponseContainer'),
    responseItem: document.getElementById('selResponseItem'),
    stopButton: document.getElementById('selStopButton'),
  };

  function showToast(text) {
    toast.textContent = text;
    toast.classList.remove('hidden');
    setTimeout(() => toast.classList.add('hidden'), 2200);
  }

  async function refreshStatus() {
    chrome.runtime.sendMessage({ type: 'get_bridge_status' }, (res) => {
      if (chrome.runtime.lastError || !res) {
        statusBadge.textContent = 'Error';
        statusBadge.className = 'badge disconnected';
        statusDetails.textContent = 'Background service worker unavailable.';
        return;
      }

      if (res.wsConnected) {
        statusBadge.textContent = 'Connected';
        statusBadge.className = 'badge connected';
        statusDetails.textContent = res.activeTabUrl
          ? `Active tab: ${res.activeTabUrl}`
          : 'Connected to VS Code. Open https://gemini.google.com/ in a tab.';
      } else {
        statusBadge.textContent = 'Disconnected';
        statusBadge.className = 'badge disconnected';
        statusDetails.textContent =
          res.error || `Not connected to ${res.wsUrl}. Check VS Code & auth token.`;
      }
    });
  }

  // Hydrate saved config and selector defaults/overrides
  const stored = await chrome.storage.local.get(['wsUrl', 'authToken', 'selectorOverrides']);
  wsUrlInput.value = stored.wsUrl || 'ws://127.0.0.1:8765';
  authTokenInput.value = stored.authToken || '';

  const overrides = stored.selectorOverrides || {};
  for (const [key, field] of Object.entries(selectorFields)) {
    field.placeholder = DEFAULT_GEMINI_SELECTORS[key];
    field.value = overrides[key] || '';
  }

  toggleTokenBtn.addEventListener('click', () => {
    const isPassword = authTokenInput.type === 'password';
    authTokenInput.type = isPassword ? 'text' : 'password';
    toggleTokenBtn.textContent = isPassword ? 'Hide' : 'Show';
  });

  function isLoopbackWsUrl(rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
        return false;
      }
      const host = parsed.hostname.toLowerCase();
      return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
    } catch {
      return false;
    }
  }

  saveConnectBtn.addEventListener('click', async () => {
    const targetUrl = wsUrlInput.value.trim() || 'ws://127.0.0.1:8765';
    if (!isLoopbackWsUrl(targetUrl)) {
      showToast('Only local loopback ws:// URLs are allowed (127.0.0.1 / localhost).');
      return;
    }
    await chrome.storage.local.set({
      wsUrl: targetUrl,
      authToken: authTokenInput.value.trim(),
    });
    chrome.runtime.sendMessage({ type: 'reconnect_bridge' }, () => {
      showToast('Reconnecting to VS Code...');
      setTimeout(refreshStatus, 600);
    });
  });

  saveSelectorsBtn.addEventListener('click', async () => {
    const nextOverrides = {};
    for (const [key, field] of Object.entries(selectorFields)) {
      const val = field.value.trim();
      if (val) {
        nextOverrides[key] = val;
      }
    }
    await chrome.storage.local.set({ selectorOverrides: nextOverrides });
    showToast('Selector overrides saved.');
  });

  resetSelectorsBtn.addEventListener('click', async () => {
    await chrome.storage.local.remove(['selectorOverrides']);
    for (const field of Object.values(selectorFields)) {
      field.value = '';
    }
    showToast('Selectors reset to defaults.');
  });

  await refreshStatus();
  setInterval(refreshStatus, 2500);
});
