import * as crypto from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';
import { AgentLoop } from './agentLoop';
import { BridgeServer } from './bridgeServer';
import { DiffContentProvider } from './diffProvider';
import { McpManager, McpPresetId } from './mcpManager';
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
    | 'previewDiff'
    | 'toggleMcpServer'
    | 'reconnectMcpServer'
    | 'reloadMcpServers'
    | 'addMcpServer'
    | 'addMcpPreset'
    | 'openMcpConfig';
  text?: string;
  kind?: AttachmentKind | 'pickFiles';
  attachmentId?: string;
  agentMode?: AgentMode;
  approvalId?: string;
  requestIndex?: number;
  code?: string;
  language?: string;
  serverName?: string;
  enabled?: boolean;
  preset?: McpPresetId;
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
  private activeTurnParseRetries = 0;
  private activePromptId: string | null = null;
  private activePromptLastText = '';
  private responseWatchdogTimer: NodeJS.Timeout | undefined;
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly bridgeServer: BridgeServer,
    private readonly diffProvider: DiffContentProvider,
    private readonly workspaceContext: WorkspaceContext,
    private readonly agentLoop: AgentLoop,
    private readonly mcpManager: McpManager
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
      this.mcpManager.onStateChanged((servers) => {
        this.postToWebview({ type: 'mcpStateUpdated', servers });
      }),
      this.bridgeServer.onStreamChunk((chunk) => {
        if (this.activePromptId === chunk.id) {
          this.activePromptLastText = chunk.text;
          this.armResponseWatchdog(chunk.id);
        }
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
    this.clearResponseWatchdog();
    for (const d of this.disposables) {
      d.dispose();
    }
  }

  private armResponseWatchdog(promptId: string, timeoutMs = 150000): void {
    this.clearResponseWatchdog();
    this.activePromptId = promptId;
    this.responseWatchdogTimer = setTimeout(() => {
      if (this.activePromptId !== promptId) {
        return;
      }
      const partial = this.activePromptLastText;
      this.clearResponseWatchdog();
      const timeoutNotice =
        'Timed out waiting for Gemini to finish responding. Check the Gemini browser tab and retry or click New Chat.';
      this.postToWebview({
        type: 'streamDone',
        id: promptId,
        text: partial ? `${partial}\n\n_${timeoutNotice}_` : `_${timeoutNotice}_`,
        done: true,
      });
      this.postToWebview({
        type: 'error',
        message: timeoutNotice,
      });
    }, timeoutMs);
  }

  private clearResponseWatchdog(): void {
    if (this.responseWatchdogTimer) {
      clearTimeout(this.responseWatchdogTimer);
      this.responseWatchdogTimer = undefined;
    }
    this.activePromptId = null;
    this.activePromptLastText = '';
  }

  private async handleWebviewMessage(msg: WebviewIncomingMessage): Promise<void> {
    switch (msg.type) {
      case 'ready':
        this.postToWebview({
          type: 'bridgeState',
          state: this.bridgeServer.getState(),
        });
        this.postToWebview({ type: 'agentModeUpdated', mode: this.agentMode });
        this.postToWebview({ type: 'mcpStateUpdated', servers: this.mcpManager.getServerStates() });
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
          vscode.window.setStatusBarMessage('Copied to clipboard', 2000);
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
        this.clearResponseWatchdog();
        this.attachments = [];
        this.sentProjectTreeInSession = false;
        this.activeTurnAgentRounds = 0;
        this.activeTurnParseRetries = 0;
        this.pendingApprovals.clear();
        this.syncAttachmentsToWebview();
        break;

      case 'toggleMcpServer':
        if (msg.serverName && typeof msg.enabled === 'boolean') {
          await this.mcpManager.toggleServer(msg.serverName, msg.enabled);
        }
        break;

      case 'reconnectMcpServer':
        if (msg.serverName) {
          await this.mcpManager.reconnectServer(msg.serverName);
        }
        break;

      case 'reloadMcpServers':
        await this.mcpManager.reconnectAll();
        break;

      case 'addMcpServer':
        await this.mcpManager.addServerInteractive();
        break;

      case 'addMcpPreset':
        if (msg.preset) {
          const res = await this.mcpManager.addPresetServer(msg.preset);
          vscode.window.showInformationMessage(
            'MCP server "' + res.name + '" added to ' + res.addedTo + ' and connecting...'
          );
        }
        break;

      case 'openMcpConfig':
        await this.mcpManager.openConfigFile();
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
        label: path.basename(relPath),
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
        label: `Tree (${fileCount} files)`,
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
        ? `Whole Project (${sourceCount} files, capped)`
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
          ? path.basename(picked[0].path)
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
    this.activeTurnParseRetries = 0;

    const contextFiles = this.attachments.flatMap((a) => a.files);
    const hasWholeOrTree = this.attachments.some(
      (a) => a.kind === 'wholeProject' || a.kind === 'projectTree'
    );

    const hasWorkspace = Boolean(this.workspaceContext.getWorkspaceRoot());
    const hasMcpTools = this.mcpManager.getConnectedTools().length > 0;
    let agentPreamble = '';
    if (this.agentMode !== 'off' && (hasWorkspace || hasMcpTools)) {
      const includeTree = hasWorkspace && !this.sentProjectTreeInSession && !hasWholeOrTree;
      agentPreamble = this.agentLoop.buildAgentPreamble(includeTree, hasMcpTools);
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

    this.activePromptLastText = '';
    this.armResponseWatchdog(id);

    const summaryTags = this.attachments.map((a) => a.label);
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
    if (this.activePromptId === done.id) {
      this.clearResponseWatchdog();
    }

    this.postToWebview({
      type: 'streamDone',
      id: done.id,
      text: done.text,
      done: true,
    });

    if (this.agentMode === 'off') {
      return;
    }

    const parseResult = this.agentLoop.parseToolCall(done.text);
    if (parseResult.status === 'none') {
      return;
    }

    const { maxAgentRounds, autoApproveWrites, autoApproveMcp } = this.workspaceContext.getConfig();

    if (parseResult.status === 'error') {
      if (this.activeTurnParseRetries < 2 && this.activeTurnAgentRounds < maxAgentRounds) {
        this.activeTurnParseRetries += 1;
        const displayRound = Math.min(this.activeTurnAgentRounds + 1, maxAgentRounds);
        const recoveryText = this.agentLoop.formatParseErrorRecovery(
          parseResult.error,
          displayRound,
          maxAgentRounds
        );
        const retryId = crypto.randomUUID();
        if (
          this.bridgeServer.sendPrompt({
            type: 'prompt',
            id: retryId,
            text: recoveryText,
            contextFiles: [],
          })
        ) {
          this.activePromptLastText = '';
          this.armResponseWatchdog(retryId);
          this.postToWebview({
            type: 'toolActivityDispatched',
            id: retryId,
            round: displayRound,
            maxRounds: maxAgentRounds,
            summaries: [
              {
                ok: false,
                text: `Tool JSON failed to parse (${parseResult.error}). Asked Gemini to retry 1 file at a time (retry ${this.activeTurnParseRetries}/2).`,
              },
            ],
          });
          return;
        }
      }

      this.postToWebview({
        type: 'error',
        message: `Could not parse Gemini's file-edit JSON: ${parseResult.error}`,
      });
      return;
    }

    this.activeTurnParseRetries = 0;

    if (this.activeTurnAgentRounds >= maxAgentRounds) {
      this.postToWebview({
        type: 'error',
        message: `Agent tool limit reached (${maxAgentRounds} rounds). Raise "browserAiBridge.maxAgentRounds" in Settings if needed.`,
      });
      return;
    }

    const toolCall = parseResult.toolCall;
    const nextRound = this.activeTurnAgentRounds + 1;
    const hasWrites = this.agentLoop.hasMutatingRequests(toolCall);
    const hasMcp = this.agentLoop.hasMcpRequests(toolCall);
    const requiresApproval =
      this.agentMode === 'ask' ||
      (hasWrites && !autoApproveWrites) ||
      (hasMcp && !autoApproveMcp);

    if (requiresApproval) {
      const approvalId = crypto.randomUUID();
      this.pendingApprovals.set(approvalId, { toolCall, round: nextRound });
      this.postToWebview({
        type: 'toolApprovalRequest',
        approvalId,
        round: nextRound,
        maxRounds: maxAgentRounds,
        hasWrites,
        hasMcp,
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

    this.activePromptLastText = '';
    this.armResponseWatchdog(nextId);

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
      <div id="statusPill" class="status-group" title="Waiting for browser extension...">
        <span id="statusDot" class="status-dot disconnected"></span>
        <div class="status-text-wrap">
          <span id="statusLabel" class="status-label">Disconnected</span>
          <span id="statusSub" class="status-sub">Waiting for browser...</span>
        </div>
      </div>
      <div class="header-actions">
        <button id="copyTokenBtn" class="header-icon-btn" title="Copy WebSocket Auth Token" aria-label="Copy Auth Token">
          <svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="5.5" cy="8" r="2.6" />
            <path d="M8.1 8H14M11.8 8v2.2M14 8v1.8" />
          </svg>
        </button>
        <button id="clearChatBtn" class="header-icon-btn" title="New Chat" aria-label="New Chat">
          <svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
            <path d="M8 3.2v9.6M3.2 8h9.6" />
          </svg>
        </button>
      </div>
    </header>

    <div id="errorBanner" class="error-banner hidden" role="alert">
      <div class="error-banner-inner">
        <svg class="icon error-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="8" cy="8" r="6" />
          <path d="M8 5v3.4M8 11h.01" />
        </svg>
        <span id="errorText" class="error-text"></span>
      </div>
      <button id="dismissErrorBtn" class="error-dismiss-btn" title="Dismiss" aria-label="Dismiss error">
        <svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
          <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
        </svg>
      </button>
    </div>

    <div class="chat-viewport">
      <main id="chatMessages" class="chat-messages"></main>
      <button id="scrollBottomBtn" class="scroll-bottom-btn hidden" title="Scroll to bottom" aria-label="Scroll to bottom">
        <svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
          <path d="M4 6.2L8 10.2l4-4" />
        </svg>
      </button>
    </div>

    <footer class="composer-area">
      <div id="contextMenu" class="context-popover hidden" role="menu" aria-label="Attach context">
        <div class="context-popover-header">Attach Context</div>
        <button class="context-menu-item" data-attach="selection" role="menuitem">
          <span class="menu-item-title">Selection</span>
          <span class="menu-item-desc">Highlighted editor lines</span>
        </button>
        <button class="context-menu-item" data-attach="activeFile" role="menuitem">
          <span class="menu-item-title">Active File</span>
          <span class="menu-item-desc">Current open editor file</span>
        </button>
        <button class="context-menu-item" data-attach="openEditors" role="menuitem">
          <span class="menu-item-title">Open Editors</span>
          <span class="menu-item-desc">All open editor tabs</span>
        </button>
        <button class="context-menu-item" data-attach="pickFiles" role="menuitem">
          <span class="menu-item-title">Pick Files...</span>
          <span class="menu-item-desc">Multi-select workspace files</span>
        </button>
        <div class="context-popover-divider"></div>
        <button class="context-menu-item" data-attach="projectTree" role="menuitem">
          <span class="menu-item-title">Project Tree</span>
          <span class="menu-item-desc">Directory layout overview</span>
        </button>
        <button class="context-menu-item accent" data-attach="wholeProject" role="menuitem">
          <span class="menu-item-title">Whole Project</span>
          <span class="menu-item-desc">All eligible workspace files</span>
        </button>
      </div>

      <div id="modeMenu" class="context-popover mode-popover hidden" role="menu" aria-label="Agent permissions">
        <div class="context-popover-header">Agent Permissions</div>
        <button class="context-menu-item mode-menu-item is-selected" data-mode="auto" role="menuitemradio" aria-checked="true">
          <div class="mode-item-header">
            <span class="menu-item-title">Auto-Read</span>
            <svg class="icon mode-check-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <path d="M3.5 8.5L6.5 11.5L12.5 4.5" />
            </svg>
          </div>
          <span class="menu-item-desc">Read &amp; search automatically, ask before edits</span>
        </button>
        <button class="context-menu-item mode-menu-item" data-mode="ask" role="menuitemradio" aria-checked="false">
          <div class="mode-item-header">
            <span class="menu-item-title">Ask All</span>
            <svg class="icon mode-check-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <path d="M3.5 8.5L6.5 11.5L12.5 4.5" />
            </svg>
          </div>
          <span class="menu-item-desc">Approve every file read, search, and edit</span>
        </button>
        <button class="context-menu-item mode-menu-item" data-mode="off" role="menuitemradio" aria-checked="false">
          <div class="mode-item-header">
            <span class="menu-item-title">Chat Only</span>
            <svg class="icon mode-check-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <path d="M3.5 8.5L6.5 11.5L12.5 4.5" />
            </svg>
          </div>
          <span class="menu-item-desc">Disable workspace tools and file access</span>
        </button>
      </div>

      <div id="mcpMenu" class="context-popover mcp-popover hidden" role="menu" aria-label="MCP servers">
        <div class="mcp-popover-header">
          <span class="context-popover-header">MCP Servers</span>
          <div class="mcp-header-btns">
            <button id="mcpReloadBtn" class="mcp-icon-btn" title="Reload &amp; reconnect all MCP servers" aria-label="Reload MCP servers">&#x21bb;</button>
            <button id="mcpConfigBtn" class="mcp-icon-btn" title="Open .mcp.json" aria-label="Open .mcp.json">{}</button>
          </div>
        </div>
        <div id="mcpServersList" class="mcp-servers-list"></div>
        <div class="context-popover-divider"></div>
        <div class="mcp-footer-actions">
          <button id="mcpAddPlaywrightBtn" class="context-menu-item accent" role="menuitem">
            <span class="menu-item-title">+ Playwright MCP</span>
            <span class="menu-item-desc">Browser automation &amp; testing (@playwright/mcp)</span>
          </button>
          <button id="mcpAddCustomBtn" class="context-menu-item" role="menuitem">
            <span class="menu-item-title">+ Add MCP Server...</span>
            <span class="menu-item-desc">Preset, Stdio command, or HTTP URL</span>
          </button>
        </div>
      </div>

      <div class="composer-box">
        <div id="attachmentsList" class="attachments-list hidden"></div>

        <textarea
          id="promptInput"
          rows="1"
          placeholder="Ask Gemini to inspect or edit your codebase..."
          aria-label="Prompt input"
        ></textarea>

        <div class="composer-footer">
          <div class="composer-footer-left">
            <button
              id="attachMenuBtn"
              class="composer-pill-btn"
              title="Attach workspace context"
              aria-haspopup="true"
              aria-expanded="false"
            >
              <svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12.2 7.2L7.3 12.1a3 3 0 0 1-4.2-4.2l5.6-5.6a2 2 0 0 1 2.8 2.8L6 10.6a1 1 0 0 1-1.4-1.4l4.8-4.8" />
              </svg>
              <span>Context</span>
            </button>

            <button
              id="mcpMenuBtn"
              class="composer-pill-btn mcp-pill-btn"
              title="Attach &amp; manage MCP tool servers"
              aria-haspopup="true"
              aria-expanded="false"
            >
              <svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
                <path d="M6 2.5v3M10 2.5v3M4.5 5.5h7v2.2a3.5 3.5 0 0 1-7 0V5.5zM8 11.2v2.3" />
              </svg>
              <span>MCP</span>
              <span id="mcpBadge" class="mcp-badge hidden">0</span>
            </button>

            <button
              id="modeMenuBtn"
              class="composer-pill-btn mode-select-pill"
              title="Workspace agent permissions"
              aria-haspopup="true"
              aria-expanded="false"
            >
              <span id="agentModeLabel">Auto-Read</span>
              <svg class="icon chevron-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
                <path d="M4.5 6.5L8 10l3.5-3.5" />
              </svg>
            </button>

            <span id="contextBudget" class="context-budget hidden"></span>
          </div>

          <div class="composer-footer-right">
            <button
              id="sendBtn"
              class="send-icon-btn"
              title="Send (Enter · Shift+Enter for newline)"
              aria-label="Send prompt"
              disabled
            >
              <svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <path d="M8 12.5V3.5M4 7.5L8 3.5l4 4" />
              </svg>
            </button>
          </div>
        </div>
      </div>
    </footer>
  </div>

  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}
