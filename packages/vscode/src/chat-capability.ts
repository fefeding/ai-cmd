/**
 * AI 对话宿主能力探测（纯逻辑，不依赖 vscode API，便于单测）。
 *
 * 原则：命令能力优先，宿主名只作辅助判断。这样 Kiro / Qoder 等新 fork
 * 即使 appName 不在白名单里，只要保留了聊天命令或 AI 扩展，就能用上桥接。
 */

export type ChatAdapter =
  | 'codebuddy'
  | 'trae'
  | 'workbench-chat'
  | 'clipboard-focus'
  | 'clipboard';

export interface ChatContextCapability {
  available: boolean;
  adapter?: ChatAdapter;
  /** clipboard-focus 适配器用来聚焦输入框的命令 */
  focusCommand?: string;
  host?: string;
}

export interface FocusAdapter {
  id: string;
  command: string;
  matches: (extensionId: string) => boolean;
}

export const CHAT_COMMANDS = {
  codebuddy: 'tencentcloud.codingcopilot.codeAction',
  trae: 'workbench.action.chat.icube.open',
  workbenchChat: 'workbench.action.chat.open',
  paste: 'editor.action.clipboardPasteAction',
};

/** 官方 VSCode 中代表已进入 AI 对话状态的扩展 id / 名称片段。 */
export const AI_CHAT_EXTENSION_IDS = [
  'github.copilot-chat',
  'saoudrizwan.claude-dev',
  'continue.continue',
  'rooveterinaryinc.roo-cline',
  'anthropic.claude-code',
  'openai.chatgpt',
];

export const AI_CHAT_EXTENSION_HINT =
  /(copilot-chat|coding-copilot|codingcopilot|codebuddy|cline|continue|genie|windsurf|codeium|cursor|trae|kiro|qoder|anthropic|claude|chatgpt)/i;

export const FOCUS_ADAPTERS: FocusAdapter[] = [
  {
    id: 'cline',
    command: 'cline.focusChatInput',
    matches: (id) => id.includes('claude-dev') || id.includes('cline'),
  },
  {
    id: 'continue',
    command: 'continue.focusContinueInput',
    matches: (id) => id.startsWith('continue.'),
  },
  {
    id: 'roo-code',
    command: 'roo-cline.focusInput',
    matches: (id) => id.includes('roo-cline') || id.includes('roo-code'),
  },
];

/** 已知的 VSCode 分支（只影响 nativeTools 与官方宿主分支，不作为可用性的硬门槛）。 */
export const KNOWN_FORK_TOKENS = [
  'codebuddy',
  'codingcopilot',
  'trae',
  'cursor',
  'windsurf',
  'codeium',
  'zcode',
  'kiro',
  'qoder',
];

export function normalizeHost(host: string | undefined): string {
  return (host || '').toLowerCase();
}

export function isForkHost(host: string | undefined): boolean {
  const value = normalizeHost(host);
  return KNOWN_FORK_TOKENS.some((token) => value.includes(token));
}

export function isOfficialVsCode(host: string | undefined): boolean {
  const value = normalizeHost(host);
  return (
    !isForkHost(value) &&
    (value.includes('visual studio code') || /\bvscode\b/.test(value))
  );
}

export function isAiChatExtension(id: string): boolean {
  const value = id.toLowerCase();
  return AI_CHAT_EXTENSION_IDS.includes(value) || AI_CHAT_EXTENSION_HINT.test(value);
}

export interface CapabilityInput {
  commands: Iterable<string>;
  host?: string;
  /** 已激活的 AI 对话扩展 id（大小写不敏感） */
  activeExtensions?: Iterable<string>;
}

/**
 * 按命令能力推断可用的对话注入方式：
 * 1) CodeBuddy / Trae 的私有命令优先（payload 格式特殊）；
 * 2) 官方 VSCode 仍需至少一个 AI 对话扩展激活；
 * 3) 其它宿主只要保留 workbench 聊天命令就走 workbench-chat；
 * 4) Cline / Continue / Roo Code 走聚焦输入框 + 粘贴；
 * 5) 新 fork 什么命令都没有时，退化为「写入剪贴板并提示手动粘贴」。
 */
export function detectChatCapability(input: CapabilityInput): ChatContextCapability {
  const commands = new Set(input.commands);
  const host = normalizeHost(input.host);
  const active = [...(input.activeExtensions || [])].map((id) => id.toLowerCase());

  if (commands.has(CHAT_COMMANDS.codebuddy)) {
    return { available: true, adapter: 'codebuddy', host };
  }
  if (commands.has(CHAT_COMMANDS.trae)) {
    return { available: true, adapter: 'trae', host };
  }

  // 不要因为「官方 VSCode 没探测到 AI 扩展激活」就判否：不同 fork 的扩展激活
  // 状态不可靠，入口已在 WebView 侧恒显示，这里也应尽量给出可用的 adapter。
  if (isOfficialVsCode(host)) {
    // 官方宿主：Copilot 走 workbench 聊天；Cline / Continue / Roo Code
    // 即便宿主也保留了 workbench 命令，仍应聚焦自己的输入框并粘贴。
    if (
      active.some((id) => id.includes('copilot-chat')) &&
      commands.has(CHAT_COMMANDS.workbenchChat)
    ) {
      return { available: true, adapter: 'workbench-chat', host };
    }
    for (const plugin of FOCUS_ADAPTERS) {
      if (
        active.some(plugin.matches) &&
        commands.has(plugin.command) &&
        commands.has(CHAT_COMMANDS.paste)
      ) {
        return {
          available: true,
          adapter: 'clipboard-focus',
          focusCommand: plugin.command,
          host,
        };
      }
    }
  }

  if (commands.has(CHAT_COMMANDS.workbenchChat)) {
    return { available: true, adapter: 'workbench-chat', host };
  }

  for (const plugin of FOCUS_ADAPTERS) {
    if (commands.has(plugin.command) && commands.has(CHAT_COMMANDS.paste)) {
      return {
        available: true,
        adapter: 'clipboard-focus',
        focusCommand: plugin.command,
        host,
      };
    }
  }

  // 未知 fork：有 AI 扩展激活或明确是已知分支时仍可把上下文放进剪贴板。
  if (active.length || isForkHost(host)) {
    return { available: true, adapter: 'clipboard', host };
  }
  return { available: false, host };
}
