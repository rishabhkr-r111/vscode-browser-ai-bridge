/**
 * Single source of truth for gemini.google.com DOM selectors.
 * Each key accepts a comma-separated CSS selector list (fallback order).
 * Values can be overridden at runtime via the extension popup (stored in chrome.storage.local).
 */
const DEFAULT_GEMINI_SELECTORS = Object.freeze({
  promptInput: [
    'rich-textarea .ql-editor[contenteditable="true"]',
    'div.ql-editor[contenteditable="true"]',
    'div[contenteditable="true"][role="textbox"]',
    'textarea[aria-label*="prompt" i]'
  ].join(', '),

  sendButton: [
    'button.send-button',
    'button[aria-label="Send message"]',
    'button[aria-label*="Send" i]',
    'button[data-test-id="send-button"]'
  ].join(', '),

  responseContainer: [
    'infinite-scroller.chat-history',
    'main .chat-history',
    'main'
  ].join(', '),

  responseItem: [
    'model-response message-content .markdown',
    'model-response .model-response-text',
    'model-response message-content',
    'response-container .markdown'
  ].join(', '),

  stopButton: [
    'button[aria-label="Stop response"]',
    'button[aria-label*="Stop" i]',
    'button.send-button.stop',
    'button.stop-button',
    'mat-icon[fonticon="stop"]',
    '.stop-icon'
  ].join(', ')
});

async function loadEffectiveSelectors() {
  try {
    const stored = await chrome.storage.local.get(['selectorOverrides']);
    const overrides = stored.selectorOverrides || {};
    const merged = { ...DEFAULT_GEMINI_SELECTORS };

    for (const key of Object.keys(DEFAULT_GEMINI_SELECTORS)) {
      if (typeof overrides[key] === 'string' && overrides[key].trim().length > 0) {
        merged[key] = overrides[key].trim();
      }
    }
    return merged;
  } catch {
    return { ...DEFAULT_GEMINI_SELECTORS };
  }
}

if (typeof globalThis !== 'undefined') {
  globalThis.DEFAULT_GEMINI_SELECTORS = DEFAULT_GEMINI_SELECTORS;
  globalThis.loadEffectiveSelectors = loadEffectiveSelectors;
}
