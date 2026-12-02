import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { AgentToolRequest, ContextFile } from './types';

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.svgz',
  '.pdf', '.zip', '.tar', '.gz', '.7z', '.rar', '.jar', '.war',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.wasm', '.pyc', '.class',
  '.mp3', '.mp4', '.wav', '.mov', '.avi', '.mkv', '.woff', '.woff2',
  '.ttf', '.otf', '.eot', '.sqlite', '.db', '.vsix', '.map',
]);

const EXT_TO_LANG: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'tsx',
  '.js': 'javascript',
  '.jsx': 'jsx',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.py': 'python',
  '.json': 'json',
  '.html': 'html',
  '.css': 'css',
  '.scss': 'scss',
  '.md': 'markdown',
  '.sh': 'bash',
  '.bash': 'bash',
  '.zsh': 'bash',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.toml': 'toml',
  '.go': 'go',
  '.rs': 'rust',
  '.java': 'java',
  '.kt': 'kotlin',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.hpp': 'cpp',
  '.cs': 'csharp',
  '.rb': 'ruby',
  '.php': 'php',
  '.sql': 'sql',
  '.xml': 'xml',
  '.svg': 'xml',
  '.vue': 'vue',
  '.svelte': 'svelte',
  '.dockerfile': 'dockerfile',
};

export interface ProjectCollectionResult {
  files: ContextFile[];
  skipped: string[];
  totalChars: number;
  truncated: boolean;
}

export interface FileMutationPreview {
  ok: boolean;
  relPath: string;
  fullPath: string;
  exists: boolean;
  proposedContent: string;
  error?: string;
}

export class WorkspaceContext {
  public getWorkspaceRoot(): string | null {
    const folder = vscode.workspace.workspaceFolders?.[0];
    return folder ? folder.uri.fsPath : null;
  }

  public getConfig(): {
    maxProjectChars: number;
    maxFileSizeBytes: number;
    maxAgentRounds: number;
    autoApproveWrites: boolean;
    autoApproveMcp: boolean;
    excludePatterns: string[];
  } {
    const cfg = vscode.workspace.getConfiguration('browserAiBridge');
    const maxProjectChars = cfg.get<number>('maxProjectChars', 180000);
    const maxFileSizeKb = cfg.get<number>('maxFileSizeKb', 100);
    const maxAgentRounds = cfg.get<number>('maxAgentRounds', 12);
    const autoApproveWrites = cfg.get<boolean>('autoApproveWrites', false);
    const autoApproveMcp = cfg.get<boolean>('autoApproveMcp', false);
    const excludePatterns = cfg.get<string[]>('excludePatterns', [
      'node_modules',
      '.git',
      'dist',
      'out',
      'build',
      '.env',
      '.env.*',
      '.npmrc',
      '.netrc',
      '*.pem',
      '*.key',
      '*.p12',
      '*.pfx',
      'id_rsa*',
      'id_ed25519*',
    ]);

    return {
      maxProjectChars: Math.max(10000, maxProjectChars),
      maxFileSizeBytes: Math.max(4, maxFileSizeKb) * 1024,
      maxAgentRounds: Math.max(1, Math.min(25, maxAgentRounds)),
      autoApproveWrites,
      autoApproveMcp,
      excludePatterns,
    };
  }

  public listWorkspaceFiles(maxFiles = 2000): string[] {
    const root = this.getWorkspaceRoot();
    if (!root) {
      return [];
    }

    const matchers = this.buildIgnoreMatchers(root);
    const results: string[] = [];

    const walk = (dir: string, relDir: string) => {
      if (results.length >= maxFiles) {
        return;
      }

      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }

      entries.sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) {
          return a.isDirectory() ? -1 : 1;
        }
        return a.name.localeCompare(b.name);
      });

      for (const entry of entries) {
        if (results.length >= maxFiles) {
          break;
        }
        const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
        const isDir = entry.isDirectory();

        if (this.isIgnored(relPath, entry.name, isDir, matchers)) {
          continue;
        }

        const fullPath = path.join(dir, entry.name);
        if (isDir) {
          walk(fullPath, relPath);
        } else if (entry.isFile()) {
          if (!this.hasBinaryExtension(entry.name)) {
            results.push(relPath);
          }
        }
      }
    };

    walk(root, '');
    return results;
  }

  public buildProjectTree(maxEntries = 400): { tree: string; fileCount: number; truncated: boolean } {
    const root = this.getWorkspaceRoot();
    if (!root) {
      return { tree: '(No workspace folder open)', fileCount: 0, truncated: false };
    }

    const rootName = path.basename(root);
    const files = this.listWorkspaceFiles(maxEntries + 1);
    const truncated = files.length > maxEntries;
    const bounded = truncated ? files.slice(0, maxEntries) : files;

    interface TreeNode {
      dirs: Map<string, TreeNode>;
      files: string[];
    }

    const createNode = (): TreeNode => ({ dirs: new Map(), files: [] });
    const treeRoot = createNode();

    for (const relPath of bounded) {
      const parts = relPath.split('/');
      let curr = treeRoot;
      for (let i = 0; i < parts.length - 1; i++) {
        const dirName = parts[i];
        if (!curr.dirs.has(dirName)) {
          curr.dirs.set(dirName, createNode());
        }
        curr = curr.dirs.get(dirName)!;
      }
      curr.files.push(parts[parts.length - 1]);
    }

    const lines: string[] = [`${rootName}/`];
    const render = (node: TreeNode, prefix: string) => {
      const dirNames = Array.from(node.dirs.keys()).sort();
      const fileNames = [...node.files].sort();
      const total = dirNames.length + fileNames.length;
      let idx = 0;

      for (const dirName of dirNames) {
        idx++;
        const isLast = idx === total;
        lines.push(`${prefix}${isLast ? '└── ' : '├── '}${dirName}/`);
        render(node.dirs.get(dirName)!, `${prefix}${isLast ? '    ' : '│   '}`);
      }

      for (const fileName of fileNames) {
        idx++;
        const isLast = idx === total;
        lines.push(`${prefix}${isLast ? '└── ' : '├── '}${fileName}`);
      }
    };

    render(treeRoot, '');
    if (truncated) {
      lines.push(`... (truncated at ${maxEntries} files; use list_dir or search for more)`);
    }

    return { tree: lines.join('\n'), fileCount: bounded.length, truncated };
  }

  public collectWholeProjectFiles(): ProjectCollectionResult {
    const root = this.getWorkspaceRoot();
    if (!root) {
      return { files: [], skipped: [], totalChars: 0, truncated: false };
    }

    const { maxProjectChars, maxFileSizeBytes } = this.getConfig();
    const relPaths = this.listWorkspaceFiles(1500);

    const files: ContextFile[] = [];
    const skipped: string[] = [];
    let totalChars = 0;
    let truncated = false;

    const { tree } = this.buildProjectTree(500);
    files.push({
      path: 'PROJECT_TREE.txt',
      language: 'text',
      content: tree,
    });
    totalChars += tree.length;

    for (const relPath of relPaths) {
      const fullPath = path.join(root, relPath);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }

      if (stat.size > maxFileSizeBytes) {
        skipped.push(`${relPath} (>${Math.round(maxFileSizeBytes / 1024)}KB)`);
        continue;
      }

      if (this.isBinaryFile(fullPath)) {
        skipped.push(`${relPath} (binary)`);
        continue;
      }

      let content: string;
      try {
        content = fs.readFileSync(fullPath, 'utf8');
      } catch {
        skipped.push(`${relPath} (unreadable)`);
        continue;
      }

      if (totalChars + content.length > maxProjectChars) {
        truncated = true;
        skipped.push(`${relPath} (char budget reached)`);
        continue;
      }

      files.push({
        path: relPath,
        language: this.inferLanguage(relPath),
        content,
      });
      totalChars += content.length;
    }

    return { files, skipped, totalChars, truncated };
  }

  public async pickWorkspaceFiles(): Promise<ContextFile[]> {
    const root = this.getWorkspaceRoot();
    if (!root) {
      vscode.window.showWarningMessage('Open a workspace folder first.');
      return [];
    }

    const relPaths = this.listWorkspaceFiles(2000);
    if (relPaths.length === 0) {
      vscode.window.showWarningMessage('No eligible text files found in the workspace.');
      return [];
    }

    const picked = await vscode.window.showQuickPick(relPaths, {
      canPickMany: true,
      title: 'Select project files to attach to Browser AI',
      placeHolder: 'Type to filter workspace files...',
    });

    if (!picked || picked.length === 0) {
      return [];
    }

    const { maxFileSizeBytes } = this.getConfig();
    const files: ContextFile[] = [];

    for (const relPath of picked) {
      const fullPath = path.join(root, relPath);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.size > maxFileSizeBytes * 3) {
          vscode.window.showWarningMessage(`Skipped ${relPath}: file exceeds size limit.`);
          continue;
        }
        if (this.isBinaryFile(fullPath)) {
          continue;
        }
        files.push({
          path: relPath,
          language: this.inferLanguage(relPath),
          content: fs.readFileSync(fullPath, 'utf8'),
        });
      } catch {
        // Skip unreadable file
      }
    }

    return files;
  }

  public readWorkspaceFile(
    rawRelPath: string,
    startLine?: number,
    endLine?: number
  ): { ok: boolean; path: string; language: string; content: string; totalLines: number; error?: string } {
    const check = this.resolveSafeWorkspacePath(rawRelPath);
    if (!check.ok) {
      return { ok: false, path: check.relPath, language: 'text', content: '', totalLines: 0, error: check.error };
    }

    if (!fs.existsSync(check.fullPath) || !fs.statSync(check.fullPath).isFile()) {
      return {
        ok: false,
        path: check.relPath,
        language: 'text',
        content: '',
        totalLines: 0,
        error: `File not found: ${check.relPath}`,
      };
    }

    if (this.isBinaryFile(check.fullPath)) {
      return {
        ok: false,
        path: check.relPath,
        language: 'text',
        content: '',
        totalLines: 0,
        error: `Cannot read binary file: ${check.relPath}`,
      };
    }

    const { maxFileSizeBytes } = this.getConfig();
    const stat = fs.statSync(check.fullPath);
    if (stat.size > maxFileSizeBytes * 5) {
      return {
        ok: false,
        path: check.relPath,
        language: 'text',
        content: '',
        totalLines: 0,
        error: `File too large (${Math.round(stat.size / 1024)}KB).`,
      };
    }

    const raw = fs.readFileSync(check.fullPath, 'utf8');
    const allLines = raw.split(/\r?\n/);
    const totalLines = allLines.length;

    const from = Math.max(1, Math.floor(startLine || 1));
    const maxSlice = 400;
    const requestedEnd = endLine ? Math.floor(endLine) : Math.min(totalLines, from + maxSlice - 1);
    const to = Math.min(totalLines, Math.max(from, Math.min(requestedEnd, from + maxSlice - 1)));

    const numbered = allLines
      .slice(from - 1, to)
      .map((line, idx) => `${from + idx} | ${line}`)
      .join('\n');

    const truncatedNote =
      to < totalLines
        ? `\n... [Showing lines ${from}-${to} of ${totalLines}. Request startLine=${to + 1} to read more.]`
        : '';

    return {
      ok: true,
      path: check.relPath,
      language: this.inferLanguage(check.relPath),
      content: `${numbered}${truncatedNote}`,
      totalLines,
    };
  }

  /**
   * Computes the resulting content of a write_file / edit_file / delete_file request without modifying disk.
   */
  public previewMutation(req: AgentToolRequest): FileMutationPreview {
    const check = this.resolveSafeWorkspacePath(req.path || '');
    if (!check.ok) {
      return {
        ok: false,
        relPath: check.relPath,
        fullPath: check.fullPath,
        exists: false,
        proposedContent: '',
        error: check.error,
      };
    }

    const exists = fs.existsSync(check.fullPath) && fs.statSync(check.fullPath).isFile();

    if (req.action === 'write_file') {
      return {
        ok: true,
        relPath: check.relPath,
        fullPath: check.fullPath,
        exists,
        proposedContent: req.content ?? '',
      };
    }

    if (req.action === 'delete_file') {
      if (!exists) {
        return {
          ok: false,
          relPath: check.relPath,
          fullPath: check.fullPath,
          exists: false,
          proposedContent: '',
          error: `File not found: ${check.relPath}`,
        };
      }
      return {
        ok: true,
        relPath: check.relPath,
        fullPath: check.fullPath,
        exists: true,
        proposedContent: '',
      };
    }

    if (req.action === 'edit_file') {
      if (!exists) {
        return {
          ok: false,
          relPath: check.relPath,
          fullPath: check.fullPath,
          exists: false,
          proposedContent: '',
          error: `File not found: ${check.relPath}`,
        };
      }

      const original = fs.readFileSync(check.fullPath, 'utf8');
      const patched = this.applySearchReplace(original, req.search || '', req.replace ?? '');
      if (!patched.ok) {
        return {
          ok: false,
          relPath: check.relPath,
          fullPath: check.fullPath,
          exists: true,
          proposedContent: original,
          error: patched.error,
        };
      }

      return {
        ok: true,
        relPath: check.relPath,
        fullPath: check.fullPath,
        exists: true,
        proposedContent: patched.content,
      };
    }

    return {
      ok: false,
      relPath: check.relPath,
      fullPath: check.fullPath,
      exists,
      proposedContent: '',
      error: `Unsupported mutation action: ${req.action}`,
    };
  }

  /**
   * Creates or overwrites a file via VS Code WorkspaceEdit (preserving Ctrl+Z undo & open buffers).
   */
  public async writeWorkspaceFile(
    rawRelPath: string,
    content: string
  ): Promise<{ ok: boolean; path: string; created: boolean; error?: string }> {
    const check = this.resolveSafeWorkspacePath(rawRelPath);
    if (!check.ok) {
      return { ok: false, path: check.relPath, created: false, error: check.error };
    }

    const fileUri = vscode.Uri.file(check.fullPath);
    const exists = fs.existsSync(check.fullPath);

    try {
      const parentDir = path.dirname(check.fullPath);
      if (!fs.existsSync(parentDir)) {
        fs.mkdirSync(parentDir, { recursive: true });
      }

      const edit = new vscode.WorkspaceEdit();
      if (exists) {
        const doc = await vscode.workspace.openTextDocument(fileUri);
        const fullRange = new vscode.Range(
          doc.positionAt(0),
          doc.positionAt(doc.getText().length)
        );
        edit.replace(fileUri, fullRange, content);
        const applied = await vscode.workspace.applyEdit(edit);
        if (!applied) {
          return { ok: false, path: check.relPath, created: false, error: 'VS Code failed to apply file edit.' };
        }
        await doc.save();
        return { ok: true, path: check.relPath, created: false };
      }

      edit.createFile(fileUri, {
        overwrite: true,
        contents: Buffer.from(content, 'utf8'),
      });
      const applied = await vscode.workspace.applyEdit(edit);
      if (!applied) {
        return { ok: false, path: check.relPath, created: true, error: 'VS Code failed to create file.' };
      }
      return { ok: true, path: check.relPath, created: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, path: check.relPath, created: !exists, error: message };
    }
  }

  /**
   * Applies a targeted search-and-replace edit to an existing workspace file.
   */
  public async editWorkspaceFile(
    rawRelPath: string,
    search: string,
    replace: string
  ): Promise<{ ok: boolean; path: string; error?: string }> {
    const check = this.resolveSafeWorkspacePath(rawRelPath);
    if (!check.ok) {
      return { ok: false, path: check.relPath, error: check.error };
    }

    if (!fs.existsSync(check.fullPath) || !fs.statSync(check.fullPath).isFile()) {
      return { ok: false, path: check.relPath, error: `File not found: ${check.relPath}` };
    }

    const fileUri = vscode.Uri.file(check.fullPath);
    try {
      const doc = await vscode.workspace.openTextDocument(fileUri);
      const original = doc.getText();
      const patched = this.applySearchReplace(original, search, replace);
      if (!patched.ok) {
        return { ok: false, path: check.relPath, error: patched.error };
      }

      const edit = new vscode.WorkspaceEdit();
      const fullRange = new vscode.Range(
        doc.positionAt(0),
        doc.positionAt(original.length)
      );
      edit.replace(fileUri, fullRange, patched.content);
      const applied = await vscode.workspace.applyEdit(edit);
      if (!applied) {
        return { ok: false, path: check.relPath, error: 'VS Code failed to apply edit.' };
      }
      await doc.save();
      return { ok: true, path: check.relPath };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, path: check.relPath, error: message };
    }
  }

  /**
   * Moves a workspace file to the OS trash safely.
   */
  public async deleteWorkspaceFile(
    rawRelPath: string
  ): Promise<{ ok: boolean; path: string; error?: string }> {
    const check = this.resolveSafeWorkspacePath(rawRelPath);
    if (!check.ok) {
      return { ok: false, path: check.relPath, error: check.error };
    }

    if (!fs.existsSync(check.fullPath) || !fs.statSync(check.fullPath).isFile()) {
      return { ok: false, path: check.relPath, error: `File not found: ${check.relPath}` };
    }

    try {
      await vscode.workspace.fs.delete(vscode.Uri.file(check.fullPath), { useTrash: true });
      return { ok: true, path: check.relPath };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, path: check.relPath, error: message };
    }
  }

  public listWorkspaceDir(rawRelPath = ''): { ok: boolean; entries: string[]; error?: string } {
    const root = this.getWorkspaceRoot();
    if (!root) {
      return { ok: false, entries: [], error: 'No workspace open.' };
    }

    let normalizedRel = rawRelPath
      .replace(/\\/g, '/')
      .trim()
      .replace(/^(\.\/)+/, '')
      .replace(/^\/+/, '')
      .replace(/\/+$/, '');
    if (normalizedRel === '.') {
      normalizedRel = '';
    }

    const resolved = normalizedRel ? path.resolve(root, normalizedRel) : root;

    if (!this.isInsideRoot(root, resolved, true)) {
      return { ok: false, entries: [], error: 'Access denied: path outside workspace.' };
    }

    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      return { ok: false, entries: [], error: `Directory not found: ${normalizedRel || '.'}` };
    }

    const realRoot = this.getRealRoot(root);
    let realDir: string;
    try {
      realDir = fs.realpathSync(resolved);
    } catch {
      return { ok: false, entries: [], error: 'Access denied: unable to resolve directory path.' };
    }

    if (!this.isInsideRoot(realRoot, realDir, true)) {
      return { ok: false, entries: [], error: 'Access denied: directory resolves outside workspace.' };
    }

    const canonicalRel = path.relative(root, resolved).replace(/\\/g, '/');
    const realRel = path.relative(realRoot, realDir).replace(/\\/g, '/');
    const matchers = this.buildIgnoreMatchers(root);

    if (
      canonicalRel &&
      (this.isIgnored(canonicalRel, path.basename(canonicalRel), true, matchers) ||
        (realRel && this.isIgnored(realRel, path.basename(realRel), true, matchers)))
    ) {
      return { ok: false, entries: [], error: 'Access denied: directory matches workspace exclude patterns.' };
    }

    const dirEntries = fs.readdirSync(realDir, { withFileTypes: true });
    const out: string[] = [];

    for (const entry of dirEntries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const childRel = canonicalRel ? `${canonicalRel}/${entry.name}` : entry.name;
      if (this.isIgnored(childRel, entry.name, entry.isDirectory(), matchers)) {
        continue;
      }
      out.push(entry.isDirectory() ? `${childRel}/` : childRel);
    }

    out.sort();
    return { ok: true, entries: out };
  }

  public searchWorkspace(query: string, maxMatches = 40): { ok: boolean; matches: string[]; error?: string } {
    const root = this.getWorkspaceRoot();
    if (!root) {
      return { ok: false, matches: [], error: 'No workspace open.' };
    }

    const trimmed = (query || '').trim();
    if (!trimmed) {
      return { ok: false, matches: [], error: 'Search query cannot be empty.' };
    }

    const { maxFileSizeBytes } = this.getConfig();
    const files = this.listWorkspaceFiles(1500);
    const lowerQuery = trimmed.toLowerCase();
    const matches: string[] = [];

    for (const relPath of files) {
      if (matches.length >= maxMatches) {
        break;
      }
      const fullPath = path.join(root, relPath);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.size > maxFileSizeBytes || this.isBinaryFile(fullPath)) {
          continue;
        }
        const content = fs.readFileSync(fullPath, 'utf8');
        const lines = content.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].toLowerCase().includes(lowerQuery)) {
            const snippet = lines[i].trim().slice(0, 180);
            matches.push(`${relPath}:${i + 1}: ${snippet}`);
            if (matches.length >= maxMatches) {
              break;
            }
          }
        }
      } catch {
        // Ignore unreadable files
      }
    }

    return { ok: true, matches };
  }

  public inferLanguage(filePath: string): string {
    const base = path.basename(filePath).toLowerCase();
    if (base === 'dockerfile') {
      return 'dockerfile';
    }
    const ext = path.extname(base);
    return EXT_TO_LANG[ext] || 'text';
  }

  private getRealRoot(root: string): string {
    try {
      return fs.realpathSync(root);
    } catch {
      return path.resolve(root);
    }
  }

  private isInsideRoot(rootPath: string, candidatePath: string, allowEqual: boolean): boolean {
    const normalize = (p: string): string =>
      process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
    const normRoot = normalize(rootPath);
    const normCandidate = normalize(candidatePath);
    if (normCandidate === normRoot) {
      return allowEqual;
    }
    const prefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
    return normCandidate.startsWith(prefix);
  }

  private resolveRealPathForTarget(targetPath: string): string | null {
    const missingSegments: string[] = [];
    let current = targetPath;

    while (!fs.existsSync(current)) {
      const parent = path.dirname(current);
      if (parent === current) {
        return null;
      }
      missingSegments.unshift(path.basename(current));
      current = parent;
    }

    try {
      const realExisting = fs.realpathSync(current);
      return missingSegments.length > 0
        ? path.join(realExisting, ...missingSegments)
        : realExisting;
    } catch {
      return null;
    }
  }

  private resolveSafeWorkspacePath(
    rawRelPath: string
  ): { ok: boolean; relPath: string; fullPath: string; error?: string } {
    const root = this.getWorkspaceRoot();
    if (!root) {
      return { ok: false, relPath: rawRelPath, fullPath: '', error: 'No workspace open.' };
    }

    const normalizedRel = rawRelPath
      .replace(/\\/g, '/')
      .trim()
      .replace(/^(\.\/)+/, '')
      .replace(/^\/+/, '');
    if (!normalizedRel || normalizedRel === '.') {
      return { ok: false, relPath: '', fullPath: '', error: 'File path cannot be empty.' };
    }

    const resolved = path.resolve(root, normalizedRel);
    if (!this.isInsideRoot(root, resolved, false)) {
      return {
        ok: false,
        relPath: normalizedRel,
        fullPath: resolved,
        error: 'Access denied: path resolves outside workspace root.',
      };
    }

    const realRoot = this.getRealRoot(root);
    const realTarget = this.resolveRealPathForTarget(resolved);
    if (!realTarget || !this.isInsideRoot(realRoot, realTarget, false)) {
      return {
        ok: false,
        relPath: normalizedRel,
        fullPath: resolved,
        error: 'Access denied: path or symlink resolves outside workspace root.',
      };
    }

    const canonicalRel = path.relative(root, resolved).replace(/\\/g, '/');
    const realRel = path.relative(realRoot, realTarget).replace(/\\/g, '/');
    const matchers = this.buildIgnoreMatchers(root);
    if (
      this.isIgnored(canonicalRel, path.basename(canonicalRel), false, matchers) ||
      this.isIgnored(realRel, path.basename(realRel), false, matchers)
    ) {
      return {
        ok: false,
        relPath: canonicalRel,
        fullPath: realTarget,
        error: 'Access denied: file matches workspace exclude/secret patterns.',
      };
    }

    return { ok: true, relPath: canonicalRel, fullPath: realTarget };
  }

  private applySearchReplace(
    original: string,
    search: string,
    replace: string
  ): { ok: boolean; content: string; error?: string } {
    if (!search) {
      return { ok: false, content: original, error: 'edit_file requires a non-empty "search" string.' };
    }

    // Normalize line endings during match while preserving the file's original EOL style
    const eol = original.includes('\r\n') ? '\r\n' : '\n';
    const normOriginal = original.replace(/\r\n/g, '\n');
    const normSearch = search.replace(/\r\n/g, '\n');
    const normReplace = replace.replace(/\r\n/g, '\n');

    const firstIdx = normOriginal.indexOf(normSearch);
    if (firstIdx === -1) {
      return {
        ok: false,
        content: original,
        error: 'Search block not found in file. Call read_file first to get the exact lines.',
      };
    }

    const secondIdx = normOriginal.indexOf(normSearch, firstIdx + normSearch.length);
    if (secondIdx !== -1) {
      return {
        ok: false,
        content: original,
        error: 'Search block matched multiple locations. Include more surrounding lines so it is unique.',
      };
    }

    const updated =
      normOriginal.slice(0, firstIdx) +
      normReplace +
      normOriginal.slice(firstIdx + normSearch.length);

    return {
      ok: true,
      content: eol === '\r\n' ? updated.replace(/\n/g, '\r\n') : updated,
    };
  }

  private hasBinaryExtension(fileName: string): boolean {
    return BINARY_EXTENSIONS.has(path.extname(fileName).toLowerCase());
  }

  private isBinaryFile(fullPath: string): boolean {
    if (this.hasBinaryExtension(fullPath)) {
      return true;
    }
    try {
      const fd = fs.openSync(fullPath, 'r');
      const buf = Buffer.alloc(4096);
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      for (let i = 0; i < bytesRead; i++) {
        if (buf[i] === 0) {
          return true;
        }
      }
      return false;
    } catch {
      return true;
    }
  }

  private buildIgnoreMatchers(root: string): RegExp[] {
    const { excludePatterns } = this.getConfig();
    const rawPatterns: string[] = [...excludePatterns];

    const gitignorePath = path.join(root, '.gitignore');
    if (fs.existsSync(gitignorePath)) {
      try {
        const lines = fs.readFileSync(gitignorePath, 'utf8').split(/\r?\n/);
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line || line.startsWith('#') || line.startsWith('!')) {
            continue;
          }
          rawPatterns.push(line.replace(/\/+$/, ''));
        }
      } catch {
        // Ignore unreadable .gitignore
      }
    }

    return rawPatterns
      .map((pat) => this.globToRegex(pat))
      .filter((re): re is RegExp => re !== null);
  }

  private globToRegex(pattern: string): RegExp | null {
    const cleaned = pattern.trim().replace(/^\/+/, '').replace(/\/+$/, '');
    if (!cleaned) {
      return null;
    }
    const escaped = cleaned
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '::DOUBLE_STAR::')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '[^/]')
      .replace(/::DOUBLE_STAR::/g, '.*');

    try {
      if (cleaned.includes('/')) {
        return new RegExp(`^${escaped}(?:/.*)?$`, 'i');
      }
      return new RegExp(`(?:^|/)${escaped}(?:/.*)?$`, 'i');
    } catch {
      return null;
    }
  }

  private isIgnored(relPath: string, baseName: string, _isDir: boolean, matchers: RegExp[]): boolean {
    const segments = relPath.split('/').filter(Boolean);
    if (baseName === '.git' || segments.includes('.git')) {
      return true;
    }
    return matchers.some((re) => re.test(relPath) || re.test(baseName));
  }
}
