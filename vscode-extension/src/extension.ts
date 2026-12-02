import * as vscode from 'vscode';
import { AgentLoop } from './agentLoop';
import { BridgeServer } from './bridgeServer';
import { ChatViewProvider } from './chatViewProvider';
import { DiffContentProvider } from './diffProvider';
import { McpManager } from './mcpManager';
import { WorkspaceContext } from './workspaceContext';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const bridgeServer = new BridgeServer(context);
  const diffProvider = new DiffContentProvider();
  const workspaceContext = new WorkspaceContext();
  const mcpManager = new McpManager();
  const agentLoop = new AgentLoop(workspaceContext, mcpManager);
  const chatProvider = new ChatViewProvider(
    context.extensionUri,
    bridgeServer,
    diffProvider,
    workspaceContext,
    agentLoop,
    mcpManager
  );

  context.subscriptions.push(
    bridgeServer,
    diffProvider,
    mcpManager,
    chatProvider,
    vscode.workspace.registerTextDocumentContentProvider(DiffContentProvider.scheme, diffProvider),
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, chatProvider, {
      webviewOptions: { retainContextWhenHidden: true },
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('browserAiBridge.sendSelection', async () => {
      await chatProvider.attachSelectionFromCommand();
    }),
    vscode.commands.registerCommand('browserAiBridge.attachWholeProject', async () => {
      await chatProvider.attachWholeProjectFromCommand();
    }),
    vscode.commands.registerCommand('browserAiBridge.copyAuthToken', async () => {
      const token = bridgeServer.getAuthToken();
      await vscode.env.clipboard.writeText(token);
      vscode.window.showInformationMessage(
        'Browser AI Bridge auth token copied to clipboard. Paste it into the browser extension popup.'
      );
    }),
    vscode.commands.registerCommand('browserAiBridge.restartServer', async () => {
      await bridgeServer.start();
      vscode.window.showInformationMessage(
        `Browser AI Bridge restarted on ${bridgeServer.getState().wsUrl}.`
      );
    }),
    vscode.commands.registerCommand('browserAiBridge.addMcpServer', async () => {
      await mcpManager.addServerInteractive();
    }),
    vscode.commands.registerCommand('browserAiBridge.openMcpConfig', async () => {
      await mcpManager.openConfigFile();
    }),
    vscode.commands.registerCommand('browserAiBridge.reloadMcpServers', async () => {
      await mcpManager.reconnectAll();
      vscode.window.showInformationMessage('Browser AI Bridge: Reloaded MCP servers.');
    }),
    vscode.workspace.onDidChangeConfiguration(async (event) => {
      if (
        event.affectsConfiguration('browserAiBridge.host') ||
        event.affectsConfiguration('browserAiBridge.port') ||
        event.affectsConfiguration('browserAiBridge.authToken')
      ) {
        await bridgeServer.start();
      }
    })
  );

  await bridgeServer.start();
  void mcpManager.initialize();
}

export function deactivate(): void {
  // Handled by context.subscriptions disposables
}
