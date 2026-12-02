/**
 * 本机桌面传输层，抹平三种宿主：
 * - VSCode 跨源 iframe：postMessage → 扩展宿主 → 共享桌面服务
 * - Electron 生产：主进程本地代理 WS（preload 提供地址）
 * - Web / Electron dev：同源 /ws/local-desktop
 *
 * 组件侧统一使用裸消息类型（capabilities/start/stop/input/frame/...），
 * VSCode 桥接在这里做前缀归一化，避免两端协议漂移。
 */
import { getVscodeParentOrigin, isFromVscodeParent, isVscodeThemeHost } from './vscode-theme';

const PROBE_MESSAGE = { type: 'supported' };

export type DesktopMessageListener = (msg: any) => void;

const BRIDGE_PREFIX = 'aicmd-desktop-';

function toBridgeType(type: string): string {
  return type.startsWith(BRIDGE_PREFIX) ? type : `${BRIDGE_PREFIX}${type}`;
}

function fromBridgeType(type: string): string {
  if (!type.startsWith(BRIDGE_PREFIX)) return type;
  return type.slice(BRIDGE_PREFIX.length).replace(/-response$/, '');
}

export async function resolveDesktopWsUrl(): Promise<string> {
  const api = (window as any).electronAPI?.api;
  if (api?.getLocalDesktopProxyUrl) {
    try {
      const url = await api.getLocalDesktopProxyUrl();
      if (url) return url;
    } catch { /* fallthrough */ }
  }
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const token = new URLSearchParams(location.search).get('token');
  return `${protocol}//${location.host}/ws/local-desktop${token ? `?token=${encodeURIComponent(token)}` : ''}`;
}

export class LocalDesktopTransport {
  private ws: WebSocket | null = null;
  private listeners = new Set<DesktopMessageListener>();
  private closed = false;
  private generation = 0;

  constructor(private readonly useBridge = isVscodeThemeHost()) {}

  get isOpen(): boolean {
    return this.useBridge || (this.ws !== null && this.ws.readyState === WebSocket.OPEN);
  }

  onMessage(cb: DesktopMessageListener): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private emit(msg: any): void {
    this.listeners.forEach((cb) => {
      try { cb(msg); } catch { /* ignore */ }
    });
  }

  async connect(): Promise<void> {
    const gen = ++this.generation;
    this.closed = false;
    if (this.useBridge) {
      window.addEventListener('message', this.onBridgeMessage);
      this.send({ type: 'capabilities' });
      return;
    }
    const url = await resolveDesktopWsUrl();
    if (gen !== this.generation || this.closed) return;
    const ws = new WebSocket(url);
    this.ws = ws;
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => {
        if (gen === this.generation) reject(new Error('本机桌面 WebSocket 连接失败'));
        else resolve();
      };
      ws.onclose = () => {
        if (gen === this.generation && !this.closed) {
          this.emit({ type: 'disconnected', message: '本机桌面连接已断开' });
        }
      };
    });
    if (gen !== this.generation || this.closed) {
      try { ws.close(); } catch { /* ignore */ }
      return;
    }
    ws.onmessage = (e: MessageEvent) => {
      let msg: any;
      try { msg = JSON.parse(String(e.data)); } catch { return; }
      this.emit(msg);
    };
  }

  private onBridgeMessage = (e: MessageEvent): void => {
    // 只接受来自宿主窗口的消息，忽略 iframe 自己发出的请求回显
    if (!isFromVscodeParent(e)) return;
    const d = e.data as any;
    if (!d || typeof d.type !== 'string' || d.type.indexOf(BRIDGE_PREFIX) !== 0) return;
    if (d.type === `${BRIDGE_PREFIX}input`) return;
    this.emit({ ...d, type: fromBridgeType(d.type) });
  };

  send(msg: any): void {
    if (this.useBridge) {
      try {
        window.parent?.postMessage(
          { ...msg, type: toBridgeType(String(msg.type)) },
          getVscodeParentOrigin()
        );
      } catch { /* ignore */ }
      return;
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  close(): void {
    this.generation++;
    this.closed = true;
    window.removeEventListener('message', this.onBridgeMessage);
    try { this.ws?.close(); } catch { /* ignore */ }
    this.ws = null;
    this.listeners.clear();
  }
}

/**
 * 探测本机桌面端点是否可用（只判断是否收到 capabilities，不要求权限已授予，
 * 否则用户没法进入页面处理授权）。适用于 Web / Electron / VSCode 三种宿主。
 */
export async function probeLocalDesktopSupport(timeoutMs = 8000): Promise<boolean> {
  const transport = new LocalDesktopTransport();
  return new Promise((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retryTimer: ReturnType<typeof setInterval> | undefined;
    const finish = (supported: boolean) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (retryTimer) clearInterval(retryTimer);
      transport.close();
      resolve(supported);
    };
    const sendProbe = () => {
      try { transport.send(PROBE_MESSAGE); } catch { /* ignore */ }
    };
    transport.onMessage((msg) => {
      if (msg?.type === 'supported') finish(!!msg.supported);
      // 兼容旧宿主：没有 supported 消息时，capabilities 仍代表端点可用
      else if (msg?.type === 'capabilities') finish(true);
    });
    timer = setTimeout(() => finish(false), timeoutMs);
    transport.connect().then(sendProbe).catch(() => finish(false));
    // 扩展宿主首次加载原生模块时，首条消息可能在父窗口尚未就绪时丢失；
    // supported 探测很轻量（不抓屏），可以安全重发直到收到响应。
    retryTimer = setInterval(sendProbe, 1000);
  });
}
