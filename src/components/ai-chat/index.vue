<template>
  <div class="ai-chat-panel" :class="{ collapsed: !isOpen }">
    <!-- 头部 -->
    <div class="ai-chat-header">
      <div class="d-flex align-items-center gap-2">
        <!-- Tab 切换 -->
        <div class="ai-tab-bar">
          <button class="ai-tab" :class="{ active: activeTab === 'chat' }" @click="activeTab = 'chat'">
            <i class="bi bi-robot"></i> {{ t('ai.chat') }}
          </button>
          <button v-if="SHOW_AUDIT_TAB" class="ai-tab" :class="{ active: activeTab === 'audit' }" @click="activeTab = 'audit'">
            <i class="bi bi-shield-check"></i> {{ t('audit.title') }}
          </button>
          <button v-if="SHOW_MONITOR_TAB" class="ai-tab" :class="{ active: activeTab === 'monitor' }" @click="activeTab = 'monitor'">
            <i class="bi bi-activity"></i> {{ t('monitor.title') }}
          </button>
        </div>
      </div>
      <div class="d-flex gap-1">
        <template v-if="activeTab === 'chat'">
          <button class="btn-ai-action" @click="handleOpenSettings" :title="t('ai.settings')">
            <i class="bi bi-gear"></i>
          </button>
          <button class="btn-ai-action" @click="toggleHistoryPanel" :title="t('ai.history')" :class="{ active: showHistoryPanel }">
            <i class="bi bi-clock-history"></i>
          </button>
          <button class="btn-ai-action" @click="toggleMemoryPanel" :title="t('ai.memory')" :class="{ active: showMemoryPanel }">
            <i class="bi bi-memory"></i>
          </button>
          <button class="btn-ai-action" @click="handleClear" :title="t('ai.clearHistory')">
            <i class="bi bi-trash"></i>
          </button>
        </template>
        <button class="btn-ai-action" @click="handleClose" :title="t('common.close')">
          <i class="bi bi-x-lg"></i>
        </button>
      </div>
    </div>

    <!-- 消息列表 (Chat 模式) -->
    <div v-show="activeTab === 'chat'" class="ai-chat-messages" ref="messagesContainer" @click="handleMessagesClick">
      <div v-if="messages.length === 0" class="ai-chat-empty">
        <i class="bi bi-robot" style="font-size: 32px; opacity: 0.5;"></i>
        <p>{{ t('ai.agentHint') }}</p>
      </div>
      <div 
        v-for="(msg, index) in messages" 
        :key="index" 
        class="ai-message"
        :data-msg-index="index"
        :class="[msg.role, { 'system-info': msg.isSystemInfo }]"
      >
        <div class="ai-message-avatar">
          <i :class="msg.isSystemInfo ? 'bi bi-info-circle' : (msg.role === 'user' ? 'bi bi-person' : 'bi bi-robot')"></i>
        </div>
        <div class="ai-message-content">
          <!-- 用户消息中显示 Skill 标签 -->
          <div v-if="msg.skillName" class="skill-badge">
            <i class="bi bi-lightning-charge-fill"></i>
            <span>{{ msg.skillName }}</span>
          </div>

          <!-- Agent 步骤（在文本上方，先执行后结论）。连续工具调用折叠为一行摘要 -->
          <div v-if="msg.agentSteps && msg.agentSteps.length > 0" class="agent-steps">
            <template v-for="(block, blockIdx) in stepBlocks(msg)" :key="blockIdx">
              <!-- 思考中 -->
              <div v-if="block.type === 'thinking'" class="agent-step thinking-step">
                <div class="ai-loading">
                  <span></span><span></span><span></span>
                </div>
                <span class="step-label">{{ t('ai.agentThinking') }}</span>
              </div>

              <!-- 一组连续工具调用：默认只显示一行语义摘要 -->
              <div v-else class="agent-step tool-group-step">
                <div class="step-header" @click="toggleSteps(msg)" :title="t('ai.toolStepsExpand')">
                  <i :class="msg.stepsExpanded ? 'bi bi-chevron-down' : 'bi bi-chevron-right'" class="step-chevron"></i>
                  <i class="bi bi-list-check step-icon"></i>
                  <span class="step-summary">{{ toolGroupSummary(msg) }}</span>
                  <i v-if="msg.isRunning" class="step-status bi bi-arrow-repeat spin"></i>
                  <i v-else class="step-status bi bi-check-circle"></i>
                </div>
                <div v-if="msg.stepsExpanded" class="tool-group-items">
                  <div v-for="(step, stepIdx) in block.tools" :key="stepIdx" class="agent-step tool-call-step">
                    <div class="step-header" @click="toggleStep(step)">
                      <i :class="step.collapsed ? 'bi bi-chevron-right' : 'bi bi-chevron-down'" class="step-chevron"></i>
                      <i :class="toolStepIcon(step)" class="step-icon"></i>
                      <span class="step-desc">{{ toolStepLabel(step) }}</span>
                      <i v-if="!step.result && msg.isRunning" class="step-status bi bi-arrow-repeat spin"></i>
                      <i v-else-if="step.result" :class="step.collapsed ? 'bi bi-check-circle' : 'bi bi-check-circle-fill'" class="step-status"></i>
                    </div>
                    <div v-if="!step.collapsed && step.result" class="step-result">
                      <pre>{{ step.result }}</pre>
                    </div>
                  </div>
                </div>
              </div>
            </template>
          </div>

          <!-- AI 回复文本 -->
          <div class="ai-message-text" v-if="msg.content" v-html="renderMarkdown(msg.content)"></div>
          <span v-if="msg.role === 'assistant' && msg.isRunning && msg.content" class="ai-caret"></span>
          <!-- 等待首个响应（无思考步骤时）的加载动画 -->
          <div v-if="msg.role === 'assistant' && msg.isRunning && !msg.content && !hasThinkingStep(msg)" class="ai-msg-gen">
            <span></span><span></span><span></span>
          </div>

          <!-- 失败重试 -->
          <div v-if="msg.role === 'assistant' && msg.isError && !msg.isRunning" class="ai-msg-error-actions">
            <button class="msg-retry-btn" @click="retryMessage(index)">
              <i class="bi bi-arrow-clockwise"></i>{{ t('ai.retry') }}
            </button>
          </div>

          <!-- AI 消息底部信息：复制 / 耗时 / token 消耗 -->
          <div v-if="msg.role === 'assistant' && !msg.isRunning && !msg.isSystemInfo && msg.content" class="ai-msg-meta">
            <button class="msg-meta-btn" @click="copyMessage(msg, index)" :title="t('ai.copyMessage')">
              <i :class="copiedIdx === index ? 'bi bi-check-lg' : 'bi bi-copy'"></i>
              <span v-if="copiedIdx === index">{{ t('ai.copied') }}</span>
            </button>
            <span v-if="msg.durationMs != null" class="msg-meta-item" :title="t('ai.duration')">
              <i class="bi bi-clock"></i>{{ formatDuration(msg.durationMs) }}
            </span>
            <span v-if="msg.tokens != null" class="msg-meta-item" :title="t('ai.tokens')">
              <i class="bi bi-cpu"></i>{{ formatTokens(msg.tokens) }} tokens
            </span>
          </div>
        </div>
      </div>
    </div>

    <!-- Skills 面板 -->
    <div v-if="showSkillsPanel" class="skills-panel">
      <div class="skills-panel-header">
        <span>{{ t('ai.selectSkill') }}</span>
        <button class="btn-ai-action" @click="showSkillsPanel = false">
          <i class="bi bi-x"></i>
        </button>
      </div>
      <div class="skills-grid">
        <div
          v-for="skill in skills"
          :key="skill.id"
          class="skill-item"
          :class="{ active: selectedSkill?.id === skill.id }"
          @click="toggleSkill(skill)"
        >
          <div class="skill-item-header">
            <i class="bi bi-lightning-charge-fill"></i>
            <span class="skill-name">{{ skill.name }}</span>
            <span v-if="skill.source === 'user'" class="skill-source">{{ t('ai.userSkill') }}</span>
          </div>
          <div v-if="skill.description" class="skill-desc">{{ skill.description }}</div>
        </div>
        <div v-if="skills.length === 0" class="skills-empty">
          {{ t('ai.noSkills') }}
        </div>
      </div>
    </div>

    <!-- 历史对话面板 -->
    <div v-if="showHistoryPanel" class="history-panel">
      <div class="history-panel-header">
        <span>{{ t('ai.history') }}</span>
        <button class="btn-ai-action" @click="showHistoryPanel = false">
          <i class="bi bi-x"></i>
        </button>
      </div>
      <div class="history-list">
        <div
          v-for="h in historyList"
          :key="h.sessionId"
          class="history-item"
          @click="loadPastHistory(h.sessionId)"
        >
          <div class="history-item-top">
            <span class="history-name">{{ h.sessionName || h.sessionId.substring(0, 8) }}</span>
            <span class="history-time">{{ formatTime(h.savedAt) }}</span>
          </div>
          <div class="history-preview">{{ h.preview || t('ai.noHistory') }}</div>
          <div class="history-meta">{{ h.messageCount }} {{ t('ai.messages') }}</div>
        </div>
        <div v-if="historyList.length === 0" class="history-empty">
          {{ t('ai.noHistory') }}
        </div>
      </div>
    </div>

    <!-- 当前机器的记忆面板：操作路径 + 自动抽取的长期记忆 -->
    <div v-if="showMemoryPanel && activeTab === 'chat'" class="memory-panel">
      <div class="memory-panel-header">
        <span>
          {{ t('ai.memory') }}
          <span v-if="memoryData?.label" class="memory-machine"> · {{ memoryData.label }}</span>
        </span>
        <button class="btn-ai-action" @click="showMemoryPanel = false">
          <i class="bi bi-x"></i>
        </button>
      </div>
      <div v-if="memoryLoading" class="memory-empty">{{ t('ai.memoryLoading') }}</div>
      <div v-else class="memory-list">
        <template v-if="memoryData">
          <div class="memory-section-title">{{ t('ai.memoryWorkflows') }} ({{ memoryData.workflows.length }})</div>
          <div v-for="w in memoryData.workflows" :key="w.id" class="memory-item">
            <div class="memory-item-top">
              <span class="memory-name">{{ w.goal }}</span>
              <button class="memory-delete" :title="t('ai.memoryDelete')" @click="deleteMemoryItem('workflow', w.id)">
                <i class="bi bi-trash3"></i>
              </button>
            </div>
            <div class="memory-steps">{{ w.steps.join(' → ') }}</div>
            <div v-if="w.hints?.length" class="memory-hints">{{ w.hints.join('; ') }}</div>
            <div class="memory-meta">
              {{ t('ai.memorySaved') }} {{ w.saveCount }} · {{ t('ai.memoryUsed') }} {{ w.useCount }} · {{ formatTime(w.updatedAt) }}
            </div>
          </div>
          <div class="memory-section-title">{{ t('ai.memoryFacts') }} ({{ memoryData.entries.length }})</div>
          <div v-for="e in memoryData.entries" :key="e.id" class="memory-item">
            <div class="memory-item-top">
              <span class="memory-name">[{{ e.memoryLayer }}] {{ e.key }}</span>
              <button class="memory-delete" :title="t('ai.memoryDelete')" @click="deleteMemoryItem('entry', e.id)">
                <i class="bi bi-trash3"></i>
              </button>
            </div>
            <div class="memory-steps memory-entry-content">{{ e.content }}</div>
            <div class="memory-meta">{{ e.category }} · {{ formatTime(entryTime(e.updatedAt)) }}</div>
          </div>
          <div v-if="!memoryData.workflows.length && !memoryData.entries.length" class="memory-empty">
            {{ t('ai.noMemory') }}
          </div>
        </template>
      </div>
    </div>

    <!-- 审计面板 (Audit 模式) —— 暂不开放，保留代码便于日后恢复 -->
    <div v-if="SHOW_AUDIT_TAB" v-show="activeTab === 'audit'" class="ai-audit-wrapper">
      <AuditPanel ref="auditPanelRef" />
    </div>

    <!-- 日志监控面板 (Monitor 模式) —— 暂不开放，保留代码便于日后恢复 -->
    <div v-if="SHOW_MONITOR_TAB" v-show="activeTab === 'monitor'" class="ai-audit-wrapper">
      <LogMonitor ref="logMonitorRef" :sessionId="props.sessionId" :connectionId="props.connectionId" @ws-send="(msg: any) => emit('ws-send', msg)" />
    </div>

    <!-- 已选 Skill 标签 -->
    <div v-if="selectedSkill && activeTab === 'chat'" class="selected-skill-bar">
      <div class="selected-skill-tag">
        <i class="bi bi-lightning-charge-fill"></i>
        <span>{{ selectedSkill.name }}</span>
        <button @click="clearSelectedSkill" class="skill-remove">
          <i class="bi bi-x"></i>
        </button>
      </div>
    </div>

    <!-- 输入区域 -->
    <div v-show="activeTab === 'chat'" class="ai-chat-input">
      <button class="btn-skill-toggle" @click="toggleSkillsPanel" :title="t('ai.skills')" :class="{ active: showSkillsPanel }">
        <i class="bi bi-lightning-charge"></i>
      </button>
      <div class="ai-chat-compose">
        <span v-if="isAgentRunning" class="ai-run-status" :class="{ long: isRunningLong }">
          <span class="ai-run-dot"></span>
          <span class="ai-run-text">{{ t('ai.generating') }}</span>
          <span class="ai-run-time">{{ elapsedText }}</span>
        </span>
        <textarea
          ref="inputRef"
          v-model="inputText"
          :placeholder="isAgentRunning ? t('ai.runningLong') : t('ai.inputPlaceholder')"
          @keydown.enter.exact.prevent="handleSend"
          @keydown.shift.enter="handleNewLine"
          @input="handleInput"
          rows="1"
          :readonly="isAgentRunning"
        ></textarea>
      </div>
      <button 
        class="btn-send" 
        :class="{ 'is-stop': isAgentRunning }"
        @click="handleSend"
        :disabled="!isAgentRunning && !inputText.trim()"
        :title="isAgentRunning ? t('ai.stopAgent') : undefined"
      >
        <i :class="isAgentRunning ? 'bi bi-stop-fill' : 'bi bi-send-fill'"></i>
      </button>
    </div>

    <!-- AI 面板右键菜单：跨源 webview 下原生右键菜单可能不出现/复制无效，自建以保证可用 -->
    <div
      v-if="contextMenuVisible"
      class="ai-msg-context-menu"
      :style="{ left: contextMenuX + 'px', top: contextMenuY + 'px' }"
      @click.stop
    >
      <div v-if="contextMenuSelection" class="ctx-item" @click="copySelectionFromMenu">
        <i class="bi bi-clipboard-check"></i> 复制
      </div>
      <div v-if="contextMenuMsgIndex >= 0" class="ctx-item" @click="copyMessageFromMenu">
        <i class="bi bi-copy"></i> 复制消息
      </div>
      <div v-if="contextMenuMsgIndex >= 0 || contextMenuInEditable" class="ctx-item" @click="selectAllFromMenu">
        <i class="bi bi-check2-square"></i> 全选
      </div>
      <div v-if="contextMenuInEditable" class="ctx-item" @click="pasteFromMenu">
        <i class="bi bi-clipboard-plus"></i> 粘贴
      </div>
    </div>
  </div>
</template>

<script lang="ts" setup>
import { ref, computed, watch, nextTick, onMounted, onUnmounted } from 'vue';
import { useI18n } from 'vue-i18n';
import * as aiService from '@/service/ai';
import AuditPanel from '@/components/audit-panel/index.vue';
import LogMonitor from '@/components/log-monitor/index.vue';
import { escapeHtml, sanitizeHtml } from '@/utils/sanitize-html';
import { readClipboard } from '@/utils/vscode-clipboard';

const { t, locale } = useI18n();

const props = defineProps<{
  sessionId: string;
  sessionName?: string;
  connectionId?: string;
  isOpen: boolean;
  getTerminalContext?: () => string;
  /** RDP 桌面上下文：文本摘要 + 当前截图 data URI */
  getRdpContext?: () => { text?: string; screenshot?: string } | undefined;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'ws-send', msg: any): void;
  (e: 'open-settings'): void;
  (e: 'terminal-command', payload: { command: string; execute: boolean }): void;
}>();

// Skill 接口
interface SkillItem {
  id: string;
  name: string;
  description: string;
  tags: string[];
  source: 'system' | 'user';
}

// Agent 步骤接口
interface AgentStep {
  type: 'thinking' | 'tool_call' | 'tool_result' | 'message';
  tool?: string;
  args?: any;
  result?: string;
  content?: string;
  collapsed?: boolean;
}

/** 步骤展示块：thinking 单独一行，连续 tool_call 合并为一组 */
interface StepBlock {
  type: 'thinking' | 'tool_group';
  tools: AgentStep[];
}

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  agentSteps?: AgentStep[];
  isRunning?: boolean;
  /** 工具调用摘要是否展开（纯 UI 状态，不写入历史） */
  stepsExpanded?: boolean;
  skillName?: string;
  /** 产生该消息时选中的 Skill ID（用于失败重试） */
  skillId?: string;
  isSystemInfo?: boolean;
  /** 本次回复总耗时（毫秒） */
  durationMs?: number;
  /** 本次回复 token 消耗总数 */
  tokens?: number;
  /** 本次回复是否以错误结束（显示重试按钮） */
  isError?: boolean;
}

/** 内置对话的「审计」「监控」tab 暂不开放；改回 true 即可恢复入口与面板（相关逻辑均保留）。 */
const SHOW_AUDIT_TAB = false;
const SHOW_MONITOR_TAB = false;
const activeTab = ref<'chat' | 'audit' | 'monitor'>('chat');
const messagesContainer = ref<HTMLElement>();
const inputRef = ref<HTMLTextAreaElement>();
const auditPanelRef = ref<InstanceType<typeof AuditPanel>>();
const logMonitorRef = ref<InstanceType<typeof LogMonitor>>();
const inputText = ref('');
const isAgentRunning = ref(false);
const messages = ref<ChatMessage[]>([]);

// 执行耗时统计：用于显示「生成中 / 执行较慢」状态
const agentStartTime = ref(0);
const now = ref(Date.now());
let elapsedTimer: ReturnType<typeof setInterval> | null = null;

const elapsedText = computed(() => {
  if (!agentStartTime.value) return '';
  const sec = Math.floor((now.value - agentStartTime.value) / 1000);
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m}:${String(s).padStart(2, '0')}` : `${s}s`;
});

// 超过 30s 视为执行较慢，提示用户可停止
const isRunningLong = computed(() => {
  if (!agentStartTime.value) return false;
  return now.value - agentStartTime.value > 30000;
});

function startElapsedTimer() {
  stopElapsedTimer();
  now.value = Date.now();
  elapsedTimer = setInterval(() => { now.value = Date.now(); }, 1000);
}
function stopElapsedTimer() {
  if (elapsedTimer) { clearInterval(elapsedTimer); elapsedTimer = null; }
}

function hasThinkingStep(msg: ChatMessage): boolean {
  return !!(msg.agentSteps && msg.agentSteps.some(s => s.type === 'thinking'));
}

// Skills 相关
const skills = ref<SkillItem[]>([]);
const selectedSkill = ref<SkillItem | null>(null);
const showSkillsPanel = ref(false);

// 历史对话相关
interface HistoryItem {
  sessionId: string;
  sessionName?: string;
  savedAt: number;
  messageCount: number;
  preview: string;
}
const showHistoryPanel = ref(false);
const historyList = ref<HistoryItem[]>([]);

interface MemoryWorkflow {
  id: string;
  goal: string;
  steps: string[];
  hints?: string[];
  saveCount: number;
  useCount: number;
  updatedAt: number;
}
interface MemoryEntryItem {
  id: string;
  key: string;
  content: string;
  category: string;
  memoryLayer: string;
  updatedAt: string;
}
interface MemoryData {
  serverKey: string;
  label?: string;
  workflows: MemoryWorkflow[];
  entries: MemoryEntryItem[];
}
const showMemoryPanel = ref(false);
const memoryData = ref<MemoryData | null>(null);
const memoryLoading = ref(false);

function entryTime(iso: string): number {
  const ts = Date.parse(iso);
  return Number.isFinite(ts) ? ts : 0;
}

// 当前正在构建的 assistant 消息
let currentAssistantIdx = -1;

function ensureAssistantMessage(): number {
  if (currentAssistantIdx >= 0 && currentAssistantIdx < messages.value.length) {
    return currentAssistantIdx;
  }
  const msg: ChatMessage = {
    role: 'assistant',
    content: '',
    agentSteps: [],
    isRunning: true,
  };
  messages.value.push(msg);
  currentAssistantIdx = messages.value.length - 1;
  return currentAssistantIdx;
}

// 处理 Agent 事件（由父组件调用）
function handleAgentEvent(event: any) {
  // system_info 作为独立消息展示，不进入 assistant 消息流
  if (event.type === 'system_info') {
    messages.value.push({
      role: 'assistant',
      content: event.content || '',
      isSystemInfo: true,
      isRunning: false,
    });
    nextTick(() => scrollToBottom());
    return;
  }

  const idx = ensureAssistantMessage();
  const msg = messages.value[idx];
  if (!msg.agentSteps) msg.agentSteps = [];

  switch (event.type) {
    case 'thinking':
      // 移除旧的 thinking 步骤（如果有）
      msg.agentSteps = msg.agentSteps.filter(s => s.type !== 'thinking');
      msg.agentSteps.push({ type: 'thinking' });
      break;

    case 'message':
      // 移除 thinking
      msg.agentSteps = msg.agentSteps.filter(s => s.type !== 'thinking');
      // 追加文本内容
      msg.content += event.content || '';
      break;

    case 'tool_call':
      // 移除 thinking
      msg.agentSteps = msg.agentSteps.filter(s => s.type !== 'thinking');
      msg.agentSteps.push({
        type: 'tool_call',
        tool: event.tool,
        args: event.args,
        collapsed: true, // 默认折叠，节省空间
      });
      break;

    case 'tool_result':
      // 找到最近的对应工具的 tool_call 步骤
      for (let i = msg.agentSteps.length - 1; i >= 0; i--) {
        if (msg.agentSteps[i].type === 'tool_call' && msg.agentSteps[i].tool === event.tool && !msg.agentSteps[i].result) {
          msg.agentSteps[i].result = event.result;
          // 保持折叠状态，用户可手动展开
          break;
        }
      }
      break;

    case 'done':
      msg.isRunning = false;
      msg.agentSteps = msg.agentSteps.filter(s => s.type !== 'thinking');
      msg.durationMs = agentStartTime.value ? Date.now() - agentStartTime.value : undefined;
      msg.tokens = event.usage?.totalTokens;
      if (event.content) {
        const c = event.content;
        // 部分 engine 在流式结束后又于 done 中重发全文，避免与已流式内容重复
        if (msg.content.includes(c)) {
          // 已包含完整内容，跳过
        } else if (c.startsWith(msg.content)) {
          // done 是流式的超集（末尾追加），用全文替换，避免重复前缀
          msg.content = c;
        } else {
          msg.content += c;
        }
      }
      isAgentRunning.value = false;
      stopElapsedTimer();
      currentAssistantIdx = -1;
      saveDisplayHistory();
      break;

    case 'audit_entry':
      // 转发审计条目到审计面板
      if (event.auditEntry && auditPanelRef.value) {
        auditPanelRef.value.addRealtimeEntry(event.auditEntry);
      }
      return; // 不影响聊天消息流

    case 'error':
      msg.isRunning = false;
      msg.agentSteps = msg.agentSteps.filter(s => s.type !== 'thinking');
      msg.durationMs = agentStartTime.value ? Date.now() - agentStartTime.value : undefined;
      msg.isError = true;
      msg.content += `\n\n**错误**: ${event.error || '未知错误'}`;
      isAgentRunning.value = false;
      stopElapsedTimer();
      currentAssistantIdx = -1;
      saveDisplayHistory();
      break;
  }

  scrollToBottom();
}

// 加载 Skills 列表
async function loadSkills() {
  try {
    const data = await aiService.getSkills();
    if (Array.isArray(data)) {
      skills.value = data;
    }
  } catch (e) {
    console.warn('Failed to load skills:', e);
  }
}

function toggleSkillsPanel() {
  showSkillsPanel.value = !showSkillsPanel.value;
}

function toggleSkill(skill: SkillItem) {
  if (selectedSkill.value?.id === skill.id) {
    selectedSkill.value = null;
  } else {
    selectedSkill.value = skill;
  }
  showSkillsPanel.value = false;
}

function clearSelectedSkill() {
  selectedSkill.value = null;
}

// 斜杠命令检测
function handleInput() {
  const text = inputText.value;
  if (text.startsWith('/') && !text.includes(' ')) {
    // 正在输入斜杠命令，尝试匹配
    const cmd = text.substring(1).toLowerCase();
    const match = skills.value.find(s => s.id.toLowerCase() === cmd);
    if (match) {
      selectedSkill.value = match;
      inputText.value = '';
    }
  }
}

// 发送消息
function handleSend() {
  // 生成中时发送按钮兼作停止按钮（Enter 同样生效）
  if (isAgentRunning.value) {
    handleStop();
    return;
  }
  const text = inputText.value.trim();
  if (!text) return;

  // 检查斜杠命令（带后续文本的情况：/skill-id 补充说明）
  let actualMessage = text;
  let activeSkill = selectedSkill.value;
  
  if (text.startsWith('/')) {
    const spaceIdx = text.indexOf(' ');
    const cmd = (spaceIdx > 0 ? text.substring(1, spaceIdx) : text.substring(1)).toLowerCase();
    const match = skills.value.find(s => s.id.toLowerCase() === cmd);
    if (match) {
      activeSkill = match;
      actualMessage = spaceIdx > 0 ? text.substring(spaceIdx + 1).trim() : match.description || match.name;
      if (!actualMessage) actualMessage = match.name;
    }
  }

  // 添加用户消息
  messages.value.push({
    role: 'user',
    content: actualMessage,
    skillName: activeSkill?.name,
    skillId: activeSkill?.id,
  });
  inputText.value = '';
  scrollToBottom();

  runAgent(actualMessage, activeSkill);

  // 发送后清除选中的 Skill
  selectedSkill.value = null;
}

/** 启动 Agent 执行（handleSend 与失败重试共用） */
function runAgent(message: string, skill?: SkillItem | null) {
  const rdp = props.getRdpContext?.();
  let context = rdp?.text || props.getTerminalContext?.() || '';
  const images = rdp?.screenshot ? [rdp.screenshot] : undefined;

  isAgentRunning.value = true;
  agentStartTime.value = Date.now();
  startElapsedTimer();
  currentAssistantIdx = -1;
  // 先占位一条空的 AI 回复：后端首帧可能要等很久（建上下文/调用 LLM），
  // 提前渲染加载动画，让用户在点击发送后立刻看到反馈，后续事件再更新这条消息。
  ensureAssistantMessage();
  scrollToBottom();

  emit('ws-send', {
    type: 'ai-agent-run',
    data: {
      aiSessionId: props.sessionId,
      message,
      context: context.slice(-3000),
      images,
      skillId: skill?.id,
      locale: locale.value,
    },
  });
}

/** 失败重试：重发该助手消息之前最近的一条用户消息 */
function retryMessage(index: number) {
  if (isAgentRunning.value) return;
  for (let i = index - 1; i >= 0; i--) {
    const m = messages.value[i];
    if (m.role === 'user' && !m.isSystemInfo) {
      const skill = m.skillId ? skills.value.find(s => s.id === m.skillId) || null : null;
      // 隐藏原错误消息的重试按钮，避免同一消息出现多个重试入口
      messages.value[index].isError = false;
      messages.value.push({
        role: 'user',
        content: m.content,
        skillName: m.skillName,
        skillId: m.skillId,
      });
      scrollToBottom();
      runAgent(m.content, skill);
      return;
    }
  }
}

function handleStop() {
  if (!isAgentRunning.value) return;
  // 服务端 abort 后不保证有明确的终止事件，立即复位运行状态，避免按钮卡在停止态；
  // 保留 currentAssistantIdx，若还有尾帧事件仍更新同一条消息。
  isAgentRunning.value = false;
  stopElapsedTimer();
  const msg = messages.value[currentAssistantIdx];
  if (msg) {
    msg.isRunning = false;
    msg.agentSteps = (msg.agentSteps || []).filter(s => s.type !== 'thinking');
    msg.durationMs = agentStartTime.value ? Date.now() - agentStartTime.value : undefined;
    saveDisplayHistory();
  }
  emit('ws-send', {
    type: 'ai-agent-stop',
    data: { aiSessionId: props.sessionId },
  });
}

function handleNewLine() {
  // Shift+Enter 换行
}

function handleClear() {
  if (messages.value.length === 0) return;
  messages.value = [];
  currentAssistantIdx = -1;
  // 通知服务端清空历史
  aiService.clearHistory(props.sessionId).catch(() => {});
}

// 保存对话显示历史到服务端
function saveDisplayHistory() {
  const toSave = messages.value.map(m => ({
    role: m.role,
    content: m.content,
    skillName: m.skillName,
    skillId: m.skillId,
    isSystemInfo: m.isSystemInfo,
    isError: m.isError,
    durationMs: m.durationMs,
    tokens: m.tokens,
    agentSteps: m.agentSteps?.filter(s => s.type === 'tool_call').map(s => ({
      type: 'tool_call' as const,
      tool: s.tool,
      args: s.args,
      result: s.result,
      collapsed: true,
    })),
  }));
  aiService.saveDisplayHistory(props.sessionId, toSave, props.sessionName).catch(() => {});
}

// 加载对话历史
async function loadDisplayHistory() {
  try {
    const data = await aiService.getDisplayHistory(props.sessionId);
    // 系统环境信息不随历史恢复：历史里可能保存了过期/错误的信息（例如 RDP 会话误显示本机环境），
    // 每次打开对话都重新采集，保证展示的是当前目标会话的环境。
    const history = (Array.isArray(data) ? data : []).filter((m: any) => !m.isSystemInfo);
    if (history.length > 0) {
      messages.value = history.map((m: any) => ({
        role: m.role,
        content: m.content,
        skillName: m.skillName,
        skillId: m.skillId,
        isSystemInfo: false,
        isError: m.isError,
        durationMs: m.durationMs,
        tokens: m.tokens,
        agentSteps: m.agentSteps?.map((s: any) => ({ ...s, collapsed: true })),
        isRunning: false,
      }));
      nextTick(() => scrollToBottom());
    }
    await fetchAndShowSystemInfo();
  } catch (e) {
    console.warn('Failed to load display history:', e);
  }
}

/** 主动获取系统环境信息并展示为第一条消息 */
async function fetchAndShowSystemInfo() {
  try {
    const sysContext = await aiService.getSystemContext(props.sessionId);
    if (sysContext && typeof sysContext === 'string' && sysContext.trim()) {
      messages.value.unshift({
        role: 'assistant',
        content: sysContext,
        isSystemInfo: true,
        isRunning: false,
      });
      nextTick(() => scrollToBottom());
    }
  } catch (e) {
    console.warn('Failed to fetch system context:', e);
  }
}

// 历史对话面板
function toggleHistoryPanel() {
  showMemoryPanel.value = false;
  showHistoryPanel.value = !showHistoryPanel.value;
  if (showHistoryPanel.value) {
    fetchHistoryList();
  }
}

async function fetchHistoryList() {
  try {
    const data = await aiService.listHistories();
    if (Array.isArray(data)) {
      historyList.value = data;
    }
  } catch (e) {
    console.warn('Failed to fetch history list:', e);
  }
}

// 当前机器的记忆面板
function toggleMemoryPanel() {
  showHistoryPanel.value = false;
  showMemoryPanel.value = !showMemoryPanel.value;
  if (showMemoryPanel.value) fetchMemories();
}

async function fetchMemories() {
  memoryLoading.value = true;
  try {
    memoryData.value = await aiService.listMemories(props.sessionId) as MemoryData;
  } catch (e: any) {
    memoryData.value = null;
    console.warn('Failed to fetch memories:', e);
  } finally {
    memoryLoading.value = false;
  }
}

async function deleteMemoryItem(kind: 'workflow' | 'entry', id: string) {
  try {
    const res = await aiService.deleteMemory(props.sessionId, kind, id);
    if (!res?.deleted) return;
    await fetchMemories();
  } catch (e) {
    console.warn('Failed to delete memory:', e);
  }
}

async function loadPastHistory(targetSessionId: string) {
  try {
    const data = await aiService.loadHistory(targetSessionId);
    if (Array.isArray(data) && data.length > 0) {
      messages.value = data.map((m: any) => ({
        role: m.role,
        content: m.content,
        skillName: m.skillName,
        skillId: m.skillId,
        isSystemInfo: m.isSystemInfo,
        isError: m.isError,
        durationMs: m.durationMs,
        tokens: m.tokens,
        agentSteps: m.agentSteps?.map((s: any) => ({ ...s, collapsed: true })),
        isRunning: false,
      }));
      showHistoryPanel.value = false;
      nextTick(() => scrollToBottom());
    }
  } catch (e) {
    console.warn('Failed to load past history:', e);
  }
}

function formatTime(ts: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const diff = now.getTime() - d.getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return t('ai.justNow');
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function handleClose() {
  emit('close');
}

function handleOpenSettings() {
  emit('open-settings');
}

function toggleStep(step: AgentStep) {
  step.collapsed = !step.collapsed;
}

// 消息底部信息：复制 / 耗时 / token 格式化
const copiedIdx = ref(-1);
let copiedTimer: ReturnType<typeof setTimeout> | null = null;

async function copyMessage(msg: ChatMessage, index: number) {
  const ok = await copyPlainText(msg.content);
  if (!ok) return;
  copiedIdx.value = index;
  if (copiedTimer) clearTimeout(copiedTimer);
  copiedTimer = setTimeout(() => { copiedIdx.value = -1; }, 1500);
}

/** 通用剪贴板写入：clipboard API 优先，失败兜底到隐藏 textarea + execCommand
 * （用户手势内，跨源 webview 通常可用，且不依赖受限的 navigator.clipboard / 异步桥接） */
async function copyPlainText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (e) {
    console.warn('clipboard.writeText failed, fallback to execCommand:', e);
  }
  // 兜底：隐藏 textarea + execCommand
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.left = '0';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    return true;
  } catch (e) {
    console.warn('Failed to copy text:', e);
    return false;
  }
}

// ===== AI 面板右键菜单（跨源 webview 原生右键菜单可能不出现或复制无效，自建以保证可用）=====
const contextMenuVisible = ref(false);
const contextMenuX = ref(0);
const contextMenuY = ref(0);
const contextMenuSelection = ref('');
const contextMenuMsgIndex = ref(-1);
const contextMenuInEditable = ref(false);
let contextMenuTarget: HTMLTextAreaElement | HTMLInputElement | null = null;

const CTX_MENU_W = 170;
const CTX_MENU_H = 120;

/**
 * 弹出右键菜单。
 * 触发以 mousedown(button===2) 为主、contextmenu 为辅：部分 VSCode 系宿主会吞掉
 * contextmenu 事件（既不弹原生菜单也不向页面派发），仅依赖 contextmenu 会完全失效；
 * mousedown 是更底层的事件，右键必定触发。
 */
function showCtxMenuFor(e: MouseEvent) {
  const target = e.target as HTMLElement | null;
  if (!target) return;
  if (!target.closest('.ai-chat-panel')) return; // 仅本面板内生效，不影响终端等其它区域

  const editable = target.closest('textarea, input, [contenteditable="true"]') as
    | HTMLTextAreaElement
    | HTMLInputElement
    | null;
  const msgEl = target.closest('.ai-message') as HTMLElement | null;
  // 诊断日志：若右键后控制台没有任何 [aicmd][ctx] 输出，说明宿主根本没向页面派发右键事件
  console.log('[aicmd][ctx] right-click in ai panel', {
    hasMsg: !!msgEl,
    isEditable: !!editable,
    tag: (target.tagName || '').toLowerCase(),
  });

  contextMenuTarget = editable;
  contextMenuInEditable.value = !!editable;
  if (editable) {
    const st = (editable as any).selectionStart as number | undefined;
    const en = (editable as any).selectionEnd as number | undefined;
    contextMenuSelection.value =
      typeof st === 'number' && typeof en === 'number' && editable.value
        ? editable.value.slice(st, en)
        : '';
  } else {
    contextMenuSelection.value = window.getSelection()?.toString() || '';
  }
  contextMenuMsgIndex.value = msgEl
    ? Number(msgEl.getAttribute('data-msg-index') ?? '-1')
    : -1;

  // 靠近视口右/下边缘时回退，避免菜单被截断
  let x = e.clientX;
  let y = e.clientY;
  if (x + CTX_MENU_W > window.innerWidth) x = Math.max(0, window.innerWidth - CTX_MENU_W);
  if (y + CTX_MENU_H > window.innerHeight) y = Math.max(0, window.innerHeight - CTX_MENU_H);
  contextMenuX.value = x;
  contextMenuY.value = y;
  contextMenuVisible.value = true;
}

function onDocMouseDown(e: MouseEvent) {
  if (e.button !== 2) return; // 仅右键
  showCtxMenuFor(e);
}

function onDocMouseUp(e: MouseEvent) {
  if (e.button !== 2) return; // 仅右键
  // mousedown 可能被宿主吞掉时的兜底触发（幂等，与 mousedown 重复触发无害）
  showCtxMenuFor(e);
}

function onDocContextMenu(e: MouseEvent) {
  const target = e.target as HTMLElement | null;
  if (!target || !target.closest('.ai-chat-panel')) return;
  // 抑制宿主原生菜单，避免与自建菜单冲突（内容由 showCtxMenuFor 填充）
  e.preventDefault();
  showCtxMenuFor(e);
}

function hideCtxMenu() {
  contextMenuVisible.value = false;
  contextMenuSelection.value = '';
  contextMenuMsgIndex.value = -1;
  contextMenuInEditable.value = false;
  contextMenuTarget = null;
}

async function copySelectionFromMenu() {
  const text = contextMenuSelection.value;
  hideCtxMenu();
  if (text) await copyPlainText(text);
}

async function copyMessageFromMenu() {
  const idx = contextMenuMsgIndex.value;
  hideCtxMenu();
  if (idx >= 0 && messages.value[idx]) {
    await copyMessage(messages.value[idx], idx);
  }
}

function selectAllFromMenu() {
  const idx = contextMenuMsgIndex.value;
  const editable = contextMenuTarget;
  hideCtxMenu();
  if (editable) {
    editable.focus();
    editable.select();
    return;
  }
  const el = messagesContainer.value?.querySelector(
    `.ai-message[data-msg-index="${idx}"] .ai-message-text`
  ) as HTMLElement | null;
  if (!el) return;
  const sel = window.getSelection();
  const range = document.createRange();
  range.selectNodeContents(el);
  sel?.removeAllRanges();
  sel?.addRange(range);
}

async function pasteFromMenu() {
  const target = contextMenuTarget;
  hideCtxMenu();
  if (!target) return;
  try {
    const text = await readClipboard();
    if (!text) return;
    const start = target.selectionStart ?? target.value.length;
    const end = target.selectionEnd ?? target.value.length;
    target.value = target.value.slice(0, start) + text + target.value.slice(end);
    const pos = start + text.length;
    target.setSelectionRange(pos, pos);
    target.dispatchEvent(new Event('input', { bubbles: true }));
  } catch (e) {
    console.warn('Failed to paste text:', e);
  }
}

function onKeydownHideCtx(e: KeyboardEvent) {
  if (e.key === 'Escape') hideCtxMenu();
}

/** 代码块操作按钮点击（事件委托：v-html 内容无法直接绑定事件） */
function handleMessagesClick(e: MouseEvent) {
  const target = e.target as HTMLElement;
  const btn = target.closest?.('.code-action-btn') as HTMLElement | null;
  if (!btn) return;
  const codeEl = btn.closest('.code-block')?.querySelector('code');
  const command = (codeEl?.textContent || '').trim();
  if (!command) return;
  const action = btn.getAttribute('data-action');
  if (action === 'copy') {
    copyPlainText(command);
  } else if (action === 'insert') {
    emit('terminal-command', { command, execute: false });
  } else if (action === 'run') {
    emit('terminal-command', { command, execute: true });
  }
}

function formatDuration(ms: number): string {
  const sec = ms / 1000;
  if (sec < 10) return `${sec.toFixed(1)}s`;
  if (sec < 60) return `${Math.round(sec)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatTokens(tokens: number): string {
  if (tokens < 1000) return String(tokens);
  if (tokens < 1000000) return `${(tokens / 1000).toFixed(1)}K`;
  return `${(tokens / 1000000).toFixed(1)}M`;
}

/** 连续工具调用合并为一组，避免一条操作占一整行 */
function stepBlocks(msg: ChatMessage): StepBlock[] {
  const blocks: StepBlock[] = [];
  let tools: AgentStep[] = [];
  const flush = () => {
    if (tools.length) { blocks.push({ type: 'tool_group', tools }); tools = []; }
  };
  for (const step of msg.agentSteps || []) {
    if (step.type === 'tool_call') {
      tools.push(step);
    } else {
      flush();
      if (step.type === 'thinking') blocks.push({ type: 'thinking', tools: [] });
    }
  }
  flush();
  return blocks;
}

function toggleSteps(msg: ChatMessage) {
  msg.stepsExpanded = !msg.stepsExpanded;
}

const TOOL_LABEL_KEYS: Record<string, string> = {
  rdp_screenshot: 'ai.tool.rdp_screenshot',
  rdp_click: 'ai.tool.rdp_click',
  rdp_click_text: 'ai.tool.rdp_click_text',
  rdp_find_text: 'ai.tool.rdp_find_text',
  rdp_type: 'ai.tool.rdp_type',
  rdp_key: 'ai.tool.rdp_key',
  rdp_scroll: 'ai.tool.rdp_scroll',
  rdp_clipboard: 'ai.tool.rdp_clipboard',
  rdp_paste: 'ai.tool.rdp_paste',
  rdp_upload: 'ai.tool.rdp_upload',
  rdp_wait: 'ai.tool.rdp_wait',
  rdp_wait_for: 'ai.tool.rdp_wait_for',
  rdp_open_url: 'ai.tool.rdp_open_url',
  rdp_batch: 'ai.tool.rdp_batch',
  execute_command: 'ai.tool.execute_command',
  read_terminal: 'ai.tool.read_terminal',
};

const TOOL_ICONS: Record<string, string> = {
  rdp_screenshot: 'bi-camera',
  rdp_click: 'bi-mouse',
  rdp_click_text: 'bi-mouse',
  rdp_find_text: 'bi-search',
  rdp_type: 'bi-keyboard',
  rdp_key: 'bi-keyboard',
  rdp_scroll: 'bi-arrow-down-up',
  rdp_clipboard: 'bi-clipboard',
  rdp_paste: 'bi-clipboard-check',
  rdp_upload: 'bi-upload',
  rdp_wait: 'bi-hourglass-split',
  rdp_wait_for: 'bi-hourglass-split',
  rdp_open_url: 'bi-link-45deg',
  rdp_batch: 'bi-list-check',
  execute_command: 'bi-terminal',
  read_terminal: 'bi-card-text',
};

function toolShortName(step: AgentStep): string {
  return t(TOOL_LABEL_KEYS[step.tool || ''] || 'ai.tool.unknown');
}

function toolStepIcon(step: AgentStep): string {
  return TOOL_ICONS[step.tool || ''] || 'bi-gear';
}

function shortText(value: any, max = 24): string {
  const text = typeof value === 'string' ? value : String(value ?? '');
  return text.length > max ? text.slice(0, max) + '…' : text;
}

/** 工具调用的语义描述（带关键参数），不再直接显示原始工具名 */
function toolStepLabel(step: AgentStep): string {
  const a = step.args || {};
  const name = toolShortName(step);
  switch (step.tool) {
    case 'rdp_screenshot':
      return a.region ? `${name} · ${t('ai.tool.screenshotRegion')}` : name;
    case 'rdp_click':
      return `${t('ai.tool.clickAt', { x: a.x ?? '?', y: a.y ?? '?' })}${a.doubleClick ? ` · ${t('ai.tool.doubleClick')}` : ''}${a.button && a.button !== 'left' ? ` · ${t('ai.tool.withButton', { button: a.button })}` : ''}`;
    case 'rdp_click_text':
      return `${t('ai.tool.clickText', { text: shortText(a.text) })}${a.screenshot ? ` · ${t('ai.tool.withScreenshot')}` : ''}`;
    case 'rdp_find_text':
      return t('ai.tool.findText', { text: shortText(a.text) });
    case 'rdp_type':
      return t('ai.tool.typeText', { text: shortText(a.text) });
    case 'rdp_paste':
      return t('ai.tool.pasteText', { text: shortText(a.text) });
    case 'rdp_clipboard':
      return t('ai.tool.clipboardText', { text: shortText(a.text) });
    case 'rdp_key': {
      const mods = Array.isArray(a.modifiers) && a.modifiers.length ? `${a.modifiers.join('+')}+` : '';
      return t('ai.tool.keyPress', { key: `${mods}${a.key || '?'}` });
    }
    case 'rdp_scroll':
      return t('ai.tool.scrollBy', { delta: a.deltaY ?? a.deltaX ?? 0 });
    case 'rdp_upload':
      return t('ai.tool.uploadFile', { name: shortText(a.name, 32) });
    case 'rdp_wait':
      return t('ai.tool.waitMs', { ms: a.ms ?? '?' });
    case 'rdp_wait_for':
      return t('ai.tool.waitForMs', { ms: a.timeoutMs || 8000 });
    case 'rdp_open_url':
      return t('ai.tool.openUrl', { url: shortText(a.url, 40) });
    case 'rdp_batch':
      return t('ai.tool.batchCount', { count: Array.isArray(a.steps) ? a.steps.length : 0 });
    case 'execute_command':
      return t('ai.tool.runCommand', { command: shortText(a.command, 40) });
    default:
      return name;
  }
}

/** 摘要行：操作数量 + 前几种语义名称 */
function toolGroupSummary(msg: ChatMessage): string {
  const tools = (msg.agentSteps || []).filter(s => s.type === 'tool_call');
  const unique = Array.from(new Set(tools.map(toolShortName)));
  const shown = unique.slice(0, 3);
  const names = shown.length
    ? t('ai.toolStepsNames', { names: shown.join(' · ') + (unique.length > shown.length ? '…' : '') })
    : '';
  return t('ai.toolStepsSummary', { count: tools.length, names });
}

// Markdown 渲染
function renderMarkdown(text: string): string {
  if (typeof text !== 'string') return String(text ?? '');
  if (!text) return '';

  // 先提取代码块，防止内部内容被误处理
  const codeBlocks: string[] = [];
  let html = text.replace(/```(\w*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push(
      `<pre class="code-block">` +
      `<span class="code-actions">` +
      `<button class="code-action-btn" data-action="run" title="${t('ai.executeCommand')}" aria-label="${t('ai.executeCommand')}"><i class="bi bi-play-fill"></i></button>` +
      `<button class="code-action-btn" data-action="insert" title="${t('ai.insertToTerminal')}" aria-label="${t('ai.insertToTerminal')}"><i class="bi bi-terminal"></i></button>` +
      `<button class="code-action-btn" data-action="copy" title="${t('ai.copyCode')}" aria-label="${t('ai.copyCode')}"><i class="bi bi-copy"></i></button>` +
      `</span>` +
      `<code class="language-${lang}">${escapeHtml(code.trim())}</code>` +
      `</pre>`
    );
    return `\x00CODEBLOCK${idx}\x00`;
  });

  // 处理表格
  html = html.replace(/((?:^|\n)\|.+\|(?:\n\|.+\|)+)/g, (tableBlock) => {
    const rows = tableBlock.trim().split('\n').filter(r => r.trim());
    if (rows.length < 2) return tableBlock;
    let table = '<table class="md-table">';
    rows.forEach((row, ri) => {
      // 跳过分隔行 (|---|---|)
      if (/^\|[\s\-:|]+\|$/.test(row.trim())) return;
      const cells = row.split('|').filter((_, i, arr) => i > 0 && i < arr.length - 1);
      const tag = ri === 0 ? 'th' : 'td';
      table += '<tr>' + cells.map(c => `<${tag}>${c.trim()}</${tag}>`).join('') + '</tr>';
    });
    table += '</table>';
    return '\n' + table + '\n';
  });

  // 标题
  html = html.replace(/^### (.+)$/gm, '<h4>$1</h4>');
  html = html.replace(/^## (.+)$/gm, '<h3>$1</h3>');
  html = html.replace(/^# (.+)$/gm, '<h2>$1</h2>');

  // 粗体 / 斜体
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/\*([^*]+)\*/g, '<em>$1</em>');

  // 行内代码
  html = html.replace(/`([^`]+)`/g, '<code class="inline-code">$1</code>');

  // 链接
  html = html.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');

  // 无序列表
  html = html.replace(/(^|\n)((?:[-*] .+(?:\n|$))+)/g, (_, pre, block) => {
    const items = block.trim().split('\n')
      .map((l: string) => `<li>${l.replace(/^[-*] /, '')}</li>`).join('');
    return pre + `<ul>${items}</ul>`;
  });

  // 有序列表
  html = html.replace(/(^|\n)((?:\d+\. .+(?:\n|$))+)/g, (_, pre, block) => {
    const items = block.trim().split('\n')
      .map((l: string) => `<li>${l.replace(/^\d+\. /, '')}</li>`).join('');
    return pre + `<ol>${items}</ol>`;
  });

  // 换行
  html = html.replace(/\n/g, '<br>');

  // 恢复代码块
  html = html.replace(/\x00CODEBLOCK(\d+)\x00/g, (_, idx) => codeBlocks[parseInt(idx)]);

  return sanitizeHtml(html);
}

function scrollToBottom() {
  nextTick(() => {
    if (messagesContainer.value) {
      messagesContainer.value.scrollTop = messagesContainer.value.scrollHeight;
    }
  });
}

/** 处理监控事件（由父组件调用） */
function handleMonitorEvent(event: any) {
  if (logMonitorRef.value) {
    logMonitorRef.value.handleMonitorEvent(event);
  }
}

watch(() => props.isOpen, (val) => {
  if (val) {
    nextTick(() => {
      inputRef.value?.focus();
      scrollToBottom();
    });
  }
});

// sessionId 变化时重新加载历史（immediate: true 覆盖首次挂载）
watch(() => props.sessionId, () => {
  messages.value = [];
  currentAssistantIdx = -1;
  loadDisplayHistory();
}, { immediate: true });

onMounted(() => {
  if (props.isOpen) inputRef.value?.focus();
  loadSkills();
  // 捕获阶段注册：mousedown 为主（宿主可能吞掉 contextmenu），contextmenu 用于抑制原生菜单
  document.addEventListener('mousedown', onDocMouseDown as EventListener, true);
  document.addEventListener('mouseup', onDocMouseUp as EventListener, true);
  document.addEventListener('contextmenu', onDocContextMenu as EventListener, true);
  document.addEventListener('click', hideCtxMenu);
  document.addEventListener('keydown', onKeydownHideCtx);
  messagesContainer.value?.addEventListener('scroll', hideCtxMenu);
});

onUnmounted(() => {
  stopElapsedTimer();
  if (copiedTimer) { clearTimeout(copiedTimer); copiedTimer = null; }
  document.removeEventListener('mousedown', onDocMouseDown as EventListener, true);
  document.removeEventListener('mouseup', onDocMouseUp as EventListener, true);
  document.removeEventListener('contextmenu', onDocContextMenu as EventListener, true);
  document.removeEventListener('click', hideCtxMenu);
  document.removeEventListener('keydown', onKeydownHideCtx);
});

defineExpose({ handleAgentEvent, scrollToBottom, handleMonitorEvent });
</script>

<style scoped>
.ai-chat-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  position: relative;
  background: var(--bg-dark);
  border-left: 1px solid var(--border-color);
}
.ai-chat-panel.collapsed { display: none; }

.ai-chat-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 16px;
  border-bottom: 1px solid var(--border-color);
  background: rgb(var(--bg-input-rgb) / 50%);
}

.btn-ai-action {
  background: none;
  border: none;
  color: var(--text-secondary);
  padding: 4px 8px;
  border-radius: 4px;
  cursor: pointer;
  font-size: 14px;
  transition: all 0.15s;
}
.btn-ai-action:hover {
  background: rgb(var(--overlay-rgb) / 10%);
  color: var(--text-primary);
}
.ai-chat-messages {
  flex: 1;
  overflow-y: auto;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.ai-chat-empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  color: var(--text-secondary);
  text-align: center;
}
.ai-chat-empty p { margin-top: 12px; font-size: 13px; }

.ai-message {
  display: flex;
  gap: 12px;
  max-width: 100%;
}
.ai-message.user { flex-direction: row-reverse; }

.ai-message-avatar {
  width: 32px;
  height: 32px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  font-size: 16px;
}
.ai-message.user .ai-message-avatar { background: var(--accent); color: var(--accent-fg); }
.ai-message.assistant .ai-message-avatar { background: rgb(var(--success-rgb) / 20%); color: var(--success); }

.ai-message-content {
  max-width: calc(100% - 48px);
  padding: 10px 14px;
  border-radius: 12px;
  font-size: 13px;
  line-height: 1.5;
}
.ai-message.user .ai-message-content {
  background: var(--accent);
  color: var(--accent-fg);
  border-top-right-radius: 4px;
}
.ai-message.assistant .ai-message-content {
  background: rgb(var(--border-strong-rgb) / 50%);
  color: var(--text-primary);
  border-top-left-radius: 4px;
}

.ai-message-text :deep(.code-block) {
  background: var(--bg-recess-strong);
  border-radius: 6px;
  padding: 12px;
  margin: 8px 0;
  overflow-x: auto;
  font-family: 'JetBrains Mono', monospace;
  font-size: 12px;
}
/* 代码块操作按钮（执行 / 插入 / 复制） */
.ai-message-text :deep(.code-block .code-actions) {
  display: flex;
  justify-content: flex-end;
  gap: 4px;
  margin: -4px -4px 6px;
  user-select: none;
}
.ai-message-text :deep(.code-action-btn) {
  background: none;
  border: none;
  padding: 2px 6px;
  border-radius: 4px;
  color: var(--text-secondary);
  font-size: 13px;
  cursor: pointer;
  transition: all 0.15s;
}
.ai-message-text :deep(.code-action-btn:hover) {
  background: rgb(var(--overlay-rgb) / 12%);
  color: var(--accent);
}

/* 失败重试按钮 */
.ai-msg-error-actions {
  margin-top: 8px;
}
.msg-retry-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 12px;
  font-size: 12px;
  border: 1px solid var(--border-strong);
  border-radius: 6px;
  background: none;
  color: var(--text-secondary);
  cursor: pointer;
  transition: all 0.15s;
}
.msg-retry-btn:hover {
  border-color: var(--accent);
  color: var(--accent);
  background: rgb(var(--accent-rgb) / 8%);
}
.ai-message-text :deep(.inline-code) {
  background: var(--bg-recess-strong);
  padding: 2px 6px;
  border-radius: 4px;
  font-family: 'JetBrains Mono', monospace;
  font-size: 12px;
}

/* Markdown 表格 */
.ai-message-text :deep(.md-table) {
  width: 100%;
  border-collapse: collapse;
  margin: 8px 0;
  font-size: 12px;
}
.ai-message-text :deep(.md-table th),
.ai-message-text :deep(.md-table td) {
  border: 1px solid rgb(var(--overlay-rgb) / 10%);
  padding: 5px 8px;
  text-align: left;
}
.ai-message-text :deep(.md-table th) {
  background: var(--bg-recess);
  font-weight: 600;
  color: var(--accent);
}
.ai-message-text :deep(.md-table tr:nth-child(even)) {
  background: rgb(var(--overlay-rgb) / 2%);
}

/* Markdown 标题 */
.ai-message-text :deep(h2) { font-size: 16px; font-weight: 600; margin: 12px 0 6px; }
.ai-message-text :deep(h3) { font-size: 14px; font-weight: 600; margin: 10px 0 4px; }
.ai-message-text :deep(h4) { font-size: 13px; font-weight: 600; margin: 8px 0 4px; }

/* Markdown 列表 */
.ai-message-text :deep(ul),
.ai-message-text :deep(ol) {
  margin: 4px 0;
  padding-left: 20px;
}
.ai-message-text :deep(li) {
  margin: 2px 0;
}

/* 链接 */
.ai-message-text :deep(a) {
  color: var(--accent);
  text-decoration: none;
}
.ai-message-text :deep(a:hover) {
  text-decoration: underline;
}

/* Agent 步骤样式 */
.agent-steps {
  display: flex;
  flex-direction: column;
  gap: 3px;
  margin-bottom: 8px;
}

.agent-step {
  border-radius: 4px;
  font-size: 12px;
}

.thinking-step {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px;
  background: rgb(var(--warning-strong-rgb) / 8%);
  border-radius: 4px;
  color: var(--warning-strong);
}
.thinking-step .step-label { font-size: 11px; }

.tool-call-step {
  background: var(--bg-recess-soft);
  border-radius: 4px;
  overflow: hidden;
}

.tool-group-step {
  background: var(--bg-recess-soft);
  border-radius: 4px;
  overflow: hidden;
}
.tool-group-items {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 4px 6px 6px 14px;
  border-left: 1px solid rgb(var(--overlay-rgb) / 8%);
  margin-left: 12px;
}
.tool-group-items .tool-call-step { background: rgb(var(--overlay-rgb) / 3%); }

.step-header {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 4px 8px;
  cursor: pointer;
  transition: background 0.15s;
}
.step-header:hover { background: rgb(var(--overlay-rgb) / 4%); }

.step-chevron { color: var(--text-secondary); font-size: 10px; width: 10px; }
.step-icon { color: var(--success); font-size: 11px; }
.step-label { color: var(--text-secondary); font-size: 11px; white-space: nowrap; }
.step-summary,
.step-desc {
  color: var(--text-primary);
  font-size: 11px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
}
.step-summary { color: var(--text-secondary); }
.step-cmd {
  color: var(--accent);
  font-family: 'JetBrains Mono', monospace;
  font-size: 11px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
}
.step-status {
  font-size: 11px;
  color: var(--success);
  flex-shrink: 0;
  margin-left: auto;
}

.step-result {
  border-top: 1px solid rgb(var(--overlay-rgb) / 6%);
  padding: 6px 8px;
  max-height: 150px;
  overflow-y: auto;
}
.step-result pre {
  margin: 0;
  font-family: 'JetBrains Mono', monospace;
  font-size: 10px;
  color: var(--text-secondary);
  white-space: pre-wrap;
  word-break: break-all;
}

.ai-loading {
  display: flex;
  gap: 3px;
}
.ai-loading span {
  width: 6px;
  height: 6px;
  background: var(--warning-strong);
  border-radius: 50%;
  animation: bounce 1.4s infinite ease-in-out both;
}
.ai-loading span:nth-child(1) { animation-delay: -0.32s; }
.ai-loading span:nth-child(2) { animation-delay: -0.16s; }

@keyframes bounce {
  0%, 80%, 100% { transform: scale(0); }
  40% { transform: scale(1); }
}

/* 输入区生成状态 */
.ai-run-status {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border-radius: 11px;
  font-size: 11px;
  color: var(--warning-strong);
  background: rgb(var(--warning-strong-rgb) / 8%);
}
.ai-run-status.long {
  color: var(--danger);
  background: rgb(var(--danger-rgb) / 12%);
}
.ai-run-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
  animation: pulse 1s infinite ease-in-out;
}
.ai-run-time {
  font-variant-numeric: tabular-nums;
  opacity: 0.75;
}
@keyframes pulse {
  0%, 100% { transform: scale(0.5); opacity: 0.45; }
  50% { transform: scale(1); opacity: 1; }
}

/* 助手消息：等待首个响应 / 流式光标 */
.ai-msg-gen {
  display: inline-flex;
  gap: 3px;
  margin-top: 4px;
}
.ai-msg-gen span {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--text-secondary);
  animation: bounce 1.4s infinite ease-in-out both;
}
.ai-msg-gen span:nth-child(1) { animation-delay: -0.32s; }
.ai-msg-gen span:nth-child(2) { animation-delay: -0.16s; }

.ai-caret {
  display: inline-block;
  width: 7px;
  height: 14px;
  margin-left: 2px;
  background: var(--accent);
  vertical-align: text-bottom;
  animation: blink 1s steps(2, start) infinite;
}
@keyframes blink {
  0%, 50% { opacity: 1; }
  50.01%, 100% { opacity: 0; }
}

/* 消息底部信息行：复制 / 耗时 / token 消耗 */
.ai-msg-meta {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 8px;
  padding-top: 6px;
  border-top: 1px solid rgb(var(--overlay-rgb) / 8%);
  font-size: 11px;
  color: var(--text-secondary);
  user-select: none;
}
.msg-meta-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  background: none;
  border: none;
  padding: 2px 4px;
  margin: -2px -4px;
  border-radius: 4px;
  color: var(--text-secondary);
  font-size: 11px;
  cursor: pointer;
  transition: all 0.15s;
}
.msg-meta-btn:hover {
  color: var(--text-primary);
  background: rgb(var(--overlay-rgb) / 8%);
}
.msg-meta-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-variant-numeric: tabular-nums;
}
.msg-meta-item i { font-size: 11px; opacity: 0.8; }

/* 工具调用执行中旋转图标 */
.spin {
  animation: spin 1s linear infinite;
}
@keyframes spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}

.ai-chat-input {
  display: flex;
  align-items: flex-end;
  gap: 8px;
  padding: 12px 16px;
  border-top: 1px solid var(--border-color);
  background: rgb(var(--bg-input-rgb) / 30%);
}
.ai-chat-input textarea {
  flex: 1;
  background: var(--bg-recess);
  border: 1px solid var(--border-color);
  border-radius: 8px;
  padding: 10px 14px;
  color: var(--text-primary);
  font-size: 13px;
  resize: none;
  min-height: 40px;
  max-height: 120px;
  outline: none;
  font-family: inherit;
}
.ai-chat-input textarea:focus { border-color: var(--accent); }
.ai-chat-input textarea:read-only { opacity: 0.6; cursor: default; }

.ai-chat-compose {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
  min-width: 0;
}
.ai-chat-compose textarea {
  flex: none;
  width: 100%;
  box-sizing: border-box;
}
.ai-chat-compose .ai-run-status { align-self: flex-start; }

.btn-send {
  width: 40px;
  height: 40px;
  border: none;
  border-radius: 8px;
  background: var(--accent);
  color: var(--accent-fg);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 16px;
  transition: all 0.15s;
  flex-shrink: 0;
}
.btn-send:hover:not(:disabled) { background: var(--accent-hover); }
.btn-send.is-stop { background: var(--danger); color: #fff; }
.btn-send.is-stop:hover:not(:disabled) { background: var(--danger); filter: brightness(1.1); }
.btn-send:disabled { opacity: 0.5; cursor: not-allowed; }

/* Skills 按钮 */
.btn-skill-toggle {
  width: 36px;
  height: 36px;
  border: none;
  border-radius: 8px;
  background: rgb(var(--overlay-rgb) / 5%);
  color: var(--text-secondary);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 16px;
  transition: all 0.15s;
  flex-shrink: 0;
}
.btn-skill-toggle:hover { background: rgb(var(--overlay-rgb) / 10%); color: var(--warning); }
.btn-skill-toggle.active { color: var(--warning); background: rgb(var(--warning-rgb) / 10%); }

/* Skills 面板 */
.skills-panel {
  border-top: 1px solid var(--border-color);
  background: rgb(var(--bg-dark-rgb) / 95%);
  max-height: 200px;
  overflow-y: auto;
}
.skills-panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 16px;
  font-size: 12px;
  color: var(--text-secondary);
  border-bottom: 1px solid rgb(var(--overlay-rgb) / 5%);
}
.skills-grid {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 6px 8px;
}
.skill-item {
  padding: 8px 10px;
  border-radius: 6px;
  cursor: pointer;
  transition: background 0.12s;
}
.skill-item:hover { background: rgb(var(--overlay-rgb) / 6%); }
.skill-item.active { background: rgb(var(--warning-rgb) / 10%); border: 1px solid rgb(var(--warning-rgb) / 20%); }
.skill-item-header {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-primary);
}
.skill-item-header i { color: var(--warning); font-size: 12px; }
.skill-name { font-weight: 500; }
.skill-source {
  font-size: 10px;
  color: var(--text-secondary);
  background: rgb(var(--overlay-rgb) / 6%);
  padding: 1px 5px;
  border-radius: 4px;
  margin-left: auto;
}
.skill-desc {
  font-size: 11px;
  color: var(--text-secondary);
  margin-top: 3px;
  padding-left: 18px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.skills-empty {
  padding: 16px;
  text-align: center;
  color: var(--text-secondary);
  font-size: 12px;
}

/* 已选 Skill 栏 */
.selected-skill-bar {
  padding: 4px 16px 0;
  background: rgb(var(--bg-input-rgb) / 30%);
}
.selected-skill-tag {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px 3px 10px;
  background: rgb(var(--warning-rgb) / 12%);
  border: 1px solid rgb(var(--warning-rgb) / 25%);
  border-radius: 12px;
  font-size: 12px;
  color: var(--warning);
}
.selected-skill-tag i { font-size: 11px; }
.skill-remove {
  background: none;
  border: none;
  color: rgb(var(--warning-rgb) / 60%);
  cursor: pointer;
  padding: 0 2px;
  font-size: 13px;
  line-height: 1;
  display: flex;
  align-items: center;
}
.skill-remove:hover { color: var(--warning); }

/* Skill 徽章在用户消息中 */
.skill-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  background: rgba(255,255,255,0.15);
  border-radius: 10px;
  font-size: 11px;
  margin-bottom: 6px;
  color: rgba(255,255,255,0.9);
}
.skill-badge i { font-size: 10px; color: var(--warning); }

/* 历史对话面板 */
.history-panel {
  border-top: 1px solid var(--border-color);
  background: rgb(var(--bg-dark-rgb) / 95%);
  max-height: 240px;
  overflow-y: auto;
}
.history-panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 16px;
  font-size: 12px;
  color: var(--text-secondary);
  border-bottom: 1px solid rgb(var(--overlay-rgb) / 5%);
}
.history-list {
  display: flex;
  flex-direction: column;
  padding: 4px 0;
}
.history-item {
  padding: 8px 16px;
  cursor: pointer;
  transition: background 0.12s;
  border-bottom: 1px solid rgb(var(--overlay-rgb) / 3%);
}
.history-item:hover { background: rgb(var(--overlay-rgb) / 6%); }
.history-item:last-child { border-bottom: none; }
.history-item-top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 3px;
}
.history-name {
  font-size: 12px;
  font-weight: 500;
  color: var(--text-primary);
}
.history-time {
  font-size: 10px;
  color: var(--text-secondary);
}
.history-preview {
  font-size: 11px;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.history-meta {
  font-size: 10px;
  color: var(--text-muted);
  margin-top: 2px;
}
.history-empty {
  padding: 20px;
  text-align: center;
  color: var(--text-secondary);
  font-size: 12px;
}

/* 当前机器记忆面板：浮层覆盖消息区，避免把输入框挤出可视区域 */
.memory-panel {
  position: absolute;
  top: 56px;
  bottom: 68px;
  left: 0;
  right: 0;
  z-index: 20;
  display: flex;
  flex-direction: column;
  border-bottom: 1px solid var(--border-color);
  background: rgb(var(--bg-dark-rgb) / 98%);
  box-shadow: 0 8px 24px rgb(0 0 0 / 35%);
}
.memory-panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 16px;
  font-size: 12px;
  color: var(--text-secondary);
  border-bottom: 1px solid rgb(var(--overlay-rgb) / 5%);
  position: sticky;
  top: 0;
  background: rgb(var(--bg-dark-rgb) / 98%);
  z-index: 1;
}
.memory-machine { color: var(--accent); }
.memory-list { flex: 1; min-height: 0; overflow-y: auto; padding: 4px 0 8px; }
.memory-section-title {
  padding: 8px 16px 4px;
  font-size: 11px;
  font-weight: 600;
  color: var(--text-muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.memory-item {
  padding: 7px 16px;
  border-bottom: 1px solid rgb(var(--overlay-rgb) / 3%);
}
.memory-item:hover { background: rgb(var(--overlay-rgb) / 6%); }
.memory-item-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.memory-name { font-size: 12px; font-weight: 500; color: var(--text-primary); word-break: break-word; }
.memory-delete {
  flex: none;
  border: none;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  padding: 2px 4px;
}
.memory-delete:hover { color: var(--danger, #dc3545); }
.memory-steps {
  font-size: 11px;
  color: var(--text-secondary);
  margin-top: 3px;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 60px;
  overflow-y: auto;
}
.memory-entry-content { max-height: 90px; }
.memory-hints { font-size: 10px; color: var(--warning); margin-top: 3px; word-break: break-word; }
.memory-meta { font-size: 10px; color: var(--text-muted); margin-top: 3px; }
.memory-empty { padding: 16px; text-align: center; color: var(--text-secondary); font-size: 12px; }

.btn-ai-action.active {
  color: var(--accent);
  background: rgb(var(--accent-rgb) / 10%);
}

/* Tab 切换栏 */
.ai-tab-bar {
  display: flex;
  gap: 2px;
  background: var(--bg-recess);
  border-radius: 6px;
  padding: 2px;
}
.ai-tab {
  background: none;
  border: none;
  color: var(--text-secondary);
  padding: 4px 12px;
  border-radius: 4px;
  cursor: pointer;
  font-size: 12px;
  display: flex;
  align-items: center;
  gap: 4px;
  transition: all 0.15s;
  white-space: nowrap;
}
.ai-tab:hover { color: var(--text-primary); }
.ai-tab.active {
  background: rgb(var(--overlay-rgb) / 10%);
  color: var(--text-primary);
}
.ai-tab i { font-size: 12px; }

/* 审计面板包装器 */
.ai-audit-wrapper {
  flex: 1;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

/* 系统信息消息 */
.ai-message.system-info .ai-message-avatar i {
  color: var(--accent);
}
.ai-message.system-info .ai-message-content {
  background: rgb(var(--accent-rgb) / 6%);
  border: 1px solid rgb(var(--accent-rgb) / 15%);
}
.ai-message.system-info .ai-message-text {
  font-size: 11px;
  line-height: 1.6;
  white-space: pre-wrap;
  color: var(--text-secondary);
}

/* AI 面板右键菜单（颜色均带兜底值，主题变量缺失时也保证可见） */
.ai-msg-context-menu {
  position: fixed;
  z-index: 9999;
  min-width: 150px;
  background: rgb(var(--bg-input-rgb, 45 45 45));
  border: 1px solid var(--border-color, #555);
  border-radius: 6px;
  padding: 4px 0;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.35);
  font-size: 13px;
  user-select: none;
}
.ctx-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 14px;
  cursor: pointer;
  color: var(--text-primary, #eee);
  white-space: nowrap;
}
.ctx-item:hover {
  background: rgb(var(--overlay-rgb, 255 255 255) / 10%);
}
.ctx-item i {
  font-size: 13px;
  opacity: 0.8;
}
</style>
