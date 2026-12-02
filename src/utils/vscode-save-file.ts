/**
 * VSCode WebView（跨源 iframe）文件保存桥接。
 *
 * 应用页面运行在扩展 WebView 的 iframe 中（源为本地 http://127.0.0.1:port），
 * 无法直接调用 vscode.window.showSaveDialog，因此截图/录屏文件走 postMessage：
 *
 *   iframe --{ __aicmd_save, type:'aicmd-save-file', 分片 base64 }--> 壳 --> 扩展宿主
 *   扩展宿主 showSaveDialog + workspace.fs.writeFile
 *   扩展宿主 --{ type:'aicmd-save-file-response' }--> 壳 --> iframe
 *
 * 二进制按 512KB 分片发送，避免大视频被单次消息序列化放大；扩展宿主收齐后
 * 才弹保存对话框。非 VSCode 环境由 saveBlob 走 anchor 下载，不经过这里。
 */
import { getVscodeParentOrigin, isFromVscodeParent, isVscodeThemeHost } from './vscode-theme';

const CHUNK_SIZE = 512 * 1024;
// 宿主保存 assembly 的 TTL 是 120s；超时必须晚于它，否则用户慢选路径时会重复落盘。
const TIMEOUT_MS = 130_000;

interface SaveMsg {
  __aicmd_save?: boolean;
  type: 'aicmd-save-file' | 'aicmd-save-file-response';
  reqId: number;
  name?: string;
  mime?: string;
  chunkIndex?: number;
  chunkCount?: number;
  data?: string;
  ok?: boolean;
  cancelled?: boolean;
  error?: string;
}

/** 用户在保存对话框点了取消：不应再回退到浏览器下载（避免重复保存） */
export class SaveCancelledError extends Error {
  constructor() {
    super('save cancelled');
    this.name = 'SaveCancelledError';
  }
}

/** 超时不能回退 anchor 下载：宿主仍可能弹着保存对话框，回退会产生两份文件 */
export class SaveBridgeTimeoutError extends Error {
  constructor() {
    super('vscode save bridge timeout');
    this.name = 'SaveBridgeTimeoutError';
  }
}

let bridgeReady = false;
const pending = new Map<number, (resp: SaveMsg) => void>();
let reqCounter = 0;

function ensureBridge(): void {
  if (bridgeReady) return;
  bridgeReady = true;
  window.addEventListener('message', (e: MessageEvent) => {
    if (!isFromVscodeParent(e)) return;
    const d = e.data as SaveMsg | null;
    if (!d || !d.__aicmd_save || d.type !== 'aicmd-save-file-response') return;
    const cb = pending.get(d.reqId);
    if (!cb) return;
    pending.delete(d.reqId);
    cb(d);
  });
}

function readAsBase64(part: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const raw = String(reader.result || '');
      const comma = raw.indexOf(',');
      resolve(comma >= 0 ? raw.slice(comma + 1) : raw);
    };
    reader.onerror = () => reject(reader.error || new Error('read blob failed'));
    reader.readAsDataURL(part);
  });
}

/** 返回 false 表示当前不是 VSCode 宿主、桥接未介入；其余情况等待扩展宿主落盘结果 */
export async function saveFileViaVscode(blob: Blob, filename: string): Promise<boolean> {
  if (!isVscodeThemeHost()) return false;
  ensureBridge();
  const reqId = ++reqCounter;
  const chunkCount = Math.max(1, Math.ceil(blob.size / CHUNK_SIZE));
  const response = new Promise<SaveMsg>((resolve, reject) => {
    pending.set(reqId, resolve);
    setTimeout(() => {
      if (!pending.has(reqId)) return;
      pending.delete(reqId);
      reject(new SaveBridgeTimeoutError());
    }, TIMEOUT_MS);
  });

  for (let i = 0; i < chunkCount; i++) {
    const data = await readAsBase64(blob.slice(i * CHUNK_SIZE, Math.min(blob.size, (i + 1) * CHUNK_SIZE)));
    try {
      window.parent?.postMessage({
        __aicmd_save: true,
        type: 'aicmd-save-file',
        reqId,
        name: filename,
        mime: blob.type,
        chunkIndex: i,
        chunkCount,
        data,
      }, getVscodeParentOrigin());
    } catch (err) {
      pending.delete(reqId);
      throw err;
    }
  }

  const resp = await response;
  if (resp.cancelled) throw new SaveCancelledError();
  if (!resp.ok) throw new Error(resp.error || 'vscode save failed');
  return true;
}
