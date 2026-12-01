import * as crypto from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';
import { AgentLoop } from './agentLoop';
import { BridgeServer } from './bridgeServer';
import { DiffContentProvider } from './diffProvider';
import {
  AgentMode,
  AgentToolCall,
  AttachmentKind,
  ContextAttachmentItem,
  ContextFile,
  StreamDoneMessage,
} from './types';
import { WorkspaceContext } from './workspaceContext';

interface WebviewIncomingMessage {
  type:
    | 'ready'
    | 'sendPrompt'
    | 'attachContext'
    | 'removeAttachment'
    | 'setAgentMode'
    | 'approveToolCall'
    | 'denyToolCall'
    | 'previewPendingMutation'
    | 'clearChat'
    | 'copyToken'
    | 'copyCode'
    | 'insertCode'
    | 'previewDiff';
  text?: string;
  kind?: AttachmentKind | 'pickFiles';
  attachmentId?: string;
  agentMode?: AgentMode;
  approvalId?: string;
  requestIndex?: number;
  code?: string;
  language?: string;
}

interface PendingApproval {
  toolCall: AgentToolCall;
  round: number;
}

export class ChatViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  public static readonly viewType = 'browserAiBridge.chatView';

  private view: vscode.WebviewView | undefined;
  private lastActiveEditor: vscode.TextEditor | undefined;
  private attachments: ContextAttachmentItem[] = [];
  private agentMode: AgentMode = 'auto';
  private sentProjectTreeInSession = false;
  private activeTurnAgentRounds = 0;
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly bridgeServer: BridgeServer,
    private readonly diffProvider: DiffContentProvider,
    private readonly workspaceContext: WorkspaceContext,
    private readonly agentLoop: AgentLoop
  ) {
    this.lastActiveEditor = vscode.window.activeTextEditor;

    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        if (editor && editor.document.uri.scheme !== DiffContentProvider.scheme) {
          this.lastActiveEditor = editor;
        }
      }),
      this.bridgeServer.onStateChanged((state) => {
        this.postToWebview({ type: 'bridgeState', state });
      }),
      this.bridgeServer.onStreamChunk((chunk) => {
        this.postToWebview({
          type: 'streamChunk',
          id: chunk.id,
          text: chunk.text,
          done: false,
        });
      }),
      this.bridgeServer.onStreamDone((done) => {
        void this.handleStreamDone(done);
      }),
      this.bridgeServer.onErrorMessage((error) => {
        this.postToWebview({ type: 'error', message: error });
      })
    );
  }

  public resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')],
    };

    webviewView.webview.html = this.getHtmlForWebview(webviewView.webview);

    webviewView.webview.onDidReceiveMessage(
      async (message: WebviewIncomingMessage) => {
        await this.handleWebviewMessage(message);
      },
      undefined,
      this.disposables
    );
  }

  public async attachSelectionFromCommand(): Promise<void> {
    const editor = vscode.window.activeTextEditor || this.lastActiveEditor;
    if (!editor || editor.selection.isEmpty) {
      vscode.window.showWarningMessage('Select some code in an editor first.');
      return;
    }

    this.lastActiveEditor = editor;
    await vscode.commands.executeCommand('browserAiBridge.chatView.focus');

    const item = this.buildSelectionAttachment(editor);
    if (item) {
      this.addOrReplaceAttachment(item);
      this.postToWebview({ type: 'focusInput' });
    }
  }

  public async attachWholeProjectFromCommand(): Promise<void> {
    await vscode.commands.executeCommand('browserAiBridge.chatView.focus');
    await this.handleAttachContext('wholeProject');
    this.postToWebview({ type: 'focusInput' });
  }

  public dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
  }

  private async handleWebviewMessage(msg: WebviewIncomingMessage): Promise<void> {
    switch (msg.type) {
      case 'ready':
        this.postToWebview({
          type: 'bridgeState',
          state: this.bridgeServer.getState(),
        });
        this.postToWebview({ type: 'agentModeUpdated', mode: this.agentMode });
        this.syncAttachmentsToWebview();
        break;

      case 'attachContext':
        if (msg.kind) {
          await this.handleAttachContext(msg.kind);
        }
        break;

      case 'removeAttachment':
        if (msg.attachmentId) {
          this.attachments = this.attachments.filter((a) => a.id !== msg.attachmentId);
          this.syncAttachmentsToWebview();
        }
        break;

      case 'setAgentMode':
        if (msg.agentMode === 'auto' || msg.agentMode === 'ask' || msg.agentMode === 'off') {
          this.agentMode = msg.agentMode;
          this.postToWebview({ type: 'agentModeUpdated', mode: this.agentMode });
        }
        break;

      case 'previewPendingMutation':
        if (msg.approvalId && typeof msg.requestIndex === 'number') {
          await this.handlePreviewPendingMutation(msg.approvalId, msg.requestIndex);
        }
        break;

      case 'approveToolCall':
        if (msg.approvalId) {
          await this.executeApprovedToolCall(msg.approvalId);
        }
        break;

      case 'denyToolCall':
        if (msg.approvalId) {
          this.handleDeniedToolCall(msg.approvalId);
        }
        break;

      case 'sendPrompt':
        await this.handleSendPrompt(msg.text || '');
        break;

      case 'copyToken':
        await vscode.commands.executeCommand('browserAiBridge.copyAuthToken');
        break;

      case 'copyCode':
        if (typeof msg.code === 'string') {
          await vscode.env.clipboard.writeText(msg.code);
          vscode.window.setStatusBarMessage('Copied code block to clipboard', 2000);
        }
        break;

      case 'insertCode':
        if (typeof msg.code === 'string') {
          await this.insertCodeAtCursor(msg.code);
        }
        break;

      case 'previewDiff':
        if (typeof msg.code === 'string') {
          await this.diffProvider.openDiffPreview(this.lastActiveEditor, msg.code, msg.language);
        }
        break;

      case 'clearChat':
        this.attachments = [];
        this.sentProjectTreeInSession = false;
        this.activeTurnAgentRounds = 0;
        this.pendingApprovals.clear();
        this.syncAttachmentsToWebview();
        break;

      default:
        break;
    }
  }

  private async handlePreviewPendingMutation(approvalId: string, requestIndex: number): Promise<void> {
    const pending = this.pendingApprovals.get(approvalId);
    const req = pending?.toolCall.requests[requestIndex];
    if (!req) {
      return;
    }

    const preview = this.workspaceContext.previewMutation(req);
    if (!preview.ok) {
      vscode.window.showErrorMessage(`Cannot preview diff: ${preview.error}`);
      return;
    }

    await this.diffProvider.openProposedFileDiff(preview, req.action);
  }

  private handleDeniedToolCall(approvalId: string): void {
    const pending = this.pendingApprovals.get(approvalId);
    if (!pending) {
      return;
    }
    this.pendingApprovals.delete(approvalId);
    this.postToWebview({
      type: 'toolApprovalResolved',
      approvalId,
      status: 'denied',
    });

    // Inform Gemini that the user declined the proposed tool batch
    const deniedSummary = pending.toolCall.requests
      .map((r) => `- Denied: ${this.agentLoop.describeRequest(r)}`)
      .join('\n');
    const nextId = crypto.randomUUID();

    if (
      this.bridgeServer.sendPrompt({
        type: 'prompt',
        id: nextId,
        text: `### Workspace Tool Results\nThe user declined the following tool actions:\n${deniedSummary}\n\nDo not retry the exact same action. Ask how the user wants to proceed or provide code suggestions in chat instead.`,
        contextFiles: [],
      })
    ) {
      this.postToWebview({
        type: 'toolActivityDispatched',
        id: nextId,
        round: pending.round,
        maxRounds: this.workspaceContext.getConfig().maxAgentRounds,
        summaries: [{ ok: false, text: 'Notified Gemini that requested changes were declined.' }],
      });
    }
  }

  private async handleAttachContext(kind: AttachmentKind | 'pickFiles'): Promise<void> {
    const editor = this.lastActiveEditor || vscode.window.activeTextEditor;

    if (kind === 'selection') {
      if (!editor || editor.selection.isEmpty) {
        this.postToWebview({
          type: 'error',
          message: 'No active code selection found in the editor.',
        });
        return;
      }
      const item = this.buildSelectionAttachment(editor);
      if (item) {
        this.addOrReplaceAttachment(item);
      }
      return;
    }

    if (kind === 'activeFile') {
      if (!editor || editor.document.isClosed) {
        this.postToWebview({
          type: 'error',
          message: 'No active file is currently open.',
        });
        return;
      }
      const relPath = this.getRelativePath(editor.document.uri);
      const content = editor.document.getText();
      const file: ContextFile = {
        path: relPath,
        language: editor.document.languageId,
        content,
      };
      this.addOrReplaceAttachment({
        id: `activeFile:${relPath}`,
        kind: 'activeFile',
        label: `File: ${path.basename(relPath)}`,
        files: [file],
        charCount: content.length,
      });
      return;
    }

    if (kind === 'openEditors') {
      const files: ContextFile[] = [];
      const seen = new Set<string>();
      let charCount = 0;

      for (const tabGroup of vscode.window.tabGroups.all) {
        for (const tab of tabGroup.tabs) {
          const input = tab.input;
          if (input instanceof vscode.TabInputText) {
            const uriStr = input.uri.toString();
            if (seen.has(uriStr) || input.uri.scheme === DiffContentProvider.scheme) {
              continue;
            }
            const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uriStr);
            if (doc && !doc.isClosed) {
              seen.add(uriStr);
              const content = doc.getText();
              charCount += content.length;
              files.push({
                path: this.getRelativePath(doc.uri),
                language: doc.languageId,
                content,
              });
            }
          }
        }
      }

      if (files.length === 0) {
        this.postToWebview({
          type: 'error',
          message: 'No open text editors found to attach.',
        });
        return;
      }

      this.addOrReplaceAttachment({
        id: 'openEditors',
        kind: 'openEditors',
        label: `Open Editors (${files.length})`,
        files,
        charCount,
      });
      return;
    }

    if (kind === 'projectTree') {
      const { tree, fileCount } = this.workspaceContext.buildProjectTree(500);
      if (fileCount === 0) {
        this.postToWebview({
          type: 'error',
          message: 'No workspace folder open or no eligible files found.',
        });
        return;
      }
      this.addOrReplaceAttachment({
        id: 'projectTree',
        kind: 'projectTree',
        label: `Project Tree (${fileCount} files)`,
        files: [
          {
            path: 'PROJECT_TREE.txt',
            language: 'text',
            content: tree,
          },
        ],
        charCount: tree.length,
      });
      return;
    }

    if (kind === 'wholeProject') {
      const result = this.workspaceContext.collectWholeProjectFiles();
      if (result.files.length === 0) {
        this.postToWebview({
          type: 'error',
          message: 'No workspace folder open or no eligible text files found.',
        });
        return;
      }

      const sourceCount = Math.max(0, result.files.length - 1);
      const label = result.truncated
        ? `Whole Project (${sourceCount} files, budget capped)`
        : `Whole Project (${sourceCount} files)`;

      this.addOrReplaceAttachment({
        id: 'wholeProject',
        kind: 'wholeProject',
        label,
        files: result.files,
        charCount: result.totalChars,
      });

      if (result.skipped.length > 0) {
        vscode.window.setStatusBarMessage(
          `Browser AI: Attached ${sourceCount} files (${result.skipped.length} skipped due to size/budget/binary).`,
          5000
        );
      }
      return;
    }

    if (kind === 'pickFiles' || kind === 'pickedFiles') {
      const picked = await this.workspaceContext.pickWorkspaceFiles();
      if (picked.length === 0) {
        return;
      }
      const charCount = picked.reduce((sum, f) => sum + f.content.length, 0);
      const label =
        picked.length === 1
          ? `File: ${path.basename(picked[0].path)}`
          : `Picked Files (${picked.length})`;

      this.addOrReplaceAttachment({
        id: `pickedFiles:${Date.now()}`,
        kind: 'pickedFiles',
        label,
        files: picked,
        charCount,
      });
    }
  }

  private buildSelectionAttachment(editor: vscode.TextEditor): ContextAttachmentItem | null {
    const sel = editor.selection;
    if (sel.isEmpty) {
      return null;
    }
    const relPath = this.getRelativePath(editor.document.uri);
    const startLine = sel.start.line + 1;
    const endLine = sel.end.line + 1;
    const content = editor.document.getText(sel);

    const file: ContextFile = {
      path: `${relPath}:${startLine}-${endLine}`,
      language: editor.document.languageId,
      content,
      startLine,
      endLine,
    };

    return {
      id: `selection:${relPath}:${startLine}-${endLine}`,
      kind: 'selection',
      label: `${path.basename(relPath)}:${startLine}-${endLine}`,
      files: [file],
      charCount: content.length,
    };
  }

  private addOrReplaceAttachment(item: ContextAttachmentItem): void {
    const idx = this.attachments.findIndex((a) => a.id === item.id);
    if (idx >= 0) {
      this.attachments[idx] = item;
    } else {
      this.attachments.push(item);
    }
    this.syncAttachmentsToWebview();
  }

  private syncAttachmentsToWebview(): void {
    const totalChars = this.attachments.reduce((sum, a) => sum + a.charCount, 0);
    this.postToWebview({
      type: 'attachmentsUpdated',
      totalChars,
      attachments: this.attachments.map((a) => ({
        id: a.id,
        kind: a.kind,
        label: a.label,
        fileCount: a.files.length,
        charCount: a.charCount,
      })),
    });
  }

  private async handleSendPrompt(rawText: string): Promise<void> {
    const trimmed = rawText.trim();
    if (!trimmed && this.attachments.length === 0) {
      return;
    }

    const state = this.bridgeServer.getState();
    if (!state.clientConnected) {
      this.postToWebview({
        type: 'error',
        message: 'Browser extension is not connected. Open Chrome/Edge popup and connect with your auth token.',
      });
      return;
    }

    this.activeTurnAgentRounds = 0;

    const contextFiles = this.attachments.flatMap((a) => a.files);
    const hasWholeOrTree = this.attachments.some(
      (a) => a.kind === 'wholeProject' || a.kind === 'projectTree'
    );

    let agentPreamble = '';
    if (this.agentMode !== 'off' && this.workspaceContext.getWorkspaceRoot()) {
      const includeTree = !this.sentProjectTreeInSession && !hasWholeOrTree;
      agentPreamble = this.agentLoop.buildAgentPreamble(includeTree);
      if (includeTree || hasWholeOrTree) {
        this.sentProjectTreeInSession = true;
      }
    }

    const formattedText = this.formatPromptWithContext(trimmed, contextFiles, agentPreamble);
    const id = crypto.randomUUID();

    const sent = this.bridgeServer.sendPrompt({
      type: 'prompt',
      id,
      text: formattedText,
      contextFiles,
    });

    if (!sent) {
      this.postToWebview({
        type: 'error',
        message: 'Failed to send prompt over WebSocket.',
      });
      return;
    }

    const summaryTags = this.attachments.map((a) => a.label);
    if (this.agentMode !== 'off' && this.workspaceContext.getWorkspaceRoot()) {
      summaryTags.push(this.agentMode === 'auto' ? 'Agent: Auto-Read / Ask-Write' : 'Agent: Ask First');
    }

    this.postToWebview({
      type: 'promptDispatched',
      id,
      displayText: trimmed || '(Attached workspace context)',
      contextSummary: summaryTags,
    });

    this.attachments = [];
    this.syncAttachmentsToWebview();
  }

  private async handleStreamDone(done: StreamDoneMessage): Promise<void> {
    this.postToWebview({
      type: 'streamDone',
      id: done.id,
      text: done.text,
      done: true,
    });

    if (this.agentMode === 'off') {
      return;
    }

    const toolCall = this.agentLoop.parseToolCall(done.text);
    if (!toolCall) {
      return;
    }

    const { maxAgentRounds, autoApproveWrites } = this.workspaceContext.getConfig();
    if (this.activeTurnAgentRounds >= maxAgentRounds) {
      this.postToWebview({
        type: 'error',
        message: `Agent tool limit reached (${maxAgentRounds} rounds).`,
      });
      return;
    }

    const nextRound = this.activeTurnAgentRounds + 1;
    const hasWrites = this.agentLoop.hasMutatingRequests(toolCall);

    // Always ask before mutating local files unless autoApproveWrites is explicitly enabled
    const requiresApproval = this.agentMode === 'ask' || (hasWrites && !autoApproveWrites);

    if (requiresApproval) {
      const approvalId = crypto.randomUUID();
      this.pendingApprovals.set(approvalId, { toolCall, round: nextRound });
      this.postToWebview({
        type: 'toolApprovalRequest',
        approvalId,
        round: nextRound,
        maxRounds: maxAgentRounds,
        hasWrites,
        items: toolCall.requests.map((r, index) => ({
          index,
          description: this.agentLoop.describeRequest(r),
          canDiff: this.agentLoop.isMutatingRequest(r),
        })),
      });
      return;
    }

    await this.runToolCallAndDispatch(toolCall, nextRound, maxAgentRounds);
  }

  private async executeApprovedToolCall(approvalId: string): Promise<void> {
    const pending = this.pendingApprovals.get(approvalId);
    if (!pending) {
      return;
    }
    this.pendingApprovals.delete(approvalId);

    this.postToWebview({
      type: 'toolApprovalResolved',
      approvalId,
      status: 'approved',
    });

    const { maxAgentRounds } = this.workspaceContext.getConfig();
    await this.runToolCallAndDispatch(pending.toolCall, pending.round, maxAgentRounds);
  }

  private async runToolCallAndDispatch(
    toolCall: AgentToolCall,
    round: number,
    maxRounds: number
  ): Promise<void> {
    this.activeTurnAgentRounds = round;

    const results = await this.agentLoop.executeToolCall(toolCall);
    const followUpPrompt = this.agentLoop.formatToolResultsMessage(results, round, maxRounds);
    const nextId = crypto.randomUUID();

    const sent = this.bridgeServer.sendPrompt({
      type: 'prompt',
      id: nextId,
      text: followUpPrompt,
      contextFiles: [],
    });

    if (!sent) {
      this.postToWebview({
        type: 'error',
        message: 'Browser disconnected before tool results could be sent back to Gemini.',
      });
      return;
    }

    this.postToWebview({
      type: 'toolActivityDispatched',
      id: nextId,
      round,
      maxRounds,
      summaries: results.map((r) => ({ ok: r.ok, text: r.summary })),
    });
  }

  private formatPromptWithContext(
    promptText: string,
    contextFiles: ContextFile[],
    agentPreamble: string
  ): string {
    const parts: string[] = [];

    if (agentPreamble) {
      parts.push(agentPreamble);
    }

    if (contextFiles.length > 0) {
      const formattedBlocks = contextFiles.map((file) => {
        const lang = file.language || '';
        const fence = file.content.includes('```') ? '````' : '```';
        return `File: \`${file.path}\`\n${fence}${lang}\n${file.content}\n${fence}`;
      });
      parts.push(`### Attached Workspace Context\n\n${formattedBlocks.join('\n\n')}`);
    }

    if (promptText) {
      parts.push(parts.length > 0 ? `### Request\n${promptText}` : promptText);
    }

    return parts.join('\n\n');
  }

  private async insertCodeAtCursor(code: string): Promise<void> {
    const editor = this.lastActiveEditor || vscode.window.activeTextEditor;
    if (!editor || editor.document.isClosed) {
      vscode.window.showWarningMessage('No active editor found to insert code.');
      return;
    }

    const shown = await vscode.window.showTextDocument(editor.document, editor.viewColumn, false);
    await shown.edit((editBuilder) => {
      if (!shown.selection.isEmpty) {
        editBuilder.replace(shown.selection, code);
      } else {
        editBuilder.insert(shown.selection.active, code);
      }
    });
  }

  private getRelativePath(uri: vscode.Uri): string {
    const rel = vscode.workspace.asRelativePath(uri, false);
    return rel.replace(/\\/g, '/');
  }

  private postToWebview(message: unknown): void {
    this.view?.webview.postMessage(message);
  }

  private getHtmlForWebview(webview: vscode.Webview): string {
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'media', 'webview.js')
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'media', 'webview.css')
    );
    const nonce = crypto.randomBytes(16).toString('hex');

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';" />
  <link href="${styleUri}" rel="stylesheet" />
  <title>Browser AI Bridge</title>
</head>
<body>
  <div class="app">
    <header class="header">
      <div class="status-group">
        <span id="statusDot" class="status-dot disconnected"></span>
        <div class="status-text-wrap">
          <span id="statusLabel" class="status-label">Disconnected</span>
          <span id="statusSub" class="status-sub">Waiting for browser extension...</span>
        </div>
      </div>
      <div class="header-actions">
        <button id="copyTokenBtn" class="icon-btn" title="Copy WebSocket Auth Token">Token</button>
        <button id="clearChatBtn" class="icon-btn" title="Clear Chat History">Clear</button>
      </div>
    </header>

    <div id="errorBanner" class="error-banner hidden"></div>

    <main id="chatMessages" class="chat-messages">
      <div class="empty-state">
        <p><strong>Browser AI Bridge</strong></p>
        <p>Gemini can read, search, create, edit, and delete files in your project. File edits pause for <strong>Diff preview &amp; approval</strong> before touching disk.</p>
      </div>
    </main>

    <footer class="composer">
      <div class="composer-top-bar">
        <label class="agent-select-wrap" title="Control workspace read/write tools">
          <span>Agent:</span>
          <select id="agentModeSelect" class="agent-select">
            <option value="auto" selected>Auto-Read / Ask-Write</option>
            <option value="ask">Ask Everything</option>
            <option value="off">Off</option>
          </select>
        </label>
        <span id="contextBudget" class="context-budget hidden"></span>
      </div>

      <div class="context-toolbar">
        <button class="chip-btn" data-attach="selection" title="Attach current editor selection">+ Selection</button>
        <button class="chip-btn" data-attach="activeFile" title="Attach entire active file">+ Active File</button>
        <button class="chip-btn" data-attach="openEditors" title="Attach all open editor tabs">+ Open Editors</button>
        <button class="chip-btn" data-attach="pickFiles" title="Multi-select workspace files">+ Pick Files</button>
        <button class="chip-btn" data-attach="projectTree" title="Attach workspace directory tree">+ Tree</button>
        <button class="chip-btn accent" data-attach="wholeProject" title="Attach all non-ignored project files">+ Whole Project</button>
      </div>

      <div id="attachmentsList" class="attachments-list"></div>

      <div class="input-row">
        <textarea
          id="promptInput"
          rows="3"
          placeholder="Ask Gemini to inspect or edit your codebase... (Ctrl+Enter / Cmd+Enter)"
        ></textarea>
        <button id="sendBtn" class="send-btn" title="Send (Ctrl+Enter)">Send</button>
      </div>
    </footer>
  </div>

  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}
