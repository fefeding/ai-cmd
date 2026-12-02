/**
 * @file Electron 预加载脚本
 * @description 通过 contextBridge 向渲染进程暴露最小 IPC 通信接口
 */

const { contextBridge, ipcRenderer } = require('electron');

// 终端 IPC 通道（替代 WebSocket）
const terminalIPC = {
  /** 发送消息到主进程（等效 ws.send） */
  send(message) {
    ipcRenderer.send('terminal:message', message);
  },
  /** 监听主进程消息（等效 ws.onmessage） */
  onMessage(callback) {
    const handler = (_event, msg) => callback(msg);
    ipcRenderer.on('terminal:event', handler);
    return () => ipcRenderer.removeListener('terminal:event', handler);
  },
};

// 自动更新 API
const updater = {
  /** 手动检查更新 */
  checkForUpdates() {
    return ipcRenderer.invoke('update:check');
  },
  /** 获取当前更新状态 */
  getStatus() {
    return ipcRenderer.invoke('update:status');
  },
  /** 安装更新并重启 */
  install() {
    return ipcRenderer.invoke('update:install');
  },
  /** 监听更新事件（available, progress, downloaded, error） */
  onEvent(callback) {
    const handler = (_event, msg) => callback(msg);
    ipcRenderer.on('update:event', handler);
    return () => ipcRenderer.removeListener('update:event', handler);
  },
  /** 监听菜单操作（如 check-update） */
  onMenuAction(callback) {
    const handler = (_event, action) => callback(action);
    ipcRenderer.on('menu:action', handler);
    return () => ipcRenderer.removeListener('menu:action', handler);
  },
};

const api = {
  request(pathname, body) {
    return ipcRenderer.invoke('api:request', { pathname, body });
  },
  /**
   * 文件上传（app:// 协议下 fetch 不可用，通过 IPC 上传到主进程）
   * @param {string} sessionId
   * @param {string} fileName
   * @param {ArrayBuffer|Uint8Array} fileData
   */
  uploadFile(sessionId, fileName, fileData) {
    return ipcRenderer.invoke('file:upload', { sessionId, fileName, fileData });
  },
  getCwd(sessionId, zmodem, force) {
    return ipcRenderer.invoke('terminal:get-cwd', { sessionId, zmodem, force });
  },
  downloadFile(sessionId, remotePath, fileName) {
    return ipcRenderer.invoke('file:download', { sessionId, remotePath, fileName });
  },
  /** 获取 IronRDP-WASM 客户端要连接的本地 RDCleanPath 代理地址 */
  getRdpProxyUrl(connectionId) {
    return ipcRenderer.invoke('rdp:proxyUrl', connectionId);
  },
  /** 获取本机桌面帧/输入的本地代理地址 */
  getLocalDesktopProxyUrl() {
    return ipcRenderer.invoke('desktop:proxyUrl');
  },
  /** 进入本机桌面控制模式：最小化窗口并注册全局 Esc 恢复 */
  beginLocalDesktopControl() {
    return ipcRenderer.invoke('desktop:control-begin');
  },
  /** 退出本机桌面控制模式：恢复窗口并释放全局 Esc */
  endLocalDesktopControl(notifyRenderer = true) {
    return ipcRenderer.invoke('desktop:control-end', notifyRenderer);
  },
  /** 监听主进程通过全局 Esc 触发的控制退出 */
  onLocalDesktopControlExit(callback) {
    const handler = () => callback();
    ipcRenderer.on('desktop:control-exit', handler);
    return () => ipcRenderer.removeListener('desktop:control-exit', handler);
  },
  /** 获取 Android (adb) 帧/输入/ shell 的本地代理地址 */
  getAdbProxyUrl(connectionId) {
    return ipcRenderer.invoke('adb:proxyUrl', connectionId);
  },
};

// 剪贴板操作
// sandbox 模式下 clipboard 模块不可用，全部通过 IPC 委托主进程操作
const clip = {
  writeText(text) {
    ipcRenderer.send('clipboard:write', text);
  },
  readText() {
    // 同步读取在 sandbox 下不可用，返回空，粘贴走 readTextAsync
    return '';
  },
  /** 异步读取剪贴板（通过 IPC） */
  async readTextAsync() {
    return ipcRenderer.invoke('clipboard:read');
  },
};

contextBridge.exposeInMainWorld('electronAPI', {
  isElectron: true,
  isPackaged: !process.env.ELECTRON_DEV,
  platform: process.platform,
  api,
  clipboard: clip,
  terminalIPC,
  updater,
});
