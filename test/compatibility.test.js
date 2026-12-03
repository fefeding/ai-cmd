const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const esbuild = require('esbuild');
const { spawn } = require('node:child_process');

/**
 * 扩展宿主逻辑不依赖 vscode API，单独抽成纯模块；用 esbuild 编译后加载，
 * 避免为几个判定函数启动完整的扩展开发宿主。
 */
const compiledDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aicmd-ext-test-'));
process.on('exit', () => fs.rmSync(compiledDir, { recursive: true, force: true }));
let compiledSeq = 0;

/** 可替换的 vscode API 桩：每个测试按需设置 commands / extensions / env */
const vscodeStub = {
  commands: { getCommands: async () => [], executeCommand: async () => undefined },
  extensions: { all: [] },
  env: { appName: 'Visual Studio Code', appHost: 'desktop' },
  window: { showErrorMessage: () => undefined, showInformationMessage: () => undefined },
  Uri: { file: (p) => ({ fsPath: p }) },
  version: '1.99.0',
};
const vscodeStubPath = path.join(compiledDir, 'vscode-stub.cjs');
fs.writeFileSync(vscodeStubPath, 'module.exports = globalThis.__aicmdVscodeStub;');

function loadModule(rel) {
  const entry = path.join(__dirname, '..', 'packages', 'vscode', 'src', rel);
  const outfile = path.join(compiledDir, `module-${compiledSeq++}.cjs`);
  esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile,
    alias: { vscode: vscodeStubPath },
  });
  globalThis.__aicmdVscodeStub = vscodeStub;
  return require(outfile);
}

const {
  detectChatCapability,
  isOfficialVsCode,
  isForkHost,
} = loadModule('chat-capability.ts');

// 服务端纯逻辑直接走编译产物，避免为几个判定函数启动整个后端。
const rdpTools = require(path.join(__dirname, '..', 'dist', 'server', 'rdp-tools.js'));

// ---------------------------------------------------------------------------
// GUI 工具白名单：按会话类型派生，不手写
// ---------------------------------------------------------------------------

test('GUI 工具白名单：adb 与 rdp 会话各自只放行自己的工具', () => {
  const { ADB_METHODS, DESKTOP_METHODS, guiMethodAllowed, normalizeRdpMethod } = rdpTools;
  // Android 专属
  for (const m of ['tap', 'swipe', 'input', 'shell']) {
    assert.equal(guiMethodAllowed('adb', m), true, `adb 应放行 ${m}`);
    assert.equal(guiMethodAllowed('rdp', m), false, `rdp 应拒绝 ${m}`);
  }
  // 桌面专属
  for (const m of ['clipboard', 'upload', 'open_url', 'paste', 'batch', 'wait_for', 'find_text', 'click_text']) {
    assert.equal(guiMethodAllowed('rdp', m), true, `rdp 应放行 ${m}`);
    assert.equal(guiMethodAllowed('adb', m), false, `adb 应拒绝 ${m}`);
  }
  // 两边都有定义的共享方法
  assert.equal(guiMethodAllowed('adb', 'screenshot'), true);
  assert.equal(guiMethodAllowed('adb', 'key'), true);
  assert.equal(guiMethodAllowed('adb', 'wait'), true);
  // 归一化不改变前缀语义：adb_tap -> tap
  assert.equal(normalizeRdpMethod('adb_tap'), 'tap');
  assert.equal(normalizeRdpMethod('rdp_click'), 'click');
  assert.deepEqual([...ADB_METHODS].sort(), ['input', 'key', 'screenshot', 'shell', 'swipe', 'tap', 'wait']);
  for (const m of ['batch', 'click', 'clipboard', 'copy_text', 'find_text', 'click_text', 'key', 'open_url', 'paste', 'read_clipboard', 'scroll', 'screenshot', 'type', 'upload', 'wait', 'wait_for']) {
    assert.ok(DESKTOP_METHODS.has(m), `rdp 应包含 ${m}`);
  }
  assert.equal(DESKTOP_METHODS.size, 16);
});

// ---------------------------------------------------------------------------
// 宿主能力探测：命令优先，宿主名只作辅助
// ---------------------------------------------------------------------------

test('chat capability：官方 VSCode 无 AI 扩展时仍提供剪贴板兜底', () => {
  const result = detectChatCapability({
    commands: ['workbench.action.chat.open'],
    host: 'Visual Studio Code',
    activeExtensions: [],
  });
  // 入口在 WebView 侧恒显示，宿主探测不再因「无激活 AI 扩展」判否：
  // 有聊天命令走 workbench-chat，否则至少退到 clipboard 写剪贴板。
  assert.equal(result.available, true);
  assert.ok(result.adapter === 'workbench-chat' || result.adapter === 'clipboard');
  assert.equal(isOfficialVsCode('Visual Studio Code'), true);
  assert.equal(isOfficialVsCode('Kiro'), false);
  assert.equal(isForkHost('Qoder 1.0'), true);
});

test('chat capability：Copilot / Cline / Trae 各自走对应适配器', () => {
  const copilot = detectChatCapability({
    commands: ['workbench.action.chat.open'],
    host: 'Visual Studio Code',
    activeExtensions: ['GitHub.copilot-chat'],
  });
  assert.equal(copilot.adapter, 'workbench-chat');

  // 即使官方宿主也暴露 workbench 聊天命令，Cline 仍应聚焦自己的输入框。
  const cline = detectChatCapability({
    commands: ['workbench.action.chat.open', 'cline.focusChatInput', 'editor.action.clipboardPasteAction'],
    host: 'Visual Studio Code',
    activeExtensions: ['saoudrizwan.claude-dev'],
  });
  assert.equal(cline.adapter, 'clipboard-focus');
  assert.equal(cline.focusCommand, 'cline.focusChatInput');

  const trae = detectChatCapability({
    commands: ['workbench.action.chat.icube.open'],
    host: 'Trae CN',
    activeExtensions: [],
  });
  assert.equal(trae.adapter, 'trae');
});

test('chat capability：Cursor 有聊天命令走 workbench，Kiro/Qoder 无命令仍可退到剪贴板', () => {
  const cursor = detectChatCapability({
    commands: ['workbench.action.chat.open'],
    host: 'Cursor',
    activeExtensions: [],
  });
  assert.equal(cursor.adapter, 'workbench-chat');

  const kiro = detectChatCapability({
    commands: [],
    host: 'Kiro',
    activeExtensions: ['kiro.agent'],
  });
  assert.equal(kiro.available, true);
  assert.equal(kiro.adapter, 'clipboard');

  const unknown = detectChatCapability({ commands: [], host: 'Unknown Editor', activeExtensions: [] });
  assert.equal(unknown.available, false);
});

// ---------------------------------------------------------------------------
// MCP stdio 协议：双时代握手
// ---------------------------------------------------------------------------

const MCP_ENTRY = path.join(__dirname, '..', 'dist', 'server', 'mcp-server.js');

test('mcp.js stdio：支持 server/discover、逐请求版本校验与旧版 initialize', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aicmd-mcp-proto-'));
  const env = { ...process.env, AICMD_DATA_DIR: dir };
  const child = spawn(process.execPath, [MCP_ENTRY], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });

  const call = (id, method, params) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  };
  const waitFor = async (id) => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      for (const line of stdout.split('\n').filter(Boolean)) {
        try {
          const msg = JSON.parse(line);
          if (msg.id === id) return msg;
        } catch { /* partial line */ }
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`no reply for id=${id}`);
  };

  try {
    call(1, 'server/discover', {
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
      },
    });
    const discover = await waitFor(1);
    assert.equal(discover.result.resultType, 'complete');
    assert.ok(discover.result.supportedVersions.includes('2026-07-28'));
    assert.ok(discover.result.supportedVersions.includes('2025-06-18'));
    assert.equal(discover.result._meta['io.modelcontextprotocol/serverInfo'].name, 'aicmd');

    // 现代客户端直接 tools/list，无需 initialize
    call(2, 'tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } });
    const list = await waitFor(2);
    assert.ok(list.result.tools.some((tool) => tool.name === 'session_exec'));

    // 未知版本按规范返回 -32022 并列出支持的版本
    call(3, 'tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } });
    const unsupported = await waitFor(3);
    assert.equal(unsupported.error.code, -32022);
    assert.equal(unsupported.error.data.requested, '1900-01-01');
    assert.ok(unsupported.error.data.supported.includes('2026-07-28'));

    // 旧版客户端仍走 initialize 握手
    call(4, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'legacy', version: '1' } });
    const init = await waitFor(4);
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.match(init.result.instructions, /destructive/i);
  } finally {

    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Copilot 对话框打开：chat.open 在聊天视图尚未创建时会静默无反应
// ---------------------------------------------------------------------------

test('attachToChat：Copilot 聊天视图未创建时先显示视图，再预填上下文', async () => {
  const { ChatContextBridge } = loadModule('mcp-bridge.ts');

  // 复现 VSCode 源码行为：workbench.action.chat.open 内部 revealWidget() 在视图
  // 尚未创建时返回 undefined 并直接 return —— 不抛错，也不打开任何对话框。
  let viewRevealed = false;
  const calls = [];
  vscodeStub.commands.getCommands = async () => [
    'workbench.action.chat.open',
    'workbench.view.chat',
  ];
  vscodeStub.commands.executeCommand = async (id, args) => {
    calls.push({ id, args });
    if (id === 'workbench.view.chat') viewRevealed = true;
    if (id === 'workbench.action.chat.open' && !viewRevealed) return undefined;
    if (id === 'workbench.action.chat.open') {
      assert.equal(args.isPartialQuery, true, '必须只预填不发送');
      assert.ok(String(args.query).includes('AICmd'), 'query 需携带 AICmd 上下文');
    }
  };
  vscodeStub.extensions.all = [{ id: 'GitHub.copilot-chat', isActive: true }];

  const bridge = new ChatContextBridge();
  assert.equal(await bridge.attachToChat({ sessionId: 's1', snapshot: 'hello', sessionKind: 'terminal' }), true);

  const ids = calls.map((c) => c.id);
  const revealIdx = ids.indexOf('workbench.view.chat');
  const openIdx = ids.indexOf('workbench.action.chat.open');
  assert.ok(revealIdx >= 0, '必须先显式打开聊天视图');
  assert.ok(openIdx > revealIdx, 'chat.open 必须在视图显示之后执行');
  assert.equal(ids.includes('workbench.action.quickChat'), false, '主路径成功时不应走快速聊天兜底');
});

test('attachToChat：chat.open 与视图命令都不可用时退到快速聊天，再不行写剪贴板', async () => {
  const { ChatContextBridge } = loadModule('mcp-bridge.ts');
  let clipboard = '';
  vscodeStub.commands.getCommands = async () => ['workbench.action.chat.open'];
  vscodeStub.commands.executeCommand = async (id, args) => {
    if (id === 'workbench.action.chat.open') throw new Error('not found');
    if (id === 'workbench.action.quickChat') return undefined;
  };
  vscodeStub.extensions.all = [{ id: 'GitHub.copilot-chat', isActive: true }];
  vscodeStub.env.clipboard = { writeText: async (t) => { clipboard = t; }, readText: async () => clipboard };

  const bridge = new ChatContextBridge();
  assert.equal(await bridge.attachToChat({ sessionId: 's2', snapshot: 'x', sessionKind: 'terminal' }), true);
  assert.equal(clipboard, '', '快速聊天成功时不应只写剪贴板');
});

test('attachToChat：CodeBuddy 宿主走 codeAction，携带 terminal mention 且不自动发送', async () => {
  const { ChatContextBridge } = loadModule('mcp-bridge.ts');
  const calls = [];
  vscodeStub.commands.getCommands = async () => ['tencentcloud.codingcopilot.codeAction'];
  vscodeStub.commands.executeCommand = async (id, args) => { calls.push({ id, args }); };
  vscodeStub.extensions.all = [{ id: 'tencentcloud.codingcopilot', isActive: true }];
  vscodeStub.env.appName = 'CodeBuddy';

  const bridge = new ChatContextBridge();
  assert.equal(await bridge.attachToChat({ sessionId: 's3', snapshot: 'out', sessionKind: 'terminal' }), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, 'tencentcloud.codingcopilot.codeAction');
  assert.equal(calls[0].args.options.autoSend, false);
  assert.equal(calls[0].args.contextsInfo[0].mentionType, 'terminal');
  assert.match(calls[0].args.contextsInfo[0].label, /@Terminal/);
  vscodeStub.env.appName = 'Visual Studio Code';
});

test('attachToChat：宿主命令抛错时不静默，记录日志并返回 false', async () => {
  const { ChatContextBridge } = loadModule('mcp-bridge.ts');
  const logs = [];
  vscodeStub.commands.getCommands = async () => ['tencentcloud.codingcopilot.codeAction'];
  vscodeStub.commands.executeCommand = async () => { throw new Error('command rejected'); };
  vscodeStub.extensions.all = [{ id: 'tencentcloud.codingcopilot', isActive: true }];
  let shown = '';
  vscodeStub.window.showErrorMessage = (m) => { shown = m; };

  const bridge = new ChatContextBridge();
  bridge.log = (line) => logs.push(line);
  assert.equal(await bridge.attachToChat({ sessionId: 's4', snapshot: 'out' }), false);
  assert.ok(logs.some((l) => /failed \(codebuddy\): command rejected/.test(l)), '应记录失败原因');
  assert.match(shown, /command rejected/);
});

// ---------------------------------------------------------------------------
// iframe → 扩展壳 postMessage 的 targetOrigin：必须是 '*'
// ---------------------------------------------------------------------------

test('getVscodeParentOrigin：恒为 *，避免 ancestorOrigins 不匹配导致消息被静默丢弃', () => {
  const { getVscodeParentOrigin } = loadModule('../../../src/utils/vscode-theme.ts');
  assert.equal(getVscodeParentOrigin(), '*');
});


test('attachToChat：原生 VSCode 1.105+ 用 attachFiles 引用块，而非长文本', async () => {
  const { ChatContextBridge } = loadModule('mcp-bridge.ts');
  const calls = [];
  vscodeStub.commands.getCommands = async () => ['workbench.action.chat.open', 'workbench.view.chat'];
  vscodeStub.commands.executeCommand = async (id, args) => { calls.push({ id, args }); };
  vscodeStub.extensions.all = [{ id: 'GitHub.copilot-chat', isActive: true }];
  vscodeStub.env.appName = 'Visual Studio Code';
  vscodeStub.version = '1.105.0';

  const longSnapshot = '[AICmd] channel info\n' + 'x'.repeat(500);
  const bridge = new ChatContextBridge();
  assert.equal(await bridge.attachToChat({ sessionId: 's5', sessionName: 'srv', snapshot: longSnapshot, nativeTools: true }), true);

  const chatCall = calls.find((c) => c.id === 'workbench.action.chat.open');
  assert.ok(chatCall, '应调用 chat.open');
  assert.ok(Array.isArray(chatCall.args.attachFiles) && chatCall.args.attachFiles.length === 1,
    '1.105+ 必须用 attachFiles 传单个引用文件');
  assert.equal(chatCall.args.isPartialQuery, true);
  assert.equal(chatCall.args.query.trim(), '', '输入框 query 必须为空：只显示引用 chip，不加任何话述');
  assert.ok(!chatCall.args.query.includes('x'.repeat(100)), '长快照不能出现在 query 里');

  // 引用文件内容应包含完整上下文
  const fs = require('node:fs');
  const refFile = chatCall.args.attachFiles[0].fsPath;
  const fileContent = fs.readFileSync(refFile, 'utf8');
  assert.ok(fileContent.includes('x'.repeat(100)), '完整上下文应写进引用文件');
  fs.unlinkSync(refFile);
  vscodeStub.version = '1.99.0';
});
