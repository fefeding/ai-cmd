<template>
  <div class="rdp-tab" ref="rootEl">
    <div class="rdp-toolbar">
      <span class="rdp-title"><i class="bi bi-pc-display me-1"></i>{{ connection?.name || '本机桌面' }}</span>
      <span class="rdp-status" :class="status">{{ statusText }}</span>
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
      <button
        v-if="status === 'connected'"
        class="rdp-btn"
        :class="{ active: aiOverlayEnabled }"
        :title="t('rdp.aiOverlay')"
        @click="toggleAiOverlay"
      >
        <i class="bi bi-binoculars"></i>
      </button>
      <button
        v-if="status === 'connected'"
        class="rdp-btn"
        :class="{ active: showAIChat }"
        :title="t('rdp.desktopAiChat')"
        @click="showAIChat = !showAIChat"
      >
        <i class="bi bi-robot"></i>
      </button>
      <button v-if="chatAvailable && status === 'connected'" class="rdp-btn" :title="t('adb.addToChat')" @click="handleAddToChat">
        <i class="bi bi-chat-square-text"></i>
      </button>
      <button
        v-if="status === 'connected'"
        class="rdp-btn"
        :class="{ active: controlling }"
        :title="controlling ? t('rdp.exitDesktopControl') : t('rdp.controlDesktop')"
        @click="toggleControl"
      >
        <i class="bi" :class="controlling ? 'bi-x-circle' : 'bi-cursor'"></i>
      </button>
      <span v-if="controlling" class="rdp-control-hint">{{ t('rdp.desktopControlling') }}</span>
      <button class="rdp-btn" :title="t('rdp.permissions')" @click="checkPermissions">
        <i class="bi bi-shield-check"></i>
      </button>
      <button class="rdp-btn" :title="t('rdp.reconnect')" @click="reconnect">
        <i class="bi bi-arrow-clockwise"></i>
      </button>
    </div>
    <div class="rdp-body">
      <div class="rdp-viewport" ref="viewportEl">
        <canvas ref="canvasEl" class="rdp-canvas" tabindex="0"></canvas>
        <canvas ref="overlayCanvasEl" class="rdp-overlay-canvas"></canvas>
      </div>
      <div v-show="showAIChat" class="desktop-ai-wrapper">
        <AIChat
          ref="aiChatRef"
          :sessionId="sessionId"
          :sessionName="connection?.name || '本机桌面'"
          :connectionId="connection?.id"
          :isOpen="showAIChat"
          :getRdpContext="getDesktopContext"
          @close="showAIChat = false"
          @ws-send="handleAISend"
          @open-settings="emit('open-ai-settings')"
        />
      </div>
    </div>
    <div v-if="status !== 'connected'" class="rdp-overlay">
      <div class="desktop-error-panel">
        <div class="desktop-error-icon"><i class="bi bi-exclamation-triangle"></i></div>
        <div class="desktop-error-title">{{ statusText }}</div>
        <div v-if="errorMessage" class="desktop-error-message">{{ errorMessage }}</div>
        <div class="desktop-error-detail">{{ errorHint }}</div>
        <div class="desktop-error-actions">
          <button class="btn btn-sm btn-outline-primary" @click="checkPermissions">
            <i class="bi bi-shield-check me-1"></i>{{ t('rdp.permissions') }}
          </button>
          <button class="btn btn-sm btn-primary" @click="reconnect">
            <i class="bi bi-arrow-clockwise me-1"></i>{{ t('rdp.reconnect') }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { LocalDesktopTransport } from '@/utils/local-desktop-transport';
import { createRdpRecorder, isRecorderSupported } from '@/utils/rdp-recorder';
import type { RdpRecorder, RdpRecorderState } from '@/utils/rdp-recorder';
import { saveBlob, timestampedFileName } from '@/utils/save-blob';
import { createRdpAiOverlay } from '@/utils/rdp-ai-overlay';
import type { RdpAiOverlay } from '@/utils/rdp-ai-overlay';
import { toast } from '@/utils/toast';
import AIChat from '@/components/ai-chat/index.vue';
import {
  initChatContextBridge,
  onChatContextAvailability,
  attachTerminalToChat,
  isChatContextAvailable,
} from '@/utils/vscode-mcp';

function isElectronIPC(): boolean {
  return !!((window as any).electronAPI?.isElectron && (window as any).electronAPI?.isPackaged);
}

const props = defineProps<{ tabId: string; connection?: any; active: boolean }>();
const emit = defineEmits<{ (e: 'open-ai-settings'): void }>();
const { t } = useI18n();

type Status = 'connecting' | 'connected' | 'disconnected' | 'error';
const status = ref<Status>('connecting');
const errorMessage = ref('');
const statusText = computed(() => status.value === 'connected' ? t('tab.connected') : status.value === 'error' ? t('tab.error') : status.value === 'connecting' ? t('tab.connecting') : t('tab.disconnected'));
const permissionError = computed(() => /权限|permission|accessibility|screen recording|screen capture/i.test(errorMessage.value));
const errorHint = computed(() => permissionError.value ? t('rdp.permissionHelp') : t('rdp.desktopFailureHint'));

const rootEl = ref<HTMLElement | null>(null);
const viewportEl = ref<HTMLElement | null>(null);
const canvasEl = ref<HTMLCanvasElement | null>(null);
const overlayCanvasEl = ref<HTMLCanvasElement | null>(null);
const recorderSupported = isRecorderSupported();
const isRecording = ref(false);
const recordElapsed = ref(0);
const recordBytes = ref(0);
const aiOverlayEnabled = ref(false);
const showAIChat = ref(false);
/** 是否显式接管键鼠。默认只观看，避免鼠标划过预览区就抢走系统光标。 */
const controlling = ref(false);
const pressedKeys = new Set<string>();
const pressedButtons = new Set<'left' | 'middle' | 'right'>();
let ignoreBlurExit = false;
let stopControlExit: (() => void) | null = null;
const chatAvailable = ref(isChatContextAvailable());
const aiChatRef = ref<any>(null);
const recordTimeText = computed(() => {
  const s = Math.floor(recordElapsed.value / 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(Math.floor(s / 60))}:${p(s % 60)}`;
});
const recordSizeText = computed(() => {
  const mb = recordBytes.value / (1024 * 1024);
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.max(1, Math.round(recordBytes.value / 1024))} KB`;
});

let transport: LocalDesktopTransport | null = null;
let recorder: RdpRecorder | null = null;
let permissionCheckPending = false;
let frameSeq = 0;
let connectionSeq = 0;
let inputsReady = false;
let aiOverlay: RdpAiOverlay | null = null;
interface DesktopControlTransport {
  send(msg: any): void;
  dispose(): void;
  socket?: WebSocket;
}
let controlTransport: DesktopControlTransport | null = null;
let controlTimer: ReturnType<typeof setTimeout> | null = null;
let stopChatAvailability: (() => void) | null = null;
let disposed = false;
let resizeObserver: ResizeObserver | null = null;
const domListeners: Array<{ target: EventTarget; type: string; handler: EventListener; options?: AddEventListenerOptions }> = [];
const sessionId = computed(() => `desktop-${props.tabId}`);

function ensureAiOverlay(): RdpAiOverlay {
  if (!aiOverlay) {
    aiOverlay = createRdpAiOverlay({
      getCanvas: () => canvasEl.value,
      getOverlayCanvas: () => overlayCanvasEl.value,
    });
  }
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

function ensureRecorder(): RdpRecorder {
  if (!recorder) {
    recorder = createRdpRecorder({
      getCanvas: () => canvasEl.value,
      getRecordCanvas: () => ensureAiOverlay().getCompositeCanvas(),
      namePrefix: props.connection?.name || 'local-desktop',
      onState: onRecorderState,
      onSaved: (name) => toast.success(`${t('rdp.recordSaved')}: ${name}`),
      onError: (msg) => toast.error(msg),
    });
  }
  return recorder;
}

function toggleRecording() {
  const r = ensureRecorder();
  if (r.isRecording()) r.stop();
  else {
    ensureAiOverlay().syncSize();
    if (r.start()) toast.info(t('rdp.recordStarted'));
  }
}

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

function saveScreenshot() {
  const canvas = captureForSave();
  if (!canvas || status.value !== 'connected') return;
  canvas.toBlob((blob) => {
    if (!blob) { toast.error(t('rdp.screenshotFailed')); return; }
    const filename = timestampedFileName(`aicmd-desktop-${props.connection?.name || 'local'}`, 'png');
    void saveBlob(blob, filename).then((saved) => {
      if (saved) toast.success(`${t('rdp.screenshotSaved')}: ${filename}`);
    }).catch((err: any) => toast.error(`${t('rdp.screenshotFailed')}: ${err?.message || String(err)}`));
  }, 'image/png');
}

function fitDisplay() {
  const canvas = canvasEl.value;
  const vp = viewportEl.value;
  if (!canvas || !vp || !canvas.width || !canvas.height || !props.active) return;
  const scale = Math.min(vp.clientWidth / canvas.width, vp.clientHeight / canvas.height);
  canvas.style.width = `${Math.floor(canvas.width * scale)}px`;
  canvas.style.height = `${Math.floor(canvas.height * scale)}px`;
  const overlay = overlayCanvasEl.value;
  if (overlay) {
    overlay.style.width = canvas.style.width;
    overlay.style.height = canvas.style.height;
  }
}

function drawFrame(data: string): void {
  const canvas = canvasEl.value;
  if (!canvas) return;
  const seq = ++frameSeq;
  const conn = connectionSeq;
  const img = new Image();
  img.onload = () => {
    if (disposed || seq !== frameSeq || conn !== connectionSeq) return; // 丢弃乱序旧帧
    if (canvas.width !== img.width || canvas.height !== img.height) {
      if (recorder?.isRecording()) {
        // captureStream 会锁定轨道尺寸，分辨率变化时先保存录像，由用户决定是否重开
        recorder.stop();
        recorder = null;
        toast.warning(t('rdp.recordSizeChanged'));
      }
      canvas.width = img.width;
      canvas.height = img.height;
      ensureAiOverlay().syncSize();
      fitDisplay();
    }
    canvas.getContext('2d')?.drawImage(img, 0, 0);
  };
  img.src = `data:image/png;base64,${data}`;
}

function sendInput(input: any): void {
  transport?.send({ type: 'input', input });
}

function desktopHostApi(): any {
  return (window as any).electronAPI?.api || null;
}

function pointerScale(): { sx: number; sy: number } {
  const canvas = canvasEl.value;
  if (!canvas) return { sx: 1, sy: 1 };
  const rect = canvas.getBoundingClientRect();
  return { sx: canvas.width / (rect.width || 1), sy: canvas.height / (rect.height || 1) };
}

function releaseControlInputs(): void {
  for (const button of pressedButtons) sendInput({ type: 'mouseUp', button });
  pressedButtons.clear();
  for (const code of pressedKeys) sendInput({ type: 'keyUp', code });
  pressedKeys.clear();
}

async function enterControl(): Promise<void> {
  if (status.value !== 'connected' || controlling.value) return;
  controlling.value = true;
  const api = desktopHostApi();
  if (api?.beginLocalDesktopControl) {
    // Electron 最小化自身窗口会触发 blur/visibilitychange，不能因此立刻退出控制。
    ignoreBlurExit = true;
    try { await api.beginLocalDesktopControl(); } catch { /* ignore */ }
    setTimeout(() => { ignoreBlurExit = false; }, 1000);
  }
  try {
    if (canvasEl.value?.requestPointerLock) await canvasEl.value.requestPointerLock();
  } catch { /* Pointer Lock 不可用时退回绝对坐标，但仍受 controlling 开关约束 */ }
}

function exitControl(notifyHost = true): void {
  if (!controlling.value) return;
  controlling.value = false;
  ignoreBlurExit = false;
  releaseControlInputs();
  try {
    if (document.pointerLockElement) document.exitPointerLock();
  } catch { /* ignore */ }
  if (notifyHost) {
    try { void desktopHostApi()?.endLocalDesktopControl?.(); } catch { /* ignore */ }
  }
}

function toggleControl(): void {
  if (controlling.value) exitControl();
  else void enterControl();
}

function canvasPoint(e: MouseEvent): { x: number; y: number } {
  const canvas = canvasEl.value!;
  const rect = canvas.getBoundingClientRect();
  return {
    x: Math.round((e.clientX - rect.left) * canvas.width / (rect.width || 1)),
    y: Math.round((e.clientY - rect.top) * canvas.height / (rect.height || 1)),
  };
}

function setupInputs(): void {
  const canvas = canvasEl.value;
  if (!canvas) return;
  const add = (target: EventTarget, type: string, handler: EventListener, options?: AddEventListenerOptions) => {
    target.addEventListener(type, handler, options);
    domListeners.push({ target, type, handler, options });
  };
  add(canvas, 'mousemove', ((e: MouseEvent) => {
    if (!controlling.value || !props.active) return;
    if (document.pointerLockElement === canvas) {
      const { sx, sy } = pointerScale();
      sendInput({
        type: 'mouseMoveRelative',
        dx: Math.round((e.movementX || 0) * sx),
        dy: Math.round((e.movementY || 0) * sy),
      });
    } else {
      // Pointer Lock 不可用时的兜底：仍必须处于显式控制模式才注入绝对坐标。
      const p = canvasPoint(e);
      sendInput({ type: 'mouseMove', ...p });
    }
  }) as EventListener);
  add(canvas, 'mousedown', ((e: MouseEvent) => {
    if (!controlling.value || !props.active) return;
    e.preventDefault();
    canvas.focus();
    const button = (e.button === 2 ? 'right' : e.button === 1 ? 'middle' : 'left') as 'left' | 'middle' | 'right';
    pressedButtons.add(button);
    sendInput({ type: 'mouseDown', button });
  }) as EventListener);
  add(window, 'mouseup', ((e: MouseEvent) => {
    if (!controlling.value || !props.active) return;
    const button = (e.button === 2 ? 'right' : e.button === 1 ? 'middle' : 'left') as 'left' | 'middle' | 'right';
    pressedButtons.delete(button);
    sendInput({ type: 'mouseUp', button });
  }) as EventListener);
  add(canvas, 'wheel', ((e: WheelEvent) => {
    if (!controlling.value || !props.active) return;
    e.preventDefault();
    sendInput({ type: 'scroll', deltaX: e.deltaX, deltaY: e.deltaY });
  }) as EventListener, { passive: false });
  // 键盘事件挂 document：点击工具栏后 canvas 未必有焦点，Esc 必须始终可达。
  add(document, 'keydown', ((e: KeyboardEvent) => {
    if (!controlling.value || !props.active) return;
    if (e.code === 'Escape') {
      e.preventDefault();
      exitControl();
      return;
    }
    e.preventDefault();
    pressedKeys.add(e.code);
    sendInput({ type: 'keyDown', code: e.code });
  }) as EventListener);
  add(document, 'keyup', ((e: KeyboardEvent) => {
    if (!controlling.value || !props.active) return;
    e.preventDefault();
    pressedKeys.delete(e.code);
    sendInput({ type: 'keyUp', code: e.code });
  }) as EventListener);
  add(document, 'pointerlockchange', (() => {
    if (controlling.value && document.pointerLockElement !== canvas) exitControl();
  }) as EventListener);
  add(window, 'blur', (() => {
    if (!ignoreBlurExit && controlling.value) exitControl();
  }) as EventListener);
  add(document, 'visibilitychange', (() => {
    if (!ignoreBlurExit && document.hidden && controlling.value) exitControl();
  }) as EventListener);
}

// AI / MCP 控制：复用 rdp-control 通道，让同一套 rdp_* 工具操作本机桌面
function handleControlMessage(msg: any): void {
  if (!msg) return;
  if (msg.type === 'rdp-control-call') {
    void executeControl(msg.id, msg.method, msg.params || {});
    return;
  }
  if (msg.type === 'ai-agent-event' && aiChatRef.value && (!msg.sessionId || msg.sessionId === sessionId.value)) {
    aiChatRef.value.handleAgentEvent(msg.event);
  }
}

function handleAISend(msg: any): void {
  controlTransport?.send(msg);
}

function getDesktopContext(): { text?: string; screenshot?: string } | undefined {
  if (status.value !== 'connected') return undefined;
  const canvas = canvasEl.value;
  return {
    text: [
      `本机桌面: ${props.connection?.name || '当前机器'}`,
      `平台: ${navigator.platform || navigator.userAgent}`,
      canvas ? `画面: ${canvas.width}x${canvas.height}` : '',
    ].filter(Boolean).join('\n'),
    screenshot: canvas?.toDataURL('image/jpeg', 0.7),
  };
}

function handleAddToChat(): void {
  const ctx = getDesktopContext();
  attachTerminalToChat({
    sessionId: sessionId.value,
    sessionName: props.connection?.name || '本机桌面',
    connectionId: String(props.connection?.id ?? ''),
    connectionType: 'local-desktop',
    snapshot: ctx?.text || '',
    snapshotImage: ctx?.screenshot || '',
    // 与 RDP 共用 rdp_* 控制工具，按 GUI 会话绑定
    sessionKind: 'rdp',
  });
}

function connectControlChannel(): void {
  controlTransport?.dispose();
  controlTransport = null;
  if (controlTimer) { clearTimeout(controlTimer); controlTimer = null; }
  const register = {
    type: 'rdp-control-register',
    data: { sessionId: sessionId.value, connectionId: props.connection?.id, name: props.connection?.name, kind: 'desktop' },
  };
  if (isElectronIPC()) {
    // Electron 生产的 app:// 页面不能连 /ws/terminal，复用 terminalIPC 通道。
    const ipc = (window as any).electronAPI?.terminalIPC;
    if (!ipc) return;
    const remove = ipc.onMessage((msg: any) => {
      handleControlMessage(msg);
    });
    controlTransport = {
      send: (msg) => { ipc.send(msg); },
      dispose: () => { try { remove?.(); } catch { /* ignore */ } },
    };
    controlTransport.send(register);
    return;
  }
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const token = new URLSearchParams(location.search).get('token');
  const wsUrl = `${protocol}//${location.host}/ws/terminal${token ? `?token=${encodeURIComponent(token)}` : ''}`;
  const ws = new WebSocket(wsUrl);
  controlTransport = {
    socket: ws,
    send: (msg) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      try { ws.send(JSON.stringify(msg)); } catch { /* ignore */ }
    },
    dispose: () => { try { ws.close(); } catch { /* ignore */ } },
  };
  ws.onopen = () => controlTransport?.send(register);
  ws.onmessage = (e: MessageEvent) => {
    let msg: any;
    try { msg = JSON.parse(String(e.data)); } catch { return; }
    handleControlMessage(msg);
  };
  ws.onclose = () => {
    if (controlTransport?.socket === ws) controlTransport = null;
    if (!disposed) controlTimer = setTimeout(connectControlChannel, 1500);
  };
}

async function executeControl(id: string, method: string, params: any): Promise<void> {
  const reply = (ok: boolean, result?: any, error?: string) => {
    try {
      controlTransport?.send({ type: 'rdp-control-result', id, ok, result, error });
    } catch { /* 连接已断开时忽略回包 */ }
  };
  try {
    let result: any = {};
    switch (method) {
      case 'screenshot': {
        const canvas = canvasEl.value;
        result = { image: canvas?.toDataURL('image/jpeg', params.quality || 0.6), width: canvas?.width, height: canvas?.height };
        break;
      }
      case 'click': {
        const x = Math.max(0, Math.round(Number(params.x) || 0));
        const y = Math.max(0, Math.round(Number(params.y) || 0));
        const button = params.button === 'right' ? 'right' : params.button === 'middle' ? 'middle' : 'left';
        aiOverlay?.click(x, y, button === 'right' ? 2 : 0, !!params.doubleClick);
        sendInput({ type: 'click', x, y, button, doubleClick: !!params.doubleClick });
        result = { clicked: true, x, y, button };
        break;
      }
      case 'type':
        aiOverlay?.caption(`AI 输入：${String(params.text || '') || '(空)'}`);
        sendInput({ type: 'type', text: String(params.text || '') });
        result = { typed: String(params.text || '').length };
        break;
      case 'key':
        aiOverlay?.caption(`AI 按键：${[...(params.modifiers || []), String(params.key || '')].join(' + ')}`);
        sendInput({ type: 'key', key: String(params.key || ''), modifiers: params.modifiers || [] });
        result = { key: params.key };
        break;
      case 'scroll':
        aiOverlay?.caption(`AI 滚动：${Number(params.deltaY) > 0 ? '↓' : '↑'}`);
        sendInput({ type: 'scroll', deltaX: Number(params.deltaX) || 0, deltaY: Number(params.deltaY) || 0 });
        result = { scrolled: true };
        break;
      case 'clipboard':
        aiOverlay?.caption('AI 已写入远程剪贴板');
        result = { clipboardUpdated: false };
        break;
      default:
        throw new Error(`本机桌面不支持：${method}`);
    }
    reply(true, result);
  } catch (err: any) {
    reply(false, undefined, err?.message || String(err));
  }
}

async function connect(): Promise<void> {
  if (disposed) return;
  const seq = ++connectionSeq;
  status.value = 'connecting';
  errorMessage.value = '';
  try {
    transport?.close();
    transport = new LocalDesktopTransport();
    transport.onMessage((msg) => {
      if (seq !== connectionSeq) return;
      switch (msg.type) {
        case 'capabilities':
          if (!msg.available) {
            status.value = 'error';
            errorMessage.value = msg.reason || '本机桌面不可用';
            return;
          }
          transport?.send({ type: 'start', fps: 10 });
          break;
        case 'started':
          status.value = 'connected';
          if (!inputsReady) { setupInputs(); inputsReady = true; }
          connectControlChannel();
          break;
        case 'frame':
          drawFrame(msg.data);
          break;
        case 'disconnected':
          status.value = 'disconnected';
          errorMessage.value = msg.message || '本机桌面连接已断开';
          break;
        case 'error':
          status.value = 'error';
          errorMessage.value = msg.message || String(msg.message);
          toast.error(errorMessage.value);
          break;
      }
    });
    await transport.connect();
  } catch (err: any) {
    if (seq !== connectionSeq) return;
    status.value = 'error';
    errorMessage.value = err?.message || String(err);
  }
}

function hasLiveTransport(): boolean {
  return !!transport?.isOpen;
}

function waitForPermissions(target: LocalDesktopTransport): Promise<any> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let off: () => void = () => {};
    const cleanup = () => {
      off();
      if (timer) clearTimeout(timer);
    };
    off = target.onMessage((msg) => {
      if (msg?.type === 'permissions') {
        cleanup();
        resolve(msg);
        return;
      }
      if (msg?.type === 'error' || msg?.type === 'disconnected') {
        cleanup();
        reject(new Error(msg?.message || t('rdp.permissionCheckTimeout')));
      }
    });
    timer = setTimeout(() => {
      cleanup();
      reject(new Error(t('rdp.permissionCheckTimeout')));
    }, 10000);
    target.send({ type: 'request-permissions' });
  });
}

async function checkPermissions(): Promise<void> {
  if (permissionCheckPending) return;
  permissionCheckPending = true;
  const useExisting = hasLiveTransport();
  const probe = useExisting ? transport! : new LocalDesktopTransport();
  let shouldReconnect = false;
  try {
    if (!useExisting) await probe.connect();
    const result = await waitForPermissions(probe);
    const ready = result?.screen === 'authorized' && result?.accessibility === 'authorized' && !result?.reason;
    if (ready) {
      toast.info(t('rdp.permissionReady'));
      shouldReconnect = status.value !== 'connected';
      if (shouldReconnect) errorMessage.value = '';
      return;
    }
    errorMessage.value = result?.reason || t('rdp.permissionRequested');
    if (status.value !== 'connected') status.value = 'error';
    if (Array.isArray(result?.requested) && result.requested.length) toast.warning(t('rdp.permissionRequested'));
    else toast.warning(errorMessage.value);
  } catch (err: any) {
    const message = err?.message || String(err);
    errorMessage.value = message || t('rdp.permissionCheckTimeout');
    if (status.value !== 'connected') status.value = 'error';
    toast.error(errorMessage.value);
  } finally {
    if (!useExisting) probe.close();
    permissionCheckPending = false;
    if (shouldReconnect && !disposed) reconnect();
  }
}

function reconnect(): void { void connect(); }

function cleanup(emitClose = true): void {
  exitControl();
  disposed = true;
  connectionSeq++;
  permissionCheckPending = false;
  inputsReady = false;
  recorder?.dispose(true);
  recorder = null;
  aiOverlay?.setRecording(false);
  aiOverlay?.reset();
  transport?.send({ type: 'stop' });
  transport?.close();
  transport = null;
  controlTransport?.dispose();
  controlTransport = null;
  if (controlTimer) clearTimeout(controlTimer);
  controlTimer = null;
  stopControlExit?.();
  stopControlExit = null;
  for (const l of domListeners) {
    try { l.target.removeEventListener(l.type, l.handler); } catch { /* ignore */ }
  }
  domListeners.length = 0;
  if (emitClose) status.value = 'disconnected';
}

onMounted(() => {
  disposed = false;
  resizeObserver = new ResizeObserver(() => fitDisplay());
  if (viewportEl.value) resizeObserver.observe(viewportEl.value);
  initChatContextBridge();
  stopControlExit = desktopHostApi()?.onLocalDesktopControlExit?.(() => exitControl(false)) || null;
  stopChatAvailability = onChatContextAvailability((capability) => {
    chatAvailable.value = !!capability.available;
  });
  void connect();
});
onBeforeUnmount(() => {
  stopChatAvailability?.();
  stopChatAvailability = null;
  resizeObserver?.disconnect();
  resizeObserver = null;
  cleanup();
  aiOverlay?.dispose();
  aiOverlay = null;
});
watch(() => props.connection?.id, () => { cleanup(false); disposed = false; void connect(); });
watch(() => props.active, (v) => {
  if (!v) exitControl();
  else setTimeout(fitDisplay, 30);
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
.rdp-btn.active, .rdp-btn.recording { background: #3a2222; color: #ff8a8a; }
.rdp-btn:disabled { opacity: 0.4; cursor: default; }
.rdp-rec-indicator { display: inline-flex; align-items: center; gap: 4px; color: #ff8a8a; font-size: 11px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.rdp-control-hint { color: #ffb4a2; font-size: 11px; white-space: nowrap; }
.rdp-body { flex: 1; display: flex; min-height: 0; }
.rdp-viewport { flex: 1; overflow: hidden; display: flex; align-items: center; justify-content: center; background: #000; position: relative; min-height: 0; }
.rdp-canvas { outline: none; flex-shrink: 0; display: block; }
.rdp-overlay-canvas { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); pointer-events: none; }
.desktop-ai-wrapper { width: 380px; min-width: 300px; border-left: 1px solid #333; display: flex; flex-direction: column; min-height: 0; }
.rdp-overlay { position: absolute; inset: 34px 0 0 0; display: flex; align-items: center; justify-content: center; background: rgba(26,26,26,0.85); color: #ccc; font-size: 13px; z-index: 5; }
.desktop-error-panel { width: min(620px, calc(100% - 32px)); max-height: calc(100% - 32px); overflow-y: auto; padding: 22px 24px; background: #252526; border: 1px solid #444; border-radius: 8px; box-shadow: 0 8px 28px rgba(0,0,0,0.45); text-align: center; }
.desktop-error-icon { font-size: 28px; color: #f0b37e; margin-bottom: 8px; }
.desktop-error-title { font-size: 16px; font-weight: 600; color: #f2f2f2; margin-bottom: 10px; }
.desktop-error-message { color: #f0b7b7; line-height: 1.6; margin-bottom: 12px; white-space: pre-wrap; }
.desktop-error-detail { color: #bdbdbd; line-height: 1.7; text-align: left; background: #1e1e1e; border: 1px solid #3a3a3a; border-radius: 6px; padding: 12px 14px; margin-bottom: 16px; }
.desktop-error-actions { display: flex; justify-content: center; gap: 10px; flex-wrap: wrap; }
</style>
