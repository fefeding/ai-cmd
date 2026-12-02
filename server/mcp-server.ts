#!/usr/bin/env node
/**
 * AICmd MCP Server（stdio）
 *
 * 让 AI 编辑器（CodeBuddy / Cursor / 其它支持 MCP 的 AI 编辑器）的对话，
 * 通过 MCP 只操作「用户在 AICmd 终端里显式添加到对话」的那一个终端会话。
 *
 * 设计要点：
 * - 本文件零第三方依赖（只用 Node 内置模块），因此既能随 npm 包（`aicmd mcp`）
 *   分发，也能被 esbuild 打进 VS Code 扩展（dist/mcp.js）。切勿引入会写 stdout 的模块。
 * - 这是一个「遥控器」：会话本体始终在 AICmd 后端进程里，这里只把工具调用
 *   转成后端的 HTTP 请求。工具不接收 sessionId 参数，后端也只作用于当前绑定的会话，
 *   因此对话无法触达其它连接。
 * - 后端地址来自数据目录下的 mcp-session.json（由后端在绑定时写入），每次调用都重新读取，
 *   因此用户切换绑定会话 / 后端重启换端口后无需重启本进程。
 * - 后端只监听回环地址，无 Origin 的本机请求不需要访问令牌，本进程不接触任何凭据。
 *
 * 调试：日志一律写 stderr（stdout 被协议占用）。
 */
import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { RDP_TOOLS, isRdpToolName, normalizeRdpMethod, rdpTimeoutMs, supportedMethodsText, summarizeRdpResult } from './rdp-tools';
import type { RdpMethod } from './rdp-tools';

const SERVER_NAME = 'aicmd';
const SERVER_VERSION = '1.1.0';
const DISCOVERY_FILE = 'mcp-session.json';
/** 现代（逐请求 _meta 版本，无握手）协议版本 */
const MODERN_VERSION = '2026-07-28';
/** 旧版（initialize 握手）协议版本 */
const LEGACY_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
/** 双时代 server 对外声明的全部版本 */
const PROTOCOL_VERSIONS = [...LEGACY_VERSIONS, MODERN_VERSION];
const PROTOCOL_META_KEY = 'io.modelcontextprotocol/protocolVersion';
/** 非执行类请求的超时 */
const REQUEST_TIMEOUT_MS = 15000;
/** 执行类请求在命令最长等待之外再给后端的余量 */
const EXEC_GRACE_MS = 15000;
const MAX_EXEC_TIMEOUT_MS = 300000;

const NO_BINDING =
  '没有 AICmd 终端被添加到当前对话。请用户在 AICmd 终端里右键 → 「添加到 AI 对话」，然后重试。\n' +
  'No AICmd terminal is attached to this conversation. ' +
  'Ask the user to right-click the AICmd terminal and choose "添加到 AI 对话" (Add to AI Chat), then retry.';

const INSTRUCTIONS =
  'AICmd operates ONLY on the single terminal session the user explicitly attached in the AICmd extension. ' +
  'AICmd 只操作用户显式添加到对话的那一个终端会话。' +
  'There is no session/connection parameter: you cannot reach any other connection. ' +
  'If tools report that nothing is attached, ask the user to right-click the AICmd terminal and choose "添加到 AI 对话". ' +
  'Commands are typed into the user\'s interactive shell and are visible to the user, who can watch and interrupt them. ' +
  'Start with session_info to learn which machine you are on; prefer session_read (no side effects) to inspect the screen. ' +
  'session_exec returns the command exit code and finishes correctly even when the command produces no output. ' +
  'If output is truncated, call session_output with the returned outputId/offset to read the rest instead of rerunning the command. ' +
  'Before any destructive or hard-to-reverse operation (rm, overwrite/mv, format, chmod/chown, package removal, database writes, config edits), inspect with session_read first and explain the concrete impact to the user in your reply before calling session_exec. The blocked-command list is a safety net, not exhaustive. Keep each command line under ~4000 characters (terminal input line limit). ' +
  'If the attached session is a remote desktop, use rdp_screenshot to inspect the screen and rdp_click / rdp_key / rdp_clipboard to operate it; those tools perform real GUI actions. ' +
  'Use rdp_open_url for URLs, rdp_paste for long or non-ASCII text, rdp_batch for multi-step GUI flows, and rdp_wait_for instead of a fixed sleep before a screenshot. ' +
  'Prefer the long-lived MCP server tools over one-shot --call commands when both are available; --call is only a fallback. ' +
  'session_exec / session_read only work when a terminal is attached.';

/** 面向用户的业务错误：以 isError 结果返回，而不是 JSON-RPC 协议错误 */
class ToolFailure extends Error {}

class RpcError extends Error {
  constructor(public code: number, message: string, public data?: unknown) {
    super(message);
  }
}

// ---------------------------------------------------------------------------
// 后端调用
// ---------------------------------------------------------------------------

function dataDir(): string {
  return process.env.AICMD_DATA_DIR || path.join(os.homedir(), '.aicmd');
}

/** 读取后端回环地址；未绑定 / 文件损坏 / 地址非回环均视为「未绑定」。 */
function readBaseUrl(): string {
  let parsed: any;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(dataDir(), DISCOVERY_FILE), 'utf8'));
  } catch {
    throw new ToolFailure(NO_BINDING);
  }
  const baseUrl = typeof parsed?.baseUrl === 'string' ? parsed.baseUrl : '';
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new ToolFailure(NO_BINDING);
  }
  // 只接受回环地址上的明文 HTTP：发现文件被篡改也不能把请求导向别处
  const loopback = ['127.0.0.1', 'localhost', '[::1]', '::1'];
  if (url.protocol !== 'http:' || !loopback.includes(url.hostname)) {
    throw new ToolFailure(NO_BINDING);
  }
  return baseUrl.replace(/\/+$/, '');
}

/** POST 后端 API，成功返回响应里的 data，业务失败抛出后端的 msg。 */
function post(pathname: string, body: unknown, timeoutMs: number): Promise<any> {
  return new Promise((resolve, reject) => {
    let baseUrl: string;
    try {
      baseUrl = readBaseUrl();
    } catch (e) {
      reject(e);
      return;
    }
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port: new URL(baseUrl).port || 80,
        path: pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: any;
          try {
            json = JSON.parse(text);
          } catch {
            reject(new ToolFailure(`AICmd 服务返回了无法解析的响应 / Unexpected response from AICmd service (HTTP ${res.statusCode})`));
            return;
          }
          if (res.statusCode === 401) {
            reject(new ToolFailure('AICmd 服务要求访问令牌 / The AICmd service requires an access token'));
            return;
          }
          if (json && json.ret !== undefined && json.ret !== 0) {
            reject(new ToolFailure(String(json.msg || 'AICmd service error')));
            return;
          }
          resolve(json && json.data !== undefined ? json.data : json);
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new ToolFailure('连接 AICmd 服务超时 / Timed out talking to the AICmd service'));
    });
    req.on('error', (err: any) => {
      if (err instanceof ToolFailure) {
        reject(err);
        return;
      }
      reject(
        new ToolFailure(
          `无法连接 AICmd 服务（${baseUrl}）。请打开任一 AICmd 面板并重新「添加到 AI 对话」。\n` +
            `Cannot reach the AICmd service at ${baseUrl}. Open an AICmd panel and attach the terminal again.`
        )
      );
    });
    req.end(payload);
  });
}

// ---------------------------------------------------------------------------
// 工具定义
// ---------------------------------------------------------------------------

interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, boolean>;
}

const TOOLS: ToolDef[] = [
  {
    name: 'session_info',
    description:
      'Get info about the AICmd terminal attached to this conversation: name, type (ssh/local), host and user. ' +
      'Call this first to learn which machine you are operating on. No side effects.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'session_read',
    description:
      "Read the recent output of the attached terminal WITHOUT running anything. " +
      "Use it to see what is on screen (errors, logs, a y/n prompt) before acting, or after a command produced no output. No side effects.",
    inputSchema: {
      type: 'object',
      properties: {
        lines: {
          type: 'integer',
          minimum: 10,
          maximum: 400,
          description: 'How many trailing lines to return. Default 100.',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'session_output',
    description:
      'Read another chunk of the FULL output from the most recent session_exec. ' +
      'Use this when session_exec says output was truncated, instead of rerunning the command. ' +
      'Pass the offset printed in the previous chunk; the result reports the next offset and total length.',
    inputSchema: {
      type: 'object',
      properties: {
        offset: {
          type: 'integer',
          minimum: 0,
          description: 'Character offset to start from. Use the nextOffset from the previous chunk.',
        },
        length: {
          type: 'integer',
          minimum: 1000,
          maximum: 200000,
          description: 'Maximum characters to return. Default 20000.',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'session_exec',
    description:
      "Run a shell command in the attached terminal. It is typed into the user's interactive shell, so the user sees it. " +
      'A completion marker is appended after the command, so silent commands (cd, true, mv) finish normally and the exit code is returned. ' +
      'The command cannot execute while a foreground program (vim, top, tail -f, a y/n prompt) owns the terminal: ' +
      'in that case the marker never appears — use session_read to inspect, session_interrupt to stop it, or ask the user. ' +
      'If the result is marked as timed out, the command may still be running and further commands are rejected ' +
      'until you call session_interrupt. ' +
      'High-risk destructive commands are blocked by AICmd, but the blocklist is not exhaustive: inspect with session_read and explain the concrete impact to the user before running rm / overwrite / format / chmod / package removal / database writes. Keep each line under ~4000 characters.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'The shell command to run.' },
        timeoutMs: {
          type: 'integer',
          minimum: 1000,
          maximum: MAX_EXEC_TIMEOUT_MS,
          description: `Max time to wait for the command. Default 20000. Use a larger value (up to ${MAX_EXEC_TIMEOUT_MS}) for slow commands.`,
        },
      },
      required: ['command'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'session_interrupt',
    description:
      'Send Ctrl+C to the attached terminal to stop the foreground command that is currently running ' +
      '(for example one that hit its time limit). The terminal stays attached.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'session_detach',
    description:
      'Detach the terminal from this conversation once the task is finished, so no further commands can run on it.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
  },
  // ---- 远程桌面工具：只有绑定 RDP 桌面时才可用；定义与内置 Agent 共用 ----
  ...RDP_TOOLS.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.parameters,
    annotations: tool.annotations,
  })),
];

type ImageContent = { type: 'image'; data: string; mimeType: string };
type ToolContent = { type: 'text'; text: string } | ImageContent;

interface ToolResult {
  content: ToolContent[];
  isError?: boolean;
}

function text(body: string, isError = false): ToolResult {
  return { content: [{ type: 'text', text: body }], ...(isError ? { isError: true } : {}) };
}

/** MCP image content 的体积上限；超过则只返回路径并在文本里说明 */
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

/** 截图已由后端落盘，这里读文件生成 MCP image content（不把 base64 塞进工具文本）。 */
function imageContent(filePath: unknown): ImageContent | { tooLarge: true; size: number } | undefined {
  if (typeof filePath !== 'string' || !filePath) return undefined;
  try {
    const data = fs.readFileSync(filePath);
    if (!data.length) return undefined;
    if (data.length > MAX_IMAGE_BYTES) return { tooLarge: true, size: data.length };
    return {
      type: 'image',
      data: data.toString('base64'),
      mimeType: filePath.endsWith('.png') ? 'image/png' : 'image/jpeg',
    };
  } catch {
    return undefined;
  }
}

function rdpTextBody(name: string, result: any): string {
  const method = normalizeRdpMethod(name) || 'screenshot';
  // 后端已把 data URI 落盘成路径文本（result.image = "Screenshot saved to ..."），这里直接作为附注
  const saved = typeof result?.image === 'string' && !result.image.startsWith('data:image/') ? `\n${result.image}` : '';
  return summarizeRdpResult(method as RdpMethod, result, saved.trim());
}

async function dispatch(params: any): Promise<ToolResult> {
  const name = String(params?.name || '');
  const rawArgs = params?.arguments;
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
  try {
    switch (name) {
      case 'session_info': {
        const bound = await post('/api/mcp/status', {}, REQUEST_TIMEOUT_MS);
        if (!bound) return text(NO_BINDING, true);
        return text(JSON.stringify(bound, null, 2));
      }
      case 'session_read': {
        const lines = Number(args.lines);
        const output = await post(
          '/api/mcp/read',
          { lines: Number.isFinite(lines) ? lines : undefined },
          REQUEST_TIMEOUT_MS
        );
        return text(typeof output === 'string' && output.trim() ? output : '(终端暂无可读输出 / No terminal output yet)');
      }
      case 'session_output': {
        const offset = Number(args.offset);
        const length = Number(args.length);
        if (args.offset !== undefined && (!Number.isInteger(offset) || offset < 0)) {
          return text('Invalid arguments: "offset" must be a non-negative integer.', true);
        }
        if (args.length !== undefined && (!Number.isInteger(length) || length < 1000 || length > 200000)) {
          return text('Invalid arguments: "length" must be an integer between 1000 and 200000.', true);
        }
        const chunk = await post(
          '/api/mcp/output',
          { offset: Number.isInteger(offset) ? offset : undefined, length: Number.isInteger(length) ? length : undefined },
          REQUEST_TIMEOUT_MS
        );
        const nextOffset = Number(chunk?.offset || 0) + String(chunk?.output || '').length;
        let body = String(chunk?.output || '');
        body += `\n\n[outputId ${chunk?.outputId || ''} | chars ${nextOffset}/${Number(chunk?.totalLength || 0)}]`;
        if (chunk?.truncated) body += '\n[more available: call session_output with offset ' + nextOffset + ']';
        return text(body);
      }
      case 'session_exec': {
        if (typeof args.command !== 'string' || !args.command.trim()) {
          return text('Invalid arguments: "command" must be a non-empty string.', true);
        }
        let timeoutMs = Number(args.timeoutMs);
        if (args.timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > MAX_EXEC_TIMEOUT_MS)) {
          return text(`Invalid arguments: "timeoutMs" must be an integer between 1000 and ${MAX_EXEC_TIMEOUT_MS}.`, true);
        }
        if (!Number.isInteger(timeoutMs)) timeoutMs = 20000;
        const result = await post(
          '/api/mcp/exec',
          { command: args.command, timeoutMs },
          timeoutMs + EXEC_GRACE_MS
        );
        let body = String(result?.output || '');
        const header: string[] = [];
        if (result?.exitCode !== undefined) header.push(`[exit ${result.exitCode}]`);
        if (result?.timedOut) {
          header.push(
            '[等待超时：命令可能仍在运行，或终端正被前台程序（vim / top / tail -f / 交互提示）占用而未执行。' +
              '在调用 session_interrupt 之前，后续 session_exec 会被拒绝；可先用 session_read 查看屏幕。]',
            '[Timed out: the command may still be running, or a foreground program owns the terminal. ' +
              'Further session_exec calls are rejected until you call session_interrupt; use session_read to inspect.]'
          );
        } else if (!body.trim()) {
          body = '(命令已执行，无输出 / Command executed, no output)';
        }
        if (header.length) body = header.join('\n') + '\n\n' + body;
        if (result?.truncated) {
          const nextOffset = Number(result?.totalLength || 0) - String(result?.output || '').length;
          body +=
            `\n... (输出过长已截断 / output truncated; total ${result?.totalLength || 0} chars)` +
            `\n[读取剩余内容：session_output offset=${nextOffset} / Read the rest: session_output offset=${nextOffset}]`;
        }
        return text(body);
      }
      case 'session_interrupt':
        await post('/api/mcp/interrupt', {}, REQUEST_TIMEOUT_MS);
        return text('已发送 Ctrl+C / Sent Ctrl+C to the attached terminal.');
      case 'session_detach':
        await post('/api/mcp/unbind', {}, REQUEST_TIMEOUT_MS);
        return text('已解除绑定 / Terminal detached from this conversation.');
      default: {
        if (name.startsWith('rdp_') || name.startsWith('adb_')) {
          // 工具名 -> method 的归一化在这一层完成；后端与浏览器只接收不带前缀的 method。
          if (!isRdpToolName(name)) {
            return text(`Unknown GUI tool: ${name}. Supported: ${supportedMethodsText()}`, true);
          }
          const method = normalizeRdpMethod(name)!;
          const result = await post(
            '/api/mcp/rdp',
            { method, params: args },
            rdpTimeoutMs(method) + EXEC_GRACE_MS
          );
          const images: ImageContent[] = [];
          const notes: string[] = [];
          for (const file of [result?.imagePath, ...(Array.isArray(result?.imagePaths) ? result.imagePaths.slice(0, 4) : [])]) {
            const content = imageContent(file);
            if (!content) continue;
            if ('tooLarge' in content) {
              notes.push(`[image ${file} is ${(content.size / 1024 / 1024).toFixed(1)}MB, too large to attach; read the file path above directly]`);
              continue;
            }
            if (!images.some((item) => item.data === content.data)) images.push(content);
          }
          const body = rdpTextBody(name, result) + (notes.length ? `\n${notes.join('\n')}` : '');
          // batch 中途失败是业务结果（ok=false），以 isError 让模型注意到，但仍是 ToolResult 而非协议错误
          const isError = result?.ok === false;
          return { content: [{ type: 'text', text: body }, ...images], ...(isError ? { isError: true } : {}) };
        }
        // 未知工具属于协议层错误
        throw new RpcError(-32602, `Unknown tool: ${name}`);
      }
    }
  } catch (e: any) {
    // 协议层错误（未知工具 / 内部错误）要作为 JSON-RPC error 返回，不能降级成工具结果
    if (e instanceof RpcError) throw e;
    return text(String(e?.message || e), true);
  }
}

// ---------------------------------------------------------------------------
// JSON-RPC（按行分隔）
// ---------------------------------------------------------------------------

function send(msg: unknown): void {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function protocolVersion(requested: unknown): string {
  const value = typeof requested === 'string' ? requested : '';
  // 旧版 initialize 协商：请求版本受支持则原样回应，否则回落到最新旧版
  return LEGACY_VERSIONS.includes(value) ? value : LEGACY_VERSIONS[LEGACY_VERSIONS.length - 1];
}

async function handleRequest(msg: any): Promise<{ result: unknown } | { error: unknown }> {
  // 2026-07-28 起版本写在每个请求的 _meta 里，没有 initialize 握手。
  // 双时代 server：现代请求按请求版本校验；不支持则按规范返回 -32022 + supported 列表。
  const requested = msg.params?._meta?.[PROTOCOL_META_KEY];
  if (typeof requested === 'string' && !PROTOCOL_VERSIONS.includes(requested)) {
    throw new RpcError(-32022, 'Unsupported protocol version', {
      supported: PROTOCOL_VERSIONS,
      requested,
    });
  }

  switch (msg.method) {
    case 'server/discover':
      return {
        result: {
          resultType: 'complete',
          supportedVersions: PROTOCOL_VERSIONS,
          // 只声明真正实现了的能力：本服务没有 resources / prompts 处理分支
          capabilities: { tools: {} },
          _meta: {
            'io.modelcontextprotocol/serverInfo': { name: SERVER_NAME, version: SERVER_VERSION },
          },
          instructions: INSTRUCTIONS,
          ttlMs: 3600000,
          cacheScope: 'public',
        },
      };
    case 'initialize':
      return {
        result: {
          protocolVersion: protocolVersion(msg.params?.protocolVersion),
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions: INSTRUCTIONS,
        },
      };
    case 'ping':
      return { result: {} };
    case 'tools/list':
      return { result: { tools: TOOLS } };
    case 'tools/call':
      return { result: await dispatch(msg.params) };
    case 'resources/list':
      return { result: { resources: [] } };
    case 'resources/templates/list':
      return { result: { resourceTemplates: [] } };
    case 'prompts/list':
      return { result: { prompts: [] } };
    default:
      throw new RpcError(-32601, `Method not found: ${msg.method}`);
  }
}

/** 处理单条消息，返回需要回写的内容（通知与无效消息返回 null 或直接回错误）。 */
async function handleMessage(msg: any): Promise<unknown> {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }
  const hasId = msg.id !== undefined && msg.id !== null;
  if (typeof msg.method !== 'string') {
    // 有 id 却没有 method 属于非法请求；其余（响应等）直接忽略
    return hasId ? { jsonrpc: '2.0', id: msg.id, error: { code: -32600, message: 'Invalid Request' } } : null;
  }
  if (!hasId) return null; // 通知（notifications/initialized、notifications/cancelled 等）无需回应
  try {
    const reply = await handleRequest(msg);
    return { jsonrpc: '2.0', id: msg.id, ...reply };
  } catch (e: any) {
    const code = e instanceof RpcError ? e.code : -32603;
    return {
      jsonrpc: '2.0',
      id: msg.id,
      error: {
        code,
        message: String(e?.message || e),
        ...(e instanceof RpcError && e.data !== undefined ? { data: e.data } : {}),
      },
    };
  }
}

async function handleLine(line: string): Promise<void> {
  // 兼容把消息包在 Content-Length 头里的客户端：只取 JSON 所在行
  const json = line.slice(line.indexOf('{'));
  let msg: any;
  try {
    msg = JSON.parse(json);
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  if (Array.isArray(msg)) {
    if (!msg.length) {
      send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }
    const replies = (await Promise.all(msg.map((m) => handleMessage(m)))).filter(Boolean);
    if (replies.length) send(replies);
    return;
  }
  const reply = await handleMessage(msg);
  if (reply) send(reply);
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

/**
 * 一次性调用模式：`node mcp.js --call session_exec '{"command":"uptime"}'`
 * 供 AI 对话引用里的 [bridge] 使用：不启动 stdio server、不改全局 MCP 配置，
 * 仍然只作用于后端当前绑定的那个终端；解绑后 dispatch 返回 NO_BINDING。
 */
async function runOnce(): Promise<void> {
  const [name, rawArgs] = process.argv.slice(3);
  if (!name) {
    process.stderr.write('Usage: mcp.js --call <tool> [json-arguments]\n');
    process.exitCode = 2;
    return;
  }
  let args: unknown = {};
  if (rawArgs) {
    try {
      args = JSON.parse(rawArgs);
    } catch {
      process.stderr.write('Invalid JSON arguments\n');
      process.exitCode = 2;
      return;
    }
  }
  try {
    const result = await dispatch({ name, arguments: args });
    let imageCount = 0;
    for (const item of result.content) {
      if (item.type === 'text') process.stdout.write(`${item.text}\n`);
      else imageCount++;
    }
    // 一次性命令的 stdout 是纯文本；image content 会交给 stdio MCP 客户端，
    // 这里只提示数量，避免把 base64 打进对话。
    if (imageCount) process.stdout.write(`[${imageCount} image(s) returned as MCP image content]\n`);
    if (result.isError) process.exitCode = 1;
  } catch (e: any) {
    process.stderr.write(`[aicmd-mcp] ${e?.message || e}\n`);
    process.exitCode = 1;
  }
}

function main(): void {
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    buffer += chunk;
    let idx: number;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line) handleLine(line).catch((e) => process.stderr.write(`[aicmd-mcp] ${e?.message || e}\n`));
    }
  });
  // 客户端关闭 stdin 即退出
  process.stdin.on('end', () => process.exit(0));
  process.stdin.on('error', () => process.exit(0));
  // stdout 管道被关闭（客户端已退出）时不要再写，否则会以 EPIPE 崩溃
  process.stdout.on('error', () => process.exit(0));
  process.stderr.write(`[aicmd-mcp] server started (data dir: ${dataDir()})\n`);
}

if (process.argv[2] === '--call') {
  runOnce();
} else {
  main();
}
