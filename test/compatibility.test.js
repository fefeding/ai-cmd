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

function loadModule(rel) {
  const entry = path.join(__dirname, '..', 'packages', 'vscode', 'src', rel);
  const outfile = path.join(compiledDir, `module-${compiledSeq++}.cjs`);
  esbuild.buildSync({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', outfile });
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
