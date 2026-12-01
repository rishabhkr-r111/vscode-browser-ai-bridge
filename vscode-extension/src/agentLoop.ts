import { AgentToolCall, AgentToolRequest, AgentToolResult } from './types';
import { WorkspaceContext } from './workspaceContext';

export class AgentLoop {
  constructor(private readonly workspaceContext: WorkspaceContext) {}

  public isMutatingRequest(req: AgentToolRequest): boolean {
    return (
      req.action === 'write_file' ||
      req.action === 'edit_file' ||
      req.action === 'delete_file'
    );
  }

  public hasMutatingRequests(toolCall: AgentToolCall): boolean {
    return toolCall.requests.some((r) => this.isMutatingRequest(r));
  }

  public buildAgentPreamble(includeFullTree: boolean): string {
    const sections: string[] = [];

    if (includeFullTree) {
      const { tree, fileCount } = this.workspaceContext.buildProjectTree(350);
      sections.push(
        `### Workspace File Tree (${fileCount} files)\n\`\`\`text\n${tree}\n\`\`\``
      );
    }

    sections.push(
      [
        '### Workspace Read & Write Tool Protocol',
        'You are connected to a local VS Code bridge that can read, search, create, update, and delete files in the user\'s workspace. Whenever you need to inspect files OR apply code changes directly to disk, reply ONLY with a single JSON code block using this exact format:',
        '```json',
        '{',
        '  "bridge_tool_call": true,',
        '  "requests": [',
        '    { "action": "read_file", "path": "src/app.ts", "startLine": 1, "endLine": 250 },',
        '    { "action": "search", "query": "symbolName" },',
        '    { "action": "list_dir", "path": "src" },',
        '    { "action": "edit_file", "path": "src/app.ts", "search": "exact old lines", "replace": "new lines" },',
        '    { "action": "write_file", "path": "src/newFile.ts", "content": "full file content" },',
        '    { "action": "delete_file", "path": "src/obsolete.ts" }',
        '  ]',
        '}',
        '```',
        'Rules:',
        '- Always read an existing file before editing it. Prefer `edit_file` for targeted edits and `write_file` for new files or full rewrites.',
        '- Keep up to 6 requests per batch. All file writes/edits/deletes are reviewed by the user in VS Code before applying.',
        '- Once all needed reads/writes are complete, reply normally (without a `bridge_tool_call` block) summarizing what you changed.',
      ].join('\n')
    );

    return sections.join('\n\n');
  }

  public parseToolCall(markdown: string): AgentToolCall | null {
    if (!markdown || !markdown.includes('bridge_tool_call')) {
      return null;
    }

    const fenceRegex = /```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)```/gi;
    let match: RegExpExecArray | null;

    while ((match = fenceRegex.exec(markdown)) !== null) {
      const parsed = this.tryParseToolPayload(match[1].trim());
      if (parsed) {
        return parsed;
      }
    }

    // Fallback: scan balanced JSON objects starting at each '{'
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
            if (candidate.includes('bridge_tool_call')) {
              const parsed = this.tryParseToolPayload(candidate);
              if (parsed) {
                return parsed;
              }
            }
            break;
          }
        }
      }
    }

    return null;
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
            summary: `Deleted \`${res.path}\` (moved to trash)`,
            output: `#### Delete \`${res.path}\`\nSuccess: File moved to trash.`,
          });
        } else {
          results.push({
            request: req,
            ok: false,
            summary: `Failed to delete \`${targetPath}\`: ${res.error}`,
            output: `#### Delete \`${targetPath}\`\nError: ${res.error}`,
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
        ? `Continue with your final summary, or emit another \`bridge_tool_call\` block if more reads/edits are needed (${remaining} round(s) remaining).`
        : 'You have reached the maximum tool rounds for this turn. Provide your final summary now.';

    return [
      `### Workspace Tool Results (Round ${round}/${maxRounds})`,
      ...results.map((r) => r.output),
      footer,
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
      return `Write/Create: ${req.path || '(missing path)'} (${chars} chars)`;
    }
    if (req.action === 'edit_file') {
      return `Edit patch: ${req.path || '(missing path)'}`;
    }
    return `Delete (trash): ${req.path || '(missing path)'}`;
  }

  private tryParseToolPayload(rawJson: string): AgentToolCall | null {
    try {
      const obj = JSON.parse(rawJson);
      if (!obj || obj.bridge_tool_call !== true || !Array.isArray(obj.requests)) {
        return null;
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
        }
      }

      return validRequests.length > 0 ? { requests: validRequests } : null;
    } catch {
      return null;
    }
  }
}
