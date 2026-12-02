<div align="center">

# VS Code Browser AI Bridge

![VS Code](https://img.shields.io/badge/VS%20Code-%5E1.85.0-007ACC?style=for-the-badge)
![Chrome / Edge MV3](https://img.shields.io/badge/Chrome%20%2F%20Edge-MV3-4285F4?style=for-the-badge&logo=googlechrome&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![MCP](https://img.shields.io/badge/MCP-Stdio%20%26%20HTTP-10B981?style=for-the-badge)
![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)
![Local WebSocket](https://img.shields.io/badge/Local%20WebSocket-No%20API%20Key-111827?style=for-the-badge&logo=socketdotio&logoColor=white)

</div>

A local WebSocket bridge that connects a **VS Code sidebar chat** directly to an open **Google Gemini** (`https://gemini.google.com/`) tab in Chrome or Edge — no API key required.

It supports streaming responses, editor and whole-project context attachments, an agentic workspace read/write loop with native VS Code diff previews, and **Model Context Protocol (MCP)** tool servers (like **Playwright MCP**, Context7, Fetch, or any custom stdio/HTTP server) compatible with Claude Code and Codex configs.

> **Why This Exists:** Carrier bundles (like Jio) unlock **Gemini 4 Neon** on the [gemini.google.com](https://gemini.google.com/) web app, but keep it locked out of Google Antigravity due to carrier bundle BS. Couldn't use it in Antigravity, so I built this bridge to bring the web app straight into VS Code — no API key or Antigravity entitlement required.

---

## Architecture

```text
VS Code Sidebar Chat (Webview)
        │
        ▼
VS Code Extension (Local WebSocket Server on ws://127.0.0.1:8765)
        ├──► MCP Client Manager (Stdio / Streamable HTTP) ──► Playwright, Context7, Custom MCP Servers
        │
        ▼  (Authenticated via shared secret token)
Chrome / Edge MV3 Extension (background.js)
        │
        ▼
Content Script (content.js / selectors.js) ──► https://gemini.google.com/
```

---

## Features

- **Sidebar Chat with Streaming:** Chat with Gemini directly inside VS Code's Activity Bar while responses stream in real time from your browser tab.
- **Agentic Workspace Tools:** Gemini can read files, search symbols, list directories, and propose file creations, targeted edits, or deletions (`read_file`, `search`, `list_dir`, `edit_file`, `write_file`, `delete_file`).
- **MCP Server Integration (Claude Code / Codex Compatible):** Attach any **stdio** or **Streamable HTTP** MCP server — including **Playwright MCP**, Context7, Fetch, GitHub, Postgres, or your own tools — via `.mcp.json`, `.vscode/mcp.json`, VS Code Settings, or the **MCP** menu in the sidebar composer.
- **Diff Preview & Tool Approval:** Proposed file edits open in VS Code's built-in diff viewer before writing to disk, and MCP tool calls pause for approval before running (configurable via `autoApproveWrites` and `autoApproveMcp`).
- **Context Attachments:** Quickly attach the active selection, active file, open editors, picked files, project tree, or whole project (respecting size limits and exclude patterns).
- **Local-First Security:**
  - Binds to `127.0.0.1` by default, and the browser extension only allows loopback WebSocket URLs (`127.0.0.1`, `localhost`, `[::1]`).
  - Only accepts WebSocket connections from browser extension origins (rejects web pages and `file://`).
  - Auto-generates a 48-character hex shared secret token stored in VS Code SecretStorage (not written to `settings.json`).
  - Enforces symlink-safe workspace containment and `.gitignore` / secret-file exclusions; switch agent permissions from **Auto-Read** to **Ask All** when working in untrusted repositories.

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

## MCP Servers (Playwright & Custom Tools)

Browser AI Bridge includes a built-in **Model Context Protocol (MCP)** client supporting both **stdio** (local processes via `npx`, `uvx`, `node`, `python`, etc.) and **Streamable HTTP** (JSON + SSE) servers.

### Quick Setup from the Sidebar

1. Click the **MCP** pill in the chat composer.
2. Click **+ Playwright MCP** for one-click setup (`npx -y @playwright/mcp@latest`), or **+ Add MCP Server...** to pick a preset (Context7, Fetch) or enter a custom Stdio command / HTTP URL.
3. Once connected, the **MCP** pill displays a green badge with the number of live tools available to Gemini. You can toggle servers **On/Off**, click **Retry** on errors, reload all servers (`↻`), or jump straight to `.mcp.json` (`{}`).

### Config Files & Precedence

Servers are discovered automatically and hot-reloaded on save from three locations (later sources override earlier ones by server name):

1. **Global VS Code Settings:** `browserAiBridge.mcpServers`
2. **VS Code Workspace Config:** `.vscode/mcp.json` (supports both `"servers"` and `"mcpServers"` keys)
3. **Project Root Config:** `.mcp.json` (same format used by Claude Code / Cursor)

Example `.mcp.json`:

```json
{
  "mcpServers": {
    "playwright": {
      "command": "npx",
      "args": ["-y", "@playwright/mcp@latest"]
    },
    "context7": {
      "command": "npx",
      "args": ["-y", "@upstash/context7-mcp@latest"]
    },
    "remote-api": {
      "url": "http://localhost:3000/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_TOKEN"
      },
      "timeoutMs": 45000
    }
  }
}
```

Supported server options: `command`, `args`, `env`, `cwd` (for stdio), `url`, `headers` (for HTTP), plus optional `disabled` and `timeoutMs`.

### MCP Commands & Permissions

- **Command Palette:**
  - `Browser AI Bridge: Add MCP Server`
  - `Browser AI Bridge: Open .mcp.json Config`
  - `Browser AI Bridge: Reload MCP Servers`
- **Permissions:** Connected tools are automatically advertised to Gemini and executed via `mcp_call`. Every MCP call pauses for your approval (**Approve & Run**) unless you enable `browserAiBridge.autoApproveMcp` while in **Auto-Read** mode. Switching to **Chat Only** disables both workspace and MCP tools.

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
| `browserAiBridge.maxAgentRounds` | `12` | Maximum consecutive tool-call rounds Gemini can perform per user turn. |
| `browserAiBridge.autoApproveWrites` | `false` | Automatically apply `write_file`, `edit_file`, and `delete_file` calls without diff confirmation. |
| `browserAiBridge.autoApproveMcp` | `false` | Automatically execute MCP tool calls without prompting for approval in Auto-Read mode. |
| `browserAiBridge.mcpServers` | `{}` | Global MCP server definitions (stdio or HTTP URL). Merged with workspace `.mcp.json` and `.vscode/mcp.json`. |
| `browserAiBridge.excludePatterns` | `node_modules`, `.git`, `dist`, `.env`, etc. | Directories, filenames, or simple wildcard globs excluded from workspace scanning and agent access. |

---

## Troubleshooting

- **"No open https://gemini.google.com/ tab found"**: Make sure you have at least one active or background tab open on `gemini.google.com`.
- **"Could not message Gemini tab"**: Refresh the `gemini.google.com` tab after installing or reloading the browser extension so `content.js` injects cleanly.
- **Authentication rejected (code 4001)**: Re-run `Browser AI Bridge: Copy Auth Token` in VS Code and paste the updated token into the browser extension popup.
- **Port already in use**: Change `browserAiBridge.port` in VS Code settings and update the WebSocket URL in the browser extension popup to match.
- **MCP server shows an error or times out on first launch**: First-time `npx` / `uvx` downloads (such as `@playwright/mcp@latest`) can exceed the 30s default startup timeout; click **Retry** in the MCP popover once cached, or set a higher `"timeoutMs"` in `.mcp.json`. Make sure `npx` / `uvx` is on your system `PATH`.
