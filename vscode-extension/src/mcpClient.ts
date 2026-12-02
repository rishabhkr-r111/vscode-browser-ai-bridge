import { ChildProcess, spawn } from 'child_process';
import * as http from 'http';
import * as https from 'https';
import * as path from 'path';
import { McpServerConfig, McpServerStatus, McpToolDefinition } from './types';

const MCP_PROTOCOL_VERSION = '2024-11-05';
const DEFAULT_INIT_TIMEOUT_MS = 30000;
const DEFAULT_CALL_TIMEOUT_MS = 60000;
const MAX_TOOL_OUTPUT_CHARS = 24000;

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface McpToolCallResult {
  ok: boolean;
  server: string;
  tool: string;
  text: string;
  error?: string;
}

export class McpClient {
  public status: McpServerStatus = 'disconnected';
  public error: string | null = null;
  public tools: McpToolDefinition[] = [];
  public readonly transport: 'stdio' | 'http';

  private proc: ChildProcess | null = null;
  private stdoutBuffer: Buffer = Buffer.alloc(0);
  private stderrTail: string[] = [];
  private nextRequestId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private sessionId: string | null = null;
  private connectPromise: Promise<void> | null = null;

  constructor(
    public readonly name: string,
    public config: McpServerConfig,
    private readonly onStateChange: () => void
  ) {
    this.transport = config.url ? 'http' : 'stdio';
  }

  public async connect(workspaceRoot: string | null): Promise<void> {
    if (this.connectPromise) {
      return this.connectPromise;
    }
    this.connectPromise = this.connectInternal(workspaceRoot).finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  public disconnect(): void {
    this.failAllPending(new Error('MCP server disconnected.'));
    this.sessionId = null;
    this.tools = [];
    this.status = 'disconnected';
    this.error = null;
    this.stdoutBuffer = Buffer.alloc(0);

    const proc = this.proc;
    this.proc = null;
    if (proc && !proc.killed) {
      try {
        if (process.platform === 'win32' && proc.pid) {
          spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true });
        } else {
          proc.kill('SIGTERM');
        }
      } catch {
        // Ignore termination errors
      }
    }
  }

  public async callTool(toolName: string, args?: Record<string, unknown>): Promise<McpToolCallResult> {
    try {
      const timeoutMs = this.config.timeoutMs || DEFAULT_CALL_TIMEOUT_MS;
      const raw = (await this.sendRpcRequest(
        'tools/call',
        {
          name: toolName,
          arguments: args && typeof args === 'object' ? args : {},
        },
        timeoutMs
      )) as {
        content?: Array<{
          type?: string;
          text?: string;
          mimeType?: string;
          data?: string;
          uri?: string;
          resource?: { uri?: string; text?: string; mimeType?: string };
        }>;
        structuredContent?: unknown;
        isError?: boolean;
      };

      const text = this.formatToolOutput(raw);
      if (raw && raw.isError) {
        return { ok: false, server: this.name, tool: toolName, text, error: text || 'MCP tool error.' };
      }
      return { ok: true, server: this.name, tool: toolName, text };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, server: this.name, tool: toolName, text: '', error: message };
    }
  }

  private async connectInternal(workspaceRoot: string | null): Promise<void> {
    this.disconnect();
    this.status = 'connecting';
    this.error = null;
    this.onStateChange();

    try {
      if (this.transport === 'stdio') {
        this.startStdioProcess(workspaceRoot);
      }

      const initTimeout = this.config.timeoutMs || DEFAULT_INIT_TIMEOUT_MS;
      await this.sendRpcRequest(
        'initialize',
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'vscode-browser-ai-bridge', version: '1.3.0' },
        },
        initTimeout
      );

      await this.sendRpcNotification('notifications/initialized', {});

      const discovered: McpToolDefinition[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10; page++) {
        const res = (await this.sendRpcRequest(
          'tools/list',
          cursor ? { cursor } : {},
          initTimeout
        )) as {
          tools?: Array<{ name?: string; description?: string; inputSchema?: Record<string, unknown> }>;
          nextCursor?: string;
        };

        if (Array.isArray(res?.tools)) {
          for (const t of res.tools) {
            if (t && typeof t.name === 'string' && t.name.trim()) {
              discovered.push({
                server: this.name,
                name: t.name.trim(),
                description: typeof t.description === 'string' ? t.description.trim() : '',
                inputSchema: t.inputSchema,
              });
            }
          }
        }
        cursor = typeof res?.nextCursor === 'string' && res.nextCursor ? res.nextCursor : undefined;
        if (!cursor) break;
      }

      this.tools = discovered;
      this.status = 'connected';
      this.error = null;
      this.onStateChange();
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const hint = this.stderrTail.length > 0 ? ' (' + this.stderrTail.slice(-2).join(' | ') + ')' : '';
      this.disconnect();
      this.status = 'error';
      this.error = (rawMsg + hint).slice(0, 320);
      this.onStateChange();
    }
  }

  private startStdioProcess(workspaceRoot: string | null): void {
    const cmd = (this.config.command || '').trim();
    if (!cmd) {
      throw new Error('Missing "command" in MCP stdio config.');
    }
    const cwd = this.config.cwd
      ? path.isAbsolute(this.config.cwd)
        ? this.config.cwd
        : path.resolve(workspaceRoot || process.cwd(), this.config.cwd)
      : workspaceRoot || process.cwd();
    const env: NodeJS.ProcessEnv = { ...process.env, ...(this.config.env || {}) };
    const args = Array.isArray(this.config.args) ? this.config.args.map(String) : [];

    const proc = spawn(cmd, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
      windowsHide: true,
    });

    this.proc = proc;
    this.stdoutBuffer = Buffer.alloc(0);
    this.stderrTail = [];

    proc.stdout?.on('data', (chunk: Buffer) => this.handleStdout(chunk));
    proc.stderr?.on('data', (chunk: Buffer) => {
      const lines = chunk.toString('utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      for (const line of lines) {
        this.stderrTail.push(line);
        if (this.stderrTail.length > 10) this.stderrTail.shift();
      }
    });

    proc.on('error', (err: Error) => {
      this.failAllPending(new Error('Process error: ' + err.message));
      if (this.proc === proc) {
        this.proc = null;
        this.status = 'error';
        this.error = 'Failed to spawn "' + cmd + '": ' + err.message;
        this.onStateChange();
      }
    });

    proc.on('exit', (code, signal) => {
      const reason = 'MCP exited (code=' + String(code ?? 'null') + ', signal=' + String(signal ?? 'null') + ')';
      this.failAllPending(new Error(reason));
      if (this.proc === proc) {
        this.proc = null;
        if (this.status === 'connected') {
          this.status = 'disconnected';
          this.error = reason;
          this.tools = [];
          this.onStateChange();
        }
      }
    });
  }

  private handleStdout(chunk: Buffer): void {
    this.stdoutBuffer = Buffer.concat([this.stdoutBuffer, chunk]);
    while (this.stdoutBuffer.length > 0) {
      const head = this.stdoutBuffer.toString('utf8', 0, Math.min(this.stdoutBuffer.length, 64));
      if (/^Content-Length:/i.test(head)) {
        const sep = this.stdoutBuffer.indexOf('\r\n\r\n');
        if (sep === -1) return;
        const m = this.stdoutBuffer.toString('utf8', 0, sep).match(/Content-Length:\s*(\d+)/i);
        if (!m) {
          this.stdoutBuffer = this.stdoutBuffer.subarray(sep + 4);
          continue;
        }
        const len = parseInt(m[1], 10);
        const start = sep + 4;
        if (this.stdoutBuffer.length < start + len) return;
        const body = this.stdoutBuffer.toString('utf8', start, start + len);
        this.stdoutBuffer = this.stdoutBuffer.subarray(start + len);
        this.handleRpcLine(body);
        continue;
      }

      const nl = this.stdoutBuffer.indexOf(0x0a);
      if (nl === -1) return;
      const line = this.stdoutBuffer.toString('utf8', 0, nl).trim();
      this.stdoutBuffer = this.stdoutBuffer.subarray(nl + 1);
      if (line) this.handleRpcLine(line);
    }
  }

  private handleRpcLine(line: string): void {
    if (!line.startsWith('{')) return;
    let msg: JsonRpcResponse;
    try {
      msg = JSON.parse(line) as JsonRpcResponse;
    } catch {
      return;
    }
    if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(msg.error.message || 'JSON-RPC error ' + String(msg.error.code ?? '')));
      } else {
        entry.resolve(msg.result);
      }
    }
  }

  private async sendRpcRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number
  ): Promise<unknown> {
    const id = this.nextRequestId++;
    const payload = { jsonrpc: '2.0', id, method, params };

    if (this.transport === 'http') {
      return this.sendHttpRpc(payload, timeoutMs, true);
    }
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
      throw new Error('MCP server "' + this.name + '" is not running.');
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('MCP "' + method + '" timed out after ' + String(Math.round(timeoutMs / 1000)) + 's.'));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.proc!.stdin!.write(JSON.stringify(payload) + '\n', 'utf8');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async sendRpcNotification(method: string, params: Record<string, unknown>): Promise<void> {
    const payload = { jsonrpc: '2.0', method, params };
    if (this.transport === 'http') {
      try {
        await this.sendHttpRpc(payload, 10000, false);
      } catch {
        // Ignore optional notification failure on HTTP servers
      }
      return;
    }
    if (this.proc && this.proc.stdin && !this.proc.stdin.destroyed) {
      this.proc.stdin.write(JSON.stringify(payload) + '\n', 'utf8');
    }
  }

  private sendHttpRpc(
    payload: Record<string, unknown>,
    timeoutMs: number,
    expectResponse: boolean
  ): Promise<unknown> {
    const rawUrl = (this.config.url || '').trim();
    if (!rawUrl) return Promise.reject(new Error('Missing "url" in MCP HTTP config.'));

    const urlObj = new URL(rawUrl);
    const body = JSON.stringify(payload);
    const isHttps = urlObj.protocol === 'https:';
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'Content-Length': String(Buffer.byteLength(body, 'utf8')),
      ...(this.config.headers || {}),
    };
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;

    const reqOptions: http.RequestOptions = {
      protocol: urlObj.protocol,
      hostname: urlObj.hostname,
      port: urlObj.port || (isHttps ? 443 : 80),
      path: urlObj.pathname + urlObj.search,
      method: 'POST',
      headers,
      timeout: timeoutMs,
    };

    return new Promise((resolve, reject) => {
      const onResponse = (res: http.IncomingMessage) => {
          const sid = res.headers['mcp-session-id'];
          if (typeof sid === 'string' && sid.trim()) this.sessionId = sid.trim();
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            const code = res.statusCode || 0;
            const text = Buffer.concat(chunks).toString('utf8').trim();
            if (code < 200 || code >= 300) {
              reject(new Error('HTTP ' + String(code) + ': ' + (text.slice(0, 200) || res.statusMessage || 'Failed')));
              return;
            }
            if (!expectResponse || code === 202 || code === 204 || !text) {
              resolve(undefined);
              return;
            }
            const ct = String(res.headers['content-type'] || '').toLowerCase();
            const parsed = ct.includes('text/event-stream')
              ? this.parseSse(text, payload.id as number)
              : this.safeParse(text);
            if (!parsed) {
              reject(new Error('Invalid JSON-RPC response from HTTP MCP server.'));
              return;
            }
            if (parsed.error) {
              reject(new Error(parsed.error.message || 'JSON-RPC error ' + String(parsed.error.code ?? '')));
              return;
            }
            resolve(parsed.result);
          });
        };
      const req = isHttps ? https.request(reqOptions, onResponse) : http.request(reqOptions, onResponse);
      req.on('timeout', () => req.destroy(new Error('HTTP MCP request timed out.')));
      req.on('error', (err) => reject(err));
      req.write(body);
      req.end();
    });
  }

  private parseSse(raw: string, expectedId: number): JsonRpcResponse | null {
    let last: JsonRpcResponse | null = null;
    for (const line of raw.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      const parsed = this.safeParse(data);
      if (parsed) {
        last = parsed;
        if (parsed.id === expectedId) return parsed;
      }
    }
    return last;
  }

  private safeParse(raw: string): JsonRpcResponse | null {
    try {
      return JSON.parse(raw) as JsonRpcResponse;
    } catch {
      return null;
    }
  }

  private failAllPending(err: Error): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  private formatToolOutput(raw: {
    content?: Array<{
      type?: string;
      text?: string;
      mimeType?: string;
      data?: string;
      uri?: string;
      resource?: { uri?: string; text?: string; mimeType?: string };
    }>;
    structuredContent?: unknown;
  }): string {
    const parts: string[] = [];
    if (Array.isArray(raw?.content)) {
      for (const item of raw.content) {
        if (!item || typeof item !== 'object') continue;
        if (item.type === 'text' && typeof item.text === 'string') {
          parts.push(item.text);
        } else if (item.type === 'image') {
          const kb = item.data ? Math.round((item.data.length * 3) / 4 / 1024) : 0;
          parts.push('[Image: ' + (item.mimeType || 'image/png') + ', ~' + String(kb) + ' KB omitted]');
        } else if (item.type === 'resource' && item.resource) {
          const label = item.resource.uri ? 'Resource (' + item.resource.uri + '):' : 'Resource:';
          parts.push(label + '\n' + (item.resource.text || '[binary ' + (item.resource.mimeType || '') + ']'));
        } else if (item.type === 'resource_link' && item.uri) {
          parts.push('[Resource link: ' + item.uri + ']');
        } else {
          parts.push(JSON.stringify(item));
        }
      }
    }
    if (parts.length === 0 && raw?.structuredContent !== undefined) {
      parts.push(JSON.stringify(raw.structuredContent, null, 2));
    }
    if (parts.length === 0) {
      parts.push(raw ? JSON.stringify(raw, null, 2) : '(Empty MCP response)');
    }
    const out = parts.join('\n\n');
    if (out.length > MAX_TOOL_OUTPUT_CHARS) {
      return out.slice(0, MAX_TOOL_OUTPUT_CHARS) + '\n\n... [Truncated at ' + String(MAX_TOOL_OUTPUT_CHARS) + ' chars]';
    }
    return out;
  }
}
