import * as path from 'path';
import * as vscode from 'vscode';
import { FileMutationPreview } from './workspaceContext';

export class DiffContentProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
  public static readonly scheme = 'browser-ai-diff';

  private readonly documents = new Map<string, string>();
  private readonly onDidChangeEmitter = new vscode.EventEmitter<vscode.Uri>();
  public readonly onDidChange = this.onDidChangeEmitter.event;

  public provideTextDocumentContent(uri: vscode.Uri): string {
    return this.documents.get(uri.toString()) ?? '';
  }

  public async openProposedFileDiff(preview: FileMutationPreview, actionLabel: string): Promise<void> {
    const fileName = path.basename(preview.relPath);
    const stamp = Date.now();

    const leftUri = preview.exists
      ? vscode.Uri.file(preview.fullPath)
      : vscode.Uri.parse(`${DiffContentProvider.scheme}:/new-empty/${encodeURIComponent(fileName)}?id=${stamp}`);

    if (!preview.exists) {
      this.setContent(leftUri, '');
    }

    const rightUri = vscode.Uri.parse(
      `${DiffContentProvider.scheme}:/proposed/${encodeURIComponent(fileName)}?id=${stamp}`
    );
    this.setContent(rightUri, preview.proposedContent);

    const title = `${preview.relPath} ↔ Proposed (${actionLabel})`;
    await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, title);
  }

  public async openDiffPreview(
    targetEditor: vscode.TextEditor | undefined,
    proposedCode: string,
    languageHint?: string
  ): Promise<void> {
    if (!targetEditor || targetEditor.document.isClosed) {
      const ext = this.extensionForLanguage(languageHint);
      const emptyUri = vscode.Uri.parse(`${DiffContentProvider.scheme}:/empty/original${ext}?t=${Date.now()}`);
      const proposedUri = vscode.Uri.parse(`${DiffContentProvider.scheme}:/proposed/snippet${ext}?t=${Date.now()}`);

      this.setContent(emptyUri, '');
      this.setContent(proposedUri, proposedCode);

      await vscode.commands.executeCommand(
        'vscode.diff',
        emptyUri,
        proposedUri,
        'Browser AI Preview (No Active Editor)'
      );
      return;
    }

    const doc = targetEditor.document;
    const fileName = path.basename(doc.fileName) || `proposed${this.extensionForLanguage(languageHint)}`;
    const selection = targetEditor.selection;

    let proposedFullText: string;
    if (!selection.isEmpty) {
      const startOffset = doc.offsetAt(selection.start);
      const endOffset = doc.offsetAt(selection.end);
      const originalText = doc.getText();
      proposedFullText =
        originalText.slice(0, startOffset) + proposedCode + originalText.slice(endOffset);
    } else {
      proposedFullText = proposedCode;
    }

    const proposedUri = vscode.Uri.parse(
      `${DiffContentProvider.scheme}:/proposed/${encodeURIComponent(fileName)}?id=${Date.now()}`
    );
    this.setContent(proposedUri, proposedFullText);

    const title = `${fileName} ↔ Browser AI Proposed`;
    await vscode.commands.executeCommand('vscode.diff', doc.uri, proposedUri, title);

    const choice = await vscode.window.showInformationMessage(
      `Previewing AI diff for ${fileName}.`,
      'Apply Changes'
    );
    if (choice === 'Apply Changes') {
      const edit = new vscode.WorkspaceEdit();
      if (!selection.isEmpty) {
        edit.replace(doc.uri, selection, proposedCode);
      } else {
        const fullRange = new vscode.Range(
          doc.positionAt(0),
          doc.positionAt(doc.getText().length)
        );
        edit.replace(doc.uri, fullRange, proposedCode);
      }
      await vscode.workspace.applyEdit(edit);
    }
  }

  public dispose(): void {
    this.documents.clear();
    this.onDidChangeEmitter.dispose();
  }

  private setContent(uri: vscode.Uri, content: string): void {
    if (this.documents.size >= 30) {
      const oldestKey = this.documents.keys().next().value;
      if (oldestKey) {
        this.documents.delete(oldestKey);
      }
    }
    this.documents.set(uri.toString(), content);
    this.onDidChangeEmitter.fire(uri);
  }

  private extensionForLanguage(lang?: string): string {
    const map: Record<string, string> = {
      typescript: '.ts',
      ts: '.ts',
      tsx: '.tsx',
      javascript: '.js',
      js: '.js',
      jsx: '.jsx',
      python: '.py',
      py: '.py',
      json: '.json',
      html: '.html',
      css: '.css',
      markdown: '.md',
      md: '.md',
      bash: '.sh',
      sh: '.sh',
      go: '.go',
      rust: '.rs',
      java: '.java',
      cpp: '.cpp',
      c: '.c',
      sql: '.sql',
      yaml: '.yaml',
      yml: '.yml',
    };
    const normalized = (lang || '').trim().toLowerCase();
    return map[normalized] || '.txt';
  }
}
