import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { IncomingMessage } from 'http';
import { WebSocket, WebSocketServer } from 'ws';
import {
  BridgeIncomingMessage,
  BridgeOutgoingMessage,
  BridgeState,
  PromptMessage,
  StatusMessage,
  StreamChunkMessage,
  StreamDoneMessage,
} from './types';

export class BridgeServer implements vscode.Disposable {
  private wss: WebSocketServer | null = null;
  private activeClient: WebSocket | null = null;
  private host = '127.0.0.1';
  private port = 8765;
  private authToken = '';
  private activeTabUrl: string | null = null;
  private lastError: string | null = null;

  private readonly onStateChangedEmitter = new vscode.EventEmitter<BridgeState>();
  public readonly onStateChanged = this.onStateChangedEmitter.event;

  private readonly onStreamChunkEmitter = new vscode.EventEmitter<StreamChunkMessage>();
  public readonly onStreamChunk = this.onStreamChunkEmitter.event;

  private readonly onStreamDoneEmitter = new vscode.EventEmitter<StreamDoneMessage>();
  public readonly onStreamDone = this.onStreamDoneEmitter.event;

  private readonly onErrorMessageEmitter = new vscode.EventEmitter<string>();
  public readonly onErrorMessage = this.onErrorMessageEmitter.event;

  constructor(private readonly context: vscode.ExtensionContext) {}

  public async start(): Promise<void> {
    this.stop();

    const config = vscode.workspace.getConfiguration('browserAiBridge');
    this.host = config.get<string>('host', '127.0.0.1') || '127.0.0.1';
    this.port = config.get<number>('port', 8765) || 8765;
    this.authToken = await this.resolveAuthToken(config);
    this.lastError = null;

    try {
      this.wss = new WebSocketServer({
        host: this.host,
        port: this.port,
      });

      this.wss.on('listening', () => {
        this.lastError = null;
        this.emitState();
      });

      this.wss.on('error', (err: Error) => {
        this.lastError = `WebSocket server error: ${err.message}`;
        this.emitState();
        vscode.window.showErrorMessage(`Browser AI Bridge: ${this.lastError}`);
      });

      this.wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
        this.handleConnection(ws, req);
      });

      this.emitState();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.lastError = `Failed to start server: ${message}`;
      this.emitState();
    }
  }

  public stop(): void {
    if (this.activeClient) {
      try {
        this.activeClient.close(1001, 'Server restarting');
      } catch {
        // Ignore close errors
      }
      this.activeClient = null;
    }

    if (this.wss) {
      try {
        this.wss.close();
      } catch {
        // Ignore close errors
      }
      this.wss = null;
    }

    this.activeTabUrl = null;
    this.emitState();
  }

  public getAuthToken(): string {
    return this.authToken;
  }

  public getState(): BridgeState {
    return {
      serverRunning: this.wss !== null,
      wsUrl: `ws://${this.host}:${this.port}`,
      clientConnected: this.activeClient !== null && this.activeClient.readyState === WebSocket.OPEN,
      activeTabUrl: this.activeTabUrl,
      error: this.lastError,
    };
  }

  public sendPrompt(message: PromptMessage): boolean {
    if (!this.activeClient || this.activeClient.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.sendRaw(this.activeClient, message);
    return true;
  }

  public dispose(): void {
    this.stop();
    this.onStateChangedEmitter.dispose();
    this.onStreamChunkEmitter.dispose();
    this.onStreamDoneEmitter.dispose();
    this.onErrorMessageEmitter.dispose();
  }

  private async resolveAuthToken(config: vscode.WorkspaceConfiguration): Promise<string> {
    const configured = (config.get<string>('authToken', '') || '').trim();
    if (configured.length > 0) {
      return configured;
    }

    const secretKey = 'browserAiBridge.generatedToken';
    const secretStored = (await this.context.secrets.get(secretKey))?.trim();
    if (secretStored && secretStored.length > 0) {
      return secretStored;
    }

    // Migrate any legacy globalState token into VS Code SecretStorage
    const legacyStored = this.context.globalState.get<string>(secretKey)?.trim();
    if (legacyStored && legacyStored.length > 0) {
      await this.context.secrets.store(secretKey, legacyStored);
      await this.context.globalState.update(secretKey, undefined);
      return legacyStored;
    }

    const generated = crypto.randomBytes(24).toString('hex');
    await this.context.secrets.store(secretKey, generated);
    return generated;
  }

  private handleConnection(ws: WebSocket, req: IncomingMessage): void {
    // Only permit browser extension origins; reject web pages, file://, null, etc.
    const origin = (req.headers.origin || '').trim().toLowerCase();
    const isAllowedExtensionOrigin =
      origin.startsWith('chrome-extension://') ||
      origin.startsWith('moz-extension://') ||
      origin.startsWith('safari-web-extension://') ||
      origin.startsWith('extension://');
    if (origin && !isAllowedExtensionOrigin) {
      ws.close(4003, 'Origin is forbidden');
      return;
    }

    let authenticated = false;

    const authTimeout = setTimeout(() => {
      if (!authenticated) {
        this.sendRaw(ws, { type: 'auth_error', error: 'Authentication timeout' });
        ws.close(4001, 'Authentication timeout');
      }
    }, 5000);

    ws.on('message', (data) => {
      let msg: BridgeIncomingMessage;
      try {
        msg = JSON.parse(data.toString('utf8')) as BridgeIncomingMessage;
      } catch {
        return;
      }

      if (!authenticated) {
        if (msg.type === 'auth' && this.verifyToken(msg.token)) {
          authenticated = true;
          clearTimeout(authTimeout);

          // Replace previous browser extension client cleanly
          if (this.activeClient && this.activeClient !== ws) {
            try {
              this.activeClient.close(4000, 'Replaced by new extension connection');
            } catch {
              // Ignore
            }
          }

          this.activeClient = ws;
          this.lastError = null;
          this.sendRaw(ws, { type: 'auth_ok' });
          this.emitState();
        } else {
          clearTimeout(authTimeout);
          this.sendRaw(ws, { type: 'auth_error', error: 'Invalid auth token' });
          ws.close(4001, 'Unauthorized');
        }
        return;
      }

      this.handleAuthenticatedMessage(ws, msg);
    });

    ws.on('close', () => {
      clearTimeout(authTimeout);
      if (this.activeClient === ws) {
        this.activeClient = null;
        this.activeTabUrl = null;
        this.emitState();
      }
    });

    ws.on('error', () => {
      clearTimeout(authTimeout);
    });
  }

  private handleAuthenticatedMessage(ws: WebSocket, msg: BridgeIncomingMessage): void {
    switch (msg.type) {
      case 'ping':
        this.sendRaw(ws, { type: 'pong' });
        break;
      case 'status':
        this.handleStatusMessage(msg);
        break;
      case 'stream_chunk':
        this.onStreamChunkEmitter.fire(msg);
        break;
      case 'stream_done':
        this.onStreamDoneEmitter.fire(msg);
        break;
      default:
        break;
    }
  }

  private handleStatusMessage(msg: StatusMessage): void {
    this.activeTabUrl = msg.activeTabUrl || null;
    this.lastError = msg.error || null;
    if (msg.error) {
      this.onErrorMessageEmitter.fire(msg.error);
    }
    this.emitState();
  }

  private verifyToken(candidate: unknown): boolean {
    if (typeof candidate !== 'string' || !this.authToken) {
      return false;
    }
    const a = Buffer.from(candidate, 'utf8');
    const b = Buffer.from(this.authToken, 'utf8');
    if (a.length !== b.length) {
      return false;
    }
    return crypto.timingSafeEqual(a, b);
  }

  private sendRaw(ws: WebSocket, payload: BridgeOutgoingMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  private emitState(): void {
    this.onStateChangedEmitter.fire(this.getState());
  }
}
