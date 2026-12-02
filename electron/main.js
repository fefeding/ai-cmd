/**
 * @file Electron 主进程入口
 * @description 创建桌面窗口，通过 IPC 直接处理终端通信（无需 HTTP/WebSocket 服务）
 *
 * 生产模式：加载本地 HTML，API 和终端都通过主进程 IPC 通信
 * 开发模式：连接 Vite 开发服务器（API 走 HTTP，终端走 WebSocket）
 */

const { app, BrowserWindow, shell, ipcMain, protocol, net, Menu, globalShortcut } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const { initAutoUpdater } = require('./updater');

// ========== IronRDP-WASM 本地代理服务 ==========
// WASM 内部用浏览器原生 WebSocket，无法走 IPC，因此在主进程起一个仅监听
// 127.0.0.1 随机端口的 HTTP+WS server，把 RDCleanPath 字节转发到 Windows:3389。
let rdpProxyServer = null;
let rdpProxyUrl = '';
let desktopProxyUrl = '';
let adbProxyUrl = '';
// 与 server.js / vite.config.ts 不同，这里的代理是主进程私有的随机端口，
// 不走统一鉴权；用一次性 token 保证只有拿到 IPC 地址的渲染进程能连接。
let rdpProxyToken = '';
let rdpProxyReady = null;

function setupRdpProxyServer() {
  if (isDev) return; // 开发模式由 Vite dev server 提供 /ws/rdp
  rdpProxyReady = new Promise((resolve) => {
    try {
      const WebSocket = require('ws');
      const services = getServices();
      if (!services || !services.rdpTunnelService) {
        console.warn('[Electron] rdpTunnelService unavailable, RDP proxy not started');
        resolve('');
        return;
      }
      rdpProxyToken = crypto.randomBytes(16).toString('hex');
      const server = http.createServer((_req, res) => {
        res.writeHead(404); res.end();
      });
      // 两个 WSS 必须都用 noServer + 统一 upgrade（ws 库多个带 path 的 WSS 会冲突）
      const wss = new WebSocket.Server({ noServer: true, maxPayload: 140 * 1024 * 1024 });
      // 本机桌面模块独立降级：它的加载失败不能影响 RDP / ADB 代理
      let localDesktop = { handleUpgrade: () => false };
      try {
        localDesktop = require('../dist/server/utils/local-desktop-ws.js').createLocalDesktopWs({
          enabled: true,
          customToken: rdpProxyToken,
        });
      } catch (err) {
        console.warn(`[Electron] local desktop disabled: ${err.message}`);
      }
      const adbWs = require('../dist/server/utils/adb-ws.js').createAdbWs({
        enabled: true,
        resolveConnection: async (id) => {
          try { return await services.connectionService.getConnectionById(id); }
          catch { return undefined; }
        },
      });
      server.on('upgrade', (req, socket, head) => {
        let pathname = '';
        try { pathname = new URL(req.url || '', `http://${req.headers.host || 'localhost'}`).pathname; }
        catch { socket.destroy(); return; }
        if (localDesktop.handleUpgrade(req, socket, head)) return;
        if (adbWs.handleUpgrade(req, socket, head)) return;
        if (pathname === '/ws/rdp') {
          wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
          return;
        }
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
        socket.destroy();
      });
      wss.on('connection', (ws, req) => {
        let requestUrl;
        try { requestUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`); }
        catch { ws.close(1008, 'Bad request'); return; }
        if (requestUrl.searchParams.get('token') !== rdpProxyToken) {
          ws.close(1008, 'Unauthorized');
          return;
        }
        const connectionId = requestUrl.searchParams.get('connectionId');
        if (!connectionId) { ws.close(1008, 'Missing connectionId'); return; }
        console.log(`[Electron] RDP tunnel client connected: connectionId=${connectionId}`);
        services.rdpTunnelService.handleConnection(ws, connectionId);
      });
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        const port = typeof address === 'object' && address ? address.port : 0;
        rdpProxyUrl = `ws://127.0.0.1:${port}/ws/rdp?token=${rdpProxyToken}`;
        desktopProxyUrl = `ws://127.0.0.1:${port}/ws/local-desktop?token=${rdpProxyToken}`;
        adbProxyUrl = `ws://127.0.0.1:${port}/ws/android`;
        console.log(`[Electron] RDP proxy listening at ${rdpProxyUrl}`);
        resolve(rdpProxyUrl);
      });
      rdpProxyServer = server;
    } catch (err) {
      console.error(`[Electron] Failed to start RDP proxy server: ${err.message}`);
      resolve('');
    }
  });
}

// 渲染进程通过 IPC 获取 WASM 客户端要连接的代理地址；等待代理 listen 完成，
// 避免启动早期拿到空地址导致难以定位的连接失败。
function setupRdpProxyIPC() {
  ipcMain.handle('rdp:proxyUrl', async (_event, connectionId) => {
    const base = rdpProxyReady ? await rdpProxyReady : '';
    if (!base) return '';
    // base 已带 token，后续参数必须用 & 拼接
    return connectionId ? `${base}&connectionId=${encodeURIComponent(connectionId)}` : base;
  });
  ipcMain.handle('desktop:proxyUrl', async () => {
    if (rdpProxyReady) await rdpProxyReady;
    return desktopProxyUrl;
  });
  ipcMain.handle('adb:proxyUrl', async (_event, connectionId) => {
    if (rdpProxyReady) await rdpProxyReady;
    return connectionId ? `${adbProxyUrl}?connectionId=${encodeURIComponent(connectionId)}` : adbProxyUrl;
  });
}

// ========== 本机桌面控制模式 ==========
// 进入控制时最小化自身窗口，避免 screen.grab() 把预览窗口一起拍进去形成递归镜像；
// 全局 Escape 负责在窗口最小化时恢复窗口，并通知渲染进程退出控制态。
let desktopControlWindow = null;
let desktopControlEscRegistered = false;

function exitDesktopControl(notifyRenderer = true) {
  if (desktopControlEscRegistered) {
    try { globalShortcut.unregister('Escape'); } catch (e) { /* ignore */ }
    desktopControlEscRegistered = false;
  }
  const win = desktopControlWindow;
  desktopControlWindow = null;
  if (!win || win.isDestroyed()) return;
  try {
    win.restore();
    win.focus();
  } catch (e) { /* ignore */ }
  if (notifyRenderer && !win.webContents.isDestroyed()) {
    try { win.webContents.send('desktop:control-exit'); } catch (e) { /* ignore */ }
  }
}

function setupDesktopControlIPC() {
  ipcMain.handle('desktop:control-begin', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return false;
    desktopControlWindow = win;
    if (!desktopControlEscRegistered) {
      try {
        globalShortcut.register('Escape', () => exitDesktopControl());
        desktopControlEscRegistered = globalShortcut.isRegistered('Escape');
      } catch (e) {
        desktopControlEscRegistered = false;
      }
    }
    win.minimize();
    return true;
  });
  ipcMain.handle('desktop:control-end', async (_event, notifyRenderer = true) => {
    exitDesktopControl(notifyRenderer !== false);
    return true;
  });
}

// ========== 日志输出到文件（生产模式调试用） ==========
const logDir = path.join(os.homedir(), '.aicmd');
try { if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true }); } catch (e) { /* ignore */ }
const logFile = path.join(logDir, 'electron.log');
const logStream = (() => {
  try {
    return fs.createWriteStream(logFile, { flags: 'w' });
  } catch (e) { return null; }
})();
const origLog = console.log;
const origError = console.error;
const origWarn = console.warn;
function ts() { return new Date().toISOString(); }
console.log = function(...args) {
  origLog.apply(console, args);
  if (logStream) logStream.write(`[${ts()}] LOG ${args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ')}\n`);
};
console.error = function(...args) {
  origError.apply(console, args);
  if (logStream) logStream.write(`[${ts()}] ERR ${args.map(a => typeof a === 'string' ? a : (a instanceof Error ? a.message + '\n' + a.stack : JSON.stringify(a))).join(' ')}\n`);
};
console.warn = function(...args) {
  origWarn.apply(console, args);
  if (logStream) logStream.write(`[${ts()}] WRN ${args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ')}\n`);
};
console.log(`[Electron] Log file: ${logFile}`);
console.log(`[Electron] App starting, packaged: ${app.isPackaged}, platform: ${process.platform}, arch: ${process.arch}`);
console.log(`[Electron] __dirname: ${__dirname}, cwd: ${process.cwd()}`);

// ========== 注册自定义协议（必须在 app.whenReady 之前） ==========
// 解决 file:// 协议下绝对路径（/public/xxx.js）无法加载的问题
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

// 解析命令行参数
const args = process.argv.slice(app.isPackaged ? 1 : 2);
const devUrl = args.find(a => a.startsWith('--dev-url='))?.split('=')[1];
const isDev = !!devUrl;

let mainWindow = null;

// ========== 服务实例（延迟加载） ==========
let _services = null;

function getServices() {
  if (_services) return _services;
  if (isDev) {
    console.warn('[Electron] Dev mode: services are provided by Vite dev server, IPC disabled');
    return null;
  }
  try {
    const serverPath = path.join(__dirname, '..', 'dist', 'server', 'index.js');
    console.log(`[Electron] Loading server module from: ${serverPath}`);
    console.log(`[Electron] __dirname: ${__dirname}`);
    console.log(`[Electron] File exists: ${require('fs').existsSync(serverPath)}`);
    const serverModule = require(serverPath);
    console.log(`[Electron] Server module loaded, keys: ${Object.keys(serverModule).join(', ')}`);
    _services = {
      sshService: serverModule.sshService,
      rdpService: serverModule.rdpService,
      rdpTunnelService: serverModule.rdpTunnelService,
      connectionService: serverModule.connectionService,
      rdpControlService: serverModule.rdpControlService,
      aiService: serverModule.aiService,
      monitorService: serverModule.monitorService,
    };
    // 检查各服务是否正常
    for (const [name, svc] of Object.entries(_services)) {
      console.log(`[Electron] Service '${name}': ${svc ? 'OK' : 'NULL'}`);
    }
    return _services;
  } catch (e) {
    console.error(`[Electron] Failed to load server module: ${e.message}`);
    console.error(e.stack);
    return null;
  }
}

// ========== API IPC 处理（替代渲染进程 require） ==========

function setupApiIPC() {
  ipcMain.handle('api:request', async (_event, payload) => {
    const services = getServices();
    if (!services) {
      return { ret: 500, msg: 'Services not available' };
    }
    try {
      const serverPath = path.join(__dirname, '..', 'dist', 'server', 'index.js');
      const serverModule = require(serverPath);
      const pathname = String(payload?.pathname || '');
      if (!pathname.startsWith('/api/')) {
        return { ret: 400, msg: 'Invalid API path' };
      }
      const data = await serverModule.handleRoutes(pathname, payload?.body || {});
      return { ret: 0, msg: 'success', data };
    } catch (err) {
      console.error('[IPC] API request failed:', err);
      return { ret: 500, msg: err.message || 'Internal error' };
    }
  });

  // 文件上传 IPC 处理（app:// 协议下 fetch 不可用）
  ipcMain.handle('file:upload', async (_event, payload) => {
    const services = getServices();
    if (!services) {
      return { success: false, error: 'Services not available' };
    }
    try {
      const { sessionId, fileName, fileData } = payload;
      if (!sessionId || !fileName || !fileData) {
        return { success: false, error: 'Missing sessionId, fileName, or fileData' };
      }
      console.log(`[IPC] File upload: session=${sessionId}, file=${fileName}, size=${fileData.byteLength || fileData.length}`);
      const buffer = Buffer.from(fileData);
      const bytes = await services.sshService.uploadFileViaSftp(sessionId, fileName, buffer);
      return { success: true, bytes, fileName };
    } catch (err) {
      console.error('[IPC] File upload error:', err);
      return { success: false, error: err.message };
    }
  });

  // 文件下载 IPC 处理（app:// 协议下 fetch 不可用；直接在主进程保存到用户选择路径）
  ipcMain.handle('file:download', async (_event, payload) => {
    const services = getServices();
    if (!services) {
      return { success: false, error: 'Services not available' };
    }
    try {
      const { sessionId, remotePath, fileName } = payload || {};
      if (!sessionId || !remotePath) {
        return { success: false, error: 'Missing sessionId or remotePath' };
      }
      const buffer = await services.sshService.downloadFile(sessionId, remotePath);
      const { dialog } = require('electron');
      const defaultName = fileName || path.basename(remotePath) || 'download';
      const { canceled, filePath } = await dialog.showSaveDialog({
        title: 'Save file as',
        defaultPath: path.join(os.homedir(), defaultName),
      });
      if (canceled || !filePath) {
        return { success: false, canceled: true };
      }
      fs.writeFileSync(filePath, buffer);
      return { success: true, filePath, size: buffer.length };
    } catch (err) {
      console.error('[IPC] File download error:', err);
      return { success: false, error: err.message };
    }
  });

  // 查询当前终端所在目录（Electron 模式：上传前由前端拉取，确保文件落到当前目录）
  ipcMain.handle('terminal:get-cwd', async (_event, payload) => {
    const services = getServices();
    if (!services) {
      return { cwd: '', error: 'Services not available' };
    }
    try {
      // zmodem=true 表示远端 rz 正在等待接收文件：禁止注入式探测，避免打断 rz
      // force=true 表示忽略缓存重新探测（用户手动重新检测 / 上传前兜底）
      const { sessionId, zmodem, force } = payload || {};
      if (!sessionId) {
        return { cwd: '', error: 'Missing sessionId' };
      }
      const { cwd, reliable } = await services.sshService.getSessionCwdDetailed(sessionId, {
        allowShellProbe: !zmodem,
        preferTransferProcess: !!zmodem,
        force: !!force,
      });
      return { cwd, reliable };
    } catch (err) {
      console.error('[IPC] get-cwd error:', err);
      return { cwd: '', error: err.message };
    }
  });
}

// ========== 剪贴板 IPC 处理（sandbox 模式兜底） ==========

function setupClipboardIPC() {
  const { clipboard } = require('electron');
  ipcMain.on('clipboard:write', (_event, text) => {
    clipboard.writeText(text);
  });
  ipcMain.handle('clipboard:read', () => {
    return clipboard.readText();
  });
}

// ========== 终端 IPC 处理（替代 WebSocket） ==========

// 跟踪每个窗口的 sessionId 列表（用于窗口关闭时清理）
const windowSessions = new Map();

// Electron IPC 没有 WebSocket 对象；为每个窗口构造一个稳定的适配器，
// 让 RdpControlService 可以像在 Web/WS 环境一样按 sessionId 回包。
const rdpControlAdapters = new WeakMap();
function getRdpControlAdapter(win, send) {
  let adapter = rdpControlAdapters.get(win);
  if (!adapter) {
    adapter = {
      readyState: 1,
      send(raw) { send(JSON.parse(raw)); },
      on() { /* IPC 通道生命周期由窗口关闭清理负责 */ },
    };
    rdpControlAdapters.set(win, adapter);
  }
  return adapter;
}

function setupTerminalIPC() {
  ipcMain.on('terminal:message', async (event, msg) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return;

    const send = (response) => {
      if (!win.isDestroyed()) {
        win.webContents.send('terminal:event', response);
      }
    };

    const { type, sessionId: sid, data } = msg;
    const services = getServices();
    if (!services) {
      send({ type: 'error', data: 'Services not available (dev mode - use Vite WebSocket instead)' });
      return;
    }
    const { sshService, rdpService, aiService, monitorService, rdpControlService } = services;
    const controlAdapter = getRdpControlAdapter(win, send);

    try {
      switch (type) {
        case 'create': {
          const { connectionId, cols, rows, name } = data || {};
          if (!connectionId) {
            send({ type: 'error', data: 'Missing connectionId' });
            return;
          }
          const sessionId = sid || `ssh-${Date.now()}-${Math.random().toString(36).substr(2, 8)}`;

          // 跟踪此窗口的 session
          if (!windowSessions.has(win.id)) windowSessions.set(win.id, new Set());
          windowSessions.get(win.id).add(sessionId);

          const session = await sshService.createSession(sessionId, connectionId, cols || 80, rows || 24, name, (msg) => {
            send({ type: 'conn-log', sessionId, data: msg });
          });

          // 绑定输出
          const sendOutput = (chunk) => {
            if (win.isDestroyed()) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            const hasBinary = buf.some(b => b > 127);
            if (!hasBinary) {
              try { sshService.notifyOutput(sessionId, buf.toString('utf-8')); } catch (e) { /* ignore */ }
            }
            if (hasBinary) {
              send({ type: 'terminal', sessionId, data: buf.toString('base64'), binary: true });
            } else {
              send({ type: 'terminal', sessionId, data: buf.toString('utf-8') });
            }
          };
          const sendClose = (source) => () => {
            console.log(`[IPC] ${source} closed: ${sessionId}`);
            send({ type: 'close', sessionId });
          };

          if (session.pty) {
            session.pty.onData(sendOutput);
            session.pty.onExit(sendClose('Local PTY'));
          } else if (session.childProcess) {
            session.childProcess.stdout.on('data', sendOutput);
            session.childProcess.stderr.on('data', sendOutput);
            session.childProcess.on('close', sendClose('Local shell'));
          } else if (session.stream) {
            session.stream.on('data', sendOutput);
            session.stream.on('close', sendClose('SSH stream'));
          }

          send({ type: 'status', sessionId, data: 'connected' });
          break;
        }

        case 'reconnect': {
          if (sid) {
            sshService.closeSession(sid);
          }
          // 复用 create 逻辑
          const { connectionId, cols, rows, name } = data || {};
          if (!connectionId) {
            send({ type: 'error', data: 'Missing connectionId' });
            return;
          }
          const sessionId = sid || `ssh-${Date.now()}-${Math.random().toString(36).substr(2, 8)}`;

          if (!windowSessions.has(win.id)) windowSessions.set(win.id, new Set());
          windowSessions.get(win.id).add(sessionId);

          const session = await sshService.createSession(sessionId, connectionId, cols || 80, rows || 24, name, (msg) => {
            send({ type: 'conn-log', sessionId, data: msg });
          });

          const sendOutput = (chunk) => {
            if (win.isDestroyed()) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            const hasBinary = buf.some(b => b > 127);
            if (!hasBinary) {
              try { sshService.notifyOutput(sessionId, buf.toString('utf-8')); } catch (e) { /* ignore */ }
            }
            if (hasBinary) {
              send({ type: 'terminal', sessionId, data: buf.toString('base64'), binary: true });
            } else {
              send({ type: 'terminal', sessionId, data: buf.toString('utf-8') });
            }
          };
          const sendClose = (source) => () => {
            send({ type: 'close', sessionId });
          };

          if (session.pty) {
            session.pty.onData(sendOutput);
            session.pty.onExit(sendClose('Local PTY'));
          } else if (session.childProcess) {
            session.childProcess.stdout.on('data', sendOutput);
            session.childProcess.stderr.on('data', sendOutput);
            session.childProcess.on('close', sendClose('Local shell'));
          } else if (session.stream) {
            session.stream.on('data', sendOutput);
            session.stream.on('close', sendClose('SSH stream'));
          }

          send({ type: 'status', sessionId, data: 'connected' });
          break;
        }

        case 'terminal': {
          if (sid && data) {
            if (msg.binary) {
              sshService.writeData(sid, Buffer.from(data, 'base64'));
            } else {
              sshService.writeData(sid, data);
            }
          }
          break;
        }

        case 'resize': {
          if (sid && data) {
            sshService.resize(sid, data.cols, data.rows);
          }
          break;
        }

        case 'rdp-control-register': {
          try {
            if (!rdpControlService) throw new Error('RDP control service unavailable');
            const client = rdpControlService.register(controlAdapter, data || {});
            send({ type: 'rdp-control-registered', sessionId: client.sessionId });
          } catch (err) {
            send({ type: 'error', data: err.message || 'RDP control register failed' });
          }
          break;
        }

        case 'rdp-control-result': {
          rdpControlService?.handleMessage(controlAdapter, msg);
          break;
        }

        case 'rdp-create': {
          const { connectionId, width, height } = data || {};
          if (!connectionId) {
            send({ type: 'error', data: 'Missing connectionId' });
            return;
          }
          const sessionId = sid || `rdp-${Date.now()}-${Math.random().toString(36).substr(2, 8)}`;
          if (!windowSessions.has(win.id)) windowSessions.set(win.id, new Set());
          windowSessions.get(win.id).add(sessionId);
          if (!rdpService) {
            send({ type: 'error', sessionId, data: 'RDP service unavailable' });
            return;
          }
          try {
            await rdpService.createSession(sessionId, connectionId, width || 1280, height || 800, {
              onFrame: (inst) => send({ type: 'rdp-frame', sessionId, data: inst }),
              onReady: () => send({ type: 'rdp-ready', sessionId, data: 'connected' }),
              onClose: (reason) => send({ type: 'close', sessionId, data: reason }),
              onLog: (msg) => send({ type: 'conn-log', sessionId, data: msg }),
            });
            send({ type: 'status', sessionId, data: 'connected' });
          } catch (err) {
            send({ type: 'error', sessionId, data: err.message || 'RDP 连接失败' });
          }
          break;
        }

        case 'rdp-input': {
          if (sid && data && rdpService) rdpService.sendInput(sid, data);
          break;
        }

        case 'rdp-size': {
          if (sid && data && rdpService) rdpService.resize(sid, data.width, data.height);
          break;
        }

        case 'rdp-close': {
          if (sid && rdpService) rdpService.closeSession(sid);
          break;
        }

        case 'close': {
          if (sid) {
            sshService.deleteSession(sid);
            if (rdpService) rdpService.closeSession(sid);
            const sessions = windowSessions.get(win.id);
            if (sessions) sessions.delete(sid);
          }
          break;
        }

        case 'ai-agent-run': {
          const { aiSessionId, message, context, skillId, locale, images } = data || {};
          if (!aiSessionId || !message) {
            send({ type: 'ai-agent-event', event: { type: 'error', error: 'Missing params' } });
            return;
          }
          aiService.agentRun(aiSessionId, message, context, (agentEvent) => {
            send({ type: 'ai-agent-event', sessionId: aiSessionId, event: agentEvent });
          }, skillId, locale, images).catch((err) => {
            send({ type: 'ai-agent-event', sessionId: aiSessionId, event: { type: 'error', error: err.message } });
          });
          break;
        }

        case 'ai-agent-stop': {
          const { aiSessionId: stopSid } = data || {};
          if (stopSid) {
            aiService.stopAgent(stopSid);
            rdpControlService?.cancel(stopSid);
          }
          break;
        }

        default:
          send({ type: 'error', data: `Unknown message type: ${type}` });
      }
    } catch (err) {
      console.error('[IPC] Error processing message:', err);
      send({ type: 'error', data: err.message || 'Internal error' });
    }
  });
}

// ========== 注册监控事件回调 ==========

function setupMonitorEvents() {
  const services = getServices();
  if (services?.monitorService) {
    services.monitorService.onEvent((sid, event) => {
      // 广播到所有窗口（简化处理）
      BrowserWindow.getAllWindows().forEach(win => {
        if (!win.isDestroyed()) {
          win.webContents.send('terminal:event', { type: 'monitor-event', sessionId: sid, event });
        }
      });
    });
  }
}

// ========== 窗口关闭清理 ==========

function cleanupWindow(win) {
  const sessions = windowSessions.get(win.id);
  const services = getServices();
  if (services?.rdpControlService) {
    try { services.rdpControlService.unregisterByWs(rdpControlAdapters.get(win)); } catch { /* ignore */ }
  }
  if (sessions && services) {
    sessions.forEach(sid => {
        try {
          services.monitorService.stopSessionMonitors(sid);
          // 仅关闭连接，不删除元数据（保留 sessions.json 供下次启动恢复）
          services.sshService.closeSession(sid);
          if (services.rdpService) services.rdpService.closeSession(sid);
        } catch (e) { /* ignore */ }
      });
    windowSessions.delete(win.id);
  }
}

// ========== 创建窗口 ==========

function createWindow(loadTarget) {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    show: false,
    title: 'AICmd - AI Terminal',
    icon: path.join(__dirname, '..', 'public', process.platform === 'darwin' ? 'favicon.icns' : process.platform === 'win32' ? 'favicon.ico' : 'favicon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http')) shell.openExternal(url);
    return { action: 'deny' };
  });

  if (loadTarget.startsWith('http')) {
    mainWindow.loadURL(loadTarget);
  } else if (loadTarget.startsWith('app://')) {
    mainWindow.loadURL(loadTarget);
  } else {
    mainWindow.loadFile(loadTarget);
  }

  mainWindow.on('closed', () => {
    if (mainWindow) {
      cleanupWindow(mainWindow);
      mainWindow = null;
    }
  });

  if (isDev) {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }

  // 生产模式下可通过快捷键打开 DevTools 调试
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if ((input.meta || input.control) && input.shift && input.key.toLowerCase() === 'i') {
      mainWindow.webContents.toggleDevTools();
    }
  });
}

// ========== 应用菜单 ==========

function setupMenu() {
  const isMac = process.platform === 'darwin';

  const template = [
    ...(isMac ? [{
      label: app.name,
      submenu: [
        { label: 'About AICmd', click: () => shell.openExternal('https://aigcwhere.com/opensource/aicmd') },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    }] : []),
    {
      label: 'File',
      submenu: [
        { label: 'New Connection', accelerator: 'CmdOrCtrl+N', click: () => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('menu:action', 'new-connection');
          }
        }},
        { type: 'separator' },
        { role: 'quit', label: 'Quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'Help',
      submenu: [
        { label: 'Documentation', click: () => shell.openExternal('https://github.com/fefeding/ai-cmd') },
        { label: 'Report Issue', click: () => shell.openExternal('https://github.com/fefeding/ai-cmd/issues') },
        { type: 'separator' },
        { label: 'About', click: () => shell.openExternal('https://aigcwhere.com/opensource/aicmd') },
        { type: 'separator' },
        { label: 'Check for Updates...', click: () => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('menu:action', 'check-update');
          }
        }},
      ],
    },
  ];

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}

// ========== 应用生命周期 ==========

app.whenReady().then(() => {
  // 注册 app:// 协议处理器（生产模式加载本地文件）
  protocol.handle('app', (request) => {
    const { pathname } = new URL(request.url);
    // app://local/xxx → 项目根目录/dist/xxx
    const filePath = path.join(__dirname, '..', 'dist', pathname);
    return net.fetch('file://' + filePath);
  });

  setupApiIPC();
  setupTerminalIPC();
  setupClipboardIPC();
  setupRdpProxyIPC();
  setupDesktopControlIPC();
  setupMenu();

  // 初始化服务（仅生产模式加载模块，开发模式由 Vite 提供）
  try {
    const services = getServices();
    if (services) {
      setupMonitorEvents();
      setupRdpProxyServer();
      console.log('[Electron] Services initialized (production mode)');
    } else {
      console.log('[Electron] Services skipped (dev mode - using Vite dev server)');
    }
  } catch (e) {
    console.error('[Electron] Failed to initialize services:', e.message);
  }

  let target;
  if (isDev) {
    target = devUrl;
    console.log(`[Electron] Dev mode, connecting to ${target}`);
  } else {
    target = 'app://local/view/index.html';
    console.log(`[Electron] Production mode, loading ${target}`);
  }

  createWindow(target);

  // 初始化自动更新（生产模式启用，开发模式自动禁用）
  initAutoUpdater({ isDev });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow(target);
    }
  });
});

app.on('will-quit', () => {
  if (desktopControlEscRegistered) {
    try { globalShortcut.unregister('Escape'); } catch (e) { /* ignore */ }
    desktopControlEscRegistered = false;
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
