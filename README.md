# VS Code Browser AI Bridge

A local WebSocket bridge that connects a **VS Code sidebar chat** directly to an open **Google Gemini** (`https://gemini.google.com/`) tab in Chrome or Edge—no API key required.

It supports streaming responses, sending editor selections or whole-project context, and an agentic read/write tool loop that lets Gemini inspect your workspace and propose file edits with native VS Code diff previews.

---

## Architecture

```text
VS Code Sidebar Chat (Webview)
        │
        ▼
VS Code Extension (Local WebSocket Server on ws://127.0.0.1:8765)
        │  (Authenticated via shared secret token)
        ▼
Chrome / Edge MV3 Extension (background.js)
        │
        ▼
Content Script (content.js / selectors.js) ──► [https://gemini.google.com/](https://gemini.google.com/)
```

---

## Features

- **Sidebar Chat with Streaming:** Chat with Gemini directly inside VS Code's Activity Bar while responses stream in real time from your browser tab.
- **Agentic Workspace Tools:** Gemini can read files, search symbols, list directories, and propose file creations, targeted edits, or deletions (`read_file`, `search`, `list_dir`, `edit_file`, `write_file`, `delete_file`).
- **Diff Preview & Approval:** All proposed file mutations open in VS Code's built-in diff viewer for review before writing to disk (unless `autoApproveWrites` is explicitly enabled).
- **Context Attachments:** Quickly send the current editor selection or attach your whole project (respecting size limits and exclude patterns).
- **Local-First Security:**
  - Binds to `127.0.0.1` by default.
  - Rejects WebSocket connections originating from `http://` or `https://` web pages.
  - Requires a 48-character hex shared secret token (auto-generated on first startup).

---

## Project Structure

```text
ai-bridge/
├── browser-extension/       # Chrome/Edge Manifest V3 extension
│   ├── background.js        # WebSocket client, keepalive, tab routing
│   ├── content.js           # Injects prompts & streams responses from Gemini
│   ├── selectors.js         # DOM selectors for gemini.google.com
│   ├── popup.html/css/js    # Extension popup for URL, token & status
│   └── manifest.json
├── vscode-extension/        # VS Code extension (TypeScript)
│   ├── media/               # Sidebar webview assets (HTML/CSS/JS, icon)
│   ├── src/
│   │   ├── agentLoop.ts     # Tool-call protocol & multi-round agent loop
│   │   ├── bridgeServer.ts  # Local authenticated WebSocket server
│   │   ├── chatViewProvider.ts
│   │   ├── diffProvider.ts  # Native VS Code diff previews
│   │   ├── workspaceContext.ts
│   │   ├── types.ts
│   │   └── extension.ts
│   ├── package.json
│   └── tsconfig.json
└── package.json             # Root helper scripts
```

---

## Getting Started

### Prerequisites

- **Node.js** (v18+ recommended)
- **VS Code** (`^1.85.0`)
- **Google Chrome** or **Microsoft Edge** signed into [gemini.google.com](https://gemini.google.com/)

### 1. Install & Build the VS Code Extension

From the repository root:

```bash
npm run install:vscode
npm run build:vscode
```

For active development with auto-recompilation:

```bash
npm run watch:vscode
```

### 2. Launch the VS Code Extension

1. Open the `vscode-extension/` folder (or the root workspace) in VS Code.
2. Press `F5` to launch an **Extension Development Host** window.
3. Open the **Browser AI Bridge** icon in the Activity Bar.

### 3. Load the Browser Extension

1. Open `chrome://extensions` (or `edge://extensions`).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select the `browser-extension/` directory.

### 4. Pair VS Code and the Browser Extension

1. In VS Code, open the Command Palette (`Ctrl+Shift+P` / `Cmd+Shift+P`) and run:
   **`Browser AI Bridge: Copy Auth Token`**
2. Open the **VS Code Browser AI Bridge** extension popup in Chrome/Edge.
3. Paste the auth token (and confirm the WebSocket URL is `ws://127.0.0.1:8765`), then save/reconnect.
4. Open a tab at `https://gemini.google.com/`. The connection badge in VS Code will update once paired.

---

## VS Code Commands

| Command | Description |
| --- | --- |
| `Send Selection to Browser AI` | Attaches the active editor's selected code to the chat (also available in the editor right-click menu). |
| `Browser AI Bridge: Attach Whole Project` | Packages the workspace files (within configured limits) into the chat context. |
| `Browser AI Bridge: Copy Auth Token` | Copies the local WebSocket shared secret to the clipboard. |
| `Browser AI Bridge: Restart WebSocket Server` | Restarts the local WebSocket server with current settings. |

---

## Configuration

Configure these settings in VS Code under **Settings → Browser AI Bridge**:

| Setting | Default | Description |
| --- | --- | --- |
| `browserAiBridge.host` | `127.0.0.1` | Host interface for the local WebSocket server. Keep `127.0.0.1` for local-only security. |
| `browserAiBridge.port` | `8765` | Port for the local WebSocket server. |
| `browserAiBridge.authToken` | `""` | Shared secret token. Leave empty to auto-generate one on startup. |
| `browserAiBridge.maxProjectChars` | `180000` | Maximum total characters packaged when attaching the whole project. |
| `browserAiBridge.maxFileSizeKb` | `100` | Maximum individual file size (KB) eligible for whole-project context or agent reads. |
| `browserAiBridge.maxAgentRounds` | `6` | Maximum consecutive tool-call rounds Gemini can perform per user turn. |
| `browserAiBridge.autoApproveWrites` | `false` | Automatically apply `write_file`, `edit_file`, and `delete_file` calls without diff confirmation. |
| `browserAiBridge.excludePatterns` | `node_modules`, `.git`, `dist`, `.env`, etc. | Directories, filenames, or simple wildcard globs excluded from workspace scanning and agent access. |

---

## Troubleshooting

- **"No open https://gemini.google.com/ tab found"**: Make sure you have at least one active or background tab open on `gemini.google.com`.
- **"Could not message Gemini tab"**: Refresh the `gemini.google.com` tab after installing or reloading the browser extension so `content.js` injects cleanly.
- **Authentication rejected (code 4001)**: Re-run `Browser AI Bridge: Copy Auth Token` in VS Code and paste the updated token into the browser extension popup.
- **Port already in use**: Change `browserAiBridge.port` in VS Code settings and update the WebSocket URL in the browser extension popup to match.
