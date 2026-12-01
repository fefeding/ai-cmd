/**
 * 客户端 OCR 快速路径：用 tesseract.js 在本地识别截图中的文字。
 *
 * 设计要点：
 * - 动态 import，tesseract.js 不进入首屏 bundle；只有真正用到文字定位时才加载。
 * - worker / 语言包默认走 CDN，失败时不抛到主流程：调用方回退到 LLM 视觉定位。
 * - worker 单例复用：首次 init 慢（下载 wasm + 语言包），之后每张图几十毫秒。
 * - 严格超时：CSP 严格或离线环境下不能让 OCR 卡住 Agent。
 */

export interface OcrWordBox {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  confidence: number;
}

export interface OcrResult {
  available: boolean;
  words: OcrWordBox[];
  error?: string;
}

type TesseractWorker = {
  recognize: (image: string) => Promise<{ data: { words?: Array<{
    text: string;
    confidence: number;
    bbox: { x0: number; y0: number; x1: number; y1: number };
  }> } }>;
  terminate: () => Promise<void>;
};

let workerPromise: Promise<TesseractWorker> | undefined;
let initFailedReason = '';

/** CDN 地址保持与已安装 tesseract.js 版本一致，避免 worker/core 版本错配。 */
const WORKER_PATH = 'https://cdn.jsdelivr.net/npm/tesseract.js@6.0.1/dist/worker.min.js';
const LANG_PATH = 'https://cdn.jsdelivr.net/npm/@tesseract.js-data';

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

async function getWorker(): Promise<TesseractWorker> {
  if (initFailedReason) throw new Error(initFailedReason);
  if (!workerPromise) {
    workerPromise = (async () => {
      const mod = await import('tesseract.js');
      // chi_sim+eng：中文界面标签与英文数字都能识别；4.0.0_best_int 是精简模型，体积更小
      const worker = await mod.createWorker('chi_sim+eng', 1, {
        workerPath: WORKER_PATH,
        langPath: LANG_PATH,
        gzip: true,
        cacheMethod: 'write',
        logger: () => {},
      }) as unknown as TesseractWorker;
      return worker;
    })().catch((err: any) => {
      initFailedReason = err?.message || String(err);
      workerPromise = undefined;
      throw err;
    });
  }
  return workerPromise;
}

/**
 * 在图片中识别与目标文字匹配的词框。
 * @param image JPEG/PNG data URI（整屏或裁剪图）
 * @param target 目标文字；空字符串时返回全部词框
 * @param timeoutMs 总超时，默认 8000ms
 */
export async function ocrFindText(
  image: string,
  target: string,
  timeoutMs = 8000,
): Promise<OcrResult> {
  try {
    const worker = await withTimeout(getWorker(), timeoutMs, 'OCR init');
    const result = await withTimeout(worker.recognize(image), timeoutMs, 'OCR recognize');
    const words: OcrWordBox[] = (result.data.words || [])
      .filter((w) => w.text && w.confidence >= 30)
      .map((w) => ({
        text: w.text,
        x: Math.round((w.bbox.x0 + w.bbox.x1) / 2),
        y: Math.round((w.bbox.y0 + w.bbox.y1) / 2),
        width: Math.max(1, Math.round(w.bbox.x1 - w.bbox.x0)),
        height: Math.max(1, Math.round(w.bbox.y1 - w.bbox.y0)),
        confidence: Math.round(w.confidence),
      }));
    if (!target) return { available: true, words };
    const needle = target.trim().toLowerCase();
    const matched = words.filter((w) => {
      const t = w.text.toLowerCase();
      return t === needle || t.includes(needle) || needle.includes(t);
    });
    return { available: true, words: matched };
  } catch (err: any) {
    return { available: false, words: [], error: err?.message || String(err) };
  }
}

/** 主动释放 worker（会话断开时可调用，避免残留占用）。 */
export async function disposeOcr(): Promise<void> {
  if (workerPromise) {
    try {
      const worker = await workerPromise;
      await worker.terminate();
    } catch { /* ignore */ }
  }
  workerPromise = undefined;
  initFailedReason = '';
}
