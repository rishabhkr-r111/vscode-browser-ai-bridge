(function () {
  let activeObserver = null;
  let activeSettleTimer = null;
  let activeDebounceTimer = null;
  let activeSafetyTimer = null;
  let activePollInterval = null;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function isVisible(el) {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function queryFirstVisible(selectorList, root = document) {
    if (!selectorList) return null;
    try {
      const matches = Array.from(root.querySelectorAll(selectorList));
      return matches.find((el) => isVisible(el)) || matches[0] || null;
    } catch {
      return null;
    }
  }

  async function waitForElement(selectorList, timeoutMs = 4000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const el = queryFirstVisible(selectorList);
      if (el) return el;
      await sleep(100);
    }
    return null;
  }

  function cleanupStreamingHooks() {
    if (activeObserver) {
      activeObserver.disconnect();
      activeObserver = null;
    }
    if (activeSettleTimer) {
      clearTimeout(activeSettleTimer);
      activeSettleTimer = null;
    }
    if (activeDebounceTimer) {
      clearTimeout(activeDebounceTimer);
      activeDebounceTimer = null;
    }
    if (activeSafetyTimer) {
      clearTimeout(activeSafetyTimer);
      activeSafetyTimer = null;
    }
    if (activePollInterval) {
      clearInterval(activePollInterval);
      activePollInterval = null;
    }
  }

  function compactText(str) {
    return (str || '').replace(/\s+/g, '');
  }

  function isTextFullyInserted(inputEl, expectedText) {
    const expectedCompact = compactText(expectedText);
    if (!expectedCompact) return true;

    const rawActual =
      inputEl.tagName === 'TEXTAREA' || inputEl.tagName === 'INPUT'
        ? inputEl.value
        : inputEl.innerText || inputEl.textContent || '';
    const actualCompact = compactText(rawActual);

    if (actualCompact.length < expectedCompact.length * 0.85) {
      return false;
    }

    const tailLen = Math.min(24, expectedCompact.length);
    const expectedTail = expectedCompact.slice(-tailLen);
    return actualCompact.includes(expectedTail);
  }

  function clearContentEditable(inputEl) {
    inputEl.focus();
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(inputEl);
    selection.removeAllRanges();
    selection.addRange(range);
    try {
      document.execCommand('delete', false);
    } catch {
      inputEl.innerHTML = '';
    }
  }

  function placeCaretAtEnd(inputEl) {
    try {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(inputEl);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
    } catch {
      // Ignore selection errors
    }
  }

  async function injectQuillParagraphs(inputEl, normalizedText) {
    inputEl.focus();
    inputEl.classList.remove('ql-blank');

    const frag = document.createDocumentFragment();
    const lines = normalizedText.split('\n');
    for (const line of lines) {
      const p = document.createElement('p');
      if (line.length === 0) {
        p.appendChild(document.createElement('br'));
      } else {
        p.textContent = line;
      }
      frag.appendChild(p);
    }

    inputEl.replaceChildren(frag);
    placeCaretAtEnd(inputEl);

    inputEl.dispatchEvent(
      new InputEvent('input', {
        bubbles: true,
        inputType: 'insertFromPaste',
        data: null,
      })
    );
    inputEl.dispatchEvent(new Event('change', { bubbles: true }));

    await sleep(160);
    return isTextFullyInserted(inputEl, normalizedText);
  }

  async function injectViaSyntheticPaste(inputEl, normalizedText) {
    clearContentEditable(inputEl);
    await sleep(40);

    try {
      const dt = new DataTransfer();
      dt.setData('text/plain', normalizedText);
      const pasteEvent = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      });
      inputEl.dispatchEvent(pasteEvent);
    } catch {
      return false;
    }

    await sleep(160);
    if (isTextFullyInserted(inputEl, normalizedText)) {
      inputEl.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          inputType: 'insertFromPaste',
          data: null,
        })
      );
      return true;
    }
    return false;
  }

  async function injectLineByLine(inputEl, normalizedText) {
    clearContentEditable(inputEl);
    await sleep(40);

    const lines = normalizedText.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].length > 0) {
        document.execCommand('insertText', false, lines[i]);
      }
      if (i < lines.length - 1) {
        document.execCommand('insertLineBreak', false);
      }
    }

    inputEl.dispatchEvent(
      new InputEvent('input', {
        bubbles: true,
        inputType: 'insertText',
        data: null,
      })
    );
    await sleep(120);
    return isTextFullyInserted(inputEl, normalizedText);
  }

  async function injectTextIntoInput(inputEl, rawText) {
    const normalizedText = (rawText || '').replace(/\r\n/g, '\n');
    inputEl.focus();
    await sleep(40);

    if (inputEl.tagName === 'TEXTAREA' || inputEl.tagName === 'INPUT') {
      const proto = Object.getPrototypeOf(inputEl);
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) {
        setter.call(inputEl, normalizedText);
      } else {
        inputEl.value = normalizedText;
      }
      inputEl.dispatchEvent(new Event('input', { bubbles: true }));
      inputEl.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(80);
      return isTextFullyInserted(inputEl, normalizedText);
    }

    if (await injectQuillParagraphs(inputEl, normalizedText)) {
      return true;
    }
    if (await injectViaSyntheticPaste(inputEl, normalizedText)) {
      return true;
    }
    return await injectLineByLine(inputEl, normalizedText);
  }

  function isStopButtonElement(el) {
    if (!el) return false;
    const aria = (el.getAttribute('aria-label') || '').toLowerCase();
    const title = (el.getAttribute('title') || '').toLowerCase();
    return (
      el.classList.contains('stop') ||
      el.classList.contains('stop-button') ||
      aria.includes('stop') ||
      title.includes('stop')
    );
  }

  async function waitForNotStreaming(selectors, timeoutMs = 8000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (!isStopIndicatorVisible(selectors)) {
        return true;
      }
      await sleep(150);
    }
    return !isStopIndicatorVisible(selectors);
  }

  async function waitForEnabledSendButton(selectorList, timeoutMs = 3000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      let matches = [];
      try {
        matches = Array.from(document.querySelectorAll(selectorList));
      } catch {
        matches = [];
      }
      const btn = matches.find((el) => {
        if (!isVisible(el) || isStopButtonElement(el)) return false;
        const disabled =
          el.disabled ||
          el.getAttribute('aria-disabled') === 'true' ||
          el.classList.contains('disabled');
        return !disabled;
      });
      if (btn) {
        return btn;
      }
      await sleep(60);
    }
    return null;
  }

  function extractCodeBlockMarkdown(node) {
    const codeEl = node.querySelector('pre code') || node.querySelector('code');
    if (!codeEl) {
      return '';
    }

    let lang = '';
    const langClass = Array.from(codeEl.classList).find((c) => c.startsWith('language-'));
    if (langClass) {
      lang = langClass.replace('language-', '');
    }

    if (!lang) {
      const headerSpan = node.querySelector(
        '.code-block-decoration span, .code-header span, [data-lang]'
      );
      if (headerSpan) {
        lang = (headerSpan.getAttribute('data-lang') || headerSpan.textContent || '')
          .trim()
          .toLowerCase()
          .split(/\s+/)[0];
      }
    }

    if (lang === 'copy' || lang === 'code') {
      lang = '';
    }

    const rawCode = (codeEl.textContent || '').replace(/\n$/, '');
    const fence = rawCode.includes('```') ? '````' : '```';
    return `\n\n${fence}${lang}\n${rawCode}\n${fence}\n\n`;
  }

  function domToMarkdown(node) {
    if (!node) return '';

    if (node.nodeType === Node.TEXT_NODE) {
      return node.nodeValue || '';
    }

    if (node.nodeType !== Node.ELEMENT_NODE) {
      return '';
    }

    const tag = node.tagName.toLowerCase();

    if (
      tag === 'button' ||
      tag === 'svg' ||
      tag === 'style' ||
      tag === 'script' ||
      node.classList.contains('code-block-decoration') ||
      node.getAttribute('aria-hidden') === 'true'
    ) {
      return '';
    }

    if (tag === 'code-block' || (tag === 'pre' && !node.closest('code-block'))) {
      return extractCodeBlockMarkdown(node);
    }

    const childrenMd = Array.from(node.childNodes).map(domToMarkdown).join('');

    switch (tag) {
      case 'h1':
        return `\n\n# ${childrenMd.trim()}\n\n`;
      case 'h2':
        return `\n\n## ${childrenMd.trim()}\n\n`;
      case 'h3':
        return `\n\n### ${childrenMd.trim()}\n\n`;
      case 'h4':
        return `\n\n#### ${childrenMd.trim()}\n\n`;
      case 'p':
        return `\n\n${childrenMd.trim()}\n\n`;
      case 'br':
        return '\n';
      case 'hr':
        return '\n\n---\n\n';
      case 'strong':
      case 'b':
        return childrenMd.trim() ? `**${childrenMd.trim()}**` : '';
      case 'em':
      case 'i':
        return childrenMd.trim() ? `*${childrenMd.trim()}*` : '';
      case 'code':
        return `\`${(node.textContent || '').trim()}\``;
      case 'a': {
        const href = node.getAttribute('href');
        const label = childrenMd.trim() || href || '';
        return href ? `[${label}](${href})` : label;
      }
      case 'blockquote':
        return `\n\n${childrenMd
          .trim()
          .split('\n')
          .map((l) => `> ${l}`)
          .join('\n')}\n\n`;
      case 'ul': {
        const items = Array.from(node.children)
          .filter((el) => el.tagName.toLowerCase() === 'li')
          .map((li) => `- ${domToMarkdown(li).trim()}`);
        return `\n\n${items.join('\n')}\n\n`;
      }
      case 'ol': {
        const items = Array.from(node.children)
          .filter((el) => el.tagName.toLowerCase() === 'li')
          .map((li, i) => `${i + 1}. ${domToMarkdown(li).trim()}`);
        return `\n\n${items.join('\n')}\n\n`;
      }
      case 'li':
        return childrenMd;
      default:
        return childrenMd;
    }
  }

  function extractCleanMarkdown(element) {
    const md = domToMarkdown(element);
    return md
      .replace(/\r\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function isStopIndicatorVisible(selectors) {
    const stopEl = queryFirstVisible(selectors.stopButton);
    return Boolean(stopEl && isVisible(stopEl));
  }

  function getResponseNodes(selectors) {
    try {
      const raw = Array.from(document.querySelectorAll(selectors.responseItem));
      // Deduplicate nested matches if custom selectors overlap parent and child elements
      return raw.filter((el) => !raw.some((other) => other !== el && other.contains(el)));
    } catch {
      return [];
    }
  }

  function getResponseContentElement(node) {
    if (!node) return null;
    return (
      node.querySelector('message-content .markdown') ||
      node.querySelector('.model-response-text') ||
      node.querySelector('.markdown') ||
      node.querySelector('message-content') ||
      node
    );
  }

  function hasUnclosedToolJson(text) {
    if (!text || !text.includes('bridge_tool_call')) return false;

    // Check for an unclosed markdown code fence containing bridge_tool_call
    const fenceMatches = text.match(/`{3,}/g);
    if (fenceMatches && fenceMatches.length % 2 === 1) {
      return true;
    }

    // Inspect the last occurrence of bridge_tool_call and verify its enclosing JSON object is closed
    const lastKeyIdx = text.lastIndexOf('bridge_tool_call');
    const start = text.lastIndexOf('{', lastKeyIdx);
    if (start === -1) return false;

    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) return false;
      }
    }
    return depth > 0;
  }

  function observeResponseStream(promptId, selectors, previousCount) {
    cleanupStreamingHooks();

    const container = queryFirstVisible(selectors.responseContainer) || document.body;
    let lastSentText = '';
    let latestText = '';
    let sawStopButton = false;
    let finished = false;

    const finalize = (finalText) => {
      if (finished) return;
      finished = true;
      cleanupStreamingHooks();

      chrome.runtime.sendMessage({
        type: 'stream_done',
        id: promptId,
        text:
          finalText ||
          latestText ||
          '(Empty response captured — check DOM selectors in extension popup.)',
        done: true,
      });
    };

    const getSettleDelay = () => {
      if (hasUnclosedToolJson(latestText)) return 5000;
      return sawStopButton ? 650 : 2600;
    };

    const scheduleFinalize = (delayMs) => {
      if (activeSettleTimer || finished) return;
      activeSettleTimer = setTimeout(() => {
        activeSettleTimer = null;
        if (finished) return;

        if (isStopIndicatorVisible(selectors)) {
          sawStopButton = true;
          return;
        }

        const currentNodes = getResponseNodes(selectors);
        const finalNode =
          currentNodes.length > previousCount ? currentNodes[currentNodes.length - 1] : null;
        const finalContentEl = getResponseContentElement(finalNode);
        const finalText = finalContentEl ? extractCleanMarkdown(finalContentEl) : latestText;

        if (finalText && finalText !== latestText) {
          latestText = finalText;
          scheduleFinalize(getSettleDelay());
          return;
        }

        finalize(finalText || latestText);
      }, delayMs);
    };

    const evaluateState = () => {
      if (finished) return;

      const stopVisible = isStopIndicatorVisible(selectors);
      if (stopVisible) {
        sawStopButton = true;
        if (activeSettleTimer) {
          clearTimeout(activeSettleTimer);
          activeSettleTimer = null;
        }
      }

      const nodes = getResponseNodes(selectors);
      const targetNode = nodes.length > previousCount ? nodes[nodes.length - 1] : null;

      let contentChanged = false;
      if (targetNode) {
        const contentEl = getResponseContentElement(targetNode);
        const extracted = contentEl ? extractCleanMarkdown(contentEl) : '';
        if (extracted && extracted !== latestText) {
          latestText = extracted;
          contentChanged = true;
        }
      }

      if (latestText && latestText !== lastSentText && !activeDebounceTimer) {
        activeDebounceTimer = setTimeout(() => {
          activeDebounceTimer = null;
          if (!finished && latestText && latestText !== lastSentText) {
            lastSentText = latestText;
            chrome.runtime.sendMessage({
              type: 'stream_chunk',
              id: promptId,
              text: latestText,
              done: false,
            });
          }
        }, 200);
      }

      if (stopVisible) {
        return;
      }

      if (contentChanged && activeSettleTimer) {
        clearTimeout(activeSettleTimer);
        activeSettleTimer = null;
      }

      if (latestText) {
        scheduleFinalize(getSettleDelay());
      }
    };

    activeObserver = new MutationObserver(() => {
      evaluateState();
    });

    activeObserver.observe(container, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
    });

    activePollInterval = setInterval(() => {
      evaluateState();
    }, 400);

    activeSafetyTimer = setTimeout(() => {
      finalize(latestText);
    }, 180000);
  }

  async function handleInjectPrompt(promptMsg) {
    const selectors = await loadEffectiveSelectors();
    const inputEl = await waitForElement(selectors.promptInput, 4000);

    if (!inputEl) {
      const err =
        'Could not locate Gemini prompt input box. Update "Prompt Input" selector in the extension popup.';
      chrome.runtime.sendMessage({ type: 'content_error', error: err });
      chrome.runtime.sendMessage({
        type: 'stream_done',
        id: promptMsg.id,
        text: `Error: ${err}`,
        done: true,
      });
      return;
    }

    await waitForNotStreaming(selectors, 8000);
    const previousCount = getResponseNodes(selectors).length;
    const promptText = promptMsg.text || '';

    const ok = await injectTextIntoInput(inputEl, promptText);
    await sleep(120);

    if (!ok || !isTextFullyInserted(inputEl, promptText)) {
      const actualLen = (inputEl.innerText || inputEl.textContent || '').trim().length;
      const err = `Prompt injection was truncated by the page editor (${actualLen} of ${promptText.length} chars inserted). Aborted send — check the "Prompt Input" selector in the extension popup.`;
      chrome.runtime.sendMessage({ type: 'content_error', error: err });
      chrome.runtime.sendMessage({
        type: 'stream_done',
        id: promptMsg.id,
        text: `Error: ${err}`,
        done: true,
      });
      return;
    }

    const sendBtn = await waitForEnabledSendButton(selectors.sendButton, 3000);
    if (sendBtn) {
      sendBtn.click();
    } else {
      inputEl.focus();
      inputEl.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          code: 'Enter',
          keyCode: 13,
          which: 13,
          bubbles: true,
        })
      );
      await sleep(300);
      const stillHasFullText = isTextFullyInserted(inputEl, promptText);
      if (stillHasFullText && !isStopIndicatorVisible(selectors)) {
        const err =
          'Could not submit prompt: Send button remained disabled or unavailable (Gemini may still be busy).';
        chrome.runtime.sendMessage({ type: 'content_error', error: err });
        chrome.runtime.sendMessage({
          type: 'stream_done',
          id: promptMsg.id,
          text: `Error: ${err}`,
          done: true,
        });
        return;
      }
    }

    observeResponseStream(promptMsg.id, selectors, previousCount);
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message.type === 'inject_prompt' && message.payload) {
      handleInjectPrompt(message.payload)
        .then(() => sendResponse({ ok: true }))
        .catch((err) => {
          chrome.runtime.sendMessage({
            type: 'content_error',
            error: err.message || String(err),
          });
          sendResponse({ ok: false, error: err.message });
        });
      return true;
    }
    return false;
  });
})();
