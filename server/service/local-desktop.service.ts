/**
 * 本机桌面服务：屏幕采集 + 系统级键鼠注入。
 *
 * Web 浏览器本身没有这些能力，因此无论是 Electron、本地 Node 服务还是 VSCode
 * 扩展宿主，统一在这里用 @nut-tree-fork/nut-js 实现，前端只负责显示帧和上报输入。
 *
 * 该模块按需加载原生库：未安装 / 无系统权限时 capabilities().available=false，
 * 不会影响 SSH / RDP 等既有功能。
 */
import * as zlib from 'zlib';
import { createRequire } from 'module';
import { execFile } from 'child_process';

export type LocalDesktopButton = 'left' | 'middle' | 'right';

export type LocalDesktopInput =
  | { type: 'mouseMove'; x: number; y: number }
  | { type: 'mouseMoveRelative'; dx: number; dy: number }
  | { type: 'mouseDown' | 'mouseUp'; button: LocalDesktopButton }
  | { type: 'click'; x: number; y: number; button?: LocalDesktopButton; doubleClick?: boolean }
  | { type: 'scroll'; deltaX?: number; deltaY?: number }
  | { type: 'type'; text: string }
  | { type: 'key'; key: string; modifiers?: string[] }
  | { type: 'keyDown' | 'keyUp'; code: string };

export interface LocalDesktopFrame {
  /** base64 PNG 数据（不带 data: 前缀） */
  data: string;
  width: number;
  height: number;
  at: number;
}

export interface LocalDesktopCapabilities {
  available: boolean;
  platform: string;
  arch: string;
  reason?: string;
  /** 逻辑分辨率（与前端 canvas / 输入坐标一致） */
  width: number;
  height: number;
  /** 物理分辨率（Retina 下是逻辑值的倍数） */
  physicalWidth?: number;
  physicalHeight?: number;
}

// ---- 极简 PNG 编码器：nut-js 抓到的是 RGB(A) raw，直接 zlib 压缩即可，避免引入图像依赖 ----
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function encodePng(width: number, height: number, channels: number, data: Buffer): Buffer {
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    data.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = channels === 4 ? 6 : 2; // RGBA / RGB
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 1 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// KeyboardEvent.code → nut-js Key 名。未列出的键由 type/key 路径处理。
const CODE_TO_KEY: Record<string, string> = {
  Escape: 'Escape', F1: 'F1', F2: 'F2', F3: 'F3', F4: 'F4', F5: 'F5', F6: 'F6',
  F7: 'F7', F8: 'F8', F9: 'F9', F10: 'F10', F11: 'F11', F12: 'F12',
  Backquote: 'Grave', Minus: 'Minus', Equal: 'Equal', Backspace: 'Backspace',
  Tab: 'Tab', BracketLeft: 'LeftBracket', BracketRight: 'RightBracket', Backslash: 'Backslash',
  Semicolon: 'Semicolon', Quote: 'Quote', Enter: 'Return', NumpadEnter: 'Enter',
  Comma: 'Comma', Period: 'Period', Slash: 'Slash', Space: 'Space',
  Delete: 'Delete', Insert: 'Insert', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
  ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
  ControlLeft: 'LeftControl', ControlRight: 'RightControl',
  ShiftLeft: 'LeftShift', ShiftRight: 'RightShift',
  AltLeft: 'LeftAlt', AltRight: 'RightAlt',
  MetaLeft: 'LeftCmd', MetaRight: 'RightCmd',
  CapsLock: 'CapsLock', NumLock: 'NumLock', ScrollLock: 'ScrollLock',
  IntlBackslash: 'Backslash', ContextMenu: 'Menu',
  NumpadAdd: 'Add', NumpadSubtract: 'Subtract', NumpadMultiply: 'Multiply',
  NumpadDivide: 'Divide', NumpadDecimal: 'Decimal', NumpadEqual: 'NumPadEqual',
  AudioVolumeMute: 'AudioMute', AudioVolumeDown: 'AudioVolDown', AudioVolumeUp: 'AudioVolUp',
  MediaPlayPause: 'AudioPlay', MediaStop: 'AudioStop', MediaTrackNext: 'AudioNext', MediaTrackPrevious: 'AudioPrev',
};
for (let i = 0; i <= 9; i++) CODE_TO_KEY[`Digit${i}`] = `Num${i}`;
for (let i = 0; i <= 9; i++) CODE_TO_KEY[`Numpad${i}`] = `NumPad${i}`;
for (const ch of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') CODE_TO_KEY[`Key${ch}`] = ch;

export class LocalDesktopService {
  private nut: any;
  private initError = '';
  private subscribers = new Set<(frame: LocalDesktopFrame) => void>();
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private fps = 10;
  private permissionStatus: { screen: string; accessibility: string } | null = null;
  private permissionCheckedAt = 0;
  /** 最近一次抓屏得到的逻辑分辨率，用于裁剪相对移动，避免光标跑出屏幕 */
  private screenWidth = 0;
  private screenHeight = 0;

  /**
   * macOS 权限状态只查询、不主动 ask；未授权时绝不调用 screen.grab()，
   * 否则每次连接/每帧都会触发系统授权弹窗。
   */
  private macPermissions(): { screen: string; accessibility: string } | null {
    if (process.platform !== 'darwin') return null;
    const now = Date.now();
    if (this.permissionStatus && now - this.permissionCheckedAt < 1000) return this.permissionStatus;
    try {
      const requireFromNut = createRequire(require.resolve('@nut-tree-fork/nut-js'));
      const permissions = requireFromNut('@nut-tree-fork/node-mac-permissions');
      this.permissionStatus = {
        screen: String(permissions.getAuthStatus('screen') || 'not determined'),
        accessibility: String(permissions.getAuthStatus('accessibility') || 'not determined'),
      };
    } catch {
      // 权限模块不可用时退回原行为，避免误判为已授权
      this.permissionStatus = null;
    }
    this.permissionCheckedAt = now;
    return this.permissionStatus;
  }

  private isRootProcess(): boolean {
    return typeof process.getuid === 'function' && process.getuid() === 0;
  }

  private permissionFailureReason(): string | null {
    if (process.platform === 'darwin' && this.isRootProcess()) {
      return '检测到以 sudo/root 启动本机桌面服务；macOS 屏幕录制授权在 root 进程下无法稳定生效，请用普通用户重新运行 npm run dev，并在系统设置中授权 CodeBuddy CN / 终端。';
    }
    const p = this.macPermissions();
    if (!p) return null;
    const missing: string[] = [];
    if (p.screen !== 'authorized') missing.push('屏幕录制');
    if (p.accessibility !== 'authorized') missing.push('辅助功能');
    if (!missing.length) return null;
    return `请先在「系统设置 → 隐私与安全性」中授予「${missing.join('」和「')}」权限，然后重开本机桌面；服务不会再向系统弹窗，请手动完成授权。`;
  }

  /** 只打开系统设置面板，不调用 askFor*Access，避免 macOS 弹窗堆叠 */
  private openPermissionSettings(reason: string | null): void {
    if (process.platform !== 'darwin' || !reason || this.isRootProcess()) return;
    const p = this.macPermissions();
    if (!p) return;
    const pane = p.screen !== 'authorized'
      ? 'Privacy_ScreenCapture'
      : p.accessibility !== 'authorized'
        ? 'Privacy_Accessibility'
        : null;
    if (!pane) return;
    try {
      execFile('open', [`x-apple.systempreferences:com.apple.preference.security?${pane}`], () => {});
    } catch { /* 系统设置打开失败时仍保留文字指引 */ }
  }

  /** 供 UI 手动触发：只读取状态并打开对应系统设置，不触发系统授权弹窗 */
  async requestPermissions(): Promise<{ screen: string; accessibility: string; requested: string[]; reason: string | null }> {
    this.permissionStatus = null;
    this.permissionCheckedAt = 0;
    const p = this.macPermissions();
    const reason = this.permissionFailureReason();
    this.openPermissionSettings(reason);
    return {
      screen: p?.screen || 'authorized',
      accessibility: p?.accessibility || 'authorized',
      requested: [],
      reason,
    };
  }

  private ensure(): boolean {
    if (this.nut) return true;
    if (this.initError) return false;
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      this.nut = require('@nut-tree-fork/nut-js');
      return true;
    } catch (err: any) {
      this.initError = err?.message || String(err);
      return false;
    }
  }

  async capabilities(): Promise<LocalDesktopCapabilities> {
    return this.getSize();
  }

  subscribe(cb: (frame: LocalDesktopFrame) => void): () => void {
    this.subscribers.add(cb);
    return () => this.subscribers.delete(cb);
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  /**
   * 仅判断本机桌面模块是否可用；不抓屏、不查权限，供 UI 工具栏快速探测。
   * 权限未授予时仍返回 supported=true，让用户可以进入页面按指引授权。
   */
  supported(): { supported: boolean; reason?: string } {
    if (!this.ensure()) {
      return { supported: false, reason: `桌面自动化模块不可用：${this.initError}` };
    }
    return { supported: true };
  }

  async startCapture(fps = 10): Promise<LocalDesktopCapabilities> {
    const cap = await this.getSize();
    if (!cap.available) return cap;
    const next = Math.max(1, Math.min(30, Number(fps) || 10));
    if (this.timer && next !== this.fps) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.fps = next;
    if (!this.timer) {
      this.timer = setInterval(() => { void this.broadcast(); }, 1000 / this.fps);
      this.timer.unref?.();
    }
    return cap;
  }

  stopCapture(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async getSize(): Promise<LocalDesktopCapabilities> {
    if (!this.ensure()) {
      return {
        available: false, platform: process.platform, arch: process.arch,
        width: 0, height: 0, reason: `桌面自动化模块不可用：${this.initError}`,
      };
    }
    const permissionReason = this.permissionFailureReason();
    if (permissionReason) {
      return {
        available: false, platform: process.platform, arch: process.arch,
        width: 0, height: 0, reason: permissionReason,
      };
    }
    try {
      // nut-js 的 screen.width/height 是物理像素；用一次抓图拿 pixelDensity，
      // 对前端返回逻辑分辨率，和 captureFrame / 输入坐标保持一致。
      const image = await this.nut.screen.grab();
      const densityX = image.pixelDensity?.scaleX || 1;
      const densityY = image.pixelDensity?.scaleY || 1;
      const physicalWidth = image.width;
      const physicalHeight = image.height;
      this.screenWidth = Math.max(1, Math.round(physicalWidth / densityX));
      this.screenHeight = Math.max(1, Math.round(physicalHeight / densityY));
      return {
        available: true, platform: process.platform, arch: process.arch,
        width: this.screenWidth,
        height: this.screenHeight,
        physicalWidth, physicalHeight,
      };
    } catch (err: any) {
      return {
        available: false, platform: process.platform, arch: process.arch,
        width: 0, height: 0,
        reason: err?.message || String(err),
      };
    }
  }

  async captureFrame(): Promise<LocalDesktopFrame | null> {
    if (this.busy || !this.ensure() || this.permissionFailureReason()) return null;
    this.busy = true;
    try {
      const grabbed = await this.nut.screen.grab();
      // nut-js 默认抓到 BGR，PNG 需要 RGB
      const image = grabbed.colorMode === 0 ? await grabbed.toRGB() : grabbed;
      const channels = image.channels || 3;
      // Retina 抓到的是物理像素，降采样回逻辑分辨率，避免每帧数 MB
      const density = image.pixelDensity?.scaleX || 1;
      const scale = density > 1 ? 1 / density : 1;
      const width = Math.max(1, Math.round(image.width * scale));
      const height = Math.max(1, Math.round(image.height * scale));
      this.screenWidth = width;
      this.screenHeight = height;
      let data = image.data;
      if (width !== image.width || height !== image.height) {
        const out = Buffer.alloc(width * height * channels);
        for (let y = 0; y < height; y++) {
          const srcY = Math.min(image.height - 1, Math.floor(y / scale));
          for (let x = 0; x < width; x++) {
            const srcX = Math.min(image.width - 1, Math.floor(x / scale));
            const src = (srcY * image.width + srcX) * channels;
            const dst = (y * width + x) * channels;
            image.data.copy(out, dst, src, src + channels);
          }
        }
        data = out;
      }
      const png = encodePng(width, height, channels, data);
      const frame: LocalDesktopFrame = {
        data: png.toString('base64'), width, height, at: Date.now(),
      };
      this.subscribers.forEach((cb) => {
        try { cb(frame); } catch { /* ignore slow subscriber */ }
      });
      return frame;
    } finally {
      this.busy = false;
    }
  }

  private async broadcast(): Promise<void> {
    if (!this.subscribers.size) return;
    await this.captureFrame();
  }

  async applyInput(input: LocalDesktopInput): Promise<void> {
    if (!this.ensure()) throw new Error(this.initError || '桌面自动化模块不可用');
    const permissionReason = this.permissionFailureReason();
    if (permissionReason) throw new Error(permissionReason);
    const { mouse, keyboard, Key, Button } = this.nut;
    const button = (name: LocalDesktopButton = 'left') =>
      name === 'right' ? Button.RIGHT : name === 'middle' ? Button.MIDDLE : Button.LEFT;

    switch (input.type) {
      case 'mouseMove':
        await mouse.setPosition({ x: Math.round(input.x), y: Math.round(input.y) });
        break;
      case 'mouseMoveRelative': {
        const pos = await mouse.getPosition();
        const clamp = (value: number, max: number) => Math.max(0, Math.min(max > 0 ? max - 1 : Number.MAX_SAFE_INTEGER, value));
        const x = clamp(Math.round(pos.x + (Number(input.dx) || 0)), this.screenWidth);
        const y = clamp(Math.round(pos.y + (Number(input.dy) || 0)), this.screenHeight);
        await mouse.setPosition({ x, y });
        break;
      }
      case 'mouseDown':
        await mouse.pressButton(button(input.button));
        break;
      case 'mouseUp':
        await mouse.releaseButton(button(input.button));
        break;
      case 'click': {
        await mouse.setPosition({ x: Math.round(input.x), y: Math.round(input.y) });
        if (input.doubleClick) await mouse.doubleClick(button(input.button));
        else await mouse.click(button(input.button));
        break;
      }
      case 'scroll': {
        const dy = Number(input.deltaY) || 0;
        const dx = Number(input.deltaX) || 0;
        const amount = Math.max(1, Math.min(20, Math.round(Math.abs(dy || dx) / 100) || 1));
        if (dy > 0) await mouse.scrollDown(amount);
        else if (dy < 0) await mouse.scrollUp(amount);
        else if (dx > 0) await mouse.scrollRight(amount);
        else await mouse.scrollLeft(amount);
        break;
      }
      case 'type':
        await keyboard.type(String(input.text || ''));
        break;
      case 'key': {
        const metaKey = process.platform === 'darwin' ? Key.LeftCmd : (process.platform === 'win32' ? Key.LeftWin : Key.LeftMeta);
        const mods = (input.modifiers || []).map((m) => String(m).toLowerCase());
        const modKeys = mods.map((m) => {
          if (m === 'ctrl' || m === 'control') return Key.LeftControl;
          if (m === 'shift') return Key.LeftShift;
          if (m === 'alt') return Key.LeftAlt;
          if (m === 'meta' || m === 'cmd' || m === 'win') return metaKey;
          return undefined;
        }).filter((k) => k !== undefined) as number[];
        let key = this.toKey(input.key);
        // 单字符直接走 type，避免 AI 传 'c' 时查不到 Key.C
        if (key === undefined && String(input.key).length === 1) {
          await keyboard.type(String(input.key));
          return;
        }
        if (key === undefined) throw new Error(`不支持的按键：${input.key}`);
        try {
          if (modKeys.length) await keyboard.pressKey(...modKeys, key);
          else await keyboard.pressKey(key);
        } finally {
          // pressKey 中途失败也要释放修饰键，避免系统卡键
          try {
            if (modKeys.length) await keyboard.releaseKey(key, ...modKeys.slice().reverse());
            else await keyboard.releaseKey(key);
          } catch { /* ignore */ }
        }
        break;
      }
      case 'keyDown':
      case 'keyUp': {
        const key = this.toKey(input.code);
        if (key === undefined) throw new Error(`不支持的按键：${input.code}`);
        if (input.type === 'keyDown') await keyboard.pressKey(key);
        else await keyboard.releaseKey(key);
        break;
      }
    }
  }

  private toKey(name: string): any {
    const key = this.nut.Key as Record<string, number>;
    let mapped = CODE_TO_KEY[String(name || '')] || String(name || '');
    if (process.platform !== 'darwin') {
      if (mapped === 'LeftCmd') mapped = process.platform === 'win32' ? 'LeftWin' : 'LeftMeta';
      if (mapped === 'RightCmd') mapped = process.platform === 'win32' ? 'RightWin' : 'RightMeta';
    }
    return key[mapped];
  }
}

/** 进程级单例：Node 服务 / Electron 主进程 / VSCode 扩展宿主各自独立持有 */
export const localDesktopService = new LocalDesktopService();
