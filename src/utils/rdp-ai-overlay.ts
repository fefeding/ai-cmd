/**
 * AI 操作可视化叠加层（默认关闭）。
 *
 * 在 RDP 画布上方放一张透明 canvas，绘制 AI 的点击位置、框选区域与操作字幕；
 * 同时维护一张离屏合成画布（RDP 画面 + 叠加层），供录屏使用，保证「屏幕上看到
 * 的标记」和「录像里的标记」一致。仅在开关打开或有录制任务时运行 rAF 循环。
 */
export interface AiOverlayRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RdpAiOverlayOptions {
  getCanvas: () => HTMLCanvasElement | null;
  getOverlayCanvas: () => HTMLCanvasElement | null;
}

interface CursorMarker {
  x: number;
  y: number;
  born: number;
  ttl: number;
}

type Marker =
  | { kind: 'ripple'; born: number; ttl: number; x: number; y: number; button: number }
  | { kind: 'region'; born: number; ttl: number; region: AiOverlayRegion; label: string }
  | { kind: 'caption'; born: number; ttl: number; text: string };

export interface RdpAiOverlay {
  setEnabled: (enabled: boolean) => void;
  isEnabled: () => boolean;
  setRecording: (recording: boolean) => void;
  click: (x: number, y: number, button?: number, doubleClick?: boolean) => void;
  region: (region: AiOverlayRegion, label?: string) => void;
  caption: (text: string) => void;
  reset: () => void;
  syncSize: () => void;
  getCompositeCanvas: () => HTMLCanvasElement;
  dispose: () => void;
}

const COLOR_AI = '#4fc3f7';
const COLOR_RIGHT = '#ff9f43';
const COLOR_REGION = '#ffd54f';

export function createRdpAiOverlay(options: RdpAiOverlayOptions): RdpAiOverlay {
  const composite = document.createElement('canvas');
  const markers: Marker[] = [];
  let cursor: CursorMarker | null = null;
  let enabled = false;
  let recording = false;
  let disposed = false;
  let rafId: number | undefined;
  let lastCompositeAt = 0;

  function ensureLoop(): void {
    if (disposed || rafId !== undefined) return;
    rafId = requestAnimationFrame(loop);
  }

  function resize(): void {
    const src = options.getCanvas();
    const overlay = options.getOverlayCanvas();
    if (!src) return;
    if (composite.width !== src.width || composite.height !== src.height) {
      composite.width = src.width;
      composite.height = src.height;
    }
    if (overlay && (overlay.width !== src.width || overlay.height !== src.height)) {
      overlay.width = src.width;
      overlay.height = src.height;
    }
  }

  function drawCursor(ctx: CanvasRenderingContext2D, x: number, y: number): void {
    ctx.save();
    ctx.translate(x, y);
    ctx.shadowColor = 'rgba(0,0,0,0.65)';
    ctx.shadowBlur = 4;
    ctx.fillStyle = COLOR_AI;
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(0, 18);
    ctx.lineTo(4.5, 13.5);
    ctx.lineTo(8, 21);
    ctx.lineTo(11, 19.5);
    ctx.lineTo(7.5, 12);
    ctx.lineTo(14, 12);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.shadowBlur = 0;
    ctx.fillStyle = COLOR_AI;
    ctx.fillRect(16, 0, 22, 14);
    ctx.fillStyle = '#08131a';
    ctx.font = 'bold 10px sans-serif';
    ctx.fillText('AI', 22, 11);
    ctx.restore();
  }

  function drawRegion(ctx: CanvasRenderingContext2D, m: Extract<Marker, { kind: 'region' }>, t: number): void {
    const { x, y, width, height } = m.region;
    ctx.globalAlpha = 1 - t * t;
    ctx.fillStyle = 'rgba(255,213,79,0.12)';
    ctx.fillRect(x, y, width, height);
    ctx.setLineDash([8, 5]);
    ctx.strokeStyle = COLOR_REGION;
    ctx.lineWidth = 2;
    ctx.strokeRect(x + 1, y + 1, Math.max(0, width - 2), Math.max(0, height - 2));
    ctx.setLineDash([]);
    ctx.font = '12px sans-serif';
    const labelWidth = ctx.measureText(m.label).width;
    const labelY = y >= 22 ? y - 20 : y + 2;
    ctx.fillStyle = 'rgba(8,16,22,0.85)';
    ctx.fillRect(x, labelY, labelWidth + 16, 18);
    ctx.fillStyle = COLOR_REGION;
    ctx.fillText(m.label, x + 8, labelY + 13);
  }

  function drawCaption(ctx: CanvasRenderingContext2D, m: Extract<Marker, { kind: 'caption' }>, t: number, width: number, height: number): void {
    ctx.font = '13px sans-serif';
    const textWidth = ctx.measureText(m.text).width;
    const boxWidth = Math.min(width - 16, textWidth + 24);
    const boxX = (width - boxWidth) / 2;
    const boxY = height - 42;
    ctx.globalAlpha = Math.min(1, (1 - t) * 4);
    ctx.fillStyle = 'rgba(8,16,22,0.85)';
    ctx.fillRect(boxX, boxY, boxWidth, 28);
    ctx.fillStyle = COLOR_AI;
    ctx.fillText(m.text, boxX + 12, boxY + 18);
  }

  function drawOverlay(ctx: CanvasRenderingContext2D, now: number, width: number, height: number): void {
    if (cursor) {
      const t = Math.min(1, Math.max(0, (now - cursor.born) / cursor.ttl));
      ctx.save();
      ctx.globalAlpha = Math.min(1, (1 - t) * 3);
      drawCursor(ctx, cursor.x, cursor.y);
      ctx.restore();
    }
    for (const m of markers) {
      const t = Math.min(1, Math.max(0, (now - m.born) / m.ttl));
      ctx.save();
      if (m.kind === 'ripple') {
        ctx.globalAlpha = 1 - t;
        ctx.strokeStyle = m.button === 2 ? COLOR_RIGHT : COLOR_AI;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(m.x, m.y, 8 + 22 * t, 0, Math.PI * 2);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(m.x, m.y, 4 + 10 * t, 0, Math.PI * 2);
        ctx.stroke();
      } else if (m.kind === 'region') {
        drawRegion(ctx, m, t);
      } else {
        drawCaption(ctx, m, t, width, height);
      }
      ctx.restore();
    }
  }

  function renderComposite(): void {
    const src = options.getCanvas();
    const overlay = options.getOverlayCanvas();
    if (!src) return;
    const ctx = composite.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, composite.width, composite.height);
    ctx.drawImage(src, 0, 0);
    if (enabled && overlay) ctx.drawImage(overlay, 0, 0);
  }

  function loop(now: number): void {
    rafId = undefined;
    if (disposed) return;
    resize();
    const overlay = options.getOverlayCanvas();

    for (let i = markers.length - 1; i >= 0; i--) {
      if (now - markers[i].born > markers[i].ttl) markers.splice(i, 1);
    }
    if (cursor && now - cursor.born > cursor.ttl) cursor = null;

    if (overlay) {
      const ctx = overlay.getContext('2d');
      if (ctx) {
        ctx.clearRect(0, 0, overlay.width, overlay.height);
        if (enabled) drawOverlay(ctx, now, overlay.width, overlay.height);
      }
    }

    if (recording && now - lastCompositeAt >= 45) {
      renderComposite();
      lastCompositeAt = now;
    }

    if (enabled || recording || markers.length || cursor) ensureLoop();
  }

  return {
    setEnabled(value: boolean) {
      enabled = value;
      if (!value) {
        markers.length = 0;
        cursor = null;
      }
      ensureLoop();
    },
    isEnabled: () => enabled,
    setRecording(value: boolean) {
      if (recording === value) return;
      recording = value;
      if (value) {
        // captureStream 在开始时就锁定轨道尺寸，必须先同步合成画布尺寸并画首帧
        resize();
        renderComposite();
        lastCompositeAt = performance.now();
      }
      ensureLoop();
    },
    click(x: number, y: number, button = 0, doubleClick = false) {
      if (!enabled) return;
      const now = performance.now();
      cursor = { x, y, born: now, ttl: 3000 };
      markers.push({ kind: 'ripple', x, y, button, born: now, ttl: 1000 });
      if (doubleClick) markers.push({ kind: 'ripple', x, y, button, born: now + 140, ttl: 1000 });
      ensureLoop();
    },
    region(region: AiOverlayRegion, label = 'AI 查看区域') {
      if (!enabled) return;
      markers.push({ kind: 'region', region, label, born: performance.now(), ttl: 2800 });
      ensureLoop();
    },
    caption(text: string) {
      if (!enabled) return;
      const short = text.length > 80 ? `${text.slice(0, 79)}…` : text;
      markers.push({ kind: 'caption', text: short, born: performance.now(), ttl: 2600 });
      ensureLoop();
    },
    reset() {
      markers.length = 0;
      cursor = null;
      ensureLoop();
    },
    syncSize: resize,
    getCompositeCanvas: () => composite,
    dispose() {
      disposed = true;
      if (rafId !== undefined) cancelAnimationFrame(rafId);
      rafId = undefined;
      markers.length = 0;
      cursor = null;
    },
  };
}
