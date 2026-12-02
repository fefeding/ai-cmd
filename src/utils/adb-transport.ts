/**
 * Android 设备（adb）传输层：帧推送 + 触控输入 + shell 请求。
 *
 * - Electron 生产：主进程本地代理 WS（preload 提供地址）
 * - Web / VSCode iframe / Electron dev：同源 /ws/android
 */
export type AdbMessageListener = (msg: any) => void;

export async function resolveAdbWsUrl(connectionId?: string): Promise<string> {
  const api = (window as any).electronAPI?.api;
  if (api?.getAdbProxyUrl) {
    try {
      const url = await api.getAdbProxyUrl(connectionId);
      if (url) return url;
    } catch { /* fallthrough */ }
  }
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const params = new URLSearchParams();
  if (connectionId) params.set('connectionId', connectionId);
  const token = new URLSearchParams(location.search).get('token');
  if (token) params.set('token', token);
  const query = params.toString();
  return `${protocol}//${location.host}/ws/android${query ? `?${query}` : ''}`;
}

export class AdbTransport {
  private ws: WebSocket | null = null;
  private listeners = new Set<AdbMessageListener>();
  private closed = false;
  private seq = 0;
  private pendingShell = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();

  constructor(private readonly connectionId?: string) {}

  onMessage(cb: AdbMessageListener): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private emit(msg: any): void {
    this.listeners.forEach((cb) => {
      try { cb(msg); } catch { /* ignore */ }
    });
  }

  async connect(): Promise<void> {
    const url = await resolveAdbWsUrl(this.connectionId);
    const ws = new WebSocket(url);
    this.ws = ws;
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error('Android 设备 WebSocket 连接失败'));
      ws.onclose = () => {
        if (!this.closed) this.emit({ type: 'error', message: 'Android 设备连接已断开' });
      };
    });
    ws.onmessage = (e: MessageEvent) => {
      let msg: any;
      try { msg = JSON.parse(String(e.data)); } catch { return; }
      if (msg?.type === 'shell-result' && typeof msg.id === 'string') {
        const pending = this.pendingShell.get(msg.id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingShell.delete(msg.id);
          if (msg.ok) pending.resolve(msg.output || '');
          else pending.reject(new Error(String(msg.error || 'adb shell failed')));
        }
      }
      this.emit(msg);
    };
  }

  send(msg: any): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  shell(command: string, timeoutMs = 15000): Promise<string> {
    const id = `as-${++this.seq}`;
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingShell.delete(id);
        reject(new Error('adb shell 超时'));
      }, Math.max(1000, timeoutMs));
      this.pendingShell.set(id, { resolve, reject, timer });
      this.send({ type: 'shell', id, command, timeoutMs });
    });
  }

  close(): void {
    this.closed = true;
    try { this.ws?.close(); } catch { /* ignore */ }
    this.ws = null;
    for (const pending of this.pendingShell.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Android 设备连接已关闭'));
    }
    this.pendingShell.clear();
    this.listeners.clear();
  }
}
