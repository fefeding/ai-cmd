/**
 * RDP 桌面录屏：直接录制 IronRDP 渲染用的 canvas。
 *
 * 画面尺寸即桌面尺寸（连接时设置，之后只改 CSS 缩放），录制期间分辨率稳定。
 * 当前不做音频与鼠标指针合成（指针是 canvas 的 CSS cursor，不在像素里）。
 * 停止后生成 Blob，交给 saveBlob 按宿主环境保存到本地。
 */
import { saveBlob, timestampedFileName } from './save-blob';

export interface RdpRecorderState {
  recording: boolean;
  elapsedMs: number;
  bytes: number;
}

export interface RdpRecorderOptions {
  getCanvas: () => HTMLCanvasElement | null;
  /** 可选的录制源（如 AI 操作标记合成画布），不传则直接录 RDP 画布 */
  getRecordCanvas?: () => HTMLCanvasElement | null;
  /** 文件名前缀，通常是连接名 */
  namePrefix: string;
  fps?: number;
  videoBitsPerSecond?: number;
  onState?: (state: RdpRecorderState) => void;
  onSaved?: (filename: string) => void;
  onError?: (message: string) => void;
}

export interface RdpRecorder {
  start: () => boolean;
  stop: () => void;
  /** 停止并可丢弃录好的内容（组件卸载时用，避免意外下载半截文件） */
  dispose: (discard?: boolean) => void;
  isRecording: () => boolean;
}

const MIME_CANDIDATES = [
  'video/webm;codecs=vp9',
  'video/webm;codecs=vp8',
  'video/webm',
  'video/mp4',
];

export function isRecorderSupported(): boolean {
  try {
    return typeof window !== 'undefined'
      && typeof MediaRecorder !== 'undefined'
      && typeof HTMLCanvasElement !== 'undefined'
      && typeof HTMLCanvasElement.prototype.captureStream === 'function';
  } catch {
    return false;
  }
}

function pickMimeType(): string {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') return '';
  for (const mime of MIME_CANDIDATES) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) return mime;
    } catch { /* 某些 polyfill 会抛错，继续试下一个 */ }
  }
  return '';
}

interface RecordingSession {
  recorder: MediaRecorder;
  stream: MediaStream;
  chunks: Blob[];
  bytes: number;
  mimeType: string;
  saveOnStop: boolean;
  startedAt: number;
  timer: number | undefined;
}

export function createRdpRecorder(options: RdpRecorderOptions): RdpRecorder {
  const fps = options.fps || 15;
  const bitrate = options.videoBitsPerSecond || 2_500_000;
  // 每次 start 生成独立 session；异步 onstop 只处理属于自己的 session，
  // 避免 stop→start 竞态时旧回调清理掉新会话的轨道和计时器。
  let current: RecordingSession | null = null;

  function emit(session: RecordingSession | null): void {
    options.onState?.({
      recording: !!session && session.recorder.state === 'recording',
      elapsedMs: session ? Math.max(0, performance.now() - session.startedAt) : 0,
      bytes: session?.bytes || 0,
    });
  }

  function release(session: RecordingSession): void {
    if (session.timer !== undefined) window.clearInterval(session.timer);
    session.timer = undefined;
    try { session.stream.getTracks().forEach((track) => track.stop()); } catch { /* ignore */ }
  }

  function start(): boolean {
    if (current && current.recorder.state !== 'inactive') return false;
    if (!isRecorderSupported()) {
      options.onError?.('当前浏览器不支持画布录屏');
      return false;
    }
    // 上一会话若已 stop 但 onstop 尚未落地，先同步释放它，避免旧流残留
    if (current) {
      release(current);
      current = null;
    }
    const canvas = options.getRecordCanvas?.() || options.getCanvas();
    if (!canvas || !canvas.width || !canvas.height) {
      options.onError?.('远程桌面画面尚未就绪');
      return false;
    }

    let stream: MediaStream;
    let recorder: MediaRecorder;
    let mimeType = '';
    try {
      stream = canvas.captureStream(fps);
      mimeType = pickMimeType();
      const settings: MediaRecorderOptions = { videoBitsPerSecond: bitrate };
      if (mimeType) settings.mimeType = mimeType;
      recorder = new MediaRecorder(stream, settings);
    } catch (err: any) {
      try { stream?.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
      options.onError?.(`无法启动录屏：${err?.message || String(err)}`);
      return false;
    }

    const session: RecordingSession = {
      recorder, stream, chunks: [], bytes: 0,
      mimeType, saveOnStop: true, startedAt: 0, timer: undefined,
    };
    current = session;

    recorder.ondataavailable = (e: BlobEvent) => {
      if (current !== session || !e.data || !e.data.size) return;
      session.chunks.push(e.data);
      session.bytes += e.data.size;
      emit(session);
    };
    recorder.onerror = () => {
      if (current !== session) return;
      options.onError?.('录屏过程中发生错误，录制已停止');
      session.saveOnStop = false;
      stop();
    };
    recorder.onstop = () => {
      if (current !== session) return; // 过期回调：新会话已接管
      const shouldSave = session.saveOnStop;
      const parts = session.chunks.slice();
      const finalMime = session.mimeType || 'video/webm';
      release(session);
      current = null;
      emit(null);
      if (!shouldSave || !parts.length) return;
      const ext = finalMime.includes('mp4') ? 'mp4' : 'webm';
      const blob = new Blob(parts, { type: finalMime });
      const filename = timestampedFileName(`aicmd-rdp-${options.namePrefix}`, ext);
      void saveBlob(blob, filename).then((saved) => {
        if (saved) options.onSaved?.(filename);
      }).catch((err: any) => {
        options.onError?.(`保存录屏失败：${err?.message || String(err)}`);
      });
    };

    try {
      recorder.start(1000);
    } catch (err: any) {
      if (current === session) current = null;
      release(session);
      options.onError?.(`无法启动录屏：${err?.message || String(err)}`);
      return false;
    }
    session.startedAt = performance.now();
    session.timer = window.setInterval(() => emit(session), 500);
    emit(session);
    return true;
  }

  function stop(): void {
    const session = current;
    if (!session) return;
    if (session.recorder.state !== 'inactive') {
      session.recorder.stop();
      return;
    }
    release(session);
    current = null;
    emit(null);
  }

  function dispose(discard = false): void {
    if (!current) return;
    if (discard) current.saveOnStop = false;
    stop();
  }

  return {
    start,
    stop,
    dispose,
    isRecording: () => !!current && current.recorder.state === 'recording',
  };
}
