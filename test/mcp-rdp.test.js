const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const {
  RDP_TOOLS,
  normalizeRdpMethod,
  isRdpToolName,
  supportedMethodsText,
} = require('../dist/server/rdp-tools');
const { RdpControlService, BatchFailure } = require('../dist/server/service/rdp-control.service');
const { McpBridgeService } = require('../dist/server/service/mcp-bridge.service');

const MCP_ENTRY = path.join(__dirname, '..', 'dist', 'server', 'mcp-server.js');
// 占位字节（非合法 JPEG）：测试只验证 base64 往返与 image content 的 data 字段，不解码图片
const JPEG_BASE64 =
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCdABmX/9k=';

function fakePeer(service, sessionId, responder) {
  const sent = [];
  /** 收到的 rdp-control-cancel 消息（不计入 sent） */
  const cancelled = [];
  const ws = {
    readyState: 1,
    on() {},
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.type === 'rdp-control-cancel') { cancelled.push(msg); return; }
      if (msg.type !== 'rdp-control-call') return;
      sent.push(msg);
      // responder 可以返回 Promise 以模拟耗时/挂起的原子调用
      Promise.resolve()
        .then(() => responder && responder(msg.method, msg.params))
        .then((reply) => {
          if (!reply) return;
          service.handleMessage(ws, {
            type: 'rdp-control-result',
            id: msg.id,
            ok: reply.ok !== false,
            result: reply.result,
            error: reply.error,
          });
        });
    },
  };
  service.register(ws, { sessionId });
  return { ws, sent, cancelled };
}

test('RDP 工具定义：name 唯一，前缀归一化可被两种写法命中', () => {
  const names = new Set(RDP_TOOLS.map((tool) => tool.name));
  // 允许的别名：adb_screenshot / rdp_screenshot 等故意共享同一个原子 method，
  // 因此只要求工具名唯一，不再要求 method 唯一。
  assert.equal(names.size, RDP_TOOLS.length, '工具名不应重复');
  for (const tool of RDP_TOOLS) {
    assert.match(tool.name, /^(rdp|adb)_/);
    assert.equal(normalizeRdpMethod(tool.name), tool.method);
    assert.equal(normalizeRdpMethod(tool.method), tool.method);
    assert.equal(isRdpToolName(tool.name), true);
  }
  assert.equal(normalizeRdpMethod('rdp_bogus'), undefined);
  assert.equal(isRdpToolName('rdp_bogus'), false);
  assert.match(supportedMethodsText(), /rdp_screenshot/);
  assert.match(supportedMethodsText(), /adb_screenshot/);
});

test('RdpControlService 组合方法展开为原子调用，并拒绝未知/嵌套方法', async () => {
  const service = new RdpControlService();
  const { sent } = fakePeer(service, 's', (method, params) => ({ result: { method, params } }));

  await service.call('s', 'rdp_open_url', { url: 'https://example.com/stock' });
  assert.deepEqual(sent.map((m) => m.method), ['clipboard', 'key', 'key', 'key']);
  assert.equal(sent[0].params.text, 'https://example.com/stock');
  assert.deepEqual(sent[1].params, { key: 'l', modifiers: ['ctrl'] });
  assert.deepEqual(sent[3].params, { key: 'Enter' });

  sent.length = 0;
  await service.call('s', 'paste', { text: '沪深指数' });
  assert.deepEqual(sent.map((m) => m.method), ['clipboard', 'key']);

  sent.length = 0;
  const batch = await service.call('s', 'rdp_batch', {
    steps: [
      { tool: 'rdp_click', params: { x: 10, y: 20 } },
      { tool: 'key', params: { key: 'Escape' } },
    ],
  });
  assert.deepEqual(sent.map((m) => m.method), ['click', 'key']);
  assert.equal(batch.results.length, 2);
  assert.equal(batch.results[0].method, 'click');

  await assert.rejects(() => service.call('s', 'bogus', {}), /Unknown RDP method/);
  await assert.rejects(
    () => service.call('s', 'batch', { steps: [{ tool: 'batch', params: { steps: [] } }] }),
    /cannot be nested/
  );
});

test('rdp_batch 中途失败：已执行步骤的结果随 BatchFailure 一起返回', async () => {
  const service = new RdpControlService();
  const { sent } = fakePeer(service, 's', (method) =>
    method === 'key' ? { ok: false, error: 'front-end rejected key' } : { result: { method } }
  );
  const steps = [
    { tool: 'rdp_click', params: { x: 1, y: 2 } },
    { tool: 'rdp_key', params: { key: 'Enter' } },
    { tool: 'rdp_click', params: { x: 3, y: 4 } },
  ];

  await assert.rejects(
    () => service.call('s', 'rdp_batch', { steps }),
    (err) => {
      assert.ok(err instanceof BatchFailure);
      assert.equal(err.stepFailure, true);
      assert.equal(err.failedIndex, 1);
      assert.deepEqual(err.results.map((r) => [r.index, r.method, r.ok]), [[0, 'click', true], [1, 'key', false]]);
      assert.match(err.message, /step 2 \(key\) failed: front-end rejected key/);
      return true;
    }
  );
  assert.equal(sent.length, 2, 'stopOnError 默认为 true：第 3 步不应下发');

  sent.length = 0;
  const continued = await service.call('s', 'rdp_batch', { steps, stopOnError: false });
  assert.equal(continued.ok, true);
  assert.equal(sent.length, 3, 'stopOnError=false 时继续执行后续步骤');
  assert.deepEqual(continued.results.map((r) => r.ok), [true, false, true]);
  assert.equal(continued.completed, 3);
});

test('rdp_batch 的 timeoutMs 是整批总预算，步骤之间检查预算与取消', async () => {
  // 1) 预算耗尽：第一步真实耗时 1200ms，1500ms 总预算下第二步的 10s 子预算被剩余 300ms 截断，
  //    第二步永不回包 → 应在总预算附近失败，而不是等满 10s
  const svcBudget = new RdpControlService();
  const peerBudget = fakePeer(svcBudget, 's', (method) =>
    method === 'wait'
      ? new Promise((resolve) => setTimeout(() => resolve({ result: { waited: true } }), 1200))
      : new Promise(() => {})
  );
  const started = Date.now();
  await assert.rejects(
    () => svcBudget.call('s', 'rdp_batch', {
      steps: [
        { tool: 'rdp_wait', params: { ms: 1200 } },
        { tool: 'rdp_click', params: { x: 1, y: 1 } },
      ],
    }, 1500),
    (err) => {
      assert.ok(err instanceof BatchFailure);
      assert.equal(err.stepFailure, false, '预算耗尽属于通道级故障');
      assert.equal(err.results.length, 2);
      assert.equal(err.results[0].ok, true);
      assert.equal(err.results[1].ok, false);
      assert.match(err.results[1].error, /timed out/);
      return true;
    }
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 1400 && elapsed < 4000, `应在总预算附近失败，实际 ${elapsed}ms`);
  assert.equal(peerBudget.sent.length, 2);

  // 2) 用户取消：cancel() 后，正在等待的原子调用在 CANCEL_DRAIN_MS 内被拒绝，后续步骤不再下发
  const svcCancel = new RdpControlService();
  const peerCancel = fakePeer(svcCancel, 's', () => new Promise(() => {})); // 永不回包
  const pending = svcCancel.call('s', 'rdp_batch', {
    steps: [
      { tool: 'rdp_click', params: { x: 1, y: 1 } },
      { tool: 'rdp_click', params: { x: 2, y: 2 } },
    ],
  }, 10000);
  await new Promise((resolve) => setTimeout(resolve, 30));
  svcCancel.cancel('s');
  await assert.rejects(() => pending, /cancelled/);
  assert.equal(peerCancel.sent.length, 1, '取消后不应下发第二步');
  assert.equal(peerCancel.cancelled.length, 1, '应向前端发送 rdp-control-cancel');
});

test('rdp_wait_for 轮询到画面稳定后返回截图；持续变化时返回 stable=false 与 reason', async () => {
  const service = new RdpControlService();
  let n = 0;
  const { sent } = fakePeer(service, 's', () => {
    n++;
    return { result: { image: `data:image/jpeg;base64,img-${n < 2 ? 1 : 2}`, width: 10, height: 20 } };
  });
  const result = await service.call('s', 'wait_for', { intervalMs: 20, stableFrames: 2, timeoutMs: 2000 });
  assert.equal(result.stable, true);
  assert.equal(result.frames, 3);
  assert.equal(sent.length, 3);

  let m = 0;
  const animated = new RdpControlService();
  fakePeer(animated, 's', () => ({ result: { image: `data:image/jpeg;base64,anim-${++m}`, width: 10, height: 20 } }));
  const unstable = await animated.call('s', 'wait_for', { intervalMs: 20, stableFrames: 2, timeoutMs: 150 });
  assert.equal(unstable.stable, false);
  assert.ok(typeof unstable.reason === 'string' && unstable.reason.length > 0);
  assert.ok(unstable.frames >= 2);
  assert.match(unstable.image, /anim-/);
});

test('rdp_wait_for 单帧超时不吃掉总预算，且不会因首帧超时抛错', async () => {
  const service = new RdpControlService();
  // 第一帧永不回包（模拟卡住，应被 3s 单帧上限切断），第二帧正常
  let calls = 0;
  const peer = {
    readyState: 1,
    on() {},
    send(raw) {
      const msg = JSON.parse(raw);
      calls++;
      if (calls === 1) return; // hang
      Promise.resolve().then(() => service.handleMessage(peer, {
        type: 'rdp-control-result', id: msg.id, ok: true, result: { image: 'data:image/jpeg;base64,f2', width: 1, height: 1 },
      }));
    },
  };
  service.register(peer, { sessionId: 's' });
  const started = Date.now();
  const result = await service.call('s', 'wait_for', { intervalMs: 20, stableFrames: 1, timeoutMs: 6000 }, 15000);
  const elapsed = Date.now() - started;
  assert.equal(result.stable, true);
  assert.equal(result.image, 'data:image/jpeg;base64,f2');
  assert.equal(calls, 2);
  // 首帧被 3s 上限切断后立刻重试，总耗时 ≈ 3s + 一帧，而不是等满 6s/15s
  assert.ok(elapsed >= 2900 && elapsed < 4500, `应在单帧上限后立刻恢复，实际 ${elapsed}ms`);
});

test('McpBridgeService 截图落盘固定路径（私有目录、0600），返回结构化结果与 imagePath；batch 失败保留已执行步骤', async () => {
  const previousDir = process.env.AICMD_DATA_DIR;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aicmd-mcp-bridge-'));
  process.env.AICMD_DATA_DIR = dir;
  try {
    const calls = [];
    const auditLogs = [];
    const service = new McpBridgeService(
      { onSessionClose() {} },
      {},
      { log(entry) { auditLogs.push(entry); } },
      {
        isAlive: () => true,
        getClient: () => ({ name: 'test', host: '127.0.0.1' }),
        call: async (_sessionId, method, params) => {
          calls.push({ method, params });
          if (method === 'batch' && params?.steps?.[0]?.params?.fail) {
            throw new BatchFailure('rdp_batch step 1 (click) failed: boom', [
              { index: 0, method: 'click', ok: false, error: 'boom' },
            ], 0, true);
          }
          if (method === 'batch') {
            return { ok: true, completed: 1, results: [{ index: 0, method: 'screenshot', ok: true, result: { image: `data:image/jpeg;base64,${JPEG_BASE64}` } }] };
          }
          return { image: `data:image/jpeg;base64,${JPEG_BASE64}`, width: 1, height: 1 };
        },
      }
    );
    service.bound = { sessionId: 's1', sessionName: 'test', connectionId: '', type: 'rdp', kind: 'rdp' };

    const shot = await service.rdp('rdp_screenshot', {}, 1000);
    assert.equal(calls[0].method, 'screenshot', '带前缀的工具名必须在服务端归一化');
    assert.equal(shot.ok, true);
    assert.equal(shot.method, 'screenshot');
    assert.ok(typeof shot.durationMs === 'number');
    assert.match(shot.image, /^Screenshot saved to /);
    const shotsDir = path.join(os.tmpdir(), 'aicmd-rdp-shots');
    assert.equal(shot.imagePath, path.join(shotsDir, 'aicmd-rdp-s1.jpg'));
    assert.equal(fs.readFileSync(shot.imagePath).toString('base64'), JPEG_BASE64);
    assert.deepEqual(shot.imagePaths, [shot.imagePath]);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(shot.imagePath).mode & 0o777, 0o600, '截图文件应为 0600');
      assert.equal(fs.statSync(shotsDir).mode & 0o777, 0o700, '截图目录应为 0700');
    }

    const batched = await service.rdp('batch', { steps: [] }, 1000);
    assert.deepEqual(batched.imagePaths, [shot.imagePath]);
    assert.match(batched.results[0].result.image, /^Screenshot saved to /);

    const failed = await service.rdp('batch', { steps: [{ tool: 'rdp_click', params: { fail: true } }] }, 1000);
    assert.equal(failed.ok, false);
    assert.equal(failed.failedIndex, 0);
    assert.equal(failed.failedMethod, 'click');
    assert.equal(failed.aborted, false);
    assert.equal(failed.error, 'rdp_batch step 1 (click) failed: boom');
    assert.deepEqual(failed.results, [{ index: 0, method: 'click', ok: false, error: 'boom' }]);
    assert.equal(auditLogs.at(-1).status, 'error');

    await assert.rejects(() => service.rdp('nope', {}, 1000), /Unknown .* method/);
  } finally {
    process.env.AICMD_DATA_DIR = previousDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function withFakeBackend(handler, fn) {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let data;
      try {
        data = handler(JSON.parse(raw || '{}'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ret: 0, msg: 'success', data }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ret: 1, msg: String(err && err.message || err) }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aicmd-mcp-cli-'));
  fs.writeFileSync(
    path.join(dir, 'mcp-session.json'),
    JSON.stringify({ baseUrl: `http://127.0.0.1:${server.address().port}` })
  );
  const env = { ...process.env, AICMD_DATA_DIR: dir };
  try {
    await fn({ env, dir });
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('mcp.js --call rdp_screenshot：下发 method=screenshot，stdout 只打印文本', async () => {
  let imageFile;
  await withFakeBackend((body) => {
    assert.equal(body.method, 'screenshot', '桥接必须剥离 rdp_ 前缀');
    return {
      ok: true,
      method: 'screenshot',
      width: 1280,
      height: 800,
      image: `Screenshot saved to ${imageFile}`,
      imagePath: imageFile,
    };
  }, async ({ env, dir }) => {
    imageFile = path.join(dir, 'example.jpg');
    fs.writeFileSync(imageFile, Buffer.from(JPEG_BASE64, 'base64'));
    // 用异步 spawn：spawnSync 会阻塞事件循环，假后端 HTTP server 无法回应。
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [MCP_ENTRY, '--call', 'rdp_screenshot', '{}'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      const timer = setTimeout(() => { child.kill(); reject(new Error('mcp --call timed out')); }, 8000);
      child.on('close', (code) => { clearTimeout(timer); resolve({ status: code, stdout, stderr }); });
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Screenshot captured: 1280x800/);
    assert.equal(result.stdout.includes(imageFile), true);
    assert.match(result.stdout, /1 image\(s\) returned as MCP image content/);
    assert.doesNotMatch(result.stdout, new RegExp(JPEG_BASE64.slice(0, 20)));
  });
});

test('mcp.js stdio：截图以 MCP image content 返回，未知 RDP 工具给出友好提示', async () => {
  let imageFile;
  await withFakeBackend(() => ({
    ok: true,
    method: 'screenshot',
    width: 1,
    height: 1,
    image: `Screenshot saved to ${imageFile}`,
    imagePath: imageFile,
  }), async ({ env, dir }) => {
    imageFile = path.join(dir, 'aicmd-mcp-cli-image.jpg');
    fs.writeFileSync(imageFile, Buffer.from(JPEG_BASE64, 'base64'));

    const child = spawn(process.execPath, [MCP_ENTRY], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    const call = (id, name) => {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {} } }) + '\n');
    };
    const waitFor = async (id) => {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const lines = stdout.split('\n').filter(Boolean);
        for (const line of lines) {
          try {
            const msg = JSON.parse(line);
            if (msg.id === id) return msg;
          } catch { /* ignore partial line */ }
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error(`no reply for id=${id}`);
    };

    try {
      call(1, 'rdp_screenshot');
      const reply1 = await waitFor(1);
      const content = reply1.result?.content || [];
      const image = content.find((item) => item.type === 'image');
      assert.ok(image, '截图应作为 image content 返回');
      assert.equal(image.mimeType, 'image/jpeg');
      assert.equal(image.data, JPEG_BASE64);
      assert.equal(content.find((item) => item.type === 'text').text.includes('Screenshot captured'), true);

      call(2, 'rdp_bogus');
      const reply2 = await waitFor(2);
      assert.equal(reply2.result?.isError, true);
      assert.match(reply2.result.content[0].text, /Unknown .* tool.*Supported: rdp_screenshot/);
    } finally {
      child.kill();
    }
  });
});

// ---------------------------------------------------------------------------
// 内置 AI 对话（Agent）路径与 MCP 路径行为对等
// ---------------------------------------------------------------------------
test('内置 Agent 的 rdp_* 工具：摘要文本与 MCP 一致，多图入队，batch 失败带已执行步骤', async () => {
  const previousDir = process.env.AICMD_DATA_DIR;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aicmd-agent-rdp-'));
  process.env.AICMD_DATA_DIR = dir;
  try {
    const { AIService } = require('../dist/server/service/ai.service');
    const calls = [];
    const fakeControl = {
      isAlive: () => true,
      call: async (_sid, rawMethod, params) => {
        const method = normalizeRdpMethod(rawMethod);
        calls.push({ method: rawMethod, params });
        if (method === 'batch' && params?.steps?.[0]?.params?.fail) {
          throw new BatchFailure('rdp_batch step 1 (click) failed: boom', [
            { index: 0, method: 'click', ok: false, error: 'boom' },
          ], 0, true);
        }
        if (method === 'batch') {
          return {
            ok: true, completed: 2,
            results: [
              { index: 0, method: 'screenshot', ok: true, result: { image: 'data:image/jpeg;base64,AAA', width: 10, height: 20 } },
              { index: 1, method: 'click', ok: true, result: { clicked: true } },
              { index: 2, method: 'screenshot', ok: true, result: { image: 'data:image/jpeg;base64,BBB', width: 10, height: 20 } },
            ],
          };
        }
        if (method === 'wait_for') {
          return { image: 'data:image/jpeg;base64,CCC', width: 1280, height: 800, stable: false, frames: 7, elapsedMs: 2000, reason: 'screen kept changing or frames timed out' };
        }
        if (method === 'open_url') return { opened: true, url: params.url };
        return { image: 'data:image/jpeg;base64,DDD', width: 1280, height: 800, region: { x: 0, y: 300, width: 800, height: 40 } };
      },
    };
    const service = new AIService(undefined, undefined, undefined, fakeControl);
    const registered = service.toolRegistry.listNames().filter((n) => n.startsWith('rdp_') || n.startsWith('adb_'));
    assert.deepEqual(registered.sort(), RDP_TOOLS.map((t) => t.name).sort(), '内置 Agent 必须注册与 MCP 完全相同的 GUI 工具集');

    const toolCall = (name, args) => service.rdpToolCall('ai-1', name, args, 5000);

    // 1) 普通截图：带尺寸；region 裁剪时提示坐标换算
    const shot = await toolCall('rdp_screenshot', { region: { x: 0, y: 300, width: 800, height: 40 } });
    assert.match(shot, /^Screenshot captured: 1280x800/);
    assert.match(shot, /region=\{"x":0,"y":300,"width":800,"height":40\}/);
    assert.match(shot, /coordinates in this image are relative to the region origin/);
    assert.match(shot, /1 image\(s\) attached to your next turn/);
    assert.doesNotMatch(shot, /base64/);
    assert.equal(service.pendingRdpImages.get('ai-1').length, 1);

    // 2) batch：两张截图都入队（MCP 路径对应 imagePaths 多图），文本列步骤
    service.pendingRdpImages.clear();
    const batched = await toolCall('rdp_batch', { steps: [{ tool: 'rdp_screenshot' }, { tool: 'rdp_click', params: { x: 1, y: 2 } }, { tool: 'rdp_screenshot' }] });
    assert.match(batched, /rdp_batch completed 3 step\(s\)/);
    assert.match(batched, /\[0\] screenshot: ok/);
    assert.match(batched, /\[1\] click: ok/);
    assert.match(batched, /2 image\(s\) attached/);
    assert.deepEqual(service.pendingRdpImages.get('ai-1'), ['data:image/jpeg;base64,AAA', 'data:image/jpeg;base64,BBB']);
    assert.doesNotMatch(batched, /base64/);

    // 3) batch 中途失败：文本与 MCP 的 rdpTextBody 同形
    const failed = await toolCall('rdp_batch', { steps: [{ tool: 'rdp_click', params: { fail: true } }, { tool: 'rdp_click', params: { x: 9, y: 9 } }] });
    assert.match(failed, /rdp_batch step 1 \(click\) failed: boom \[stopOnError\]/);
    assert.match(failed, /already ran on the remote desktop|\[0\] click: FAILED boom/);

    // 4) wait_for：stable=false 带 reason / frames / elapsed
    const waited = await toolCall('rdp_wait_for', {});
    assert.match(waited, /not stable: screen kept changing or frames timed out; 7 frames in 2000ms/);
    assert.match(waited, /do not retry forever/);

    // 5) 组合工具透传到控制通道（展开在 RdpControlService 完成）
    const opened = await toolCall('rdp_open_url', { url: 'https://example.com' });
    assert.match(opened, /"opened": true/);
    assert.equal(normalizeRdpMethod(calls.at(-1).method), 'open_url', '无论带不带前缀，控制通道都收到可识别的方法');

    // 6) 两条路径文本一致：同一结果喂给 MCP 的 summarizeRdpResult 应得到相同摘要
    const { summarizeRdpResult } = require('../dist/server/rdp-tools');
    const sample = { image: 'Screenshot saved to /tmp/x.jpg', width: 1280, height: 800, stable: false, frames: 7, elapsedMs: 2000, reason: 'r' };
    const mcpText = summarizeRdpResult('wait_for', sample, 'Screenshot saved to /tmp/x.jpg');
    const agentText = summarizeRdpResult('wait_for', { ...sample, image: undefined }, '');
    assert.equal(mcpText.startsWith(agentText), true, 'MCP 与 Agent 摘要前缀应一致');
  } finally {
    process.env.AICMD_DATA_DIR = previousDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rdp_click screenshot=true：点击后追加截图，image 合并进结果且参数不污染 click', async () => {
  const service = new RdpControlService();
  const { sent } = fakePeer(service, 'shot', (method) => {
    if (method === 'click') return { result: { clicked: true, x: 5, y: 6 } };
    if (method === 'screenshot') return { result: { image: 'data:image/jpeg;base64,AAA', width: 1280, height: 800 } };
  });
  const result = await service.call('shot', 'rdp_click', {
    x: 5, y: 6, screenshot: true, screenshotQuality: 0.9,
    screenshotRegion: { x: 1, y: 2, width: 3, height: 4 },
  });
  assert.deepEqual(sent.map((m) => m.method), ['click', 'screenshot']);
  assert.deepEqual(sent[0].params, { x: 5, y: 6 }, 'screenshot 相关参数不应透传给 click');
  assert.deepEqual(sent[1].params, { quality: 0.9, region: { x: 1, y: 2, width: 3, height: 4 } });
  assert.equal(result.clicked, true);
  assert.equal(result.image, 'data:image/jpeg;base64,AAA');

  sent.length = 0;
  await service.call('shot', 'rdp_click', { x: 1, y: 2 });
  assert.deepEqual(sent.map((m) => m.method), ['click'], '未设置 screenshot 时不应多一次截图');
});

test('rdp_find_text / rdp_click_text：视觉定位 + 坐标平移 + 点击', async () => {
  const service = new RdpControlService();
  service.setVisionLocator(async (image, text) => {
    assert.equal(image, 'data:image/jpeg;base64,AAA');
    assert.equal(text, '我的');
    return [{ text: '我的', x: 30, y: 40, bbox: { x: 10, y: 20, width: 40, height: 40 }, confidence: 0.95 }];
  });
  const { sent } = fakePeer(service, 'loc', (method) => {
    if (method === 'ocr_find') return { ok: false, error: 'Unknown RDP control method: ocr_find' };
    if (method === 'screenshot') return { result: { image: 'data:image/jpeg;base64,AAA', width: 500, height: 400 } };
    if (method === 'click') return { result: { clicked: true } };
  });

  const found = await service.call('loc', 'find_text', {
    text: '我的', region: { x: 100, y: 200, width: 500, height: 400 }, ocrTimeoutMs: 1000,
  });
  assert.equal(found.ok, true);
  assert.deepEqual(found.matches[0], {
    text: '我的', x: 130, y: 240,
    bbox: { x: 110, y: 220, width: 40, height: 40 }, confidence: 0.95,
  });

  sent.length = 0;
  const clicked = await service.call('loc', 'rdp_click_text', { text: '我的', screenshot: false, ocrTimeoutMs: 1000 });
  assert.deepEqual(sent.map((m) => m.method), ['ocr_find', 'screenshot', 'click']);
  assert.equal(sent.at(-1).params.x, 30, 'click_text 应点击视觉定位返回的绝对坐标');
  assert.equal(clicked.located.text, '我的');

  service.setVisionLocator(undefined);
  const unavailable = await service.call('loc', 'find_text', { text: 'x', ocrTimeoutMs: 1000 }).catch((e) => e);
  assert.match(unavailable.message, /OCR or a vision-capable LLM/);
});

test('find_text OCR 快速路径：命中时不调用 LLM 视觉，方法标记为 ocr', async () => {
  const service = new RdpControlService();
  let visionCalls = 0;
  service.setVisionLocator(async () => { visionCalls++; return []; });
  const { sent } = fakePeer(service, 'ocr', (method) => {
    if (method === 'ocr_find') return {
      result: {
        available: true,
        words: [{
          text: '我的', x: 50, y: 60, width: 40, height: 20, confidence: 92,
          bbox: { x: 30, y: 50, width: 40, height: 20 },
        }],
      },
    };
    if (method === 'click') return { result: { clicked: true } };
  });

  const found = await service.call('ocr', 'find_text', { text: '我的' });
  assert.equal(found.ok, true);
  assert.equal(found.method, 'ocr');
  assert.equal(found.count, 1);
  assert.deepEqual(found.matches[0], {
    text: '我的', x: 50, y: 60,
    bbox: { x: 30, y: 50, width: 40, height: 20 }, confidence: 92,
  });
  assert.equal(visionCalls, 0, 'OCR 命中不应调用 LLM 视觉');
  assert.deepEqual(sent.map((m) => m.method), ['ocr_find'], 'OCR 命中不应再截图');

  sent.length = 0;
  const clicked = await service.call('ocr', 'click_text', { text: '我的' });
  assert.deepEqual(sent.map((m) => m.method), ['ocr_find', 'click'], 'OCR 命中后直接点击');
  assert.equal(sent[1].params.x, 50);
  assert.equal(visionCalls, 0);
});

test('摘要文本：find_text 列坐标，click_text 给出点击结果', () => {
  const { summarizeRdpResult } = require('../dist/server/rdp-tools');
  const found = summarizeRdpResult('find_text', {
    ok: true, text: '我的', index: 0, count: 1,
    matches: [{ text: '我的', x: 130, y: 240, bbox: { x: 110, y: 220, width: 40, height: 40 } }],
  });
  assert.match(found, /find_text found 1 match\(es\) for "我的"/);
  assert.match(found, /center=\(130,240\) bbox=\(110,220,40,40\)/);
  const clicked = summarizeRdpResult('click_text', {
    ok: true, located: { text: '我的', x: 130, y: 240, count: 1 },
  });
  assert.match(clicked, /clicked center=\(130,240\) from 1 match\(es\)/);
  assert.match(summarizeRdpResult('find_text', { ok: false, text: 'x', error: 'not found' }), /not found/);
});
