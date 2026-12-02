# AICmd

**[中文文档](./README.zh.md)**

An AI-powered remote machine control platform. Connect to any server over SSH, any Windows desktop over RDP, or an Android phone over ADB — then let an autonomous AI agent operate them for you. The agent runs commands in the terminal, sees and drives graphical desktops, and taps/swipes on phones — all through natural language conversation.

**Three kinds of machine control, one agent:** shell control (SSH / local terminal) for commands, logs and scripts; GUI control (Windows RDP) where the agent watches the screen and drives the mouse and keyboard; and Android control (ADB) where it taps, swipes, types and runs `adb shell`. All are available in the built-in chat and can be bound to your editor's AI chat.

## Features

### AI Agent — Machine Control, Not Just Chat
The agent doesn't only answer questions — it **operates the connected machine**. In a shell it runs commands and scripts; on a Windows desktop it watches the screen and drives the mouse and keyboard; on an Android phone it taps, swipes, types and runs shell commands. All use the same OpenAI-compatible tool-calling loop and are available in the built-in chat and in an editor chat bound with **Add to AI Chat**.

- **Autonomous Operation**: AI agent directly executes commands in the terminal via tool calling (OpenAI function calling protocol). It observes output, makes decisions, and iterates until the task is done.
- **System Awareness**: Automatically detects OS, CPU, memory, disk, installed services, and available languages on first connection. The AI always knows what system it's working with.
- **Language Adaptation**: AI automatically responds in the same language as the user's message. Falls back to the UI locale when the message language is ambiguous.
- **Script Generation**: For complex multi-step tasks, the agent generates and executes scripts (Bash/Python/PowerShell) instead of running commands one by one.
- **Cross-Platform Intelligence**: Adapts commands based on target OS — uses `systemctl` on Linux, `launchctl` on macOS, `Get-Service` on Windows.
- **RDP GUI Control — the agent drives the desktop**: the same 16 `rdp_*` tools are available in the in-panel chat and in an editor chat bound with **Add to AI Chat** — screenshot/region crop, click/type/key, clipboard/paste, URL open, upload, batch and stability wait. The agent *sees* the desktop (screenshots reach the model as images, not base64 text), *reads* it with local OCR or clipboard text, and *acts* on it — navigating Windows, filling forms, running GUI-only tools that have no CLI.
- **Android phone control**: the `adb_*` tool set (`adb_screenshot` / `adb_tap` / `adb_swipe` / `adb_input` / `adb_key` / `adb_shell` / `adb_wait`) lets the agent look at the phone screen and tap, swipe, type and inspect packages/logs via `adb shell`. No root and no on-device app required — just USB debugging.
- **Local desktop control**: after opening a Local Shell, the toolbar can open a view of the machine running AICmd. The agent can inspect and drive that desktop with the same GUI tools used for RDP; it is not a saved connection.

### Skills System
- **Built-in Skills**: Pre-configured operational playbooks for common tasks:
  - Server Health Check — comprehensive system metrics collection
  - Log Analysis — error pattern detection with Python/awk scripts
  - Docker Management — container lifecycle operations
- **Custom Skills**: Create your own skills as markdown files in `~/.aicmd/skills/`. Skills define domain-specific SOPs, project-specific knowledge, or any workflow the LLM doesn't already know.
- **Slash Commands**: Trigger skills with `/skill-name` in the chat input.

### Command Audit & Replay
- **Full Audit Trail**: Every command executed by the AI agent is automatically recorded with timestamp, session, command, output, duration, and status (success/error/blocked/rewritten).
- **Timeline View**: Browse audit logs by date with keyword search and status filtering.
- **Statistics Dashboard**: Overview of total commands, success/error/blocked counts.
- **Export**: Export audit logs as JSON or CSV for compliance and incident review.
- **Real-time Updates**: New audit entries appear instantly in the Audit panel via WebSocket.
- **Auto Cleanup**: Logs older than 30 days are automatically purged.

### Real-time Log Monitoring + AI Anomaly Detection
- **One-Click Tail**: Monitor any log file (`tail -f`) on remote SSH servers or local machine.
- **Pattern Detection**: Automatically detects ERROR, FATAL, CRITICAL, Exception, Traceback, and other anomaly patterns.
- **Alert System**: Categorized alerts (critical/error/warning) with timestamps and highlighted log lines.
- **AI Analysis**: Send recent log lines to the AI agent for intelligent anomaly analysis and recommendations.
- **Color-Coded Output**: Error lines in red, warnings in yellow, debug in dimmed — easy to scan.

### Batch Operations (Multi-Server)
- **Parallel Execution**: Select multiple active SSH sessions and execute the same command on all of them simultaneously.
- **Aggregated Results**: View per-server results with success/failure status, output, and execution time.
- **Server Selector**: Multi-select UI with Select All / Clear options, showing session names and connection types.
- **Expandable Details**: Click any result to see full command output, with copy-to-clipboard support.
- **Task History**: Recent batch tasks are stored for review.

### Jump Host & SSH Agent Forwarding
- **Startup Script**: Configure a per-connection script that runs automatically after SSH login — ideal for jump host scenarios (e.g., `ssh target-server` to hop to the final destination).
- **SSH Agent Forwarding**: Forward your local SSH agent to the remote server, enabling key-based authentication for subsequent SSH hops without storing keys on intermediate servers.
- **Auto-Detection**: Automatically detects the local SSH agent socket (`SSH_AUTH_SOCK` on Linux/macOS, OpenSSH agent pipe on Windows).
- **Smart System Info**: For jump host sessions, system information is actively collected from the target server (not the jump host) when the AI needs it.
- See [Jump Host Guide](./docs/jump-host.md) for detailed setup instructions.

### Terminal
- **SSH Remote Terminal**: Full SSH client based on xterm.js + ssh2 with 256-color support.
- **Local Shell**: Native local shell via node-pty (Bash/Zsh on macOS/Linux, PowerShell on Windows). When the backend supports it, the toolbar also shows **Open Local Desktop**.
- **File Transfer**: rz/sz (ZMODEM) file upload and download with automatic binary handling.
- **Multi-Session**: Tab-based multi-session management with persistent state across restarts.
- **Auto-Reconnect**: One-click reconnection for dropped SSH sessions.
- **Session Persistence**: All sessions and chat history are persisted on the server side.
- **Adaptive Layout**: Terminal automatically resizes when the AI chat panel is toggled, maintaining proper column count.

### General
- **Connection Management**: Visual SSH / RDP connection configuration (CRUD) with key-based, password, and auto auth. The editor shows only required fields by default; group / tags, platform, startup scripts, port forwards, keepalive, terminal appearance and proxy settings live in collapsible sections and auto-expand when already configured. Local Desktop is intentionally **not** a saved connection type.
- **Connection Grouping & Search**: The sidebar tree collapses connections by **group** or **tag**; search covers name, host, username, group and tags. Set group / tags in the connection editor.
- **Connection Backup & Sharing**: Export connections to JSON (secrets omitted by default for team sharing; include passwords / keys explicitly for personal backups). Import overwrites same-name connections and reports added / updated / skipped counts.
- **Connection Proxy**: Per-connection direct / system / custom proxy (HTTP, HTTPS, SOCKS4, SOCKS5) for SSH and RDP, including automatic OS proxy detection and bypass rules. See [Proxy Guide](./docs/proxy.md).
- **i18n**: Chinese / English UI with runtime language switching.
- **Desktop App**: Cross-platform desktop client via Electron (Windows, macOS, Linux).
- **Chat History**: Persistent AI conversation history with browsing and restoration across sessions.
- **CI/CD**: Automated multi-platform builds via GitHub Actions — push a version tag to generate installers for all platforms.

## Screenshot

![AICmd Example](https://github.com/fefeding/ai-cmd/blob/main/docs/images/screen.png?raw=true)

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Frontend | Vue 3 + TypeScript + Vite + Bootstrap 5 + xterm.js |
| Backend | Node.js + Express + WebSocket (ws) |
| SSH/PTY | ssh2 + node-pty |
| RDP | IronRDP-WASM + RDCleanPath byte tunnel |
| Local desktop | nut-js native screen capture and system input |
| AI | OpenAI-compatible API (supports any compatible endpoint) |
| Build | Vite + TypeScript + electron-builder |

## Quick Start

### Install

```bash
npm install -g @fefeding/aicmd
# or
pnpm add -g @fefeding/aicmd
```

### Requirements

- Node.js >= 18

### Start Server

```bash
# Start (default port 9802, auto-finds available port)
aicmd start

# Custom port
aicmd start --port 3000

# Stop / Restart
aicmd stop
aicmd restart

# Version
aicmd -v
```

Then open http://localhost:9802 in your browser.

### Configure AI

1. Click the robot icon (bottom-left sidebar) or the gear icon in the AI chat header.
2. Enter your API Key and base URL (supports OpenAI, DeepSeek, Qwen, or any compatible API).
3. Choose a model (default: `gpt-4o-mini`).
4. Save and start chatting.

### Local Desktop

Local Desktop controls the machine running AICmd itself; it is not a saved connection and has no host / port / credentials to configure.

1. Open a **Local Shell** and wait for it to connect. If the backend supports local desktop, the terminal toolbar shows **Open Local Desktop**.
2. The desktop opens in **view-only** mode by default. Click **Control local desktop** to take over the mouse and keyboard; click the exit button or press `Esc` to release them.
3. In the Electron app, entering control mode minimizes the AICmd window so screen capture does not record its own preview. `Esc` restores the window.
4. On macOS, grant **Screen Recording** and **Accessibility** to the app running the backend (Node.js / VS Code / CodeBuddy / Terminal), then restart it. Do not start the service with `sudo`.
5. Production servers must set `AICMD_LOCAL_DESKTOP=1` to enable this feature; Vite dev mode enables it by default (`AICMD_LOCAL_DESKTOP=0` disables it).

A failed local desktop session never auto-retries — use **Check permissions / Open Settings** if needed, then click **Reconnect** manually.

### Development

```bash
# Clone and install
git clone <repo-url>
pnpm install

# Dev mode (with hot reload)
pnpm dev
# Visit http://localhost:9801

# Build
pnpm build          # Frontend + server
pnpm build-server   # Server only

# Start production
node server.js --port 3000
```

### Desktop App (Electron)

Pre-built installers are available from [GitHub Releases](https://github.com/fefeding/ai-cmd/releases), or build from source:

```bash
pnpm electron:dev          # Dev mode
pnpm electron:build        # Current platform
pnpm electron:build:win    # Windows (NSIS installer)
pnpm electron:build:mac    # macOS (DMG, x64 + arm64)
pnpm electron:build:linux  # Linux (AppImage)
```

### macOS 打开提示

CI 自动构建的 macOS 客户端**未使用 Apple Developer ID 签名公证**（无证书），下载后首次打开会被 Gatekeeper 拦截，并非文件损坏。不同 macOS 版本提示不同：

- 较新版本：`Apple 无法验证“AICmd”是否包含可能危害 Mac 安全或泄漏隐私的恶意软件`，弹窗只有“完成”和“移到废纸篓”，没有“仍要打开”。
- 较旧版本：`“AICmd”已损坏，无法打开。你应该移到废纸篓。`

任选一种方式解除拦截：

```bash
# 方式 1：下载/安装后移除 quarantine 属性，再重新打开
xattr -cr /Applications/AICmd.app
open /Applications/AICmd.app
```

- 方式 2：打开「系统设置 → 隐私与安全性」，在底部找到被拦截的提示，点「仍要打开」。
- 方式 3：在 Finder 中右键 `AICmd.app` → 「打开」→ 再次点「打开」。

CI 的 ad-hoc 签名（`codesign --sign -`）不能消除该提示，只有 Developer ID 签名 + 公证（notarization）才可以。如果你自己有 Developer ID 证书，可在本地直接 `pnpm electron:build:mac` 出已签名的版本（脚本会自动从 keychain 取证书）。

### Automated Builds (CI/CD)

Two tag prefixes trigger different workflows — push to the `github` remote (the `origin` mirror does not run Actions):

```bash
# Client installers only (Windows / macOS / Linux)
git tag v0.1.27
git push github v0.1.27

# Client installers + VSIX + GitHub Release + VS Code Marketplace + Open VSX
git tag aicmd-v0.1.27
git push github aicmd-v0.1.27
```

For `aicmd-v*` tags the version must match `packages/vscode/package.json`, otherwise CI fails. Or trigger manually from the **Actions** tab with platform selection.

### VSCode Extension

AICmd also ships as a VSCode extension that runs the **same** backend and front-end inside the editor — no separate install needed. It launches `server.js` as a child process (bound to `127.0.0.1`) and loads the SPA through a same-origin WebView iframe, so all features (SSH/local terminal, RDP remote desktop, AI Agent, skills, audit, log monitoring, batch ops, file transfer) work in-editor. Connection data is shared with the desktop/CLI via `~/.aicmd/connections.json`.

- **Install / build from source**: see [`packages/vscode/README.md`](./packages/vscode/README.md) for detailed setup, usage, settings, and packaging instructions.
- **Quick dev loop**:

```bash
pnpm build:vscode      # build front-end + backend + extension host
cd packages/vscode && npm run watch   # continuous extension rebuild
# then press F5 in VSCode to launch the Extension Development Host
```

- **Package**: `pnpm build:vscode && cd packages/vscode && vsce package` produces a `.vsix`.
- **Key settings**: `aicmd.dataDir` (data directory, default `~/.aicmd`), `aicmd.startPort` (starting port, default `9802`).
- **Commands**: `AICmd: 打开终端`, `AICmd: 搜索连接（名称 / 分组 / 标签）`, `AICmd: 连接分组方式（按分组 / 按标签）`, `AICmd: 导出连接 JSON`, `AICmd: 导入连接 JSON`, plus connection add / edit / delete / refresh in the Activity Bar's **AICmd → Connections** view. See the [extension usage guide](./packages/vscode/README.md).

## AI Usage Examples

### Natural Language Operations
```
You: Check if nginx is running and show recent error logs
AI: [executes systemctl status nginx, then reads error logs, provides analysis]

You: Find the top 5 processes consuming memory
AI: [generates and runs a ps/sort script, presents results as a table]

You: Clean up Docker images older than 7 days
AI: [runs docker system prune with filters, reports freed space]
```

### GUI Machine Control (Windows RDP)
```
You: On the Windows desktop, open the billing app and tell me the balance for account 12345
AI: [takes a screenshot, reads the screen, opens the app by clicking/type,
     copies the on-screen text via Ctrl+A/Ctrl+C, reads the clipboard, reports the balance]

You: Open https://intranet.local/report in the desktop's browser
AI: [uses rdp_open_url on the remote machine, waits for the page to settle, screenshots the result]
```

### Using Skills
```
You: /server-health-check
AI: [generates a comprehensive health check script, executes it, analyzes all metrics]

You: /log-analyze /var/log/nginx/error.log
AI: [creates a Python analysis script, shows error distribution and patterns]
```

### AI Analysis
```
You: [Switch to Monitor tab, enter /var/log/nginx/error.log, click Start]
AI: [Real-time log streaming with anomaly detection]
    [Alert: CRITICAL - OutOfMemoryError detected at 14:23:05]
    [Click AI Analyze → AI summarizes error patterns and suggests fixes]
```

### Batch Operations
```
[Click the server rack icon in sidebar → Select 5 servers]
Command: systemctl status nginx
→ All 5 servers respond simultaneously with status output
→ Failed servers are highlighted in red with error details
```

### Custom Skills

Create `~/.aicmd/skills/my-deploy.md`:
```markdown
---
name: Deploy My App
description: Deploy the production application with zero-downtime
tags: [deploy, ops]
---

Steps to deploy:
1. Pull latest code from git
2. Run database migrations
3. Build assets
4. Restart with PM2 (graceful reload)
...
```

Then trigger with `/deploy-my-app` in the chat.

## Documentation

- [Architecture Design](./docs/ARCHITECTURE.md) — Core architecture, Agent loop, skills system, MCP integration
- [Jump Host Guide](./docs/jump-host.md) — SSH jump host and agent forwarding configuration
- [Proxy Guide](./docs/proxy.md) — Direct / system / custom proxy configuration for SSH and RDP
- [Deployment Guide](./docs/deployment.md) — Docker, npm, Electron, and CI/CD deployment
- [Custom Skills Guide](./docs/skills-guide.md) — How to create and author custom AI skills, including RDP GUI playbooks

## Project Structure

```
.
├── .github/workflows/ # GitHub Actions CI/CD
├── bin/              # CLI entry (aicmd command)
├── data/skills/      # Built-in AI skills
├── dist/             # Build output
├── docs/             # Documentation
├── electron/         # Electron main process & preload
├── public/           # Static assets
├── scripts/          # Build scripts (Electron)
├── server/           # Server source (TypeScript)
│   ├── model/        # Entity definitions
│   ├── service/      # Business logic (AI, SSH, Skills, Audit, Monitor, Batch)
│   └── index.ts      # Server entry
├── src/              # Frontend source (Vue 3)
│   ├── components/   # Vue components
│   │   ├── ai-chat/  # AI chat panel (Chat / Audit tabs)
│   │   ├── ai-settings/ # AI config modal
│   │   ├── audit-panel/ # Command audit timeline
│   │   ├── batch-panel/ # Multi-server batch operations
│   │   ├── connection-editor/ # Connection config (jump host, agent forwarding)
│   │   └── ...       # Terminal, sidebar, etc.
│   ├── locales/      # i18n translations
│   ├── service/      # Frontend API services
│   ├── stores/       # Pinia state management
│   └── views/        # Page views
├── view/             # HTML templates
└── server.js         # Production startup
```

## Data Storage

All data is stored locally on the server:

| Data | Path |
|------|------|
| Connections | `~/.aicmd/connections.json` |
| Sessions | `~/.aicmd/sessions.json` |
| AI Config | `~/.aicmd/ai-config.json` |
| Chat History | `~/.aicmd/ai-history/` |
| Audit Logs | `~/.aicmd/audit/YYYY-MM-DD.jsonl` |
| User Skills | `~/.aicmd/skills/*.md` |
| Trash Bin | `~/.aicmd/.trash/` |

Use `AICMD_DATA_DIR` environment variable to override the data directory.

Connection passwords, private keys and proxy passwords are stored encrypted (AES-256-GCM) in `connections.json`. Exported JSON **omits secrets by default** (safe to share with a team); only an explicit "include passwords / private keys" choice writes plaintext credentials — use that only for personal backups and store the file carefully.

## Safety Mechanisms

The AI agent includes built-in command-level safety protections to reduce the risk of destructive operations:

### Delete Protection (Trash Bin)
- All `rm` commands (Linux/macOS) are automatically rewritten to `mv` into `~/.aicmd/.trash/` instead of permanent deletion.
- Windows `Remove-Item`/`del`/`rd` commands are similarly rewritten to `Move-Item` into `%USERPROFILE%\.aicmd\.trash\`.
- Trashed files are timestamped (e.g. `_del_1716000000_filename`) to avoid naming conflicts.
- To recover a file, simply browse the trash directory and move it back.

### Dangerous Operation Blocking
The following irreversible, destructive operations are blocked entirely:

| Platform | Blocked Operations |
|----------|-------------------|
| Linux/macOS | `rm -rf /`, `mkfs.*` (disk formatting), `dd of=/dev/sd*` (disk overwrite), fork bombs |
| Windows | `format C:`, `Clear-Disk`, `Remove-Item C:\`, `rd /s C:\` |

### Platform Awareness
The safety layer automatically detects the target session's OS (via systemContext) and applies the appropriate Unix or Windows rules — no manual configuration required.

## Cross-Platform Support

The terminal and AI agent work on:

| Platform | Shell | AI Scripting |
|----------|-------|-------------|
| Linux | bash/zsh | Bash + Python + Node.js |
| macOS | zsh/bash | Bash + Python + Node.js |
| Windows | PowerShell 7+/5.x | PowerShell + Python + Node.js |

The AI agent automatically detects the target OS and selects appropriate commands.

### Windows Remote Desktop (RDP) Connections

In addition to SSH terminals, this tool supports connecting to Windows via a **graphical desktop**. The RDP protocol stack runs **in the browser via IronRDP-WASM** — no guacd daemon, no local RDP client, no third-party software on the target. The local server only provides a thin RDCleanPath byte tunnel to port 3389.

**1. Enable Remote Desktop** on the target Windows (Settings → System → Remote Desktop → Enable), and ensure port 3389 is reachable.

**2. No server-side setup needed.** The WASM module is bundled with the app. In browser / VSCode mode the local AICmd server exposes `/ws/rdp`; in the Electron desktop app a loopback proxy is started automatically. Nothing else to install.

**3. Create a connection**: choose "Windows Remote Desktop (RDP)" as the type, fill in host, port (3389), username and password. The domain (for domain accounts; leave blank for local) and screen size (default 1280×800) are in the collapsed **Advanced Options (optional)** section.

**4. Use it**: mouse click/move, full keyboard input (including modifier keys and function keys), and adaptive resolution are supported. The toolbar provides clipboard, upload, download, reconnect, and **fullscreen** buttons (native fullscreen where permitted; a CSS fallback in restricted hosts, and window-level fullscreen in the VSCode extension). If another connection to the same machine takes over the session, the old tab shows a disconnected overlay with a one-click reconnect button.

#### AI chat in the RDP panel

- Click the 🤖 button in the toolbar to open the built-in AI chat; the ⚙️ button in its header opens AI settings (wired up in all three modes: Web, Electron and VSCode extension).
- Environment info is session-aware: SSH / local sessions keep their own collection logic. An RDP session has no shell of its own, so the server's **local machine environment is never reported as the remote desktop's environment**.
- Use the **Shell** dropdown at the top of the panel to bind a connected terminal session. The chat then shows that shell's environment (explicitly labeled as possibly a different host from the RDP desktop), and AI command tools run in that shell. To inspect the remote Windows machine, bind an SSH session to that machine.
- With no shell bound, only the RDP connection details (name / host / username) and an "unknown remote environment" note are shown; use GUI tools such as `rdp_screenshot` to inspect the desktop.
- Environment info is collected fresh each time the chat opens and is never restored from chat history, so stale or incorrect info is not displayed.

**AI desktop control (built-in chat and editor chat are equivalent)**: the in-panel AI chat and an external editor chat bound with **Add to AI Chat** use the same `rdp_*` tool definitions, the same control channel and the same result summaries. Screenshots are delivered as real images to the model — MCP clients receive MCP image content, the built-in chat attaches them to the next turn (including multiple screenshots from one `rdp_batch`). A `--call` one-shot bridge prints only text and the image path; do not expect the image inline in the terminal.

| Tool | Purpose |
|---|---|
| `rdp_screenshot` | Capture the desktop (JPEG quality 0.6 by default); optional `quality` and `region` crop. Coordinates in a cropped image are relative to the crop origin. With `dedupe:true`, no image is returned when the screen is pixel-identical to the last delivered screenshot (saves image tokens); on change it includes `diffRegion` (desktop-pixel bbox of what changed) for a cheap follow-up `region` crop. |
| `rdp_wait_for` | Poll screenshots until the screen stabilizes; returns the final image with `stable`, `frames`, `elapsedMs` and a `reason` when it stays animated. Prefer it over a fixed `rdp_wait` + screenshot. |
| `rdp_click`, `rdp_type`, `rdp_key`, `rdp_scroll` | Mouse and keyboard input; coordinates are desktop pixels from a full screenshot. Use `rdp_type` for short text only. `rdp_click` accepts `screenshot:true` (plus `screenshotRegion`) to return a screenshot right after the click, fusing "click + observe" into one call. |
| `rdp_find_text`, `rdp_click_text` | Locate a control by its visible label: `find_text` returns absolute desktop coordinates and a bbox; `click_text` does locate + click (+ optional screenshot) in one call. Uses fast client-side OCR (tesseract.js) first with zero LLM round-trip, falling back to the configured multimodal LLM on miss. `ocr:false` forces LLM vision; `ocrTimeoutMs` controls the OCR timeout. |
| `rdp_read_clipboard`, `rdp_copy_text` | **Preferred path for reading text**: `read_clipboard` reads the remote clipboard text; `copy_text` does optional click-focus → Ctrl+A → Ctrl+C → read in one call. Use these for amounts, labels, lists and table content instead of screenshot vision — text costs almost no tokens while an image costs hundreds to thousands. |
| `rdp_clipboard`, `rdp_paste` | Put text on the remote clipboard; `rdp_paste` also sends `Ctrl+V` in one step. |
| `rdp_open_url` | Open an `http(s)` URL in the remote browser in one step (clipboard + `Ctrl+L` + paste + Enter). The URL is opened **on the remote machine**, which may reach hosts unreachable from your local computer. |
| `rdp_upload` | Upload a base64-encoded file through the RDP file channel. |
| `rdp_batch` | Run up to 20 actions in one call with a total time budget. On failure it returns `ok:false`, `failedIndex` and the results of steps that already ran — those actions already happened on the desktop. |
| `rdp_wait` | Fixed-duration wait for simple cases. |

**Image token optimization**: the prompt tells the Agent to prefer text over images — use `copy_text` / `read_clipboard` for reading text, screenshots only for layout and icons; use `rdp_screenshot dedupe=true` for observation (no image attached when unchanged), and inspect a `diffRegion` with `region` rather than pulling another full screen. At most 2 screenshots are attached per turn (was 4).

**Workflow memory**: the built-in chat remembers useful operation paths per server (`connectionId` / `host`), for both RDP desktops and plain SSH terminals. After a non-trivial GUI task — especially one that needed search or several menu attempts — the Agent calls `remember_workflow(goal, steps, hints)` to save the path. On future conversations on the same machine, those workflows are injected into the prompt so the Agent follows them directly instead of exploring again, and it reports `mark_workflow_used(goal)` after completing a task that way (reliability ranking). Use `list_workflows` to review and `forget_workflow` to delete. Memories live in the data directory under `ai-memory/` (filenames are hashes of the server key, never plaintext) and never store credentials.

**Agent execution budget**: the built-in chat allows 60 iterations per turn (200-message history window). Near the limit it injects efficiency nudges via `steer` (prefer `rdp_batch` / `click_text`, use the app's top search box instead of drilling through menus, avoid duplicate screenshots). If the iteration cap is still hit with the task unfinished, it clears the forced final summary and auto-continues up to 2 times before stopping with an explanation. Users can stop at any time.

`rdp_*` tool names are normalized to unprefixed method names internally, so both `rdp_screenshot` and `screenshot` work over the local bridge. Screenshots are saved to a 0700 directory under the OS temp folder with 0600 file permissions and cleaned up after 30 minutes. Detaching the session invalidates the bridge immediately.

**Text clipboard (live)**: copy text locally, then press `Ctrl/Cmd + V` inside the remote desktop — the **current** local clipboard is pushed into the RDP channel at paste time (not the value from when the connection opened). Text copied on the remote is written back to the local clipboard automatically.

**Copying files INTO the remote** (3 ways; all need a final paste inside the remote desktop):
1. **Copy locally + paste (recommended)**: copy files in your OS file manager (Finder / Explorer), click the remote desktop once to focus it, then press `Ctrl/Cmd + V` **inside the remote desktop** — the files ride the paste event into the RDP clipboard and the remote pulls them immediately, with no extra confirmation. This works in the VSCode extension too (the WebView uses a hidden editable target to capture the native paste event inside the cross-origin iframe).
2. **Toolbar upload**: click the upload (📤) button, choose files, then press `Ctrl/Cmd + V` inside the remote desktop (or right-click → Paste in the target folder). A toast reminds you of this step.
3. **Drag & drop**: drag files onto the remote desktop canvas, then press `Ctrl/Cmd + V` inside the remote desktop.

The file transfer panel at the bottom shows each file's name and status (`waiting for remote paste` → transferred); large files are streamed in chunks. To copy files **out**, copy them in the remote Windows and click the download (📥) button.

> - On macOS, `Cmd + V` is mapped to the remote Windows `Ctrl + V`, so Mac copy/paste shortcuts work as expected.
> - In the VSCode extension, "copy locally + paste" works directly — the WebView uses a hidden editable target to capture the native paste event (with `clipboardData.files`) inside the cross-origin iframe. If a host still blocks file clipboard access, the toolbar upload button remains as a fallback.
> - Works in all three modes: browser + local server, VSCode extension, and the Electron desktop app. CredSSP is enabled by default.

### Android Phone Connection (ADB)

Create a connection with type **Android Phone (ADB)**. Prerequisites:

1. Install **Android SDK platform-tools** locally (`adb` on `PATH`), or set the adb executable path in the connection's advanced options / `AICMD_ADB_PATH`.
2. Enable **Developer options → USB debugging** on the phone, connect via USB and authorize this computer. Wi-Fi works too after `adb connect <ip>:5555`.
3. The device serial field may be left empty — the first online device is used automatically.

The tab shows a live phone screen (8fps by default, adjustable 1-15). Mouse clicks and drags become taps and swipes; the toolbar has back/home/menu keys and a text field (`Enter` sends ASCII text to the focused field). Both the in-panel AI chat and **Add to AI Chat** expose the `adb_*` tools.

> Limitations: frames are polled with `adb exec-out screencap -p` rather than an H.264 stream, so the frame rate depends on capture speed. `adb input text` only supports ASCII — for non-ASCII text, set the clipboard via `adb shell` and paste. iOS cannot offer an equivalent generic remote control due to platform restrictions.

## License

MIT
