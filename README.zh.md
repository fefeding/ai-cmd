# AICmd

**[English](./README.md)**

一款 AI 驱动的**远程机器操控平台**。通过 SSH 连接任意服务器，通过 RDP 打开 Windows 图形桌面，或通过 ADB 操作 Android 手机——然后让自主 AI Agent 替你操作它们。Agent 在终端里执行命令，在图形桌面上能看懂屏幕、读取文字、点击、输入、打开网址、传输文件——一切通过自然语言对话完成。

**三种机器操控，一个 Agent**：Shell 操控（SSH / 本地终端）负责命令、日志与脚本；GUI 操控（Windows RDP）让 Agent 像坐在机器前的人一样盯着屏幕、操作鼠标键盘；Android 操控（ADB）让 Agent 点击、滑动、输入文本并执行 `adb shell`。三者既可在内置对话中使用，也能绑定到编辑器的 AI 对话。

## 功能特性

### AI Agent —— 操控机器，而不只是聊天
Agent 不只是回答问题，它**真正操作你连接的机器**：在 Shell 中运行命令与脚本；在 Windows 桌面上看着屏幕、驱动鼠标键盘；在 Android 手机上点击、滑动、输入并执行 shell 命令。三者共用同一套 OpenAI 兼容的工具调用循环，既可用于内置对话，也可通过「添加到 AI 对话」绑定到编辑器对话。

- **自主操作**：AI Agent 通过工具调用（OpenAI function calling 协议）直接在终端中执行命令。它观察输出、做出决策并迭代直到任务完成。
- **系统感知**：首次连接时自动检测操作系统、CPU、内存、磁盘、已安装服务和可用语言。AI 始终了解它在什么系统上工作。
- **语言自适应**：AI 自动匹配用户消息的语言进行回复。当消息语言不明确时，回退到前端 UI 设置的语言。
- **脚本生成**：对于复杂的多步任务，Agent 会生成并执行脚本（Bash/Python/PowerShell），而不是逐条运行命令。
- **跨平台智能**：根据目标操作系统自适应命令 — Linux 用 `systemctl`，macOS 用 `launchctl`，Windows 用 `Get-Service`。
- **RDP 图形界面操作 —— Agent 亲手操控桌面**：面板内置对话与通过「添加到 AI 对话」绑定的编辑器对话共用同一套 16 个 `rdp_*` 工具——截图/局部裁剪、点击/输入/快捷键、剪贴板/粘贴、打开网址、上传文件、批量操作与画面稳定等待。Agent 能**看懂**桌面（截图以图片而非 base64 文本交给模型）、用本地 OCR 或剪贴板**读取**屏幕文字，并据此**行动**——操作只有图形界面、没有命令行的 Windows 软件与流程。
- **Android 手机操作 —— Agent 直接点屏**：新增 `adb_*` 工具集（`adb_screenshot` / `adb_tap` / `adb_swipe` / `adb_input` / `adb_key` / `adb_shell` / `adb_wait`）。Agent 先看截图再点按/滑动，并通过 `adb shell` 查包、启应用、读日志。手机无需 root 或安装 App，只需开启 USB 调试。
- **本机桌面操作**：打开本地 Shell 后可从工具栏查看运行 AICmd 的这台机器。Agent 可复用 RDP 的同一套 GUI 工具观察并操作该桌面；它不是可保存的连接。

### Skills 技能系统
- **内置技能**：预配置的常用任务操作手册：
  - 服务器健康检查 — 全面的系统指标采集
  - 日志分析 — 使用 Python/awk 脚本进行错误模式检测
  - Docker 管理 — 容器生命周期操作
- **自定义技能**：在 `~/.aicmd/skills/` 目录下创建 Markdown 格式的技能文件。技能可定义领域 SOP、项目专有知识或 LLM 不熟知的任何工作流。
- **斜杠命令**：在聊天输入中使用 `/skill-name` 触发技能。

### 命令审计与回放
- **完整审计轨迹**：AI Agent 执行的每条命令都会自动记录时间戳、会话、命令、输出、耗时和状态（成功/失败/拦截/改写）。
- **时间线视图**：按日期浏览审计日志，支持关键词搜索和状态过滤。
- **统计概览**：总命令数、成功/失败/拦截数量一目了然。
- **导出**：支持导出 JSON 或 CSV 格式，满足合规和事故审查需求。
- **实时更新**：新的审计条目通过 WebSocket 即时出现在审计面板中。
- **自动清理**：超过 30 天的日志自动清除。

### 实时日志监控 + AI 异常检测
- **一键 Tail**：监控远程 SSH 服务器或本机的任意日志文件（`tail -f`）。
- **模式检测**：自动检测 ERROR、FATAL、CRITICAL、Exception、Traceback 等异常模式。
- **告警系统**：分类告警（严重/错误/警告），带时间戳和高亮日志行。
- **AI 分析**：将最近的日志行发送给 AI Agent 进行智能异常分析和建议。
- **彩色输出**：错误行红色、警告行黄色、调试行灰色 — 易于快速扫描。

### 批量操作（多服务器）
- **并行执行**：选择多个活跃 SSH 会话，同时执行相同命令。
- **汇总结果**：查看每台服务器的结果，包含成功/失败状态、输出和执行时间。
- **服务器选择器**：多选 UI，支持全选/取消全选，显示会话名称和连接类型。
- **可展开详情**：点击任意结果查看完整命令输出，支持一键复制。
- **任务历史**：最近的批量任务会被保存以供回顾。

### 跳板机与 SSH Agent 转发
- **启动脚本**：为每个连接配置登录后自动执行的脚本 — 适用于跳板机场景（如 `ssh target-server` 跳转到目标机器）。
- **SSH Agent 转发**：将本机 SSH Agent 转发到远程服务器，使后续 SSH 跳转可使用本机密钥认证，无需在中间服务器存放密钥。
- **自动检测**：自动检测本机 SSH Agent 套接字（Linux/macOS 的 `SSH_AUTH_SOCK`，Windows 的 OpenSSH Agent 管道）。
- **智能系统信息**：跳板机会话中，AI 需要系统信息时主动从目标服务器采集（而非跳板机）。
- 详见 [跳板机配置指南](./docs/jump-host.md)。

### 终端
- **SSH 远程终端**：基于 xterm.js + ssh2 的完整 SSH 客户端，支持 256 色。
- **本地 Shell**：通过 node-pty 提供原生本地 Shell（macOS/Linux 上为 Bash/Zsh，Windows 上为 PowerShell）。后端支持时，工具栏还会出现「打开本机桌面」按钮。
- **文件传输**：rz/sz（ZMODEM）文件上传和下载，自动处理二进制文件。
- **多会话**：基于标签页的多会话管理，重启后状态持久化。
- **自动重连**：一键重连断开的 SSH 会话。
- **会话持久化**：所有会话和聊天历史均在服务端持久化。
- **自适应布局**：开关 AI 聊天面板时终端自动调整尺寸，保持正确的列数。

### 通用
- **连接管理**：可视化 SSH / RDP 连接配置（增删改查），支持密钥、密码和自动认证。编辑器默认只显示必填项，分组 / 标签、目标平台、启动脚本、端口转发、保活、终端外观和代理等可选配置均折叠在卡片中；已有配置会自动展开并显示标记。本机桌面刻意不作为可保存连接类型。
- **连接分组与搜索**：侧栏树可按「分组」或「标签」折叠，支持按名称、主机、用户名、分组和标签搜索；分组与标签在连接编辑器中填写。
- **连接备份与共享**：连接配置可导出为 JSON（默认不含密码 / 私钥，适合团队共享；确认后包含凭据可用于备份），导入时按名称覆盖同名连接并提示新增 / 覆盖 / 跳过数量。
- **连接代理**：SSH / RDP 连接可单独配置直连、系统代理或自定义代理（HTTP、HTTPS、SOCKS4、SOCKS5），自动读取系统代理并支持绕过规则。详见[代理配置指南](./docs/proxy.md)。
- **国际化**：中文 / 英文 UI，运行时语言切换。
- **桌面应用**：通过 Electron 提供跨平台桌面客户端（Windows、macOS、Linux）。
- **聊天历史**：持久化 AI 对话历史，支持跨会话浏览和恢复。
- **CI/CD**：通过 GitHub Actions 自动化多平台构建 — 推送版本标签即可生成全平台安装包。

## 截图

![AICmd 示例界面](https://github.com/fefeding/ai-cmd/blob/main/docs/images/screen.png?raw=true)

## 技术栈

| 层级 | 技术 |
|------|------|
| 前端 | Vue 3 + TypeScript + Vite + Bootstrap 5 + xterm.js |
| 后端 | Node.js + Express + WebSocket (ws) |
| SSH/PTY | ssh2 + node-pty |
| RDP | IronRDP-WASM + RDCleanPath 字节隧道 |
| 本机桌面 | nut-js 原生屏幕采集与系统输入 |
| AI | OpenAI 兼容 API（支持任意兼容端点） |
| 构建 | Vite + TypeScript + electron-builder |

## 快速开始

### 安装

```bash
npm install -g @fefeding/aicmd
# 或
pnpm add -g @fefeding/aicmd
```

### 环境要求

- Node.js >= 18

### 启动服务

```bash
# 启动（默认端口 9802，自动寻找可用端口）
aicmd start

# 自定义端口
aicmd start --port 3000

# 停止 / 重启
aicmd stop
aicmd restart

# 版本
aicmd -v
```

然后在浏览器中打开 http://localhost:9802。

### 配置 AI

1. 点击左下角侧边栏的机器人图标，或 AI 聊天头部的齿轮图标。
2. 输入 API Key 和基础 URL（支持 OpenAI、DeepSeek、通义千问或任何兼容 API）。
3. 选择模型（默认：`gpt-4o-mini`）。
4. 保存并开始对话。

### 本机桌面

本机桌面操作的是运行 AICmd 的这台机器本身；它不是可保存的连接，无需填写主机、端口或账号。

1. 打开**本地 Shell** 并等待连接成功。后端支持时，终端工具栏会出现「打开本机桌面」按钮。
2. 本机桌面默认是**只观看**。点击「控制本机桌面」后接管鼠标键盘；点击退出按钮或按 `Esc` 释放。
3. Electron 桌面端进入控制模式时会自动最小化自身窗口，避免采集到预览窗口自身；按 `Esc` 会恢复窗口。
4. macOS 上需要为运行后端的程序（Node.js / VS Code / CodeBuddy / 终端）授予「屏幕录制」与「辅助功能」权限并重启程序；不要用 `sudo` 启动服务。
5. 生产服务必须设置 `AICMD_LOCAL_DESKTOP=1` 才启用该功能；Vite 开发模式默认开启（`AICMD_LOCAL_DESKTOP=0` 可关闭）。

本机桌面连接失败不会自动重连：按需先用「检查权限 / 打开系统设置」完成授权，再手动点击「重新连接」。

### 开发模式

```bash
# 克隆并安装
git clone <repo-url>
pnpm install

# 开发模式（热重载）
pnpm dev
# 访问 http://localhost:9801

# 构建
pnpm build          # 前端 + 服务端
pnpm build-server   # 仅服务端

# 启动生产模式
node server.js --port 3000
```

### 桌面应用（Electron）

预构建安装包可从 [GitHub Releases](https://github.com/fefeding/ai-cmd/releases) 下载，或从源码构建：

```bash
pnpm electron:dev          # 开发模式
pnpm electron:build        # 当前平台
pnpm electron:build:win    # Windows（NSIS 安装包）
pnpm electron:build:mac    # macOS（DMG，x64 + arm64）
pnpm electron:build:linux  # Linux（AppImage）
```

### 自动化构建（CI/CD）

两种标签前缀触发不同流程，需推送到 `github` 远端（`origin` 镜像不会触发 Actions）：

```bash
# 仅构建客户端（Windows / macOS / Linux）
git tag v0.1.27
git push github v0.1.27

# 客户端 + VSIX + GitHub Release + VS Code 插件市场 + Open VSX 发布
git tag aicmd-v0.1.27
git push github aicmd-v0.1.27
```

`aicmd-v*` 标签的版本号必须与 `packages/vscode/package.json` 一致，否则 CI 会失败。也可在 **Actions** 页面手动触发并选择平台。

### VSCode 插件

AICmd 也提供 VSCode 插件，在编辑器内运行**同一套**前后端，无需额外安装。插件以子进程启动 `server.js`（绑定 `127.0.0.1`），通过 WebView iframe 加载 SPA，因此所有功能（SSH/本地终端、AI Agent、技能、审计、日志监控、批量操作、文件传输、RDP 远程桌面）都可在编辑器内使用。连接数据与桌面端/CLI 共享 `~/.aicmd/connections.json`。

- **安装 / 从源码构建**：配置、使用、设置和打包说明见 [`packages/vscode/README.md`](./packages/vscode/README.md)。
- **快速开发循环**：

```bash
pnpm build:vscode      # 构建前端 + 后端 + 扩展宿主
cd packages/vscode && npm run watch   # 持续重编译扩展
# 然后在 VSCode 中按 F5 启动扩展开发宿主
```

- **打包**：`pnpm build:vscode && cd packages/vscode && vsce package` 生成 `.vsix`。
- **关键设置**：`aicmd.dataDir`（数据目录，默认 `~/.aicmd`）、`aicmd.startPort`（起始端口，默认 `9802`）。
- **命令**：`AICmd: 打开终端`、`AICmd: 搜索连接（名称 / 分组 / 标签）`、`AICmd: 连接分组方式（按分组 / 按标签）`、`AICmd: 导出连接 JSON`、`AICmd: 导入连接 JSON`，以及活动栏 **AICmd → 连接** 视图中的连接增删改查/刷新。详见[插件使用说明](./packages/vscode/README.zh.md)。

## AI 使用示例

### 自然语言操作
```
你: 检查 nginx 是否在运行，并显示最近的错误日志
AI: [执行 systemctl status nginx，然后读取错误日志，提供分析]

你: 找出内存占用最多的前 5 个进程
AI: [生成并运行 ps/sort 脚本，以表格形式展示结果]

你: 清理 7 天前的 Docker 镜像
AI: [运行 docker system prune 加过滤条件，报告释放的空间]
```

### 图形界面操控机器（Windows RDP）
```
你: 在 Windows 桌面上打开计费系统，告诉我账户 12345 的余额
AI: [截图看懂当前画面 → 点击/输入打开应用 → Ctrl+A/Ctrl+C 复制屏幕文字
     → 读取剪贴板 → 汇报余额]

你: 在桌面浏览器里打开 https://intranet.local/report
AI: [用 rdp_open_url 在远程机器上打开网址 → 等待页面稳定 → 截图确认结果]
```

### 使用技能
```
你: /server-health-check
AI: [生成全面的健康检查脚本，执行它，分析所有指标]

你: /log-analyze /var/log/nginx/error.log
AI: [创建 Python 分析脚本，显示错误分布和模式]
```

### AI 日志分析
```
你: [切换到 Monitor 标签，输入 /var/log/nginx/error.log，点击开始]
AI: [实时日志流，异常检测]
    [告警: CRITICAL - OutOfMemoryError 于 14:23:05 检测]
    [点击 AI 分析 → AI 汇总错误模式并给出修复建议]
```

### 批量操作
```
[点击侧边栏的服务器机架图标 → 选择 5 台服务器]
命令: systemctl status nginx
→ 5 台服务器同时返回状态输出
→ 失败的服务器以红色高亮显示并附带错误详情
```

### 自定义技能

创建 `~/.aicmd/skills/my-deploy.md`：
```markdown
---
name: 部署我的应用
description: 零停机部署生产应用
tags: [deploy, ops]
---

部署步骤：
1. 从 git 拉取最新代码
2. 运行数据库迁移
3. 构建静态资源
4. 使用 PM2 重启（平滑重载）
...
```

然后在聊天中使用 `/deploy-my-app` 触发。

## 文档

- [架构设计](./docs/ARCHITECTURE.md) — 核心架构、Agent 循环、技能系统、MCP 集成
- [跳板机指南](./docs/jump-host.md) — SSH 跳板机和 Agent 转发配置
- [代理配置指南](./docs/proxy.md) — SSH / RDP 的直连、系统代理与自定义代理配置
- [部署指南](./docs/deployment.md) — Docker、npm、Electron、CI/CD 部署方式
- [自定义技能指南](./docs/skills-guide.md) — 如何创建和编写自定义 AI 技能，含 RDP 图形界面操作手册

## 项目结构

```
.
├── .github/workflows/ # GitHub Actions CI/CD
├── bin/              # CLI 入口（aicmd 命令）
├── data/skills/      # 内置 AI 技能
├── dist/             # 构建输出
├── docs/             # 文档
├── electron/         # Electron 主进程 & 预加载脚本
├── public/           # 静态资源
├── scripts/          # 构建脚本（Electron）
├── server/           # 服务端源码（TypeScript）
│   ├── model/        # 实体定义
│   ├── service/      # 业务逻辑（AI、SSH、Skills、Audit、Monitor、Batch）
│   └── index.ts      # 服务端入口
├── src/              # 前端源码（Vue 3）
│   ├── components/   # Vue 组件
│   │   ├── ai-chat/  # AI 聊天面板（Chat / Audit 标签）
│   │   ├── ai-settings/ # AI 配置弹窗
│   │   ├── audit-panel/ # 命令审计时间线
│   │   ├── batch-panel/ # 多服务器批量操作
│   │   ├── connection-editor/ # 连接配置（跳板机、Agent 转发）
│   │   └── ...       # 终端、侧边栏等
│   ├── locales/      # i18n 翻译
│   ├── service/      # 前端 API 服务
│   ├── stores/       # Pinia 状态管理
│   └── views/        # 页面视图
├── view/             # HTML 模板
└── server.js         # 生产启动
```

## 数据存储

所有数据均存储在服务端本地：

| 数据 | 路径 |
|------|------|
| 连接配置 | `~/.aicmd/connections.json` |
| 会话 | `~/.aicmd/sessions.json` |
| AI 配置 | `~/.aicmd/ai-config.json` |
| 聊天历史 | `~/.aicmd/ai-history/` |
| 审计日志 | `~/.aicmd/audit/YYYY-MM-DD.jsonl` |
| 用户技能 | `~/.aicmd/skills/*.md` |
| 回收站 | `~/.aicmd/.trash/` |

使用 `AICMD_DATA_DIR` 环境变量可覆盖数据目录。

连接密码、私钥和代理密码使用 AES-256-GCM 加密后保存在 `connections.json`。导出的 JSON 默认**不含**这些凭据（适合团队共享）；只有明确选择「包含密码 / 私钥」时才会写入明文，请仅用于个人备份并妥善保管。

## 安全机制

AI Agent 内置了命令级安全防护，降低破坏性操作的风险：

### 删除保护（回收站）
- 所有 `rm` 命令（Linux/macOS）自动改写为 `mv` 到 `~/.aicmd/.trash/`，而非永久删除。
- Windows 的 `Remove-Item`/`del`/`rd` 命令同样改写为 `Move-Item` 到 `%USERPROFILE%\.aicmd\.trash\`。
- 回收站文件带时间戳（如 `_del_1716000000_filename`）避免命名冲突。
- 恢复文件只需浏览回收站目录并移回原位。

### 危险操作拦截
以下不可逆的破坏性操作会被完全阻止：

| 平台 | 被阻止的操作 |
|------|-------------|
| Linux/macOS | `rm -rf /`、`mkfs.*`（磁盘格式化）、`dd of=/dev/sd*`（磁盘覆写）、fork 炸弹 |
| Windows | `format C:`、`Clear-Disk`、`Remove-Item C:\`、`rd /s C:\` |

### 平台感知
安全层自动检测目标会话的操作系统（通过 systemContext）并应用对应的 Unix 或 Windows 规则 — 无需手动配置。

## 跨平台支持

终端和 AI Agent 可在以下平台工作：

| 平台 | Shell | AI 脚本 |
|------|-------|---------|
| Linux | bash/zsh | Bash + Python + Node.js |
| macOS | zsh/bash | Bash + Python + Node.js |
| Windows | PowerShell 7+/5.x | PowerShell + Python + Node.js |

AI Agent 自动检测目标操作系统并选择合适的命令。

### 连接 Windows / macOS 远程主机

本工具通过标准 SSH 协议连接任意开启了 SSH 服务的主机，因此**无需在目标机上安装任何客户端**。前提是目标机已启用 SSH 服务（默认都是关闭的）：

- **macOS**：系统设置 → 通用 → 共享 → 打开「远程登录」（Remote Login）。连接后默认 shell 为 zsh/bash，CWD 跟踪走 `lsof`。
- **Windows 10/11**：设置 → 应用 → 可选功能 → 添加功能 → 安装 **OpenSSH 服务器**；然后在 PowerShell（管理员）执行 `Start-Service sshd` 并将启动类型设为自动，放行 22 端口防火墙。连接后默认 shell 为 PowerShell。

连接时可在「目标平台」中选择 Windows / macOS 以获得更精准的系统信息采集、目录跟踪与文件传输路径；选「自动」也会在连接后自动探测（通过 `uname` 判断）。

> Windows OpenSSH 的 SFTP 子系统以 `C:/Users/name/file` 形式表示路径，工具已自动转换，无需手动处理。

### Windows 远程桌面（RDP）连接

除了 SSH 终端，本工具还支持以**图形桌面**方式连接 Windows。RDP 协议栈**在浏览器内通过 IronRDP-WASM 运行**——无需 guacd 守护进程、无需本机 RDP 客户端，目标机也无需安装任何第三方软件。本地服务端仅提供一条到 3389 端口的轻量 RDCleanPath 字节隧道。

**1. 目标 Windows 开启远程桌面**（设置 → 系统 → 远程桌面 → 启用远程桌面），确保网络可达 3389 端口。

**2. 无需服务端部署。** WASM 模块随应用一起打包。浏览器 / VSCode 模式下由本地 AICmd 服务暴露 `/ws/rdp`；Electron 桌面端会自动启动一个仅监听本机的代理。无需额外安装任何东西。

**3. 新建连接**：连接类型选择「Windows 远程桌面 (RDP)」，填写主机、端口（3389）、用户名、密码；域（域账户填写，本地账户留空）与分辨率（默认 1280×800）在折叠的「高级选项（可选）」中填写。

**4. 使用**：打开连接后即可看到远程桌面，支持鼠标点击/移动、完整键盘输入（含组合键与功能键）、分辨率自适应。工具栏提供剪贴板、上传、下载、重新连接、**全屏**按钮（在允许的环境使用原生全屏，受限宿主降级为 CSS 铺满，VSCode 插件中则请求扩展执行窗口级全屏）。若同一台机器的新连接接管了会话，旧标签页会显示断开提示并提供一键重连。

#### RDP 面板中的 AI 对话

- 点击工具栏的 🤖 按钮打开内置 AI 对话，对话头部的 ⚙️ 按钮可打开 AI 设置（Web / Electron / VSCode 插件三种入口均已接通）。
- 环境信息按会话区分：SSH / 本地会话继续使用各自的采集结果；RDP 会话没有独立 shell，**不会把服务端本机环境误当作远程桌面环境**。
- 在面板顶部的 **Shell** 下拉框绑定一个已连接的终端会话后，会展示该 shell 的环境信息（并标注其可能与 RDP 桌面不是同一台机器），AI 的命令工具也在该 shell 中执行。想查询远程 Windows 的环境，请绑定到该机器的 SSH 会话。
- 未绑定 shell 时只展示 RDP 连接信息（名称 / 主机 / 用户名）与“远程环境未知”的提示；可用 `rdp_screenshot` 等 GUI 工具查看桌面。
- 环境信息每次打开对话重新采集，不随聊天历史恢复，避免展示过期或错误的信息。

**AI 桌面操作能力（内置对话与编辑器对话完全对等）**：面板内置 AI 对话和通过「添加到 AI 对话」绑定的编辑器对话，共用同一份 `rdp_*` 工具定义、同一条控制通道和同一套结果摘要。截图会以**真实图片**交给模型：MCP 客户端收到 image content，内置对话把截图附到下一轮（一次 `rdp_batch` 的多张截图都会附上）；`--call` 一次性桥接只打印文本与图片路径，不会在终端内嵌图片。

| 工具 | 用途 |
|---|---|
| `rdp_screenshot` | 截取桌面（默认 JPEG 质量 0.6）；支持 `quality` 与 `region` 裁剪。裁剪图的坐标以裁剪区域左上角为原点。传 `dedupe:true` 启用帧去重：画面与上次交付完全一致时不返回图片（省图片 token），变化时附 `diffRegion`（变化区域的桌面像素 bbox），可用它作为下次 `region` 细看的范围。 |
| `rdp_wait_for` | 轮询截图直到画面稳定，返回最后一帧及 `stable`、`frames`、`elapsedMs`；画面持续动画时附 `reason`，应视为“已加载但动画中”，不要反复重试。优先用它替代固定 `rdp_wait` + 截图。 |
| `rdp_click`、`rdp_type`、`rdp_key`、`rdp_scroll` | 鼠标与键盘输入；坐标来自整屏截图的桌面像素。`rdp_type` 仅适合短文本。`rdp_click` 传 `screenshot:true` 可在点击后直接附带截图（配合 `screenshotRegion` 放大局部），把“点击 + 观察”合成一次调用。 |
| `rdp_find_text`、`rdp_click_text` | 按可见文字定位控件：`find_text` 返回绝对桌面坐标与 bbox，`click_text` 一步完成“定位 + 点击 + 可选截图”。**优先走客户端 OCR**（tesseract.js 本地识别，零 LLM 往返），未命中或不可用时回退已配置的多模态模型；可用 `ocr:false` 强制走 LLM、`ocrTimeoutMs` 控制 OCR 超时。 |
| `rdp_read_clipboard`、`rdp_copy_text` | **读取文本的首选路径**：`read_clipboard` 读远程剪贴板文本；`copy_text` 一步完成“可选点击聚焦 → Ctrl+A → Ctrl+C → 读文本”。读金额、标签、列表、表格内容时优先用它们，而不是截图识别——文本几乎不占 token，图片要占数百到数千。 |
| `rdp_clipboard`、`rdp_paste` | 写入远程剪贴板；`rdp_paste` 一步完成剪贴板 + `Ctrl+V`。 |
| `rdp_open_url` | 一步在远程浏览器打开 `http(s)` 网址（剪贴板 + `Ctrl+L` + 粘贴 + 回车）。网址是在**远程机器上**打开的，可访问本机无法访问的内网地址。 |
| `rdp_upload` | 通过 RDP 文件通道上传 base64 编码的文件。 |
| `rdp_batch` | 一次调用顺序执行最多 20 个动作，超时是整批总预算。失败时返回 `ok:false`、`failedIndex` 及已执行步骤的结果——这些动作已经真实发生在远程桌面上。 |
| `rdp_wait` | 简单场景下的固定时长等待。 |

**图片 token 优化**：提示词会引导 Agent「文本优先」——读文字用 `copy_text` / `read_clipboard`，截图只用于布局与图标；观察画面用 `rdp_screenshot dedupe=true`（画面未变则无图附上），发现 `diffRegion` 后用 `region` 细看而非再拉整屏；每轮最多附带 2 张截图（原为 4 张）。`find_text` 先走客户端 OCR，失败才用 LLM 视觉。

**操作路径记忆**：内置对话会按服务器（`connectionId` / `host`）隔离记住你摸索出的常用路径，RDP 桌面与纯 SSH 终端都支持。完成较复杂的 GUI 任务（尤其是靠搜索或试了多个入口才走通的）后，Agent 会调用 `remember_workflow(goal, steps, hints)` 保存；下次在同一台机器上对话时，这些路径会自动注入提示词，直接照做而不用重新摸索，完成后通过 `mark_workflow_used(goal)` 记录一次成功复用（用于可靠度排序）。可用 `list_workflows` 查看、`forget_workflow` 删除。记忆保存在数据目录 `ai-memory/`（文件名是服务器标识的哈希，不含明文），不保存凭据。

**Agent 执行预算**：内置对话的单轮预算为 60 次迭代（消息窗口 200 条）。接近上限时会通过 `steer` 注入效率提示（优先 `rdp_batch` / `click_text`、用顶部搜索框而非层层菜单、不要重复截图）；若仍触顶且任务未完成，会自动清理强制总结并续跑最多 2 次，仍无法完成时才停止并说明原因。用户随时可点「停止」中断。

`rdp_*` 工具名会在内部归一化为不带前缀的 method，因此本地桥接下 `rdp_screenshot` 与 `screenshot` 都能识别。截图保存在系统临时目录下权限为 0700 的私有目录中，文件权限 0600，30 分钟后自动清理。解除绑定后桥接立即失效。

**文本剪贴板（实时）**：在本地复制文本后，到远程桌面里按 `Ctrl/Cmd + V` 即可粘贴——粘贴瞬间会把**当前**本地剪贴板内容推入 RDP 通道，而不是连接建立时的旧内容；远程复制的文本也会自动写回本地剪贴板。工具栏剪贴板按钮也能主动推送当前文本。

**复制文件到远程（3 种方式，最后都需在远程桌面内粘贴一次）**：
1. **本地复制 + 粘贴（推荐）**：在本机文件管理器里复制文件（Finder / 资源管理器），点一下远程桌面窗口使其聚焦，然后在**远程桌面内按 `Ctrl/Cmd + V`**——文件会随 paste 事件进入 RDP 剪贴板，远程立即拉取，无需额外确认。VSCode 插件里同样可以这么用（WebView 内用隐藏可编辑层接收原生 paste 事件，跨源 iframe 也能拿到文件）。
2. **工具栏上传**：点 RDP 工具栏的上传按钮（📤）选择文件，然后在**远程桌面内按 `Ctrl/Cmd + V`**（或在目标文件夹右键 → 粘贴）完成传输。选择后会有提示提醒这一步。
3. **拖拽**：把本机文件拖到远程桌面画布上，再在远程桌面内按 `Ctrl/Cmd + V` 粘贴。

传输开始后，桌面底部的「文件传输」面板会显示各文件名与状态（`等待远程粘贴` → 已传输），大文件分块流式传输。

> - macOS 下 `Cmd + V` 会映射为远程 Windows 的 `Ctrl + V`，Mac 的复制粘贴快捷键照常可用。
> - VSCode 插件中「本地复制 + 粘贴」可直接用；WebView 通过隐藏可编辑层接收原生 paste 事件，跨源 iframe 也能拿到本地文件。个别宿主若仍拦截文件剪贴板，可用工具栏上传按钮兜底。
> - 从远程复制文件出来：在远程 Windows 里复制文件后，点工具栏下载按钮（📥）即可保存到本地「下载」目录。
> - 三种模式均可用：浏览器 + 本地服务端、VSCode 插件、Electron 桌面端。默认启用 CredSSP。

### Android 手机连接（ADB）

新建连接选择「Android 手机 (ADB)」。前提：

1. 本机安装 **Android SDK platform-tools**（确保 `adb` 在 `PATH` 中，或在连接高级选项中填写 `adb` 可执行文件路径；也可用环境变量 `AICMD_ADB_PATH` 指定）。
2. 手机开启「开发者选项 → USB 调试」，用 USB 连接本机并在手机上授权；也可用 `adb connect <ip>:5555` 走 Wi-Fi。
3. 连接配置中的「设备序列号」可留空——留空时自动选择第一台在线设备。

打开连接后即可看到手机实时画面（默认 8fps，可在高级选项中调整 1-15）。支持鼠标点击/拖拽滑动、滚轮滑动、返回/主页/菜单按键，以及工具栏文本输入框（回车发送 ASCII 文本到当前焦点输入框）。AI 面板和「添加到 AI 对话」均可使用 `adb_*` 工具。

> 限制：截图是逐帧轮询而非 H.264 视频流，帧率受 `adb exec-out screencap` 速度影响；`adb input text` 仅支持 ASCII，中文等非 ASCII 文本建议通过 `adb shell` 设置剪贴板后粘贴。iOS 因系统限制无法提供同类通用远控。

## 许可证

MIT
