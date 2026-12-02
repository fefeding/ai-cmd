const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { AiMemoryService, serverKeyOf } = require('../dist/server/service/ai-memory.service');

function withTempDir(fn) {
  const previous = process.env.AICMD_DATA_DIR;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aicmd-memory-'));
  process.env.AICMD_DATA_DIR = dir;
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      if (previous === undefined) delete process.env.AICMD_DATA_DIR;
      else process.env.AICMD_DATA_DIR = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

test('serverKeyOf：connectionId 优先，其次 host+user，空信息返回空', () => {
  assert.equal(serverKeyOf({ connectionId: 'c1', host: 'h1' }), 'conn:c1');
  assert.equal(serverKeyOf({ host: '192.168.1.2', username: 'u1' }), 'host:192.168.1.2@u1');
  assert.equal(serverKeyOf({ host: '192.168.1.2' }), 'host:192.168.1.2');
  assert.equal(serverKeyOf({ name: 'my-server' }), 'name:my-server');
  assert.equal(serverKeyOf(undefined), '');
});

test('记忆保存 / 去重更新：saveCount 累加，useCount 只在 markUsed 时累加', () => withTempDir(async () => {
  const mem = new AiMemoryService();
  const key = 'conn:server-1';

  const first = mem.remember(key, '查看理财通资产', ['搜索框输入理财通', '点公众号→买理财→进入理财通', '我的→资产'], ['PC版无我→服务路径']);
  assert.equal(first.action, 'created');
  assert.equal(first.memory.saveCount, 1);
  assert.equal(first.memory.useCount, 0, '刚保存的记忆尚未被照做');
  assert.equal(first.memory.steps.length, 3);

  const second = mem.remember(key, '  查看理财通资产  ', ['新步骤A', '新步骤B']);
  assert.equal(second.action, 'updated');
  assert.equal(second.memory.saveCount, 2, '同 goal 再次保存累加 saveCount');
  assert.equal(second.memory.useCount, 0, '再次保存不应计为复用');
  assert.deepEqual(second.memory.steps, ['新步骤A', '新步骤B']);
  assert.deepEqual(second.memory.hints, ['PC版无我→服务路径'], '未传 hints 时保留原 hints');
  assert.equal(mem.list(key).length, 1, 'goal 归一化后应视为同一条');

  const used = mem.markUsed(key, '查看理财通资产');
  assert.equal(used.useCount, 1);
  assert.equal(used.saveCount, 2);
  assert.equal(mem.markUsed(key, '不存在的目标'), null);

  const prompt = mem.buildPromptSection(key);
  assert.match(prompt, /Remembered workflows on this machine/);
  assert.match(prompt, /查看理财通资产/);
  assert.match(prompt, /followed 1 time, saved 2 times/);
  assert.match(prompt, /新步骤A/);
  assert.match(prompt, /mark_workflow_used/);
}));

test('按服务器隔离：不同 connectionId 的记忆互不混用，文件名不含原始 key', () => withTempDir(async (dir) => {
  const mem = new AiMemoryService();
  mem.remember('conn:a', '任务A', ['步骤A']);
  mem.remember('conn:b', '任务B', ['步骤B']);

  assert.equal(mem.list('conn:a').length, 1);
  assert.equal(mem.list('conn:a')[0].goal, '任务A');
  assert.equal(mem.list('conn:b')[0].goal, '任务B');
  assert.doesNotMatch(mem.buildPromptSection('conn:a'), /任务B/);

  const files = fs.readdirSync(path.join(dir, 'ai-memory'));
  assert.equal(files.length, 2);
  for (const f of files) {
    assert.match(f, /^[0-9a-f]{20}\.json$/, '文件名必须是哈希，不能泄露 connectionId');
  }
}));

test('遗忘记忆 / 参数校验 / 空记忆 prompt', () => withTempDir(async () => {
  const mem = new AiMemoryService();
  assert.equal(mem.buildPromptSection('conn:none'), '');

  mem.remember('conn:x', '任务X', ['步骤1'], undefined, 'server-label');
  assert.equal(mem.forget('conn:x', '任务X'), true);
  assert.equal(mem.list('conn:x').length, 0);
  assert.equal(mem.forget('conn:x', '不存在'), false);

  assert.throws(() => mem.remember('', 'g', ['s']), /serverKey/);
  assert.throws(() => mem.remember('conn:y', '', ['s']), /goal/);
  assert.throws(() => mem.remember('conn:y', 'g', []), /steps/);
  assert.throws(() => mem.remember('conn:y', 'g', ['  ', '']), /steps/);
}));

test('持久化：新实例重新加载同一服务器记忆', () => withTempDir(async () => {
  const first = new AiMemoryService();
  first.remember('host:10.0.0.1@admin', '重启服务', ['ssh 登录', 'systemctl restart app'], ['需要 sudo'], 'prod-1');
  first.markUsed('host:10.0.0.1@admin', '重启服务');

  const second = new AiMemoryService();
  const items = second.list('host:10.0.0.1@admin');
  assert.equal(items.length, 1);
  assert.equal(items[0].goal, '重启服务');
  assert.deepEqual(items[0].hints, ['需要 sudo']);
  assert.equal(items[0].saveCount, 1);
  assert.equal(items[0].useCount, 1);
  const prompt = second.buildPromptSection('host:10.0.0.1@admin');
  assert.match(prompt, /Machine: prod-1/);
  assert.ok(prompt.indexOf('Machine: prod-1') < prompt.indexOf('1. Goal'), 'Machine 标签应放在列表之前');
}));

test('兼容旧版文件：只有 useCount 的记录迁移为 saveCount，损坏文件按空记忆处理', () => withTempDir(async (dir) => {
  const mem = new AiMemoryService();
  // 借用一次真实保存拿到哈希文件名
  mem.remember('conn:legacy', '占位', ['x']);
  const file = path.join(dir, 'ai-memory', fs.readdirSync(path.join(dir, 'ai-memory'))[0]);
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    serverKey: 'conn:legacy',
    label: 'legacy-server',
    workflows: [
      { id: 'old1', goal: '旧路径', steps: ['a', 'b'], createdAt: 1, updatedAt: 2, useCount: 3 },
      { id: 'new1', goal: '新路径', steps: ['c'], createdAt: 1, updatedAt: 3, saveCount: 2, useCount: 1 },
      { id: 'bad', goal: 42 },
      { id: 'bad2', goal: '缺步骤' },
    ],
  }), 'utf-8');

  const reloaded = new AiMemoryService();
  const items = reloaded.list('conn:legacy');
  assert.equal(items.length, 2, '非法记录应被过滤');
  const old = items.find((w) => w.id === 'old1');
  assert.equal(old.saveCount, 3, '旧版 useCount 迁移为 saveCount');
  assert.equal(old.useCount, 0);
  const fresh = items.find((w) => w.id === 'new1');
  assert.equal(fresh.saveCount, 2);
  assert.equal(fresh.useCount, 1, '已有 saveCount 的记录保持 useCount');
  assert.match(reloaded.buildPromptSection('conn:legacy'), /Machine: legacy-server/);

  fs.writeFileSync(file, '{ not json', 'utf-8');
  const broken = new AiMemoryService();
  assert.equal(broken.list('conn:legacy').length, 0);
}));

test('容量上限：超过 50 条时淘汰 useCount 最低且最旧的', () => withTempDir(async () => {
  const mem = new AiMemoryService();
  const key = 'conn:evict';
  for (let i = 1; i <= 50; i++) mem.remember(key, `任务${i}`, [`步骤${i}`]);
  // 让第 1 条被照做过，第 2 条从未被照做 → 淘汰时应丢掉第 2 条而不是第 1 条
  mem.markUsed(key, '任务1');
  mem.remember(key, '任务51', ['步骤51']);

  const items = mem.list(key);
  assert.equal(items.length, 50);
  assert.ok(items.some((w) => w.goal === '任务1'), '被使用过的路径应保留');
  assert.ok(!items.some((w) => w.goal === '任务2'), '最旧且未使用的路径应被淘汰');
  assert.ok(items.some((w) => w.goal === '任务51'));
}));

// ---------------------------------------------------------------------------
// 与 AIService 的集成：服务器标识解析（RDP 优先，终端会话回退）与工具注册
// ---------------------------------------------------------------------------
test('AIService 集成：纯终端会话可保存 / 列出 / 标记 / 遗忘记忆，RDP 客户端优先', () => withTempDir(async () => {
  const { AIService } = require('../dist/server/service/ai.service');
  const shellSessions = new Map([
    ['shell-1', { id: 'shell-1', connectionId: 'conn-ssh-1', type: 'ssh', name: 'prod-ssh' }],
    ['local-1', { id: 'local-1', connectionId: 'conn-local', type: 'local', name: '本机' }],
  ]);
  const sshService = { getSession: (sid) => shellSessions.get(sid) };
  const rdpClients = new Map([
    ['ai-rdp', { connectionId: 'conn-rdp-1', name: 'win-desktop', host: '10.0.0.9', username: 'u' }],
  ]);
  let rdpAlive = false;
  const rdpControl = {
    isAlive: () => rdpAlive,
    getClient: (sid) => rdpClients.get(sid),
    call: async () => ({}),
    cancel: () => {},
  };
  const service = new AIService(sshService, undefined, undefined, rdpControl);

  const names = service.toolRegistry.listNames();
  for (const n of ['remember_workflow', 'list_workflows', 'mark_workflow_used', 'forget_workflow']) {
    assert.ok(names.includes(n), `应注册工具 ${n}`);
  }

  const run = (name, args, sessionId) => service.toolRegistry.execute(name, args, { sessionId });

  // 1) 纯 SSH 会话：没有任何 RDP 客户端，必须能识别服务器
  const saved = await run('remember_workflow', { goal: '重启服务', steps: ['systemctl restart app'] }, 'shell-1');
  assert.match(saved, /^Remembered workflow "重启服务"/, 'SSH 会话应能保存记忆');
  const listed = await run('list_workflows', {}, 'shell-1');
  assert.match(listed, /重启服务/);
  const used = await run('mark_workflow_used', { goal: '重启服务' }, 'shell-1');
  assert.match(used, /followed 1 time/);

  // 2) 参数错误不能抛出，应返回 Error 文本
  const bad = await run('remember_workflow', { goal: '', steps: [] }, 'shell-1');
  assert.match(bad, /^Error: /);

  // 3) 本地会话与 SSH 会话按 connectionId 隔离
  assert.equal(await run('list_workflows', {}, 'local-1'), 'No remembered workflows for this machine yet.');

  // 4) RDP 客户端在线时优先用 RDP 的标识，且与 SSH 隔离
  rdpAlive = true;
  assert.equal(await run('list_workflows', {}, 'ai-rdp'), 'No remembered workflows for this machine yet.');
  await run('remember_workflow', { goal: '打开计算器', steps: ['Win 键 → 输入 calc → Enter'] }, 'ai-rdp');
  assert.match(await run('list_workflows', {}, 'ai-rdp'), /打开计算器/);

  // 5) 无法识别服务器时返回错误而非抛出
  assert.match(await run('list_workflows', {}, 'unknown-session'), /^Error: cannot identify/);

  // 6) 遗忘
  assert.equal(await run('forget_workflow', { goalOrId: '打开计算器' }, 'ai-rdp'), 'Workflow forgotten.');
  assert.equal(await run('forget_workflow', { goalOrId: '打开计算器' }, 'ai-rdp'), 'No matching workflow found.');
}));

test('agent-core 长期记忆：upsert / 分层 / 跨连接隔离 / 删除 / MemoryServiceLike', () => withTempDir(async () => {
  const mem = new AiMemoryService();
  const first = mem.saveEntry('conn:a', 'deploy_port', 'app on 8080', 'project_knowledge', 4, { memoryLayer: 'L1', sceneId: 'sc1' });
  assert.equal(first.memoryLayer, 'L1');
  const updated = mem.saveEntry('conn:a', 'deploy_port', 'app on 9090', 'project_knowledge', 5, { memoryLayer: 'L2' });
  assert.equal(updated.id, first.id, '同 key 的 upsert 应保持 id');
  assert.equal(updated.content, 'app on 9090');
  assert.equal(updated.memoryLayer, 'L2');
  assert.equal(updated.importance, 5);
  assert.equal(mem.getAllEntries('conn:a').length, 1);
  assert.equal(mem.getAllEntries('conn:a', 'L1').length, 0);
  assert.equal(mem.getAllEntries('conn:a', 'L2').length, 1);
  assert.equal(mem.getAllEntries('conn:b').length, 0, '不同机器的长期记忆不能混用');
  assert.deepEqual(mem.getKeys('conn:a'), ['deploy_port']);

  const adapter = mem.memoryService('conn:a');
  assert.deepEqual(adapter.getKeys(), ['deploy_port']);
  assert.equal(adapter.getAllEntries('L2').length, 1);
  adapter.save('adapter_key', 'from adapter', 'learned_fact', 3, { memoryLayer: 'L1' });
  assert.equal(mem.getAllEntries('conn:a', 'L1').length, 1);

  assert.equal(mem.deleteEntry('conn:a', 'deploy_port'), true);
  assert.equal(mem.deleteEntry('conn:a', 'deploy_port'), false);
  assert.equal(mem.deleteMemory('conn:a', 'entry', 'adapter_key'), true);
  assert.equal(mem.getAllEntries('conn:a').length, 0);
  assert.equal(mem.listMemories('conn:a').entries.length, 0);
}));

test('agent-core 召回：只注入与当前输入相关的长期记忆', () => withTempDir(async () => {
  const mem = new AiMemoryService();
  mem.saveEntry('conn:r', 'deploy_port', 'The app listens on port 8080 in production', 'project_knowledge', 4);
  mem.saveEntry('conn:r', 'favorite_color', 'User prefers blue', 'user_preference', 3);
  const section = await mem.buildRecallSection('conn:r', 'deploy port');
  assert.match(section, /Long-term Memory/);
  assert.match(section, /deploy_port/);
  assert.doesNotMatch(section, /favorite_color/);
  assert.equal(await mem.buildRecallSection('conn:r', ''), '');
  assert.equal(await mem.buildRecallSection('conn:none', 'deploy port'), '');
}));

test('agent-core 抽取：L1 原子事实按当前连接沉淀，其他机器不受影响', () => withTempDir(async () => {
  const mem = new AiMemoryService();
  const provider = {
    chatStream: async function* () {
      yield { delta: { content: '[{"key":"prod_db_host","content":"Production database host is db.internal","category":"project_knowledge","importance":4}]' } };
    },
  };
  const messages = [
    { role: 'user', content: 'where is the production database?' },
    { role: 'assistant', content: 'It is db.internal.' },
  ];
  const result = await mem.extractAndConsolidate('conn:extract', provider, messages);
  assert.equal(result.l1, 1);
  assert.equal(result.l2, false, '只有 1 条事实不应触发场景聚合');
  const entries = mem.getAllEntries('conn:extract');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].key, 'prod_db_host');
  assert.equal(entries[0].memoryLayer, 'L1');
  assert.equal(entries[0].sourceSessionId, 'conn:extract');
  assert.equal(mem.getAllEntries('conn:other').length, 0);
}));

test('AIService 面板 API：按会话解析机器后列出/删除记忆，并把召回注入提示词', () => withTempDir(async () => {
  const { AIService } = require('../dist/server/service/ai.service');
  const shellSessions = new Map([
    ['shell-1', { id: 'shell-1', connectionId: 'conn-panel', type: 'ssh', name: 'prod' }],
  ]);
  const service = new AIService(
    { getSession: (sid) => shellSessions.get(sid) }, undefined, undefined,
    { isAlive: () => false, call: async () => ({}), cancel: () => {} },
  );
  await service.toolRegistry.execute('remember_workflow', { goal: '查看磁盘', steps: ['df -h'] }, { sessionId: 'shell-1' });
  service.memory.saveEntry('conn:conn-panel', 'deploy_port', 'app on 8080', 'project_knowledge', 4);

  const listed = service.listMemories('shell-1');
  assert.equal(listed.serverKey, 'conn:conn-panel');
  assert.equal(listed.workflows.length, 1);
  assert.equal(listed.entries.length, 1);
  assert.equal(service.deleteMemory('shell-1', 'entry', 'deploy_port'), true);
  assert.equal(service.listMemories('shell-1').entries.length, 0);
  assert.equal(service.deleteMemory('shell-1', 'workflow', listed.workflows[0].id), true);
  assert.equal(service.listMemories('shell-1').workflows.length, 0);
  assert.throws(() => service.listMemories('unknown-session'), /cannot identify/);
}));

test('AIService 集成：无 RDP 的纯终端会话同样注入记忆段，无记忆时不注入', () => withTempDir(async () => {
  const { AIService } = require('../dist/server/service/ai.service');
  const shellSessions = new Map([
    ['shell-1', { id: 'shell-1', connectionId: 'conn-inject', type: 'ssh', name: 'prod-ssh' }],
    ['shell-2', { id: 'shell-2', connectionId: 'conn-empty', type: 'ssh', name: 'dev-ssh' }],
  ]);
  const sshService = {
    getSession: (sid) => shellSessions.get(sid),
    getSystemContext: async () => 'Linux 5.x',
  };
  const rdpControl = { isAlive: () => false, call: async () => ({}), cancel: () => {} };
  const service = new AIService(sshService, undefined, undefined, rdpControl);
  await service.toolRegistry.execute('remember_workflow', { goal: '查看磁盘', steps: ['df -h'] }, { sessionId: 'shell-1' });
  service.memory.saveEntry('conn:conn-inject', 'deploy_port', 'app on 8080', 'project_knowledge', 4);

  const withMemory = await service.buildSystemPromptOverride('shell-1', 'en-US', undefined, 'deploy port');
  assert.match(withMemory, /\[Remembered workflows on this machine\]/, '纯 SSH 会话也应注入记忆');
  assert.match(withMemory, /Goal: 查看磁盘/);
  assert.match(withMemory, /Long-term Memory/, 'agent-core 召回段应注入提示词');
  assert.match(withMemory, /app on 8080/);
  assert.match(withMemory, /Linux 5\.x/);

  const noRecall = await service.buildSystemPromptOverride('shell-1', 'en-US', undefined, 'unrelated question');
  assert.doesNotMatch(noRecall, /Long-term Memory/, '无关输入不应召回记忆');

  const withoutMemory = await service.buildSystemPromptOverride('shell-2');
  assert.doesNotMatch(withoutMemory, /Remembered workflows/, '无记忆的服务器不应注入空段落');
  assert.match(withoutMemory, /Linux 5\.x/);
}));
