export interface ContextFile {
  path: string;
  language: string;
  content: string;
  startLine?: number;
  endLine?: number;
}

export interface AuthMessage {
  type: 'auth';
  token: string;
}

export interface PromptMessage {
  type: 'prompt';
  id: string;
  text: string;
  contextFiles: ContextFile[];
}

export interface StreamChunkMessage {
  type: 'stream_chunk';
  id: string;
  text: string;
  done: false;
}

export interface StreamDoneMessage {
  type: 'stream_done';
  id: string;
  text: string;
  done: true;
}

export interface StatusMessage {
  type: 'status';
  connected: boolean;
  activeTabUrl: string | null;
  error: string | null;
}

export interface PingMessage {
  type: 'ping';
}

export interface PongMessage {
  type: 'pong';
}

export type BridgeIncomingMessage =
  | AuthMessage
  | StreamChunkMessage
  | StreamDoneMessage
  | StatusMessage
  | PingMessage;

export type BridgeOutgoingMessage =
  | PromptMessage
  | StatusMessage
  | PongMessage
  | { type: 'auth_ok' }
  | { type: 'auth_error'; error: string };

export interface BridgeState {
  serverRunning: boolean;
  wsUrl: string;
  clientConnected: boolean;
  activeTabUrl: string | null;
  error: string | null;
}

export type AttachmentKind =
  | 'selection'
  | 'activeFile'
  | 'openEditors'
  | 'projectTree'
  | 'wholeProject'
  | 'pickedFiles';

export interface ContextAttachmentItem {
  id: string;
  kind: AttachmentKind;
  label: string;
  files: ContextFile[];
  charCount: number;
}

export type AgentMode = 'auto' | 'ask' | 'off';

export type AgentToolAction =
  | 'read_file'
  | 'search'
  | 'list_dir'
  | 'write_file'
  | 'edit_file'
  | 'delete_file'
  | 'mcp_call';

export interface AgentToolRequest {
  action: AgentToolAction;
  path?: string;
  startLine?: number;
  endLine?: number;
  query?: string;
  content?: string;
  search?: string;
  replace?: string;
  server?: string;
  tool?: string;
  arguments?: Record<string, unknown>;
}

export interface McpServerConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  disabled?: boolean;
  timeoutMs?: number;
}

export type McpServerStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

export interface McpToolDefinition {
  server: string;
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpServerState {
  name: string;
  transport: 'stdio' | 'http';
  source: 'workspace' | 'settings';
  enabled: boolean;
  status: McpServerStatus;
  toolCount: number;
  tools: Array<{ name: string; description: string }>;
  error: string | null;
}

export interface AgentToolCall {
  requests: AgentToolRequest[];
}

export interface AgentToolResult {
  request: AgentToolRequest;
  ok: boolean;
  summary: string;
  output: string;
}
