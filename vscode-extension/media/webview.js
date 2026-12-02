(function () {
  const vscode = acquireVsCodeApi();

  const statusPill = document.getElementById('statusPill');
  const statusDot = document.getElementById('statusDot');
  const statusLabel = document.getElementById('statusLabel');
  const statusSub = document.getElementById('statusSub');
  const errorBanner = document.getElementById('errorBanner');
  const errorText = document.getElementById('errorText');
  const dismissErrorBtn = document.getElementById('dismissErrorBtn');
  const chatMessages = document.getElementById('chatMessages');
  const scrollBottomBtn = document.getElementById('scrollBottomBtn');
  const attachmentsList = document.getElementById('attachmentsList');
  const contextBudget = document.getElementById('contextBudget');
  const modeMenuBtn = document.getElementById('modeMenuBtn');
  const agentModeLabel = document.getElementById('agentModeLabel');
  const modeMenu = document.getElementById('modeMenu');
  const AGENT_MODE_LABELS = {
    auto: 'Auto-Read',
    ask: 'Ask All',
    off: 'Chat Only',
  };
  const promptInput = document.getElementById('promptInput');
  const sendBtn = document.getElementById('sendBtn');
  const copyTokenBtn = document.getElementById('copyTokenBtn');
  const clearChatBtn = document.getElementById('clearChatBtn');
  const attachMenuBtn = document.getElementById('attachMenuBtn');
  const contextMenu = document.getElementById('contextMenu');
  const mcpMenuBtn = document.getElementById('mcpMenuBtn');
  const mcpBadge = document.getElementById('mcpBadge');
  const mcpMenu = document.getElementById('mcpMenu');
  const mcpServersList = document.getElementById('mcpServersList');
  const mcpReloadBtn = document.getElementById('mcpReloadBtn');
  const mcpConfigBtn = document.getElementById('mcpConfigBtn');
  const mcpAddPlaywrightBtn = document.getElementById('mcpAddPlaywrightBtn');
  const mcpAddCustomBtn = document.getElementById('mcpAddCustomBtn');

  const assistantBubbles = new Map();
  const approvalCards = new Map();
  const codeBlockRegistry = new Map();
  let codeBlockSeq = 0;
  let attachmentCount = 0;

  function renderEmptyState() {
    chatMessages.innerHTML = `
      <div class="empty-state">
        <div class="empty-logo">
          <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9">
            <path d="M12 2L14.5 9.5L22 12L14.5 14.5L12 22L9.5 14.5L2 12L9.5 9.5L12 2Z" />
          </svg>
        </div>
        <h2 class="empty-title">Browser AI Bridge</h2>
        <p class="empty-subtitle">Inspect, search, and edit your workspace with Gemini. File edits pause for diff preview.</p>
        <div class="quick-prompts">
          <button class="quick-prompt-btn" data-quick-attach="activeFile" data-quick-prompt="Explain what this file does and suggest improvements.">Explain active file</button>
          <button class="quick-prompt-btn" data-quick-attach="selection" data-quick-prompt="Review this selection for bugs and edge cases.">Review selected code</button>
          <button class="quick-prompt-btn" data-quick-prompt="Explore this project and summarize its architecture.">Map project architecture</button>
        </div>
      </div>
    `;
  }

  function showError(msg) {
    if (!msg) {
      errorBanner.classList.add('hidden');
      errorText.textContent = '';
      return;
    }
    errorText.textContent = msg;
    errorBanner.classList.remove('hidden');
  }

  function clearEmptyState() {
    const empty = chatMessages.querySelector('.empty-state');
    if (empty) {
      empty.remove();
    }
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatCharCount(n) {
    if (!n || n <= 0) return '';
    return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`;
  }

  function updateSendButtonState() {
    sendBtn.disabled = !(promptInput.value.trim().length > 0 || attachmentCount > 0);
  }

  function autoResizeTextarea() {
    promptInput.style.height = 'auto';
    const next = Math.min(promptInput.scrollHeight, 170);
    promptInput.style.height = `${Math.max(next, 24)}px`;
  }

  function setContextMenuOpen(open) {
    contextMenu.classList.toggle('hidden', !open);
    attachMenuBtn.classList.toggle('is-active', open);
    attachMenuBtn.setAttribute('aria-expanded', String(open));
  }

  function updateScrollButton() {
    const dist = chatMessages.scrollHeight - chatMessages.scrollTop - chatMessages.clientHeight;
    scrollBottomBtn.classList.toggle('hidden', dist < 140);
  }

  function scrollToBottom() {
    chatMessages.scrollTop = chatMessages.scrollHeight;
    scrollBottomBtn.classList.add('hidden');
  }

  function highlightCode(rawCode, lang) {
    const safe = escapeHtml(rawCode);
    const normalizedLang = (lang || '').toLowerCase();
    const keywords =
      normalizedLang === 'py' || normalizedLang === 'python'
        ? /\b(def|class|return|import|from|as|if|elif|else|for|while|try|except|finally|with|yield|lambda|async|await|True|False|None|pass|break|continue|in|not|and|or)\b/g
        : /\b(const|let|var|function|return|if|else|for|while|switch|case|break|continue|class|extends|new|try|catch|finally|throw|async|await|import|export|from|default|interface|type|enum|public|private|protected|readonly|implements|true|false|null|undefined|void)\b/g;

    const tokenPattern =
      /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b)/g;

    let result = '';
    let lastIndex = 0;
    let match;

    while ((match = tokenPattern.exec(safe)) !== null) {
      const before = safe.slice(lastIndex, match.index);
      result += before.replace(keywords, '<span class="tok-kw">$1</span>');

      const tok = match[0];
      if (
        tok.startsWith('//') ||
        tok.startsWith('/*') ||
        (tok.startsWith('#') &&
          (normalizedLang === 'py' ||
            normalizedLang === 'python' ||
            normalizedLang === 'sh' ||
            normalizedLang === 'bash'))
      ) {
        result += `<span class="tok-com">${tok}</span>`;
      } else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith('`')) {
        result += `<span class="tok-str">${tok}</span>`;
      } else if (/^\d/.test(tok)) {
        result += `<span class="tok-num">${tok}</span>`;
      } else {
        result += tok;
      }

      lastIndex = tokenPattern.lastIndex;
    }

    const tail = safe.slice(lastIndex);
    result += tail.replace(keywords, '<span class="tok-kw">$1</span>');
    return result;
  }

  function renderInlineMarkdown(text) {
    let html = escapeHtml(text);
    html = html.replace(/`([^`]+)`/g, '<code class="inline-code">$1</code>');
    html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/\*([^*]+)\*/g, '<em>$1</em>');
    return html;
  }

  function renderMarkdown(markdownText) {
    if (!markdownText) {
      return '<p><em>Thinking...</em></p>';
    }

    // Match 3 or more backticks using backreference \1 so 4-backtick fences work cleanly
    const fenceRegex = /(`{3,})([a-zA-Z0-9_+-]*)\n([\s\S]*?)\1/g;
    const segments = [];
    let lastIdx = 0;
    let match;

    while ((match = fenceRegex.exec(markdownText)) !== null) {
      if (match.index > lastIdx) {
        segments.push({ type: 'text', content: markdownText.slice(lastIdx, match.index) });
      }
      segments.push({
        type: 'code',
        lang: match[2] || 'text',
        content: match[3].replace(/\n$/, ''),
      });
      lastIdx = fenceRegex.lastIndex;
    }

    if (lastIdx < markdownText.length) {
      segments.push({ type: 'text', content: markdownText.slice(lastIdx) });
    }

    return segments
      .map((seg) => {
        if (seg.type === 'code') {
          const blockId = `cb_${++codeBlockSeq}`;
          codeBlockRegistry.set(blockId, { code: seg.content, language: seg.lang });
          const highlighted = highlightCode(seg.content, seg.lang);
          return `
            <div class="code-card">
              <div class="code-card-header">
                <span class="code-lang">${escapeHtml(seg.lang)}</span>
                <div class="code-actions">
                  <button class="code-action-btn" data-action="copy" data-block-id="${blockId}">Copy</button>
                  <button class="code-action-btn" data-action="insert" data-block-id="${blockId}">Insert</button>
                  <button class="code-action-btn" data-action="diff" data-block-id="${blockId}">Diff</button>
                </div>
              </div>
              <pre><code>${highlighted}</code></pre>
            </div>
          `;
        }

        const lines = seg.content.split('\n');
        const out = [];
        let inUl = false;
        let inOl = false;

        const closeLists = () => {
          if (inUl) { out.push('</ul>'); inUl = false; }
          if (inOl) { out.push('</ol>'); inOl = false; }
        };

        for (const rawLine of lines) {
          const line = rawLine.trimEnd();
          if (!line.trim()) {
            closeLists();
            continue;
          }

          const bqMatch = line.match(/^>\s?(.*)$/);
          if (bqMatch) {
            closeLists();
            out.push(`<blockquote>${renderInlineMarkdown(bqMatch[1])}</blockquote>`);
            continue;
          }

          const headingMatch = line.match(/^(#{1,4})\s+(.*)$/);
          if (headingMatch) {
            closeLists();
            const level = headingMatch[1].length;
            out.push(`<h${level}>${renderInlineMarkdown(headingMatch[2])}</h${level}>`);
            continue;
          }

          const ulMatch = line.match(/^\s*[-*]\s+(.*)$/);
          if (ulMatch) {
            if (inOl) { out.push('</ol>'); inOl = false; }
            if (!inUl) { out.push('<ul>'); inUl = true; }
            out.push(`<li>${renderInlineMarkdown(ulMatch[1])}</li>`);
            continue;
          }

          const olMatch = line.match(/^\s*\d+\.\s+(.*)$/);
          if (olMatch) {
            if (inUl) { out.push('</ul>'); inUl = false; }
            if (!inOl) { out.push('<ol>'); inOl = true; }
            out.push(`<li>${renderInlineMarkdown(olMatch[1])}</li>`);
            continue;
          }

          closeLists();
          out.push(`<p>${renderInlineMarkdown(line)}</p>`);
        }

        closeLists();
        return out.join('\n');
      })
      .join('\n');
  }

  function appendAssistantBubble(id, initialText) {
    const assistantEl = document.createElement('div');
    assistantEl.className = 'message assistant';
    assistantEl.innerHTML = `
      <div class="message-meta">
        <span class="message-author">Gemini</span>
        <span class="streaming-badge">Streaming...</span>
      </div>
      <div class="message-body"><p><em>${escapeHtml(initialText)}</em></p></div>
    `;
    chatMessages.appendChild(assistantEl);
    assistantBubbles.set(id, assistantEl);
    scrollToBottom();
  }

  function appendUserAndAssistantBubbles(id, displayText, contextSummary) {
    clearEmptyState();

    const userEl = document.createElement('div');
    userEl.className = 'message user';

    const tagsHtml =
      contextSummary && contextSummary.length > 0
        ? `<div class="message-context-tags">${contextSummary
            .map((label) => `<span class="context-tag">${escapeHtml(label)}</span>`)
            .join('')}</div>`
        : '';

    userEl.innerHTML = `
      ${tagsHtml}
      <div class="message-body"><p>${escapeHtml(displayText).replace(/\n/g, '<br />')}</p></div>
    `;
    chatMessages.appendChild(userEl);
    appendAssistantBubble(id, 'Sending prompt to Gemini...');
  }

  function appendToolActivity(id, round, maxRounds, summaries) {
    clearEmptyState();

    const card = document.createElement('div');
    card.className = 'message tool-card';

    const listHtml = summaries
      .map(
        (item) =>
          `<li class="${item.ok ? 'tool-ok' : 'tool-err'}">${renderInlineMarkdown(item.text)}</li>`
      )
      .join('');

    card.innerHTML = `
      <button class="tool-card-toggle" type="button">
        <span>Agent Actions · Round ${round}/${maxRounds} (${summaries.length})</span>
        <span>▾</span>
      </button>
      <ul class="tool-list">${listHtml}</ul>
    `;
    chatMessages.appendChild(card);
    appendAssistantBubble(id, 'Sent results back to Gemini...');
  }

  function appendApprovalCard(approvalId, round, maxRounds, hasWrites, hasMcp, items) {
    clearEmptyState();

    const card = document.createElement('div');
    card.className = 'message approval-card';
    const itemsHtml = items
      .map((item) => {
        const diffBtn = item.canDiff
          ? '<button class="inline-diff-btn" data-preview-approval="' +
            escapeHtml(approvalId) +
            '" data-preview-index="' +
            String(item.index) +
            '">Diff</button>'
          : '';
        return '<li class="approval-item"><span>' + escapeHtml(item.description) + '</span>' + diffBtn + '</li>';
      })
      .join('');

    const title =
      hasWrites && hasMcp
        ? 'Approve file edits & MCP tools (Round ' + round + '/' + maxRounds + ')'
        : hasWrites
        ? 'Review proposed file changes (Round ' + round + '/' + maxRounds + ')'
        : hasMcp
        ? 'Approve MCP tool call (Round ' + round + '/' + maxRounds + ')'
        : 'Approve workspace read (Round ' + round + '/' + maxRounds + ')';
    const approveLabel = hasWrites ? 'Approve & Apply' : hasMcp ? 'Approve & Run' : 'Approve & Send';

    card.innerHTML = `
      <div class="message-meta"><span class="message-author">${escapeHtml(title)}</span></div>
      <ul class="tool-list">${itemsHtml}</ul>
      <div class="approval-actions">
        <button class="btn-primary" data-approve-id="${escapeHtml(approvalId)}">${approveLabel}</button>
        <button class="btn-ghost" data-deny-id="${escapeHtml(approvalId)}">Deny</button>
      </div>
    `;
    chatMessages.appendChild(card);
    approvalCards.set(approvalId, card);
    scrollToBottom();
  }

  function resolveApprovalCard(approvalId, status) {
    const card = approvalCards.get(approvalId);
    if (!card) return;
    const actions = card.querySelector('.approval-actions');
    if (actions) {
      actions.innerHTML = `<em>${status === 'approved' ? 'Approved & applied.' : 'Denied by user.'}</em>`;
    }
    approvalCards.delete(approvalId);
  }

  function updateAssistantBubble(id, text, done) {
    let bubble = assistantBubbles.get(id);
    if (!bubble) {
      clearEmptyState();
      appendAssistantBubble(id, '');
      bubble = assistantBubbles.get(id);
    }

    const isNearBottom =
      chatMessages.scrollHeight - chatMessages.scrollTop - chatMessages.clientHeight < 120;

    const badge = bubble.querySelector('.streaming-badge');
    if (badge) {
      if (done) {
        badge.remove();
      } else {
        badge.textContent = 'Streaming...';
      }
    }

    const body = bubble.querySelector('.message-body');
    if (body) {
      body.innerHTML = renderMarkdown(text);
    }

    if (isNearBottom) {
      scrollToBottom();
    } else {
      updateScrollButton();
    }
  }

  function renderAttachments(attachments, totalChars) {
    attachmentCount = attachments.length;
    attachmentsList.innerHTML = '';
    attachmentsList.classList.toggle('hidden', attachmentCount === 0);

    for (const att of attachments) {
      const chip = document.createElement('span');
      chip.className = 'attachment-chip';
      const sizeStr = att.charCount ? ` · ${formatCharCount(att.charCount)}` : '';
      chip.innerHTML = `
        <span>${escapeHtml(att.label)}${escapeHtml(sizeStr)}</span>
        <button class="attachment-remove" data-remove-id="${escapeHtml(att.id)}" title="Remove">×</button>
      `;
      attachmentsList.appendChild(chip);
    }

    if (totalChars > 0) {
      contextBudget.textContent = `${formatCharCount(totalChars)} chars`;
      contextBudget.classList.remove('hidden');
    } else {
      contextBudget.textContent = '';
      contextBudget.classList.add('hidden');
    }

    updateSendButtonState();
  }

  function updateBridgeState(state) {
    if (state.clientConnected && state.activeTabUrl) {
      statusDot.className = 'status-dot connected';
      statusLabel.textContent = 'Connected';
      statusSub.textContent = 'gemini.google.com';
      statusPill.title = state.activeTabUrl;
    } else if (state.clientConnected) {
      statusDot.className = 'status-dot partial';
      statusLabel.textContent = 'Extension Ready';
      statusSub.textContent = 'Open gemini.google.com';
      statusPill.title = 'Open gemini.google.com in Chrome/Edge';
    } else {
      statusDot.className = 'status-dot disconnected';
      statusLabel.textContent = 'Disconnected';
      statusSub.textContent = state.wsUrl;
      statusPill.title = `Listening on ${state.wsUrl}`;
    }

    showError(state.error || '');
  }

  function submitPrompt() {
    const text = promptInput.value;
    if (!text.trim() && attachmentCount === 0) {
      return;
    }
    showError('');
    setContextMenuOpen(false);
    setModeMenuOpen(false);
    setMcpMenuOpen(false);
    vscode.postMessage({ type: 'sendPrompt', text });
    promptInput.value = '';
    autoResizeTextarea();
    updateSendButtonState();
  }

  sendBtn.addEventListener('click', submitPrompt);

  promptInput.addEventListener('input', () => {
    autoResizeTextarea();
    updateSendButtonState();
  });

  promptInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (!e.shiftKey || e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      submitPrompt();
    }
  });

  function setMcpMenuOpen(open) {
    if (open) {
      setContextMenuOpen(false);
      setModeMenuOpen(false);
    }
    mcpMenu.classList.toggle('hidden', !open);
    mcpMenuBtn.classList.toggle('is-active', open);
    mcpMenuBtn.setAttribute('aria-expanded', String(open));
  }

  function renderMcpServers(servers) {
    const list = Array.isArray(servers) ? servers : [];
    const connectedServers = list.filter((s) => s.enabled && s.status === 'connected');
    const totalTools = connectedServers.reduce((sum, s) => sum + (s.toolCount || 0), 0);

    if (connectedServers.length > 0) {
      mcpBadge.textContent = String(totalTools);
      mcpBadge.classList.remove('hidden');
      mcpMenuBtn.classList.add('has-active-mcp');
      mcpMenuBtn.title = connectedServers.length + ' MCP server(s) connected (' + totalTools + ' tools)';
    } else {
      mcpBadge.textContent = '0';
      mcpBadge.classList.add('hidden');
      mcpMenuBtn.classList.remove('has-active-mcp');
      mcpMenuBtn.title = 'Attach & manage MCP tool servers';
    }

    if (list.length === 0) {
      mcpServersList.innerHTML =
        '<div class="mcp-empty">No MCP servers configured. Add Playwright MCP below or create <code>.mcp.json</code> in your workspace.</div>';
      return;
    }

    mcpServersList.innerHTML = list
      .map((s) => {
        const statusText =
          s.status === 'connected'
            ? s.transport + ' · ' + (s.toolCount || 0) + ' tools'
            : s.status === 'connecting'
            ? s.transport + ' · connecting...'
            : s.status === 'error'
            ? s.transport + ' · error'
            : s.enabled
            ? s.transport + ' · disconnected'
            : s.transport + ' · off';
        const retryBtn =
          s.enabled && (s.status === 'error' || s.status === 'disconnected')
            ? '<button class="mcp-ctrl-btn" data-mcp-reconnect="' + escapeHtml(s.name) + '">Retry</button>'
            : '';
        const toggleClass = s.enabled ? 'mcp-ctrl-btn is-on' : 'mcp-ctrl-btn';
        const toggleLabel = s.enabled ? 'On' : 'Off';
        const errHtml = s.error
          ? '<div class="mcp-server-error">' + escapeHtml(s.error) + '</div>'
          : '';
        return (
          '<div class="mcp-server-row">' +
          '<div class="mcp-server-top">' +
          '<div class="mcp-server-title-wrap">' +
          '<span class="mcp-server-dot ' + escapeHtml(s.status) + '"></span>' +
          '<span class="mcp-server-name" title="' + escapeHtml(s.name) + '">' + escapeHtml(s.name) + '</span>' +
          '</div>' +
          '<div class="mcp-server-controls">' +
          retryBtn +
          '<button class="' + toggleClass + '" data-mcp-toggle="' + escapeHtml(s.name) + '" data-mcp-next="' + String(!s.enabled) + '">' + toggleLabel + '</button>' +
          '</div>' +
          '</div>' +
          '<div class="mcp-server-meta">' + escapeHtml(statusText) + '</div>' +
          errHtml +
          '</div>'
        );
      })
      .join('');
  }

  function setModeMenuOpen(open) {
    if (open) {
      setContextMenuOpen(false);
      mcpMenu.classList.add('hidden');
      mcpMenuBtn.classList.remove('is-active');
      mcpMenuBtn.setAttribute('aria-expanded', 'false');
    }
    modeMenu.classList.toggle('hidden', !open);
    modeMenuBtn.classList.toggle('is-active', open);
    modeMenuBtn.setAttribute('aria-expanded', String(open));
  }

  function updateAgentModeUI(mode) {
    if (!AGENT_MODE_LABELS[mode]) {
      return;
    }
    agentModeLabel.textContent = AGENT_MODE_LABELS[mode];
    modeMenu.querySelectorAll('.mode-menu-item').forEach((btn) => {
      const isSelected = btn.getAttribute('data-mode') === mode;
      btn.classList.toggle('is-selected', isSelected);
      btn.setAttribute('aria-checked', String(isSelected));
    });
  }

  attachMenuBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const willOpen = contextMenu.classList.contains('hidden');
    if (willOpen) {
      setModeMenuOpen(false);
      setMcpMenuOpen(false);
    }
    setContextMenuOpen(willOpen);
  });

  mcpMenuBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    setMcpMenuOpen(mcpMenu.classList.contains('hidden'));
  });

  modeMenuBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    setModeMenuOpen(modeMenu.classList.contains('hidden'));
  });

  mcpReloadBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    vscode.postMessage({ type: 'reloadMcpServers' });
  });

  mcpConfigBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    setMcpMenuOpen(false);
    vscode.postMessage({ type: 'openMcpConfig' });
  });

  mcpAddPlaywrightBtn.addEventListener('click', () => {
    setMcpMenuOpen(false);
    vscode.postMessage({ type: 'addMcpPreset', preset: 'playwright' });
  });

  mcpAddCustomBtn.addEventListener('click', () => {
    setMcpMenuOpen(false);
    vscode.postMessage({ type: 'addMcpServer' });
  });

  mcpServersList.addEventListener('click', (e) => {
    const target = e.target;
    if (!(target instanceof HTMLElement)) return;
    if (target.dataset.mcpToggle) {
      vscode.postMessage({
        type: 'toggleMcpServer',
        serverName: target.dataset.mcpToggle,
        enabled: target.dataset.mcpNext === 'true',
      });
      return;
    }
    if (target.dataset.mcpReconnect) {
      vscode.postMessage({
        type: 'reconnectMcpServer',
        serverName: target.dataset.mcpReconnect,
      });
    }
  });

  document.addEventListener('click', (e) => {
    if (!contextMenu.classList.contains('hidden') && !contextMenu.contains(e.target)) {
      setContextMenuOpen(false);
    }
    if (!modeMenu.classList.contains('hidden') && !modeMenu.contains(e.target)) {
      setModeMenuOpen(false);
    }
    if (!mcpMenu.classList.contains('hidden') && !mcpMenu.contains(e.target)) {
      setMcpMenuOpen(false);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      setContextMenuOpen(false);
      setModeMenuOpen(false);
      setMcpMenuOpen(false);
    }
  });

  contextMenu.querySelectorAll('.context-menu-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      const kind = btn.getAttribute('data-attach');
      setContextMenuOpen(false);
      vscode.postMessage({ type: 'attachContext', kind });
      promptInput.focus();
    });
  });

  modeMenu.querySelectorAll('.mode-menu-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.getAttribute('data-mode');
      updateAgentModeUI(mode);
      setModeMenuOpen(false);
      vscode.postMessage({ type: 'setAgentMode', agentMode: mode });
      promptInput.focus();
    });
  });

  dismissErrorBtn.addEventListener('click', () => showError(''));
  scrollBottomBtn.addEventListener('click', scrollToBottom);
  chatMessages.addEventListener('scroll', updateScrollButton);

  copyTokenBtn.addEventListener('click', () => {
    vscode.postMessage({ type: 'copyToken' });
  });

  clearChatBtn.addEventListener('click', () => {
    assistantBubbles.clear();
    approvalCards.clear();
    codeBlockRegistry.clear();
    renderEmptyState();
    vscode.postMessage({ type: 'clearChat' });
  });

  attachmentsList.addEventListener('click', (e) => {
    const target = e.target;
    if (target instanceof HTMLElement && target.dataset.removeId) {
      vscode.postMessage({
        type: 'removeAttachment',
        attachmentId: target.dataset.removeId,
      });
    }
  });

  chatMessages.addEventListener('click', (e) => {
    const target = e.target;
    if (!(target instanceof HTMLElement)) {
      return;
    }

    const quickBtn = target.closest('.quick-prompt-btn');
    if (quickBtn instanceof HTMLElement) {
      const attach = quickBtn.dataset.quickAttach;
      const prompt = quickBtn.dataset.quickPrompt || '';
      if (attach) {
        vscode.postMessage({ type: 'attachContext', kind: attach });
      }
      promptInput.value = prompt;
      autoResizeTextarea();
      updateSendButtonState();
      promptInput.focus();
      return;
    }

    const toolToggle = target.closest('.tool-card-toggle');
    if (toolToggle instanceof HTMLElement) {
      toolToggle.closest('.tool-card')?.classList.toggle('collapsed');
      return;
    }

    if (target.dataset.previewApproval && target.dataset.previewIndex !== undefined) {
      vscode.postMessage({
        type: 'previewPendingMutation',
        approvalId: target.dataset.previewApproval,
        requestIndex: Number(target.dataset.previewIndex),
      });
      return;
    }

    if (target.dataset.approveId) {
      vscode.postMessage({ type: 'approveToolCall', approvalId: target.dataset.approveId });
      return;
    }

    if (target.dataset.denyId) {
      vscode.postMessage({ type: 'denyToolCall', approvalId: target.dataset.denyId });
      return;
    }

    const action = target.dataset.action;
    const blockId = target.dataset.blockId;
    if (!action || !blockId) {
      return;
    }

    const entry = codeBlockRegistry.get(blockId);
    if (!entry) {
      return;
    }

    if (action === 'copy') {
      vscode.postMessage({ type: 'copyCode', code: entry.code });
    } else if (action === 'insert') {
      vscode.postMessage({ type: 'insertCode', code: entry.code });
    } else if (action === 'diff') {
      vscode.postMessage({
        type: 'previewDiff',
        code: entry.code,
        language: entry.language,
      });
    }
  });

  window.addEventListener('message', (event) => {
    const msg = event.data;
    switch (msg.type) {
      case 'bridgeState':
        updateBridgeState(msg.state);
        break;
      case 'agentModeUpdated':
        if (msg.mode) {
          updateAgentModeUI(msg.mode);
        }
        break;
      case 'mcpStateUpdated':
        renderMcpServers(msg.servers || []);
        break;
      case 'attachmentsUpdated':
        renderAttachments(msg.attachments || [], msg.totalChars || 0);
        break;
      case 'promptDispatched':
        appendUserAndAssistantBubbles(msg.id, msg.displayText, msg.contextSummary);
        break;
      case 'toolActivityDispatched':
        appendToolActivity(msg.id, msg.round, msg.maxRounds, msg.summaries || []);
        break;
      case 'toolApprovalRequest':
        appendApprovalCard(
          msg.approvalId,
          msg.round,
          msg.maxRounds,
          Boolean(msg.hasWrites),
          Boolean(msg.hasMcp),
          msg.items || []
        );
        break;
      case 'toolApprovalResolved':
        resolveApprovalCard(msg.approvalId, msg.status);
        break;
      case 'streamChunk':
        updateAssistantBubble(msg.id, msg.text, false);
        break;
      case 'streamDone':
        updateAssistantBubble(msg.id, msg.text, true);
        break;
      case 'error':
        showError(msg.message);
        break;
      case 'focusInput':
        promptInput.focus();
        break;
      default:
        break;
    }
  });

  renderEmptyState();
  autoResizeTextarea();
  updateSendButtonState();
  vscode.postMessage({ type: 'ready' });
})();
