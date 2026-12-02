import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { McpClient, McpToolCallResult } from './mcpClient';
import { McpServerConfig, McpServerState, McpServerStatus, McpToolDefinition } from './types';

interface ManagedEntry {
  name: string;
  client: McpClient;
  source: 'workspace' | 'settings';
  enabled: boolean;
}

export type McpPresetId = 'playwright' | 'filesystem' | 'fetch' | 'context7';

export class McpManager implements vscode.Disposable {
  private readonly entries = new Map<string, ManagedEntry>();
  private readonly enabledOverrides = new Map<string, boolean>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly onStateChangedEmitter = new vscode.EventEmitter<McpServerState[]>();
  public readonly onStateChanged = this.onStateChangedEmitter.event;

  constructor() {
    this.setupWatchers();
  }

  public async initialize(): Promise<void> {
    await this.reloadConfigs(true);
  }

  public getServerStates(): McpServerState[] {
    return Array.from(this.entries.values())
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((entry) => ({
        name: entry.name,
        transport: entry.client.transport,
        source: entry.source,
        enabled: entry.enabled,
        status: entry.client.status,
        toolCount: entry.client.tools.length,
        tools: entry.client.tools.map((t) => ({ name: t.name, description: t.description })),
        error: entry.client.error,
      }));
  }

  public getConnectedTools(): McpToolDefinition[] {
    const out: McpToolDefinition[] = [];
    const sorted = Array.from(this.entries.values()).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of sorted) {
      if (entry.enabled && entry.client.status === 'connected') {
        out.push(...entry.client.tools);
      }
    }
    return out;
  }

  public getToolsSignature(): string {
    const tools = this.getConnectedTools();
    if (tools.length === 0) {
      return '';
    }
    return tools.map((t) => t.server + '/' + t.name).join(',');
  }

  public async reloadConfigs(autoConnect = true): Promise<void> {
    const discovered = this.readAllConfigs();

    for (const existingName of Array.from(this.entries.keys())) {
      if (!discovered.has(existingName)) {
        this.entries.get(existingName)!.client.disconnect();
        this.entries.delete(existingName);
      }
    }

    const toConnect: ManagedEntry[] = [];

    for (const [name, item] of discovered.entries()) {
      const override = this.enabledOverrides.get(name);
      const enabled = override !== undefined ? override : !item.config.disabled;
      const existing = this.entries.get(name);

      if (existing) {
        const configChanged = JSON.stringify(existing.client.config) !== JSON.stringify(item.config);
        existing.source = item.source;
        existing.enabled = enabled;

        if (configChanged) {
          existing.client.disconnect();
          existing.client = new McpClient(name, item.config, () => this.emitState());
          if (enabled && autoConnect) {
            toConnect.push(existing);
          }
        } else if (!enabled && existing.client.status !== 'disconnected') {
          existing.client.disconnect();
        } else if (enabled && autoConnect && existing.client.status === 'disconnected') {
          toConnect.push(existing);
        }
      } else {
        const entry: ManagedEntry = {
          name,
          client: new McpClient(name, item.config, () => this.emitState()),
          source: item.source,
          enabled,
        };
        this.entries.set(name, entry);
        if (enabled && autoConnect) {
          toConnect.push(entry);
        }
      }
    }

    this.emitState();

    if (toConnect.length > 0) {
      const root = this.getWorkspaceRoot();
      await Promise.allSettled(toConnect.map((e) => e.client.connect(root)));
    }
  }

  public async toggleServer(name: string, enabled: boolean): Promise<void> {
    const entry = this.entries.get(name);
    if (!entry) {
      return;
    }
    this.enabledOverrides.set(name, enabled);
    entry.enabled = enabled;
    if (enabled) {
      await entry.client.connect(this.getWorkspaceRoot());
    } else {
      entry.client.disconnect();
      this.emitState();
    }
  }

  public async reconnectServer(name: string): Promise<void> {
    const entry = this.entries.get(name);
    if (!entry) {
      return;
    }
    entry.enabled = true;
    this.enabledOverrides.set(name, true);
    await entry.client.connect(this.getWorkspaceRoot());
  }

  public async reconnectAll(): Promise<void> {
    await this.reloadConfigs(false);
    const targets = Array.from(this.entries.values()).filter((e) => e.enabled);
    for (const entry of targets) {
      entry.client.disconnect();
    }
    this.emitState();
    const root = this.getWorkspaceRoot();
    await Promise.allSettled(targets.map((e) => e.client.connect(root)));
  }

  public async callTool(
    serverName: string | undefined,
    toolName: string,
    args?: Record<string, unknown>
  ): Promise<McpToolCallResult> {
    const resolved = this.resolveServerForTool(serverName, toolName);
    if (!resolved.ok) {
      return {
        ok: false,
        server: serverName || '(unknown)',
        tool: toolName,
        text: '',
        error: resolved.error,
      };
    }

    const { entry, actualToolName } = resolved;
    if (!entry.enabled) {
      return {
        ok: false,
        server: entry.name,
        tool: actualToolName,
        text: '',
        error: 'MCP server "' + entry.name + '" is disabled. Enable it in the MCP menu first.',
      };
    }

    if (entry.client.status !== 'connected') {
      await entry.client.connect(this.getWorkspaceRoot());
      if ((entry.client.status as McpServerStatus) !== 'connected') {
        return {
          ok: false,
          server: entry.name,
          tool: actualToolName,
          text: '',
          error: entry.client.error || 'MCP server "' + entry.name + '" failed to connect.',
        };
      }
    }

    return entry.client.callTool(actualToolName, args);
  }

  public async addPresetServer(preset: McpPresetId): Promise<{ name: string; addedTo: string }> {
    const root = this.getWorkspaceRoot();
    let name: string;
    let config: McpServerConfig;

    switch (preset) {
      case 'playwright':
        name = 'playwright';
        config = { command: 'npx', args: ['-y', '@playwright/mcp@latest'] };
        break;
      case 'context7':
        name = 'context7';
        config = { command: 'npx', args: ['-y', '@upstash/context7-mcp@latest'] };
        break;
      case 'fetch':
        name = 'fetch';
        config = { command: 'uvx', args: ['mcp-server-fetch'] };
        break;
      case 'filesystem':
        name = 'filesystem';
        config = { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', root || '.'] };
        break;
    }

    const addedTo = await this.saveServerConfig(name, config, root ? 'workspace' : 'settings');
    this.enabledOverrides.set(name, true);
    await this.reloadConfigs(true);
    return { name, addedTo };
  }

  public async addServerInteractive(): Promise<void> {
    const picked = await vscode.window.showQuickPick(
      [
        {
          label: '$(globe) Playwright MCP (@playwright/mcp)',
          description: 'Browser automation, DOM inspection, screenshots, testing',
          id: 'preset:playwright',
        },
        {
          label: '$(book) Context7 MCP (@upstash/context7-mcp)',
          description: 'Up-to-date library documentation lookup',
          id: 'preset:context7',
        },
        {
          label: '$(cloud-download) Fetch MCP (mcp-server-fetch)',
          description: 'Fetch web pages as markdown via uvx',
          id: 'preset:fetch',
        },
        {
          label: '$(terminal) Custom Stdio MCP Server (command + args)',
          description: 'npx, uvx, node, python, or local binary',
          id: 'custom:stdio',
        },
        {
          label: '$(link) Custom HTTP / Streamable MCP Server (URL)',
          description: 'Remote or local HTTP MCP endpoint',
          id: 'custom:http',
        },
        {
          label: '$(json) Open .mcp.json Config File',
          description: 'Edit Claude Code / Codex compatible JSON directly',
          id: 'open:file',
        },
      ],
      { placeHolder: 'Add or configure an MCP server' }
    );

    if (!picked) {
      return;
    }
    if (picked.id === 'open:file') {
      await this.openConfigFile();
      return;
    }
    if (picked.id.startsWith('preset:')) {
      const preset = picked.id.slice('preset:'.length) as McpPresetId;
      const res = await this.addPresetServer(preset);
      vscode.window.showInformationMessage(
        'MCP server "' + res.name + '" added to ' + res.addedTo + ' and connecting...'
      );
      return;
    }

    const serverName = await vscode.window.showInputBox({
      prompt: 'MCP server name (e.g., playwright, github, postgres)',
      placeHolder: 'my-mcp-server',
      validateInput: (val) =>
        /^[a-zA-Z0-9_-]+$/.test(val.trim()) ? null : 'Use letters, numbers, dashes, or underscores.',
    });
    if (!serverName) {
      return;
    }

    let config: McpServerConfig;
    if (picked.id === 'custom:stdio') {
      const cmdLine = await vscode.window.showInputBox({
        prompt: 'Command and arguments to launch the MCP server',
        placeHolder: 'npx -y @playwright/mcp@latest',
      });
      if (!cmdLine || !cmdLine.trim()) {
        return;
      }
      const parts = this.splitCommandLine(cmdLine.trim());
      config = { command: parts[0], args: parts.slice(1) };
    } else {
      const url = await vscode.window.showInputBox({
        prompt: 'MCP Streamable HTTP server URL',
        placeHolder: 'http://localhost:3000/mcp',
        validateInput: (val) =>
          /^https?:\/\//i.test(val.trim()) ? null : 'URL must start with http:// or https://',
      });
      if (!url) {
        return;
      }
      config = { url: url.trim() };
    }

    const target = this.getWorkspaceRoot() ? 'workspace' : 'settings';
    const addedTo = await this.saveServerConfig(serverName.trim(), config, target);
    this.enabledOverrides.set(serverName.trim(), true);
    await this.reloadConfigs(true);
    vscode.window.showInformationMessage('MCP server "' + serverName.trim() + '" saved to ' + addedTo + '.');
  }

  public async openConfigFile(): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (!root) {
      await vscode.commands.executeCommand('workbench.action.openSettings', 'browserAiBridge.mcpServers');
      return;
    }

    const mcpPath = path.join(root, '.mcp.json');
    if (!fs.existsSync(mcpPath)) {
      const starter = {
        mcpServers: {
          playwright: {
            command: 'npx',
            args: ['-y', '@playwright/mcp@latest'],
          },
        },
      };
      fs.writeFileSync(mcpPath, JSON.stringify(starter, null, 2) + '\n', 'utf8');
      await this.reloadConfigs(true);
    }

    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(mcpPath));
    await vscode.window.showTextDocument(doc, { preview: false });
  }

  public dispose(): void {
    for (const entry of this.entries.values()) {
      entry.client.disconnect();
    }
    this.entries.clear();
    for (const d of this.disposables) {
      d.dispose();
    }
    this.onStateChangedEmitter.dispose();
  }

  private resolveServerForTool(
    serverName: string | undefined,
    toolName: string
  ): { ok: true; entry: ManagedEntry; actualToolName: string } | { ok: false; error: string } {
    const trimmedTool = toolName.trim();
    const trimmedServer = (serverName || '').trim();

    if (trimmedServer) {
      const direct = this.entries.get(trimmedServer);
      if (direct) {
        return { ok: true, entry: direct, actualToolName: trimmedTool };
      }
      return {
        ok: false,
        error: 'Unknown MCP server "' + trimmedServer + '". Configured: ' + (Array.from(this.entries.keys()).join(', ') || '(none)'),
      };
    }

    const sepMatch = trimmedTool.match(/^([a-zA-Z0-9_-]+)(?:__|\/)(.+)$/);
    if (sepMatch) {
      const byPrefix = this.entries.get(sepMatch[1]);
      if (byPrefix) {
        return { ok: true, entry: byPrefix, actualToolName: sepMatch[2] };
      }
    }

    const matches: ManagedEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.client.tools.some((t) => t.name === trimmedTool)) {
        matches.push(entry);
      }
    }
    if (matches.length === 1) {
      return { ok: true, entry: matches[0], actualToolName: trimmedTool };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        error: 'Tool "' + trimmedTool + '" exists on multiple MCP servers (' + matches.map((m) => m.name).join(', ') + '). Specify "server".',
      };
    }
    return {
      ok: false,
      error: 'MCP tool "' + trimmedTool + '" was not found on any connected server.',
    };
  }

  private readAllConfigs(): Map<string, { config: McpServerConfig; source: 'workspace' | 'settings' }> {
    const map = new Map<string, { config: McpServerConfig; source: 'workspace' | 'settings' }>();

    const cfg = vscode.workspace.getConfiguration('browserAiBridge');
    const settingsServers = cfg.get<Record<string, McpServerConfig>>('mcpServers', {});
    if (settingsServers && typeof settingsServers === 'object') {
      for (const [name, conf] of Object.entries(settingsServers)) {
        if (this.isValidConfig(conf)) {
          map.set(name, { config: conf, source: 'settings' });
        }
      }
    }

    const root = this.getWorkspaceRoot();
    if (root) {
      const candidates = [path.join(root, '.vscode', 'mcp.json'), path.join(root, '.mcp.json')];
      for (const filePath of candidates) {
        const parsed = this.readMcpJsonFile(filePath);
        for (const [name, conf] of Object.entries(parsed)) {
          if (this.isValidConfig(conf)) {
            map.set(name, { config: conf, source: 'workspace' });
          }
        }
      }
    }

    return map;
  }

  private readMcpJsonFile(filePath: string): Record<string, McpServerConfig> {
    if (!fs.existsSync(filePath)) {
      return {};
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
        mcpServers?: Record<string, McpServerConfig>;
        servers?: Record<string, McpServerConfig>;
      };
      if (parsed && typeof parsed === 'object') {
        if (parsed.mcpServers && typeof parsed.mcpServers === 'object') {
          return parsed.mcpServers;
        }
        if (parsed.servers && typeof parsed.servers === 'object') {
          return parsed.servers;
        }
      }
    } catch {
      // Ignore malformed JSON while user edits
    }
    return {};
  }

  private isValidConfig(conf: unknown): conf is McpServerConfig {
    if (!conf || typeof conf !== 'object') return false;
    const c = conf as McpServerConfig;
    return (
      (typeof c.command === 'string' && c.command.trim().length > 0) ||
      (typeof c.url === 'string' && c.url.trim().length > 0)
    );
  }

  private async saveServerConfig(
    name: string,
    config: McpServerConfig,
    target: 'workspace' | 'settings'
  ): Promise<string> {
    const root = this.getWorkspaceRoot();
    if (target === 'workspace' && root) {
      const mcpPath = path.join(root, '.mcp.json');
      let doc: { mcpServers: Record<string, McpServerConfig> } = { mcpServers: {} };
      if (fs.existsSync(mcpPath)) {
        try {
          const existing = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
          if (existing && typeof existing === 'object') {
            doc = {
              ...existing,
              mcpServers: { ...(existing.mcpServers || existing.servers || {}) },
            };
          }
        } catch {
          doc = { mcpServers: {} };
        }
      }
      doc.mcpServers[name] = config;
      fs.writeFileSync(mcpPath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
      return '.mcp.json';
    }

    const cfg = vscode.workspace.getConfiguration('browserAiBridge');
    const existing = { ...(cfg.get<Record<string, McpServerConfig>>('mcpServers', {}) || {}) };
    existing[name] = config;
    await cfg.update('mcpServers', existing, vscode.ConfigurationTarget.Global);
    return 'VS Code Settings';
  }

  private splitCommandLine(input: string): string[] {
    const tokens: string[] = [];
    let current = '';
    let quote: '"' | "'" | null = null;
    for (let i = 0; i < input.length; i++) {
      const ch = input[i];
      if (quote) {
        if (ch === quote) quote = null;
        else current += ch;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (/\s/.test(ch)) {
        if (current) {
          tokens.push(current);
          current = '';
        }
      } else {
        current += ch;
      }
    }
    if (current) tokens.push(current);
    return tokens;
  }

  private setupWatchers(): void {
    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('browserAiBridge.mcpServers')) {
          void this.reloadConfigs(true);
        }
      })
    );

    const watcher = vscode.workspace.createFileSystemWatcher('**/{.mcp.json,.vscode/mcp.json}');
    const triggerReload = () => {
      void this.reloadConfigs(true);
    };
    this.disposables.push(
      watcher,
      watcher.onDidCreate(triggerReload),
      watcher.onDidChange(triggerReload),
      watcher.onDidDelete(triggerReload)
    );
  }

  private getWorkspaceRoot(): string | null {
    const folder = vscode.workspace.workspaceFolders?.[0];
    return folder ? folder.uri.fsPath : null;
  }

  private emitState(): void {
    this.onStateChangedEmitter.fire(this.getServerStates());
  }
}
