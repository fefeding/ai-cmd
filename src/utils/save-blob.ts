/**
 * 浏览器端生成的文件（截图 / 录屏）保存到本地的统一入口。
 *
 * - Web / Electron 渲染进程：Blob → objectURL → <a download>；
 * - VSCode 插件的跨源 iframe：优先走扩展宿主保存对话框桥接，桥接不可用时
 *   再退回 anchor 下载（iframe 已加 allow-downloads）。
 */
import { isVscodeThemeHost } from './vscode-theme';
import { saveFileViaVscode, SaveBridgeTimeoutError, SaveCancelledError } from './vscode-save-file';

/** 去掉文件名里在 Windows/macOS/Linux 上不合法或易混淆的字符 */
export function safeFileName(name: string): string {
  const cleaned = String(name || '')
    .replace(/[\\/:*?"<>|\r\n\t]/g, '_')
    .replace(/^\.+/, '')
    .trim();
  return cleaned.slice(0, 120) || 'download';
}

/** 生成带时间戳的文件名，例如 aicmd-rdp-MyServer-20261202-143022.png */
export function timestampedFileName(prefix: string, ext: string): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  return `${safeFileName(prefix)}-${stamp}.${ext}`;
}

function anchorDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // 立即 revoke 会让部分浏览器拿到空文件（与 useRdpFileTransfer 一致）
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/** 返回 false 表示用户取消了保存对话框，调用方不应再提示「已保存」 */
export async function saveBlob(blob: Blob, filename: string): Promise<boolean> {
  if (isVscodeThemeHost()) {
    try {
      await saveFileViaVscode(blob, filename);
      return true;
    } catch (err) {
      if (err instanceof SaveCancelledError) return false;
      // 超时后宿主保存对话框可能仍在等待用户选择；此时回退 anchor 会重复落盘。
      if (err instanceof SaveBridgeTimeoutError) throw err;
      console.warn('[aicmd] vscode save bridge failed, fallback to browser download:', err);
    }
  }
  anchorDownload(blob, filename);
  return true;
}
