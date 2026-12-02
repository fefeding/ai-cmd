/**
 * /ws/local-desktop 的共用实现，供 Node 服务、Vite dev、Electron 主进程复用。
 *
 * 安全约束：默认只允许 loopback 连接、必须显式 enable；同源页面无需 token，
 * 跨源/远程必须携带 token（query 或 x-aicmd-token，刻意不接受 cookie，
 * 避免恶意网页借 cookie 握手）并校验 Origin。远程部署必须显式 allowRemote 且带 token 才开放。
 */
import type { IncomingMessage } from 'http';
import type { Duplex } from 'stream';
import * as WS from 'ws';
import {
  localDesktopService,
  type LocalDesktopInput,
} from '../service/local-desktop.service';
import { extractTokenFromHeaders, isAllowedOrigin, isValidToken, requiresToken } from './security';

export interface LocalDesktopWsOptions {
  enabled: boolean;
  allowRemote?: boolean;
  /** 宿主自定义 token（Electron 本地代理），与全局 access token 二选一 */
  customToken?: string;
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const MAX_BUFFERED = 8 * 1024 * 1024;
/** 系统级输入不能无节制注入：串行队列 + 最小间隔，避免恶意客户端淹没宿主 */
const MIN_INPUT_INTERVAL_MS = 15;
const MAX_QUEUED_INPUTS = 200;

export function isLoopbackAddress(addr?: string): boolean {
  if (!addr) return false;
  return LOOPBACK.has(addr) || addr.startsWith('127.');
}

/** 反向代理会让 remoteAddress 变成 loopback；此时未经 allowRemote 一律拒绝 */
function hasForwardedFor(req: IncomingMessage): boolean {
  const value = req.headers['x-forwarded-for'];
  return Array.isArray(value) ? value.length > 0 : !!value;
}

/** 输入消息的最小结构校验，避免畸形数据进入系统级注入 */
function validateInput(input: any): LocalDesktopInput {
  if (!input || typeof input !== 'object') throw new Error('invalid input');
  const num = (v: any) => {
    const n = Number(v);
    if (!Number.isFinite(n)) throw new Error('invalid coordinate');
    return Math.max(-100000, Math.min(100000, Math.round(n)));
  };
  switch (input.type) {
    case 'mouseMove':
    case 'click':
      return { ...input, x: num(input.x), y: num(input.y) };
    case 'mouseMoveRelative':
      return { type: 'mouseMoveRelative', dx: num(input.dx || 0), dy: num(input.dy || 0) };
    case 'mouseDown':
    case 'mouseUp':
      if (!['left', 'middle', 'right'].includes(input.button)) throw new Error('invalid button');
      return input as LocalDesktopInput;
    case 'scroll':
      return { type: 'scroll', deltaX: num(input.deltaX || 0), deltaY: num(input.deltaY || 0) };
    case 'type':
      if (typeof input.text !== 'string' || input.text.length > 4096) throw new Error('invalid text');
      return { type: 'type', text: input.text };
    case 'key':
      if (typeof input.key !== 'string' || input.key.length > 32) throw new Error('invalid key');
      if (input.modifiers !== undefined && (
        !Array.isArray(input.modifiers) || input.modifiers.length > 4 ||
        input.modifiers.some((m: any) => typeof m !== 'string' || m.length > 16)
      )) throw new Error('invalid modifiers');
      return input as LocalDesktopInput;
    case 'keyDown':
    case 'keyUp':
      if (typeof input.code !== 'string' || input.code.length > 32) throw new Error('invalid key code');
      return input as LocalDesktopInput;
    default:
      throw new Error(`unsupported input type: ${String(input.type)}`);
  }
}

export function createLocalDesktopWs(options: LocalDesktopWsOptions) {
  const wss = new WS.WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
  const send = (ws: WS.WebSocket, msg: object) => {
    if (ws.readyState !== WS.WebSocket.OPEN) return;
    // 帧可丢弃，控制消息尽力发送，避免慢客户端无限堆积内存
    if ((msg as any).type === 'frame' && ws.bufferedAmount > MAX_BUFFERED) return;
    try {
      ws.send(JSON.stringify(msg), (err?: Error) => {
        if (err) { try { ws.close(); } catch { /* ignore */ } }
      });
    } catch { /* ignore */ }
  };

  wss.on('connection', (ws: WS.WebSocket) => {
    let unsubscribe: (() => void) | undefined;
    let stopped = false;
    let inputBusy: Promise<void> = Promise.resolve();
    let lastInputAt = 0;
    let queuedInputs = 0;

    const ensureSubscribed = () => {
      if (unsubscribe || ws.readyState !== WS.WebSocket.OPEN) return;
      unsubscribe = localDesktopService.subscribe((frame) => {
        send(ws, { type: 'frame', ...frame });
      });
    };

    // 先注册消息处理：权限未就绪时也要能处理 request-permissions，
    // 不能因为初始 capabilities=false 直接关闭连接，否则 UI 的手动授权按钮无法工作。
    ws.on('message', (raw: WS.RawData) => {
      let msg: any;
      try { msg = JSON.parse(String(raw)); } catch { return; }
      inputBusy = inputBusy.then(async () => {
        try {
          switch (msg?.type) {
            case 'supported': {
              // 轻量探测：不抓屏、不查权限，权限未就绪时也让工具栏显示入口
              send(ws, { type: 'supported', ...localDesktopService.supported() });
              break;
            }
            case 'start': {
              const result = await localDesktopService.startCapture(Number(msg.fps) || 10);
              if (!result.available) {
                send(ws, { type: 'error', message: result.reason || '本机桌面不可用' });
                break;
              }
              ensureSubscribed();
              stopped = false;
              send(ws, { type: 'started', ...result });
              break;
            }
            case 'stop': {
              stopped = true;
              unsubscribe?.();
              unsubscribe = undefined;
              if (!localDesktopService.subscriberCount) localDesktopService.stopCapture();
              send(ws, { type: 'stopped' });
              break;
            }
            case 'request-permissions': {
              const result = await localDesktopService.requestPermissions();
              send(ws, { type: 'permissions', ...result });
              break;
            }
            case 'screenshot': {
              const frame = await localDesktopService.captureFrame();
              if (!frame) send(ws, { type: 'error', message: '正在抓屏，请稍后重试' });
              else send(ws, { type: 'screenshot', data: frame.data, width: frame.width, height: frame.height });
              break;
            }
            case 'input': {
              if (stopped) throw new Error('capture stopped');
              const input = validateInput(msg.input);
              if (queuedInputs >= MAX_QUEUED_INPUTS) {
                send(ws, { type: 'error', message: '输入队列已满' });
                break;
              }
              queuedInputs++;
              const now = Date.now();
              const wait = Math.max(0, lastInputAt + MIN_INPUT_INTERVAL_MS - now);
              lastInputAt = Math.max(now, lastInputAt) + MIN_INPUT_INTERVAL_MS;
              if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
              try {
                await localDesktopService.applyInput(input);
              } finally {
                queuedInputs--;
              }
              break;
            }
            default:
              send(ws, { type: 'error', message: `未知消息：${String(msg?.type)}` });
          }
        } catch (err: any) {
          send(ws, { type: 'error', message: err?.message || String(err) });
        }
      });
    });
    ws.on('error', () => { unsubscribe?.(); });
    ws.on('close', () => {
      unsubscribe?.();
      unsubscribe = undefined;
      if (!localDesktopService.subscriberCount) localDesktopService.stopCapture();
    });

    void (async () => {
      const cap = await localDesktopService.capabilities();
      if (ws.readyState !== WS.WebSocket.OPEN) return;
      send(ws, { type: 'capabilities', ...cap });
      if (!cap.available) {
        send(ws, { type: 'error', message: cap.reason || '本机桌面不可用' });
        // 保持连接，让 UI 能触发 request-permissions 并在授权成功后重新 start
        return;
      }
      ensureSubscribed();
    })();
  });

  return {
    wss,
    /** 返回 true 表示已接管该 upgrade 请求 */
    handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
      let url: URL;
      try {
        url = new URL(req.url || '', `http://${req.headers.host || 'localhost'}`);
      } catch {
        socket.destroy();
        return true;
      }
      if (url.pathname !== '/ws/local-desktop') return false;
      const token = url.searchParams.get('token') || extractTokenFromHeaders(req.headers);
      // 与终端 WS 一致：同源请求无需 token；跨源/远程必须带有效 token。
      // Electron 本地代理使用一次性 customToken，仍然无条件校验。
      const tokenOk = options.customToken
        ? !!token && token === options.customToken
        : !requiresToken(req.headers.origin, req.headers.host) || (!!token && isValidToken(token));
      const denied = !options.enabled
        || !isAllowedOrigin(req.headers.origin, req.headers.host)
        || !tokenOk
        || (!options.allowRemote && (
          !isLoopbackAddress(req.socket.remoteAddress) || hasForwardedFor(req)
        ));
      if (denied) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return true;
      }
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
      return true;
    },
  };
}
