<template>
  <div class="adb-tab">
    <div class="adb-toolbar">
      <span class="adb-title"><i class="bi bi-phone me-1"></i>{{ connection?.name || 'Android 设备' }}</span>
      <span class="adb-status" :class="status">{{ statusText }}</span>
      <button class="adb-btn" :title="t('adb.back')" :disabled="status !== 'connected'" @click="sendKey('BACK')"><i class="bi bi-arrow-left"></i></button>
      <button class="adb-btn" :title="t('adb.home')" :disabled="status !== 'connected'" @click="sendKey('HOME')"><i class="bi bi-house"></i></button>
      <button class="adb-btn" :title="t('adb.menu')" :disabled="status !== 'connected'" @click="sendKey('MENU')"><i class="bi bi-list"></i></button>
      <input
        v-model="textToSend"
        class="adb-text-input"
        :placeholder="t('adb.textPlaceholder')"
        :disabled="status !== 'connected'"
        @keyup.enter="sendText"
      >
      <button class="adb-btn" :title="t('rdp.screenshot')" :disabled="status !== 'connected'" @click="saveScreenshot"><i class="bi bi-camera"></i></button>
      <button class="adb-btn" :title="t('rdp.reconnect')" @click="reconnect"><i class="bi bi-arrow-clockwise"></i></button>
      <button v-if="status === 'connected'" class="adb-btn" :class="{ active: showAIChat }" :title="t('adb.aiChat')" @click="showAIChat = !showAIChat">
        <i class="bi bi-robot"></i>
      </button>
      <button v-if="chatAvailable && status === 'connected'" class="adb-btn" :title="t('adb.addToChat')" @click="handleAddToChat">
        <i class="bi bi-chat-square-text"></i>
      </button>
    </div>
    <div class="adb-body">
      <div class="adb-viewport" ref="viewportEl">
        <canvas ref="canvasEl" class="adb-canvas" tabindex="0"></canvas>
      </div>
      <div v-show="showAIChat" class="adb-ai-wrapper">
        <AIChat
          ref="aiChatRef"
          :sessionId="aiSessionId"
          :sessionName="connection?.name || 'Android 设备'"
          :connectionId="connection?.id"
          :isOpen="showAIChat"
          :getRdpContext="getDeviceContext"
          @close="showAIChat = false"
          @ws-send="handleAISend"
          @open-settings="$emit('open-ai-settings')"
        />
      </div>
    </div>
    <div v-if="status !== 'connected'" class="adb-overlay">
      <span>{{ errorMessage || statusText }}</span>
      <button v-if="status === 'error'" class="adb-btn ms-3" @click="reconnect">{{ t('rdp.reconnect') }}</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import AIChat from '@/components/ai-chat/index.vue';
import { AdbTransport } from '@/utils/adb-transport';
import { attachTerminalToChat, isChatContextAvailable, onChatContextAvailability } from '@/utils/vscode-mcp';
import { saveBlob, timestampedFileName } from '@/utils/save-blob';
import { toast } from '@/utils/toast';

function isElectronIPC(): boolean {
  return !!((window as any).electronAPI?.isElectron && (window as any).electronAPI?.isPackaged);
}

const props = defineProps<{
  tabId: string;
  connection?: any;
  active: boolean;
}>();
const emit = defineEmits<{
  (e: 'status-change', status: 'connecting' | 'connected' | 'disconnected' | 'error' | 'reconnecting', sessionId?: string): void;
  (e: 'open-ai-settings'): void;
}>();
const { t } = useI18n();

type Status = 'connecting' | 'connected' | 'disconnected' | 'error';
const status = ref<Status>('connecting');
const errorMessage = ref('');
const statusText = computed(() =>
  status.value === 'connected' ? t('tab.connected')
    : status.value === 'error' ? t('tab.error')
      : status.value === 'connecting' ? t('tab.connecting') : t('tab.disconnected'));

const viewportEl = ref<HTMLElement | null>(null);
const canvasEl = ref<HTMLCanvasElement | null>(null);
const textToSend = ref('');
const showAIChat = ref(false);
const chatAvailable = ref(isChatContextAvailable());
const aiChatRef = ref<any>(null);
const aiSessionId = computed(() => `adb-${props.tabId}`);

let transport: AdbTransport | null = null;
let controlWs: any = null;
let controlReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let resizeObserver: ResizeObserver | null = null;
let disposed = false;
let stopAvailability: (() => void) | null = null;
const domListeners: Array<{ target: EventTarget; type: string; handler: EventListener }> = [];
let pointerStart: { x: number; y: number; at: number } | null = null;

function sendInput(input: any): void {
  transport?.send({ type: 'input', input });
}

function sendKey(key: string): void {
  sendInput({ type: 'key', key });
}

function sendText(): void {
  const text = textToSend.value.trim();
  if (!text) return;
  sendInput({ type: 'text', text });
  textToSend.value = '';
}

function fitDisplay(): void {
  const canvas = canvasEl.value;
  const vp = viewportEl.value;
  if (!canvas || !vp || !canvas.width || !canvas.height || !props.active) return;
  const scale = Math.min(vp.clientWidth / canvas.width, vp.clientHeight / canvas.height);
  canvas.style.width = `${Math.floor(canvas.width * scale)}px`;
  canvas.style.height = `${Math.floor(canvas.height * scale)}px`;
}

function drawFrame(data: string): void {
  const canvas = canvasEl.value;
  if (!canvas || !data) return;
  const img = new Image();
  img.onload = () => {
    if (disposed) return;
    if (canvas.width !== img.width || canvas.height !== img.height) {
      canvas.width = img.width;
      canvas.height = img.height;
      fitDisplay();
    }
    canvas.getContext('2d')?.drawImage(img, 0, 0);
  };
  img.src = `data:image/png;base64,${data}`;
}

function canvasPoint(e: { clientX: number; clientY: number }): { x: number; y: number } {
  const canvas = canvasEl.value!;
  const rect = canvas.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(canvas.width, Math.round((e.clientX - rect.left) * canvas.width / (rect.width || 1)))),
    y: Math.max(0, Math.min(canvas.height, Math.round((e.clientY - rect.top) * canvas.height / (rect.height || 1)))),
  };
}

/** tap/swipe 判定阈值按显示像素折算到设备像素，避免高分辨率屏上手抖被当成滑动 */
function tapThreshold(): number {
  const canvas = canvasEl.value;
  if (!canvas) return 12;
  const rect = canvas.getBoundingClientRect();
  const scale = Math.max(canvas.width / (rect.width || 1), canvas.height / (rect.height || 1));
  return 6 * Math.max(1, scale);
}

function setupInputs(): void {
  const canvas = canvasEl.value;
  if (!canvas) return;
  const add = (target: EventTarget, type: string, handler: EventListener) => {
    target.addEventListener(type, handler);
    domListeners.push({ target, type, handler });
  };
  add(canvas, 'pointerdown', ((e: PointerEvent) => {
    e.preventDefault();
    canvas.focus();
    canvas.setPointerCapture?.(e.pointerId);
    pointerStart = { ...canvasPoint(e), at: Date.now() };
  }) as EventListener);
  add(canvas, 'pointerup', ((e: PointerEvent) => {
    e.preventDefault();
    if (!pointerStart) return;
    const end = canvasPoint(e);
    const dist = Math.hypot(end.x - pointerStart.x, end.y - pointerStart.y);
    const duration = Math.max(50, Math.min(3000, Date.now() - pointerStart.at));
    if (dist < tapThreshold()) sendInput({ type: 'tap', x: end.x, y: end.y });
    else sendInput({
      type: 'swipe',
      fromX: pointerStart.x, fromY: pointerStart.y,
      toX: end.x, toY: end.y, duration,
    });
    pointerStart = null;
  }) as EventListener);
  add(canvas, 'wheel', ((e: WheelEvent) => {
    e.preventDefault();
    const p = canvasPoint(e);
    const delta = Math.max(-400, Math.min(400, e.deltaY));
    const toY = Math.max(0, Math.min(canvas.height, p.y + delta));
    sendInput({ type: 'swipe', fromX: p.x, fromY: p.y, toX: p.x, toY, duration: 200 });
  }) as EventListener);
}

// ===== AI 控制通道：复用服务端 rdp-control 协议，sessionId 用 adb- 前缀区分 =====
function sendAIMessage(msg: any): boolean {
  if (!controlWs || controlWs.readyState !== 1) return false;
  try {
    if (isElectronIPC()) (window as any).electronAPI.terminalIPC.send(msg);
    else controlWs.send(JSON.stringify(msg));
    return true;
  } catch { return false; }
}

function handleAISend(msg: any): void {
  sendAIMessage(msg);
}

function connectControlChannel(): void {
  if (controlWs && controlWs.readyState === 1) return;
  if (isElectronIPC()) {
    const ipc = (window as any).electronAPI.terminalIPC;
    controlWs = { readyState: 1 } as any;
    const remove = ipc.onMessage((msg: any) => handleAIChannelMessage(msg));
    (controlWs as any).dispose = remove;
    registerControl();
    return;
  }
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const token = new URLSearchParams(location.search).get('token');
  const ws = new WebSocket(`${protocol}//${location.host}/ws/terminal${token ? `?token=${encodeURIComponent(token)}` : ''}`);
  controlWs = ws;
  ws.onopen = () => registerControl();
  ws.onmessage = (e: MessageEvent) => {
    let msg: any;
    try { msg = JSON.parse(String(e.data)); } catch { return; }
    handleAIChannelMessage(msg);
  };
  ws.onclose = () => {
    if (!disposed && status.value === 'connected') {
      controlReconnectTimer = setTimeout(connectControlChannel, 1500);
    }
  };
}

function registerControl(): void {
  sendAIMessage({
    type: 'rdp-control-register',
    data: {
      sessionId: aiSessionId.value,
      connectionId: props.connection?.id,
      name: props.connection?.name,
      host: props.connection?.options?.adb?.device,
      kind: 'adb',
    },
  });
}

function handleAIChannelMessage(msg: any): void {
  if (!msg) return;
  switch (msg.type) {
    case 'rdp-control-call':
      void executeControl(msg.id, msg.method, msg.params || {});
      break;
    case 'ai-agent-event':
      if (aiChatRef.value && (!msg.sessionId || msg.sessionId === aiSessionId.value)) {
        aiChatRef.value.handleAgentEvent(msg.event);
      }
      break;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(ms, 10000))));
}

async function executeControl(id: string, method: string, params: any): Promise<void> {
  const reply = (ok: boolean, result?: any, error?: string) => {
    sendAIMessage({ type: 'rdp-control-result', id, ok, result, error });
  };
  try {
    if (status.value !== 'connected' || !transport) throw new Error('Android device not connected');
    let result: any = {};
    const int = (v: unknown) => Math.max(0, Math.round(Number(v) || 0));
    switch (method) {
      case 'screenshot': {
        const canvas = canvasEl.value;
        result = {
          image: canvas?.toDataURL('image/jpeg', Number(params.quality) || 0.7),
          width: canvas?.width, height: canvas?.height,
        };
        break;
      }
      case 'click':
      case 'tap': {
        const x = int(params.x), y = int(params.y);
        sendInput({ type: 'tap', x, y });
        result = { tapped: true, x, y };
        break;
      }
      case 'swipe': {
        const fromX = int(params.fromX ?? params.x);
        const fromY = int(params.fromY ?? params.y);
        const toX = int(params.toX ?? params.endX);
        const toY = int(params.toY ?? params.endY);
        sendInput({ type: 'swipe', fromX, fromY, toX, toY, duration: Number(params.duration) || 300 });
        result = { swiped: true, fromX, fromY, toX, toY };
        break;
      }
      case 'scroll': {
        const canvas = canvasEl.value;
        if (!canvas) throw new Error('Canvas unavailable');
        const x = Math.max(0, Math.min(canvas.width, Number(params.x ?? canvas.width / 2) || 0));
        const y = Math.max(0, Math.min(canvas.height, Number(params.y ?? canvas.height / 2) || 0));
        const dy = Number(params.deltaY) || 0;
        const toY = Math.max(0, Math.min(canvas.height, y + dy));
        sendInput({ type: 'swipe', fromX: x, fromY: y, toX: x, toY, duration: 250 });
        result = { scrolled: true };
        break;
      }
      case 'type':
      case 'input':
        sendInput({ type: 'text', text: String(params.text || '') });
        result = { typed: String(params.text || '').length };
        break;
      case 'key':
        sendInput({ type: 'key', key: String(params.key || '') });
        result = { key: params.key };
        break;
      case 'shell':
        result = { output: await transport.shell(String(params.command || ''), Number(params.timeoutMs) || 15000) };
        break;
      case 'wait':
        await sleep(Number(params.ms || params.durationMs) || 1000);
        result = { waited: true };
        break;
      default:
        throw new Error(`Android 设备不支持：${method}`);
    }
    reply(true, result);
  } catch (err: any) {
    reply(false, undefined, err?.message || String(err));
  }
}

function getDeviceContext(): { text?: string; screenshot?: string } | undefined {
  if (status.value !== 'connected') return undefined;
  const canvas = canvasEl.value;
  return {
    text: [
      `Android device: ${props.connection?.name || ''}`,
      `Device: ${props.connection?.options?.adb?.device || 'auto'}`,
      canvas ? `Screen: ${canvas.width}x${canvas.height}` : '',
    ].filter(Boolean).join('\n'),
    screenshot: canvas?.toDataURL('image/jpeg', 0.7),
  };
}

function handleAddToChat(): void {
  const ctx = getDeviceContext();
  attachTerminalToChat({
    sessionId: aiSessionId.value,
    sessionName: props.connection?.name || 'Android 设备',
    connectionId: String(props.connection?.id ?? ''),
    connectionType: 'adb',
    snapshot: ctx?.text || '',
    snapshotImage: ctx?.screenshot || '',
    // 与 RDP 共用控制通道，因此绑定为 GUI 会话
    sessionKind: 'rdp',
  });
}

function saveScreenshot(): void {
  const canvas = canvasEl.value;
  if (!canvas || status.value !== 'connected') return;
  canvas.toBlob((blob) => {
    if (!blob) { toast.error(t('rdp.screenshotFailed')); return; }
    const filename = timestampedFileName(`aicmd-android-${props.connection?.name || 'device'}`, 'png');
    void saveBlob(blob, filename).then((saved) => {
      if (saved) toast.success(`${t('rdp.screenshotSaved')}: ${filename}`);
    }).catch((err: any) => toast.error(`${t('rdp.screenshotFailed')}: ${err?.message || String(err)}`));
  }, 'image/png');
}

async function connect(): Promise<void> {
  if (disposed) return;
  status.value = 'connecting';
  errorMessage.value = '';
  try {
    transport?.close();
    transport = new AdbTransport(String(props.connection?.id || ''));
    transport.onMessage((msg) => {
      switch (msg.type) {
        case 'capabilities':
          if (!msg.available) {
            status.value = 'error';
            errorMessage.value = msg.reason || 'Android 设备不可用';
            return;
          }
          transport?.send({ type: 'start', fps: Number(props.connection?.options?.adb?.fps) || 8 });
          break;
        case 'started':
          status.value = 'connected';
          setupInputs();
          connectControlChannel();
          break;
        case 'frame':
          drawFrame(msg.data);
          break;
        case 'error':
          errorMessage.value = msg.message || String(msg);
          toast.error(errorMessage.value);
          break;
      }
    });
    await transport.connect();
  } catch (err: any) {
    status.value = 'error';
    errorMessage.value = err?.message || String(err);
  }
}

function reconnect(): void { void connect(); }

function cleanup(): void {
  disposed = true;
  transport?.send({ type: 'stop' });
  transport?.close();
  transport = null;
  try { (controlWs as any)?.dispose?.(); } catch { /* ignore */ }
  try { controlWs?.close?.(); } catch { /* ignore */ }
  controlWs = null;
  if (controlReconnectTimer) clearTimeout(controlReconnectTimer);
  controlReconnectTimer = null;
  for (const l of domListeners) {
    try { l.target.removeEventListener(l.type, l.handler); } catch { /* ignore */ }
  }
  domListeners.length = 0;
  pointerStart = null;
}

watch(() => status.value, (s) => {
  if (s === 'disconnected' || s === 'error') emit('status-change', s);
});

onMounted(() => {
  disposed = false;
  resizeObserver = new ResizeObserver(() => fitDisplay());
  if (viewportEl.value) resizeObserver.observe(viewportEl.value);
  stopAvailability = onChatContextAvailability((capability) => { chatAvailable.value = !!capability.available; });
  void connect();
});
onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  resizeObserver = null;
  stopAvailability?.();
  cleanup();
  // 只改状态，由 watch 统一上报，避免与直接 emit 重复发送 status-change
  status.value = 'disconnected';
});
watch(() => props.connection?.id, () => { cleanup(); disposed = false; void connect(); });
watch(() => props.active, (v) => { if (v) setTimeout(fitDisplay, 30); });
</script>

<style scoped>
.adb-tab { display: flex; flex-direction: column; width: 100%; height: 100%; background: #1a1a1a; position: relative; }
.adb-toolbar { display: flex; align-items: center; gap: 8px; height: 34px; padding: 0 10px; background: #252526; border-bottom: 1px solid #333; color: #ccc; font-size: 12px; flex-shrink: 0; }
.adb-title { font-weight: 600; white-space: nowrap; }
.adb-status { font-size: 11px; padding: 2px 8px; border-radius: 10px; background: #333; white-space: nowrap; }
.adb-status.connected { background: #2d5a3d; color: #b7e4c7; }
.adb-status.error { background: #6b2b2b; color: #f0b7b7; }
.adb-btn { background: transparent; border: none; color: #ccc; cursor: pointer; padding: 3px 6px; border-radius: 3px; font-size: 13px; }
.adb-btn:hover:not(:disabled) { background: #3a3a3a; }
.adb-btn.active { background: #2d4a6b; color: #b7d8f4; }
.adb-btn:disabled { opacity: 0.4; cursor: default; }
.adb-text-input { flex: 1; min-width: 80px; max-width: 260px; background: #1e1e1e; border: 1px solid #444; color: #ddd; border-radius: 3px; padding: 3px 8px; font-size: 12px; outline: none; }
.adb-text-input:focus { border-color: #0e639c; }
.adb-body { flex: 1; display: flex; min-height: 0; }
.adb-viewport { flex: 1; overflow: hidden; display: flex; align-items: center; justify-content: center; background: #000; min-height: 0; }
.adb-canvas { outline: none; flex-shrink: 0; display: block; touch-action: none; cursor: crosshair; }
.adb-ai-wrapper { width: 380px; min-width: 300px; border-left: 1px solid #333; display: flex; flex-direction: column; min-height: 0; }
.adb-overlay { position: absolute; inset: 34px 0 0 0; display: flex; align-items: center; justify-content: center; background: rgba(26,26,26,0.88); color: #ccc; font-size: 13px; z-index: 5; text-align: center; padding: 20px; }
</style>
