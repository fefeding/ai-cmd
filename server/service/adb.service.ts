/**
 * Android 设备服务：通过本机 adb CLI 抓屏、注入触控/按键、执行 shell 命令。
 *
 * 设计取舍：
 * - 不引入 adbkit/scrcpy 等原生依赖，直接调用系统 `adb`（Android SDK platform-tools）。
 *   用户已安装 adb 即可用；路径可用连接选项或 AICMD_ADB_PATH 覆盖。
 * - 帧协议与 local-desktop.service.ts 保持一致：base64 PNG + width/height/at，
 *   前端因此能复用同一套 canvas 渲染逻辑。
 * - 截图走 `adb exec-out screencap -p`，无需 root、无需在手机上安装 App。
 *   这是逐帧轮询而非 H.264 流，适合 AI Agent 的「看一眼再操作」节奏；
 *   默认 8fps，可用连接选项 fps 调整。
 */

import { spawn, spawnSync } from 'child_process';

export type AdbInput =
  | { type: 'tap'; x: number; y: number }
  | { type: 'swipe'; fromX: number; fromY: number; toX: number; toY: number; duration?: number }
  | { type: 'text'; text: string }
  | { type: 'key'; key: string }
  | { type: 'shell'; command: string };

export interface AdbFrame {
  /** base64 PNG 数据（不带 data: 前缀） */
  data: string;
  width: number;
  height: number;
  at: number;
}

export interface AdbCapabilities {
  available: boolean;
  reason?: string;
  adbPath: string;
  device: string;
  devices: string[];
  width: number;
  height: number;
}

export interface AdbServiceOptions {
  /** adb 可执行文件路径；默认环境变量 AICMD_ADB_PATH 或 PATH 中的 adb */
  adbPath?: string;
  /** 设备序列号；为空时自动选择第一台在线设备 */
  device?: string;
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
/** Windows 旧版 adb 在签名的 LF 前多插一个 CR 时的形态 */
const BAD_PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 13, 10, 26, 10]);
const DEFAULT_CAPTURE_TIMEOUT = 8000;
const MAX_CAPTURE_BYTES = 24 * 1024 * 1024;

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

function ihdrCrcValid(buf: Buffer): boolean {
  if (buf.length < 33 || buf.readUInt32BE(8) !== 13 || buf.toString('ascii', 12, 16) !== 'IHDR') return false;
  return crc32(buf.subarray(12, 29)) === buf.readUInt32BE(29);
}

/**
 * 只在签名处摘掉多插的那一个 CR，绝不做全局 \r\n -> \n 替换：
 * IDAT 压缩数据里合法出现的 0D 0A 一旦被替换，图片就永久损坏。
 * 修复后用 IHDR 的 CRC 校验，无法确认时明确报错而不是静默返回坏帧。
 */
function normalizePng(buf: Buffer): Buffer {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIGNATURE)) return buf;
  if (buf.length >= 9 && buf.subarray(0, 9).equals(BAD_PNG_SIGNATURE)) {
    const fixed = Buffer.allocUnsafe(buf.length - 1);
    buf.copy(fixed, 0, 0, 4);
    buf.copy(fixed, 4, 5);
    if (ihdrCrcValid(fixed)) return fixed;
  }
  throw new Error('adb screencap 未返回有效 PNG；请使用较新的 platform-tools 并通过 exec-out 抓屏');
}

function pngSize(png: Buffer): { width: number; height: number } {
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

/** adb 可执行文件路径：连接选项优先，其次环境变量，最后 PATH */
function defaultAdbPath(): string {
  return process.env.AICMD_ADB_PATH || 'adb';
}

function run(args: string[], timeoutMs: number, executable: string): Promise<{ stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    let stdout = Buffer.alloc(0);
    let stderr = '';
    let done = false;
    const child = spawn(executable, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        reject(new Error(`adb ${args[0]} 超时（${timeoutMs}ms）`));
      }
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length + chunk.length > MAX_CAPTURE_BYTES) {
        if (!done) {
          done = true;
          clearTimeout(timer);
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          reject(new Error(`adb ${args[0]} 输出超过 ${MAX_CAPTURE_BYTES} 字节，已终止`));
        }
        return;
      }
      stdout = Buffer.concat([stdout, chunk]);
    });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on('error', (err: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(new Error(`无法执行 adb：${err.message}。请安装 Android SDK platform-tools 并设置 PATH，或设置 AICMD_ADB_PATH。`));
    });
    child.on('close', (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`adb ${args[0]} 失败（code=${code}）：${stderr.trim() || '无错误信息'}`));
    });
  });
}

/** Android keyevent 名称：允许 HOME/BACK/ENTER 等常用别名。 */
const KEY_ALIASES: Record<string, string> = {
  back: 'BACK', home: 'HOME', menu: 'MENU', enter: 'ENTER', ok: 'ENTER',
  'return': 'ENTER', del: 'DEL', delete: 'DEL', tab: 'TAB', space: 'SPACE',
  up: 'DPAD_UP', down: 'DPAD_DOWN', left: 'DPAD_LEFT', right: 'DPAD_RIGHT',
  power: 'POWER', sleep: 'SLEEP', wake: 'WAKE', volumeup: 'VOLUME_UP',
  volumedown: 'VOLUME_DOWN',
};

function keyName(key: string): string {
  const raw = String(key || '').trim();
  const upper = raw.toUpperCase();
  if (/^\d+$/.test(upper)) return upper;
  if (upper.startsWith('KEYCODE_')) return upper;
  if (KEY_ALIASES[raw.toLowerCase()]) return KEY_ALIASES[raw.toLowerCase()];
  if (KEY_ALIASES[upper]) return KEY_ALIASES[upper];
  return upper;
}

/** `input text` 的特殊字符转义；非 ASCII 文本 Android 原生不支持，调用方需改用剪贴板方案。 */
function escapeText(text: string): string {
  return String(text ?? '')
    .replace(/([\\'";`$])/g, '\\$1')
    .replace(/%/g, '%%')
    .replace(/ /g, '%s')
    .replace(/\n/g, '%s');
}

export class AdbService {
  readonly options: AdbServiceOptions;
  private subscribers = new Set<(frame: AdbFrame) => void>();
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private fps = 8;
  private resolvedDevice = '';

  constructor(options: AdbServiceOptions = {}) {
    this.options = options;
    this.resolvedDevice = String(options.device || '').trim();
  }

  private get executable(): string {
    return String(this.options.adbPath || '').trim() || defaultAdbPath();
  }

  /** 每次调用都带实例解析出的 adb 路径，连接选项才真正生效。 */
  private run(args: string[], timeoutMs = 10000): Promise<{ stdout: Buffer; stderr: string }> {
    return run(args, timeoutMs, this.executable);
  }

  private get serial(): string {
    return this.resolvedDevice;
  }

  private baseArgs(): string[] {
    return this.serial ? ['-s', this.serial] : [];
  }

  private async listOnlineDevices(): Promise<string[]> {
    const { stdout } = await this.run(['devices'], 5000);
    return stdout.toString().split(/\r?\n/).slice(1)
      .map((line) => line.split(/\s+/))
      .filter((parts) => parts[1] === 'device')
      .map((parts) => parts[0]);
  }

  /**
   * 探测 adb 并确认设备在线。不缓存失败状态：装好 adb/插上设备后重试即可恢复。
   * 自动选择的设备掉线时会重新列举并挑选下一台。
   */
  private async ensure(): Promise<boolean> {
    const exe = this.executable;
    const probe = spawnSync(exe, ['version'], { encoding: 'utf8', timeout: 5000 });
    if (probe.error || probe.status !== 0) {
      throw new Error(`adb 不可用：${probe.error?.message || probe.stderr?.trim() || `未找到 ${exe}`}`);
    }

    const configured = String(this.options.device || '').trim();
    if (!this.serial) {
      const online = await this.listOnlineDevices();
      if (!online.length) throw new Error('未找到在线的 Android 设备，请确认已开启 USB 调试并授权本机');
      this.resolvedDevice = online[0];
    }
    let state = await this.run([...this.baseArgs(), 'get-state'], 5000);
    if (state.stdout.toString().trim() !== 'device' && !configured) {
      // 自动选择的设备掉线：重新列举，挑下一台在线设备
      this.resolvedDevice = '';
      const online = await this.listOnlineDevices();
      if (!online.length) throw new Error('未找到在线的 Android 设备，请确认已开启 USB 调试并授权本机');
      this.resolvedDevice = online[0];
      state = await this.run([...this.baseArgs(), 'get-state'], 5000);
    }
    if (state.stdout.toString().trim() !== 'device') {
      throw new Error(`设备 ${this.serial} 未就绪：${state.stdout.toString().trim() || stderrText(state.stderr)}`);
    }
    return true;
  }

  async capabilities(): Promise<AdbCapabilities> {
    let devices: string[] = [];
    try { devices = await this.listOnlineDevices(); } catch { /* 探测失败时返回空列表 */ }
    try {
      await this.ensure();
      const { width, height } = await this.getSize();
      return { available: true, adbPath: this.executable, device: this.serial, devices, width, height };
    } catch (err: any) {
      return {
        available: false, adbPath: this.executable, device: this.serial, devices,
        width: 0, height: 0, reason: err?.message || String(err),
      };
    }
  }

  async getSize(): Promise<{ width: number; height: number }> {
    const { stdout, stderr } = await this.run([...this.baseArgs(), 'shell', 'wm', 'size'], 5000);
    const match = stdout.toString().match(/(\d+)\s*x\s*(\d+)/);
    if (!match) throw new Error(`无法读取屏幕尺寸：${stderr.trim() || stdout.toString().trim()}`);
    return { width: Number(match[1]), height: Number(match[2]) };
  }

  subscribe(cb: (frame: AdbFrame) => void): () => void {
    this.subscribers.add(cb);
    return () => this.subscribers.delete(cb);
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  async startCapture(fps = 8): Promise<AdbCapabilities> {
    const cap = await this.capabilities();
    if (!cap.available) return cap;
    this.fps = Math.max(1, Math.min(15, Number(fps) || 8));
    if (!this.timer) {
      this.timer = setInterval(() => { void this.broadcast(); }, 1000 / this.fps);
      this.timer.unref?.();
      void this.broadcast();
    }
    return cap;
  }

  stopCapture(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async captureFrame(): Promise<AdbFrame | null> {
    if (this.busy) return null;
    this.busy = true;
    try {
      await this.ensure();
      const { stdout } = await this.run([...this.baseArgs(), 'exec-out', 'screencap', '-p'], DEFAULT_CAPTURE_TIMEOUT);
      const png = normalizePng(stdout);
      const { width, height } = pngSize(png);
      const frame: AdbFrame = { data: png.toString('base64'), width, height, at: Date.now() };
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
    try { await this.captureFrame(); } catch { /* 下一轮重试，不中断流 */ }
  }

  async applyInput(input: AdbInput): Promise<void> {
    await this.ensure();
    const base = [...this.baseArgs(), 'shell', 'input'];
    const int = (n: unknown) => Math.max(0, Math.round(Number(n) || 0));
    switch (input?.type) {
      case 'tap':
        await this.run([...base, 'tap', String(int(input.x)), String(int(input.y))], 5000);
        break;
      case 'swipe': {
        const duration = Math.max(50, Math.min(10000, Number(input.duration) || 300));
        await this.run([
          ...base, 'swipe',
          String(int(input.fromX)), String(int(input.fromY)),
          String(int(input.toX)), String(int(input.toY)), String(duration),
        ], 5000);
        break;
      }
      case 'text':
        await this.run([...base, 'text', escapeText(input.text)], 5000);
        break;
      case 'key':
        await this.run([...base, 'keyevent', keyName(input.key)], 5000);
        break;
      case 'shell':
        await this.shell(input.command, 10000);
        break;
      default:
        throw new Error(`不支持的 Android 输入：${String((input as any)?.type)}`);
    }
  }

  /** 在设备上执行 shell 命令；输出原样返回给 AI。 */
  async shell(command: string, timeoutMs = 15000): Promise<string> {
    await this.ensure();
    const cmd = String(command || '').trim();
    if (!cmd) throw new Error('shell 命令不能为空');
    const { stdout, stderr } = await this.run([...this.baseArgs(), 'shell', cmd], Math.max(1000, timeoutMs));
    return [stdout.toString(), stderr.trim() ? `\n[stderr] ${stderr.trim()}` : ''].join('').trimEnd();
  }

  dispose(): void {
    this.stopCapture();
    this.subscribers.clear();
  }
}

function stderrText(text: string): string {
  return text?.trim() || '';
}

/** 按连接 ID 缓存设备会话；dispose 后实例仍保留，重连时可复用已解析的设备序列号。 */
const services = new Map<string, AdbService>();

export function getAdbService(connectionId: string, options?: AdbServiceOptions): AdbService {
  const id = String(connectionId || 'default');
  let service = services.get(id);
  const device = String(options?.device || '').trim();
  const adbPath = String(options?.adbPath || '').trim();
  if (!service || (device && device !== service.options.device) || (adbPath && adbPath !== service.options.adbPath)) {
    service?.dispose();
    service = new AdbService({ device, adbPath });
    services.set(id, service);
  }
  return service;
}
