(function () {
  const vscode = acquireVsCodeApi();

  const statusDot = document.getElementById('statusDot');
  const statusLabel = document.getElementById('statusLabel');
  const statusSub = document.getElementById('statusSub');
  const errorBanner = document.getElementById('errorBanner');
  const chatMessages = document.getElementById('chatMessages');
  const attachmentsList = document.getElementById('attachmentsList');
  const contextBudget = document.getElementById('contextBudget');
  const agentModeSelect = document.getElementById('agentModeSelect');
  const promptInput = document.getElementById('promptInput');
  const sendBtn = document.getElementById('sendBtn');
  const copyTokenBtn = document.getElementById('copyTokenBtn');
  const clearChatBtn = document.getElementById('clearChatBtn');

  const assistantBubbles = new Map();
  const approvalCards = new Map();
  const codeBlockRegistry = new Map();
  let codeBlockSeq = 0;

  function showError(msg) {
    if (!msg) {
      errorBanner.classList.add('hidden');
      errorBanner.textContent = '';
      return;
    }
    errorBanner.textContent = msg;
    errorBanner.classList.remove('hidden');
  }

  function clearEmptyState() {
    const empty = chatMessages.querySelector('.empty-state');
    if (empty) {
      empty.remove();
    }
  }

  function escapeHtml(str) {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatCharCount(n) {
    if (!n || n <= 0) return '';
    if (n >= 1000) {
      return `~${(n / 1000).toFixed(1)}k chars`;
    }
    return `${n} chars`;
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
      return '<p><em>Waiting for response...</em></p>';
    }

    const fenceRegex = /```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g;
    const segments = [];
    let lastIdx = 0;
    let match;

    while ((match = fenceRegex.exec(markdownText)) !== null) {
      if (match.index > lastIdx) {
        segments.push({ type: 'text', content: markdownText.slice(lastIdx, match.index) });
      }
      segments.push({
        type: 'code',
        lang: match[1] || 'text',
        content: match[2].replace(/\n$/, ''),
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
                  <button class="code-action-btn" data-action="insert" data-block-id="${blockId}">Insert at Cursor</button>
                  <button class="code-action-btn" data-action="diff" data-block-id="${blockId}">Preview Diff</button>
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
          if (inUl) {
            out.push('</ul>');
            inUl = false;
          }
          if (inOl) {
            out.push('</ol>');
            inOl = false;
          }
        };

        for (const rawLine of lines) {
          const line = rawLine.trimEnd();
          if (!line.trim()) {
            closeLists();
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
            if (inOl) {
              out.push('</ol>');
              inOl = false;
            }
            if (!inUl) {
              out.push('<ul>');
              inUl = true;
            }
            out.push(`<li>${renderInlineMarkdown(ulMatch[1])}</li>`);
            continue;
          }

          const olMatch = line.match(/^\s*\d+\.\s+(.*)$/);
          if (olMatch) {
            if (inUl) {
              out.push('</ul>');
              inUl = false;
            }
            if (!inOl) {
              out.push('<ol>');
              inOl = true;
            }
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
        <span>Gemini (Browser)</span>
        <span class="streaming-badge">Streaming...</span>
      </div>
      <div class="message-body"><p><em>${escapeHtml(initialText)}</em></p></div>
    `;
    chatMessages.appendChild(assistantEl);
    assistantBubbles.set(id, assistantEl);
    chatMessages.scrollTop = chatMessages.scrollHeight;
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
      <div class="message-meta"><span>You</span></div>
      ${tagsHtml}
      <div class="message-body"><p>${escapeHtml(displayText).replace(/\n/g, '<br />')}</p></div>
    `;
    chatMessages.appendChild(userEl);
    appendAssistantBubble(id, 'Sending prompt to browser tab...');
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
      <div class="message-meta">
        <span>Workspace Agent Actions (Round ${round}/${maxRounds})</span>
      </div>
      <ul class="tool-list">${listHtml}</ul>
    `;
    chatMessages.appendChild(card);
    appendAssistantBubble(id, 'Sent tool results back to Gemini, waiting for reply...');
  }

  function appendApprovalCard(approvalId, round, maxRounds, hasWrites, items) {
    clearEmptyState();

    const card = document.createElement('div');
    card.className = 'message approval-card';
    const itemsHtml = items
      .map((item) => {
        const diffBtn = item.canDiff
          ? `<button class="inline-diff-btn" data-preview-approval="${escapeHtml(
              approvalId
            )}" data-preview-index="${item.index}">Diff</button>`
          : '';
        return `<li class="approval-item"><span>${escapeHtml(item.description)}</span>${diffBtn}</li>`;
      })
      .join('');

    const title = hasWrites
      ? `Gemini wants to modify files (Round ${round}/${maxRounds})`
      : `Gemini requested workspace read (Round ${round}/${maxRounds})`;
    const approveLabel = hasWrites ? 'Approve & Apply Changes' : 'Approve & Send Files';

    card.innerHTML = `
      <div class="message-meta">
        <span>${escapeHtml(title)}</span>
      </div>
      <ul class="tool-list">${itemsHtml}</ul>
      <div class="approval-actions">
        <button class="send-btn" data-approve-id="${escapeHtml(approvalId)}">${approveLabel}</button>
        <button class="icon-btn" data-deny-id="${escapeHtml(approvalId)}">Deny</button>
      </div>
    `;
    chatMessages.appendChild(card);
    approvalCards.set(approvalId, card);
    chatMessages.scrollTop = chatMessages.scrollHeight;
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
      chatMessages.scrollTop = chatMessages.scrollHeight;
    }
  }

  function renderAttachments(attachments, totalChars) {
    attachmentsList.innerHTML = '';
    for (const att of attachments) {
      const chip = document.createElement('span');
      chip.className = 'attachment-chip';
      const sizeStr = att.charCount ? ` (${formatCharCount(att.charCount)})` : '';
      chip.innerHTML = `
        <span>${escapeHtml(att.label)}${escapeHtml(sizeStr)}</span>
        <button class="attachment-remove" data-remove-id="${escapeHtml(att.id)}" title="Remove">×</button>
      `;
      attachmentsList.appendChild(chip);
    }

    if (totalChars > 0) {
      contextBudget.textContent = `Attached: ${formatCharCount(totalChars)}`;
      contextBudget.classList.remove('hidden');
    } else {
      contextBudget.textContent = '';
      contextBudget.classList.add('hidden');
    }
  }

  function updateBridgeState(state) {
    if (state.clientConnected && state.activeTabUrl) {
      statusDot.className = 'status-dot connected';
      statusLabel.textContent = 'Connected';
      statusSub.textContent = state.activeTabUrl;
    } else if (state.clientConnected) {
      statusDot.className = 'status-dot partial';
      statusLabel.textContent = 'Extension Connected';
      statusSub.textContent = 'Open gemini.google.com in Chrome/Edge';
    } else {
      statusDot.className = 'status-dot disconnected';
      statusLabel.textContent = 'Disconnected';
      statusSub.textContent = `Listening on ${state.wsUrl}`;
    }

    showError(state.error || '');
  }

  function submitPrompt() {
    const text = promptInput.value;
    if (!text.trim() && attachmentsList.children.length === 0) {
      return;
    }
    showError('');
    vscode.postMessage({ type: 'sendPrompt', text });
    promptInput.value = '';
  }

  sendBtn.addEventListener('click', submitPrompt);

  promptInput.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      submitPrompt();
    }
  });

  agentModeSelect.addEventListener('change', () => {
    vscode.postMessage({
      type: 'setAgentMode',
      agentMode: agentModeSelect.value,
    });
  });

  copyTokenBtn.addEventListener('click', () => {
    vscode.postMessage({ type: 'copyToken' });
  });

  clearChatBtn.addEventListener('click', () => {
    chatMessages.innerHTML = `
      <div class="empty-state">
        <p><strong>Chat cleared.</strong></p>
      </div>
    `;
    assistantBubbles.clear();
    approvalCards.clear();
    codeBlockRegistry.clear();
    vscode.postMessage({ type: 'clearChat' });
  });

  document.querySelectorAll('.chip-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const kind = btn.getAttribute('data-attach');
      vscode.postMessage({ type: 'attachContext', kind });
    });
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
          agentModeSelect.value = msg.mode;
        }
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
        appendApprovalCard(msg.approvalId, msg.round, msg.maxRounds, Boolean(msg.hasWrites), msg.items || []);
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

  vscode.postMessage({ type: 'ready' });
})();
