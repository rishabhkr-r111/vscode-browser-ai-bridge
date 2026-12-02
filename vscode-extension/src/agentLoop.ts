import { McpManager } from './mcpManager';
import { AgentToolCall, AgentToolRequest, AgentToolResult, McpToolDefinition } from './types';
import { WorkspaceContext } from './workspaceContext';

export type ToolParseResult =
  | { status: 'none' }
  | { status: 'ok'; toolCall: AgentToolCall }
  | { status: 'error'; error: string };

export class AgentLoop {
  constructor(
    private readonly workspaceContext: WorkspaceContext,
    private readonly mcpManager?: McpManager
  ) {}

  public isMutatingRequest(req: AgentToolRequest): boolean {
    return (
      req.action === 'write_file' ||
      req.action === 'edit_file' ||
      req.action === 'delete_file'
    );
  }

  public isMcpRequest(req: AgentToolRequest): boolean {
    return req.action === 'mcp_call';
  }

  public hasMutatingRequests(toolCall: AgentToolCall): boolean {
    return toolCall.requests.some((r) => this.isMutatingRequest(r));
  }

  public hasMcpRequests(toolCall: AgentToolCall): boolean {
    return toolCall.requests.some((r) => this.isMcpRequest(r));
  }

  public buildAgentPreamble(includeFullTree: boolean, includeMcpTools = true): string {
    const sections: string[] = [];

    if (includeFullTree && this.workspaceContext.getWorkspaceRoot()) {
      const { tree, fileCount } = this.workspaceContext.buildProjectTree(350);
      sections.push(
        '### Workspace File Tree (' + String(fileCount) + ' files)\n```text\n' + tree + '\n```'
      );
    }

    const mcpTools = includeMcpTools && this.mcpManager ? this.mcpManager.getConnectedTools() : [];
    const mcpExampleLine =
      mcpTools.length > 0
        ? '    { "action": "mcp_call", "server": "playwright", "tool": "tool_name", "arguments": {} }'
        : null;

    const protocolLines = [
      '### Workspace & MCP Tool Protocol',
      'You are connected to a local VS Code bridge that can read, search, create, update, and delete files in the user\'s workspace' +
        (mcpTools.length > 0 ? ' AND invoke connected MCP server tools.' : '.') +
        ' Whenever you need to call any tool, reply ONLY with a single JSON code block using this exact format:',
      '```json',
      '{',
      '  "bridge_tool_call": true,',
      '  "requests": [',
      '    { "action": "read_file", "path": "src/app.ts", "startLine": 1, "endLine": 250 },',
      '    { "action": "search", "query": "symbolName" },',
      '    { "action": "list_dir", "path": "src" },',
      '    { "action": "edit_file", "path": "src/app.ts", "search": "exact old lines", "replace": "new lines" },',
      '    { "action": "write_file", "path": "src/newFile.ts", "content": "full file content" },',
      '    { "action": "delete_file", "path": "src/obsolete.ts" }' + (mcpExampleLine ? ',' : ''),
      ...(mcpExampleLine ? [mcpExampleLine] : []),
      '  ]',
      '}',
      '```',
      'Critical formatting rules:',
      '- Always read an existing file before editing it. Prefer `edit_file` for targeted changes and `write_file` for new files or full rewrites.',
      '- For large file rewrites (>150 lines), emit ONLY ONE `write_file` or `edit_file` per tool call round so output is never truncated.',
      '- IMPORTANT: Inside JSON string values (`content`, `search`, `replace`), ALWAYS escape backtick characters as `\\u0060` (never write literal triple backticks inside a JSON string, or the web UI code block will break).',
      '- Once all needed tool calls are complete, reply normally (without a `bridge_tool_call` block) summarizing what you did.',
    ];
    sections.push(protocolLines.join('\n'));

    if (mcpTools.length > 0) {
      sections.push(this.formatMcpToolsCatalog(mcpTools));
    }

    return sections.join('\n\n');
  }

  public buildMcpToolsCatalogMessage(): string {
    const mcpTools = this.mcpManager ? this.mcpManager.getConnectedTools() : [];
    if (mcpTools.length === 0) {
      return '';
    }
    return this.formatMcpToolsCatalog(mcpTools);
  }

  private formatMcpToolsCatalog(tools: McpToolDefinition[]): string {
    const lines: string[] = [
      '### Connected MCP Tools (' + String(tools.length) + ')',
      'Invoke any tool below using `{ "action": "mcp_call", "server": "<server>", "tool": "<name>", "arguments": { ... } }` (* = required):',
    ];

    for (const t of tools) {
      const desc = t.description ? t.description.replace(/\s+/g, ' ').slice(0, 120) : 'No description';
      const argsSummary = this.summarizeSchema(t.inputSchema);
      lines.push(
        '- `' + t.server + '` / `' + t.name + '`: ' + desc + (argsSummary ? ' | args: ' + argsSummary : '')
      );
    }

    return lines.join('\n');
  }

  private summarizeSchema(schema?: Record<string, unknown>): string {
    if (!schema || typeof schema !== 'object') {
      return '';
    }
    const props = schema.properties as Record<string, { type?: string; enum?: unknown[] }> | undefined;
    if (!props || typeof props !== 'object') {
      return '';
    }
    const required = new Set<string>(Array.isArray(schema.required) ? schema.required.map(String) : []);
    const keys = Object.keys(props);
    if (keys.length === 0) {
      return '{}';
    }
    const parts = keys.slice(0, 10).map((key) => {
      const p = props[key] || {};
      const typeStr = Array.isArray(p.enum)
        ? p.enum.slice(0, 4).map((v) => JSON.stringify(v)).join('|')
        : p.type || 'any';
      return key + (required.has(key) ? '*' : '') + ': ' + typeStr;
    });
    if (keys.length > 10) {
      parts.push('+' + String(keys.length - 10) + ' more');
    }
    return '{ ' + parts.join(', ') + ' }';
  }

  public parseToolCall(markdown: string): ToolParseResult {
    if (!markdown || !markdown.includes('bridge_tool_call')) {
      return { status: 'none' };
    }

    const toolJsonKeyRegex = /"bridge_tool_call"\s*:/;
    let sawToolJsonCandidate = false;
    let lastJsonError: string | null = null;

    // 1. Match code fences with 3 or more backticks (using backreference \1)
    const fenceRegex = /(`{3,})[a-zA-Z0-9_+-]*\s*\n([\s\S]*?)\1/gi;
    let match: RegExpExecArray | null;

    while ((match = fenceRegex.exec(markdown)) !== null) {
      const candidate = match[2].trim();
      if (!toolJsonKeyRegex.test(candidate)) {
        continue;
      }
      sawToolJsonCandidate = true;
      const attempt = this.tryParseToolPayload(candidate);
      if (attempt.ok) {
        return { status: 'ok', toolCall: attempt.toolCall };
      }
      lastJsonError = attempt.error;
    }

    // 2. Fallback: scan balanced JSON objects starting at each '{'
    for (let i = 0; i < markdown.length; i++) {
      if (markdown[i] !== '{') continue;
      let depth = 0;
      let inString = false;
      let escaped = false;

      for (let j = i; j < markdown.length; j++) {
        const ch = markdown[j];
        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (ch === '\\') {
            escaped = true;
          } else if (ch === '"') {
            inString = false;
          }
          continue;
        }

        if (ch === '"') {
          inString = true;
        } else if (ch === '{') {
          depth++;
        } else if (ch === '}') {
          depth--;
          if (depth === 0) {
            const candidate = markdown.slice(i, j + 1);
            if (toolJsonKeyRegex.test(candidate)) {
              sawToolJsonCandidate = true;
              const attempt = this.tryParseToolPayload(candidate);
              if (attempt.ok) {
                return { status: 'ok', toolCall: attempt.toolCall };
              }
              lastJsonError = attempt.error;
            }
            break;
          }
        }
      }
    }

    // Avoid false-positive parse errors when prose merely mentions bridge_tool_call
    const looksLikeTruncatedToolJson = /\{[\s\S]*"bridge_tool_call"\s*:/.test(markdown);
    if (!sawToolJsonCandidate && !looksLikeTruncatedToolJson) {
      return { status: 'none' };
    }

    return {
      status: 'error',
      error:
        lastJsonError ||
        'Tool call JSON appears truncated or broken (likely due to unescaped triple backticks or oversized multi-file payload).',
    };
  }

  public async executeToolCall(toolCall: AgentToolCall): Promise<AgentToolResult[]> {
    const cappedRequests = toolCall.requests.slice(0, 8);
    const results: AgentToolResult[] = [];

    for (const req of cappedRequests) {
      if (req.action === 'read_file') {
        const targetPath = req.path || '';
        const res = this.workspaceContext.readWorkspaceFile(targetPath, req.startLine, req.endLine);
        if (res.ok) {
          const rangeLabel =
            req.startLine || req.endLine ? `:${req.startLine || 1}-${req.endLine || res.totalLines}` : '';
          results.push({
            request: req,
            ok: true,
            summary: `Read \`${res.path}${rangeLabel}\` (${res.totalLines} lines)`,
            output: `#### Read \`${res.path}\` (total lines: ${res.totalLines})\n\`\`\`${res.language}\n${res.content}\n\`\`\``,
          });
        } else {
          results.push({
            request: req,
            ok: false,
            summary: `Failed to read \`${targetPath}\`: ${res.error}`,
            output: `#### Read \`${targetPath}\`\nError: ${res.error}`,
          });
        }
        continue;
      }

      if (req.action === 'search') {
        const query = req.query || '';
        const res = this.workspaceContext.searchWorkspace(query, 40);
        if (res.ok) {
          const body = res.matches.length > 0 ? res.matches.join('\n') : '(No matches found)';
          results.push({
            request: req,
            ok: true,
            summary: `Searched "${query}" (${res.matches.length} matches)`,
            output: `#### Search \`${query}\`\n\`\`\`text\n${body}\n\`\`\``,
          });
        } else {
          results.push({
            request: req,
            ok: false,
            summary: `Search failed for "${query}": ${res.error}`,
            output: `#### Search \`${query}\`\nError: ${res.error}`,
          });
        }
        continue;
      }

      if (req.action === 'list_dir') {
        const dirPath = req.path || '.';
        const res = this.workspaceContext.listWorkspaceDir(req.path || '');
        if (res.ok) {
          const body = res.entries.length > 0 ? res.entries.join('\n') : '(Empty directory)';
          results.push({
            request: req,
            ok: true,
            summary: `Listed \`${dirPath}\` (${res.entries.length} entries)`,
            output: `#### Directory \`${dirPath}\`\n\`\`\`text\n${body}\n\`\`\``,
          });
        } else {
          results.push({
            request: req,
            ok: false,
            summary: `Failed to list \`${dirPath}\`: ${res.error}`,
            output: `#### Directory \`${dirPath}\`\nError: ${res.error}`,
          });
        }
        continue;
      }

      if (req.action === 'write_file') {
        const targetPath = req.path || '';
        const res = await this.workspaceContext.writeWorkspaceFile(targetPath, req.content ?? '');
        if (res.ok) {
          const verb = res.created ? 'Created' : 'Overwrote';
          results.push({
            request: req,
            ok: true,
            summary: `${verb} \`${res.path}\``,
            output: `#### Write \`${res.path}\`\nSuccess: ${verb} file on disk.`,
          });
        } else {
          results.push({
            request: req,
            ok: false,
            summary: `Failed to write \`${targetPath}\`: ${res.error}`,
            output: `#### Write \`${targetPath}\`\nError: ${res.error}`,
          });
        }
        continue;
      }

      if (req.action === 'edit_file') {
        const targetPath = req.path || '';
        const res = await this.workspaceContext.editWorkspaceFile(
          targetPath,
          req.search || '',
          req.replace ?? ''
        );
        if (res.ok) {
          results.push({
            request: req,
            ok: true,
            summary: `Edited \`${res.path}\``,
            output: `#### Edit \`${res.path}\`\nSuccess: Patch applied and saved.`,
          });
        } else {
          results.push({
            request: req,
            ok: false,
            summary: `Failed to edit \`${targetPath}\`: ${res.error}`,
            output: `#### Edit \`${targetPath}\`\nError: ${res.error}`,
          });
        }
        continue;
      }

      if (req.action === 'delete_file') {
        const targetPath = req.path || '';
        const res = await this.workspaceContext.deleteWorkspaceFile(targetPath);
        if (res.ok) {
          results.push({
            request: req,
            ok: true,
            summary: 'Deleted `' + res.path + '` (moved to trash)',
            output: '#### Delete `' + res.path + '`\nSuccess: File moved to trash.',
          });
        } else {
          results.push({
            request: req,
            ok: false,
            summary: 'Failed to delete `' + targetPath + '`: ' + String(res.error),
            output: '#### Delete `' + targetPath + '`\nError: ' + String(res.error),
          });
        }
        continue;
      }

      if (req.action === 'mcp_call') {
        const serverLabel = req.server || 'auto';
        const toolLabel = req.tool || '';
        if (!this.mcpManager) {
          results.push({
            request: req,
            ok: false,
            summary: 'MCP unavailable for `' + serverLabel + '/' + toolLabel + '`',
            output: '#### MCP `' + serverLabel + '/' + toolLabel + '`\nError: MCP manager is not initialized.',
          });
          continue;
        }
        const res = await this.mcpManager.callTool(req.server, toolLabel, req.arguments);
        if (res.ok) {
          const fence = res.text.includes('```') ? '````' : '```';
          results.push({
            request: req,
            ok: true,
            summary: 'MCP `' + res.server + '/' + res.tool + '` succeeded',
            output: '#### MCP `' + res.server + '/' + res.tool + '`\n' + fence + 'text\n' + res.text + '\n' + fence,
          });
        } else {
          results.push({
            request: req,
            ok: false,
            summary: 'MCP `' + res.server + '/' + res.tool + '` failed: ' + String(res.error),
            output: '#### MCP `' + res.server + '/' + res.tool + '`\nError: ' + String(res.error),
          });
        }
      }
    }

    return results;
  }

  public formatToolResultsMessage(results: AgentToolResult[], round: number, maxRounds: number): string {
    const remaining = maxRounds - round;
    const footer =
      remaining > 0
        ? `Continue with your final summary, or emit another \`bridge_tool_call\` block if more reads/edits are needed (${remaining} round(s) remaining). Remember: 1 large file per round and escape backticks as \`\\u0060\`.`
        : 'You have reached the maximum tool rounds for this turn. Provide your final summary now.';

    return [
      `### Workspace Tool Results (Round ${round}/${maxRounds})`,
      ...results.map((r) => r.output),
      footer,
    ].join('\n\n');
  }

  public formatParseErrorRecovery(error: string, round: number, maxRounds: number): string {
    return [
      `### Workspace Tool Parse Error (Round ${round}/${maxRounds})`,
      `Your previous \`bridge_tool_call\` JSON could not be parsed: ${error}`,
      'Please retry with valid JSON:',
      '1. Send ONLY ONE file modification (`edit_file` or `write_file`) per tool call so it does not truncate.',
      '2. Escape EVERY backtick inside JSON strings as `\\u0060` (never include raw triple backticks inside JSON strings).',
    ].join('\n\n');
  }

  public describeRequest(req: AgentToolRequest): string {
    if (req.action === 'read_file') {
      const range =
        req.startLine || req.endLine ? ` (lines ${req.startLine || 1}-${req.endLine || 'end'})` : '';
      return `Read: ${req.path || '(missing path)'}${range}`;
    }
    if (req.action === 'search') {
      return `Search: "${req.query || ''}"`;
    }
    if (req.action === 'list_dir') {
      return `List dir: ${req.path || '.'}`;
    }
    if (req.action === 'write_file') {
      const chars = (req.content || '').length;
      return `Write: ${req.path || '(missing path)'} (${chars} chars)`;
    }
    if (req.action === 'edit_file') {
      return `Edit: ${req.path || '(missing path)'}`;
    }
    if (req.action === 'mcp_call') {
      const target = req.server ? `${req.server}/${req.tool || ''}` : req.tool || '(missing tool)';
      const argStr = req.arguments && Object.keys(req.arguments).length > 0
        ? ' ' + JSON.stringify(req.arguments).slice(0, 120)
        : '';
      return `MCP: ${target}${argStr}`;
    }
    return `Delete: ${req.path || '(missing path)'}`;
  }

  private tryParseToolPayload(
    rawJson: string
  ): { ok: true; toolCall: AgentToolCall } | { ok: false; error: string } {
    try {
      const obj = JSON.parse(rawJson);
      if (!obj || obj.bridge_tool_call !== true || !Array.isArray(obj.requests)) {
        return { ok: false, error: 'Missing "bridge_tool_call": true or "requests" array.' };
      }

      const validRequests: AgentToolRequest[] = [];
      for (const item of obj.requests) {
        if (!item || typeof item !== 'object') {
          continue;
        }
        if (item.action === 'read_file' && typeof item.path === 'string' && item.path.trim()) {
          validRequests.push({
            action: 'read_file',
            path: item.path.trim(),
            startLine: typeof item.startLine === 'number' ? item.startLine : undefined,
            endLine: typeof item.endLine === 'number' ? item.endLine : undefined,
          });
        } else if (item.action === 'search' && typeof item.query === 'string' && item.query.trim()) {
          validRequests.push({
            action: 'search',
            query: item.query.trim(),
          });
        } else if (item.action === 'list_dir') {
          validRequests.push({
            action: 'list_dir',
            path: typeof item.path === 'string' ? item.path.trim() : '',
          });
        } else if (
          item.action === 'write_file' &&
          typeof item.path === 'string' &&
          item.path.trim() &&
          typeof item.content === 'string'
        ) {
          validRequests.push({
            action: 'write_file',
            path: item.path.trim(),
            content: item.content,
          });
        } else if (
          item.action === 'edit_file' &&
          typeof item.path === 'string' &&
          item.path.trim() &&
          typeof item.search === 'string' &&
          typeof item.replace === 'string'
        ) {
          validRequests.push({
            action: 'edit_file',
            path: item.path.trim(),
            search: item.search,
            replace: item.replace,
          });
        } else if (item.action === 'delete_file' && typeof item.path === 'string' && item.path.trim()) {
          validRequests.push({
            action: 'delete_file',
            path: item.path.trim(),
          });
        } else if (item.action === 'mcp_call' && typeof item.tool === 'string' && item.tool.trim()) {
          validRequests.push({
            action: 'mcp_call',
            server: typeof item.server === 'string' && item.server.trim() ? item.server.trim() : undefined,
            tool: item.tool.trim(),
            arguments:
              item.arguments && typeof item.arguments === 'object' && !Array.isArray(item.arguments)
                ? (item.arguments as Record<string, unknown>)
                : {},
          });
        }
      }

      if (validRequests.length === 0) {
        return { ok: false, error: 'No valid tool requests found in "requests" array.' };
      }
      return { ok: true, toolCall: { requests: validRequests } };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: `Invalid JSON (${msg})` };
    }
  }
}
