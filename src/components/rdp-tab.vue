<template>
  <div class="rdp-tab" ref="rootEl">
    <div class="rdp-toolbar">
      <span class="rdp-title"><i class="bi bi-display me-1"></i>{{ connection?.name || '远程桌面' }}</span>
      <span class="rdp-status" :class="status">{{ statusText }}</span>
      <button class="rdp-btn" :title="t('rdp.paste')" @click="pasteClipboard" :disabled="status !== 'connected'">
        <i class="bi bi-clipboard"></i>
      </button>
      <button class="rdp-btn" title="上传文件到远程桌面" @click="openFilePicker" :disabled="status !== 'connected'">
        <i class="bi bi-upload"></i>
      </button>
      <button class="rdp-btn" title="下载远程文件" @click="fileTransfer.downloadFiles()" :disabled="status !== 'connected' || pendingDownloads.length === 0">
        <i class="bi bi-download"></i>
      </button>
      <button class="rdp-btn" :title="t('rdp.screenshot')" @click="saveScreenshot" :disabled="status !== 'connected'">
        <i class="bi bi-camera"></i>
      </button>
      <button
        class="rdp-btn"
        :class="{ recording: isRecording }"
        :title="recorderSupported ? (isRecording ? t('rdp.stopRecord') : t('rdp.startRecord')) : t('rdp.recordUnsupported')"
        @click="toggleRecording"
        :disabled="status !== 'connected' || !recorderSupported"
      >
        <i class="bi" :class="isRecording ? 'bi-stop-circle' : 'bi-record-circle'"></i>
      </button>
      <span v-if="isRecording" class="rdp-rec-indicator">
        <i class="bi bi-record-circle"></i>{{ recordTimeText }} · {{ recordSizeText }}
      </span>
      <button class="rdp-btn" :title="t('rdp.reconnect')" @click="reconnect">
        <i class="bi bi-arrow-clockwise"></i>
      </button>
      <button v-if="status === 'connected'" class="rdp-btn" :class="{ active: showAIChat }" title="AI 操作桌面" @click="showAIChat = !showAIChat">
        <i class="bi bi-robot"></i>
      </button>
      <button
        v-if="status === 'connected'"
        class="rdp-btn"
        :class="{ active: aiOverlayEnabled }"
        :title="t('rdp.aiOverlay')"
        @click="toggleAiOverlay"
      >
        <i class="bi bi-binoculars"></i>
      </button>
      <button v-if="chatAvailable && status === 'connected'" class="rdp-btn" title="添加到 AI 对话" @click="handleAddToChat">
        <i class="bi bi-chat-square-text"></i>
      </button>
      <button class="rdp-btn" :title="isFullscreen ? t('rdp.exitFullscreen') : t('rdp.fullscreen')" @click="toggleFullscreen">
        <i class="bi" :class="isFullscreen ? 'bi-fullscreen-exit' : 'bi-fullscreen'"></i>
      </button>
      <input ref="fileInputRef" type="file" multiple class="rdp-file-input" @change="onFilesSelected" />
      <!-- 隐藏的可编辑粘贴接收层：浏览器只对可编辑元素可靠派发携带 files 的 paste 事件。
           Cmd/Ctrl+V 时临时聚焦它，拿到文件后再转回 canvas。 -->
      <textarea ref="pasteSinkRef" class="rdp-paste-sink" tabindex="-1" aria-hidden="true"></textarea>
    </div>
    <div class="rdp-body">
      <div class="rdp-viewport" ref="viewportEl">
        <canvas ref="canvasEl" class="rdp-canvas" tabindex="0"></canvas>
        <canvas ref="overlayCanvasEl" class="rdp-overlay-canvas"></canvas>
      </div>
      <div v-show="showAIChat" class="rdp-ai-wrapper">
        <div class="rdp-ai-shell-bar">
          <span class="rdp-ai-shell-label">Shell</span>
          <select v-model="boundShell" @change="onShellBindChange" :disabled="shellLoading">
            <option value="">不绑定</option>
            <option v-for="s in shellSessions" :key="s.sessionId" :value="s.sessionId">
              {{ s.name || s.sessionId }}
            </option>
          </select>
          <button class="rdp-btn" title="刷新终端会话" @click="loadShellSessions">↻</button>
        </div>
        <div class="rdp-ai-chat">
          <AIChat
            ref="aiChatRef"
            :sessionId="aiSessionId"
            :sessionName="connection?.name || '远程桌面'"
            :connectionId="connection?.id"
            :isOpen="showAIChat"
            :getRdpContext="getRdpContext"
            @close="showAIChat = false"
            @ws-send="handleAISend"
            @terminal-command="handleAIChatCommand"
            @open-settings="$emit('open-ai-settings')"
          />
        </div>
      </div>
    </div>
    <div v-if="status === 'connecting'" class="rdp-overlay">
      <div class="spinner-border spinner-border-sm me-2"></div>{{ t('rdp.connecting') }}
    </div>
    <div v-if="status === 'error'" class="rdp-overlay rdp-error">
      <i class="bi bi-exclamation-triangle me-2"></i>{{ errorMessage || t('rdp.connectFailed') }}
    </div>
    <div v-if="status === 'disconnected' && hasConnectedOnce" class="rdp-overlay rdp-disconnected">
      <i class="bi bi-wifi-off me-2"></i>{{ errorMessage || t('rdp.disconnected') }}
      <button class="rdp-btn ms-3" @click="reconnect">{{ t('rdp.reconnect') }}</button>
    </div>
    <div v-if="status === 'connected' && transferItems.length > 0" class="rdp-ft-panel">
      <div class="rdp-ft-header"><i class="bi bi-arrow-left-right me-1"></i>文件传输</div>
      <div class="rdp-ft-items">
        <div v-for="(item, i) in transferItems" :key="i" class="rdp-ft-item">
          <span class="rdp-ft-name" :title="item.name">{{ item.name }}</span>
          <span class="rdp-ft-state">{{ item.status }}</span>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import initWasm, {
  SessionBuilder, DesktopSize, Extension, DeviceEvent, InputTransaction, ClipboardData, setup,
} from 'ironrdp-wasm';
import type { Session } from 'ironrdp-wasm';
import { scancodeFor, isMacClient } from '@/utils/rdp-wasm-input';
import { useRdpFileTransfer } from '@/utils/useRdpFileTransfer';
import AIChat from '@/components/ai-chat/index.vue';
import { getSessions } from '@/service/terminal';
import { bindAIShell, getAIBoundShell } from '@/service/ai';
import {
  attachTerminalToChat,
  initChatContextBridge,
  isChatContextAvailable,
  onChatContextAvailability,
} from '@/utils/vscode-mcp';
import { connectWithTunnelCapture } from '@/utils/rdp-ws-capture';
import { readClipboard, writeClipboard } from '@/utils/vscode-clipboard';
import { ocrFindText } from '@/utils/rdp-ocr';
import { toast } from '@/utils/toast';
import { createRdpRecorder, isRecorderSupported } from '@/utils/rdp-recorder';
import type { RdpRecorder, RdpRecorderState } from '@/utils/rdp-recorder';
import { saveBlob, timestampedFileName } from '@/utils/save-blob';
import { createRdpAiOverlay } from '@/utils/rdp-ai-overlay';
import type { RdpAiOverlay } from '@/utils/rdp-ai-overlay';
import { getVscodeParentOrigin, isVscodeThemeHost } from '@/utils/vscode-theme';
import type { ConnectionEntity } from '@/typings/connection';

const props = defineProps<{
  tabId: string;
  connection?: ConnectionEntity;
  active: boolean;
}>();

const emit = defineEmits<{
  (e: 'status-change', status: 'connecting' | 'connected' | 'disconnected' | 'error' | 'reconnecting', sessionId?: string): void;
  (e: 'open-ai-settings'): void;
}>();

const { t } = useI18n();

const rootEl = ref<HTMLElement | null>(null);
const viewportEl = ref<HTMLElement | null>(null);
const canvasEl = ref<HTMLCanvasElement | null>(null);
const overlayCanvasEl = ref<HTMLCanvasElement | null>(null);
const aiOverlayEnabled = ref(true);
let aiOverlay: RdpAiOverlay | null = null;
const aiChatRef = ref<any>(null);
const showAIChat = ref(false);
const aiSessionId = computed(() => `rdp-${props.tabId}`);
const shellSessions = ref<any[]>([]);
const boundShell = ref('');
const shellLoading = ref(false);
const chatAvailable = ref(isChatContextAvailable());
const pasteSinkRef = ref<HTMLTextAreaElement | null>(null);
const fileInputRef = ref<HTMLInputElement | null>(null);
const status = ref<'connecting' | 'connected' | 'disconnected' | 'error'>('connecting');
const errorMessage = ref('');

let session: Session | null = null;
// 文件传输状态与 WASM 回调封装在 composable 中；getSession 用函数传入以跟随重连后的新会话
const fileTransfer = useRdpFileTransfer(
  () => session,
  (msg) => setStatus('error', msg)
);
const { transferItems, pendingDownloads } = fileTransfer;

const statusText = computed(() => {
  if (status.value === 'connecting') return t('tab.connecting');
  if (status.value === 'connected') return t('tab.connected');
  if (status.value === 'error') return t('tab.error');
  return t('tab.disconnected');
});

// ===== 截图保存 / 录屏 =====
const recorderSupported = isRecorderSupported();
const isRecording = ref(false);
const recordElapsed = ref(0);
const recordBytes = ref(0);
const recordTimeText = computed(() => {
  const total = Math.floor(recordElapsed.value / 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(Math.floor(total / 60))}:${p(total % 60)}`;
});
const recordSizeText = computed(() => {
  const mb = recordBytes.value / (1024 * 1024);
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.max(1, Math.round(recordBytes.value / 1024))} KB`;
});
let recorder: RdpRecorder | null = null;

function ensureAiOverlay(): RdpAiOverlay {
  if (!aiOverlay) {
    aiOverlay = createRdpAiOverlay({
      getCanvas: () => canvasEl.value,
      getOverlayCanvas: () => overlayCanvasEl.value,
    });
  }
  aiOverlay.setEnabled(aiOverlayEnabled.value);
  return aiOverlay;
}

function toggleAiOverlay() {
  aiOverlayEnabled.value = !aiOverlayEnabled.value;
  const overlay = ensureAiOverlay();
  overlay.syncSize();
  overlay.setEnabled(aiOverlayEnabled.value);
}

function onRecorderState(s: RdpRecorderState) {
  isRecording.value = s.recording;
  recordElapsed.value = s.elapsedMs;
  recordBytes.value = s.bytes;
  ensureAiOverlay().setRecording(s.recording);
}

function ensureRecorder(): RdpRecorder | null {
  if (recorder) return recorder;
  recorder = createRdpRecorder({
    getCanvas: () => canvasEl.value,
    // 录屏始终录合成画布：开关开着时把 AI 操作标记一起录进去
    getRecordCanvas: () => ensureAiOverlay().getCompositeCanvas(),
    namePrefix: props.connection?.name || props.connection?.host || 'remote',
    onState: onRecorderState,
    onSaved: (filename) => toast.success(`${t('rdp.recordSaved')}: ${filename}`),
    onError: (msg) => toast.error(msg),
  });
  return recorder;
}

/** 截图保存：叠加层开启时保存用户实际看到的画面（RDP 画面 + AI 标记） */
function captureForSave(): HTMLCanvasElement | null {
  const canvas = canvasEl.value;
  if (!canvas) return null;
  if (!aiOverlayEnabled.value || !overlayCanvasEl.value) return canvas;
  aiOverlay?.syncSize();
  const out = document.createElement('canvas');
  out.width = canvas.width;
  out.height = canvas.height;
  const ctx = out.getContext('2d');
  if (!ctx) return canvas;
  ctx.drawImage(canvas, 0, 0);
  ctx.drawImage(overlayCanvasEl.value, 0, 0);
  return out;
}

/** 整屏无损 PNG 截图，保存到本地 */
function saveScreenshot() {
  const canvas = captureForSave();
  if (!canvas || status.value !== 'connected') return;
  canvas.toBlob((blob) => {
    if (!blob) { toast.error(t('rdp.screenshotFailed')); return; }
    const filename = timestampedFileName(`aicmd-rdp-${props.connection?.name || props.connection?.host || 'remote'}`, 'png');
    void saveBlob(blob, filename).then((saved) => {
      if (saved) toast.success(`${t('rdp.screenshotSaved')}: ${filename}`);
    }).catch((err: any) => toast.error(`${t('rdp.screenshotFailed')}: ${err?.message || String(err)}`));
  }, 'image/png');
}

function toggleRecording() {
  const r = ensureRecorder();
  if (!r) return;
  if (r.isRecording()) {
    r.stop();
  } else {
    // captureStream 会锁定当前轨道尺寸，启动前先让合成画布与桌面同尺寸
    ensureAiOverlay().syncSize();
    if (r.start()) toast.info(t('rdp.recordStarted'));
  }
}

let wasmReady = false;
let connecting = false;
let disposed = false;
// 每次 cleanup / 新 start 递增，用于丢弃已被取代的异步连接结果（reconnect 时旧
// builder.connect() 可能仍在飞行中，回来后不能覆盖新会话或错误状态）
let startSeq = 0;
let domListeners: Array<{ target: EventTarget; type: string; handler: EventListener; options?: any }> = [];
let resizeObserver: ResizeObserver | null = null;
let chatCapabilityUnsub: (() => void) | null = null;

// 本地剪贴板文本缓存：在 copy 事件与点击远程画布时提前刷新。
// Ctrl+V 时必须「同步」把内容推入 RDP 事件队列再发 V 键——若等异步读取完成
// 才发 V 键，keyup 会先于 keydown 到达远程，粘贴不会触发。
let cachedClipboardText = '';
// 剪贴板读取是异步的，多次刷新可能乱序返回；用序号只接受最新一次的结果
let clipboardFetchSeq = 0;

// 剪贴板状态（文件传输状态已移至 useRdpFileTransfer）
let clipboardReady = false;

// 全屏：优先原生 Fullscreen API；VSCode 跨源 iframe 等受限宿主里 requestFullscreen
// 会被拒绝，降级为 CSS fixed 覆盖整个视口（行为一致，只是不进入系统全屏）
const isFullscreen = ref(false);
// 只在「曾经连上过」之后才显示断开提示，避免连接失败时同时弹出 error 与 disconnected
const hasConnectedOnce = ref(false);
let cssFullscreen = false;
let fullscreenChangeHandler: (() => void) | null = null;
let fullscreenKeyHandler: ((e: KeyboardEvent) => void) | null = null;

/** IronRDP-WASM 的 IronError.kind() 是数字枚举，转成可读文案 */
const IRON_ERROR_KIND: Record<number, string> = {
  0: '未知错误',
  1: '密码错误',
  2: '登录失败',
  3: '访问被拒绝',
  4: 'RDCleanPath 隧道错误',
  5: '代理连接失败',
  6: '协议协商失败',
};

/** 隧道服务端回的 RDCleanPath 标准原因码（ironrdp-rdcleanpath），与 server/service/rdp-tunnel.service.ts 对应 */
const RDP_TUNNEL_REASON: Record<number, string> = {
  1: '连接 RDP 服务器失败',
  100: '隧道凭证已过期',
  103: '无法连接到 RDP 服务器',
  104: 'RDP 服务器域名解析失败',
  105: '与 RDP 服务器 TLS 握手失败',
};

/** Windows Sockets 错误码文案；服务端在 macOS/Linux 上由 errno 反向映射得到同一套码 */
const WSA_ERROR_TEXT: Record<number, string> = {
  10013: '权限不足',
  10050: '网络已断开',
  10051: '网络不可达',
  10053: '连接被中止',
  10054: '连接被重置',
  10060: '连接超时',
  10061: '连接被拒绝（端口未监听或被防火墙拦截）',
  10064: '主机已宕机',
  10065: '无路由到主机',
  11001: '主机名解析失败',
  11002: '域名解析暂时失败',
  11003: '域名解析失败',
  11004: '域名没有可用地址',
};

/** 把隧道错误明细翻成用户能据此行动的一句话；没有明细时返回 null */
function describeTunnelError(detail: any): string | null {
  const code = typeof detail.errorCode === 'number' ? detail.errorCode : undefined;
  const wsa = typeof detail.wsaErrorCode === 'number' ? detail.wsaErrorCode : undefined;
  const reason = code != null ? RDP_TUNNEL_REASON[code] : undefined;
  const wsaText = wsa != null ? WSA_ERROR_TEXT[wsa] : undefined;
  if (reason && wsaText) {
    // 同一局域网内的主机秒级返回「无路由」，而 ping / telnet 又能通时，通常是运行后端进程的
    // 应用没有「本地网络」访问权（macOS 隐私设置），或被代理 / 防火墙软件按进程拦截
    const hint = wsa === 10065 ? '（若目标就在同一局域网，请检查运行本插件的 IDE 是否被允许访问「本地网络」，以及代理 / 防火墙软件的拦截记录）' : '';
    return `${reason}：${wsaText}${hint}`;
  }
  if (reason) {
    return code === 103 ? `${reason}（请检查主机地址、网络和目标机是否在线）` : reason;
  }
  return wsaText || null;
}

/** IronError 是 wasm_bindgen 包装对象，没有 message，需主动调用它的方法取信息 */
function formatIronError(e: any): string | null {
  if (!e || typeof e !== 'object') return null;
  if (typeof e.backtrace !== 'function' && typeof e.kind !== 'function') return null;

  const parts: string[] = [];
  try {
    if (typeof e.kind === 'function') {
      const kind = e.kind();
      parts.push(IRON_ERROR_KIND[kind] || `错误类型 ${kind}`);
    }
  } catch { /* 指针已释放或非 IronError，忽略 */ }

  try {
    if (typeof e.backtrace === 'function') {
      const trace = e.backtrace();
      if (typeof trace === 'string' && trace.trim()) {
        // anyhow backtrace 末尾是长堆栈，只保留错误链本身（Caused by 也一并带上）
        const lines = trace.split('\n').map(line => line.trim()).filter(Boolean);
        const stackAt = lines.findIndex(line => /^Stack backtrace:/i.test(line));
        const head = (stackAt >= 0 ? lines.slice(0, stackAt) : lines).slice(0, 5).join(' / ');
        if (head) parts.push(head);
      }
    }
  } catch { /* 忽略 */ }

  try {
    if (typeof e.rdcleanpathDetails === 'function') {
      const detail = e.rdcleanpathDetails();
      if (detail) {
        const bits: string[] = [];
        const add = (value: unknown, label: string) => {
          if (typeof value === 'number') bits.push(`${label}=${value}`);
        };
        add(detail.errorCode, 'code');
        add(detail.httpStatusCode, 'http');
        add(detail.tlsAlertCode, 'tls');
        add(detail.wsaErrorCode, 'wsa');
        if (bits.length) parts.push(`RDCleanPath(${bits.join(', ')})`);
        // 原因文案放在最前：wasm 自带的 backtrace 只有「general error (code 1)」这类泛化描述
        const reason = describeTunnelError(detail);
        if (reason) parts.splice(1, 0, reason);
      }
    }
  } catch { /* 忽略 */ }

  return parts.length ? parts.join('：') : null;
}

function formatError(e: any): string {
  if (e == null) return '未知错误';
  if (typeof e === 'string') return e;
  if (typeof e === 'object') {
    const iron = formatIronError(e);
    if (iron) return iron;
    const msg = e.message || e.msg || e.reason || e.description;
    if (typeof msg === 'string' && msg) return msg;
    if (e.cause) return formatError(e.cause);
    // WASM / WebSocket 抛出的普通对象常没有 message，String() 只会得到
    // [object Object]，把可读字段序列化出来便于定位连接失败原因。
    try {
      const json = JSON.stringify(e);
      if (json && json !== '{}') return json;
    } catch { /* 循环引用或不可序列化对象，走最后的 String() */ }
  }
  return String(e);
}

function isElectronIPC(): boolean {
  return !!((window as any).electronAPI?.isElectron && (window as any).electronAPI?.isPackaged);
}

/** 获取 WASM 客户端连接用的 WebSocket 代理地址 */
async function getProxyAddress(): Promise<string> {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  if (isElectronIPC()) {
    const api = (window as any).electronAPI?.api;
    if (api?.getRdpProxyUrl) {
      // 必须传 connectionId：主进程的 /ws/rdp 缺少它时会以 1008 关闭连接
      const url = await api.getRdpProxyUrl(props.connection?.id);
      if (!url) throw new Error('RDP 本地代理尚未就绪，请稍后重试');
      return url;
    }
    throw new Error('当前 Electron 版本不支持 RDP 代理地址接口，请升级客户端');
  }
  const token = new URLSearchParams(location.search).get('token');
  const q = new URLSearchParams();
  if (props.connection?.id) q.set('connectionId', props.connection.id);
  if (token) q.set('token', token);
  return `${protocol}//${location.host}/ws/rdp?${q.toString()}`;
}

async function ensureWasm(): Promise<void> {
  if (wasmReady) return;
  try { setup('warn'); } catch { /* setup 可重复调用，忽略 */ }
  // 显式指定 wasm 路径：dev / 构建产物 / Electron / VSCode 四种模式统一为
  // /public/rdp_client_bg.wasm（构建时由 Vite 输出到此，dev 由中间件映射）。
  const base = (window as any).__AICMD_BASE__ || '';
  // wasm-bindgen 新版要求传 { module_or_path } 对象，直接传 URL 会触发弃用警告
  await initWasm({ module_or_path: `${base}/public/rdp_client_bg.wasm` });
  wasmReady = true;
}

function setStatus(s: typeof status.value, err?: string) {
  status.value = s;
  if (err) errorMessage.value = err;
  // 远程断开 / 出错时自动收尾录屏，保留已录制内容
  if ((s === 'disconnected' || s === 'error') && recorder?.isRecording()) recorder.stop();
  emit('status-change', s);
}

function applyInput(tx: InputTransaction) {
  try { session?.applyInputs(tx); } catch { /* ignore transient input errors */ }
}

// ===== AI 控制通道：与主终端共用 /ws/terminal（Electron 生产走 IPC） =====
let aiWs: any = null;
let aiIPCActive = false;
let aiReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let controlCancelled = false;

function sendAIMessage(msg: any) {
  if (!aiWs || aiWs.readyState !== 1) return false;
  try {
    if (aiIPCActive) (window as any).electronAPI.terminalIPC.send(msg);
    else aiWs.send(JSON.stringify(msg));
    return true;
  } catch { return false; }
}

function handleAISend(msg: any) {
  sendAIMessage(msg);
}

function connectAIChannel() {
  if (aiWs && aiWs.readyState === 1) return;
  if (isElectronIPC()) {
    const ipc = (window as any).electronAPI.terminalIPC;
    aiIPCActive = true;
    aiWs = { readyState: 1 } as any;
    const remove = ipc.onMessage((msg: any) => handleAIChannelMessage(msg));
    (aiWs as any).dispose = remove;
    registerRdpControl();
    return;
  }
  aiIPCActive = false;
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const token = new URLSearchParams(location.search).get('token');
  const wsUrl = `${protocol}//${location.host}/ws/terminal${token ? `?token=${encodeURIComponent(token)}` : ''}`;
  aiWs = new WebSocket(wsUrl);
  aiWs.onopen = () => registerRdpControl();
  aiWs.onmessage = (event: MessageEvent) => {
    let msg: any;
    try { msg = JSON.parse(String(event.data)); } catch { return; }
    handleAIChannelMessage(msg);
  };
  aiWs.onclose = () => {
    if (!disposed && status.value === 'connected') {
      aiReconnectTimer = setTimeout(connectAIChannel, 1500);
    }
  };
  aiWs.onerror = () => { /* onclose 负责重连 */ };
}

function registerRdpControl() {
  sendAIMessage({
    type: 'rdp-control-register',
    data: {
      sessionId: aiSessionId.value,
      connectionId: props.connection?.id,
      name: props.connection?.name,
      host: props.connection?.host,
      username: props.connection?.username,
    },
  });
}

function cleanupAIChannel() {
  if (aiReconnectTimer) { clearTimeout(aiReconnectTimer); aiReconnectTimer = null; }
  if (!aiWs) return;
  try { (aiWs as any).dispose?.(); } catch { /* ignore */ }
  try { aiWs.close?.(); } catch { /* ignore */ }
  aiWs = null;
}

function handleAIChannelMessage(msg: any) {
  if (!msg) return;
  switch (msg.type) {
    case 'rdp-control-call':
      void executeRdpControl(msg.id, msg.method, msg.params || {});
      break;
    case 'rdp-control-cancel':
      controlCancelled = true;
      break;
    case 'ai-agent-event':
      if (aiChatRef.value && (!msg.sessionId || msg.sessionId === aiSessionId.value)) {
        aiChatRef.value.handleAgentEvent(msg.event);
      }
      break;
  }
}

interface ScreenshotRegion { x: number; y: number; width: number; height: number }
interface ScreenshotFrame {
  image: string;
  width: number;
  height: number;
  /** dedupe=true 且画面与上次交付一致时为 true，image 为空字符串 */
  unchanged?: boolean;
  /** dedupe=true 且画面变化时，变化区域的桌面像素 bbox */
  diffRegion?: ScreenshotRegion | null;
}

// ===== 截图帧指纹：低分辨率灰度采样，用于帧去重与变化区域检测 =====
// 只在客户端做，不产生任何 token；全屏 1280x800 缩到 32x20 = 640 字节。
const FRAME_SIG_W = 32;
const FRAME_SIG_H = 20;
let frameSigCanvas: HTMLCanvasElement | undefined;
/** 最近一次「交付给 AI 的截图」指纹；去重只跟已交付的帧比，避免中间态误判 */
let deliveredFrameSig: Uint8Array | undefined;

function computeFrameSig(source: HTMLCanvasElement): Uint8Array | undefined {
  try {
    if (!frameSigCanvas) {
      frameSigCanvas = document.createElement('canvas');
      frameSigCanvas.width = FRAME_SIG_W;
      frameSigCanvas.height = FRAME_SIG_H;
    }
    const ctx = frameSigCanvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return undefined;
    ctx.drawImage(source, 0, 0, FRAME_SIG_W, FRAME_SIG_H);
    const data = ctx.getImageData(0, 0, FRAME_SIG_W, FRAME_SIG_H).data;
    const sig = new Uint8Array(FRAME_SIG_W * FRAME_SIG_H);
    for (let i = 0; i < sig.length; i++) {
      const p = i * 4;
      sig[i] = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
    }
    return sig;
  } catch {
    return undefined;
  }
}

/** 比较两帧指纹：全等返回 null；否则返回变化区域的桌面像素 bbox。 */
function frameDiff(prev: Uint8Array, next: Uint8Array, width: number, height: number): ScreenshotRegion | null {
  if (prev.length !== next.length) return { x: 0, y: 0, width, height };
  let minX = FRAME_SIG_W, minY = FRAME_SIG_H, maxX = -1, maxY = -1;
  const THRESHOLD = 12; // 灰度差阈值，忽略光标闪烁与 JPEG 抖动
  for (let i = 0; i < next.length; i++) {
    if (Math.abs(prev[i] - next[i]) <= THRESHOLD) continue;
    const x = i % FRAME_SIG_W;
    const y = Math.floor(i / FRAME_SIG_W);
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  if (maxX < 0) return null;
  // 缩略坐标回填到桌面像素，并向外扩一格避免边界裁切
  const x = Math.max(0, Math.floor((minX / FRAME_SIG_W) * width) - 16);
  const y = Math.max(0, Math.floor((minY / FRAME_SIG_H) * height) - 16);
  const x2 = Math.min(width, Math.ceil(((maxX + 1) / FRAME_SIG_W) * width) + 16);
  const y2 = Math.min(height, Math.ceil(((maxY + 1) / FRAME_SIG_H) * height) + 16);
  return { x, y, width: Math.max(1, x2 - x), height: Math.max(1, y2 - y) };
}

/**
 * 抓取当前桌面画面：region 为空时返回整屏（坐标与 canvas 原始像素 1:1），
 * 否则裁剪出一块（返回的 width/height 是裁剪后尺寸，供调用方换算坐标）。
 *
 * dedupe=true 时附带帧指纹比对结果：
 *  - unchanged=true 且无 image：画面与上次交付完全一致，调用方不应把图片送给 AI；
 *  - diffRegion：变化区域的桌面像素 bbox，供 AI 决定是否用 region 细看。
 */
function captureScreenshotFrame(
  quality?: number,
  region?: ScreenshotRegion,
  dedupe?: boolean,
): ScreenshotFrame | undefined {
  const canvas = canvasEl.value;
  if (!canvas || !canvas.width || !canvas.height) return undefined;
  try {
    // 默认 0.6：视觉信息足够布局/图标识别，图片 token 比 0.7 更低。
    const q = Math.min(1, Math.max(0.1, Number(quality) || 0.6));
    let source: HTMLCanvasElement = canvas;
    let width = canvas.width;
    let height = canvas.height;
    if (region) {
      const x = Math.max(0, Math.min(canvas.width - 1, Math.round(Number(region.x) || 0)));
      const y = Math.max(0, Math.min(canvas.height - 1, Math.round(Number(region.y) || 0)));
      width = Math.max(1, Math.min(canvas.width - x, Math.round(Number(region.width) || canvas.width)));
      height = Math.max(1, Math.min(canvas.height - y, Math.round(Number(region.height) || canvas.height)));
      const crop = document.createElement('canvas');
      crop.width = width;
      crop.height = height;
      crop.getContext('2d')?.drawImage(canvas, x, y, width, height, 0, 0, width, height);
      source = crop;
    }
    const frame: ScreenshotFrame = { image: source.toDataURL('image/jpeg', q), width, height };
    if (dedupe) {
      const sig = computeFrameSig(source);
      if (sig && deliveredFrameSig) {
        const diff = frameDiff(deliveredFrameSig, sig, width, height);
        if (!diff) {
          frame.image = ''; // 未变化：不交付图片，省掉图片 token
          frame.unchanged = true;
          frame.diffRegion = null;
          return frame;
        }
        frame.diffRegion = region
          ? { x: diff.x + region.x, y: diff.y + region.y, width: diff.width, height: diff.height }
          : diff;
      }
      if (sig) deliveredFrameSig = sig;
    }
    return frame;
  } catch {
    return undefined;
  }
}

/** 整屏 JPEG data URI；给 AI 对话上下文 / 首屏快照用（只需要图，不需要尺寸） */
function captureScreenshot(): string | undefined {
  return captureScreenshotFrame()?.image;
}

function getRdpContext(): { text?: string; screenshot?: string } | undefined {
  if (status.value !== 'connected') return undefined;
  const conn = props.connection;
  const canvas = canvasEl.value;
  return {
    text: [
      `Remote desktop: ${conn?.name || ''} (${conn?.host || ''})`,
      canvas ? `Desktop size: ${canvas.width}x${canvas.height}` : '',
      `User: ${conn?.username || ''}`,
    ].filter(Boolean).join('\n'),
    screenshot: captureScreenshot(),
  };
}

/** 把当前 RDP 桌面作为可操作上下文加入外部 AI 编辑器对话 */
function handleAddToChat() {
  const conn = props.connection;
  const ctx = getRdpContext();
  attachTerminalToChat({
    sessionId: aiSessionId.value,
    sessionName: conn?.name || '远程桌面',
    connectionId: String(conn?.id ?? ''),
    connectionType: 'rdp',
    host: conn?.host,
    username: conn?.username,
    snapshot: ctx?.text || '',
    snapshotImage: ctx?.screenshot || '',
    sessionKind: 'rdp',
  });
}

/** 加载当前已连接的终端会话，供 AI 面板选择绑定 */
async function loadShellSessions() {
  shellLoading.value = true;
  try {
    const [sessions, bound] = await Promise.all([
      getSessions(),
      getAIBoundShell(aiSessionId.value).catch(() => ({ shellSessionId: null })),
    ]);
    shellSessions.value = Array.isArray(sessions) ? sessions : [];
    boundShell.value = (bound as any)?.shellSessionId || '';
  } catch {
    shellSessions.value = [];
  } finally {
    shellLoading.value = false;
  }
}

async function onShellBindChange() {
  try {
    await bindAIShell(aiSessionId.value, boundShell.value || null);
  } catch (err: any) {
    console.warn('[RDP] bind shell failed:', err?.message || err);
    await loadShellSessions();
  }
}

watch(showAIChat, (open) => {
  if (open) void loadShellSessions();
});

/** 键盘 code：把字符或快捷键名转换成 scancodeFor 可识别的 KeyboardEvent.code */
function codeForKey(key: string): string {
  const k = String(key || '');
  if (/^[a-zA-Z]$/.test(k)) return `Key${k.toUpperCase()}`;
  if (/^[0-9]$/.test(k)) return `Digit${k}`;
  const named: Record<string, string> = {
    ' ': 'Space', space: 'Space', enter: 'Enter', esc: 'Escape', escape: 'Escape',
    tab: 'Tab', backspace: 'Backspace', delete: 'Delete', home: 'Home', end: 'End',
    up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight',
    win: 'MetaLeft', ctrl: 'ControlLeft', control: 'ControlLeft', alt: 'AltLeft', shift: 'ShiftLeft',
    '!': 'Digit1', '@': 'Digit2', '#': 'Digit3', '$': 'Digit4', '%': 'Digit5',
    '^': 'Digit6', '&': 'Digit7', '*': 'Digit8', '(': 'Digit9', ')': 'Digit0',
    '_': 'Minus', '+': 'Equal', '{': 'BracketLeft', '}': 'BracketRight',
    '|': 'Backslash', ':': 'Semicolon', '"': 'Quote', '<': 'Comma',
    '>': 'Period', '?': 'Slash', '~': 'Backquote',
    '-': 'Minus', '=': 'Equal', '[': 'BracketLeft', ']': 'BracketRight',
    '\\': 'Backslash', ';': 'Semicolon', "'": 'Quote', ',': 'Comma',
    '.': 'Period', '/': 'Slash', '`': 'Backquote',
  };
  return named[k] || named[k.toLowerCase()] || (/^Key|^Digit|^Arrow|^Numpad/.test(k) ? k : k);
}

function sendKeyEvents(codes: Array<{ code: string; down: boolean }>) {
  const isMac = isMacClient();
  for (const item of codes) {
    const scancode = scancodeFor(item.code, isMac);
    if (scancode === null) continue;
    const tx = new InputTransaction();
    tx.addEvent(item.down ? DeviceEvent.keyPressed(scancode) : DeviceEvent.keyReleased(scancode));
    applyInput(tx);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, Math.min(ms, 10000))));
}

async function executeRdpControl(id: string, method: string, params: any) {
  controlCancelled = false;
  const reply = (ok: boolean, result?: any, error?: string) => {
    sendAIMessage({ type: 'rdp-control-result', id, ok, result, error });
  };
  try {
    if (status.value !== 'connected' || !session) throw new Error('Remote desktop not connected');
    let result: any;
    switch (method) {
      case 'screenshot': {
        const shot = captureScreenshotFrame(params.quality, params.region, params.dedupe === true);
        // 裁剪时把实际 region 回传：模型据此把图内坐标换算回桌面坐标
        const region = params.region && shot
          ? {
              x: Math.max(0, Math.round(Number(params.region.x) || 0)),
              y: Math.max(0, Math.round(Number(params.region.y) || 0)),
              width: shot.width,
              height: shot.height,
            }
          : undefined;
        if (region) aiOverlay?.region(region, 'AI 查看区域');
        result = {
          image: shot?.image,
          width: shot?.width ?? canvasEl.value?.width,
          height: shot?.height ?? canvasEl.value?.height,
          ...(region ? { region } : {}),
          ...(shot?.unchanged ? { unchanged: true } : {}),
          ...(shot?.diffRegion ? { diffRegion: shot.diffRegion } : {}),
        };
        break;
      }
      case 'click': {
        const buttonMap: Record<string, number> = { left: 0, middle: 1, right: 2 };
        const button = buttonMap[String(params.button || 'left')] ?? 0;
        const x = Math.max(0, Math.round(Number(params.x) || 0));
        const y = Math.max(0, Math.round(Number(params.y) || 0));
        const clicks = params.doubleClick ? 2 : 1;
        aiOverlay?.click(x, y, button, !!params.doubleClick);
        for (let i = 0; i < clicks && !controlCancelled; i++) {
          const move = new InputTransaction();
          move.addEvent(DeviceEvent.mouseMove(x, y));
          applyInput(move);
          const down = new InputTransaction();
          down.addEvent(DeviceEvent.mouseButtonPressed(button));
          applyInput(down);
          await sleep(40);
          const up = new InputTransaction();
          up.addEvent(DeviceEvent.mouseButtonReleased(button));
          applyInput(up);
          if (clicks > 1) await sleep(60);
        }
        result = { clicked: true, x, y, button };
        break;
      }
      case 'type': {
        const text = String(params.text || '');
        aiOverlay?.caption(`AI 输入：${text || '(空)'}`);
        for (const ch of text) {
          if (controlCancelled) break;
          const code = codeForKey(ch);
          const needsShift = /[A-Z]/.test(ch) || '!@#$%^&*()_+{}|:"<>?~'.includes(ch);
          if (needsShift) sendKeyEvents([{ code: 'ShiftLeft', down: true }]);
          sendKeyEvents([{ code, down: true }, { code, down: false }]);
          if (needsShift) sendKeyEvents([{ code: 'ShiftLeft', down: false }]);
        }
        if (params.enter) sendKeyEvents([{ code: 'Enter', down: true }, { code: 'Enter', down: false }]);
        result = { typed: text.length };
        break;
      }
      case 'key': {
        const mods = Array.isArray(params.modifiers) ? params.modifiers.map((m: string) => String(m).toLowerCase()) : [];
        const modCodes: Record<string, string> = { ctrl: 'ControlLeft', shift: 'ShiftLeft', alt: 'AltLeft', meta: 'MetaLeft' };
        const downMods = mods.map((m: string) => modCodes[m]).filter(Boolean);
        const code = codeForKey(String(params.key || ''));
        aiOverlay?.caption(`AI 按键：${[...mods, String(params.key || '')].filter(Boolean).join(' + ')}`);
        sendKeyEvents(downMods.map((c: string) => ({ code: c, down: true })));
        sendKeyEvents([{ code, down: true }, { code, down: false }]);
        sendKeyEvents(downMods.reverse().map((c: string) => ({ code: c, down: false })));
        result = { key: code, modifiers: mods };
        break;
      }
      case 'scroll': {
        const dy = Number(params.deltaY) || 0;
        const dx = Number(params.deltaX) || 0;
        aiOverlay?.caption(`AI 滚动：${dx !== 0 ? (dx > 0 ? '→' : '←') : (dy > 0 ? '↓' : '↑')}`);
        const tx = new InputTransaction();
        if (dy !== 0) tx.addEvent(DeviceEvent.wheelRotations(true, dy > 0 ? -1 : 1, 1));
        if (dx !== 0) tx.addEvent(DeviceEvent.wheelRotations(false, dx > 0 ? -1 : 1, 1));
        applyInput(tx);
        result = { scrolled: true };
        break;
      }
      case 'clipboard': {
        aiOverlay?.caption('AI 已写入远程剪贴板');
        await syncLocalClipboard(String(params.text || ''));
        result = { clipboardUpdated: true };
        break;
      }
      case 'read_clipboard': {
        // 远程 Ctrl+C 会通过剪贴板通道同步到本地；缓存可能异步更新，先刷新再读。
        refreshClipboardCache();
        await new Promise<void>((resolve) => setTimeout(resolve, 60));
        result = { text: cachedClipboardText || '' };
        break;
      }
      case 'ocr_find': {
        // 客户端 OCR：优先对指定区域识别，省去整屏识别的噪声与耗时
        const shot = captureScreenshotFrame(params.quality || 0.9, params.region);
        if (!shot?.image) throw new Error('OCR could not capture the screen');
        const ocr = await ocrFindText(shot.image, String(params.text || ''), Number(params.timeoutMs) || 8000);
        const region = params.region;
        const offsetX = region ? Math.max(0, Math.round(Number(region.x) || 0)) : 0;
        const offsetY = region ? Math.max(0, Math.round(Number(region.y) || 0)) : 0;
        if (region) {
          aiOverlay?.region({
            x: offsetX,
            y: offsetY,
            width: Math.max(1, Math.round(Number(region.width) || 0)),
            height: Math.max(1, Math.round(Number(region.height) || 0)),
          }, 'AI 识别区域');
        }
        aiOverlay?.caption(`AI 查找：${String(params.text || '') || '(空)'}`);
        result = {
          ...ocr,
          words: ocr.words.map((w) => ({
            ...w,
            x: w.x + offsetX,
            y: w.y + offsetY,
            bbox: { x: w.x - Math.round(w.width / 2) + offsetX, y: w.y - Math.round(w.height / 2) + offsetY, width: w.width, height: w.height },
          })),
        };
        break;
      }
      case 'upload': {
        const name = String(params.name || 'ai-upload.txt');
        const raw = String(params.dataBase64 || '');
        if (!raw) throw new Error('Empty dataBase64');
        const bytes = Uint8Array.from(atob(raw), c => c.charCodeAt(0));
        aiOverlay?.caption(`AI 上传文件：${name}`);
        fileTransfer.initiateFilesUpload([new File([bytes], name)]);
        result = { uploadInitiated: true, name };
        break;
      }
      case 'wait':
        await sleep(Number(params.ms) || 500);
        result = { waited: true };
        break;
      default:
        throw new Error(`Unknown RDP control method: ${method}`);
    }
    reply(true, result);
  } catch (err: any) {
    reply(false, undefined, err?.message || String(err));
  }
}

/** AIChat 代码块里的「执行」对 RDP 语义化为：写入剪贴板 + 发送 Ctrl+V */
async function handleAIChatCommand({ command }: { command: string; execute: boolean }) {
  if (status.value !== 'connected' || !session) return;
  aiOverlay?.caption('AI 粘贴文本到远程桌面');
  fileTransfer.setFileCopyMode(false);
  await syncLocalClipboard(command);
  sendKeyEvents([
    { code: 'ControlLeft', down: true },
    { code: 'KeyV', down: true },
    { code: 'KeyV', down: false },
    { code: 'ControlLeft', down: false },
  ]);
  canvasEl.value?.focus();
}

function setupInputs(canvas: HTMLCanvasElement) {
  const isMac = isMacClient();
  const add = (target: EventTarget, type: string, handler: EventListener, options?: any) => {
    target.addEventListener(type, handler, options);
    domListeners.push({ target, type, handler, options });
  };

  add(canvas, 'keydown', ((e: KeyboardEvent) => {
    const isPaste = (e.ctrlKey || e.metaKey) && e.code === 'KeyV';
    // Ctrl/Cmd+V 不能 preventDefault：否则浏览器不会派发原生 paste 事件，
    // 就无法从 e.clipboardData.files 拿到本地复制的文件（异步剪贴板 API 读不到文件）。
    if (!isPaste) e.preventDefault();
    e.stopPropagation();
    if (!session) return;
    const scancode = scancodeFor(e.code, isMac);
    if (scancode === null) return;
    const tx = new InputTransaction();
    tx.addEvent(DeviceEvent.keyPressed(scancode));
    // CLIPRDR 是拉取模型：远程收到 V 键后会请求剪贴板内容。先用缓存文本入队作为
    // 兜底（VSCode 跨源 iframe 不派发 paste 事件时靠它）；浏览器里随后的 paste
    // 事件会用 e.clipboardData 的真实文本/文件覆盖，两者都在同一 tick 内完成，
    // 远早于远程经网络发回的数据请求。
    if (isPaste && !fileTransfer.isFileCopyMode() && session) {
      pushClipboardSync(cachedClipboardText);
    }
    applyInput(tx);
    // 临时聚焦隐藏 textarea：浏览器（尤其 VSCode 跨源 iframe）只对可编辑元素可靠
    // 派发携带 clipboardData.files 的 paste 事件。paste handler 处理后会转回 canvas。
    if (isPaste) pasteSinkRef.value?.focus();
  }) as EventListener);

  // keyup 挂在 document：粘贴时焦点会临时转移到隐藏 textarea，若仍监听 canvas
  // 则可能收不到 V 的松开事件，导致远程 V 键一直按住。全局监听避免焦点丢失。
  add(document, 'keyup', ((e: KeyboardEvent) => {
    // 忽略其它输入框（含粘贴接收层）的按键，避免干扰页面其它区域
    if (document.activeElement !== canvas && document.activeElement !== pasteSinkRef.value) return;
    e.preventDefault(); e.stopPropagation();
    if (!session) return;
    const scancode = scancodeFor(e.code, isMac);
    if (scancode === null) return;
    const tx = new InputTransaction();
    tx.addEvent(DeviceEvent.keyReleased(scancode));
    applyInput(tx);
  }) as EventListener);

  add(canvas, 'mousemove', ((e: MouseEvent) => {
    if (!session) return;
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / (rect.width || 1);
    const scaleY = canvas.height / (rect.height || 1);
    const x = Math.round((e.clientX - rect.left) * scaleX);
    const y = Math.round((e.clientY - rect.top) * scaleY);
    const tx = new InputTransaction();
    tx.addEvent(DeviceEvent.mouseMove(x, y));
    applyInput(tx);
  }) as EventListener);

  add(canvas, 'mousedown', ((e: MouseEvent) => {
    e.preventDefault();
    canvas.focus();
    // 点击远程画布时刷新缓存：覆盖「本地复制 → 直接点过来粘贴」的常见流程
    refreshClipboardCache();
    if (!session) return;
    const tx = new InputTransaction();
    tx.addEvent(DeviceEvent.mouseButtonPressed(e.button));
    applyInput(tx);
  }) as EventListener);

  // mouseup 挂在 window 上（鼠标可能在画布外松开），因此必须限定只有当前 tab
  // 才转发，否则多个 RDP tab 同时打开时，一次点击会向所有远程会话发送释放事件
  add(window, 'mouseup', ((e: MouseEvent) => {
    if (!props.active || !session) return;
    const tx = new InputTransaction();
    tx.addEvent(DeviceEvent.mouseButtonReleased(e.button));
    applyInput(tx);
  }) as EventListener);

  add(canvas, 'wheel', ((e: WheelEvent) => {
    e.preventDefault();
    if (!session) return;
    if (e.deltaY !== 0) {
      const tx = new InputTransaction();
      tx.addEvent(DeviceEvent.wheelRotations(true, e.deltaY > 0 ? -1 : 1, 1));
      applyInput(tx);
    }
    if (e.deltaX !== 0) {
      const tx = new InputTransaction();
      tx.addEvent(DeviceEvent.wheelRotations(false, e.deltaX > 0 ? -1 : 1, 1));
      applyInput(tx);
    }
  }) as EventListener, { passive: false } as any);

  add(canvas, 'contextmenu', ((e: Event) => e.preventDefault()) as EventListener);

  // document 级 copy/cut：用户本地复制时同步捕获文本到缓存（paste 时即可立即入队）
  add(document, 'copy', (() => {
    setTimeout(refreshClipboardCache, 0);
  }) as EventListener);

  // 原生 paste 事件：这是读取「本地复制的文件」的唯一可靠途径——
  // navigator.clipboard.read() 在权限策略下常不可用且读不到文件对象。
  // 监听隐藏 textarea（可编辑元素，浏览器会可靠派发 paste），处理完立即把焦点
  // 转回 canvas，保证后续 keyup 仍由 canvas 处理、V 键能正常松开。
  add(pasteSinkRef.value!, 'paste', ((e: ClipboardEvent) => {
    if (!session) return;
    e.preventDefault();
    e.stopPropagation();
    // 先恢复焦点，确保 keyup(V) 在 canvas 上触发
    canvas.focus();
    // 已通过工具栏/拖拽通告过文件：浏览器剪贴板里的旧内容不能覆盖文件格式列表
    if (fileTransfer.isFileCopyMode()) return;
    const dt = e.clipboardData;
    if (!dt) return;
    const files = Array.from(dt.files || []);
    if (files.length) {
      // 本地复制的文件 → 通告到 RDP 剪贴板，远程执行 Ctrl+V 时来拉取内容
      fileTransfer.initiateFilesUpload(files);
      return;
    }
    // 文本：用 paste 事件携带的实时内容覆盖 keydown 里的缓存兜底
    const text = dt.getData('text/plain');
    cachedClipboardText = text || '';
    pushClipboardSync(cachedClipboardText);
  }) as EventListener);

  // 拖拽文件到远程画布同样走 CLIPRDR 文件上传
  add(canvas, 'dragover', ((e: DragEvent) => {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  }) as EventListener);
  add(canvas, 'drop', ((e: DragEvent) => {
    e.preventDefault();
    const files = Array.from(e.dataTransfer?.files || []);
    if (files.length) fileTransfer.initiateFilesUpload(files);
  }) as EventListener);
}

function registerClipboardAndFiles(builder: InstanceType<typeof SessionBuilder>) {
  builder.extension(new Extension('enable_credssp', true));

  builder.remoteClipboardChangedCallback((data: any) => {
    clipboardReady = true;
    // 远程复制了新内容 → 退出文件复制模式。但不清空已上传文件：
    // 文件传输是远程分多次拉取（SIZE + DATA 分块），期间若触发剪贴板变化，
    // 清空会导致后续 FileContentsRequest 找不到文件。
    fileTransfer.setFileCopyMode(false);
    try {
      if (data.isEmpty()) return;
      for (const item of data.items()) {
        if (String(item.mimeType()).startsWith('text/')) {
          const text = String(item.value() ?? '');
          if (text) void writeClipboard(text);
          break;
        }
      }
    } catch { /* ignore clipboard parse errors */ }
  });

  builder.forceClipboardUpdateCallback(async () => {
    // 初始化时也要同步一次本地剪贴板；之后每次 Ctrl+V 由 syncLocalClipboard 实时推送
    await syncLocalClipboard();
  });

  fileTransfer.registerFileExtensions(builder);
}

async function start() {
  if (connecting || disposed) return;
  connecting = true;
  const seq = ++startSeq;
  setStatus('connecting');
  errorMessage.value = '';
  try {
    await ensureWasm();
    if (seq !== startSeq || disposed) return;
    const canvas = canvasEl.value;
    const conn = props.connection;
    if (!canvas || !conn) throw new Error('缺少画布或连接配置');

    const opts = conn.options?.rdp || {};
    const proxyAddress = await getProxyAddress();
    const destination = `${conn.host || ''}:${conn.port || 3389}`;

    const builder = new SessionBuilder();
    builder.username(conn.username || '');
    builder.password(conn.password || '');
    if (opts.domain) builder.serverDomain(opts.domain);
    builder.destination(destination);
    builder.proxyAddress(proxyAddress);
    builder.authToken('none');
    builder.desktopSize(new DesktopSize(opts.width || 1280, opts.height || 800));
    builder.renderCanvas(canvas);
    builder.setCursorStyleCallbackContext(canvas);
    builder.setCursorStyleCallback(function (this: HTMLCanvasElement, style: string) {
      this.style.cursor = style || 'default';
    });
    registerClipboardAndFiles(builder);

    // 捕获 WASM 内部创建的隧道 WebSocket，用于感知远程会话被接管/断开
    const { result: newSession, tunnelWs } = await connectWithTunnelCapture(
      () => builder.connect()
    );
    // 连接期间若被 reconnect / 切换连接取代，丢弃这份结果
    if (seq !== startSeq || disposed) {
      try { newSession.shutdown(); } catch { /* ignore */ }
      return;
    }
    session = newSession;
    const ds = session.desktopSize();
    canvas.width = ds.width;
    canvas.height = ds.height;
    setupInputs(canvas);

    setStatus('connected');
    hasConnectedOnce.value = true;
    refreshClipboardCache();
    nextFit();

    const currentSession = session;
    // 远程断开（同一机器新连接接管旧会话）时，WASM 的 run() 不一定 settle；
    // 隧道 WebSocket 关闭是更可靠的信号，主动更新状态并显示提示。
    if (tunnelWs) {
      const onTunnelClose = () => {
        if (disposed || session !== currentSession || seq !== startSeq) return;
        if (status.value !== 'connected') return;
        setStatus('disconnected', t('rdp.disconnected'));
        try { currentSession.shutdown(); } catch { /* ignore */ }
      };
      if (tunnelWs.readyState === WebSocket.CLOSED) onTunnelClose();
      else tunnelWs.addEventListener('close', onTunnelClose);
    }
    currentSession.run().then((info) => {
      if (disposed || session !== currentSession || seq !== startSeq) return;
      setStatus('disconnected', info?.reason ? `会话结束: ${info.reason()}` : undefined);
    }).catch((e) => {
      if (disposed || session !== currentSession || seq !== startSeq) return;
      setStatus('error', formatError(e));
    });
  } catch (e: any) {
    if (seq !== startSeq || disposed) return;
    setStatus('error', formatError(e));
  } finally {
    if (seq === startSeq) connecting = false;
  }
}

function nextFit() {
  // nextTick 后画布尺寸已就绪，做一次自适应
  Promise.resolve().then(() => setTimeout(fitDisplay, 30));
}

function fitDisplay() {
  const canvas = canvasEl.value;
  const vp = viewportEl.value;
  if (!canvas || !vp || !canvas.width || !canvas.height) return;
  // tab 隐藏（display:none）时 viewport 尺寸为 0，跳过以免把画布缩成 0×0
  if (!props.active || vp.clientWidth === 0 || vp.clientHeight === 0) return;
  // 用 CSS 宽高缩放（而非 transform）：transform 不改变布局尺寸，会让 canvas 仍占
  // 1280×800 的布局空间并从左上角起，导致画面缩在左上、下方留黑边。
  // 直接设 CSS 尺寸后 flex 居中生效，且允许放大以铺满区域。
  const scale = Math.min(vp.clientWidth / canvas.width, vp.clientHeight / canvas.height);
  canvas.style.width = `${Math.floor(canvas.width * scale)}px`;
  canvas.style.height = `${Math.floor(canvas.height * scale)}px`;
  canvas.style.transform = '';
  canvas.style.transformOrigin = '';
  // 叠加层与 RDP 画布同尺寸、同中心，坐标可 1:1 对齐
  const overlay = overlayCanvasEl.value;
  if (overlay) {
    overlay.style.width = canvas.style.width;
    overlay.style.height = canvas.style.height;
  }
}

function enterCssFullscreen() {
  const el = rootEl.value;
  if (!el) return;
  el.style.position = 'fixed';
  el.style.inset = '0';
  el.style.width = '100vw';
  el.style.height = '100vh';
  el.style.zIndex = '10000';
  cssFullscreen = true;
  isFullscreen.value = true;
  nextFit();
}

function exitCssFullscreen() {
  const el = rootEl.value;
  if (el) {
    el.style.position = '';
    el.style.inset = '';
    el.style.width = '';
    el.style.height = '';
    el.style.zIndex = '';
  }
  cssFullscreen = false;
  isFullscreen.value = false;
  nextFit();
}

/** VSCode 扩展宿主下请扩展切换窗口级全屏（webview 内的原生 Fullscreen API 不可用） */
function requestVscodeFullscreen(active: boolean): void {
  try {
    window.parent?.postMessage({ type: 'aicmd-fullscreen-request', active }, getVscodeParentOrigin());
  } catch { /* ignore */ }
}

async function toggleFullscreen() {
  const el = rootEl.value;
  if (!el) return;
  const inVscode = isVscodeThemeHost();
  if (isFullscreen.value) {
    if (cssFullscreen) {
      exitCssFullscreen();
      if (inVscode) requestVscodeFullscreen(false);
      return;
    }
    try { if (document.fullscreenElement) await document.exitFullscreen(); }
    catch { /* ignore */ }
    isFullscreen.value = false;
    nextFit();
    return;
  }
  if (inVscode) {
    // VSCode 跨源 iframe 里 requestFullscreen() 即使 resolve 也只是"假成功"——
    // 被宿主 iframe 的权限策略挡住，画面不会真正全屏，按钮状态却切了，表现为"没效果"。
    // 因此插件环境直接走 CSS 伪全屏，并请扩展把 VSCode 窗口切到全屏。
    enterCssFullscreen();
    requestVscodeFullscreen(true);
    return;
  }
  try {
    if (typeof el.requestFullscreen !== 'function') throw new Error('unsupported');
    await el.requestFullscreen();
    isFullscreen.value = true;
    nextFit();
  } catch {
    // 其它受限宿主不允许原生全屏 → CSS 伪全屏
    enterCssFullscreen();
  }
}

function onFullscreenChange() {
  // 用户按 Esc 退出原生全屏时同步按钮状态
  if (!document.fullscreenElement && !cssFullscreen && isFullscreen.value) {
    isFullscreen.value = false;
    nextFit();
  }
}

function onFullscreenKey(e: KeyboardEvent) {
  // capture 阶段拦截 Esc，避免把它同时发给远程会话
  if (e.key === 'Escape' && cssFullscreen) {
    e.preventDefault();
    e.stopPropagation();
    exitCssFullscreen();
    if (isVscodeThemeHost()) requestVscodeFullscreen(false);
  }
}

/** 同步把文本推入 RDP 剪贴板队列（不 await，保证在按键之前入队） */
function pushClipboardSync(text: string) {
  if (!session) return;
  try {
    const data = new ClipboardData();
    data.addText('text/plain', text || '');
    // onClipboardPaste 返回 Promise，但内部是同步入队；不 await 以免打断按键时序
    void session.onClipboardPaste(data);
  } catch { /* ignore */ }
}

/** 刷新剪贴板缓存（copy 事件 / 点击画布 / 连接建立时调用） */
function refreshClipboardCache() {
  const seq = ++clipboardFetchSeq;
  void readClipboard().then((text) => {
    if (seq === clipboardFetchSeq && text) cachedClipboardText = text;
  }).catch(() => { /* ignore */ });
}

/** 把本地剪贴板内容实时推送到 RDP 通道（工具栏按钮用，可异步） */
async function syncLocalClipboard(overrideText?: string) {
  if (!session) return;
  const seq = ++clipboardFetchSeq;
  try {
    // 复用项目统一剪贴板读取：VSCode 跨源 iframe 走桥接、Electron 走 IPC、浏览器走 API
    const text = overrideText !== undefined ? overrideText : await readClipboard();
    if (seq !== clipboardFetchSeq) return;
    cachedClipboardText = text || '';
    pushClipboardSync(cachedClipboardText);
  } catch { /* ignore */ }
}

async function pasteClipboard() {
  if (status.value !== 'connected' || !session) return;
  // 显式点剪贴板按钮 = 切回文本复制模式
  fileTransfer.setFileCopyMode(false);
  await syncLocalClipboard();
}

function openFilePicker() { fileInputRef.value?.click(); }

async function onFilesSelected(e: Event) {
  const input = e.target as HTMLInputElement;
  const files = Array.from(input.files || []);
  input.value = '';
  fileTransfer.initiateFilesUpload(files);
}

function reconnect() {
  cleanup(false);
  // cleanup 会把 disposed 置 true（卸载语义），重连需显式复位后才能进入 start()
  disposed = false;
  connectAIChannel();
  start();
}

function cleanup(emitClose = true, discardRecording = false) {
  disposed = true;
  // 卸载时丢弃半截录像，重连 / 切换连接时保存已录制内容
  recorder?.dispose(discardRecording);
  recorder = null;
  aiOverlay?.setRecording(false);
  aiOverlay?.reset();
  isRecording.value = false;
  recordElapsed.value = 0;
  recordBytes.value = 0;
  cleanupAIChannel();
  // 让仍在飞行的 start() 结果失效，并释放 connecting 锁，重连才能立即发起
  startSeq++;
  connecting = false;
  if (session) {
    try { session.shutdown(); } catch { /* ignore */ }
    session = null;
  }
  for (const l of domListeners) {
    try { l.target.removeEventListener(l.type, l.handler, l.options); } catch { /* ignore */ }
  }
  domListeners = [];
  if (fullscreenChangeHandler) {
    document.removeEventListener('fullscreenchange', fullscreenChangeHandler);
    fullscreenChangeHandler = null;
  }
  if (fullscreenKeyHandler) {
    document.removeEventListener('keydown', fullscreenKeyHandler, true);
    fullscreenKeyHandler = null;
  }
  if (cssFullscreen) exitCssFullscreen();
  fileTransfer.reset();
  clipboardReady = false;
  cachedClipboardText = '';
  clipboardFetchSeq++;
  if (emitClose) setStatus('disconnected');
}

onMounted(() => {
  disposed = false;
  fullscreenChangeHandler = () => onFullscreenChange();
  fullscreenKeyHandler = (e) => onFullscreenKey(e);
  document.addEventListener('fullscreenchange', fullscreenChangeHandler);
  document.addEventListener('keydown', fullscreenKeyHandler, true);
  initChatContextBridge();
  chatCapabilityUnsub = onChatContextAvailability((cap) => { chatAvailable.value = cap.available; });
  connectAIChannel();
  if (viewportEl.value && typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => fitDisplay());
    resizeObserver.observe(viewportEl.value);
  }
  start();
});
onBeforeUnmount(() => {
  if (resizeObserver) { resizeObserver.disconnect(); resizeObserver = null; }
  chatCapabilityUnsub?.();
  chatCapabilityUnsub = null;
  cleanup(true, true);
  aiOverlay?.dispose();
  aiOverlay = null;
});
watch(() => props.connection?.id, () => {
  cleanup(false);
  disposed = false;
  connectAIChannel();
  start();
});
// 切回该 tab 时重新自适应（隐藏期间 viewport 尺寸为 0，fitDisplay 被跳过）
watch(() => props.active, (active) => {
  if (active) nextFit();
});
</script>

<style scoped>
.rdp-tab { display: flex; flex-direction: column; width: 100%; height: 100%; background: #1a1a1a; position: relative; }
.rdp-toolbar { display: flex; align-items: center; gap: 10px; height: 34px; padding: 0 10px; background: #252526; border-bottom: 1px solid #333; color: #ccc; font-size: 12px; flex-shrink: 0; }
.rdp-title { flex: 1; font-weight: 600; }
.rdp-status { font-size: 11px; padding: 2px 8px; border-radius: 10px; background: #333; }
.rdp-status.connected { background: #2d5a3d; color: #b7e4c7; }
.rdp-status.error { background: #6b2b2b; color: #f0b7b7; }
.rdp-btn { background: transparent; border: none; color: #ccc; cursor: pointer; padding: 3px 6px; border-radius: 3px; font-size: 13px; }
.rdp-btn:hover:not(:disabled) { background: #3a3a3a; }
.rdp-btn.active { background: #3a3a3a; color: #8ab4f8; }
.rdp-btn:disabled { opacity: 0.4; cursor: default; }
.rdp-btn.recording { color: #ff6b6b; background: #3a2222; }
.rdp-rec-indicator { display: inline-flex; align-items: center; gap: 4px; color: #ff8a8a; font-size: 11px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.rdp-file-input { display: none; }
.rdp-body { flex: 1; display: flex; min-height: 0; }
.rdp-ai-wrapper { width: 380px; flex-shrink: 0; border-left: 1px solid #333; overflow: hidden; display: flex; flex-direction: column; }
.rdp-ai-shell-bar { display: flex; align-items: center; gap: 6px; padding: 5px 8px; border-bottom: 1px solid #333; background: #252526; font-size: 11px; color: #aaa; flex-shrink: 0; }
.rdp-ai-shell-label { flex-shrink: 0; }
.rdp-ai-shell-bar select { flex: 1; min-width: 0; background: #1e1e1e; color: #ccc; border: 1px solid #444; border-radius: 3px; font-size: 11px; padding: 2px 4px; }
.rdp-ai-chat { flex: 1; min-height: 0; overflow: hidden; }
/* 隐藏粘贴接收层：必须保持可编辑且不可 display:none（否则无法聚焦/接收 paste） */
.rdp-paste-sink { position: absolute; left: -9999px; top: 0; width: 1px; height: 1px; opacity: 0; border: none; padding: 0; resize: none; }
.rdp-viewport { flex: 1; overflow: hidden; display: flex; align-items: center; justify-content: center; background: #000; position: relative; min-height: 0; }
.rdp-canvas { outline: none; flex-shrink: 0; display: block; }
.rdp-overlay-canvas { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); pointer-events: none; }
.rdp-overlay { position: absolute; inset: 34px 0 0 0; display: flex; align-items: center; justify-content: center; background: rgba(26,26,26,0.85); color: #ccc; font-size: 13px; z-index: 5; }
.rdp-error { color: #f0b7b7; }
.rdp-disconnected { gap: 4px; color: #ccc; }
.rdp-ft-panel { position: absolute; right: 10px; bottom: 10px; width: 240px; max-height: 180px; background: rgba(37,37,38,0.95); border: 1px solid #444; border-radius: 4px; color: #ccc; font-size: 11px; z-index: 4; overflow: hidden; }
.rdp-ft-header { padding: 5px 8px; border-bottom: 1px solid #444; font-weight: 600; }
.rdp-ft-items { max-height: 140px; overflow-y: auto; padding: 4px 8px; }
.rdp-ft-item { display: flex; justify-content: space-between; gap: 6px; padding: 2px 0; }
.rdp-ft-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rdp-ft-state { color: #8ab4f8; flex-shrink: 0; }
</style>
