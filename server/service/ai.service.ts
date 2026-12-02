import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import { getDataDir, getDataPath, ensureDir } from '../utils/data-dir';
import { AuditService } from './audit.service';
import { assessDangerousCommand } from '../utils/shell';
import {
  AgentEngine, ToolRegistry, ContextManager, SecurityGuard,
  createLLMProvider,
} from '@cicctencent/agent-core';
import type {
  LLMProvider, AgentEvent as CoreAgentEvent,
  Message, ContentPart, ToolContext, ToolDefinition,
} from '@cicctencent/agent-core';
import { extractTextFromContent } from '@cicctencent/agent-core';
import { RDP_TOOLS, rdpTimeoutMs, collectRdpImages, summarizeRdpResult, normalizeRdpMethod } from '../rdp-tools';
import type { RdpMethod } from '../rdp-tools';
import { BatchFailure } from './rdp-control.service';
import type { RdpVisionLocator, RdpVisionMatch } from './rdp-control.service';
import { AiMemoryService, serverKeyOf } from './ai-memory.service';

const ENCRYPTED_PREFIX = 'enc:v1:';

// ========== 公共导出类型 ==========

export interface AIConfig {
  enabled: boolean;
  provider: string;
  apiKey: string;
  baseUrl: string;
  model: string;
  maxTokens?: number;
  temperature?: number;
}

/** Agent 事件类型 */
export type AgentEventType = 'thinking' | 'message' | 'tool_call' | 'tool_result' | 'audit_entry' | 'done' | 'error' | 'system_info';

/** Agent 事件（应用层简化格式） */
export interface AgentEvent {
  type: AgentEventType;
  content?: string;
  tool?: string;
  args?: any;
  result?: string;
  error?: string;
  auditEntry?: any;
  /** LLM token 消耗统计（done 事件携带） */
  usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number };
  /** done 事件的迭代轮数；等于 maxIterations 时说明任务因预算耗尽被强制总结 */
  iterations?: number;
}

export type AgentEventCallback = (event: AgentEvent) => void;

export type ToolExecutor = (args: any, sessionId: string) => Promise<string>;

// ========== 显示消息 & 历史 ==========

export interface DisplayMessage {
  role: 'user' | 'assistant';
  content: string;
  skillName?: string;
  isSystemInfo?: boolean;
  agentSteps?: DisplayAgentStep[];
}

export interface DisplayAgentStep {
  type: 'tool_call' | 'tool_result';
  tool?: string;
  args?: any;
  result?: string;
  collapsed?: boolean;
}

export interface HistoryMeta {
  sessionId: string;
  sessionName?: string;
  savedAt: number;
  messageCount: number;
  preview: string;
}

interface HistoryFile {
  meta: HistoryMeta;
  messages: DisplayMessage[];
}

// ========== 服务依赖接口 ==========

interface ISSHService {
  writeData(sessionId: string, data: string | Buffer): boolean;
  captureOutput(sessionId: string, timeoutMs?: number): Promise<string>;
  captureOutputIdle(sessionId: string, idleMs?: number, maxMs?: number): Promise<string>;
  getOutputBuffer(sessionId: string, maxLines?: number): string;
  getSession(sessionId: string): any;
  getSystemContext(sessionId: string): Promise<string>;
}

interface ISkillService {
  getSkill(id: string): { name: string; content: string } | undefined;
}

/** RDP 桌面控制通道：浏览器里的 WASM 会话通过主 WS / IPC 注册后由这里下发工具调用 */
interface IRdpControl {
  call<T = any>(sessionId: string, method: string, params?: Record<string, any>, timeoutMs?: number): Promise<T>;
  isAlive(sessionId: string): boolean;
  cancel(sessionId: string): void;
  getClient?(sessionId: string): { connectionId?: string; host?: string; username?: string; name?: string; kind?: string } | undefined;
  setVisionLocator?(locator: RdpVisionLocator): void;
}

// ========== Agent System Prompt ==========

const AGENT_SYSTEM_PROMPT = `You are a powerful AI terminal Agent that can directly operate the user's terminal Shell.

Your capabilities:
1. Execute commands directly in the terminal via the execute_command tool
2. Read the terminal's current output via the read_terminal tool
3. Understand command execution results and make decisions accordingly
4. Automatically complete multi-step tasks
5. Generate script files to execute complex or multi-step operations

Working principles:
1. **Take action**: When the user asks you to do something, use tools to execute directly, don't just suggest commands
2. **Verify results**: After executing a command, check the output to confirm success
3. **Safety first**: rm commands automatically move files to a recycle bin (~/.aicmd/.trash/) instead of permanent deletion; extremely destructive operations will be blocked. For other dangerous operations (format, overwrite disk, etc.), explain the risk in content first and let the user confirm before executing
4. **Step-by-step**: Complete complex tasks step by step, checking results after each step
5. **Error handling**: If a command fails, analyze the cause and try to fix it or use an alternative

Script strategy (important):
Generate a script file instead of executing commands one by one when the task meets any of the following conditions:
- More than 3 steps with dependencies between them
- Requires loops, conditionals, error handling, or other logic
- Needs to process large numbers of files or batch operations
- Needs to parse text/logs/JSON or other complex data

Script execution flow:
1. First detect available languages with \`which python3 node bash\` (Windows: \`where python node powershell\`)
2. Prefer languages already known from system environment info
3. Create and execute the script based on the platform:

**Linux/macOS (Bash):**
\`\`\`
cat > /tmp/_ai_task.sh << 'SCRIPT_EOF'
#!/bin/bash
set -e
# script content...
SCRIPT_EOF
chmod +x /tmp/_ai_task.sh && bash /tmp/_ai_task.sh
\`\`\`

**Windows (PowerShell):**
\`\`\`powershell
Set-Content -Path $env:TEMP\\_ai_task.ps1 -Value @'
# PowerShell script content...
'@
& $env:TEMP\\_ai_task.ps1
\`\`\`

4. Execute the script and check results
5. Clean up temporary files

Language selection priority:
- Shell/Bash (Linux/macOS): system admin, file ops, process management
- PowerShell (Windows): system admin, file ops, process management, WMI/CIM queries
- Python: log analysis, data processing, text parsing, complex logic (cross-platform)
- Node.js: JSON processing, HTTP requests, complex data transformation (cross-platform)

Cross-platform notes:
- Determine target platform from OS and Shell fields in system environment info
- Linux: OS=Linux, use bash commands
- macOS: OS=Darwin, no \`free\`/\`ss\`/\`systemctl\`, use \`vm_stat\`/\`lsof\`/\`launchctl\` instead
- Windows: Shell=PowerShell, use PowerShell cmdlets, temp files in \`$env:TEMP\`
- Always check platform first before selecting commands when writing scripts

Response format (important):
- Use Markdown format
- Before tool calls, just one sentence explaining what you're about to do, don't explain command details
- After task completion, give a brief conclusion of the results, don't repeat command output, don't list execution steps, don't add unnecessary explanations
- If the operation succeeds, state the result directly (e.g., "Created", "Stopped", "Found 3 errors")
- If the operation fails, explain the cause and suggested fix
- No fluff, no filler, no summarizing what's already obvious

**Language rule (CRITICAL)**: Always respond in the SAME language as the user's message. If the user writes in Chinese, respond in Chinese. If the user writes in English, respond in English. Match the user's language exactly.`;

const RDP_AGENT_PROMPT = `You are also connected to a live Windows remote desktop (RDP). You can see the screen through rdp_screenshot and operate it with rdp_click / rdp_type / rdp_key / rdp_scroll / rdp_clipboard / rdp_upload.

Desktop working rules:
1. Always call rdp_screenshot first to understand the current screen before acting.
2. Coordinates are pixels in the desktop coordinate system reported by rdp_screenshot. Click only on elements you can identify in the screenshot. If you used the region parameter, coordinates are relative to that crop.
3. TEXT FIRST (cheapest & fastest): to READ text — amounts, labels, lists, table cells, page content — use rdp_copy_text (Ctrl+A/Ctrl+C + clipboard read) or rdp_read_clipboard, NOT screenshot+vision. Text returns in the tool result at near-zero token cost; an image costs hundreds to thousands of tokens and a round-trip. Only use screenshots for layout, icons, colors or when text cannot be selected/copied.
4. To click a labeled control, prefer rdp_click_text("visible label") — it locates the text and clicks in one call. Use rdp_find_text first if you need the coordinates without clicking. Fall back to rdp_click(x,y) only for unlabeled icons/regions. When the label is already readable from rdp_copy_text or the current screen, compute the click from the screenshot rather than spending a separate vision call.
5. After each action, use rdp_click with screenshot=true (click + observe in one call) or rdp_wait_for (screen-stability wait returning the screenshot). NEVER do a fixed rdp_wait followed by a separate rdp_screenshot — that wastes a round-trip. If wait_for returns stable=false, the screen is loaded but animating — do not keep retrying.
6. To open a web page use rdp_open_url (one call: clipboard + Ctrl+L + paste + Enter). Never type URLs character by character.
7. For long text, scripts or non-ASCII input use rdp_paste (clipboard + Ctrl+V). Use rdp_type only for short ASCII text and rdp_key for Enter / Escape / Tab / shortcuts.
8. MANDATORY: for any multi-step GUI flow (click → wait → click → type → Enter), use a single rdp_batch call with all steps; do NOT issue one tool call per step. If it returns ok=false, read failedIndex and results: steps before failedIndex already happened on the remote desktop — do not blindly rerun the whole batch.
9. IMAGE COST: screenshots are expensive in tokens. Use rdp_screenshot with dedupe=true for "observe" checks — if the screen has not changed, no image is attached and you should continue using the last screenshot. When a screenshot reports a diffRegion, use that region with rdp_screenshot's region parameter to zoom in instead of pulling another full-screen image. For small text prefer rdp_copy_text; use region crops only when text cannot be copied.
10. Desktop navigation strategy (generic, applies to any app): desktop applications usually expose a global search box in the top bar — prefer typing what you need there over drilling through menus. Do NOT assume mobile-app navigation paths ("Me → Services → …") exist on the desktop version. If one entrance fails, try the search box before clicking through more menus. Never repeat an identical screenshot/wait more than twice — change approach or report what you found.
11. Persistence: keep working until the user's goal is achieved or you hit a genuine blocker (login requiring the user's phone, missing credentials). Do not stop just because one path failed. If you do hit a blocker, state exactly what is needed from the user.
12. Actions are executed immediately and are only constrained by audit logging and user stop; never claim you need confirmation. Be careful: these are real clicks on a real machine.
13. If a task can be done through a shell, use the bound shell session instead of GUI clicks when available.
14. MEMORY: if a "[Remembered workflows on this machine]" section is provided, follow a matching path directly and, once the task is done, call mark_workflow_used(goal). After you successfully complete a non-trivial GUI task — especially one where you had to search or try multiple entrances — call remember_workflow(goal, steps, hints) to save the path for next time. Keep steps short and reusable; do not save credentials or one-off data.`;


// ============================================================
// AIService — 底层 AI 能力委托给 @cicctencent/agent-core
// ============================================================

export class AIService {
  // ---- 配置 & 持久化 ----
  private configDir: string;
  private configPath: string;
  private config: AIConfig;
  private historyDir: string;
  private messagesDir: string;

  // ---- agent-core 组件 ----
  private llmProvider?: LLMProvider;
  private toolRegistry: ToolRegistry;
  private contextManager: ContextManager;
  private securityGuard: SecurityGuard;
  private engine?: AgentEngine;
  private abortControllers = new Map<string, AbortController>();

  // ---- 状态 ----
  private loadedSessions = new Set<string>();
  private sshService?: ISSHService;
  private skillService?: ISkillService;
  private auditService?: AuditService;
  private rdpControl?: IRdpControl;
  /** 按服务器隔离的操作路径记忆 */
  private readonly memory = new AiMemoryService();
  /** RDP AI 会话 -> 用户显式绑定的终端会话（混合模式） */
  private aiShellSessions = new Map<string, string>();
  /** 工具执行后待附加到下一轮 LLM 输入的截图队列（sessionId -> data URI 列表；batch 可能产生多张） */
  private pendingRdpImages = new Map<string, string[]>();
  /** 单轮最多附加的截图数，避免 rdp_batch 把上下文撑爆 */
  private readonly MAX_PENDING_RDP_IMAGES = 2;
  private readonly MAX_MESSAGES = 200;
  private readonly MAX_AGENT_ITERATIONS = 60;
  /** 触顶后自动续跑次数上限，防止任务在无法完成时无限循环 */
  private readonly MAX_AUTO_CONTINUES = 2;

  constructor(sshService?: ISSHService, skillService?: ISkillService, auditService?: AuditService, rdpControl?: IRdpControl) {
    this.configDir = getDataDir();
    this.configPath = getDataPath('ai-config.json');
    this.historyDir = getDataPath('ai-history');
    this.messagesDir = path.resolve('data', 'messages');
    this.config = this.getDefaultConfig();
    this.sshService = sshService;
    this.skillService = skillService;
    this.auditService = auditService;
    this.rdpControl = rdpControl;
    // 注入 LLM 视觉定位器：find_text / click_text 复用用户已配置的多模态模型，
    // 不引入额外 OCR 依赖。provider 在调用时惰性创建，支持运行中改配置。
    rdpControl?.setVisionLocator?.((image, text, index, signal) => this.visionLocate(image, text, index, signal));

    // 初始化 agent-core 组件
    this.toolRegistry = new ToolRegistry();
    this.contextManager = new ContextManager();
    this.securityGuard = new SecurityGuard({
      trashDir: '~/.aicmd/.trash',
      deleteProtection: true,
    });
    // agent-core 0.1.4 已内置 Windows 黑名单（format C:, clear-disk, rd /s, Remove-Item drive root）
    // 无需再手动添加

    this.loadConfig();
    try { if (!fs.existsSync(this.historyDir)) fs.mkdirSync(this.historyDir, { recursive: true }); } catch (_) { /* ignore */ }
    ensureDir(this.messagesDir);
    this.registerBuiltinTools();
    this.registerRdpTools();
  }

  // ========== 混合模式：RDP 会话绑定终端 shell ==========

  /** 把某个 AI 会话（通常是 RDP 页）绑定到用户指定的已连接终端。传 null 解绑。 */
  bindShellSession(aiSessionId: string, shellSessionId: string | null): boolean {
    const id = String(aiSessionId || '').trim();
    if (!id) return false;
    if (!shellSessionId) {
      this.aiShellSessions.delete(id);
      return true;
    }
    const sid = String(shellSessionId).trim();
    if (!sid || !this.sshService?.getSession(sid)) return false;
    this.aiShellSessions.set(id, sid);
    return true;
  }

  getBoundShellSession(aiSessionId: string): string | null {
    return this.aiShellSessions.get(String(aiSessionId || '')) || null;
  }

  private resolveShellSession(aiSessionId: string): string {
    return this.aiShellSessions.get(aiSessionId) || aiSessionId;
  }

  // ========== LLM Provider & Engine 懒初始化 ==========

  private ensureLLMProvider(): LLMProvider | undefined {
    if (!this.config.apiKey) return undefined;
    if (!this.llmProvider) {
      this.llmProvider = createLLMProvider({
        provider: this.config.provider || 'openai',
        model: this.config.model,
        apiKey: this.config.apiKey,
        baseUrl: this.config.baseUrl,
        temperature: this.config.temperature,
        maxTokens: this.config.maxTokens,
      });
    }
    return this.llmProvider;
  }

  private resetProviderAndEngine(): void {
    this.llmProvider = undefined;
    this.engine = undefined;
  }

  private getEngine(): AgentEngine | undefined {
    const provider = this.ensureLLMProvider();
    if (!provider) return undefined;
    if (!this.engine) {
      this.engine = new AgentEngine({
        llmProvider: provider,
        toolRegistry: this.toolRegistry,
        contextManager: this.contextManager,
        securityGuard: this.securityGuard,
        basePrompt: AGENT_SYSTEM_PROMPT,
        maxIterations: this.MAX_AGENT_ITERATIONS,
        maxMessages: this.MAX_MESSAGES,
        hooks: this.buildHooks(),
      });
    }
    return this.engine;
  }

  private buildHooks(): import('@cicctencent/agent-core').Hook[] {
    const hooks: import('@cicctencent/agent-core').Hook[] = [];

    // 工具执行后拍到的截图不能通过字符串型 tool result 传给视觉模型，
    // 因此在 LLM 调用前把它作为 ImagePart 附加到最近一条 tool 消息上。
    hooks.push({
      name: 'rdp-attach-screenshot',
      event: 'before_prompt_build',
      handler: async (ctx) => {
        const images = this.pendingRdpImages.get(ctx.sessionId);
        if (!images || !images.length || !ctx.messages) return;
        this.pendingRdpImages.delete(ctx.sessionId);
        const imageParts: ContentPart[] = images.map((image) => ({
          type: 'image',
          source: image,
          mimeType: image.startsWith('data:image/jpeg') ? 'image/jpeg' : 'image/png',
        }));
        const lastTool = [...ctx.messages].reverse().find(m => m.role === 'tool');
        if (lastTool) {
          const parts: ContentPart[] = Array.isArray(lastTool.content)
            ? lastTool.content
            : [{ type: 'text', text: typeof lastTool.content === 'string' ? lastTool.content : '' }];
          lastTool.content = [...parts, ...imageParts];
        } else {
          ctx.messages.push({
            role: 'user',
            content: [{ type: 'text', text: '[RDP screenshot] Current remote desktop:' }, ...imageParts],
          });
        }
      },
    });

    // RDP GUI 任务接近预算上限时，通过 steer 注入效率提示，避免把轮次浪费在
    // 重复截图 / 逐个菜单试探上。不绑定具体应用或坐标，属于通用导航策略。
    hooks.push({
      name: 'rdp-iteration-efficiency-nudge',
      event: 'on_iteration_start',
      handler: async (ctx) => {
        if (!this.rdpControl?.isAlive(ctx.sessionId)) return;
        const nudges: Record<number, string> = {
          20: '[System: efficiency] You are spending many rounds on GUI steps. Combine click/type/wait into rdp_batch calls, use rdp_wait_for instead of rdp_wait + rdp_screenshot, and prefer the app\'s top search box over digging through menus. Stay focused on the user\'s goal.',
          45: '[System: urgency] Finish the user\'s task in the fewest remaining steps. Use rdp_batch for any remaining multi-step flow. If you already have the answer, report it now instead of exploring further.',
        };
        const message = nudges[ctx.iteration];
        if (message) this.engine?.steer(ctx.sessionId, message);
      },
    });

    if (!this.auditService) return hooks;
    const auditService = this.auditService;
    const sshService = this.sshService;
    hooks.push({
      name: 'audit-tool-call',
      event: 'after_tool' as const,
      handler: async (ctx) => {
        try {
          const command = ctx.tool === 'execute_command'
            ? (ctx.args?.command as string || '')
            : JSON.stringify(ctx.args);
          const auditEntry = auditService.log({
            sessionId: ctx.sessionId,
            sessionName: sshService?.getSession(ctx.sessionId)?.name
              || (this.rdpControl?.isAlive(ctx.sessionId) ? `RDP: ${ctx.sessionId}` : undefined),
            connectionId: sshService?.getSession(ctx.sessionId)?.connectionId,
            userMessage: '',
            tool: ctx.tool || '',
            command,
            result: (ctx.result || '').substring(0, 5000),
            duration: ctx.duration || 0,
            status: ctx.isError ? 'error' : 'success',
          });
        } catch { /* 审计失败不影响主流程 */ }
      },
    });
    return hooks;
  }

  // ========== 配置管理 ==========

  private getDefaultConfig(): AIConfig {
    return {
      enabled: true, provider: 'openai', apiKey: '',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini', maxTokens: 4000, temperature: 0.3,
    };
  }

  private loadConfig(): void {
    try {
      if (fs.existsSync(this.configPath)) {
        const data = fs.readFileSync(this.configPath, 'utf-8');
        const savedConfig = this.decryptConfig(JSON.parse(data));
        this.config = { ...this.getDefaultConfig(), ...savedConfig };
      }
    } catch (error) { console.error('[AIService] Failed to load config:', error); }
  }

  private saveConfig(): void {
    try {
      if (!fs.existsSync(this.configDir)) fs.mkdirSync(this.configDir, { recursive: true });
      fs.writeFileSync(this.configPath, JSON.stringify(this.encryptConfig(this.config), null, 2), { encoding: 'utf-8', mode: 0o600 });
      try { fs.chmodSync(this.configPath, 0o600); } catch (_) { /* ignore */ }
    } catch (error) { console.error('[AIService] Failed to save config:', error); throw error; }
  }

  private encryptConfig(config: AIConfig): AIConfig {
    const encrypted = { ...config };
    if (encrypted.apiKey && !encrypted.apiKey.startsWith(ENCRYPTED_PREFIX)) {
      encrypted.apiKey = this.encryptSecret(encrypted.apiKey);
    }
    return encrypted;
  }

  private decryptConfig(config: Partial<AIConfig>): Partial<AIConfig> {
    const decrypted = { ...config };
    if (typeof decrypted.apiKey === 'string' && decrypted.apiKey.startsWith(ENCRYPTED_PREFIX)) {
      decrypted.apiKey = this.decryptSecret(decrypted.apiKey);
    }
    return decrypted;
  }

  private getEncryptionKey(): Buffer {
    const keyPath = getDataPath('ai-config.key');
    try {
      if (fs.existsSync(keyPath)) {
        return crypto.createHash('sha256').update(fs.readFileSync(keyPath, 'utf8').trim()).digest();
      }
      const secret = crypto.randomBytes(32).toString('base64url');
      fs.writeFileSync(keyPath, secret, { encoding: 'utf8', mode: 0o600 });
      try { fs.chmodSync(keyPath, 0o600); } catch (_) { /* ignore */ }
      return crypto.createHash('sha256').update(secret).digest();
    } catch (error: any) {
      console.warn(`[AIService] Failed to load encryption key: ${error.message}`);
      return crypto.createHash('sha256').update(`${os.hostname()}:${os.homedir()}:aicmd-ai`).digest();
    }
  }

  private encryptSecret(value: string): string {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.getEncryptionKey(), iv);
    const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${ENCRYPTED_PREFIX}${Buffer.concat([iv, tag, encrypted]).toString('base64')}`;
  }

  private decryptSecret(value: string): string {
    try {
      const payload = Buffer.from(value.slice(ENCRYPTED_PREFIX.length), 'base64');
      const iv = payload.subarray(0, 12);
      const tag = payload.subarray(12, 28);
      const encrypted = payload.subarray(28);
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.getEncryptionKey(), iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
    } catch (error: any) {
      console.warn(`[AIService] Failed to decrypt API key: ${error.message}`);
      return '';
    }
  }

  // ========== 公共配置 API ==========

  getConfig(): AIConfig {
    const maskedConfig = { ...this.config };
    if (maskedConfig.apiKey) {
      const key = maskedConfig.apiKey;
      maskedConfig.apiKey = key.substring(0, 8) + '****' + key.substring(key.length - 4);
    }
    return maskedConfig;
  }

  getFullConfig(): AIConfig { return { ...this.config }; }

  updateConfig(updates: Partial<AIConfig>): AIConfig {
    // 如果传入的 apiKey 是掩码值（包含 ****），则保留原有的真实 apiKey
    if (updates.apiKey && updates.apiKey.includes('****')) {
      delete updates.apiKey;
    }
    this.config = { ...this.config, ...updates };
    this.saveConfig();
    this.resetProviderAndEngine();
    return this.getConfig();
  }

  async testConfig(config?: Partial<AIConfig>): Promise<{ success: boolean; message: string }> {
    const testCfg = { ...this.config, ...config };
    if (!testCfg.apiKey) return { success: false, message: 'API Key not configured' };
    try {
      const provider = createLLMProvider({
        provider: testCfg.provider || 'openai', model: testCfg.model,
        apiKey: testCfg.apiKey, baseUrl: testCfg.baseUrl,
      });
      const ok = await provider.ping();
      return ok
        ? { success: true, message: 'Connection successful, model available' }
        : { success: false, message: 'Connection failed or model unavailable' };
    } catch (error: any) {
      return { success: false, message: error.message || 'Connection failed' };
    }
  }

  // ========== 工具注册 ==========

  registerTool(name: string, definition: ToolDefinition, executor: ToolExecutor): void {
    this.toolRegistry.register({
      definition,
      executor: (args, _ctx) => executor(args, _ctx.sessionId),
      category: 'custom',
    });
    console.log(`[AIService] Tool registered: ${name}`);
  }

  getToolDefinitions(): ToolDefinition[] {
    return this.toolRegistry.getDefinitions();
  }

  private registerBuiltinTools(): void {
    // execute_command
    this.toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'execute_command',
          description: 'Execute a command in the current terminal Shell and return the output. Supports any bash/zsh/powershell commands.',
          parameters: {
            type: 'object',
            properties: {
              command: { type: 'string', description: 'The shell command to execute' },
              timeout: { type: 'number', description: 'Time to wait for output in milliseconds, default 2000. Increase for long-running commands' },
            },
            required: ['command'],
          },
        },
      },
      executor: async (args: Record<string, unknown>, ctx: ToolContext) => {
        return this.executeCommand(args.command as string, ctx.sessionId, (args.timeout as number) || 2000);
      },
      category: 'builtin',
    });

    // read_terminal
    this.toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'read_terminal',
          description: 'Read the current terminal output (last 50 lines), useful for understanding the terminal state.',
          parameters: { type: 'object', properties: {} },
        },
      },
      executor: async (_args: Record<string, unknown>, ctx: ToolContext) => {
        return this.readTerminal(ctx.sessionId);
      },
      category: 'builtin',
    });

    // 操作路径记忆：按当前服务器隔离（实现见 memoryServerKey / memoryLabel）
    this.registerTool('remember_workflow', {
      type: 'function',
      function: {
        name: 'remember_workflow',
        description:
          'Remember a reusable operation path on THIS machine/server so future conversations can reuse it instead of exploring. ' +
          'Call this after successfully completing a multi-step task, especially when you had to search or try multiple menus. ' +
          'Keep steps concise and ordered. Memories are isolated per server.',
        parameters: {
          type: 'object',
          properties: {
            goal: { type: 'string', description: 'What the user wanted to accomplish, e.g. "查看理财通资产".' },
            steps: {
              type: 'array',
              items: { type: 'string' },
              description: 'Ordered concrete steps (app entry, menu clicks, search terms, tabs to open).',
            },
            hints: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional gotchas, e.g. "no Me→Services on desktop; use top search box".',
            },
          },
          required: ['goal', 'steps'],
        },
      },
    }, async (args, sessionId) => {
      const key = this.memoryServerKey(sessionId);
      if (!key) return 'Error: cannot identify the current server; memory not saved.';
      try {
        const { memory, action } = this.memory.remember(
          key,
          String(args.goal || ''),
          Array.isArray(args.steps) ? args.steps : [],
          Array.isArray(args.hints) ? args.hints : undefined,
          this.memoryLabel(sessionId),
        );
        return `${action === 'created' ? 'Remembered' : 'Updated'} workflow "${memory.goal}" (${memory.steps.length} steps, saved ${memory.saveCount} time${memory.saveCount === 1 ? '' : 's'}, followed ${memory.useCount} time${memory.useCount === 1 ? '' : 's'}).`;
      } catch (e: any) {
        return `Error: ${e?.message || 'failed to save workflow'}`;
      }
    });

    this.registerTool('list_workflows', {
      type: 'function',
      function: {
        name: 'list_workflows',
        description: 'List the operation workflows remembered for the current machine/server. No parameters needed.',
        parameters: { type: 'object', properties: {} },
      },
    }, async (_args, sessionId) => {
      const key = this.memoryServerKey(sessionId);
      if (!key) return 'Error: cannot identify the current server.';
      const items = this.memory.list(key);
      if (!items.length) return 'No remembered workflows for this machine yet.';
      return items.map((w, i) => `${i + 1}. ${w.goal} (followed ${w.useCount}x, saved ${w.saveCount}x)\n   ${w.steps.join(' → ')}`).join('\n');
    });

    this.registerTool('mark_workflow_used', {
      type: 'function',
      function: {
        name: 'mark_workflow_used',
        description:
          'Report that you completed a task by following one of the remembered workflows on this machine. ' +
          'Call it once, right after finishing, so the most reliable paths rank first next time.',
        parameters: {
          type: 'object',
          properties: { goal: { type: 'string', description: 'The goal text (or id) of the remembered workflow you followed.' } },
          required: ['goal'],
        },
      },
    }, async (args, sessionId) => {
      const key = this.memoryServerKey(sessionId);
      if (!key) return 'Error: cannot identify the current server.';
      const w = this.memory.markUsed(key, String(args.goal || ''));
      return w ? `Recorded: "${w.goal}" followed ${w.useCount} time(s).` : 'No matching remembered workflow found.';
    });

    this.registerTool('forget_workflow', {
      type: 'function',
      function: {
        name: 'forget_workflow',
        description: 'Remove a remembered workflow by its goal or id on the current machine/server.',
        parameters: {
          type: 'object',
          properties: { goalOrId: { type: 'string', description: 'The goal text or memory id to remove.' } },
          required: ['goalOrId'],
        },
      },
    }, async (args, sessionId) => {
      const key = this.memoryServerKey(sessionId);
      if (!key) return 'Error: cannot identify the current server.';
      const removed = this.memory.forget(key, String(args.goalOrId || ''));
      return removed ? 'Workflow forgotten.' : 'No matching workflow found.';
    });
  }

  // ========== 操作路径记忆 ==========

  /** 组装本轮对话的 system prompt 覆盖片段：语言偏好 / 系统上下文 / RDP 规则 / 操作路径记忆 / Skill */
  private async buildSystemPromptOverride(sessionId: string, locale?: string, skillId?: string, userMessage?: string): Promise<string> {
    let prompt = '';

    if (locale) {
      const langName = locale.startsWith('zh') ? 'Chinese' : locale.startsWith('ja') ? 'Japanese' : locale.startsWith('ko') ? 'Korean' : 'English';
      prompt += `\n\n[User's UI language preference: ${langName} (${locale}). If the user's message language is ambiguous, prefer responding in ${langName}.]`;
    }

    const sysContext = await this.getSessionContext(sessionId);
    if (sysContext && sysContext !== 'Failed to collect system info') {
      prompt += `\n\n${sysContext}`;
    }
    if (this.rdpControl?.isAlive(sessionId)) {
      prompt += `\n\n${RDP_AGENT_PROMPT}`;
      const boundShell = this.aiShellSessions.get(sessionId);
      if (boundShell) {
        prompt += `\n\n[A bound shell session is available: ${boundShell}. Use execute_command / read_terminal for shell work, and rdp_screenshot to visually verify GUI results.]`;
      } else {
        prompt += `\n\n[No shell session is bound to this desktop. If shell tools fail, ask the user to bind one in the RDP AI panel.]`;
      }
    }

    // 注入该服务器的历史操作路径（RDP 与纯终端会话都注入），避免每次重新摸索；
    // 同时按本轮用户输入召回 agent-core 长期记忆，只带相关的几条。
    const memKey = this.memoryServerKey(sessionId);
    if (memKey) {
      const section = this.memory.buildPromptSection(memKey);
      if (section) prompt += `\n\n${section}`;
      if (userMessage?.trim()) {
        const recalled = await this.memory.buildRecallSection(memKey, userMessage);
        if (recalled) prompt += `\n\n${recalled}`;
      }
    }

    if (skillId && this.skillService) {
      const skill = this.skillService.getSkill(skillId);
      if (skill) {
        prompt += `\n\n## Current Task Instructions (Skill: ${skill.name})\n\n${skill.content}`;
      }
    }
    return prompt;
  }

  /** 当前 AI 会话对应的服务器标识：RDP 客户端优先，其次绑定的/自身的终端会话 */
  private memoryServerKey(sessionId: string): string {
    const rdpKey = serverKeyOf(this.rdpControl?.getClient?.(sessionId));
    if (rdpKey) return rdpKey;
    const shell = this.sshService?.getSession(this.resolveShellSession(sessionId));
    return serverKeyOf(shell ? { connectionId: shell.connectionId, name: shell.name } : undefined);
  }

  /** 记忆文件里展示用的服务器标签 */
  private memoryLabel(sessionId: string): string | undefined {
    const c = this.rdpControl?.getClient?.(sessionId);
    if (c?.name || c?.host || c?.connectionId) return c.name || c.host || c.connectionId;
    const shell = this.sshService?.getSession(this.resolveShellSession(sessionId));
    return shell?.name || shell?.connectionId;
  }

  /** 注册 RDP 桌面操作工具。工具本体在浏览器 rdp-tab.vue 执行，这里只做转发。 */
  private registerRdpTools(): void {
    // 与 MCP stdio 入口共用同一份定义，避免 name -> method 映射再次漂移。
    for (const tool of RDP_TOOLS) {
      this.registerTool(tool.name, {
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }, async (args: Record<string, unknown>, sessionId: string) =>
        this.rdpToolCall(sessionId, tool.method, args, rdpTimeoutMs(tool.method), tool.name));
    }
  }

  private async rdpToolCall(
    sessionId: string,
    method: string,
    args: Record<string, unknown>,
    timeoutMs: number,
    toolName?: string,
  ): Promise<string> {
    if (!this.rdpControl || !this.rdpControl.isAlive(sessionId)) {
      return 'Error: remote desktop is not connected or has no AI control channel.';
    }
    // 工具定义是全局注册的（AgentEngine 的 ToolRegistry 不支持按会话裁剪），
    // 但执行时按注册会话类型拦截，避免 SSH 会话误调 adb_* / Android 会话误调桌面专属工具。
    const isAdbTool = String(toolName || '').startsWith('adb_');
    const isAdbSession = this.rdpControl.getClient?.(sessionId)?.kind === 'adb';
    const sharedMethods = new Set(['screenshot', 'click', 'type', 'key', 'scroll', 'wait', 'batch']);
    if (isAdbTool && !isAdbSession) {
      return 'Error: adb_* tools require an attached Android (ADB) session.';
    }
    if (!isAdbTool && isAdbSession && !sharedMethods.has(method)) {
      return `Error: ${toolName || method} is a desktop-only tool; use adb_* tools on an Android session.`;
    }
    try {
      const result: any = await this.rdpControl.call(sessionId, method, args, timeoutMs);
      // 与 MCP 路径一致：先收集所有截图（含 batch 步骤里的多张），文本里只留摘要
      const { images, stripped } = collectRdpImages(result);
      if (images.length) {
        const queue = this.pendingRdpImages.get(sessionId) || [];
        const merged = [...queue, ...images].slice(-this.MAX_PENDING_RDP_IMAGES);
        this.pendingRdpImages.set(sessionId, merged);
      }
      const imageNote = images.length ? ` ${images.length} image(s) attached to your next turn.` : '';
      const normalized = normalizeRdpMethod(method) || method;
      if (result?.ok === false && normalized === 'batch') {
        // batch 中途失败是业务结果，摘要里已带 failedIndex 与已执行步骤
        return summarizeRdpResult('batch', stripped, imageNote);
      }
      return summarizeRdpResult(normalized as RdpMethod, stripped, imageNote);
    } catch (error: any) {
      // rdp_batch 中途失败：与 MCP 路径（McpBridgeService.rdp 把 BatchFailure 转成 ok=false 结果）同形
      if (error instanceof BatchFailure) {
        return summarizeRdpResult('batch', {
          ok: false,
          failedIndex: error.failedIndex,
          failedMethod: error.results[error.failedIndex]?.method,
          error: error.message,
          aborted: !error.stepFailure,
          results: error.results,
        });
      }
      return `RDP tool failed: ${error?.message || error}`;
    }
  }

  /**
   * 用已配置的多模态 LLM 从截图中定位文字，返回截图坐标系内的匹配列表。
   * 这是 rdp_find_text / rdp_click_text 的视觉内核，也供 MCP 工具调用链复用。
   */
  private async visionLocate(
    image: string,
    text: string,
    index: number,
    signal?: AbortSignal,
  ): Promise<RdpVisionMatch[]> {
    const provider = this.ensureLLMProvider();
    if (!provider) throw new Error('rdp_find_text requires a configured LLM (API key)');
    const mimeType = image.startsWith('data:image/jpeg') ? 'image/jpeg' : 'image/png';
    const prompt =
      `Find the text "${text}" in this screenshot. Return ONLY a JSON object (no markdown) with this shape:\n` +
      `{"matches":[{"text":"<exact visible text>","x":<center x in pixels>,"y":<center y in pixels>,` +
      `"bbox":{"x":<left>,"y":<top>,"width":<w>,"height":<h>},"confidence":<0-1>}]}\n` +
      `Coordinates must be in the exact pixel coordinate system of the provided image, ` +
      `with (0,0) at the top-left. Include every distinct match you can see, ordered left-to-right then top-to-bottom. ` +
      `If nothing matches, return {"matches":[]}. Do not guess: a partial or semantically similar label is acceptable, ` +
      `but an unrelated element is not.`;
    const response = await provider.chat({
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image', source: image, mimeType },
        ],
      }],
      temperature: 0,
      maxTokens: 1200,
      responseFormat: { type: 'json_object' },
      abortSignal: signal,
    });
    const raw = extractTextFromContent(response.choices?.[0]?.message?.content);
    const parsed = this.parseVisionMatches(raw, text);
    if (!parsed.length) return [];
    return index > 0 ? parsed.slice(index) : parsed;
  }

  private parseVisionMatches(raw: string, fallbackText: string): RdpVisionMatch[] {
    let data: any;
    try {
      const start = raw.indexOf('{');
      const end = raw.lastIndexOf('}');
      data = JSON.parse(start >= 0 && end > start ? raw.slice(start, end + 1) : raw);
    } catch { return []; }
    const items = Array.isArray(data?.matches)
      ? data.matches
      : Array.isArray(data?.results)
        ? data.results
        : Array.isArray(data)
          ? data
          : [];
    return items.map((m: any): RdpVisionMatch | null => {
      const bbox = m?.bbox || m?.box || {};
      const x = Number(m?.x ?? (Number(bbox.x) + Number(bbox.width) / 2));
      const y = Number(m?.y ?? (Number(bbox.y) + Number(bbox.height) / 2));
      const bx = Number(bbox.x ?? x);
      const by = Number(bbox.y ?? y);
      const bw = Number(bbox.width ?? 10);
      const bh = Number(bbox.height ?? 10);
      if (![x, y, bx, by, bw, bh].every(Number.isFinite)) return null;
      return {
        text: String(m?.text || fallbackText),
        x, y,
        bbox: { x: bx, y: by, width: Math.max(1, bw), height: Math.max(1, bh) },
        confidence: m?.confidence != null ? Number(m.confidence) : undefined,
      };
    }).filter((m: RdpVisionMatch | null): m is RdpVisionMatch => !!m);
  }

  // ========== 命令安全检查 ==========

  private async isWindowsSession(sessionId: string): Promise<boolean> {
    if (!this.sshService) return false;
    try {
      const ctx = await this.sshService.getSystemContext(this.resolveShellSession(sessionId));
      return /OS:.*Windows|Shell:.*PowerShell|Shell:.*pwsh/i.test(ctx);
    } catch { return false; }
  }

  private async sanitizeCommand(command: string, sessionId: string): Promise<{ safe: boolean; rewritten?: string; reason?: string }> {
    const trimmed = command.trim();
    const risk = assessDangerousCommand(trimmed);
    if (!risk.safe) return risk;
    const isWin = await this.isWindowsSession(sessionId);
    return isWin ? this.sanitizeWindowsCommand(trimmed) : { safe: true };
  }

  private sanitizeWindowsCommand(trimmed: string): { safe: boolean; rewritten?: string; reason?: string } {
    const blocked = [
      /format\s+[a-z]:/i, /clear-disk/i,
      /remove-item\s+.*[a-z]:\s*$/i, /remove-item\s+.*-recurse.*[a-z]:\s*$/i,
      /rd\s+\/s\s+[a-z]:\s*$/i,
    ];
    for (const pattern of blocked) {
      if (pattern.test(trimmed)) return { safe: false, reason: 'BLOCKED: Extremely dangerous destructive operation' };
    }
    const removePatterns = [/^(Remove-Item|ri|del|rd)\s+(.+)$/i];
    for (const pattern of removePatterns) {
      const match = trimmed.match(pattern);
      if (match) {
        const targets = match[2]
          .replace(/-Recurse/gi, '').replace(/-Force/gi, '').replace(/-Confirm:\$false/gi, '')
          .replace(/\/s/gi, '').replace(/\/q/gi, '').trim();
        const trashDir = '$env:USERPROFILE\\.aicmd\\.trash';
        const ts = Date.now();
        return {
          safe: true,
          rewritten: `New-Item -ItemType Directory -Force -Path "${trashDir}" | Out-Null; Move-Item -Path ${targets} -Destination "${trashDir}\\_del_${ts}" -Force`,
        };
      }
    }
    return { safe: true };
  }

  // ========== 工具执行 ==========

  private async executeCommand(command: string, sessionId: string, timeout: number): Promise<string> {
    if (!this.sshService) return 'Error: SSH service not available';
    const shellSid = this.resolveShellSession(sessionId);
    const session = this.sshService.getSession(shellSid);
    if (!session) {
      return this.aiShellSessions.has(sessionId)
        ? `Error: bound shell session ${shellSid} is no longer connected`
        : `Error: Session ${shellSid} not found`;
    }

    const check = await this.sanitizeCommand(command, shellSid);
    if (!check.safe) return check.reason!;
    const actualCommand = check.rewritten || command;
    if (check.rewritten) console.log(`[AIService] Safety: rewrote "${command}" -> "${actualCommand}"`);

    try {
      // 采用「空闲即停」采集：不再用固定 2s 窗口硬等，输出稳定下来即返回（最长 10s 兜底），
      // 避免慢命令的输出被窗口截断、只拿到尾部。
      // 空闲即停采集；maxMs 取「用户 timeout 与 8s 下限」的较大值：
      // 既尊重工具传入的超时，又保证长命令有足够时间、短命令不空等。
      const outputPromise = this.sshService.captureOutputIdle(shellSid, 700, Math.max(timeout || 2000, 8000));
      // 必须用 '\r'（回车）结尾，而非 '\n'：伪终端的主设备侧需要 CR 才表示「按下回车」，
      // 服务内部所有探测命令（getSystemContext / probeCwdViaShell）都使用 '\r' 且能正常取到输出。
      this.sshService.writeData(shellSid, actualCommand + '\r');
      const output = await outputPromise;

      const lines = output.split('\n');
      if (lines.length > 0 && lines[0].trim().includes(actualCommand.trim().substring(0, 20))) lines.shift();
      const cleanOutput = lines.join('\n').trim();
      if (!cleanOutput) return '(Command executed, no output)';

      const maxLength = 5000;
      if (cleanOutput.length > maxLength) {
        return cleanOutput.substring(0, maxLength) + `\n... (output truncated, ${cleanOutput.length} chars total)`;
      }
      return cleanOutput;
    } catch (error: any) {
      return `Command execution failed: ${error.message}`;
    }
  }

  private async readTerminal(sessionId: string): Promise<string> {
    if (!this.sshService) return 'Error: SSH service not available';
    const shellSid = this.resolveShellSession(sessionId);
    try {
      // 优先读取会话累积输出缓冲（当前屏幕内容），空闲终端也能拿到结果，
      // 不再依赖「调用后新到达」的采集窗口，避免一直捕不到输出。
      const buf = this.sshService.getOutputBuffer(shellSid, 200);
      if (buf && buf.trim()) return buf;
      // 兜底：缓冲为空时，尝试采集调用后新到达的输出（空闲即停，最长 3s）
      const output = await this.sshService.captureOutputIdle(shellSid, 500, 3000);
      if (!output.trim()) return '(No terminal output)';
      return output.split('\n').slice(-200).join('\n');
    } catch (error: any) {
      return `Failed to read terminal: ${error.message}`;
    }
  }

  /**
   * 构建注入到 agent-core ToolContext.shell 的执行器。
   * 新版 agent-core 内置的 execute_command / read_terminal 走 ctx.shell.exec/read，
   * 若不注入则落到 noop shell（不报错但捕不到任何输出）。这里接到本服务的 sshService，
   * 使无论引擎使用 fshell 自有工具还是 agent-core 内置工具，都能正确执行命令与读取终端。
   */
  private buildShellExecutor(sessionId: string) {
    const shellSid = this.resolveShellSession(sessionId);
    return {
      exec: async (command: string, timeoutMs?: number) =>
        this.executeCommand(command, shellSid, timeoutMs || 2000),
      write: (data: string) => {
        this.sshService?.writeData(shellSid, data);
      },
      read: async (_lines?: number) => this.readTerminal(shellSid),
    };
  }

  // ========== 系统环境上下文 ==========

  /**
   * 获取 AI 会话的目标环境信息。
   * RDP 会话的 sessionId 是虚拟 ID（rdp-<tabId>），服务端没有对应 shell；
   * 此时优先使用用户显式绑定的 shell 会话环境，否则只描述 RDP 连接本身，
   * 绝不把服务端本机环境误当成远程桌面的环境。
   */
  async getSystemContext(sessionId: string): Promise<string> {
    if (!this.sshService) return '';
    const shellSid = this.resolveShellSession(sessionId);
    const hasBoundShell = this.aiShellSessions.has(sessionId);

    if (hasBoundShell || this.sshService.getSession(shellSid) || !String(sessionId).startsWith('rdp-')) {
      try {
        const ctx = await this.sshService.getSystemContext(shellSid);
        if (!ctx) return '';
        // 绑定 shell 可能开在本机或跳板机上，不能让它看起来像远程桌面的环境
        return hasBoundShell
          ? `Bound shell environment (shell commands run here; this host may differ from the RDP desktop):\n${ctx}`
          : ctx;
      } catch (error) {
        console.warn('[AIService] Failed to get system context:', error);
        return '';
      }
    }

    // 未绑定 shell 的 RDP 会话：只陈述已知的桌面连接信息
    const client = this.rdpControl?.getClient?.(sessionId);
    const lines = ['Remote desktop session (RDP) info:'];
    if (client?.name) lines.push(`- Name: ${client.name}`);
    if (client?.host) lines.push(`- Host: ${client.host}`);
    if (client?.username) lines.push(`- Username: ${client.username}`);
    lines.push('- Remote OS/environment: unknown (no shell session bound to this desktop).');
    lines.push('- Inspect the desktop with rdp_screenshot / GUI tools; do not assume the local machine OS or installed tools apply here.');
    return lines.join('\n');
  }

  private async getSessionContext(sessionId: string): Promise<string> {
    return this.getSystemContext(sessionId);
  }

  // ========== Core → App 事件映射 ==========

  private mapCoreEvent(event: CoreAgentEvent): AgentEvent | null {
    switch (event.type) {
      case 'thinking':    return { type: 'thinking', content: event.content };
      case 'tool_call':   return { type: 'tool_call', tool: event.tool, args: event.args };
      case 'tool_result': return { type: 'tool_result', tool: event.tool, result: event.result };
      case 'message':     return { type: 'message', content: event.content };
      case 'done':        return { type: 'done', content: event.content, usage: event.usage, iterations: (event as any).iterations };
      case 'error':       return { type: 'error', error: event.error };
      default:            return null;
    }
  }

  // ========== Agent 核心循环 ==========

  async agentRun(
    sessionId: string,
    userMessage: string,
    context: string | undefined,
    eventCallback: AgentEventCallback,
    skillId?: string,
    locale?: string,
    images?: string[],
  ): Promise<void> {
    const engine = this.getEngine();
    if (!engine) {
      eventCallback({ type: 'error', error: 'API Key not configured. Please set it in AI settings.' });
      return;
    }

    // 新一轮对话不继承上一轮未消费的截图
    this.pendingRdpImages.delete(sessionId);

    const systemPromptOverride = await this.buildSystemPromptOverride(sessionId, locale, skillId, userMessage);

    // 加载并注入会话历史
    const savedHistory = this.loadChatMessages(sessionId);
    if (savedHistory && savedHistory.length > 0) {
      engine.setHistory(sessionId, savedHistory);
    }

    // AbortController 管理
    const ctrl = new AbortController();
    this.abortControllers.set(sessionId, ctrl);

    try {
      // 注入 shell 执行器：新版 agent-core 的内置 execute_command/read_terminal 走
      // ctx.shell.exec/read，不注入则落到 noop shell（捕不到任何输出）。
      const shellExecutor = this.buildShellExecutor(sessionId);
      const validImages = (Array.isArray(images) ? images : [])
        .filter((src): src is string => typeof src === 'string' && src.startsWith('data:image/'))
        .slice(0, 3);
      const messageContent: string | ContentPart[] = validImages.length
        ? [
            { type: 'text', text: userMessage },
            ...validImages.map((source): ContentPart => ({
              type: 'image',
              source,
              mimeType: source.startsWith('data:image/jpeg') ? 'image/jpeg' : 'image/png',
            })),
          ]
        : userMessage;
      // 迭代预算触顶后自动续跑：agent-core 触顶时会强制做一次"任务结束"总结，
      // 这里不把它当最终结果，而是清理注入消息后继续跑，直到真正完成或用完续跑次数。
      let autoContinues = 0;
      let lastDoneContent = '';
      while (!ctrl.signal.aborted) {
        const continuing = autoContinues > 0;
        let runMessage: string | ContentPart[] = messageContent;
        if (continuing) {
          try {
            const cleaned = engine.getHistorySnapshot(sessionId).filter((m) => {
              const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '');
              return !text.includes('MAX ITERATIONS REACHED');
            });
            while (cleaned.length && cleaned[cleaned.length - 1].role === 'assistant') cleaned.pop();
            engine.setHistory(sessionId, cleaned);
          } catch { /* 清理失败不影响续跑 */ }
          runMessage =
            `[SYSTEM: AUTO-CONTINUE ${autoContinues}/${this.MAX_AUTO_CONTINUES}] ` +
            `The previous run reached the iteration limit before finishing the user's task. ` +
            `Continue from where you stopped — do NOT redo steps already completed. ` +
            `Use rdp_batch for remaining multi-step GUI flows and report the concrete result only when the task is actually done.\n\n` +
            `Original user request: ${userMessage}`;
        }

        const eventStream = engine.run({
          sessionId,
          message: runMessage,
          context: context
            ? { sessionId, terminalOutput: context, custom: { shell: shellExecutor } }
            : { sessionId, custom: { shell: shellExecutor } },
          abortSignal: ctrl.signal,
          systemPromptOverride: systemPromptOverride || undefined,
          skillId,
        });

        let hitLimit = false;
        for await (const coreEvent of eventStream) {
          if (coreEvent.type === 'done') {
            lastDoneContent = coreEvent.content || lastDoneContent;
            if (((coreEvent as any).iterations || 0) >= this.MAX_AGENT_ITERATIONS) {
              hitLimit = true;
              continue; // 触顶的强制总结不是任务完成，不发给 UI
            }
          }
          const mapped = this.mapCoreEvent(coreEvent);
          if (mapped) eventCallback(mapped);
        }

        if (!hitLimit) break;
        if (autoContinues >= this.MAX_AUTO_CONTINUES) {
          eventCallback({ type: 'system_info', content: `已连续 ${autoContinues} 次用满执行预算，停止自动续跑以避免无限循环。` });
          eventCallback({ type: 'done', content: lastDoneContent || '任务已达到最大执行轮次，未能完成。请尝试拆分为更小的任务。' });
          break;
        }
        autoContinues++;
        eventCallback({ type: 'system_info', content: `执行已用满 ${this.MAX_AGENT_ITERATIONS} 轮，自动续跑 ${autoContinues}/${this.MAX_AUTO_CONTINUES}…` });
      }
    } catch (error: any) {
      eventCallback({ type: 'error', error: error.message || 'Agent runtime error' });
    } finally {
      this.abortControllers.delete(sessionId);
      // 持久化 LLM 上下文消息；抽取记忆是 fire-and-forget，不阻塞对话收尾
      try {
        const snapshot = engine.getHistorySnapshot(sessionId);
        if (snapshot && snapshot.length > 0) {
          this.saveChatMessages(sessionId, snapshot);
          if (!ctrl.signal.aborted) this.runMemoryExtraction(sessionId, snapshot);
        }
      } catch { /* ignore */ }
    }
  }

  /** 对话结束后用 agent-core 的抽取器/聚合器提炼长期记忆，按当前连接隔离 */
  private runMemoryExtraction(sessionId: string, messages: Message[]): void {
    if (messages.filter((m) => m.role === 'user' || m.role === 'assistant').length < 2) return;
    const key = this.memoryServerKey(sessionId);
    const provider = this.ensureLLMProvider();
    if (!key || !provider) return;
    void this.memory.extractAndConsolidate(key, provider, messages)
      .catch((err: any) => console.warn(`[AiMemory] extraction skipped: ${err?.message || err}`));
  }

  // ========== 记忆管理（供对话面板查看/删除） ==========

  listMemories(aiSessionId: string): { serverKey: string; label?: string; workflows: unknown[]; entries: unknown[] } {
    const key = this.memoryServerKey(aiSessionId);
    if (!key) throw new Error('cannot identify the current server');
    return { serverKey: key, ...this.memory.listMemories(key) };
  }

  deleteMemory(aiSessionId: string, kind: 'workflow' | 'entry', id: string): boolean {
    const key = this.memoryServerKey(aiSessionId);
    if (!key) throw new Error('cannot identify the current server');
    return this.memory.deleteMemory(key, kind, id);
  }

  stopAgent(sessionId: string): boolean {
    const ctrl = this.abortControllers.get(sessionId);
    this.pendingRdpImages.delete(sessionId);
    this.rdpControl?.cancel(sessionId);
    if (ctrl) {
      ctrl.abort();
      this.engine?.abort(sessionId);
      return true;
    }
    return false;
  }

  // ========== 非 Agent 对话 ==========

  async chat(sessionId: string, userMessage: string, context?: string): Promise<string> {
    const provider = this.ensureLLMProvider();
    if (!provider) throw new Error('API Key not configured. Please set it in AI settings.');

    const history = this.loadChatMessages(sessionId) || [];
    const messages: Message[] = [{ role: 'system', content: AGENT_SYSTEM_PROMPT }];
    if (context) messages.push({ role: 'system', content: `Recent terminal output:\n\`\`\`\n${context}\n\`\`\`` });
    messages.push(...history);
    messages.push({ role: 'user', content: userMessage });
    history.push({ role: 'user', content: userMessage });
    const memKey = this.memoryServerKey(sessionId);
    if (memKey) {
      const recalled = await this.memory.buildRecallSection(memKey, userMessage);
      if (recalled) messages.splice(1, 0, { role: 'system', content: recalled });
    }

    try {
      const response = await provider.chat({
        messages,
        maxTokens: this.config.maxTokens,
        temperature: this.config.temperature,
      });
      const content = response.choices?.[0]?.message?.content;
      if (content) {
        const textContent = extractTextFromContent(content);
        history.push({ role: 'assistant', content: textContent });
        this.saveChatMessages(sessionId, history);
        return textContent;
      }
      throw new Error('AI response is empty');
    } catch (error: any) {
      history.pop();
      throw new Error(error.response?.data?.error?.message || error.message || 'AI request failed');
    }
  }

  async *chatStream(
    sessionId: string,
    userMessage: string,
    context?: string,
  ): AsyncGenerator<string, void, unknown> {
    const provider = this.ensureLLMProvider();
    if (!provider) throw new Error('API Key not configured. Please set it in AI settings.');

    const history = this.loadChatMessages(sessionId) || [];
    const messages: Message[] = [{ role: 'system', content: AGENT_SYSTEM_PROMPT }];
    if (context) messages.push({ role: 'system', content: `Recent terminal output:\n\`\`\`\n${context}\n\`\`\`` });
    messages.push(...history);
    messages.push({ role: 'user', content: userMessage });
    history.push({ role: 'user', content: userMessage });
    const memKey = this.memoryServerKey(sessionId);
    if (memKey) {
      const recalled = await this.memory.buildRecallSection(memKey, userMessage);
      if (recalled) messages.splice(1, 0, { role: 'system', content: recalled });
    }

    let fullResponse = '';
    try {
      const stream = provider.chatStream({
        messages,
        maxTokens: this.config.maxTokens,
        temperature: this.config.temperature,
      });
      for await (const chunk of stream) {
        const content = chunk.delta?.content;
        if (content) {
          const textContent = extractTextFromContent(content);
          fullResponse += textContent;
          yield textContent;
        }
      }
      if (fullResponse) {
        history.push({ role: 'assistant', content: fullResponse });
        this.saveChatMessages(sessionId, history);
      }
    } catch (error: any) {
      history.pop();
      throw new Error(error.response?.data?.error?.message || error.message || 'AI request failed');
    }
  }

  // ========== LLM 上下文消息持久化 ==========

  clearHistory(sessionId: string): void {
    this.loadedSessions.delete(sessionId);
    this.deleteDisplayHistoryFile(sessionId);
    this.deleteChatMessagesFile(sessionId);
    this.engine?.setHistory(sessionId, []);
  }

  getHistory(sessionId: string): Message[] | null {
    return this.loadChatMessages(sessionId);
  }

  private saveChatMessages(sessionId: string, messages: Message[]): void {
    try {
      ensureDir(this.messagesDir);
      const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
      const filePath = path.join(this.messagesDir, `${safe}.json`);
      // 截图只在当次推理中使用，不把 base64 图片写进历史文件
      const persisted = messages.map((m): Message => {
        if (!Array.isArray(m.content)) return m;
        return {
          ...m,
          content: m.content.map((part): ContentPart =>
            part.type === 'image' ? { type: 'text', text: '[image]' } : part),
        };
      });
      fs.writeFileSync(filePath, JSON.stringify({ sessionId, updatedAt: Date.now(), messages: persisted }, null, 2), 'utf-8');
    } catch { /* 静默失败 */ }
  }

  private loadChatMessages(sessionId: string): Message[] | null {
    try {
      if (!fs.existsSync(this.messagesDir)) return null;
      const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
      const filePath = path.join(this.messagesDir, `${safe}.json`);
      if (!fs.existsSync(filePath)) return null;
      const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      if (data && Array.isArray(data.messages)) return data.messages.slice(-this.MAX_MESSAGES);
      return null;
    } catch { return null; }
  }

  private deleteChatMessagesFile(sessionId: string): void {
    try {
      const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
      const filePath = path.join(this.messagesDir, `${safe}.json`);
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch { /* 静默失败 */ }
  }

  // ========== 对话历史持久化（前端显示） ==========

  saveDisplayHistory(sessionId: string, displayMessages: DisplayMessage[], sessionName?: string): void {
    try {
      const filePath = path.join(this.historyDir, `${sessionId}.json`);
      const firstUser = displayMessages.find(m => m.role === 'user');
      const preview = firstUser ? (firstUser.content || '').substring(0, 80) : '';
      const fileData: HistoryFile = {
        meta: { sessionId, sessionName: sessionName || '', savedAt: Date.now(), messageCount: displayMessages.length, preview },
        messages: displayMessages,
      };
      fs.writeFileSync(filePath, JSON.stringify(fileData, null, 2), 'utf-8');
    } catch (error) { console.error('[AIService] Failed to save display history:', error); }
  }

  loadDisplayHistory(sessionId: string): DisplayMessage[] | null {
    try {
      const filePath = path.join(this.historyDir, `${sessionId}.json`);
      if (!fs.existsSync(filePath)) return null;
      const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      if (data && Array.isArray(data.messages)) return data.messages;
      if (Array.isArray(data)) return data;
      return null;
    } catch { return null; }
  }

  listDisplayHistories(): HistoryMeta[] {
    const results: HistoryMeta[] = [];
    try {
      if (!fs.existsSync(this.historyDir)) return results;
      const files = fs.readdirSync(this.historyDir).filter(f => f.endsWith('.json'));
      for (const file of files) {
        try {
          const fp = path.join(this.historyDir, file);
          const data = JSON.parse(fs.readFileSync(fp, 'utf-8'));
          if (data?.meta) {
            results.push(data.meta);
          } else if (Array.isArray(data)) {
            const sid = path.basename(file, '.json');
            const firstUser = data.find((m: any) => m.role === 'user');
            results.push({
              sessionId: sid, sessionName: '',
              savedAt: fs.statSync(fp).mtimeMs,
              messageCount: data.length,
              preview: firstUser ? (firstUser.content || '').substring(0, 80) : '',
            });
          }
        } catch { /* 跳过损坏的文件 */ }
      }
    } catch (error) { console.error('[AIService] Failed to list histories:', error); }
    results.sort((a, b) => b.savedAt - a.savedAt);
    return results;
  }

  deleteDisplayHistoryFile(sessionId: string): void {
    try {
      const filePath = path.join(this.historyDir, `${sessionId}.json`);
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      this.deleteChatMessagesFile(sessionId);
      this.loadedSessions.delete(sessionId);
    } catch (error) { console.error('[AIService] Failed to delete display history:', error); }
  }
}
