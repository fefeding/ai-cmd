# AICmd — AI SSH / RDP Terminal, Remote Desktop & Agent for VS Code

**One extension that turns VS Code into an AI remote-machine control center: SSH terminals, graphical Windows desktops (RDP), and an agent that actually operates them — by command line and by mouse and keyboard.** Connect to a server over SSH or open a Windows desktop over RDP, then tell the AI what you need. It runs commands and reads logs in the shell, and on a desktop it *sees* the screen, reads text, clicks, types, opens URLs and moves files — like a person sitting in front of the machine. Transfer files (SFTP / ZMODEM / RDP clipboard), audit every command and run batch jobs — without leaving your editor.

[中文文档](https://github.com/fefeding/ai-cmd/blob/main/packages/vscode/README.zh.md) · [GitHub repository](https://github.com/fefeding/ai-cmd) · [Report an issue](https://github.com/fefeding/ai-cmd/issues)

> The extension marketplace only renders this README. The Chinese version is a separate file: [README.zh.md](./README.zh.md). The WebView UI follows the VS Code / CodeBuddy display language and can also be switched with the 中 / EN button in the sidebar.

## Screenshot

![AICmd in VS Code](https://github.com/fefeding/ai-cmd/blob/main/docs/images/screen.png?raw=true)

## Features

| | |
|---|---|
| **SSH & local terminal** | Full xterm.js terminal (256 colors, tabs, auto-reconnect) over `ssh2` / `node-pty` |
| **Windows remote desktop (RDP)** | Graphical desktop via in-browser IronRDP-WASM — **no guacd, no local RDP client, no third-party software on the target**. Mouse/keyboard, fullscreen, clipboard sync and file transfer. |
| **Local desktop (same machine)** | From a connected Local Shell, open a view of the machine running AICmd — view-only by default, explicit control mode on click, `Esc` to release. Not a saved connection. |
| **AI agent that operates the machine** | Two control modes in one agent: **shell control** — reads terminal output, runs commands / scripts and iterates until done; **GUI control** — sees the Windows desktop or an Android phone screen, reads on-screen text (OCR / clipboard), clicks / taps, types, opens URLs and transfers files via the 16 `rdp_*` tools and 7 `adb_*` tools. Works in the built-in chat and via **Add to AI Chat** in your editor chat. OpenAI-compatible function calling (OpenAI / DeepSeek / Qwen / any compatible endpoint). |
| **Skills** | Built-in ops playbooks plus your own `/skill` markdown playbooks |
| **File transfer** | SFTP upload / download, `rz` / `sz` ZMODEM with a native Save As dialog, and RDP CLIPRDR file copy — copy files locally and `Ctrl/Cmd + V` into the remote desktop, or use the toolbar upload / download buttons |
| **Command audit & replay** | Every AI-executed command is recorded with output, duration and status; timeline, statistics and JSON / CSV export |
| **Log monitoring** | `tail -f` with anomaly detection and AI-powered analysis |
| **Batch operations** | Run one command on multiple servers in parallel and aggregate the results |
| **Jump host & SSH agent forwarding** | Per-connection startup scripts and automatic local SSH agent detection |
| **Connection grouping & search** | Collapse the connection tree by group / tag and find connections by name, host, username, group or tag; the editor shows required fields only and folds the rest |
| **Connection backup & sharing** | One-click JSON export / import; secrets are omitted by default for sharing and can be included for personal backups |

## Quick Start

1. Install the extension (from the Marketplace, or `code --install-extension fefeding.vscode-aicmd`), then click the **AICmd** icon in the Activity Bar.
2. Click **Open Local Shell** for a local terminal, or **+** to add a connection:
   - **Local Desktop**: once the Local Shell is connected, the toolbar shows **Open Local Desktop** when the backend supports it. It opens view-only; click **Control local desktop** to take over input and press `Esc` to release.
   - **SSH**: host, port (22), password / private key → opens a terminal;
   - **Windows Remote Desktop (RDP)**: host, port (3389), username / password → opens a graphical desktop.
   Click a connection in the view to open it.
3. *Optional*: click the robot icon, set an OpenAI-compatible API Key + Base URL, then let the agent operate the machine — in a shell: *"check disk usage and find the biggest log files"*; on an RDP desktop: *"open the billing app on screen and read me the balance for account 12345"*. The agent screenshots the desktop, clicks and types through the GUI, reads text via OCR / clipboard and reports back.

No separate AICmd installation is needed — the distributed extension ships its own front-end and backend, starts the backend on demand on `127.0.0.1`, and stops it when the last panel closes.

## Why AICmd instead of a plain terminal / RDP client?

- **An AI that operates the machine, not just a chatbot**: a real remote terminal *and* a Windows graphical desktop, with an agent that acts through both — running commands in the shell and clicking/typing in the GUI. Ask it to "install and configure X" or "read the value shown in this Windows app" and it does the work, observing results and iterating — no mstsc, no guacd, no copy-pasting output into a chatbot.
- **Lightweight remote desktop**: RDP runs via WebAssembly in the browser; the local service is just a thin byte tunnel. Nothing to install on the target beyond Windows' built-in Remote Desktop.
- **Auditable by default**: every command executed by the AI is recorded, with a timeline, statistics and export for review.
- **Fleet-aware**: batch commands, log monitoring and jump-host / agent-forwarding workflows across multiple servers.
- **Shared configuration**: connections, sessions and AI settings live in `~/.aicmd` and are shared with the standalone desktop / CLI AICmd.

## How It Works

```
VSCode Extension Host
  └─ child process: node server.js --port <random free port>   (reuses project root backend, bound to 127.0.0.1)
        ├─ REST API           /api/**
        ├─ Terminal WS        /ws/terminal      (JSON protocol, ssh2 / node-pty)
        ├─ RDP tunnel WS      /ws/rdp           (binary RDCleanPath bytes → Windows:3389)
        └─ Local desktop WS   /ws/local-desktop (frames + input for the machine running AICmd)
  └─ WebView (iframe → http://127.0.0.1:<port>/)   (same-origin front-end SPA)
        ├─ SSH / local → xterm.js terminal
        ├─ RDP        → IronRDP-WASM (browser-side RDP stack + Canvas render)
        └─ Local      → desktop frames + explicit control-mode input
```

- The backend runs as a **child process** that reuses the project root's `server.js`, so all features are reused unchanged.
- The WebView loads the front-end through a **same-origin iframe**, so the API / WebSocket are same-origin — no token or CORS handling is needed.
- RDP is implemented with **IronRDP-WASM**: the RDP protocol stack runs inside the browser, and the local server only forwards bytes to the configured Windows host (the client-declared destination is ignored, preventing SSRF). No `guacd` daemon is involved.
- The data directory defaults to `~/.aicmd` (overridable via the `aicmd.dataDir` setting) and is **shared with the standalone desktop / CLI AICmd**.

## Requirements

- VS Code `^1.75.0` or later (Windows / macOS / Linux).
- A published build of the extension already includes its own front-end, backend runtime and RDP WASM module — **no separate AICmd install, no guacd, no RDP client is required**. Only source development needs a locally built project, see [Local Development](#local-development).
- Node.js available to launch the backend. The extension locates a `node` binary automatically (see [Environment Variables](#environment-variables)); you normally do not need to set anything.
- For RDP: the target Windows has **Remote Desktop enabled** and port **3389** reachable. The extension's WASM RDP client handles the rest.
- For Local Desktop on macOS: grant **Screen Recording** and **Accessibility** to the app running the backend (Node.js / VS Code / CodeBuddy / Terminal), then restart it. Do not run the service with `sudo`. A production server must set `AICMD_LOCAL_DESKTOP=1` to expose it; Vite dev mode enables it by default.

## Installing the Extension

### From a packaged `.vsix`

```bash
# Build the package first (see Packaging below), then install:
code --install-extension aicmd.vsix
```

### From source (development)

See [Local Development](#local-development). After compiling, press **F5** in VSCode to launch the *Extension Development Host*.

## Usage

### Open the Activity Bar

After activating the extension, an **AICmd** icon appears in the left Activity Bar. Click it to reveal the **Connections** explorer view, which lists:

- **Open Local Shell** — opens a native local shell (`__local__` connection) inside a VSCode WebView tab.
- **Saved connections** — every connection from `~/.aicmd/connections.json` (shared with the desktop / CLI). Connections are collapsed into folder nodes by **group** (switchable to tags); click a group to expand it. SSH connections show a globe icon; **RDP connections show a monitor icon**; local connections show a terminal icon, with the host, username and `#tags` as a description.
- **No connections yet** hint — appears when the connection list is empty; click the **+** button in the view title to add one.
- View title icons, left to right: add **+**, refresh **⟳**, sessions, search connections, export JSON, import JSON, grouping mode.

### Open a connection

You can open a terminal or a remote desktop in four ways:

1. **Command Palette**: press `Ctrl/Cmd + Shift + P`, then run **`AICmd: Open Connection (Terminal / Remote Desktop)`** (command id `aicmd.openTerminal`).
2. **Activity Bar → Connections view**: click the **Open Local Shell** entry, or expand a group and click any connection node to open it (SSH → terminal, RDP → graphical desktop).
3. **Connection node inline action**: hover a connection in the view and click the action icon on the right.
4. **Search**: run **`AICmd: Search Connections (name / group / tags)`** (`aicmd.searchConnection`), filter by keyword and pick one to open it.

The first launch automatically finds an available port and starts the backend service, then opens the UI in a WebView. Re-opening the same connection appends a number to the tab title (`server 2` / `server 3` …) so multiple sessions stay distinguishable.

### Windows Remote Desktop (RDP)

1. On the target Windows, enable **Settings → System → Remote Desktop → Enable Remote Desktop** and make sure TCP 3389 is reachable.
2. In AICmd, click **+** → connection type **Windows Remote Desktop (RDP)** → fill in host, port (default **3389**), username and password. The domain (for domain accounts) and screen size (default 1280×800) are in the collapsed **Advanced Options (optional)** section.
3. Click the connection: a graphical desktop opens in the WebView with mouse/keyboard input and resolution auto-fit.

> CredSSP is enabled by default. The RDP stack runs entirely in the browser via IronRDP-WASM — no guacd daemon and no local RDP client are needed.

#### Clipboard (plain text)

Text clipboard sync is **live**: copy text locally, then press `Ctrl/Cmd + V` inside the remote desktop — the current local clipboard is pushed into the RDP channel at the moment of the paste (not the value captured when the connection opened). Text copied on the remote is written back to the local clipboard automatically. The toolbar **clipboard** button also pushes the current local text on demand.

#### Copying files INTO the remote desktop

File transfer uses the RDP **CLIPRDR** channel. There are three ways to send local files to the remote machine; all of them require a **final paste inside the remote desktop** so the remote can pull the file contents:

| Method | Steps |
|---|---|
| **Copy files locally + paste (recommended)** | Copy files in your OS file manager (Finder / Explorer), click the remote desktop once to focus it, then press `Ctrl/Cmd + V` **inside the remote desktop**. The files are picked up from the native paste event and sent to the remote immediately — one keystroke, no extra dialog. This works in the VSCode extension too (a hidden editable paste target is used inside the WebView so the cross-origin iframe still receives the file clipboard). |
| **Toolbar upload** | Click the **upload** (📤) button in the RDP toolbar, choose one or more files, then press `Ctrl/Cmd + V` **inside the remote desktop** (or right-click → Paste in the target folder) to complete the transfer. A toast reminds you of this step. |
| **Drag & drop** | Drag files from your OS onto the remote desktop canvas, then press `Ctrl/Cmd + V` inside the remote desktop to paste them. |

After a transfer starts, the **file transfer panel** at the bottom of the desktop shows each file's name and status (`waiting for remote paste` → transferred). Large files are streamed in chunks.

> **macOS**: `Cmd + V` is mapped to the remote Windows `Ctrl + V`, so the standard Mac copy/paste shortcuts work as expected.
>
> **VSCode extension**: direct local-copy → paste works here as well. The WebView uses a hidden editable target to capture the native `paste` event (with `clipboardData.files`) inside the cross-origin iframe, so you do **not** need to use the toolbar as a workaround. If a particular host still blocks file clipboard access, the toolbar upload button remains as a fallback.

#### Copying files OUT of the remote desktop

Copy files inside the remote Windows (e.g. in Explorer), then click the **download** (📥) button in the RDP toolbar. The button becomes active as soon as the remote clipboard contains files; clicking it saves them to your local **Downloads** folder.

#### AI chat in the RDP panel

Click the 🤖 button in the RDP toolbar to open the built-in AI chat; the ⚙️ button in its header opens AI settings (wired up in the extension too). Environment info follows the session binding:

- Use the **Shell** dropdown at the top of the panel to bind a connected terminal session. The AI then runs commands in that shell and shows its system info, explicitly labeled as possibly a different host from the RDP desktop. To inspect the remote Windows machine, bind an SSH session to that machine.
- With no shell bound, only the RDP connection details (name / host / username) and an "unknown remote environment" note are shown — the extension host's OS and installed tools are **never** reported as the remote desktop's environment.
- Environment info is collected fresh each time the chat opens and is never restored from history, so stale info is not displayed.

**Desktop tools**: this chat and an editor chat bound with **Add to AI Chat** on the RDP panel share the same 12 tools and the same result format. `rdp_screenshot` (with optional `quality`/`region`), `rdp_click`, `rdp_type`, `rdp_key`, `rdp_scroll`, `rdp_clipboard`, `rdp_upload` cover observation and input; `rdp_open_url`, `rdp_paste`, `rdp_batch` and `rdp_wait_for` are one-call composites; `rdp_wait` is a fixed sleep. Screenshots reach the model as images (MCP image content / next-turn image attachment), not as base64 text. `rdp_batch` reports `failedIndex` plus the steps that already ran; `rdp_wait_for` reports `stable=false` with a reason when the screen keeps animating. `rdp_open_url` opens the URL **on the remote machine**. Detaching invalidates all tools. See the root README for the full tool table.

### Local Desktop

Open a **Local Shell**, then click **Open Local Desktop** in its toolbar when the backend advertises support. The desktop opens in **view-only** mode; clicking **Control local desktop** takes over the mouse and keyboard, and the exit button or `Esc` releases them. In the packaged Electron app, entering control mode minimizes the AICmd window so screen capture does not include its own preview; `Esc` restores it.

The local desktop panel has the same built-in AI chat and **Add to AI Chat** support as RDP, with the control channel registered as a desktop GUI session. A failed session never auto-retries: fix permissions if needed and click **Reconnect** manually. Local Desktop is not shown in the connection editor or the saved-connection tree.

### Manage connections

All connection management reuses the same backend and storage as the desktop / CLI app:

- **Add connection**: click the **+** button in the view title bar (or run `aicmd.addConnection`). A dedicated connection-editor WebView opens; pick SSH or RDP, fill in host/port/auth and save. RDP defaults to port 3389 and an empty username; SSH defaults to port 22 and `root`.
- **Edit connection**: right-click a connection → **Edit**, or run `aicmd.editConnection`. The same editor WebView opens pre-filled. After saving, the tree refreshes automatically and the editor closes.
- **Delete connection**: right-click a connection → **Delete**, or run `aicmd.deleteConnection`. A confirmation dialog appears; confirming removes the connection via the backend API and refreshes the tree.
- **Refresh**: click the **⟳** button in the view title bar (or run `aicmd.refresh`) to re-read the connection list from the backend.
- **Search**: click the magnifier in the view title (or run `aicmd.searchConnection`) to filter by name / group / tag and open a connection directly.
- **Grouping mode**: click the grouping icon in the view title (or run `aicmd.setGroupMode`) to collapse the tree by connection group or by tag. The choice is persisted in extension state.
- **Export JSON**: click the download icon in the view title (or run `aicmd.exportConnections`) → choose whether to include secrets → save the `.json` file. Secrets are omitted by default (safe to share with a team); backups containing credentials are for personal use only — store them carefully.
- **Import JSON**: click the upload icon in the view title (or run `aicmd.importConnections`) → pick a JSON file and confirm. Same-name connections are overwritten, others are kept; a summary reports added / updated / skipped counts. Imported connections get new IDs and secrets are re-encrypted with the local key.

> The connection editor is the same `ConnectionEditor` component used by the desktop app. By default it only shows name, type, host / port, username and auth; **Group & Tags, Advanced Options (platform / RDP domain and size), Startup Script, Port Forwards, Keepalive, Terminal Appearance and Proxy Settings** are all collapsible optional sections (already-configured sections auto-expand with a badge when editing). SSH startup scripts / agent forwarding for jump hosts and **Proxy Settings** (direct, system or custom HTTP / HTTPS / SOCKS4 / SOCKS5 for SSH and RDP; see [Proxy Guide](../../docs/proxy.md)) remain fully supported. The extension shares the desktop backend, so the proxy connection is established by the local server and is independent of browser proxy settings.

### Configure AI

1. In the terminal WebView, click the robot icon (bottom-left sidebar) or the gear icon in the AI chat header.
2. Enter your API Key and Base URL (OpenAI, DeepSeek, Qwen, or any compatible endpoint).
3. Choose a model (default: `gpt-4o-mini`) and save.
4. You can now chat with the AI Agent in natural language — it observes terminal output, runs commands, and iterates until the task is done.

### Add a terminal to your editor's AI chat

In a connected AICmd terminal, right-click and choose **Add to AI Chat**:

1. Selected terminal text (or the most recent 200 lines when nothing is selected) is inserted into the chat input as an `@Terminal` context chip; nothing is sent automatically.
2. That terminal is exclusively bound to this conversation. A terminal indicator appears in the VSCode status bar; click it to detach.
3. The bound terminal's channel info travels with the reference as `[channel]` (session / connection / machine), `[mcp]` (temporary stdio MCP entry carried by the reference), `[bridge]` (one-shot command), `[tools]`, and `[valid]`. **No MCP config is written or modified**; after a service restart or port change, just attach the terminal again. Disabling the extension or detaching leaves nothing behind.
4. The AI gets AICmd tools. You can now ask something like "show me the nginx site config" — the AI checks the machine, reads the screen, runs commands, and summarizes the result.

**Tool choice**: prefer tools registered by the host — native VSCode uses `aicmd_sessionInfo`, `aicmd_sessionRead`, `aicmd_sessionExec`, `aicmd_sessionOutput`, `aicmd_sessionInterrupt`, `aicmd_sessionDetach` (reference with `#aicmdExec`); other editors use `session_info`, `session_read`, `session_exec`, `session_output`, `session_interrupt`, `session_detach`. Read truncated output in chunks instead of rerunning the command.

**One-shot bridge**: if the current agent cannot see those tools (for example, the CodeBuddy IDE agent filters extension tools), use the `[bridge]` command from the reference:

```bash
node "<extension-dir>/dist/mcp.js" --call session_exec '{"command":"uptime"}'
```

It only targets the currently bound terminal and returns `NO_BINDING` after detach. No MCP config edit and no hand-written HTTP requests are needed.

**RDP desktops**: right-click an RDP panel and choose **Add to AI Chat** to bind the desktop instead of a shell. The reference lists the `rdp_*` tools and carries an initial screenshot path plus a one-shot bridge example:

```bash
node "<extension-dir>/dist/mcp.js" --call rdp_screenshot '{}'
```

Tool names are normalized internally (`rdp_screenshot` → `screenshot`), so both forms work. The bridge prints the screenshot path as text; MCP clients get the image as image content. The same tools are available in the RDP panel's built-in AI chat.

**Android phones**: right-click an ADB panel and choose **Add to AI Chat** to bind the phone. The reference lists the `adb_*` tools (`adb_screenshot` / `adb_tap` / `adb_swipe` / `adb_input` / `adb_key` / `adb_shell` / `adb_wait`), e.g. `node "<extension-dir>/dist/mcp.js" --call adb_tap '{"x":300,"y":600}'`. Desktop-only and Android-only tools are strictly separated by the bound session type.

- Trae: attaches a terminal payload to Cascade through `workbench.action.chat.icube.open`.
- Stock VSCode 1.105+: adds the bound terminal as a single file reference named after the connection, with no extra prompt text; older versions fall back to a tool reference or the text snapshot.
- Cursor and Windsurf: prefill the chat input with `workbench.action.chat.open`; nothing is sent automatically.
- Cline, Continue and Roo Code: focus the plugin's chat input and paste the snapshot; nothing is sent automatically.
- Kiro / Qoder and other new forks: reuse `workbench.action.chat.open` when present; if no chat command can be discovered, the context (including tool names) is copied to the clipboard with a prompt to paste it manually.
- In stock VSCode the menu appears only after one of those AI chat extensions is active. If the plugin is started later, the menu appears without reloading the terminal.
- The snapshot is captured when you click the menu item; choose the action again to refresh it.
- Tongyi Lingma: use the tool names or the `[bridge]` command in the reference while in agent mode. Its MCP limit is 10 servers; this plugin occupies only a temporary entry and writes no config file.

**Safety boundaries**: only one terminal is bound at a time; commands are typed into your visible interactive shell and audited; dangerous commands are blocked; tools themselves receive no session/connection id — channel info is only carried by this reference and becomes invalid on detach. Press Ctrl+C in the terminal or click the status bar terminal indicator to detach at any time. **The blocklist is not exhaustive**: before irreversible operations (`rm`, overwrite, format, chmod, package removal, database writes), the AI should read the screen and explain the concrete impact in its reply first; tools registered natively in VSCode also show a confirmation prompt.

### File download (sz / ZMODEM)

When a terminal session triggers a file download (e.g. `sz file`), the WebView posts a save request to the extension host. VSCode shows a native **Save As** dialog; choose a destination and the file is written to disk.

### Stopping the backend

The backend child process starts on demand and stops when all AICmd WebView panels are closed (or the extension is deactivated). An AI-chat attachment always ends with its session: closing the panel detaches the terminal, and the next MCP call returns "not bound" until the user attaches a session again. If the backend crashes unexpectedly, all panels close and an error notification is shown; re-open a connection to restart it.

## Settings

Open **Settings → Extensions → AICmd** (or add to `settings.json`):

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `aicmd.dataDir` | string | `~/.aicmd` | Data directory for connections / sessions / AI config / audit logs. Leave empty to share the desktop / CLI `~/.aicmd`. |
| `aicmd.startPort` | number | `9802` | Starting port used when launching the AICmd service inside VSCode. If occupied, the extension scans forward for a free port. |

> Changing `aicmd.dataDir` or `aicmd.startPort` requires reloading the VSCode window to take effect (a notification prompts you to reload).

## Environment Variables

- `AICMD_NODE`: Path to the `node` executable used to launch the backend. By default the extension prefers the VSCode host runtime (Electron), then falls back to nvm / Homebrew / system node. Set this only if auto-detection fails.
- `AICMD_DATA_DIR`: Overrides the data directory for connections / sessions / AI config / audit logs (default `~/.aicmd`). Takes precedence over `aicmd.dataDir` setting.
- `AICMD_AUTH_DISABLED`: Set to `1` to disable local token authentication (rarely needed).

> The local-shell entry uses the special connection id `__local__`, which makes the backend spawn a local terminal session directly.

## Local Development

```bash
# 1. Install dependencies (ensure node-pty is compiled for your local Node)
pnpm install

# 2. Build the front-end + backend (produces dist/)
pnpm build-only

# 3. Install the extension's own build deps and compile the extension host
cd packages/vscode
npm install        # installs esbuild / @types/vscode / vsce
npm run compile    # or `npm run watch` for continuous rebuild
cd ../..

# 4. Press F5 in VSCode to launch the "Extension Development Host"
```

The F5 launch uses a `preLaunchTask` that automatically runs `pnpm build:vscode` (front-end + backend + extension host together).

## Packaging & Publishing

```bash
pnpm build:vscode      # build front-end + backend + extension host
node scripts/prepare-vscode-runtime.mjs
cd packages/vscode
vsce package           # produce a .vsix
vsce publish
```

> The distributed package must include the runtime (`server.js`, `dist/` including `rdp_client_bg.wasm`, `data/skills`, and `node_modules` with the native `node-pty`). Marketplace / Open VSX releases are built by CI, which runs `node scripts/prepare-vscode-runtime.mjs` to copy the runtime into `packages/vscode/runtime/` before packaging. For a local manual build, run that script before `vsce package` — the extension automatically prefers that directory when present.

## Notes

- The extension's backend listens only on `127.0.0.1`, and the WebView loads the front-end from the same origin, so no network exposure or token is required.
- RDP targets are always taken from the saved connection config, never from the browser client — a malicious page cannot redirect the tunnel to an arbitrary host.
- Backend logs are written to the **Output** panel → channel **AICmd** for troubleshooting startup issues.
- The WebView follows your VSCode color theme (light / dark / high-contrast) and interface language automatically.

## Support & Feedback

- Questions: the **Q&A** tab on the [Marketplace page](https://marketplace.visualstudio.com/items?itemName=fefeding.vscode-aicmd).
- Bugs & feature requests: [GitHub Issues](https://github.com/fefeding/ai-cmd/issues).
- 中文文档：[README.zh.md](https://github.com/fefeding/ai-cmd/blob/main/packages/vscode/README.zh.md)。
