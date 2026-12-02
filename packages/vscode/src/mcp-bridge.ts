import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { isChinese, t } from './i18n';
import type { ServerLauncher } from './server-launcher';
import {
  CHAT_COMMANDS as COMMANDS,
  detectChatCapability,
  isAiChatExtension,
  isOfficialVsCode,
  normalizeHost,
} from './chat-capability';

export type { ChatAdapter, ChatContextCapability } from './chat-capability';
import type { ChatContextCapability } from './chat-capability';

/** 终端页发给扩展宿主的对话上下文（纯扩展侧，不经过后端 MCP）。 */
export interface TerminalChatContext {
  sessionId?: string;
  sessionName?: string;
  connectionId?: string;
  connectionType?: string;
  host?: string;
  username?: string;
  snapshot: string;
  /** RDP 初始截图落盘路径，随引用带入，便于模型直接查看首屏 */
  screenshotPath?: string;
  sessionKind?: 'terminal' | 'rdp';
  /** 「添加到 AI 对话」时由 MCP 桥接给出的工具使用提示 */
  toolHint?: string;
  /** 随引用一起带入的通道信息（含一次性桥接命令），不改任何全局配置 */
  channelInfo?: string;
  /** 宿主支持 vscode.lm.registerTool，原生工具已经注册 */
  nativeTools?: boolean;
}

/** 原生 VSCode 中代表「已绑定终端」的单个工具引用（package.json 中声明）。 */
const NATIVE_TOOL_REFERENCE_ID = 'aicmd_sessionInfo';

function vsCodeAtLeast(major: number, minor: number): boolean {
  const [currentMajor, currentMinor] = vscode.version.split('.').map(Number);
  return currentMajor > major || (currentMajor === major && currentMinor >= minor);
}

/**
 * 用连接名生成一个上下文文件，作为原生 VSCode 聊天输入框里的引用 chip。
 *
 * 官方 VSCode 1.105+ 的 chat.open 支持 attachFiles：传进去的文件会以
 * `@文件名` 引用块形式出现在输入框，内容作为附件交给模型，而不是把几百行
 * 终端快照/通道信息直接灌进输入框变成一大段文字。这是 4b2462e 引入的
 * 「原生 VSCode 引用块」行为，1.1.13 误删，这里恢复。
 */
function terminalReferenceFile(name: string, content: string): vscode.Uri {
  const safeName = name.replace(/[^\p{L}\p{N}._@-]+/gu, '_').slice(0, 80) || 'AICmd';
  const dir = path.join(os.tmpdir(), 'aicmd-chat');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, safeName);
  fs.writeFileSync(file, content, 'utf8');
  return vscode.Uri.file(file);
}

function hostName(): string {
  const env = vscode.env as any;
  return `${env?.appName || ''} ${env?.appHost || ''}`;
}

function activeAiChatExtensions(): string[] {
  return vscode.extensions.all
    .filter((extension) => extension.isActive && isAiChatExtension(extension.id))
    .map((extension) => extension.id.toLowerCase());
}

/** 宿主中用于「打开聊天视图」的命令，按优先级尝试；不同 fork / 版本的 id 不同。 */
const CHAT_VIEW_COMMANDS = [
  'workbench.view.chat',
  'workbench.panel.chat.view.copilot',
  'workbench.panel.chat.view.github.copilot-chat',
];

/**
 * 打开通用 AI 对话框并把 text 预填到输入框（不自动发送）。
 *
 * 单独执行 workbench.action.chat.open 在部分宿主（尤其 Copilot）会静默无反应：
 * 该命令内部用 revealWidget() 取聊天 widget，若聊天视图从未创建过则返回
 * undefined 并直接 return，不报错也不弹窗。因此这里先显式把聊天视图打开，
 * 再用 isPartialQuery 预填；最后用快速聊天（workbench.action.chat.open
 * 的 quick 模式入口 workbench.action.quickChat）兜底，确保对话框一定出现。
 */
interface ChatOpenExtra {
  /** 以引用 chip 加入输入框的文件（官方 1.105+ 支持） */
  attachFiles?: vscode.Uri[];
  /** 以工具引用加入输入框（官方 1.99–1.104 支持） */
  toolIds?: string[];
}

async function openWorkbenchChat(text: string, extra: ChatOpenExtra = {}): Promise<void> {
  const commands = await vscode.commands.getCommands(true);
  const has = (id: string) => commands.includes(id);
  const errors: unknown[] = [];

  // 1) 先把聊天视图/面板显示出来，保证后续 chat.open 能拿到 widget。
  for (const id of CHAT_VIEW_COMMANDS) {
    if (!has(id)) continue;
    try {
      await vscode.commands.executeCommand(id);
      break;
    } catch (e) {
      errors.push(e);
    }
  }

  // 2) 预填上下文：isPartialQuery 只写入输入框，不发送。
  // attachFiles / toolIds 是官方 IChatViewOpenOptions 的合法字段：前者把上下文
  // 作为「引用块」加入输入框，后者加入工具引用。仅在原生 VSCode 路径传入。
  try {
    await vscode.commands.executeCommand(COMMANDS.workbenchChat, {
      query: text,
      isPartialQuery: true,
      ...(extra.attachFiles ? { attachFiles: extra.attachFiles } : {}),
      ...(extra.toolIds ? { toolIds: extra.toolIds } : {}),
    });
    return;
  } catch (e) {
    errors.push(e);
  }

  // 3) 兜底：快速聊天浮层，接受 query 且同样不自动发送。
  try {
    await vscode.commands.executeCommand('workbench.action.quickChat', { query: text });
    return;
  } catch (e) {
    errors.push(e);
  }

  throw new Error(
    errors.map((e) => (e as Error)?.message || String(e)).join('; ') || 'workbench chat open failed'
  );
}

/**
 * 多编辑器对话上下文桥接（扩展宿主侧）。
 *
 * - CodeBuddy：codeAction + terminal mention，形成真正的 `@Terminal` 上下文项；
 * - Trae：workbench.action.chat.icube.open + terminalPayload；
 * - 原生 VSCode 1.105+：workbench.action.chat.open + attachFiles，把以连接名
 *   命名的上下文文件作为单个「引用块」加入输入框（不灌长文本）；1.99–1.104
 *   退回工具引用 chip，更早版本退回文本预填；
 * - Cursor / Windsurf：workbench.action.chat.open，以 isPartialQuery 把文本留在输入框；
 * - Cline / Continue / Roo Code：聚焦各自输入框后粘贴快照，不自动发送。
 *
 * VSCode 宿主下入口恒显示，探测失败时退化为剪贴板；桌面 Electron / 浏览器
 * 根本不会加载本扩展。不调用后端 API，不注册 MCP server，也不绑定会话。
 */
/** 后端绑定的会话（与 /api/mcp/bind 返回一致） */
export interface BoundSessionInfo {
  sessionId: string;
  sessionName: string;
  connectionId: string;
  type: string;
  kind?: 'terminal' | 'rdp';
  connectionName?: string;
  host?: string;
  username?: string;
  boundAt: number;
}

export type ToolRegistration = 'registered' | 'clipboard' | 'unavailable';

/** 随「添加到 AI 对话」带入的会话通道信息，仅在当前绑定期间有效。 */
export interface ChannelDescriptor {
  sessionId: string;
  sessionName: string;
  host?: string;
  username?: string;
  connectionId: string;
  type: string;
  kind?: 'terminal' | 'rdp';
  /** 一次性桥接入口：不写全局 MCP 配置，解绑后自动失效 */
  bridge: {
    command: string;
    args: string[];
    env?: Record<string, string>;
    tools: string[];
  };
}

export interface ToolAttachResult {
  bound: BoundSessionInfo;
  registration: ToolRegistration;
  channel?: ChannelDescriptor;
}

/**
 * 后端 MCP 工具桥接：把当前终端会话绑定给 AI 对话，并让 AI 编辑器获得
 * session_exec / session_read / session_interrupt 工具。
 *
 * - 新版 VSCode / Copilot 宿主：通过 vscode.lm.registerTool 直接注册原生工具；
 * - CodeBuddy：用内部命令自动注册 MCP server；
 * - 其它编辑器：把 MCP 配置复制到剪贴板，用户一次性粘贴。
 * 三条路径最终都调用后端同一个绑定会话，不存在 sessionId 参数。
 */
const NATIVE_NO_BINDING =
  '没有 AICmd 终端被添加到当前对话。请右键 AICmd 终端 →「添加到 AI 对话」。\n' +
  'No AICmd terminal is attached. Right-click the AICmd terminal and choose "添加到 AI 对话".';

export class McpToolBridge implements vscode.Disposable {
  onChange: ((bound: BoundSessionInfo | null) => void) | undefined;

  /** 官方 VSCode + vscode.lm：工具由扩展直接注册，无需 MCP 配置或剪贴板。 */
  get nativeTools(): boolean {
    return (
      typeof (vscode as any).lm?.registerTool === 'function' &&
      isOfficialVsCode(hostName())
    );
  }

  private bound: BoundSessionInfo | null = null;
  private registered = false;
  private pollTimer: NodeJS.Timeout | undefined;
  private polling = false;
  private readonly indicator: vscode.StatusBarItem;
  private readonly toolDisposables: vscode.Disposable[] = [];

  constructor(private readonly launcher: ServerLauncher) {
    this.indicator = vscode.window.createStatusBarItem(
      'aicmd.mcp',
      vscode.StatusBarAlignment.Left,
      51
    );
    this.indicator.command = 'aicmd.detachMcp';
    this.registerNativeTools();
  }

  /** 绑定会话并注册 / 复制 MCP 工具配置。 */
  async attach(sessionId: string, extensionPath: string): Promise<ToolAttachResult> {
    const bound = (await this.launcher.api('/api/mcp/bind', { sessionId })) as BoundSessionInfo;
    this.apply(bound);
    const registration = this.nativeTools ? 'registered' : await this.ensureTool(extensionPath);
    return { bound, registration, channel: this.channelDescriptor(bound, extensionPath) };
  }

  async unbind(): Promise<void> {
    try {
      await this.launcher.api('/api/mcp/unbind', {});
    } finally {
      this.unregisterTool();
      this.apply(null);
    }
  }

  /** 后端退出 / 面板全关：清理本地状态和 CodeBuddy 注册项。 */
  reset(): void {
    this.unregisterTool();
    this.apply(null);
  }

  /** 把 MCP 配置写入剪贴板（命令入口，也用于非 CodeBuddy 宿主）。 */
  async copyConfig(extensionPath: string): Promise<void> {
    const server = this.serverConfig(extensionPath);
    if (!server) {
      vscode.window.showErrorMessage(
        t('未找到 MCP 入口 dist/mcp.js，请先构建扩展。', 'MCP entry dist/mcp.js not found. Build the extension first.')
      );
      return;
    }
    await vscode.env.clipboard.writeText(this.configText(server));
    vscode.window.showInformationMessage(
      t('MCP 配置已复制到剪贴板，粘贴到 AI 编辑器的 MCP 设置即可。', 'MCP config copied to the clipboard. Paste it into your AI editor MCP settings.')
    );
  }

  dispose(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.unregisterTool();
    for (const tool of this.toolDisposables) tool.dispose();
    this.toolDisposables.length = 0;
    this.indicator.dispose();
  }

  /**
   * 新版 VSCode / Copilot 宿主直接在插件里注册语言模型工具。
   * 老宿主没有 vscode.lm 时自动跳过，仍走 MCP / 剪贴板方案。
   */
  private registerNativeTools(): void {
    const lm = (vscode as any).lm;
    if (!lm || typeof lm.registerTool !== 'function') return;

    const register = (
      name: string,
      message: string,
      run: (input: any) => Promise<string>,
      confirm?: string
    ) => {
      this.toolDisposables.push(
        lm.registerTool(name, {
          invoke: async (options: any) => {
            try {
              const text = await run(options?.input || {});
              return new vscode.LanguageModelToolResult([
                new vscode.LanguageModelTextPart(text),
              ]);
            } catch (e: any) {
              return new vscode.LanguageModelToolResult([
                new vscode.LanguageModelTextPart(String(e?.message || e)),
              ]);
            }
          },
          prepareInvocation: () => ({
            invocationMessage: message,
            ...(confirm
              ? {
                  confirmationMessages: {
                    title: message,
                    message: new vscode.MarkdownString(confirm),
                  },
                }
              : {}),
          }),
        })
      );
    };

    register('aicmd_sessionInfo', t('读取 AICmd 终端信息', 'Reading AICmd terminal info'), async () => {
      const bound = (await this.launcher.api('/api/mcp/status', {})) as BoundSessionInfo | null;
      return bound ? JSON.stringify(bound, null, 2) : NATIVE_NO_BINDING;
    });
    register('aicmd_sessionRead', t('读取 AICmd 终端屏幕', 'Reading AICmd terminal screen'), async (input) => {
      const lines = Number(input.lines);
      const output = await this.launcher.api('/api/mcp/read', {
        lines: Number.isFinite(lines) ? lines : undefined,
      });
      return String(output || t('（终端暂无可读输出）', '(No terminal output yet)'));
    });
    register('aicmd_sessionExec', t('在 AICmd 终端执行命令', 'Running command in AICmd terminal'), async (input) => {
      const result: any = await this.launcher.api('/api/mcp/exec', {
        command: String(input.command || ''),
        timeoutMs: Number.isFinite(Number(input.timeoutMs)) ? Number(input.timeoutMs) : undefined,
      });
      return this.formatNativeExecResult(result);
    }, t(
      '命令将输入到用户可见的 AICmd 终端并执行（带审计）。破坏性操作请先说明具体影响；高危命令会被拦截。',
      'This command will be typed into the visible AICmd terminal and audited. Explain the concrete impact of destructive operations first; high-risk commands are blocked.'
    ));
    register('aicmd_sessionOutput', t('读取 AICmd 剩余输出', 'Reading remaining AICmd output'), async (input) => {
      const offset = Number(input.offset);
      const length = Number(input.length);
      const chunk: any = await this.launcher.api('/api/mcp/output', {
        offset: Number.isFinite(offset) ? offset : undefined,
        length: Number.isFinite(length) ? length : undefined,
      });
      let body = String(chunk?.output || '');
      const next = Number(chunk?.offset || 0) + body.length;
      body += `\n\n[chars ${next}/${Number(chunk?.totalLength || 0)}]`;
      if (chunk?.truncated) body += `\n[more: aicmd_sessionOutput offset=${next}]`;
      return body;
    });
    register('aicmd_sessionInterrupt', t('中断 AICmd 终端命令', 'Interrupting AICmd terminal'), async () => {
      await this.launcher.api('/api/mcp/interrupt', {});
      return t('已发送 Ctrl+C / Sent Ctrl+C', 'Sent Ctrl+C to the attached terminal.');
    });
    register('aicmd_sessionDetach', t('解除 AICmd 终端绑定', 'Detaching AICmd terminal'), async () => {
      await this.unbind();
      return t('已解除绑定 / Detached', 'Terminal detached from this conversation.');
    });
  }

  private formatNativeExecResult(result: any): string {
    let body = String(result?.output || '');
    const header: string[] = [];
    if (result?.exitCode !== undefined) header.push(`[exit ${result.exitCode}]`);
    if (result?.timedOut) {
      header.push(
        t(
          '[超时：命令可能仍在运行，或被前台程序占用；先用 AICmd 终端屏幕工具查看，必要时中断。]',
          '[Timed out: the command may still be running, or a foreground program owns the terminal.]'
        )
      );
    } else if (!body.trim()) {
      body = t('(命令已执行，无输出 / Command executed, no output)', '(Command executed, no output)');
    }
    if (header.length) body = header.join('\n') + '\n\n' + body;
    if (result?.truncated) {
      const next = Number(result?.totalLength || 0) - String(result?.output || '').length;
      body +=
        t('\n... (输出过长已截断 / output truncated)', '\n... (output truncated)') +
        `\n[使用 aicmd_sessionOutput offset=${next} 读取剩余内容 / Read the rest with aicmd_sessionOutput offset=${next}]`;
    }
    return body;
  }

  /** 绑定后主动刷新一次状态（面板恢复时用）。 */
  async refreshStatus(): Promise<void> {
    try {
      const bound = (await this.launcher.api('/api/mcp/status', {})) as BoundSessionInfo | null;
      this.apply(bound);
    } catch {
      /* 后端未就绪 */
    }
  }

  // ========== 内部方法 ==========

  /**
   * 把「当前绑定的是哪个终端 + 如何调用它」做成随引用走的通道信息。
   * 不写用户级 MCP 配置：禁用插件 / 解绑后不会留下任何注入。
   */
  private channelDescriptor(bound: BoundSessionInfo, extensionPath: string): ChannelDescriptor | undefined {
    const server = this.serverConfig(extensionPath);
    if (!server) return undefined;
    return {
      sessionId: bound.sessionId,
      sessionName: bound.sessionName,
      host: bound.host,
      username: bound.username,
      connectionId: bound.connectionId,
      type: bound.type,
      kind: bound.kind,
      bridge: {
        command: server.command,
        args: server.args,
        env: server.env,
        tools: bound.kind === 'rdp'
          ? [
              'session_info',
              'rdp_screenshot',
              'rdp_click',
              'rdp_type',
              'rdp_key',
              'rdp_scroll',
              'rdp_clipboard',
              'rdp_upload',
              'rdp_wait',
              'rdp_open_url',
              'rdp_paste',
              'rdp_batch',
              'rdp_wait_for',
              'session_detach',
            ]
          : [
              'session_info',
              'session_read',
              'session_exec',
              'session_output',
              'session_interrupt',
              'session_detach',
            ],
      },
    };
  }

  private async ensureTool(extensionPath: string): Promise<ToolRegistration> {
    const server = this.serverConfig(extensionPath);
    if (!server) return 'unavailable';
    const registerCommand = 'tencentcloud.codingcopilot.mcp.registerServer';
    try {
      const commands = await vscode.commands.getCommands(true);
      if (commands.includes(registerCommand)) {
        await vscode.commands.executeCommand(registerCommand, {
          extensionId: 'fefeding.vscode-aicmd',
          name: 'aicmd',
          config: server,
        });
        this.registered = true;
        return 'registered';
      }
    } catch {
      /* 注册失败时退回剪贴板方案 */
    }
    try {
      await vscode.env.clipboard.writeText(this.configText(server));
      return 'clipboard';
    } catch {
      return 'unavailable';
    }
  }

  private unregisterTool(): void {
    if (!this.registered) return;
    this.registered = false;
    vscode.commands
      .executeCommand('tencentcloud.codingcopilot.mcp.unregisterServer', {
        extensionId: 'fefeding.vscode-aicmd',
        name: 'aicmd',
      })
      .then(
        () => undefined,
        () => undefined
      );
  }

  private serverConfig(extensionPath: string): { type: 'stdio'; command: string; args: string[]; env?: Record<string, string> } | null {
    const script = path.join(extensionPath, 'dist', 'mcp.js');
    if (!fs.existsSync(script)) return null;
    const nodeBin = this.launcher.nodeBinary;
    const env: Record<string, string> = {};
    if (nodeBin === process.execPath) env.ELECTRON_RUN_AS_NODE = '1';
    if (this.launcher.dataDirectory !== path.join(os.homedir(), '.aicmd')) {
      env.AICMD_DATA_DIR = this.launcher.dataDirectory;
    }
    return {
      type: 'stdio',
      command: nodeBin,
      args: [script],
      ...(Object.keys(env).length ? { env } : {}),
    };
  }

  private configText(server: Record<string, unknown>): string {
    return JSON.stringify({ mcpServers: { aicmd: server } }, null, 2);
  }

  private apply(bound: BoundSessionInfo | null): void {
    this.bound = bound;
    // 控制 package.json 中 languageModelTools 的 when: aicmd.mcpBound
    vscode.commands
      .executeCommand('setContext', 'aicmd.mcpBound', !!bound)
      .then(
        () => undefined,
        () => undefined
      );
    if (bound) {
      const label = bound.sessionName || bound.sessionId;
      this.indicator.text = `$(terminal) ${label}`;
      this.indicator.tooltip =
        t('AI 对话可通过 MCP 操作该终端：', 'AI chat can operate this terminal via MCP: ') +
        label +
        '\n' + t('点击解除', 'Click to detach');
      this.indicator.show();
      this.startPolling();
    } else {
      this.indicator.hide();
      this.stopPolling();
    }
    try {
      this.onChange?.(bound);
    } catch {
      /* ignore */
    }
  }

  private startPolling(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => this.poll(), 5000);
  }

  private stopPolling(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = undefined;
  }

  private async poll(): Promise<void> {
    if (this.polling || !this.bound || !this.launcher.isStarted) return;
    this.polling = true;
    try {
      const bound = (await this.launcher.api('/api/mcp/status', {})) as BoundSessionInfo | null;
      const current = this.bound;
      if (!current) return;
      if (!bound || bound.sessionId !== current.sessionId) this.apply(bound);
    } catch {
      /* ignore */
    } finally {
      this.polling = false;
    }
  }
}

export class ChatContextBridge implements vscode.Disposable {
  /** 调试用日志（由扩展注入输出面板），用于暴露宿主命令失败的真实原因 */
  log: ((line: string) => void) | undefined;

  async capability(): Promise<ChatContextCapability> {
    try {
      return detectChatCapability({
        commands: await vscode.commands.getCommands(true),
        host: normalizeHost(hostName()),
        activeExtensions: activeAiChatExtensions(),
      });
    } catch {
      return { available: false };
    }
  }

  async attachToChat(context: TerminalChatContext): Promise<boolean> {
    let adapter = 'unknown';
    try {
      // 入口已在 WebView 侧无条件显示；宿主探测失败时也要能交付，最差写剪贴板。
      const detected = await this.capability();
      const capability: ChatContextCapability =
        detected.available && detected.adapter
          ? detected
          : { available: true, adapter: 'clipboard', host: detected.host };
      adapter = capability.adapter || 'unknown';
      this.log?.(
        `[AICmd] attachToChat adapter=${adapter} host=${capability.host || ''} ` +
          `sessionKind=${context.sessionKind || 'terminal'} nativeTools=${!!context.nativeTools}`
      );

      const isRdp = context.sessionKind === 'rdp';
      const name = context.sessionName || context.sessionId || t('终端', 'Terminal');
      const label = `${isRdp ? '@RemoteDesktop' : '@Terminal'} · ${name}`;
      const target = [
        context.connectionType,
        context.host
          ? `${context.username ? context.username + '@' : ''}${context.host}`
          : '',
      ].filter(Boolean).join(' ');
      const snapshot =
        context.snapshot.trim() ||
        (isRdp ? t('（远程桌面连接信息）', '(remote desktop connection info)') : t('（终端暂无输出）', '(no terminal output yet)'));
      const text = [
        isChinese
          ? `[AICmd] ${isRdp ? '远程桌面' : '终端会话'}「${name}」${target ? `(${target})` : ''}的连接信息/快照：`
          : `[AICmd] ${isRdp ? 'Remote desktop' : 'Output snapshot of terminal'} "${name}"${target ? ` (${target})` : ''}:`,
        '',
        ...(context.toolHint ? [context.toolHint, ''] : []),
        ...(context.channelInfo ? [context.channelInfo, ''] : []),
        ...(context.screenshotPath
          ? [
              isChinese
                ? `[AICmd] 绑定时的初始桌面截图：${context.screenshotPath}（需要看画面时用 rdp_screenshot 获取最新截图）`
                : `[AICmd] Initial desktop screenshot at bind time: ${context.screenshotPath} (call rdp_screenshot for a fresh view)`,
              '',
            ]
          : []),
        snapshot,
      ].join('\n');
      const lines = text.split('\n');

      switch (capability.adapter) {
        case 'codebuddy':
          await vscode.commands.executeCommand(COMMANDS.codebuddy, {
            contextsInfo: [
              {
                type: 'context',
                mentionType: 'terminal',
                label,
                value: '',
                displayText: label,
                title: text,
                terminalSelection: text,
                terminalName: label,
                terminalCommand: '',
                terminalCwd: '',
                terminalLineCount: lines.length,
                terminalTruncated: false,
              },
            ],
            options: { autoSend: false },
          });
          return true;

        case 'trae':
          await vscode.commands.executeCommand(COMMANDS.trae, {
            addToChat: true,
            keepOpen: true,
            terminalPayload: {
              terminalId: `aicmd:${context.sessionId || context.connectionId || 'terminal'}`,
              command: '',
              output: text,
              selection: text,
              selectionLines: lines,
              range: {
                start: { x: 0, y: 0 },
                end: { x: lines[lines.length - 1]?.length || 0, y: lines.length - 1 },
              },
            },
          });
          return true;

        case 'workbench-chat':
          if (context.nativeTools && vsCodeAtLeast(1, 105)) {
            // 原生 VSCode 1.105+：完整上下文写进以连接名命名的文件，用 attachFiles
            // 作为「引用块」加入输入框；query 只放一句提示，不再是几百行文字。
            const reference = terminalReferenceFile(name, text);
            this.log?.(`[AICmd] attachToChat using file reference chip: ${reference.fsPath}`);
            await openWorkbenchChat(
              isChinese
                ? `@${name} 已绑定 AICmd 终端，工具无需会话 id。`
                : `@${name} AICmd terminal attached; tools need no session id.`,
              { attachFiles: [reference] }
            );
          } else if (context.nativeTools && vsCodeAtLeast(1, 99)) {
            // 1.99–1.104 没有 attachFiles，退而使用工具引用 chip。
            this.log?.('[AICmd] attachToChat using tool reference chip');
            await openWorkbenchChat(
              isChinese
                ? `[AICmd] 终端「${name}」${target ? `(${target})` : ''}已绑定，可直接使用下方 AICmd 引用查看屏幕或执行命令。`
                : `[AICmd] Terminal "${name}"${target ? ` (${target})` : ''} is attached; use the AICmd reference below to read the screen or run commands.`,
              { toolIds: [NATIVE_TOOL_REFERENCE_ID] }
            );
          } else {
            // Cursor / Windsurf / 更早版本：文本预填。
            await openWorkbenchChat(text);
          }
          return true;

        case 'clipboard-focus':
          if (!capability.focusCommand) {
            // 聚焦命令探测不到也要打开对话框，不能让按钮点击后毫无反应。
            await openWorkbenchChat(text);
            return true;
          }
          await vscode.env.clipboard.writeText(text);
          await vscode.commands.executeCommand(capability.focusCommand);
          await vscode.commands.executeCommand(COMMANDS.paste);
          return true;

        case 'clipboard':
          // 探测不到专用聊天命令时，也要先尝试打开通用 AI 对话框并带上上下文，
          // 而不是只写剪贴板——用户点「添加到 AI 对话」就是期望对话框被打开。
          try {
            await openWorkbenchChat(text);
            return true;
          } catch {
            // 宿主确实没有通用聊天命令，退化为写剪贴板并提示手动粘贴。
            await vscode.env.clipboard.writeText(text);
            vscode.window.showInformationMessage(
              t(
                'AICmd 上下文已复制，请粘贴到 AI 对话框后再提问。',
                'AICmd context copied. Paste it into your AI chat before asking.'
              )
            );
            return true;
          }

        default:
          return false;
      }
    } catch (e) {
      // 不要静默吞错：宿主命令拒绝 payload 时用户只会看到「点了没反应」，
      // 把原因写到输出面板并弹错，便于定位是哪个宿主命令失败。
      const message = (e as Error)?.message || String(e);
      this.log?.(`[AICmd] attachToChat failed (${adapter}): ${message}`);
      vscode.window.showErrorMessage(
        t('添加到 AI 对话失败（', 'Failed to add to AI chat (') + adapter + t('）：', '): ') + message
      );
      return false;
    }
  }

  dispose(): void {
    /* 无外部资源 */
  }
}
