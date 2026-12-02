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

/** 用连接名生成一个上下文文件，作为原生 VSCode 对话中的引用 chip。 */
function terminalReferenceFile(name: string, target: string, kind: 'terminal' | 'rdp' = 'terminal'): vscode.Uri {
  const safeName = name.replace(/[^\p{L}\p{N}._@-]+/gu, '_').slice(0, 80) || 'AICmd';
  const dir = path.join(os.tmpdir(), 'aicmd-chat');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, safeName);
  const lines = isChinese
    ? [
        `# AICmd 终端：${name}`,
        target ? `- 目标：${target}` : '',
        '- 状态：已绑定到当前对话，工具无需会话 id。',
        '',
        kind === 'rdp'
          ? '操作方式：使用 rdp_* 工具操作远程桌面（真实 GUI 操作，会记入审计日志）。'
          : '操作方式：使用对话中已启用的 AICmd 工具。',
        ...(kind === 'rdp'
          ? ['- rdp_screenshot：截图并保存到本地文件', '- rdp_click / rdp_type / rdp_key / rdp_clipboard / rdp_upload：操作桌面']
          : []),
        '- 破坏性操作前先用 aicmd_sessionRead 查看屏幕，并在回复中说明具体影响；黑名单不是全部保护。',
        '- aicmd_sessionInfo：查看终端信息',
        '- aicmd_sessionRead：读取当前屏幕',
        '- aicmd_sessionExec：在用户可见终端执行命令（带审计）',
        '- aicmd_sessionOutput：读取被截断的剩余输出',
        '- aicmd_sessionInterrupt：中断命令',
        '- aicmd_sessionDetach：解除绑定',
      ]
    : [
        `# AICmd terminal: ${name}`,
        target ? `- Target: ${target}` : '',
        '- Status: bound to this conversation; tools need no session id.',
        '',
        kind === 'rdp'
          ? 'Operate the desktop with rdp_* tools (real GUI actions, audited):'
          : 'Operate it with the AICmd tools enabled in this conversation:',
        ...(kind === 'rdp'
          ? ['- rdp_screenshot: capture screen to a local file', '- rdp_click / rdp_type / rdp_key / rdp_clipboard / rdp_upload: operate the GUI']
          : []),
        '- Before destructive actions, use aicmd_sessionRead to inspect and explain the concrete impact in your reply; the blocklist is not exhaustive.',
        '- aicmd_sessionInfo: terminal info',
        '- aicmd_sessionRead: read the current screen',
        '- aicmd_sessionExec: run a command in the visible terminal (audited)',
        '- aicmd_sessionOutput: read remaining truncated output',
        '- aicmd_sessionInterrupt: interrupt the running command',
        '- aicmd_sessionDetach: detach the terminal',
      ];
  fs.writeFileSync(file, lines.filter(Boolean).join('\n'), 'utf8');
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

/**
 * 多编辑器对话上下文桥接（扩展宿主侧）。
 *
 * - CodeBuddy：codeAction + terminal mention，形成真正的 `@Terminal` 上下文项；
 * - Trae：workbench.action.chat.icube.open + terminalPayload；
 * - 原生 VSCode 1.105+：workbench.action.chat.open + attachFiles，把以连接名
 *   命名的上下文文件作为单个引用加入输入框，不自动发送；1.99–1.104 退回工具引用，
 *   更早版本退回预填文本；
 * - Cursor / Windsurf：workbench.action.chat.open，以 isPartialQuery 把文本留在输入框；
 * - Cline / Continue / Roo Code：聚焦各自输入框后粘贴快照，不自动发送。
 *
 * 原生 VSCode 必须有常用 AI 对话插件处于激活状态才开放；桌面 Electron / 浏览器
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
    try {
      // 入口已在 WebView 侧无条件显示；宿主探测失败时也要能交付，最差写剪贴板。
      const detected = await this.capability();
      const capability: ChatContextCapability =
        detected.available && detected.adapter
          ? detected
          : { available: true, adapter: 'clipboard', host: detected.host };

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
            // 以连接名命名的上下文文件 = 对话里的引用 chip。
            // query 必须带实际内容：部分 fork 对空 query（' '）不会真正打开对话框，
            // 或打开后输入框是空的，用户会以为点击没反应。
            const reference = terminalReferenceFile(name, target, isRdp ? 'rdp' : 'terminal');
            await vscode.commands.executeCommand(COMMANDS.workbenchChat, {
              query: text,
              isPartialQuery: true,
              attachFiles: [reference],
            });
          } else if (context.nativeTools && vsCodeAtLeast(1, 99)) {
            // 1.99–1.104 没有 attachFiles，退而使用工具引用。
            await vscode.commands.executeCommand(COMMANDS.workbenchChat, {
              query: isChinese
                ? `[AICmd] 终端「${name}」${target ? `(${target})` : ''}已绑定，可直接使用下方 AICmd 引用查看屏幕或执行命令。`
                : `[AICmd] Terminal "${name}"${target ? ` (${target})` : ''} is attached; use the AICmd reference below to read the screen or run commands.`,
              isPartialQuery: true,
              toolIds: [NATIVE_TOOL_REFERENCE_ID],
            });
          } else {
            await vscode.commands.executeCommand(COMMANDS.workbenchChat, {
              query: text,
              isPartialQuery: true,
            });
          }
          return true;

        case 'clipboard-focus':
          if (!capability.focusCommand) {
            // 聚焦命令探测不到也要打开对话框，不能让按钮点击后毫无反应。
            await vscode.commands.executeCommand(COMMANDS.workbenchChat, {
              query: text,
              isPartialQuery: true,
            });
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
            await vscode.commands.executeCommand(COMMANDS.workbenchChat, {
              query: text,
              isPartialQuery: true,
            });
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
    } catch {
      return false;
    }
  }

  dispose(): void {
    /* 无外部资源 */
  }
}
