/**
 * ConnectionService.normalizePrivateKey 回归测试
 *
 * 验证私钥格式规范化的核心契约：
 * - ssh2 原生支持的格式（OpenSSH / PKCS#1 / EC SEC1）原样返回，不调用 parseKey 预检
 *   （避免加密 OpenSSH 密钥被重复执行 bcrypt KDF）
 * - ssh2 不支持的 PKCS#8 转换为 ssh2 可解析的格式（RSA -> PKCS#1, EC -> SEC1）
 * - 加密 PKCS#8 使用 passphrase，错误口令抛出明确错误
 * - ed25519 PKCS#8 抛出明确错误而非静默失败
 *
 * 运行: npm test
 */
const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const { parseKey } = require('ssh2').utils;
const { ConnectionService } = require('../dist/server/service/connection.service.js');

const service = new ConnectionService();
let tmpDir;

/** 收集 normalizePrivateKey 写入的日志 */
function normalize(key, passphrase) {
  const logs = [];
  const result = service.normalizePrivateKey(key, passphrase, (m) => logs.push(m));
  return { result, logs };
}

/** 断言 ssh2 能以给定口令解析该密钥 */
function assertParsable(key, passphrase, message) {
  const parsed = parseKey(key, passphrase);
  assert.ok(!(parsed instanceof Error), `${message}: ${parsed.message}`);
}

function createPKCS8(type, passphrase) {
  const { privateKey } = crypto.generateKeyPairSync(type,
    type === 'rsa' ? { modulusLength: 2048 } : type === 'ec' ? { namedCurve: 'P-256' } : {}
  );
  return privateKey.export(passphrase
    ? { type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase }
    : { type: 'pkcs8', format: 'pem' }
  ).toString();
}

function createOpenSSH(type, passphrase) {
  const keyPath = path.join(tmpDir, `key-${type}-${passphrase ? 'enc' : 'plain'}`);
  const args = ['-q', '-t', type, '-N', passphrase || '', '-f', keyPath];
  if (type === 'rsa') args.splice(3, 0, '-b', '2048');
  execFileSync('ssh-keygen', args, { stdio: 'pipe' });
  return fs.readFileSync(keyPath, 'utf8');
}

describe('normalizePrivateKey', () => {
  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fshell-key-test-'));
  });

  it('OpenSSH RSA 未加密：原样返回，ssh2 可解析', () => {
    const key = createOpenSSH('rsa');
    const { result } = normalize(key);
    assert.equal(result, key);
    assertParsable(result, undefined, 'OpenSSH RSA');
  });

  it('OpenSSH RSA 加密：原样返回且不误报格式问题', () => {
    const key = createOpenSSH('rsa', 'secret');
    const { result, logs } = normalize(key, 'secret');
    assert.equal(result, key);
    assert.ok(!logs.some((m) => m.includes('无法直接解析')), `不该尝试转换: ${logs.join(' / ')}`);
    assertParsable(result, 'secret', 'OpenSSH RSA encrypted');
  });

  it('OpenSSH ed25519：原样返回，ssh2 可解析', () => {
    const key = createOpenSSH('ed25519');
    const { result } = normalize(key);
    assert.equal(result, key);
    assertParsable(result, undefined, 'OpenSSH ed25519');
  });

  it('PKCS#1 RSA：原样返回', () => {
    const p8 = createPKCS8('rsa');
    const keyObject = crypto.createPrivateKey(p8);
    const key = keyObject.export({ type: 'pkcs1', format: 'pem' }).toString();
    const { result } = normalize(key);
    assert.equal(result, key);
    assertParsable(result, undefined, 'PKCS#1 RSA');
  });

  it('PKCS#8 RSA 未加密：转换为 PKCS#1 且 ssh2 可解析', () => {
    const key = createPKCS8('rsa');
    const { result, logs } = normalize(key);
    assert.match(result, /BEGIN RSA PRIVATE KEY/);
    assert.ok(logs.some((m) => m.includes('PKCS#1')), `日志应说明转换: ${logs.join(' / ')}`);
    assertParsable(result, undefined, 'PKCS#8 RSA -> PKCS#1');
  });

  it('PKCS#8 RSA 加密：使用 passphrase 转换为 PKCS#1', () => {
    const key = createPKCS8('rsa', 'secret');
    const { result } = normalize(key, 'secret');
    assert.match(result, /BEGIN RSA PRIVATE KEY/);
    assertParsable(result, undefined, 'PKCS#8 RSA encrypted -> PKCS#1');
  });

  it('PKCS#8 RSA 加密但口令错误：抛出明确错误', () => {
    const key = createPKCS8('rsa', 'correct');
    assert.throws(() => normalize(key, 'wrong'), /无法解析私钥/);
  });

  it('PKCS#8 EC：转换为 SEC1 且 ssh2 可解析', () => {
    const key = createPKCS8('ec');
    const { result, logs } = normalize(key);
    assert.match(result, /BEGIN EC PRIVATE KEY/);
    assert.ok(logs.some((m) => m.includes('SEC1')), `日志应说明转换: ${logs.join(' / ')}`);
    assertParsable(result, undefined, 'PKCS#8 EC -> SEC1');
  });

  it('PKCS#8 ed25519：抛出明确错误而非静默失败', () => {
    const key = createPKCS8('ed25519');
    assert.throws(() => normalize(key), /ed25519.*OpenSSH/);
  });

  it('非 PKCS#8 且无法解析的内容：原样返回（交由 ssh2 最终报错）', () => {
    const garbage = '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----';
    const { result } = normalize(garbage);
    assert.equal(result, garbage);
  });
});
