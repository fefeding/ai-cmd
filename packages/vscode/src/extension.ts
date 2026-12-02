import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { ServerLauncher } from './server-launcher';
import { AICmdTreeProvider } from './tree-provider';
import { isChinese, t } from './i18n';
import { TerminalBridge } from './ws-bridge';
import { AicmdFileSystemProvider } from './remote-fs';
import { AicmdStatusBar } from './status-bar';
import { ChatContextBridge, McpToolBridge } from './mcp-bridge';

let launcher: ServerLauncher;
let treeProvider: AICmdTreeProvider;
let output: vscode.OutputChannel;
let extContext: vscode.ExtensionContext | undefined;
let activePanel: vscode.WebviewPanel | undefined;
let bridge: TerminalBridge | undefined;
let remoteFs: AicmdFileSystemProvider | undefined;
let statusBar: AicmdStatusBar | undefined;
let chatBridge: ChatContextBridge | undefined;
let toolBridge: McpToolBridge | undefined;
let broadcastChatCapability: (() => Promise<void>) | undefined;
const panels = new Set<vscode.WebviewPanel>();
let editPanel: vscode.WebviewPanel | undefined;
// 记录每个面板的基础名与实际 tab 标题，用于同名连接打开多次时追加编号区分
const panelMeta = new Map<vscode.WebviewPanel, { base: string; title: string }>();
// 记录每个面板加载的 src（含连接 id），用于窗口重载后恢复
const panelSrc = new Map<vscode.WebviewPanel, string>();
// 每个面板当前活动的终端会话 id（由 iframe 上报），用于 runSelection 精确写入
const panelSessionId = new Map<vscode.WebviewPanel, string>();
// 连接节点单击时间窗，用于把「双击节点」与「单击选中」区分开
const lastConnectionClick = new Map<string, number>();
// 全屏是按面板记录的期望状态：VSCode 窗口全屏是全局的，多个 RDP 面板同时请求
// 时不能各自 toggle，否则第二个面板会把窗口切回非全屏。按面板记录、只在汇总
// 状态真的变化时执行一次 toggle；面板关闭时也移除记录，避免全屏状态残留。
const panelFullscreen = new Map<vscode.WebviewPanel, boolean>();
let vscodeFullscreenActive = false;

/**
 * 面板关闭 / 解绑后决定是否停止后端。
 * 绑定随会话关闭自动失效（后端 status() 发现会话不存活即解绑），所以面板全关后
 * 不存在“仍有会话绑定”的状态，直接停服务以节省资源。
 */
function maybeStopBackend(): void {
  if (panels.size > 0) return;
  toolBridge?.reset();
  launcher.stop();
}

// 本机桌面服务由扩展宿主直接加载（运行时目录里保留 dist/server），不经子进程。
function getLocalDesktopService(): any {
  try {
    const serviceRel = path.join('dist', 'server', 'service', 'local-desktop.service.js');
    const candidates = [
      extContext ? path.join(resolveProjectRoot(extContext.extensionPath), serviceRel) : '',
      extContext ? path.join(extContext.extensionPath, 'runtime', serviceRel) : '',
      path.join(__dirname, '..', '..', '..', serviceRel),
    ];
    for (const p of candidates) {
      if (!p || !fs.existsSync(p)) continue;
      try { return require(p).localDesktopService; } catch { /* try next */ }
    }
  } catch { /* ignore */ }
  return undefined;
}
const desktopFrameUnsubs = new Map<vscode.WebviewPanel, () => void>();

// RDP 截图/录屏从 iframe 分片送来的 base64，收齐后落盘。key 为 iframe 发的 reqId。
const saveFileAssemblies = new Map<number, {
  chunks: string[];
  received: number;
  name: string;
  mime: string;
  /** 桥接中断时清理未完成组装的定时器；组装完成后立即清除 */
  timer: NodeJS.Timeout;
}>();

/** 汇总各面板的全屏期望，必要时切换 VSCode 窗口全屏。 */
function syncFullscreen(): void {
  const shouldBeFullscreen = Array.from(panelFullscreen.values()).some(Boolean);
  if (shouldBeFullscreen === vscodeFullscreenActive) return;
  vscodeFullscreenActive = shouldBeFullscreen;
  vscode.commands.executeCommand('workbench.action.toggleFullScreen').then(
    () => undefined,
    () => undefined
  );
}

/** 把树菜单命令的参数归一化为连接 id。
 *  view/item/context 触发时 VSCode 会把 TreeItem 对象作为第一个参数传入，
 *  节点点击则传字符串；两者都要能正确取到连接 id。 */
function toId(arg?: unknown): string | undefined {
  if (typeof arg === 'string') return arg || undefined;
  const t = arg as vscode.TreeItem | undefined;
  const id = t && (t as any).id;
  return typeof id === 'string' && id ? id : undefined;
}

/** 从面板 URL 中取出连接 id（编辑面板没有该参数）。 */
function connectionIdOfPanel(panel: vscode.WebviewPanel): string | undefined {
  const src = panelSrc.get(panel);
  if (!src) return undefined;
  try {
    return new URL(src).searchParams.get('connectionId') || undefined;
  } catch {
    return undefined;
  }
}

/** 找到某连接对应的终端面板（优先当前聚焦的面板）。 */
function findPanelByConnection(connectionId: string): vscode.WebviewPanel | undefined {
  if (
    activePanel &&
    panels.has(activePanel) &&
    connectionIdOfPanel(activePanel) === connectionId
  ) {
    return activePanel;
  }
  for (const p of panels) {
    if (connectionIdOfPanel(p) === connectionId) return p;
  }
  return undefined;
}

/** 为基础名分配一个未被占用的 tab 标题：首个用原名，之后依次「名称 2」「名称 3」… */
function allocateTitle(base: string): string {
  const used = new Set<string>();
  for (const [p, meta] of panelMeta) {
    if (panels.has(p) && meta.base === base) used.add(meta.title);
  }
  if (!used.has(base)) return base;
  let n = 2;
  while (used.has(`${base} ${n}`)) n++;
  return `${base} ${n}`;
}

export function activate(context: vscode.ExtensionContext): void {
  console.log('[aicmd] extension is now active!');
  extContext = context;

  // 解析项目根目录：本扩展位于 <root>/packages/vscode
  const projectRoot = resolveProjectRoot(context.extensionPath);
  const cfg = vscode.workspace.getConfiguration('aicmd');
  const dataDir = cfg.get<string>('dataDir') || '';
  const startPort = cfg.get<number>('startPort') || 9802;

  // 日志输出到「输出」面板（选择 AICmd 频道），便于排查启动问题
  output = vscode.window.createOutputChannel('AICmd');
  context.subscriptions.push(output);
  output.appendLine(
    `[aicmd] active: projectRoot=${projectRoot}, dataDir=${
      dataDir || '~/.aicmd'
    }`
  );

  launcher = new ServerLauncher(projectRoot, dataDir, (line) =>
    output.appendLine(line)
  );
  treeProvider = new AICmdTreeProvider(launcher, context.extensionUri);
  const savedGroupMode = context.globalState.get<string>('aicmd.groupMode');
  if (savedGroupMode === 'group' || savedGroupMode === 'tag') {
    treeProvider.setGroupMode(savedGroupMode);
  }

  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('aicmd.explorer', treeProvider)
  );

  // 远程文件系统：aicmd://<连接 id>/<远程绝对路径>
  bridge = new TerminalBridge(() => launcher.url);
  remoteFs = new AicmdFileSystemProvider(launcher, bridge);
  context.subscriptions.push(
    vscode.workspace.registerFileSystemProvider('aicmd', remoteFs, {
      isCaseSensitive: true
    })
  );
  statusBar = new AicmdStatusBar(
    launcher,
    startPort,
    findPanelByConnection,
    () =>
      activePanel
        ? {
            panel: activePanel,
            title: panelMeta.get(activePanel)?.title || 'AICmd'
          }
        : undefined
  );
  context.subscriptions.push(statusBar);

  // 多编辑器对话上下文桥接：把终端输出快照塞进对话输入框
  chatBridge = new ChatContextBridge();
  chatBridge.log = (line: string) => output.appendLine(line);
  context.subscriptions.push(chatBridge);

  // MCP 工具桥接：把会话绑定给 AI 对话，让 AI 能通过工具操作该终端
  toolBridge = new McpToolBridge(launcher);
  context.subscriptions.push(toolBridge);
  broadcastChatCapability = async () => {
    if (!chatBridge) return;
    const capability = await chatBridge.capability();
    for (const panel of panels) {
      try {
        panel.webview.postMessage({
          type: 'aicmd-chat-context-capability',
          ...capability,
        });
      } catch {
        /* 面板已关闭 */
      }
    }
  };
  // AI 插件激活 / 停用后刷新菜单可见性（原生 VSCode 依赖此动态更新）
  context.subscriptions.push(
    vscode.extensions.onDidChange(() => {
      broadcastChatCapability?.().catch(() => {
        /* ignore */
      });
    })
  );

  const register = (id: string, handler: (...args: any[]) => any) =>
    context.subscriptions.push(vscode.commands.registerCommand(id, handler));

  register('aicmd.copyMcpConfig', () => toolBridge?.copyConfig(context.extensionPath));
  register('aicmd.detachMcp', async () => {
    await toolBridge?.unbind();
    maybeStopBackend();
  });

  register(
    'aicmd.openTerminal',
    (connectionId?: unknown, name?: string, connectionType?: string) =>
      openTerminal(context, startPort, toId(connectionId), name, connectionType)
  );
  register('aicmd.refresh', () => treeProvider.refresh());
  register('aicmd.toggleGroup', (name?: unknown) => {
    if (typeof name === 'string') treeProvider.toggleGroup(name);
  });
  // TreeView 没有独立的双击事件：单击只记录时间，时间窗内第二次点击才打开。
  // 对应节点 command 由 tree-provider 设置；右侧 ▶ 按钮仍直接调 openTerminal。
  register(
    'aicmd.connectionClicked',
    (connectionId?: unknown, name?: string, connectionType?: string) => {
      const cid = toId(connectionId);
      if (!cid) return;
      const now = Date.now();
      const previous = lastConnectionClick.get(cid) ?? 0;
      lastConnectionClick.set(cid, now);
      if (now - previous > 500) return;
      lastConnectionClick.delete(cid);
      // __local__ 是本地 Shell 节点的双击键，打开时仍走「无连接 id」的本地 Shell 逻辑
      return openTerminal(
        context,
        startPort,
        cid === '__local__' ? undefined : cid,
        name,
        connectionType
      );
    }
  );
  register('aicmd.setGroupMode', async () => {
    const groupLabel = t('按分组折叠', 'Group by connection group');
    const tagLabel = t('按标签折叠', 'Group by tag');
    const picked = await vscode.window.showQuickPick([groupLabel, tagLabel], {
      placeHolder: t('选择连接树的分组方式', 'Choose how to group connections'),
    });
    if (!picked) return;
    const mode = picked === tagLabel ? 'tag' : 'group';
    treeProvider.setGroupMode(mode);
    await context.globalState.update('aicmd.groupMode', mode);
  });
  register('aicmd.runSelection', () => runSelection(startPort));
  register('aicmd.showSessions', () => statusBar?.showSessions());
  register('aicmd.browseRemote', (id?: unknown) => browseRemote(startPort, toId(id)));

  // 连接管理：新增 / 编辑打开专用编辑 WebView（复用桌面端 ConnectionEditor 弹窗），
  // 删除直接调 API
  register('aicmd.addConnection', () => openEdit(context, startPort));
  register('aicmd.editConnection', (id?: unknown) =>
    openEdit(context, startPort, toId(id))
  );
  register(
    'aicmd.deleteConnection',
    async (id?: unknown) => {
      const cid = toId(id);
      if (!cid) return;
      const deleteLabel = t('删除', 'Delete');
      const answer = await vscode.window.showWarningMessage(
        t('确定删除该连接吗？', 'Delete this connection?'),
        { modal: true },
        deleteLabel
      );
      if (answer !== deleteLabel) return;
      try {
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: t('正在删除…', 'Deleting…')
          },
          async () => {
            await launcher.ensureStarted(startPort);
            await launcher.deleteConnection(cid);
          }
        );
        treeProvider.refresh();
        // 没有面板且没有 AI 对话绑定时关闭服务（绑定存在时按设置保持常驻）
        maybeStopBackend();
      } catch (e: any) {
        vscode.window.showErrorMessage(
          t('删除失败：', 'Failed to delete: ') + (e?.message || String(e))
        );
      }
    }
  );

  // 连接搜索 / JSON 备份共享
  register('aicmd.searchConnection', () => searchConnection(context, startPort));
  register('aicmd.exportConnections', () => exportConnections(startPort));
  register('aicmd.importConnections', () => importConnections(startPort));

  // 后端进程意外退出：通知用户并关闭所有面板（面板已无法正常工作）
  launcher.onUnexpectedExit = () => {
    try {
      output.appendLine(t('[aicmd] 后端进程意外退出', '[aicmd] backend exited unexpectedly'));
      vscode.window.showErrorMessage(
        t(
          'AICmd 后端进程意外退出，请重新打开终端。',
          'The AICmd backend exited unexpectedly. Please reopen the terminal.'
        )
      );
      for (const p of [...panels]) {
        try {
          p.dispose();
        } catch {
          /* ignore */
        }
      }
      toolBridge?.reset();
    } catch (e: any) {
      // 子进程 exit 事件里的异常不能冒泡到扩展宿主
      console.error('[aicmd] onUnexpectedExit error:', e);
    }
  };

  // 配置变更提示（dataDir / startPort 在 activate 时读取，需重启生效）
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (
        e.affectsConfiguration('aicmd.dataDir') ||
        e.affectsConfiguration('aicmd.startPort')
      ) {
        output.appendLine(
          t('[aicmd] 配置已变更，重启扩展后生效', '[aicmd] configuration changed; reload to apply')
        );
        vscode.window.showInformationMessage(
          t(
            'AICmd 配置已变更，请重新加载窗口以生效。',
            'AICmd configuration changed. Reload the window to apply.'
          )
        );
      }
    })
  );

  treeProvider.refresh();

  // 注册 WebView 面板序列化器：窗口重载后自动恢复已打开的终端 / 编辑面板
  context.subscriptions.push(
    vscode.window.registerWebviewPanelSerializer('aicmd.terminal', {
      async deserializeWebviewPanel(panel, state: any) {
        const s = state as
          | { src?: string; base?: string; title?: string }
          | undefined;
        if (!s || !s.src) {
          try { panel.dispose(); } catch { /* ignore */ }
          return;
        }
        try {
          const baseUrl = await launcher.ensureStarted(startPort);
          // 持久化的 src 含上次会话的后端端口；窗口重载后服务会重新选端口，
          // 必须把 origin 换成这次实际启动的地址，否则 iframe 加载旧地址后一直空白。
          const src = rebasePersistedSrc(s.src, baseUrl);
          wirePanel(panel, src, s.base || 'AICmd', s.title || panel.title);
        } catch (e: any) {
          const msg = e?.message || String(e);
          output.appendLine(`[aicmd] restore panel failed: ${msg}`);
          try {
            panel.webview.html = buildRestoreErrorHtml(s.title || panel.title, msg);
          } catch {
            /* ignore */
          }
        }
      }
    })
  );

  // 扩展停用时关闭后端服务，避免残留进程
  context.subscriptions.push({
    dispose: () => {
      bridge?.close();
      remoteFs?.dispose();
      launcher?.stop();
    }
  });
}

export function deactivate(): void {
  bridge?.close();
  remoteFs?.dispose();
  launcher?.stop();
}

async function openTerminal(
  context: vscode.ExtensionContext,
  startPort: number,
  connectionId?: string,
  name?: string,
  connectionType?: string
): Promise<void> {
  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: connectionId
          ? t(`正在连接 ${name || connectionId}…`, `Connecting to ${name || connectionId}…`)
          : t('正在启动 AICmd 服务…', 'Starting AICmd service…')
      },
      async () => {
        await launcher.ensureStarted(startPort);
        // 侧栏 ▶ 按钮只会传 TreeItem（取得到 id，取不到 name/type），
        // 双击节点和命令面板则会完整传入；这里统一按 id 补齐，避免
        // 标题退化成「本地 Shell」、RDP 连接被当成 SSH 打开。
        if (
          connectionId &&
          connectionId !== '__local__' &&
          (!name || !connectionType)
        ) {
          try {
            const conn = (await launcher.getConnections()).find(
              (c) => String(c.id) === connectionId
            );
            if (conn) {
              name = name || conn.name || conn.host || connectionId;
              connectionType = connectionType || conn.type;
            }
          } catch {
            /* 连接列表读取失败时仍按已有参数打开 */
          }
        }
        // 上次 RDP 若因 macOS 本地网络权限被拦，后端会在 /health 打标记；
        // 此时用宿主 Electron 运行时重启后端以继承宿主 app 的授权，再打开面板
        if (connectionType === 'rdp' && process.platform === 'darwin') {
          try {
            await launcher.recoverFromLocalNetworkBlock();
          } catch {
            /* 恢复失败不阻断打开，面板内会显示后端的授权指引 */
          }
        }
      }
    );
    showTerminalPanel(context, launcher.url, connectionId, name, connectionType);
  } catch (e: any) {
    vscode.window.showErrorMessage(
      t('启动 AICmd 失败：', 'Failed to start AICmd: ') + (e?.message || String(e))
    );
  }
}

/** 打开「新增 / 编辑连接」专用 WebView（复用桌面端 ConnectionEditor 弹窗）。 */
async function openEdit(
  context: vscode.ExtensionContext,
  startPort: number,
  connectionId?: string
): Promise<void> {
  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: t('正在启动 AICmd 服务…', 'Starting AICmd service…')
      },
      async () => {
        await launcher.ensureStarted(startPort);
      }
    );
    const url = connectionId
      ? `${launcher.url}/public/src/vscode-edit.html?id=${encodeURIComponent(
          connectionId
        )}`
      : `${launcher.url}/public/src/vscode-edit.html`;
    editPanel?.dispose();
    editPanel = showPanel(context, url, t('AICmd 连接编辑', 'AICmd Connection Editor'));
  } catch (e: any) {
    vscode.window.showErrorMessage(
      t('启动 AICmd 失败：', 'Failed to start AICmd: ') + (e?.message || String(e))
    );
  }
}

/** 把当前选区（无选区时为当前行）发到活动 SSH 会话执行。 */
async function runSelection(startPort: number): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showWarningMessage(t('请先打开一个编辑器。', 'Open an editor first.'));
    return;
  }
  const selection = editor.selection;
  let text = editor.document.getText(selection).trimEnd();
  if (!text.trim()) {
    text = editor.document.lineAt(selection.active.line).text.trim();
  }
  if (!text.trim()) {
    vscode.window.showWarningMessage(t('没有可执行的选中内容。', 'Nothing selected to run.'));
    return;
  }

  const panel =
    activePanel && panels.has(activePanel)
      ? activePanel
      : panels.size === 1
      ? [...panels][0]
      : undefined;
  if (!panel) {
    vscode.window.showWarningMessage(
      t('请先聚焦一个 AICmd SSH 终端面板。', 'Focus an AICmd SSH terminal panel first.')
    );
    return;
  }
  const connectionId = connectionIdOfPanel(panel);
  if (!connectionId) {
    vscode.window.showWarningMessage(
      t('当前面板不是 SSH 终端（RDP / 连接编辑不支持执行命令）。',
        'The active panel is not an SSH terminal (RDP / connection editor cannot run commands).')
    );
    return;
  }

  try {
    await launcher.ensureStarted(startPort);
    const result = await launcher.api('/api/terminal/getSessions', {});
    const list: any[] = Array.isArray(result) ? result : [];
    const candidates = list
      .filter((s) => s.connectionId === connectionId && (s.type === 'ssh' || s.type === 'local'))
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    if (!candidates.length) {
      vscode.window.showWarningMessage(
        t('该连接没有活动的 SSH 会话，请先打开终端。',
          'No active SSH session for this connection. Open a terminal first.')
      );
      return;
    }
    // 同一连接开多个标签时，按面板自身上报的 sessionId 精确命中当前终端；
    // 面板尚未上报（刚打开 / 重连中）时退回原来的「最新会话」策略。
    const activeSessionId = panelSessionId.get(panel);
    const target =
      (activeSessionId && candidates.find((s) => s.sessionId === activeSessionId)) ||
      candidates[0];
    await bridge!.writeToSession(
      target.sessionId,
      text.endsWith('\n') ? text : text + '\n'
    );
    panel.reveal();
  } catch (e: any) {
    vscode.window.showErrorMessage(
      t('发送命令失败：', 'Failed to send command: ') + (e?.message || String(e))
    );
  }
}

async function pickRemoteConnection(startPort: number): Promise<string | undefined> {
  await launcher.ensureStarted(startPort);
  const connections = await launcher.getConnections();
  const candidates = connections.filter((c) => c.type !== 'rdp' && c.type !== 'local-desktop');
  if (!candidates.length) {
    vscode.window.showInformationMessage(
      t('没有可用的 SSH / 本地连接。', 'No SSH / local connections available.')
    );
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    candidates.map((c) => ({
      label: c.name || c.host || String(c.id),
      description: [c.username, c.host].filter(Boolean).join('@') || String(c.id),
      id: String(c.id)
    })),
    { placeHolder: t('选择远程连接', 'Select a remote connection') }
  );
  return picked?.id;
}

async function assertNotRdp(connectionId: string): Promise<boolean> {
  const connections = await launcher.getConnections();
  const conn = connections.find((c) => String(c.id) === connectionId);
  if (conn?.type === 'rdp' || conn?.type === 'adb') {
    vscode.window.showWarningMessage(
      t('图形界面连接不支持远程文件系统，请改用 SSH / 本地连接。',
        'GUI connections do not support the remote file system. Use SSH / local connections.')
    );
    return false;
  }
  return true;
}

type RemotePickItem = vscode.QuickPickItem & {
  action: 'up' | 'dir' | 'file' | 'cancel';
  name?: string;
};

/**
 * 用 QuickPick 逐级浏览远程目录。相比 showOpenDialog，这里可以明确放一个
 * 「取消」项，Esc 也能直接退出；选中的文件在编辑器打开，Ctrl+S 保存回远程。
 */
async function browseRemoteFiles(connectionId: string): Promise<void> {
  let dir = await remoteFs!.rootUri(connectionId);
  while (true) {
    let entries: [string, vscode.FileType][];
    try {
      entries = await vscode.workspace.fs.readDirectory(dir);
    } catch (e: any) {
      vscode.window.showErrorMessage(
        t('读取远程目录失败：', 'Failed to read remote directory: ') + (e?.message || String(e))
      );
      return;
    }
    entries.sort((a, b) => {
      const aDir = (a[1] & vscode.FileType.Directory) !== 0 ? 0 : 1;
      const bDir = (b[1] & vscode.FileType.Directory) !== 0 ? 0 : 1;
      return aDir - bDir || a[0].localeCompare(b[0]);
    });

    const parent = path.posix.dirname(dir.path);
    const items: RemotePickItem[] = [];
    if (parent !== dir.path) {
      items.push({
        label: '$(arrow-up) ..',
        description: t('返回上级目录', 'Go to parent directory'),
        action: 'up'
      });
    }
    for (const [name, fileType] of entries) {
      const isDir = (fileType & vscode.FileType.Directory) !== 0;
      items.push({
        label: isDir ? `$(folder) ${name}` : `$(file) ${name}`,
        description: t('远程目录', 'Remote directory') + ': ' + dir.path,
        action: isDir ? 'dir' : 'file',
        name
      });
    }
    items.push({
      label: `$(close) ${t('取消', 'Cancel')}`,
      action: 'cancel'
    });

    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: t('浏览远程目录：', 'Browse remote directory: ') + dir.path,
      matchOnDescription: false,
      ignoreFocusOut: false
    });
    if (!picked || picked.action === 'cancel') return;
    if (picked.action === 'up') {
      dir = dir.with({ path: parent });
      continue;
    }

    const child = vscode.Uri.from({
      scheme: 'aicmd',
      authority: dir.authority,
      path: path.posix.join(dir.path, picked.name || '')
    });
    if (picked.action === 'dir') {
      dir = child;
      continue;
    }
    try {
      const doc = await vscode.workspace.openTextDocument(child);
      await vscode.window.showTextDocument(doc, { preview: false });
    } catch (e: any) {
      vscode.window.showErrorMessage(
        t('打开远程文件失败：', 'Failed to open remote file: ') + (e?.message || String(e))
      );
    }
    return;
  }
}

/** 浏览远程文件（唯一入口）。 */
async function browseRemote(startPort: number, connectionId?: string): Promise<void> {
  try {
    const cid = connectionId || (await pickRemoteConnection(startPort));
    if (!cid || !(await assertNotRdp(cid))) return;
    await browseRemoteFiles(cid);
  } catch (e: any) {
    vscode.window.showErrorMessage(
      t('浏览远程文件失败：', 'Failed to browse remote files: ') + (e?.message || String(e))
    );
  }
}

/** 快速搜索连接（名称 / 分组 / 标签），选中即打开终端。 */
async function searchConnection(
  context: vscode.ExtensionContext,
  startPort: number
): Promise<void> {
  try {
    await launcher.ensureStarted(startPort);
    const conns = await launcher.getConnections();
    const localShell = t('本地 Shell', 'Local Shell');
    const ungrouped = t('未分组', 'Ungrouped');
    type PickItem = vscode.QuickPickItem & {
      connectionId?: string;
      name: string;
      type?: string;
    };
    const items: PickItem[] = [
      {
        label: localShell,
        description: t('打开本地 Shell', 'Open Local Shell'),
        name: localShell,
      },
      ...conns.map((c) => ({
        label: c.name || c.host || String(c.id),
        description: [
          c.group?.trim() || ungrouped,
          ...(c.tags || []).map((tag) => `#${tag}`),
          [c.username, c.host].filter(Boolean).join('@'),
        ]
          .filter(Boolean)
          .join(' · '),
        name: c.name || c.host || String(c.id),
        connectionId: String(c.id),
        type: c.type,
      })),
    ];
    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: t('搜索连接（名称 / 分组 / 标签）', 'Search connections (name / group / tags)'),
      matchOnDescription: true,
    });
    if (!picked) return;
    await openTerminal(context, startPort, picked.connectionId, picked.name, picked.type);
  } catch (e: any) {
    vscode.window.showErrorMessage(
      t('搜索连接失败：', 'Failed to search connections: ') + (e?.message || String(e))
    );
  }
}

/** 导出连接 JSON；凭据默认剔除，仅个人备份时包含。 */
async function exportConnections(startPort: number): Promise<void> {
  const omitLabel = t('不包含凭据（团队共享）', 'Omit secrets (team sharing)');
  const includeLabel = t('包含密码 / 私钥（个人备份）', 'Include secrets (personal backup)');
  const choice = await vscode.window.showQuickPick([omitLabel, includeLabel], {
    placeHolder: t('选择导出方式', 'Choose export mode'),
  });
  if (!choice) return;

  try {
    const data = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: t('正在导出连接…', 'Exporting connections…'),
      },
      async () => {
        await launcher.ensureStarted(startPort);
        return launcher.api('/api/connection/exportConnections', {
          includeSecrets: choice === includeLabel,
        });
      }
    );
    const workspaceDir =
      vscode.workspace.workspaceFolders?.[0]?.uri || vscode.Uri.file(os.homedir());
    const target = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.joinPath(
        workspaceDir,
        `aicmd-connections-${new Date().toISOString().slice(0, 10)}.json`
      ),
      filters: { JSON: ['json'] },
      saveLabel: t('导出', 'Export'),
    });
    if (!target) return;
    await vscode.workspace.fs.writeFile(
      target,
      Buffer.from(JSON.stringify(data, null, 2), 'utf8')
    );
    vscode.window.showInformationMessage(
      t('连接已导出：', 'Connections exported: ') + target.fsPath
    );
  } catch (e: any) {
    vscode.window.showErrorMessage(
      t('导出连接失败：', 'Failed to export connections: ') + (e?.message || String(e))
    );
  }
}

/** 导入连接 JSON；按名称覆盖同名配置，保留其余连接。 */
async function importConnections(startPort: number): Promise<void> {
  const picked = await vscode.window.showOpenDialog({
    canSelectFiles: true,
    canSelectFolders: false,
    canSelectMany: false,
    filters: { JSON: ['json'] },
    openLabel: t('选择 JSON 文件', 'Select JSON file'),
  });
  if (!picked?.length) return;
  const importLabel = t('导入', 'Import');
  const answer = await vscode.window.showWarningMessage(
    t('导入连接 JSON？同名连接将被覆盖，其余连接保持不变。',
      'Import connections? Same-name connections will be overwritten; others stay unchanged.'),
    { modal: true },
    importLabel
  );
  if (answer !== importLabel) return;

  try {
    const text = Buffer.from(await vscode.workspace.fs.readFile(picked[0])).toString('utf8');
    const payload = JSON.parse(text);
    const result = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: t('正在导入连接…', 'Importing connections…'),
      },
      async () => {
        await launcher.ensureStarted(startPort);
        return launcher.api('/api/connection/importConnections', {
          payload,
          mode: 'update',
        });
      }
    );
    treeProvider.refresh();
    const r = result || {};
    vscode.window.showInformationMessage(
      t('导入完成：新增 ', 'Imported: ') +
        (r.added || 0) +
        t('，覆盖 ', ', ') +
        (r.updated || 0) +
        t('，跳过 ', ', ') +
        (r.skipped || 0)
    );
  } catch (e: any) {
    vscode.window.showErrorMessage(
      t('导入连接失败：', 'Failed to import connections: ') + (e?.message || String(e))
    );
  }
}

function showTerminalPanel(
  context: vscode.ExtensionContext,
  url: string,
  connectionId?: string,
  name?: string,
  connectionType?: string
): void {
  // 复用完整 TerminalTab 的 WebView 页（自带 AI 对话 + 文件浏览，
  // 但不带侧边栏 / Tab 栏）。指定连接时带 connectionId + name + type，
  // 不指定时（顶部「打开本地 Shell」）默认打开本地 Shell。
  // RDP 连接由 WebView 内的 IronRDP-WASM 组件渲染远程桌面。
  const localShell = t('本地 Shell', 'Local Shell');
  const typeParam = connectionType ? `&type=${encodeURIComponent(connectionType)}` : '';
  const src = connectionId
    ? `${url}/public/src/vscode-term.html?connectionId=${encodeURIComponent(
        connectionId
      )}&name=${encodeURIComponent(name || connectionId)}${typeParam}`
    : `${url}/public/src/vscode-term.html?connectionId=__local__&name=${encodeURIComponent(
        name || localShell
      )}`;
  showPanel(context, src, name || localShell);
}

/** 创建 WebView 面板并加载指定地址。 */
function showPanel(
  context: vscode.ExtensionContext,
  src: string,
  title: string,
  forcedTitle?: string
): vscode.WebviewPanel {
  // 同名连接重复打开时自动追加编号（server-1 → 「server 2」「server 3」…）；
  // 窗口恢复时使用 forcedTitle 保留原编号
  const actualTitle = forcedTitle || allocateTitle(title);
  const panel = vscode.window.createWebviewPanel(
    'aicmd.terminal',
    actualTitle,
    vscode.ViewColumn.Active,
    {
      enableScripts: true,
      retainContextWhenHidden: true
    }
  );
  wirePanel(panel, src, title, actualTitle);
  return panel;
}

/** 本机桌面消息桥：iframe ↔ 扩展宿主 ↔ 共享桌面服务 */
async function handleLocalDesktopMessage(panel: vscode.WebviewPanel, msg: any): Promise<void> {
  const reply = (type: string, payload: Record<string, unknown> = {}) => {
    panel.webview.postMessage({ type, ...payload });
  };
  const svc = getLocalDesktopService();
  if (!svc) {
    reply('aicmd-desktop-error', { message: '本机桌面模块不可用，请确认运行时已准备 dist/server' });
    return;
  }
  try {
    switch (msg.type) {
      case 'aicmd-desktop-supported':
        // 轻量探测：不抓屏、不查权限，避免扩展宿主首次加载原生模块超时导致按钮不显示
        reply('aicmd-desktop-supported-response', typeof svc.supported === 'function'
          ? svc.supported()
          : { supported: true });
        break;
      case 'aicmd-desktop-capabilities':
        reply('aicmd-desktop-capabilities-response', await svc.capabilities());
        break;
      case 'aicmd-desktop-request-permissions':
        reply('aicmd-desktop-permissions-response', await svc.requestPermissions());
        break;
      case 'aicmd-desktop-start': {
        // 先订阅再启动：若另一个面板恰在此刻 stop，subscriberCount 已包含本面板，不会误停采集
        desktopFrameUnsubs.get(panel)?.();
        desktopFrameUnsubs.set(panel, svc.subscribe((frame: any) => {
          if (panel.webview) panel.webview.postMessage({ type: 'aicmd-desktop-frame', ...frame });
        }));
        const cap = await svc.startCapture(Number(msg.fps) || 10);
        reply('aicmd-desktop-started', cap);
        break;
      }
      case 'aicmd-desktop-stop':
        desktopFrameUnsubs.get(panel)?.();
        desktopFrameUnsubs.delete(panel);
        if (!svc.subscriberCount) svc.stopCapture();
        reply('aicmd-desktop-stopped');
        break;
      case 'aicmd-desktop-input':
        await svc.applyInput(msg.input);
        break;
      case 'aicmd-desktop-screenshot': {
        const frame = await svc.captureFrame();
        reply('aicmd-desktop-screenshot', { data: frame?.data, width: frame?.width, height: frame?.height });
        break;
      }
      default:
        reply('aicmd-desktop-error', { message: `未知本机桌面消息：${String(msg.type)}` });
    }
  } catch (err: any) {
    reply('aicmd-desktop-error', { message: err?.message || String(err) });
  }
}

/** 接收 iframe 分片送来的截图/录屏，收齐后由用户选择路径并落盘 */
async function handleSaveFileChunk(panel: vscode.WebviewPanel, msg: any): Promise<void> {
  const reqId = Number(msg.reqId);
  const chunkCount = Number(msg.chunkCount) || 1;
  const chunkIndex = Number(msg.chunkIndex) || 0;
  const name = typeof msg.name === 'string' && msg.name ? msg.name : 'aicmd-capture.bin';
  const data = typeof msg.data === 'string' ? msg.data : '';
  const reply = (ok: boolean, extra: Record<string, unknown> = {}) => {
    panel.webview.postMessage({ __aicmd_save: true, type: 'aicmd-save-file-response', reqId, ok, ...extra });
  };
  if (!Number.isFinite(reqId) || !data || chunkIndex < 0 || chunkIndex >= chunkCount) {
    reply(false, { error: 'invalid save chunk' });
    return;
  }
  let assembly = saveFileAssemblies.get(reqId);
  if (!assembly) {
    // 桥接中断时不要永久留存大块 base64；组装完成后立即清掉定时器
    const timer = setTimeout(() => saveFileAssemblies.delete(reqId), 120_000);
    assembly = { chunks: new Array<string>(chunkCount), received: 0, name, mime: String(msg.mime || ''), timer };
    saveFileAssemblies.set(reqId, assembly);
  }
  if (assembly.chunks[chunkIndex]) {
    reply(false, { error: 'duplicate save chunk' });
    return;
  }
  assembly.chunks[chunkIndex] = data;
  assembly.received++;
  if (assembly.received < chunkCount) return;
  clearTimeout(assembly.timer);
  saveFileAssemblies.delete(reqId);

  try {
    const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
    const filters: Record<string, string[]> = ext === 'png'
      ? { 'PNG 图片': ['png'] }
      : ext === 'mp4'
        ? { 'MP4 视频': ['mp4'] }
        : { 'WebM 视频': ['webm'] };
    const folders = vscode.workspace.workspaceFolders;
    const defaultUri = folders?.length ? vscode.Uri.joinPath(folders[0].uri, name) : undefined;
    const target = await vscode.window.showSaveDialog({
      defaultUri,
      filters,
      saveLabel: t('保存文件', 'Save file'),
    });
    if (!target) {
      reply(true, { cancelled: true });
      return;
    }
    const bytes = Buffer.from(assembly.chunks.join(''), 'base64');
    await vscode.workspace.fs.writeFile(target, bytes);
    reply(true, { path: target.fsPath });
  } catch (err: any) {
    reply(false, { error: err?.message || String(err) });
  }
}

/** 为一个已存在的 WebView 面板绑定 html、消息桥与生命周期（创建 / 恢复复用）。 */
function wirePanel(
  panel: vscode.WebviewPanel,
  src: string,
  base: string,
  actualTitle: string
): void {
  // 让编辑器 Tab 使用本插件图标（resources/activity-icon.png），而非默认文件图标
  panel.iconPath = vscode.Uri.joinPath(
    extContext!.extensionUri,
    'resources',
    'activity-icon.png'
  );
  panel.webview.html = buildHtml(src, actualTitle);
  panelMeta.set(panel, { base, title: actualTitle });
  panelSrc.set(panel, src);

  panel.onDidChangeViewState(() => {
    if (panel.active && panels.has(panel)) {
      activePanel = panel;
      statusBar?.refresh();
    }
  });

  // iframe 通过 postMessage 与扩展宿主通信：编辑 / 新增连接保存成功后，
  // 刷新树并关闭编辑面板
  panel.webview.onDidReceiveMessage(async (msg: any) => {
    if (!msg) return;
    // 本地 Shell 工具栏「打开本机桌面」：本机桌面不是连接，直接开独立面板
    if (msg.type === 'aicmd-open-local-desktop') {
      const port = vscode.workspace.getConfiguration('aicmd').get<number>('startPort') || 9802;
      void openTerminal(extContext!, port, '__local_desktop__', t('本机桌面', 'Local Desktop'), 'local-desktop');
      return;
    }
    // 终端 iframe 上报它实际连接到的会话 id，供 runSelection 精确写入
    if (msg.type === 'aicmd-session-active') {
      const sid = typeof msg.sessionId === 'string' ? msg.sessionId : '';
      if (sid) panelSessionId.set(panel, sid);
      else panelSessionId.delete(panel);
      return;
    }
    if (msg.type === 'aicmd-chat-context-request') {
      broadcastChatCapability?.().catch(() => {
        /* ignore */
      });
      return;
    }
    // 终端右键「添加到 AI 对话」：绑定会话 + 注册 MCP 工具 + 塞入 @Terminal 上下文
    if (msg.type === 'aicmd-attach-chat') {
      const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
      output.appendLine(
        `[AICmd] attach-chat received sessionId=${sessionId || '(empty)'} ` +
          `kind=${msg.sessionKind || 'terminal'} type=${msg.connectionType || ''}`
      );
      if (!sessionId) return;
      try {
        const result = await toolBridge!.attach(sessionId, extContext!.extensionPath);
        output.appendLine(
          `[AICmd] attach-chat bound registration=${result.registration} ` +
            `channel=${result.channel ? 'yes' : 'none'}`
        );
        const nativeTools = toolBridge!.nativeTools;
        const channel = result.channel;
        const quote = (value: string) => JSON.stringify(value);
        const envPrefix = channel?.bridge.env
          ? Object.entries(channel.bridge.env)
              .map(([key, value]) => `${key}=${quote(value)}`)
              .join(' ') + ' '
          : '';
        // 本机桌面（local-desktop）与 ADB 同样注册在 rdp-control 通道上，按 GUI 会话处理。
        // kind 只有 terminal | rdp 两种，Android / 本机桌面由 type 区分。
        const isRdp = channel?.kind === 'rdp'
          || channel?.type === 'rdp' || channel?.type === 'local-desktop' || channel?.type === 'adb';
        // RDP 首屏截图：扩展宿主落盘后只把路径写进对话上下文，不把 base64 灌进输入框。
        // 与后端共用 tmpdir/aicmd-rdp-shots（0700 目录 + 0600 文件）：桌面画面可能含敏感信息。
        let screenshotPath: string | undefined;
        const snapshotImage = typeof msg.snapshotImage === 'string' ? msg.snapshotImage : '';
        if (isRdp && snapshotImage.startsWith('data:image/')) {
          try {
            const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'session';
            const dir = path.join(os.tmpdir(), 'aicmd-rdp-shots');
            fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
            screenshotPath = path.join(dir, `aicmd-rdp-attach-${safeId}.jpg`);
            fs.writeFileSync(
              screenshotPath,
              Buffer.from(snapshotImage.replace(/^data:image\/[a-zA-Z]+;base64,/, ''), 'base64'),
              { mode: 0o600 }
            );
          } catch {
            screenshotPath = undefined;
          }
        }
        const sampleTool = isRdp ? 'rdp_screenshot' : 'session_exec';
        const sampleArgs = isRdp ? '{}' : '{"command":"uptime"}';
        const bridgeCall = channel
          ? `${envPrefix}${quote(channel.bridge.command)} ${channel.bridge.args.map(quote).join(' ')} --call ${sampleTool} ${quote(sampleArgs)}`
          : '';
        // 随引用携带的临时 stdio MCP 入口：宿主需要时可据此临时起一个 MCP server，
        // 不写入任何全局/工作区 MCP 配置，服务重启或端口变化后重新添加引用即可。
        const mcpLink = channel
          ? JSON.stringify({
              type: 'stdio',
              command: channel.bridge.command,
              args: channel.bridge.args,
              ...(channel.bridge.env && Object.keys(channel.bridge.env).length
                ? { env: channel.bridge.env }
                : {}),
            })
          : '';
        const channelInfo = channel
          ? [
              `[channel] session=${channel.sessionId} name=${channel.sessionName} type=${channel.type} conn=${channel.connectionId}${channel.host ? ` target=${channel.username ? channel.username + '@' : ''}${channel.host}` : ''}`,
              `[mcp] ${mcpLink}`,
              `[bridge] ${bridgeCall}`,
              `[tools] ${channel.bridge.tools.join(' ')}`,
              isChinese
                ? '[valid] 仅在当前终端绑定期间有效；解除绑定后自动失效。[mcp] 是随引用带入的临时 stdio MCP 入口，[bridge] 是一次性命令；两者都不写入或修改任何 MCP 配置文件。服务重启 / 端口变化后重新添加到对话即可。'
                : '[valid] Only valid while this terminal is attached; detached sessions are rejected. [mcp] is a temporary stdio MCP entry and [bridge] a one-shot command carried by this reference; neither writes or modifies any MCP config file. After the service restarts or its port changes, just attach the terminal to the chat again.',
            ].join('\n')
          : undefined;
        const toolHint = channel
          ? isRdp
            ? t(
                '[AICmd] 已绑定远程桌面，通道信息见下方 [channel]/[mcp]/[bridge]/[tools]。优先使用 rdp_screenshot / rdp_click / rdp_key / rdp_clipboard 操作桌面；网址用 rdp_open_url，长文本用 rdp_paste，多步操作用 rdp_batch，等待页面用 rdp_wait_for（真实 GUI 操作，会记入审计日志）。若当前 Agent 工具列表里没有，用 [mcp] 临时连接工具或 [bridge] 的一次性命令。不要改 MCP 配置，也不要手写 HTTP 请求。',
                '[AICmd] Remote desktop bound; see [channel]/[mcp]/[bridge]/[tools] below. Prefer rdp_screenshot / rdp_click / rdp_key / rdp_clipboard for GUI actions; use rdp_open_url for URLs, rdp_paste for long text, rdp_batch for multi-step flows and rdp_wait_for instead of fixed sleeps (all audited). If none are exposed to this agent, connect through the temporary [mcp] entry or use the [bridge] one-shot command. Do not edit MCP configs or hand-write HTTP requests.'
              )
            : t(
                '[AICmd] 已绑定该终端，通道信息见下方 [channel]/[mcp]/[bridge]/[tools]。优先使用宿主已注册的工具（aicmd_session* 或 session_*）；若当前 Agent 工具列表里没有，用 [mcp] 临时连接工具或 [bridge] 的一次命令操作该通道，不要改 MCP 配置、也不要手写 HTTP 请求。执行 rm / 覆盖 / 格式化 / 改权限 / 删包 / 写数据库等破坏性操作前，先用 session_read 查看当前屏幕，并在回复中说明具体影响。',
                '[AICmd] Terminal bound; see [channel]/[mcp]/[bridge]/[tools] below. Prefer registered tools (aicmd_session* or session_*); if none are exposed to this agent, connect through the temporary [mcp] entry or use the [bridge] one-shot command. Do not edit MCP configs or hand-write HTTP requests. Before destructive actions (rm, overwrite, format, chmod, package removal, database writes), inspect with session_read and explain the concrete impact in your reply first.'
              )
          : result.registration === 'clipboard'
            ? isRdp
              ? t(
                  '[AICmd] 已绑定远程桌面，但 MCP 配置只复制到了剪贴板。请粘贴到 AI 编辑器的 MCP 设置后使用 rdp_screenshot / rdp_click / rdp_type / rdp_key / rdp_clipboard / rdp_upload。',
                  '[AICmd] Remote desktop bound, but the MCP config was only copied to the clipboard. Paste it into your AI editor MCP settings, then use rdp_screenshot / rdp_click / rdp_type / rdp_key / rdp_clipboard / rdp_upload.'
                )
              : t(
                  '[AICmd] 已绑定终端，但 MCP 配置只复制到了剪贴板。请粘贴到 AI 编辑器的 MCP 设置后使用 session_info / session_read / session_exec / session_output / session_interrupt / session_detach。',
                  '[AICmd] Terminal bound, but the MCP config was only copied to the clipboard. Paste it into your AI editor MCP settings, then use session_info / session_read / session_exec / session_output / session_interrupt / session_detach.'
                )
            : t(
                '[AICmd] 终端已绑定，但当前宿主既没有原生 LM 工具能力，也找不到 MCP 入口，命令执行不可用。',
                '[AICmd] Terminal bound, but this host has neither native LM tools nor an MCP entry; command execution is unavailable.'
              );
        // 上下文已成功插入输入框，无需成功提示；失败路径见下方 catch。
        await chatBridge?.attachToChat({
          sessionId,
          sessionName: typeof msg.sessionName === 'string' ? msg.sessionName : undefined,
          connectionId: typeof msg.connectionId === 'string' ? msg.connectionId : undefined,
          connectionType: typeof msg.connectionType === 'string' ? msg.connectionType : undefined,
          host: typeof msg.host === 'string' ? msg.host : undefined,
          username: typeof msg.username === 'string' ? msg.username : undefined,
          snapshot: typeof msg.snapshot === 'string' ? msg.snapshot : '',
          screenshotPath,
          sessionKind: msg.sessionKind === 'rdp' ? 'rdp' : 'terminal',
          toolHint,
          channelInfo,
          nativeTools,
        });
      } catch (e: any) {
        output.appendLine(`[AICmd] attach-chat failed: ${e?.stack || e}`);
        vscode.window.showErrorMessage(
          t('添加到 AI 对话失败：', 'Failed to add terminal to AI chat: ') +
            (e?.message || String(e))
        );
      }
      return;
    }
    if (msg.type === 'aicmd-edit-saved') {
      treeProvider.refresh();
      editPanel?.dispose();
    }
    if (msg.type === 'aicmd-edit-close') {
      editPanel?.dispose();
    }
    // 剪贴板桥接：跨源 iframe 内的 navigator.clipboard 不可用，
    // 由扩展宿主用 vscode.env.clipboard 代为读写后回传结果。
    if (msg.type === 'aicmd-clipboard-read-request') {
      try {
        const text = await vscode.env.clipboard.readText();
        panel.webview.postMessage({
          __aicmd_clipboard: true,
          type: 'aicmd-clipboard-read-response',
          reqId: msg.reqId,
          ok: true,
          text
        } as any);
      } catch (err: any) {
        panel.webview.postMessage({
          __aicmd_clipboard: true,
          type: 'aicmd-clipboard-read-response',
          reqId: msg.reqId,
          ok: false,
          error: String(err?.message || err)
        } as any);
      }
      return;
    }
    if (msg.type === 'aicmd-clipboard-write-request') {
      try {
        await vscode.env.clipboard.writeText(msg.text || '');
        panel.webview.postMessage({
          __aicmd_clipboard: true,
          type: 'aicmd-clipboard-write-response',
          reqId: msg.reqId,
          ok: true
        } as any);
      } catch (err: any) {
        panel.webview.postMessage({
          __aicmd_clipboard: true,
          type: 'aicmd-clipboard-write-response',
          reqId: msg.reqId,
          ok: false,
          error: String(err?.message || err)
        } as any);
      }
      return;
    }
    // 远程桌面全屏：webview 内的 iframe 受权限策略限制无法真正进入系统全屏，
    // 由扩展宿主切换 VSCode 窗口全屏。按面板记录期望，只在汇总状态变化时 toggle，
    // 避免多个 RDP 面板同时请求全屏时相互抵消。
    if (msg.type === 'aicmd-fullscreen-request') {
      panelFullscreen.set(panel, !!msg.active);
      syncFullscreen();
      return;
    }
    // RDP 截图 / 录屏保存：iframe → 扩展宿主，分片收齐后弹保存对话框
    if (msg.type === 'aicmd-save-file' && msg.__aicmd_save) {
      void handleSaveFileChunk(panel, msg);
      return;
    }
    // 本机桌面：扩展宿主有完整 Node 环境，直接驱动共享服务
    if (String(msg.type || '').startsWith('aicmd-desktop-')) {
      void handleLocalDesktopMessage(panel, msg);
      return;
    }
  });

  panel.onDidDispose(
    () => {
      panels.delete(panel);
      panelMeta.delete(panel); // 释放编号，后续同名 tab 可复用
      panelSrc.delete(panel);
      panelSessionId.delete(panel);
      // 面板关闭时撤销它的全屏期望；若已无其它面板请求全屏则退出窗口全屏
      panelFullscreen.delete(panel);
      desktopFrameUnsubs.get(panel)?.();
      desktopFrameUnsubs.delete(panel);
      syncFullscreen();
      if (panel === editPanel) editPanel = undefined;
      if (activePanel === panel) activePanel = undefined;
      statusBar?.refresh();
      // 所有面板关闭后：仍有 AI 对话绑定则保持后端，否则关闭以节省资源。
      maybeStopBackend();
    },
    undefined,
    extContext?.subscriptions
  );

  panels.add(panel);
}

/** 把持久化 URL 的 origin 换成当前后端地址，保留页面路径和全部查询参数。 */
function rebasePersistedSrc(src: string, baseUrl: string): string {
  try {
    const oldUrl = new URL(src);
    const newUrl = new URL(baseUrl);
    oldUrl.protocol = newUrl.protocol;
    oldUrl.host = newUrl.host;
    return oldUrl.toString();
  } catch {
    return src;
  }
}

/** 服务启动失败时在面板内直接显示原因，避免恢复的 Tab 空白且无任何提示。 */
function buildRestoreErrorHtml(title: string, message: string): string {
  const escape = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<!DOCTYPE html>
<html lang="${isChinese ? 'zh-CN' : 'en'}">
<head><meta charset="utf-8" /><style>
  body { color: var(--vscode-editor-foreground); background: var(--vscode-editor-background);
         font-family: var(--vscode-font-family); padding: 24px; line-height: 1.6; }
  code { color: var(--vscode-errorForeground); }
</style></head>
<body>
  <h3>${escape(title)}</h3>
  <p>${escape(t('AICmd 服务启动失败，恢复的窗口无法连接：', 'Failed to start AICmd service; the restored panel cannot connect:'))}</p>
  <p><code>${escape(message)}</code></p>
  <p>${escape(t('请查看「输出」面板中的 AICmd 频道，或关闭此 Tab 后重新打开连接。', 'See the AICmd output channel, or close this tab and reopen the connection.'))}</p>
</body>
</html>`;
}

function buildHtml(url: string, title: string): string {
  const csp = [
    `default-src 'none';`,
    `img-src data: https: blob:;`,
    `media-src https: data: blob:;`,
    `style-src 'unsafe-inline';`,
    // 宿主页内的消息转发脚本是内联的，必须放行（否则编辑保存后不刷新、面板不关闭）
    `script-src 'unsafe-inline';`,
    `frame-src http://127.0.0.1:* http://localhost:*;`
  ].join(' ');
  const locale = encodeURIComponent(vscode.env.language || 'en');

  return `<!DOCTYPE html>
<html lang="${isChinese ? 'zh-CN' : 'en'}">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<style>
  html, body {
    margin: 0;
    height: 100%;
    overflow: hidden;
    /* 跟随 VSCode 主题，避免 iframe 加载前闪一帧默认底色 */
    background: var(--vscode-editor-background, #1e1e1e);
  }
  iframe { position: absolute; inset: 0; border: 0; width: 100%; height: 100%; }
</style>
</head>
<body>
<iframe id="frame" allow="fullscreen" allow-downloads></iframe>
<script>
(function () {
  var BASE = ${JSON.stringify(url)};
  var TITLE = ${JSON.stringify(title)};
  // 把面板身份写入持久化状态，窗口重载后由 WebviewPanelSerializer 取回并恢复
  try { vscode.setState({ src: BASE, base: TITLE, title: TITLE }); } catch (e) {}

  // 需要下发给应用页面的主题色（应用页面在跨源 iframe 中，读不到这里的 --vscode-* 变量）
  var THEME_VARS = [
    'editor-background', 'editor-foreground', 'foreground', 'descriptionForeground', 'disabledForeground',
    'sideBar-background', 'sideBar-foreground', 'sideBar-border',
    'activityBar-background', 'activityBar-foreground',
    'titleBar-activeBackground', 'titleBar-activeForeground',
    'editorGroupHeader-tabsBackground', 'editorGroup-border', 'tab-activeBackground', 'tab-inactiveBackground',
    'panel-background', 'panel-border', 'panelTitle-activeBorder',
    'editorWidget-background', 'editorWidget-border', 'editorWidget-foreground', 'editorHoverWidget-background',
    'focusBorder', 'contrastBorder', 'contrastActiveBorder',
    'button-background', 'button-foreground', 'button-hoverBackground', 'button-secondaryBackground', 'button-secondaryHoverBackground',
    'input-background', 'input-foreground', 'input-border', 'input-placeholderForeground',
    'dropdown-background', 'dropdown-foreground', 'dropdown-border',
    'list-hoverBackground', 'list-activeSelectionBackground', 'list-activeSelectionForeground', 'list-inactiveSelectionBackground',
    'badge-background', 'badge-foreground',
    'scrollbarSlider-background', 'scrollbarSlider-hoverBackground', 'scrollbarSlider-activeBackground',
    'errorForeground', 'editorError-foreground', 'editorWarning-foreground',
    'textLink-foreground', 'textLink-activeForeground', 'textCodeBlock-background',
    'menu-background', 'menu-foreground', 'menu-border', 'menu-selectionBackground', 'menu-selectionForeground',
    'notifications-background', 'notifications-border',
    'toolbar-hoverBackground',
    'editor-selectionBackground', 'editorCursor-foreground',
    'terminal-background', 'terminal-foreground', 'terminal-selectionBackground', 'terminalCursor-foreground',
    'terminal-ansiBlack', 'terminal-ansiRed', 'terminal-ansiGreen', 'terminal-ansiYellow',
    'terminal-ansiBlue', 'terminal-ansiMagenta', 'terminal-ansiCyan', 'terminal-ansiWhite',
    'terminal-ansiBrightBlack', 'terminal-ansiBrightRed', 'terminal-ansiBrightGreen', 'terminal-ansiBrightYellow',
    'terminal-ansiBrightBlue', 'terminal-ansiBrightMagenta', 'terminal-ansiBrightCyan', 'terminal-ansiBrightWhite',
    'charts-orange', 'charts-blue', 'charts-green', 'charts-yellow',
    'gitDecoration-addedResourceForeground', 'testing-iconPassed',
    'progressBar-background'
  ];

  var vscode = acquireVsCodeApi();
  var frame = document.getElementById('frame');
  var probe = null;
  var lastKey = '';
  var timer = null;

  /** 借助样式归一化把任意颜色写法转成 rgb 分量（用于判断明暗） */
  function toRgb(value) {
    if (!probe) {
      probe = document.createElement('span');
      probe.style.display = 'none';
      document.body.appendChild(probe);
    }
    probe.style.color = '';
    probe.style.color = value;
    var computed = getComputedStyle(probe).color || '';
    var m = computed.match(/rgba?\\(([^)]+)\\)/);
    if (!m) return null;
    var parts = m[1].split(',').map(function (s) { return parseFloat(s); });
    return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
  }

  function isDarkColor(value) {
    var c = value ? toRgb(value) : null;
    if (!c || c.a < 0.5) return null;
    return (0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b) / 255 < 0.5;
  }

  function payload() {
    var cs = getComputedStyle(document.documentElement);
    var vars = {};
    for (var i = 0; i < THEME_VARS.length; i++) {
      var v = cs.getPropertyValue('--vscode-' + THEME_VARS[i]).trim();
      if (v) vars[THEME_VARS[i]] = v;
    }

    var dark = isDarkColor(vars['editor-background']);
    if (dark === null && window.matchMedia) {
      dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    }

    var cls = (document.body && document.body.className) || '';
    var kind = dark ? 'dark' : 'light';
    if (cls.indexOf('vscode-high-contrast-light') >= 0) kind = 'hc-light';
    else if (cls.indexOf('vscode-high-contrast') >= 0) kind = 'hc-dark';

    return {
      type: 'aicmd-vscode-theme',
      kind: kind,
      dark: !!dark,
      bg: vars['editor-background'] || '',
      fg: vars['editor-foreground'] || vars['foreground'] || '',
      vars: vars
    };
  }

  /** 主题色变化时把最新配色推给 iframe（内容去重，避免无谓通信） */
  function push(force) {
    var p = payload();
    var key = JSON.stringify(p);
    if (!force && key === lastKey) return;
    lastKey = key;
    document.documentElement.style.colorScheme = p.dark ? 'dark' : 'light';
    try {
      if (frame && frame.contentWindow) frame.contentWindow.postMessage(p, '*');
    } catch (e) {}
  }

  function schedule() {
    if (timer) clearTimeout(timer);
    timer = setTimeout(function () { push(false); }, 60);
  }

  window.addEventListener('message', function (e) {
    var d = e.data;
    if (!d) return;
    // 只按 source 判断消息方向（来自 iframe vs 来自扩展宿主）。
    // 不要用 e.origin 与 IFRAME_ORIGIN 比对：不同 VSCode fork 中 iframe 实际 origin
    // 与 new URL(url).origin 常不一致，硬校验会把 aicmd-chat-context-request 等
    // 桥接消息全部丢弃，导致「添加到 AI 对话」按钮集体消失。
    var fromFrame = !!(frame && e.source === frame.contentWindow);
    // 应用页面就绪后主动拉取一次主题（首帧推送可能早于页面注册监听）
    if (d.type === 'aicmd-vscode-theme-request') {
      push(true);
      return;
    }
    // 把 iframe（编辑页）的消息转发给扩展宿主
    if (d.type === 'aicmd-edit-saved') {
      vscode.postMessage({ type: 'aicmd-edit-saved' });
    }
    if (d.type === 'aicmd-edit-close') {
      vscode.postMessage({ type: 'aicmd-edit-close' });
    }
    // 远程桌面全屏：iframe 无法直接调用扩展 API，转发请求给宿主执行窗口全屏
    if (d.type === 'aicmd-fullscreen-request') {
      vscode.postMessage(d);
      return;
    }
    // 本地 Shell 工具栏「打开本机桌面」：iframe → 宿主，直接开独立面板
    if (d.type === 'aicmd-open-local-desktop') {
      vscode.postMessage(d);
      return;
    }
    // 终端会话 id：iframe → 宿主，供「在终端执行选中内容」精确定位
    if (d.type === 'aicmd-session-active') {
      vscode.postMessage(d);
      return;
    }
    // 剪贴板桥接：iframe 内的 navigator.clipboard 跨源不可用，
    // 请求转发给扩展宿主（其用 vscode.env.clipboard 处理）
    if (d.__aicmd_clipboard && (d.type === 'aicmd-clipboard-read-request' || d.type === 'aicmd-clipboard-write-request')) {
      vscode.postMessage(d);
      return;
    }
    // 对话上下文能力探测：iframe 请求 → 宿主；宿主结果 → iframe
    if (d.type === 'aicmd-chat-context-request') {
      vscode.postMessage(d);
      return;
    }
    if (d.type === 'aicmd-chat-context-capability') {
      try {
        if (frame && frame.contentWindow) frame.contentWindow.postMessage(d, '*');
      } catch (err) {}
      return;
    }
    // 终端右键「添加到 AI 对话」：把输出快照从 iframe 转给扩展宿主
    if (d.type === 'aicmd-attach-chat') {
      vscode.postMessage(d);
      return;
    }
    // 剪贴板结果：扩展宿主回传后转发回 iframe
    if (d.__aicmd_clipboard && (d.type === 'aicmd-clipboard-read-response' || d.type === 'aicmd-clipboard-write-response')) {
      try {
        if (frame && frame.contentWindow) frame.contentWindow.postMessage(d, '*');
      } catch (err) {}
      return;
    }
    // RDP 截图/录屏保存：iframe → 扩展宿主
    if (d.__aicmd_save && d.type === 'aicmd-save-file') {
      vscode.postMessage(d);
      return;
    }
    // 保存结果：扩展宿主 → iframe
    if (d.__aicmd_save && d.type === 'aicmd-save-file-response') {
      try {
        if (frame && frame.contentWindow) frame.contentWindow.postMessage(d, '*');
      } catch (err) {}
      return;
    }
    // 本机桌面：iframe ↔ 扩展宿主双向转发（按消息来源区分方向）
    if (typeof d?.type === 'string' && d.type.indexOf('aicmd-desktop-') === 0) {
      if (fromFrame) {
        vscode.postMessage(d);
      } else {
        try { if (frame && frame.contentWindow) frame.contentWindow.postMessage(d, '*'); } catch (err) {}
      }
      return;
    }
  });

  // VSCode 切换主题时会重写 WebView 内注入的 --vscode-* 样式，监听这些变化即可实时跟随
  try {
    var observer = new MutationObserver(schedule);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] });
    if (document.body) observer.observe(document.body, { attributes: true, attributeFilter: ['class', 'style'] });
    observer.observe(document.head, { childList: true, subtree: true, characterData: true, attributes: true });
  } catch (e) {}

  if (window.matchMedia) {
    try {
      window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', schedule);
    } catch (e) {}
  }
  setInterval(function () { push(false); }, 2000);

  var first = payload();
  document.documentElement.style.colorScheme = first.dark ? 'dark' : 'light';
  frame.addEventListener('load', function () { push(true); });
  frame.src = BASE + (BASE.indexOf('?') >= 0 ? '&' : '?') +
    'aicmd_vscode=1' +
    '&locale=${locale}' +
    '&vkind=' + encodeURIComponent(first.kind) +
    '&vbg=' + encodeURIComponent(first.bg) +
    '&vfg=' + encodeURIComponent(first.fg);
})();
</script>
</body>
</html>`;
}

/**
 * 解析 AICmd 项目根目录。
 * - 打包模式：可将运行时（server.js / dist / data）放在扩展目录的 runtime/ 下。
 * - 开发模式：扩展位于 <root>/packages/vscode，从扩展目录逐级向上查找
 *   包含 server.js 的目录作为项目根。
 */
function resolveProjectRoot(extensionPath: string): string {
  // 开发态（扩展位于 monorepo 的 packages/vscode 下）必须优先用源码根目录：
  // runtime/ 是发布时预打包的快照，可能落后于刚修改的后端（典型症状：
  // RDP TLS 修复改了却完全不生效，连接失败只显示 [object Object]）。
  // 发布态扩展目录的父级没有 server.js，才回退到随包携带的 runtime/。
  let dir = path.resolve(extensionPath);
  const root = path.parse(dir).root;
  for (let i = 0; i < 4 && dir !== root; i++) {
    const parent = path.dirname(dir);
    if (fs.existsSync(path.join(parent, 'server.js'))) return parent;
    dir = parent;
  }
  const asPackage = path.join(extensionPath, 'runtime');
  if (fs.existsSync(path.join(asPackage, 'server.js'))) return asPackage;
  return path.resolve(extensionPath, '..', '..');
}
