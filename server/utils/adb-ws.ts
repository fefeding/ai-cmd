/**
 * /ws/android 的共用实现，供 Node 服务、Vite dev、Electron 主进程复用。
 *
 * 协议沿用 local-desktop 的帧契约（capabilities / start / stop / frame /
 * screenshot / input），额外增加 shell 请求-响应对，供 adb_shell 工具使用。
 * 安全约束：默认只允许 loopback；origin/token 校验与 /ws/rdp 一致；
 * adb 路径只接受服务端连接配置，绝不读取客户端 URL 参数。
 */
import type { IncomingMessage } from 'http';
import type { Duplex } from 'stream';
import { randomUUID } from 'crypto';
import * as WS from 'ws';
import { getAdbService, type AdbInput } from '../service/adb.service';
import { isAllowedOrigin, isValidToken, extractTokenFromHeaders, requiresToken } from './security';

export interface AdbWsOptions {
  enabled: boolean;
  allowRemote?: boolean;
  /** 根据 connectionId 读取连接配置，解析设备序列号与 adb 路径（可异步） */
  resolveConnection?: (connectionId: string) => any | undefined | Promise<any | undefined>;
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function isLoopbackAddress(addr?: string): boolean {
  if (!addr) return false;
  return LOOPBACK.has(addr) || addr.startsWith('127.');
}

export function createAdbWs(options: AdbWsOptions) {
  const wss = new WS.WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
  const send = (ws: WS.WebSocket, msg: object) => {
    if (ws.readyState === WS.WebSocket.OPEN) ws.send(JSON.stringify(msg));
  };

  wss.on('connection', (ws: WS.WebSocket, req: IncomingMessage) => {
    void (async () => {
      let connectionId = '';
      try {
        const url = new URL(req.url || '', `http://${req.headers.host || 'localhost'}`);
        // 匿名客户端使用独立 id，避免多个标签页共用同一台设备的帧流与序列号
        connectionId = url.searchParams.get('connectionId') || `ephemeral-${randomUUID()}`;
      } catch {
        ws.close(1008, 'Bad request');
        return;
      }
      const conn = await options.resolveConnection?.(connectionId);
      const device = String(conn?.options?.adb?.device || conn?.host || '').trim();
      const adbPath = String(conn?.options?.adb?.adbPath || '').trim() || undefined;

      const service = getAdbService(connectionId, { device, adbPath });
      const cap = await service.capabilities();
      send(ws, { type: 'capabilities', ...cap });
      if (!cap.available) {
        send(ws, { type: 'error', message: cap.reason || 'Android 设备不可用' });
        ws.close();
        return;
      }

      const unsubscribe = service.subscribe((frame) => send(ws, { type: 'frame', ...frame }));

      ws.on('message', (raw: WS.RawData) => {
        let msg: any;
        try { msg = JSON.parse(String(raw)); } catch { return; }
        void (async () => {
          try {
            switch (msg?.type) {
              case 'start': {
                const result = await service.startCapture(Number(msg.fps) || 8);
                send(ws, { type: 'started', ...result });
                break;
              }
              case 'stop':
                service.stopCapture();
                send(ws, { type: 'stopped' });
                break;
              case 'screenshot': {
                const frame = await service.captureFrame();
                send(ws, { type: 'screenshot', data: frame?.data, width: frame?.width, height: frame?.height });
                break;
              }
              case 'input':
                await service.applyInput(msg.input as AdbInput);
                break;
              case 'shell': {
                const id = String(msg.id || '');
                try {
                  const output = await service.shell(String(msg.command || ''), Number(msg.timeoutMs) || 15000);
                  send(ws, { type: 'shell-result', id, ok: true, output });
                } catch (err: any) {
                  send(ws, { type: 'shell-result', id, ok: false, error: err?.message || String(err) });
                }
                break;
              }
              default:
                send(ws, { type: 'error', message: `未知消息：${String(msg?.type)}` });
            }
          } catch (err: any) {
            send(ws, { type: 'error', message: err?.message || String(err) });
          }
        })();
      });

      ws.on('close', () => {
        unsubscribe();
        if (!service.subscriberCount) service.stopCapture();
      });
    })();
  });

  return {
    wss,
    /** 返回 true 表示已接管该 upgrade 请求 */
    handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
      let pathname = '';
      let token: string | undefined;
      try {
        const url = new URL(req.url || '', `http://${req.headers.host || 'localhost'}`);
        pathname = url.pathname;
        token = url.searchParams.get('token') || undefined;
      } catch {
        socket.destroy();
        return true;
      }
      if (pathname !== '/ws/android') return false;
      if (!options.enabled || (!options.allowRemote && !isLoopbackAddress(req.socket.remoteAddress))) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return true;
      }
      // 与 /ws/rdp 完全一致的 origin/token 规则；shell 是任意命令执行，不能只靠 loopback 裸奔
      if (!isAllowedOrigin(req.headers.origin, req.headers.host)
        || (requiresToken(req.headers.origin, req.headers.host)
          && !isValidToken(token || extractTokenFromHeaders(req.headers)))) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return true;
      }
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
      return true;
    },
  };
}
