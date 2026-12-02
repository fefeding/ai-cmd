/**
 * RDP 工具定义的唯一来源。
 *
 * MCP stdio 入口（mcp-server.ts）与内置 AI Agent（ai.service.ts）都必须从这里取
 * name -> method 映射，避免再出现 `rdp_screenshot` 被原样当成 method 下发、
 * 而浏览器端只认 `screenshot` 的协议漂移。
 */

export type RdpMethod =
  | 'screenshot'
  | 'click'
  | 'type'
  | 'key'
  | 'scroll'
  | 'clipboard'
  | 'read_clipboard'
  | 'copy_text'
  | 'upload'
  | 'wait'
  | 'open_url'
  | 'paste'
  | 'batch'
  | 'wait_for'
  | 'find_text'
  | 'click_text'
  | 'ocr_find'
  // Android (adb) 原子方法：与 GUI 控制通道共用同一转发协议
  | 'tap'
  | 'swipe'
  | 'input'
  | 'shell';

export interface RdpToolDefinition {
  /** 暴露给 AI 的工具名：桌面工具为 rdp_*，Android 工具为 adb_* */
  name: string;
  /** 下发到后端 / 浏览器端的真正 method，不带前缀 */
  method: RdpMethod;
  description: string;
  /** MCP inputSchema 与内置 Agent 的 function.parameters 共用同一份 schema */
  parameters: any;
  annotations: Record<string, boolean>;
  /** 代理转发时的默认超时；不传则用 15000ms */
  timeoutMs?: number;
}

const readonly = { readOnlyHint: true, idempotentHint: true, openWorldHint: false };
const guiAction = { readOnlyHint: false, idempotentHint: false, openWorldHint: false };
const guiIdempotent = { readOnlyHint: false, idempotentHint: true, openWorldHint: false };

export const RDP_TOOLS: RdpToolDefinition[] = [
  {
    name: 'rdp_screenshot',
    method: 'screenshot',
    description:
      'Capture the attached remote desktop screen. Returns width/height, a local image path, and the image itself as MCP image content. ' +
      'Use it to inspect the screen before clicking. Optional region crops the image; coordinates in a cropped image are relative to the crop.',
    parameters: {
      type: 'object',
      properties: {
        quality: { type: 'number', minimum: 0.1, maximum: 1, description: 'JPEG quality, default 0.7.' },
        dedupe: {
          type: 'boolean',
          description:
            'Skip the image when the screen is pixel-identical to the last delivered screenshot ' +
            '(saves image tokens). When changed, includes diffRegion — the bounding box of what changed, in desktop pixels. ' +
            'Do NOT use for screen-stability polling (wait_for handles that).',
        },
        region: {
          type: 'object',
          description: 'Optional crop in desktop pixels (coordinates from a full screenshot).',
          properties: {
            x: { type: 'integer', minimum: 0 },
            y: { type: 'integer', minimum: 0 },
            width: { type: 'integer', minimum: 1 },
            height: { type: 'integer', minimum: 1 },
          },
          required: ['x', 'y', 'width', 'height'],
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
    annotations: readonly,
  },
  {
    name: 'rdp_click',
    method: 'click',
    description:
      'Click on the attached remote desktop at desktop pixel coordinates from rdp_screenshot. ' +
      'Set screenshot=true to capture the screen immediately after the click and include the image in the result — ' +
      'this fuses "click + observe" into one call and saves a model round-trip. ' +
      'Use screenshotRegion / screenshotQuality to zoom into a small area of the result.',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'integer' },
        y: { type: 'integer' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        doubleClick: { type: 'boolean' },
        screenshot: { type: 'boolean', description: 'Capture a screenshot right after the click and include it in the result.' },
        screenshotQuality: { type: 'number', minimum: 0.1, maximum: 1, description: 'JPEG quality for the follow-up screenshot.' },
        screenshotRegion: {
          type: 'object',
          description: 'Crop the follow-up screenshot; coordinates are in desktop pixels.',
          properties: {
            x: { type: 'integer', minimum: 0 },
            y: { type: 'integer', minimum: 0 },
            width: { type: 'integer', minimum: 1 },
            height: { type: 'integer', minimum: 1 },
          },
          required: ['x', 'y', 'width', 'height'],
          additionalProperties: false,
        },
      },
      required: ['x', 'y'],
      additionalProperties: false,
    },
    annotations: guiAction,
  },
  {
    name: 'rdp_type',
    method: 'type',
    description:
      'Type short text into the attached remote desktop via keyboard scancodes. ' +
      'For URLs, long text or non-ASCII text, use rdp_open_url / rdp_paste instead.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        enter: { type: 'boolean' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    annotations: guiAction,
  },
  {
    name: 'rdp_key',
    method: 'key',
    description: 'Press a key or shortcut on the attached remote desktop, e.g. Enter, Escape, Ctrl+C.',
    parameters: {
      type: 'object',
      properties: {
        key: { type: 'string' },
        modifiers: { type: 'array', items: { type: 'string', enum: ['ctrl', 'shift', 'alt', 'meta'] } },
      },
      required: ['key'],
      additionalProperties: false,
    },
    annotations: guiAction,
  },
  {
    name: 'rdp_scroll',
    method: 'scroll',
    description: 'Scroll the mouse wheel on the attached remote desktop.',
    parameters: {
      type: 'object',
      properties: { deltaX: { type: 'number' }, deltaY: { type: 'number' } },
      additionalProperties: false,
    },
    annotations: guiIdempotent,
  },
  {
    name: 'rdp_clipboard',
    method: 'clipboard',
    description: 'Set the clipboard of the attached remote desktop. Combine with rdp_key Ctrl+V to paste.',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
      additionalProperties: false,
    },
    annotations: guiIdempotent,
  },
  {
    name: 'rdp_read_clipboard',
    method: 'read_clipboard',
    description:
      'Read the current text from the remote desktop clipboard (synced locally on copy). ' +
      'Returns the text so it can be used as tool output — far cheaper than OCR/vision for reading labels, amounts and lists.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    annotations: readonly,
  },
  {
    name: 'rdp_copy_text',
    method: 'copy_text',
    description:
      'Select all (Ctrl+A), copy (Ctrl+C) and read the clipboard text in one call — ' +
      'the fastest way to read the text content of the focused window/document. ' +
      'Use this INSTEAD of screenshot+vision whenever you need to read text. ' +
      'Optional selector runs a click on given x/y first (e.g. a text field) before selecting all.',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'integer', description: 'Optional: click here first to focus the target control.' },
        y: { type: 'integer', description: 'Optional: click here first to focus the target control.' },
        selectAll: { type: 'boolean', description: 'Send Ctrl+A before Ctrl+C. Default true.' },
        maxChars: { type: 'integer', minimum: 1, description: 'Truncate result to this many characters. Default 8000.' },
      },
      additionalProperties: false,
    },
    annotations: guiAction,
    timeoutMs: 20000,
  },
  {
    name: 'rdp_upload',
    method: 'upload',
    description: 'Upload a base64-encoded file into the attached remote desktop via the RDP file channel.',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string' }, dataBase64: { type: 'string' } },
      required: ['name', 'dataBase64'],
      additionalProperties: false,
    },
    annotations: guiAction,
    timeoutMs: 60000,
  },
  {
    name: 'rdp_wait',
    method: 'wait',
    description: 'Wait briefly for the remote desktop UI to settle before another screenshot.',
    parameters: {
      type: 'object',
      properties: { ms: { type: 'integer', minimum: 100, maximum: 10000 } },
      required: ['ms'],
      additionalProperties: false,
    },
    annotations: guiIdempotent,
  },
  {
    name: 'rdp_open_url',
    method: 'open_url',
    description:
      'Open a URL in the remote desktop browser in one step (clipboard + Ctrl+L + Ctrl+V + Enter). ' +
      'The URL is opened ON THE REMOTE MACHINE, so it can reach hosts that only that machine can see. ' +
      'Only http(s) URLs are accepted. Prefer this over rdp_type for addresses: faster and avoids keyboard-layout errors.',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string', description: 'Full http(s) URL to open on the remote machine.' } },
      required: ['url'],
      additionalProperties: false,
    },
    annotations: guiAction,
  },
  {
    name: 'rdp_paste',
    method: 'paste',
    description: 'Put text on the remote desktop clipboard and paste it with Ctrl+V in one step.',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
      additionalProperties: false,
    },
    annotations: guiAction,
  },
  {
    name: 'rdp_batch',
    method: 'batch',
    description:
      'Run several RDP actions in one call, in order, avoiding a model round-trip per action. ' +
      'The timeout is a total budget for the whole batch. If a step fails, the call returns ok=false with ' +
      'failedIndex plus the results of every step that already ran (those actions DID happen on the remote desktop). ' +
      'Nested rdp_batch / rdp_wait_for steps are not allowed.',
    parameters: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: {
            type: 'object',
            properties: {
              tool: { type: 'string', description: 'Tool name or method, e.g. rdp_click or click.' },
              params: { type: 'object' },
            },
            required: ['tool'],
            additionalProperties: false,
          },
        },
        stopOnError: { type: 'boolean', description: 'Stop at the first failing step. Default true. Set false to continue past step failures.' },
      },
      required: ['steps'],
      additionalProperties: false,
    },
    annotations: guiAction,
    timeoutMs: 60000,
  },
  {
    name: 'rdp_find_text',
    method: 'find_text',
    description:
      'Locate a piece of text on the remote desktop by OCR/vision and return its center coordinates and bounding box. ' +
      'Uses fast client-side OCR first (zero LLM round-trip), falling back to LLM vision only on miss. ' +
      'Use this when you know WHAT to click but not where — e.g. a button label, menu item or tab name. ' +
      'Coordinates are in desktop pixels (absolute), so they can be passed straight to rdp_click. ' +
      'If region is given, the search is limited to that desktop-pixel rectangle and returned coordinates are still absolute.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The text to find (exact or approximate; Chinese and English both supported).' },
        index: { type: 'integer', minimum: 0, description: 'Which match to return when several exist. Default 0.' },
        ocr: { type: 'boolean', description: 'Use client-side OCR first (default true). Set false to force LLM vision.' },
        ocrTimeoutMs: { type: 'integer', minimum: 1000, description: 'OCR timeout in ms (default 8000).' },
        region: {
          type: 'object',
          description: 'Optional search area in desktop pixels.',
          properties: {
            x: { type: 'integer', minimum: 0 },
            y: { type: 'integer', minimum: 0 },
            width: { type: 'integer', minimum: 1 },
            height: { type: 'integer', minimum: 1 },
          },
          required: ['x', 'y', 'width', 'height'],
          additionalProperties: false,
        },
      },
      required: ['text'],
      additionalProperties: false,
    },
    annotations: readonly,
    timeoutMs: 30000,
  },
  {
    name: 'rdp_click_text',
    method: 'click_text',
    description:
      'Find text on screen with OCR/vision and click its center in one call — fuses "locate + click + observe" into a single tool call. ' +
      'Uses fast client-side OCR first, falling back to LLM vision on miss. ' +
      'Prefer this over manually reading coordinates from a screenshot when the target has a visible label. ' +
      'Set screenshot=true to include a follow-up screenshot in the result.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The text label to click.' },
        index: { type: 'integer', minimum: 0, description: 'Which match to click when several exist. Default 0.' },
        ocr: { type: 'boolean', description: 'Use client-side OCR first (default true). Set false to force LLM vision.' },
        ocrTimeoutMs: { type: 'integer', minimum: 1000, description: 'OCR timeout in ms (default 8000).' },
        region: {
          type: 'object',
          description: 'Optional search area in desktop pixels.',
          properties: {
            x: { type: 'integer', minimum: 0 },
            y: { type: 'integer', minimum: 0 },
            width: { type: 'integer', minimum: 1 },
            height: { type: 'integer', minimum: 1 },
          },
          required: ['x', 'y', 'width', 'height'],
          additionalProperties: false,
        },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button. Default left.' },
        doubleClick: { type: 'boolean' },
        screenshot: { type: 'boolean', description: 'Capture a screenshot right after clicking and include it in the result.' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    annotations: guiAction,
    timeoutMs: 35000,
  },
  {
    name: 'rdp_wait_for',
    method: 'wait_for',
    description:
      'Poll screenshots until the remote desktop stops changing, and return the stable screenshot. ' +
      'Prefer this over a fixed rdp_wait + rdp_screenshot when waiting for a page to load. ' +
      'If the screen keeps changing (animation, video) the call returns the last frame with stable=false and a reason; ' +
      'treat that as "loaded but animated" rather than retrying forever.',
    parameters: {
      type: 'object',
      properties: {
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 30000, description: 'Total poll budget. Default 8000.' },
        intervalMs: { type: 'integer', minimum: 100, maximum: 2000, description: 'Default 400.' },
        stableFrames: { type: 'integer', minimum: 1, maximum: 5, description: 'Default 2.' },
        screenshotParams: {
          type: 'object',
          description: 'Optional quality/region forwarded to rdp_screenshot for each poll.',
        },
      },
      additionalProperties: false,
    },
    annotations: readonly,
    timeoutMs: 45000,
  },

  // ===== Android 设备工具：复用同一条 GUI 控制通道，方法在 adb-tab.vue 执行 =====
  {
    name: 'adb_screenshot',
    method: 'screenshot',
    description: 'Capture the Android phone screen. Returns width/height and the image itself as image content. Use this to inspect the screen before tapping.',
    parameters: {
      type: 'object',
      properties: { quality: { type: 'number', minimum: 0.1, maximum: 1, description: 'JPEG quality, default 0.7.' } },
      additionalProperties: false,
    },
    annotations: readonly,
    timeoutMs: 15000,
  },
  {
    name: 'adb_tap',
    method: 'tap',
    description: 'Tap the Android screen at coordinates from adb_screenshot (screen pixels).',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'integer', minimum: 0 },
        y: { type: 'integer', minimum: 0 },
      },
      required: ['x', 'y'],
      additionalProperties: false,
    },
    annotations: guiAction,
  },
  {
    name: 'adb_swipe',
    method: 'swipe',
    description: 'Swipe on the Android screen from one point to another, e.g. to scroll a list.',
    parameters: {
      type: 'object',
      properties: {
        fromX: { type: 'integer', minimum: 0 },
        fromY: { type: 'integer', minimum: 0 },
        toX: { type: 'integer', minimum: 0 },
        toY: { type: 'integer', minimum: 0 },
        duration: { type: 'integer', minimum: 50, maximum: 10000, description: 'Swipe duration in ms, default 300.' },
      },
      required: ['fromX', 'fromY', 'toX', 'toY'],
      additionalProperties: false,
    },
    annotations: guiAction,
  },
  {
    name: 'adb_input',
    method: 'input',
    description: 'Type text into the focused Android field using adb input text. ASCII only; non-ASCII text should be entered through the clipboard or an IME.',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
      additionalProperties: false,
    },
    annotations: guiAction,
  },
  {
    name: 'adb_key',
    method: 'key',
    description: 'Press an Android keyevent, e.g. HOME, BACK, MENU, ENTER, POWER, VOLUME_UP.',
    parameters: {
      type: 'object',
      properties: { key: { type: 'string', description: 'Android keyevent name.' } },
      required: ['key'],
      additionalProperties: false,
    },
    annotations: guiAction,
  },
  {
    name: 'adb_shell',
    method: 'shell',
    description: 'Run a shell command on the Android device via adb shell. Use for inspecting packages, files, settings, logs, and launching apps.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Command passed to adb shell, e.g. "pm list packages" or "am start -n pkg/.Activity".' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 60000, description: 'Default 15000.' },
      },
      required: ['command'],
      additionalProperties: false,
    },
    annotations: guiAction,
    timeoutMs: 20000,
  },
  {
    name: 'adb_wait',
    method: 'wait',
    description: 'Wait for a fixed duration before the next Android action.',
    parameters: {
      type: 'object',
      properties: { ms: { type: 'integer', minimum: 100, maximum: 10000, description: 'Default 1000.' } },
      additionalProperties: false,
    },
    annotations: readonly,
    timeoutMs: 12000,
  },
];

/** 会在浏览器端执行的原子方法（RdpControlService 直接转发） */
export const RDP_PRIMITIVE_METHODS: RdpMethod[] = [
  'screenshot', 'click', 'type', 'key', 'scroll', 'clipboard', 'read_clipboard', 'upload', 'wait', 'ocr_find',
  'tap', 'swipe', 'input', 'shell',
];

export const RDP_METHODS: RdpMethod[] = RDP_TOOLS.map((tool) => tool.method);

/** 仅内部使用的方法：不暴露给 AI 工具列表，但控制通道要能识别。 */
const INTERNAL_METHODS: RdpMethod[] = ['ocr_find'];
const ALL_METHODS: RdpMethod[] = [...RDP_METHODS, ...INTERNAL_METHODS];

/** 会话类型：rdp = 远程桌面 GUI；adb = Android 设备（与 RDP 共用控制通道，但可用工具不同）。 */
export type GuiSessionKind = 'rdp' | 'adb';

/** Android 会话可用的 method（由 adb_* 工具定义派生，不手写）。 */
export const ADB_METHODS: ReadonlySet<string> = new Set(
  RDP_TOOLS.filter((tool) => tool.name.startsWith('adb_')).map((tool) => tool.method)
);
/** 桌面会话可用的 method（由 rdp_* 工具定义派生，不手写）。 */
export const DESKTOP_METHODS: ReadonlySet<string> = new Set(
  RDP_TOOLS.filter((tool) => tool.name.startsWith('rdp_')).map((tool) => tool.method)
);

/**
 * 校验 method 是否允许用于指定类型的 GUI 会话。
 * 注意按 method（而非工具名）校验：adb_tap 与 rdp_click 都归一化为不同 method，
 * 所以「桌面会话调用 adb_*」与「Android 会话调用桌面专属工具」都会在这里被拒绝。
 * 无前缀写法（rdp_batch 子步骤、内置 Agent）按会话类型各自放行。
 */
export function guiMethodAllowed(kind: GuiSessionKind, method: string): boolean {
  return kind === 'adb' ? ADB_METHODS.has(method) : DESKTOP_METHODS.has(method);
}

/** 接受 `rdp_screenshot` / `adb_screenshot` 和无前缀写法，其它一律拒绝。 */
export function normalizeRdpMethod(input: unknown): RdpMethod | undefined {
  if (typeof input !== 'string') return undefined;
  let value = input.trim();
  if (value.startsWith('rdp_') || value.startsWith('adb_')) value = value.slice(4);
  return (ALL_METHODS as string[]).includes(value) ? (value as RdpMethod) : undefined;
}

export function isRdpToolName(input: unknown): boolean {
  return typeof input === 'string' && /^(rdp|adb)_/.test(input) && !!normalizeRdpMethod(input);
}

export function rdpMethodAllowed(method: RdpMethod): boolean {
  return RDP_PRIMITIVE_METHODS.includes(method);
}

export function rdpTimeoutMs(method: RdpMethod): number {
  return RDP_TOOLS.find((tool) => tool.method === method)?.timeoutMs || 15000;
}

export function supportedMethodsText(): string {
  return RDP_TOOLS.map((tool) => tool.name).join(', ');
}

/**
 * 从 RDP 调用结果里收集所有截图 data URI（顶层 + batch 步骤），并返回去掉 data URI 的副本。
 * MCP 路径与内置 Agent 路径共用：MCP 把图落盘成 image content，Agent 把图挂到下一轮消息。
 */
export function collectRdpImages(result: any): { images: string[]; stripped: any } {
  const images: string[] = [];
  if (!result || typeof result !== 'object') return { images, stripped: result };
  const isImage = (v: unknown): v is string => typeof v === 'string' && v.startsWith('data:image/');
  const omitImage = (obj: any) => {
    const { image, ...rest } = obj;
    return rest;
  };
  let stripped = result;
  if (isImage(result.image)) {
    images.push(result.image);
    stripped = omitImage(stripped);
  }
  if (Array.isArray(result.results)) {
    stripped = {
      ...stripped,
      results: result.results.map((step: any) => {
        if (!step?.result || !isImage(step.result.image)) return step;
        images.push(step.result.image);
        return { ...step, result: omitImage(step.result) };
      }),
    };
  }
  return { images, stripped };
}

/** 面向模型的工具结果摘要：MCP 与内置 Agent 文本一致，避免两条路径的行为出现差异。 */
export function summarizeRdpResult(method: RdpMethod, result: any, imageNote?: string): string {
  const note = imageNote ?? '';
  if (method === 'screenshot' || method === 'wait_for') {
    const size = result?.width && result?.height ? `${result.width}x${result.height}` : '?';
    let flag = '';
    if (method === 'wait_for') {
      flag = result?.stable === false
        ? ` (not stable: ${result?.reason || 'screen kept changing'}; ${result?.frames || 0} frames in ${result?.elapsedMs || 0}ms — treat as loaded-but-animated, do not retry forever)`
        : ` (stable after ${result?.frames || 0} frames, ${result?.elapsedMs || 0}ms)`;
    }
    const region = result?.width && result?.height && (result as any).region
      ? ` region=${JSON.stringify((result as any).region)}; coordinates in this image are relative to the region origin`
      : '';
    if (method === 'screenshot' && result?.unchanged) {
      return `Screenshot: screen unchanged since last delivered screenshot — no image attached; the previous screenshot still reflects the current screen.${note}`;
    }
    const diff = method === 'screenshot' && (result as any).diffRegion
      ? ` changed region=${JSON.stringify((result as any).diffRegion)} (desktop pixels); use rdp_screenshot with this region to inspect details cheaply`
      : '';
    return `Screenshot captured: ${size}${flag}${region}${diff}.${note}`;
  }
  if (method === 'read_clipboard' || method === 'copy_text') {
    const text = String(result?.text ?? '');
    const truncated = result?.truncated ? ' [truncated]' : '';
    return `${method}: ${text ? `\n${text}` : '(empty clipboard)'}${truncated}${note ? `\n${note}` : ''}`;
  }
  if (method === 'find_text') {
    const matches: any[] = Array.isArray(result?.matches) ? result.matches : [];
    if (!result?.ok || !matches.length) {
      return `find_text: ${result?.error || `no match for "${result?.text || ''}"`}.`;
    }
    const lines = matches.map((m, i) =>
      `  [${i}] "${m.text}" center=(${m.x},${m.y}) bbox=(${m.bbox?.x},${m.bbox?.y},${m.bbox?.width},${m.bbox?.height})${m.confidence != null ? ` conf=${m.confidence}` : ''}`
    );
    const via = result?.method === 'ocr' ? ' via client OCR' : '';
    return `find_text found ${matches.length} match(es) for "${result.text}"${via} (coordinates are absolute desktop pixels):\n${lines.join('\n')}${note ? `\n${note}` : ''}`;
  }
  if (method === 'click_text') {
    const located = result?.located || {};
    const tail = result?.ok === false
      ? ` FAILED: ${result?.error || 'text not found'}`
      : ` clicked center=(${located.x},${located.y}) from ${located.count} match(es)`;
    return `click_text "${located.text || result?.text || ''}"${tail}.${note ? `\n${note}` : ''}`;
  }
  if (method === 'batch') {
    const steps: any[] = Array.isArray(result?.results) ? result.results : [];
    const errorText = String(result?.error || '');
    const head = result?.ok === false
      ? (errorText.startsWith('rdp_batch')
          ? errorText
          : `rdp_batch FAILED at step ${Number(result?.failedIndex) + 1} (${result?.failedMethod || '?'}): ${errorText}`) +
        (result?.aborted ? ' [aborted: cancelled / budget exhausted / desktop disconnected]' : ' [stopOnError]') +
        '\nSteps before the failure DID run on the remote desktop; check results before retrying.'
      : `rdp_batch completed ${steps.length} step(s).`;
    const lines = steps.map((step: any) =>
      `  [${step.index}] ${step.method}: ${step.ok ? 'ok' : `FAILED ${step.error || ''}`}`
    );
    return [head, ...lines].join('\n') + (note ? `\n${note}` : '');
  }
  return JSON.stringify(collectRdpImages(result).stripped, null, 2);
}
