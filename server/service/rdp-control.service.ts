/**
 * RDP 桌面控制通道。
 *
 * IronRDP-WASM 的 Session / canvas 在浏览器渲染进程里，后端无法直接操作画面。
 * 本服务在主 WebSocket（/ws/terminal）或 Electron IPC 上维护
 * sessionId -> 前端连接 的映射，把 Agent / MCP 发来的工具调用转成
 * `rdp-control-call` 消息交给 rdp-tab.vue 执行，并等待 `rdp-control-result` 回包。
 *
 * 消息协议（JSON）：
 *   前端 -> 后端：{ type: 'rdp-control-register', data: { sessionId, connectionId?, name?, host?, username? } }
 *   后端 -> 前端：{ type: 'rdp-control-call', id, method, params }
 *   前端 -> 后端：{ type: 'rdp-control-result', id, ok, result? | error? }
 *   后端 -> 前端：{ type: 'rdp-control-cancel' }
 */

import { guiMethodAllowed, normalizeRdpMethod, supportedMethodsText } from '../rdp-tools';
import type { RdpMethod } from '../rdp-tools';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(ms, 10000))));
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;
}

/** 一次调用的总时间预算；组合方法的每一步只能消费剩余部分。 */
class Budget {
  readonly total: number;
  private readonly deadline: number;

  constructor(totalMs: number, deadline?: number) {
    this.total = Math.max(0, Number(totalMs) || 0);
    this.deadline = deadline ?? Date.now() + Math.max(1000, this.total);
  }

  remaining(): number {
    return this.deadline - Date.now();
  }

  /** 派生一个不超过 maxMs 且不超过父预算剩余时间的子预算 */
  slice(maxMs: number): Budget {
    const remaining = this.remaining();
    const total = Math.min(Math.max(0, remaining), Math.max(0, maxMs));
    return new Budget(total, Date.now() + total);
  }
}

/** rdp_batch 中途失败：把已执行步骤的结果带出来，调用方据此知道哪些动作已真实发生 */
export class BatchFailure extends Error {
  readonly results: any[];
  readonly failedIndex: number;
  /** true = 某一步业务失败（可继续）；false = 通道级故障（取消 / 预算耗尽 / 断连） */
  readonly stepFailure: boolean;

  constructor(message: string, results: any[], failedIndex: number, stepFailure: boolean) {
    super(message);
    this.name = 'BatchFailure';
    this.results = results;
    this.failedIndex = failedIndex;
    this.stepFailure = stepFailure;
  }
}

export interface RdpControlClient {
  ws: any;
  sessionId: string;
  connectionId?: string;
  name?: string;
  host?: string;
  username?: string;
  /** 前端注册时声明的会话类型：'adb' 为 Android 设备，其余为桌面 GUI */
  kind?: string;
  registeredAt: number;
}

/**
 * 由 AIService 注入的视觉定位函数：给定截图 data URI 与目标文字，
 * 返回截图坐标系里的中心点与 bbox。RdpControlService 只负责坐标换算与点击，
 * 不耦合任何 LLM provider，MCP 与内置 Agent 两条路径都能复用。
 */
export interface RdpVisionMatch {
  text: string;
  x: number;
  y: number;
  bbox: { x: number; y: number; width: number; height: number };
  confidence?: number;
}
export type RdpVisionLocator = (
  image: string,
  text: string,
  index: number,
  signal?: AbortSignal,
) => Promise<RdpVisionMatch[]>;

interface PendingCall {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  clientSessionId: string;
}

const OPEN = 1;
/** 单个原子步骤的默认超时；组合方法里每一步都用这个小预算，整体受总预算约束 */
const STEP_TIMEOUT_MS = 10000;
/** wait_for 单帧截图的超时上限，避免一帧卡住吃掉整个轮询预算 */
const POLL_FRAME_TIMEOUT_MS = 3000;
/** 用户停止后，组合方法在步骤之间检查取消标记；这是等待中的原子调用的最长剩余时间 */
const CANCEL_DRAIN_MS = 1500;

export class RdpControlService {
  private clients = new Map<string, RdpControlClient>();
  private pending = new Map<string, PendingCall>();
  private seq = 0;
  /** 被取消的会话：组合方法在下一步前检查，call() 入口重置 */
  private cancelled = new Set<string>();
  /** LLM 视觉定位器，由 AIService 注入；未注入时 find_text/click_text 返回明确错误 */
  private visionLocator?: RdpVisionLocator;
  private visionAbort = new Map<string, AbortController>();

  setVisionLocator(locator?: RdpVisionLocator): void {
    this.visionLocator = locator;
  }

  /** 注册一个浏览器端 RDP 控制连接；同一 sessionId 重连时覆盖旧连接。 */
  register(ws: any, info: Record<string, any>): RdpControlClient {
    const sessionId = String(info?.sessionId || '').trim();
    if (!sessionId) throw new Error('Missing sessionId for RDP control');

    const prev = this.clients.get(sessionId);
    if (prev && prev.ws !== ws) this.rejectAllForSession(sessionId, 'RDP control client replaced');

    const client: RdpControlClient = {
      ws,
      sessionId,
      connectionId: info?.connectionId != null ? String(info.connectionId) : prev?.connectionId,
      name: info?.name != null ? String(info.name) : prev?.name,
      host: info?.host != null ? String(info.host) : prev?.host,
      username: info?.username != null ? String(info.username) : prev?.username,
      kind: info?.kind != null ? String(info.kind) : prev?.kind,
      registeredAt: Date.now(),
    };
    this.clients.set(sessionId, client);

    const cleanup = () => {
      if (this.clients.get(sessionId)?.ws === ws) this.unregister(sessionId);
    };
    ws?.on?.('close', cleanup);
    ws?.on?.('error', cleanup);
    return client;
  }

  unregister(sessionId: string): void {
    this.clients.delete(sessionId);
    this.rejectAllForSession(sessionId, 'RDP desktop disconnected');
  }

  unregisterByWs(ws: any): void {
    for (const [sessionId, client] of this.clients) {
      if (client.ws === ws) this.unregister(sessionId);
    }
  }

  /** 前端回包入口。只处理本服务发出的调用 id，其它消息交给业务层。 */
  handleMessage(ws: any, msg: Record<string, any>): boolean {
    if (!msg || msg.type !== 'rdp-control-result' || typeof msg.id !== 'string') return false;
    const pending = this.pending.get(msg.id);
    if (!pending || pending.clientSessionId !== this.findSessionByWs(ws)) return false;
    clearTimeout(pending.timer);
    this.pending.delete(msg.id);
    if (msg.ok) pending.resolve(msg.result);
    else pending.reject(new Error(String(msg.error || 'RDP control failed')));
    return true;
  }

  isAlive(sessionId: string): boolean {
    const client = this.clients.get(sessionId);
    return !!client && client.ws?.readyState === OPEN;
  }

  getClient(sessionId: string): RdpControlClient | undefined {
    return this.clients.get(sessionId);
  }

  list(): RdpControlClient[] {
    return Array.from(this.clients.values());
  }

  /**
   * 下发一个工具调用并等待前端结果。
   * 接受带前缀或不带前缀的方法名；组合方法在这里展开为原子调用，
   * 因此 MCP 与内置 AI Agent 走的是完全相同的语义。
   * timeoutMs 是整个调用的总预算（组合方法不会超出它）。
   */
  async call<T = any>(sessionId: string, method: string, params: Record<string, any> = {}, timeoutMs = 15000): Promise<T> {
    const normalized = normalizeRdpMethod(method);
    if (!normalized) {
      throw new Error(`Unknown RDP method: ${method}. Supported: ${supportedMethodsText()}`);
    }
    this.cancelled.delete(sessionId);
    const budget = new Budget(Math.max(1000, Number(timeoutMs) || 15000));
    switch (normalized) {
      case 'open_url':
        return this.openUrl(sessionId, params, budget) as Promise<T>;
      case 'paste':
        return this.paste(sessionId, params, budget) as Promise<T>;
      case 'click':
        return this.clickWithScreenshot(sessionId, params, budget) as Promise<T>;
      case 'copy_text':
        return this.copyText(sessionId, params, budget) as Promise<T>;
      case 'find_text':
        return this.findText(sessionId, params, budget) as Promise<T>;
      case 'click_text':
        return this.clickText(sessionId, params, budget) as Promise<T>;
      case 'batch':
        return this.batch(sessionId, params, budget) as Promise<T>;
      case 'wait_for':
        return this.waitFor(sessionId, params, budget) as Promise<T>;
      default:
        return this.callPrimitive(sessionId, normalized, params, budget);
    }
  }

  /** 真正发给浏览器的原子调用，不受组合方法展开影响。 */
  private callPrimitive<T = any>(sessionId: string, method: RdpMethod, params: Record<string, any>, budget: Budget): Promise<T> {
    const client = this.clients.get(sessionId);
    if (!client || !this.isAlive(sessionId)) {
      return Promise.reject(new Error(`RDP 桌面未连接或未注册控制通道: ${sessionId}`));
    }
    const timeoutMs = budget.remaining();
    if (timeoutMs <= 0) return Promise.reject(new Error(`RDP control timed out: ${method}`));

    const id = `rc-${++this.seq}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RDP control timed out: ${method}`));
      }, Math.max(100, timeoutMs));
      this.pending.set(id, { resolve, reject, timer, clientSessionId: sessionId });
      try {
        client.ws.send(JSON.stringify({ type: 'rdp-control-call', id, method, params }));
      } catch (err: any) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err?.message || err)));
      }
    });
  }

  /** 组合步骤之间的可取消等待：用户停止 / 预算耗尽都会提前结束并抛错。 */
  private async pause(sessionId: string, budget: Budget, ms: number): Promise<void> {
    const slice = Math.min(ms, STEP_TIMEOUT_MS);
    const started = Date.now();
    while (Date.now() - started < slice) {
      this.throwIfCancelled(sessionId, budget);
      await sleep(Math.min(50, slice - (Date.now() - started)));
    }
    this.throwIfCancelled(sessionId, budget);
  }

  private throwIfCancelled(sessionId: string, budget: Budget): void {
    if (this.cancelled.has(sessionId)) throw new Error('RDP control cancelled');
    if (budget.remaining() <= 0) throw new Error(`RDP control timed out: budget exhausted (${budget.total}ms)`);
  }

  /** 一次调用完成「剪贴板 + Ctrl+L + Ctrl+V + Enter」，省掉 4 次模型往返。 */
  private async openUrl(sessionId: string, params: Record<string, any>, budget: Budget): Promise<any> {
    const url = String(params?.url || '').trim();
    if (!/^https?:\/\//i.test(url)) throw new Error('rdp_open_url requires a full http(s) URL');
    await this.callPrimitive(sessionId, 'clipboard', { text: url }, budget);
    await this.pause(sessionId, budget, 80);
    await this.callPrimitive(sessionId, 'key', { key: 'l', modifiers: ['ctrl'] }, budget);
    await this.pause(sessionId, budget, 80);
    await this.callPrimitive(sessionId, 'key', { key: 'v', modifiers: ['ctrl'] }, budget);
    await this.pause(sessionId, budget, 120);
    await this.callPrimitive(sessionId, 'key', { key: 'Enter' }, budget);
    return { opened: true, url };
  }

  /** 一次调用完成「剪贴板 + Ctrl+V」，适合长文本与非 ASCII 输入。 */
  private async paste(sessionId: string, params: Record<string, any>, budget: Budget): Promise<any> {
    const text = String(params?.text ?? '');
    await this.callPrimitive(sessionId, 'clipboard', { text }, budget);
    await this.pause(sessionId, budget, 80);
    await this.callPrimitive(sessionId, 'key', { key: 'v', modifiers: ['ctrl'] }, budget);
    return { pasted: true, length: text.length };
  }

  /**
   * 点击后可选追加一次截图，把「点击 + 观察」合成一次调用，省掉模型来回一轮。
   * screenshotParams 只透传截图相关字段，不污染 click 原子调用的参数。
   */
  private async clickWithScreenshot(sessionId: string, params: Record<string, any>, budget: Budget): Promise<any> {
    const { screenshot, screenshotQuality, screenshotRegion, ...clickParams } = params || {};
    const clicked = await this.callPrimitive(sessionId, 'click', clickParams, budget);
    if (!screenshot) return clicked;
    await this.pause(sessionId, budget, 120);
    const screenshotParams: Record<string, any> = {};
    if (screenshotQuality != null) screenshotParams.quality = screenshotQuality;
    if (screenshotRegion != null) screenshotParams.region = screenshotRegion;
    const shot = await this.callPrimitive(sessionId, 'screenshot', screenshotParams, budget);
    return { ...clicked, image: shot?.image, width: shot?.width, height: shot?.height, region: shot?.region };
  }

  /**
   * 一次调用完成「可选点击聚焦 → Ctrl+A → Ctrl+C → 读取剪贴板」。
   * 这是读文本最省 token 的路径：返回纯文本而非一张图片。
   */
  private async copyText(sessionId: string, params: Record<string, any>, budget: Budget): Promise<any> {
    if (params?.x != null && params?.y != null) {
      await this.callPrimitive(sessionId, 'click', { x: params.x, y: params.y }, budget);
      await this.pause(sessionId, budget, 80);
    }
    if (params?.selectAll !== false) {
      await this.callPrimitive(sessionId, 'key', { key: 'a', modifiers: ['ctrl'] }, budget);
      await this.pause(sessionId, budget, 60);
    }
    await this.callPrimitive(sessionId, 'key', { key: 'c', modifiers: ['ctrl'] }, budget);
    await this.pause(sessionId, budget, 150);
    const clip = await this.callPrimitive(sessionId, 'read_clipboard', {}, budget);
    const maxChars = clampInt(params?.maxChars, 1, 100000, 8000);
    const full = String(clip?.text || '');
    return { text: full.slice(0, maxChars), truncated: full.length > maxChars, length: full.length };
  }

  /**
   * 文字定位：优先走客户端 OCR（零 LLM 往返），未命中/不可用时回退 LLM 视觉。
   * region 限定时把截图内坐标平移回桌面坐标。
   */
  private async findText(sessionId: string, params: Record<string, any>, budget: Budget): Promise<any> {
    const text = String(params?.text || '').trim();
    if (!text) throw new Error('rdp_find_text requires a non-empty text');
    const index = clampInt(params?.index, 0, 50, 0);
    const region = params?.region;
    const ocrTimeout = clampInt(params?.ocrTimeoutMs, 1000, 20000, 8000);

    // ---- 快速路径：客户端 OCR ----
    if (params?.ocr !== false) {
      try {
        const ocrBudget = budget.slice(Math.min(ocrTimeout + 2000, 20000));
        const ocr = await this.callPrimitive(sessionId, 'ocr_find', {
          text,
          region,
          quality: 0.9,
          timeoutMs: ocrTimeout,
        }, ocrBudget);
        if (ocr?.available && Array.isArray(ocr.words) && ocr.words.length) {
          const matches = ocr.words.map((w: any) => ({
            text: w.text || text,
            x: Math.round(w.x),
            y: Math.round(w.y),
            bbox: {
              x: Math.round(w.bbox?.x ?? (w.x - Math.round((w.width || 10) / 2))),
              y: Math.round(w.bbox?.y ?? (w.y - Math.round((w.height || 10) / 2))),
              width: Math.round(w.width || 10),
              height: Math.round(w.height || 10),
            },
            confidence: w.confidence,
          }));
          return {
            ok: true,
            text,
            index,
            count: matches.length,
            matches,
            method: 'ocr',
          };
        }
      } catch { /* OCR 不可用或失败：回退 LLM */ }
    }

    // ---- 回退路径：LLM 视觉定位 ----
    if (!this.visionLocator) throw new Error('rdp_find_text requires OCR or a vision-capable LLM; neither is available');
    const screenshotParams: Record<string, any> = { quality: 0.9 };
    if (region) screenshotParams.region = region;
    const shot = await this.callPrimitive(sessionId, 'screenshot', screenshotParams, budget);
    if (typeof shot?.image !== 'string') throw new Error('rdp_find_text could not capture the screen');

    const controller = new AbortController();
    this.visionAbort.set(sessionId, controller);
    const timer = setTimeout(() => controller.abort(), Math.max(1000, budget.remaining() - 500));
    try {
      const matches = await this.visionLocator(shot.image, text, index, controller.signal);
      const offsetX = region ? clampInt(region.x, 0, 100000, 0) : 0;
      const offsetY = region ? clampInt(region.y, 0, 100000, 0) : 0;
      const absolute = (matches || []).map((m) => ({
        text: m.text || text,
        x: Math.round(m.x + offsetX),
        y: Math.round(m.y + offsetY),
        bbox: {
          x: Math.round(m.bbox.x + offsetX),
          y: Math.round(m.bbox.y + offsetY),
          width: Math.round(m.bbox.width),
          height: Math.round(m.bbox.height),
        },
        confidence: m.confidence,
      }));
      return {
        ok: absolute.length > 0,
        text,
        index,
        count: absolute.length,
        matches: absolute,
        screen: { width: shot?.width, height: shot?.height },
        ...(absolute.length ? {} : { error: `Text "${text}" not found on screen` }),
      };
    } finally {
      clearTimeout(timer);
      this.visionAbort.delete(sessionId);
    }
  }

  /** 定位文字后直接点击其中心，一次调用完成「找到 + 点击 + 可选观察」。 */
  private async clickText(sessionId: string, params: Record<string, any>, budget: Budget): Promise<any> {
    const located = await this.findText(sessionId, params, budget);
    if (!located.ok) return located;
    const match = located.matches[clampInt(params?.index, 0, located.matches.length - 1, 0)] || located.matches[0];
    const clicked = await this.clickWithScreenshot(sessionId, {
      x: match.x,
      y: match.y,
      button: params?.button,
      doubleClick: params?.doubleClick,
      screenshot: params?.screenshot,
    }, budget);
    return { ...clicked, located: { text: located.text, x: match.x, y: match.y, bbox: match.bbox, count: located.count } };
  }

  /**
   * 顺序执行多个原子工具；禁止嵌套 batch / wait_for，避免超时叠乘。
   * timeoutMs 是整批的总预算。步骤失败时默认停止，但已执行步骤的结果随错误一起返回，
   * 让调用方知道哪些动作已经真实发生在远程桌面上。
   */
  private async batch(sessionId: string, params: Record<string, any>, budget: Budget): Promise<any> {
    const steps = params?.steps;
    if (!Array.isArray(steps) || !steps.length) throw new Error('rdp_batch requires a non-empty steps array');
    if (steps.length > 20) throw new Error('rdp_batch allows at most 20 steps');
    const stopOnError = params?.stopOnError !== false;
    const results: any[] = [];
    for (let i = 0; i < steps.length; i++) {
      this.throwIfCancelled(sessionId, budget);
      const step = steps[i] || {};
      const method = normalizeRdpMethod(step.tool ?? step.method);
      if (!method) throw new Error(`rdp_batch step ${i + 1}: unknown tool ${String(step.tool ?? step.method)}`);
      if (method === 'batch' || method === 'wait_for') {
        throw new Error(`rdp_batch step ${i + 1}: ${method} cannot be nested in a batch`);
      }
      // batch 子步骤同样受会话类型约束：桌面 batch 里不能夹带 adb_shell，Android batch 里不能夹带 rdp_clipboard
      const sessionKind = this.clients.get(sessionId)?.kind === 'adb' ? 'adb' : 'rdp';
      if (!guiMethodAllowed(sessionKind, method)) {
        throw new Error(`rdp_batch step ${i + 1}: ${method} is not available on ${sessionKind === 'adb' ? 'Android' : 'desktop'} sessions`);
      }
      const stepBudget = budget.slice(STEP_TIMEOUT_MS);
      try {
        const result = await this.callPrimitive(sessionId, method, step.params || {}, stepBudget);
        results.push({ index: i, method, ok: true, result });
      } catch (err: any) {
        const message = String(err?.message || err);
        results.push({ index: i, method, ok: false, error: message });
        // 预算耗尽 / 用户取消 / 桌面断连属于通道级故障，不再继续
        if (this.cancelled.has(sessionId) || budget.remaining() <= 0 || !this.isAlive(sessionId)) {
          throw new BatchFailure(`rdp_batch aborted at step ${i + 1} (${method}): ${message}`, results, i, false);
        }
        if (stopOnError) {
          throw new BatchFailure(`rdp_batch step ${i + 1} (${method}) failed: ${message}`, results, i, true);
        }
      }
    }
    return { ok: true, results, completed: results.length };
  }

  /** 轮询截图直到画面稳定，替代固定 sleep + screenshot。timeoutMs 是整个轮询的总预算。 */
  private async waitFor(sessionId: string, params: Record<string, any>, budget: Budget): Promise<any> {
    const requested = clampInt(params?.timeoutMs, 1000, 30000, 8000);
    const timeout = Math.min(requested, budget.total);
    const interval = clampInt(params?.intervalMs, 100, 2000, 400);
    const stableFrames = clampInt(params?.stableFrames, 1, 5, 2);
    const started = Date.now();
    let last: any;
    let lastImage = '';
    let stableCount = 0;
    let frames = 0;

    while (Date.now() - started < timeout) {
      this.throwIfCancelled(sessionId, budget);
      const frameTimeout = Math.min(POLL_FRAME_TIMEOUT_MS, timeout - (Date.now() - started));
      if (frameTimeout <= 0) break;
      try {
        last = await this.callPrimitive(sessionId, 'screenshot', params?.screenshotParams || {}, budget.slice(frameTimeout));
        frames++;
      } catch (err: any) {
        if (this.cancelled.has(sessionId)) throw err;
        // 单帧超时：继续轮询直到总预算用完，由最后一次成功帧决定 stable
      }
      const image = typeof last?.image === 'string' ? last.image : '';
      if (image && image === lastImage) {
        stableCount++;
      } else {
        stableCount = image ? 1 : 0;
        lastImage = image;
      }
      if (image && stableCount >= stableFrames) {
        return { ...last, stable: true, frames, elapsedMs: Date.now() - started };
      }
      await this.pause(sessionId, budget, interval);
    }
    if (!last) throw new Error('rdp_wait_for could not capture any frame before timeout');
    return { ...last, stable: false, frames, elapsedMs: Date.now() - started, reason: 'screen kept changing or frames timed out' };
  }

  /** 通知前端取消当前正在执行的动作（配合 ai-agent-stop 使用）。 */
  cancel(sessionId: string): void {
    this.cancelled.add(sessionId);
    this.visionAbort.get(sessionId)?.abort();
    const client = this.clients.get(sessionId);
    if (!client || !this.isAlive(sessionId)) return;
    try { client.ws.send(JSON.stringify({ type: 'rdp-control-cancel' })); } catch { /* ignore */ }
    // 正在等待中的原子调用不必等到超时：最多再给 CANCEL_DRAIN_MS 让前端回包
    const inflight: Array<[string, PendingCall]> = [];
    for (const [id, pending] of this.pending) {
      if (pending.clientSessionId !== sessionId) continue;
      inflight.push([id, pending]);
    }
    for (const [id, pending] of inflight) {
      clearTimeout(pending.timer);
      this.pending.delete(id);
      const drain = setTimeout(() => {
        this.pending.delete(id);
        pending.reject(new Error('RDP control cancelled'));
      }, CANCEL_DRAIN_MS);
      drain.unref?.();
      this.pending.set(id, { ...pending, timer: drain as any });
    }
  }

  private findSessionByWs(ws: any): string | undefined {
    for (const [sessionId, client] of this.clients) {
      if (client.ws === ws) return sessionId;
    }
    return undefined;
  }

  private rejectAllForSession(sessionId: string, reason: string): void {
    for (const [id, pending] of this.pending) {
      if (pending.clientSessionId !== sessionId) continue;
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(new Error(reason));
    }
  }
}
