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

test('记忆保存 / 去重更新 / 使用次数累加', () => withTempDir(async () => {
  const mem = new AiMemoryService();
  const key = 'conn:server-1';

  const first = mem.remember(key, '查看理财通资产', ['搜索框输入理财通', '点公众号→买理财→进入理财通', '我的→资产'], ['PC版无我→服务路径']);
  assert.equal(first.action, 'created');
  assert.equal(first.memory.useCount, 1);
  assert.equal(first.memory.steps.length, 3);

  const second = mem.remember(key, '  查看理财通资产  ', ['新步骤A', '新步骤B']);
  assert.equal(second.action, 'updated');
  assert.equal(second.memory.useCount, 2);
  assert.deepEqual(second.memory.steps, ['新步骤A', '新步骤B']);
  assert.equal(mem.list(key).length, 1, 'goal 归一化后应视为同一条');

  const prompt = mem.buildPromptSection(key);
  assert.match(prompt, /Remembered workflows on this machine/);
  assert.match(prompt, /查看理财通资产/);
  assert.match(prompt, /used 2 times/);
  assert.match(prompt, /新步骤A/);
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
}));

test('持久化：新实例重新加载同一服务器记忆', () => withTempDir(async () => {
  const first = new AiMemoryService();
  first.remember('host:10.0.0.1@admin', '重启服务', ['ssh 登录', 'systemctl restart app'], ['需要 sudo'], 'prod-1');

  const second = new AiMemoryService();
  const items = second.list('host:10.0.0.1@admin');
  assert.equal(items.length, 1);
  assert.equal(items[0].goal, '重启服务');
  assert.deepEqual(items[0].hints, ['需要 sudo']);
  assert.match(second.buildPromptSection('host:10.0.0.1@admin'), /Machine: prod-1/);
}));
