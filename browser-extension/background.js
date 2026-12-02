const DEFAULT_WS_URL = 'ws://127.0.0.1:8765';
const GEMINI_URL_PATTERN = 'https://gemini.google.com/*';
const KEEPALIVE_ALARM = 'vscode-bridge-keepalive';

let ws = null;
let isAuthenticated = false;
let reconnectAttempt = 0;
let reconnectTimer = null;
let lastError = null;
let currentConfig = {
  wsUrl: DEFAULT_WS_URL,
  authToken: '',
};
const pendingOutboundQueue = [];
const MAX_PENDING_QUEUE = 20;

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

async function loadConfig() {
  const stored = await chrome.storage.local.get(['wsUrl', 'authToken']);
  currentConfig = {
    wsUrl: (stored.wsUrl || DEFAULT_WS_URL).trim(),
    authToken: (stored.authToken || '').trim(),
  };
  return currentConfig;
}

async function findActiveGeminiTab() {
  const tabs = await chrome.tabs.query({ url: GEMINI_URL_PATTERN });
  if (!tabs || tabs.length === 0) {
    return null;
  }
  const active = tabs.find((t) => t.active);
  return active || tabs[0];
}

function sendWs(payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
    return true;
  }
  return false;
}

function enqueueOutbound(payload) {
  if (payload.type === 'stream_chunk') {
    const existingIdx = pendingOutboundQueue.findIndex(
      (item) => item.type === 'stream_chunk' && item.id === payload.id
    );
    if (existingIdx >= 0) {
      pendingOutboundQueue[existingIdx] = payload;
      return;
    }
  }
  if (payload.type === 'stream_done') {
    for (let i = pendingOutboundQueue.length - 1; i >= 0; i--) {
      if (pendingOutboundQueue[i].type === 'stream_chunk' && pendingOutboundQueue[i].id === payload.id) {
        pendingOutboundQueue.splice(i, 1);
      }
    }
  }
  pendingOutboundQueue.push(payload);
  while (pendingOutboundQueue.length > MAX_PENDING_QUEUE) {
    const dropIdx = pendingOutboundQueue.findIndex((item) => item.type !== 'stream_done');
    pendingOutboundQueue.splice(dropIdx >= 0 ? dropIdx : 0, 1);
  }
}

function sendOrQueueWs(payload) {
  if (isAuthenticated && sendWs(payload)) {
    return true;
  }
  enqueueOutbound(payload);
  connectWebSocket(false);
  return false;
}

function flushPendingOutbound() {
  if (!isAuthenticated) {
    return;
  }
  while (pendingOutboundQueue.length > 0) {
    const next = pendingOutboundQueue[0];
    if (!sendWs(next)) {
      break;
    }
    pendingOutboundQueue.shift();
  }
}

async function pushStatusToVscode(errorOverride = null) {
  if (!isAuthenticated) {
    return;
  }
  const tab = await findActiveGeminiTab();
  const statusMsg = {
    type: 'status',
    connected: true,
    activeTabUrl: tab ? tab.url : null,
    error: errorOverride,
  };
  sendWs(statusMsg);
}

function scheduleReconnect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  const delayMs = Math.min(30000, 1000 * Math.pow(2, reconnectAttempt));
  reconnectAttempt += 1;

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWebSocket();
  }, delayMs);
}

function disconnectWebSocket() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (ws) {
    try {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      ws.close();
    } catch {
      // Ignore close failures
    }
    ws = null;
  }
  isAuthenticated = false;
}

async function connectWebSocket(forceReset = false) {
  await loadConfig();

  if (forceReset) {
    disconnectWebSocket();
    reconnectAttempt = 0;
  }

  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  if (!currentConfig.authToken) {
    lastError = 'Auth token missing. Paste the token from VS Code.';
    return;
  }

  if (!isLoopbackWsUrl(currentConfig.wsUrl)) {
    lastError = 'Blocked non-local WebSocket URL. Only ws://127.0.0.1, localhost, or [::1] are permitted.';
    return;
  }

  lastError = null;

  try {
    ws = new WebSocket(currentConfig.wsUrl);
  } catch (err) {
    lastError = `Invalid WebSocket URL: ${err.message}`;
    scheduleReconnect();
    return;
  }

  ws.onopen = () => {
    isAuthenticated = false;
    sendWs({
      type: 'auth',
      token: currentConfig.authToken,
    });
  };

  ws.onmessage = async (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }

    if (msg.type === 'auth_ok') {
      isAuthenticated = true;
      reconnectAttempt = 0;
      lastError = null;
      await pushStatusToVscode(null);
      flushPendingOutbound();
      return;
    }

    if (msg.type === 'auth_error') {
      isAuthenticated = false;
      lastError = msg.error || 'Authentication failed';
      return;
    }

    if (msg.type === 'pong') {
      return;
    }

    if (msg.type === 'prompt') {
      await forwardPromptToGeminiTab(msg);
    }
  };

  ws.onerror = () => {
    lastError = `Cannot reach VS Code bridge at ${currentConfig.wsUrl}`;
  };

  ws.onclose = (ev) => {
    isAuthenticated = false;
    ws = null;
    if (ev.code === 4001) {
      lastError = 'Authentication rejected: check your auth token.';
      return;
    }
    scheduleReconnect();
  };
}

async function forwardPromptToGeminiTab(promptMsg) {
  const tab = await findActiveGeminiTab();
  if (!tab || typeof tab.id !== 'number') {
    await pushStatusToVscode('No open https://gemini.google.com/ tab found.');
    sendWs({
      type: 'stream_done',
      id: promptMsg.id,
      text: 'Error: No open `https://gemini.google.com/` tab was found in Chrome/Edge.',
      done: true,
    });
    return;
  }

  try {
    await chrome.tabs.sendMessage(tab.id, {
      type: 'inject_prompt',
      payload: promptMsg,
    });
  } catch (err) {
    const errText = `Could not message Gemini tab (try refreshing gemini.google.com): ${err.message}`;
    await pushStatusToVscode(errText);
    sendWs({
      type: 'stream_done',
      id: promptMsg.id,
      text: `Error: ${errText}`,
      done: true,
    });
  }
}

// Relay streaming updates from content.js back to VS Code & handle popup queries
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === 'stream_chunk' || message.type === 'stream_done') {
    sendOrQueueWs(message);
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'content_error') {
    pushStatusToVscode(message.error || 'Content script error');
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'get_bridge_status') {
    (async () => {
      await loadConfig();
      const tab = await findActiveGeminiTab();
      sendResponse({
        wsConnected: Boolean(ws && ws.readyState === WebSocket.OPEN && isAuthenticated),
        wsUrl: currentConfig.wsUrl,
        hasToken: Boolean(currentConfig.authToken),
        activeTabUrl: tab ? tab.url : null,
        error: lastError,
      });
    })();
    return true;
  }

  if (message.type === 'reconnect_bridge') {
    (async () => {
      await connectWebSocket(true);
      sendResponse({ ok: true });
    })();
    return true;
  }

  return false;
});

// Track Gemini tab lifecycle to keep VS Code connection badge accurate
chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (tab.url && tab.url.startsWith('https://gemini.google.com/') && changeInfo.status === 'complete') {
    pushStatusToVscode(null);
  }
});

chrome.tabs.onRemoved.addListener(() => {
  pushStatusToVscode(null);
});

chrome.tabs.onActivated.addListener(() => {
  pushStatusToVscode(null);
});

// Keepalive alarm for MV3 service worker + WebSocket heartbeat
chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.4 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== KEEPALIVE_ALARM) {
    return;
  }
  if (ws && ws.readyState === WebSocket.OPEN && isAuthenticated) {
    sendWs({ type: 'ping' });
  } else {
    connectWebSocket(false);
  }
});

chrome.runtime.onInstalled.addListener(() => {
  connectWebSocket(false);
});

chrome.runtime.onStartup.addListener(() => {
  connectWebSocket(false);
});

connectWebSocket(false);
