import * as cp from 'child_process';
import * as net from 'net';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import * as crypto from 'crypto';
import { t } from './i18n';

/** 连接配置（与后端 connections.json 字段对齐的子集）。 */
export interface AicmdConnection {
  id: string;
  name?: string;
  group?: string;
  tags?: string[];
  type?: 'ssh' | 'local' | 'rdp' | string;
  host?: string;
  port?: string | number;
  username?: string;
}

/** 会话信息（与后端 /api/terminal/getSessions 的返回字段对齐）。 */
export interface AicmdSession {
  sessionId: string;
  connectionId: string;
  type: 'ssh' | 'local';
  name: string;
  createdAt: string;
}

/**
 * 负责在扩展宿主外启动 AICmd 的后端服务（Express + WebSocket）。
 *
 * 设计要点：
 * - 复用项目根目录的 server.js（与生产 / CLI 完全一致），以子进程方式运行，
 *   因此 SSH 终端、AI Agent、审计、监控、批量、文件传输等功能零改动即可使用。
 * - 服务仅在 127.0.0.1 监听，WebView 通过同源 iframe 加载前端 SPA，
 *   无需 token / 跨域处理。
 * - 数据目录默认复用桌面端 / CLI 的 ~/.aicmd，连接等数据与独立运行的 fshell 共享。
 */
export class ServerLauncher {
  private child?: cp.ChildProcess;
  private port = 0;
  private started = false;
  private startPort = 9802;
  private spawnError?: string;
  private lastStderr = '';
  /** 实际成功启动后端的 node 可执行文件（供诊断 / 外部复用） */
  private nodeBin = '';
  // 防止并发调用重复启动：多路 ensureStarted 共享同一次启动过程
  private startPromise?: Promise<string>;
  // 是否为本扩展主动停止（用于区分「意外崩溃」）
  private intentionalStop = false;
  // 每次启动生成的一次性令牌，避免 ping 误判其它进程占用端口
  private launchToken?: string;
  // 后端进程意外退出时回调（用于通知用户并关闭所有面板）
  public onUnexpectedExit?: () => void;
  // 当前后端是否以宿主 Electron 运行时（ELECTRON_RUN_AS_NODE）启动
  private usingHostRuntime = false;
  private readonly dataDir: string;

  constructor(
    private readonly projectRoot: string,
    dataDir?: string,
    private readonly logFn?: (line: string, isErr?: boolean) => void
  ) {
    // 默认复用桌面端 / CLI 的数据目录 ~/.aicmd，连接配置、会话、AI 配置、
    // 审计日志等全部与独立运行的 fshell 共用同一份文件。
    this.dataDir =
      dataDir && dataDir.trim()
        ? dataDir.trim()
        : path.join(os.homedir(), '.aicmd');
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get isStarted(): boolean {
    return this.started;
  }

  /** 扩展实际使用的数据目录。 */
  get dataDirectory(): string {
    return this.dataDir;
  }

  /**
   * 供外部独立进程使用的 node 可执行文件。
   * 优先返回实际启动了后端的那个（已知可用）；否则取候选列表里第一个存在的；
   * 都找不到时回落到 PATH 中的 `node`。
   */
  get nodeBinary(): string {
    const used = this.nodeBin;
    if (used) return used;
    for (const candidate of this.resolveNodeCandidates()) {
      if (candidate !== 'node' && fs.existsSync(candidate)) return candidate;
    }
    return 'node';
  }

  /** 同时写入 OutputChannel（若有）与控制台。 */
  private log(line: string, isErr = false): void {
    if (this.logFn) this.logFn(line, isErr);
    if (isErr) console.error(line);
    else console.log(line);
  }

  /** 启动服务（幂等，且并发安全）。返回服务根地址。 */
  async ensureStarted(startPort = 9802): Promise<string> {
    this.startPort = startPort;
    if (this.started) return this.url;
    if (this.startPromise) return this.startPromise;

    this.startPromise = this.startInternal(startPort);
    try {
      return await this.startPromise;
    } finally {
      // 不论成功失败都清空，便于下次刷新可重试
      this.startPromise = undefined;
    }
  }

  /** 打包态 runtime：后端已被 esbuild 内联为单文件 server.js，不再存在 dist/server/index.js。
   *  由 scripts/prepare-vscode-runtime.mjs 在 runtime/package.json 写入 aicmdBundled 标记。 */
  private isBundledRuntime(): boolean {
    try {
      const pkg = JSON.parse(
        fs.readFileSync(path.join(this.projectRoot, 'package.json'), 'utf8')
      );
      return pkg?.aicmdBundled === true;
    } catch {
      return false;
    }
  }

  /**
   * 用宿主自带的 Electron 运行时（ELECTRON_RUN_AS_NODE=1）重启后端。
   *
   * 背景：macOS 的「本地网络」隐私权限按进程的责任 app 授权。扩展默认用用户机器上的
   * 真实 node（nvm / Homebrew）启动后端，这种裸二进制无法在系统设置里单独授权，
   * 访问局域网设备（RDP / SSH 到同网段主机）会被系统以 EHOSTUNREACH 拒绝。
   * 宿主 app（VSCode / CodeBuddy）本身可以被授权，用它的 Electron 跑后端即可继承授权。
   *
   * 仅在当前不是以宿主运行时启动、且宿主 execPath 可用时才重启；返回是否已重启。
   */
  async restartWithHostRuntime(): Promise<boolean> {
    const hostBin = process.execPath;
    if (!hostBin || !fs.existsSync(hostBin) || this.usingHostRuntime) {
      return false;
    }
    this.log(
      '[aicmd-server] local network blocked by macOS privacy policy, ' +
        'restarting backend with host runtime (ELECTRON_RUN_AS_NODE=1): ' +
        hostBin
    );
    this.stop();
    this.startPromise = this.startInternal(this.startPort, hostBin);
    try {
      await this.startPromise;
      return this.started && this.usingHostRuntime;
    } finally {
      this.startPromise = undefined;
    }
  }

  /** 实际的启动流程（逐个候选尝试）。 */
  private async startInternal(
    startPort: number,
    preferredNodeBin?: string
  ): Promise<string> {
    // 打包态下后端已内联进 server.js，无需（也不存在）dist/server/index.js，跳过该预检
    if (!this.isBundledRuntime()) {
      const distServer = path.join(this.projectRoot, 'dist', 'server', 'index.js');
      if (!fs.existsSync(distServer)) {
        throw new Error(
          t(
            '未找到后端构建产物 dist/server/index.js，请先在本项目根目录执行 `pnpm build-only`（或 pnpm build）。',
            'Backend build dist/server/index.js not found. Run `pnpm build-only` (or `pnpm build`) in the project root first.'
          )
        );
      }
    }
    const serverJs = path.join(this.projectRoot, 'server.js');
    if (!fs.existsSync(serverJs)) {
      throw new Error(t('找不到 server.js：', 'server.js not found: ') + serverJs);
    }
    // 每次启动生成一次性令牌，作为 ping 健康检查的依据，规避端口被其它进程占用时误判
    this.launchToken = crypto.randomBytes(16).toString('hex');
    this.intentionalStop = false;

    // 仅打包态复用已在运行的服务（桌面端 / CLI / 其它 VSCode 窗口）。
    // 源码根目录是调试场景，端口上常残留旧 runtime/server.js 或上一次 F5 的进程；
    // 复用它会让刚修改的后端代码完全不生效（RDP 连不上、只显示 [object Object]）。
    const reused = this.isBundledRuntime() && !preferredNodeBin
      ? await this.findRunningServer(startPort)
      : undefined;
    if (reused !== undefined) {
      this.port = reused;
      this.started = true;
      this.log(`[aicmd-server] reuse existing server at ${this.url}`);
      return this.url;
    }

    // GUI 扩展宿主的 PATH 通常不含 nvm 等用户级 node，逐个候选尝试直到成功
    const errors: string[] = [];
    const candidates = this.resolveNodeCandidates();
    if (preferredNodeBin) candidates.unshift(preferredNodeBin);
    for (const nodeBin of new Set(candidates)) {
      this.port = await this.findAvailablePort(startPort);
      const err = await this.tryStart(nodeBin, serverJs);
      if (!err) {
        this.started = true;
        this.nodeBin = nodeBin;
        this.usingHostRuntime = nodeBin === process.execPath;
        this.log(`[aicmd-server] ready at ${this.url} (node: ${nodeBin})`);
        return this.url;
      }
      errors.push(`${nodeBin} → ${err}`);
      this.stop();
    }
    throw new Error(
      t('AICmd 服务启动失败，已依次尝试: ', 'Failed to start AICmd service. Tried: ') +
        errors.join(' | ')
    );
  }

  /**
   * 解析可用的 node 可执行文件候选列表。
   * 优先复用以宿主（CodeBuddy/VSCode）自带的 Electron 运行时：配合
   * ELECTRON_RUN_AS_NODE=1 直接当纯 Node 运行 server.js，无需依赖用户 PATH
   * 中的 nvm / Homebrew。nvm / Homebrew / 系统 node 作为兜底（其 ABI 与
   * node-pty 更匹配，可作为后备）。
   */
  private resolveNodeCandidates(): string[] {
    const list: string[] = [];
    if (process.env.AICMD_NODE) list.push(process.env.AICMD_NODE);
    // 真实 node 优先。扩展宿主里 process.execPath 是 Electron（Code Helper），
    // 即使带 ELECTRON_RUN_AS_NODE=1 也可能与宿主 IPC / 崩溃上报冲突，导致
    // 恢复默认 Tab 时扩展宿主崩溃；仅在找不到任何 node 时作为兜底。
    try {
      const nvmDir = path.join(os.homedir(), '.nvm', 'versions', 'node');
      const versions = fs.readdirSync(nvmDir).sort().reverse();
      for (const v of versions) list.push(path.join(nvmDir, v, 'bin', 'node'));
    } catch {
      /* 无 nvm */
    }
    list.push('/opt/homebrew/bin/node', '/usr/local/bin/node', 'node');
    if (process.execPath) list.push(process.execPath);
    return [...new Set(list)];
  }

  /** 尝试用指定 node 可执行文件启动服务，成功返回 undefined，失败返回原因。 */
  private async tryStart(
    nodeBin: string,
    serverJs: string
  ): Promise<string | undefined> {
    this.spawnError = undefined;
    this.lastStderr = '';
    // 只把白名单环境变量传给后端子进程。扩展宿主环境里存在 NODE_* / VSCODE_* /
    // ELECTRON_* 等内部变量；恢复 WebView Tab 时子进程若继承这些变量，可能被当成
    // 宿主 fork 进程、加载宿主内部模块，进而让 Extension Host 崩溃。
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: 'production',
      AICMD_DATA_DIR: this.dataDir,
      AICMD_LAUNCH_TOKEN: this.launchToken || ''
    };
    for (const key of [
      'PATH',
      'HOME',
      'TMPDIR',
      'TEMP',
      'TMP',
      'USER',
      'LANG',
      'LC_ALL',
      'SHELL',
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'ALL_PROXY',
      'NO_PROXY',
      'http_proxy',
      'https_proxy',
      'all_proxy',
      'no_proxy',
      'SSL_CERT_FILE',
      'NODE_EXTRA_CA_CERTS',
      // README 声明支持：禁用本地令牌认证（极少数场景需要，默认不传）
      'AICMD_AUTH_DISABLED'
    ]) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    // 仅兜底使用宿主二进制（Electron）时需要；真实 node 会忽略该变量。
    if (nodeBin === process.execPath) env.ELECTRON_RUN_AS_NODE = '1';
    this.child = cp.spawn(
      nodeBin,
      [serverJs, '--port', String(this.port)],
      {
        cwd: this.projectRoot,
        env,
        stdio: ['ignore', 'pipe', 'pipe']
      }
    );

    this.child.stdout?.on('data', (d) => {
      const line = d.toString().trimEnd();
      // 过滤高频的 [WS] 调试噪声（含每次按键），避免 OutputChannel 被打爆
      if (line && !line.startsWith('[WS]')) {
        this.log('[aicmd-server] ' + line);
      }
    });
    this.child.stderr?.on('data', (d) => {
      const line = d.toString().trimEnd();
      if (line) {
        this.lastStderr = line;
        this.log('[aicmd-server] ' + line, true);
      }
    });
    this.child.on('error', (err) => {
      this.spawnError = err.message;
      this.log('[aicmd-server] spawn error: ' + err.message, true);
    });
    this.child.on('exit', (code) => {
      const exited = this.child;
      this.log(`[aicmd-server] exited with code ${code}`, true);
      this.started = false;
      if (!this.spawnError) {
        this.spawnError = t(
          `进程提前退出(code=${code})`,
          `Process exited early (code=${code})`
        );
      }
      // 非主动停止且退出的是当前活动子进程 → 视为意外崩溃
      if (!this.intentionalStop && exited === this.child) {
        this.onUnexpectedExit?.();
      }
    });

    return this.waitForReady(8000);
  }

  /**
   * 检查后端是否报告被 macOS 本地网络权限拦截；若是且当前用的是裸 node，则用宿主
   * Electron 运行时重启后端以继承宿主 app 的授权。应在打开 RDP 面板前调用。
   * 返回是否执行了重启（调用方可据此提示用户稍后重试）。
   */
  async recoverFromLocalNetworkBlock(): Promise<boolean> {
    if (this.usingHostRuntime || !this.started) return false;
    let blocked = false;
    try {
      const res = await new Promise<http.IncomingMessage | undefined>((resolve) => {
        const req = http.get(
          `http://127.0.0.1:${this.port}/health${this.launchToken ? `?token=${this.launchToken}` : ''}`,
          (r) => resolve(r)
        );
        req.on('error', () => resolve(undefined));
        req.setTimeout(1000, () => { req.destroy(); resolve(undefined); });
      });
      if (!res) return false;
      let data = '';
      res.on('data', (c) => (data += c));
      await new Promise<void>((resolve) => res.on('end', resolve));
      try { blocked = JSON.parse(data)?.localNetworkBlocked === true; } catch { /* ignore */ }
    } catch {
      return false;
    }
    if (!blocked) return false;
    return this.restartWithHostRuntime();
  }

  /** 轮询直到服务可响应；失败返回错误描述（不抛异常）。 */
  private async waitForReady(timeoutMs: number): Promise<string | undefined> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.ping()) return undefined;
      if (this.spawnError) {
        return t('无法启动进程: ', 'Failed to start process: ') + this.spawnError;
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    this.stop();
    return (
      t('启动超时', 'Startup timed out') +
      (this.lastStderr ? t('，最后输出: ', ', last output: ') + this.lastStderr : '')
    );
  }

  private ping(): Promise<boolean> {
    return new Promise((resolve) => {
      const token = this.launchToken ? `?token=${this.launchToken}` : '';
      const req = http.get(
        `http://127.0.0.1:${this.port}/health${token}`,
        (res) => {
          res.resume();
          resolve(res.statusCode === 200);
        }
      );
      req.on('error', () => resolve(false));
      req.setTimeout(1000, () => {
        req.destroy();
        resolve(false);
      });
    });
  }

  /** 探测某端口上的服务是否健康（不带 token，用于发现已存在的服务）。 */
  private probeHealth(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const req = http.get(`http://127.0.0.1:${port}/health`, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          if (res.statusCode !== 200) return resolve(false);
          try {
            resolve(JSON.parse(data)?.ok === true);
          } catch {
            resolve(false);
          }
        });
      });
      req.on('error', () => resolve(false));
      req.setTimeout(800, () => {
        req.destroy();
        resolve(false);
      });
    });
  }

  /** 在候选端口范围内寻找一个已在运行且健康的服务，返回其端口；无则 undefined。 */
  private async findRunningServer(start: number): Promise<number | undefined> {
    for (let p = start; p < start + 200; p++) {
      if (await this.probeHealth(p)) return p;
    }
    return undefined;
  }

  private async findAvailablePort(start: number): Promise<number> {
    for (let p = start; p < start + 200; p++) {
      if (await this.isPortFree(p)) return p;
    }
    throw new Error(t('找不到可用端口', 'No available port found'));
  }

  private isPortFree(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const s = net.createServer();
      s.once('error', () => resolve(false));
      s.once('listening', () => s.close(() => resolve(true)));
      s.listen(port, '127.0.0.1');
    });
  }

  /**
   * 读取连接列表（与桌面端 / CLI 共用同一 connections.json）。
   * 会自动确保后端已启动。返回解密后的连接数组。
   */
  async getConnections(): Promise<AicmdConnection[]> {
    await this.ensureStarted(this.startPort);
    const body = await this.api('/api/connection/getConnections', {});
    const list = Array.isArray(body) ? body : (body?.data ?? []);
    return list as AicmdConnection[];
  }

  /** 删除连接（与桌面端 / CLI 共用同一后端 API）。 */
  async deleteConnection(id: string): Promise<void> {
    await this.ensureStarted(this.startPort);
    await this.api('/api/connection/deleteConnection', { id });
  }

  /** 获取后端会话列表（含面板已关闭但进程仍在运行的会话）。 */
  async getSessions(): Promise<AicmdSession[]> {
    const body = await this.api('/api/terminal/getSessions', {});
    return (Array.isArray(body) ? body : (body?.data ?? [])) as AicmdSession[];
  }

  /** 重命名会话（同时更新后端持久化的元数据）。 */
  async renameSession(sessionId: string, name: string): Promise<void> {
    await this.api('/api/terminal/renameSession', { sessionId, name });
  }

  /**
   * 关闭所有会话。后端 closeAllSessions 只终止进程，元数据要等定时清理才消失，
   * 因此随后按本次列出的 id 逐个 deleteSession，让会话列表立即清空。
   */
  async closeAllSessions(sessionIds: string[] = []): Promise<void> {
    await this.api('/api/terminal/closeAllSessions', {});
    for (const id of sessionIds) {
      try {
        await this.api('/api/terminal/deleteSession', { sessionId: id });
      } catch {
        // 单个元数据清理失败不影响已经完成的关闭动作
      }
    }
  }

  /** 内部 POST 请求封装（自动确保服务已启动，带超时与业务码校验）。 */
  api(pathname: string, body: any): Promise<any> {
    return this.ensureStarted(this.startPort).then(() => new Promise((resolve, reject) => {
      const payload = JSON.stringify(body || {});
      const req = http.request(
        {
          host: '127.0.0.1',
          port: this.port,
          path: pathname,
          method: 'POST',
          timeout: 15000,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload)
          }
        },
        (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => {
            try {
              if (res.statusCode !== 200) {
                return reject(new Error(`HTTP ${res.statusCode}`));
              }
              const json = JSON.parse(data);
              // 后端出错时返回 { ret: 500, msg }，必须显式抛出，否则删除等操作会被误判为成功
              if (json && json.ret !== undefined && json.ret !== 0) {
                return reject(
                  new Error(json.msg || t(`AICmd 服务错误(${json.ret})`, `AICmd service error (${json.ret})`))
                );
              }
              resolve(json?.data !== undefined ? json.data : json);
            } catch (e) {
              reject(e);
            }
          });
        }
      );
      req.on('timeout', () => req.destroy(new Error(t('请求超时', 'Request timed out'))));
      req.on('error', reject);
      req.write(payload);
      req.end();
    }));
  }

  /** 通过 SFTP / 本地文件 API 读取远程文件内容。 */
  async downloadFile(sessionId: string, remotePath: string): Promise<Buffer> {
    await this.ensureStarted(this.startPort);
    const query = `sessionId=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(remotePath)}`;
    return new Promise<Buffer>((resolve, reject) => {
      const req = http.get(
        {
          host: '127.0.0.1',
          port: this.port,
          path: `/api/file/download?${query}`,
          timeout: 60000
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
          res.on('end', () => {
            if (res.statusCode !== 200) {
              const text = Buffer.concat(chunks).toString('utf8');
              let message = text;
              try {
                const json = JSON.parse(text);
                message = json.error || json.msg || message;
              } catch { /* ignore */ }
              return reject(new Error(message || `HTTP ${res.statusCode}`));
            }
            resolve(Buffer.concat(chunks));
          });
        }
      );
      req.on('timeout', () => req.destroy(new Error(t('下载远程文件超时', 'Remote file download timed out'))));
      req.on('error', reject);
    });
  }

  /** 通过已有的 HTTP 上传端点写入远程文件（支持绝对路径）。 */
  async uploadFile(sessionId: string, remotePath: string, content: Buffer): Promise<void> {
    await this.ensureStarted(this.startPort);
    return new Promise<void>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: this.port,
          path: '/api/file-upload',
          method: 'POST',
          timeout: 120000,
          headers: {
            'X-Session-Id': sessionId,
            'X-File-Name': remotePath,
            'Content-Type': 'application/octet-stream',
            'Content-Length': content.length
          }
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let json: any = {};
            try { json = JSON.parse(text); } catch { /* ignore */ }
            if (res.statusCode !== 200 || json.success === false || (json.ret !== undefined && json.ret !== 0)) {
              return reject(new Error(json.error || json.msg || `HTTP ${res.statusCode}`));
            }
            resolve();
          });
        }
      );
      req.on('timeout', () => req.destroy(new Error(t('上传远程文件超时', 'Remote file upload timed out'))));
      req.on('error', reject);
      req.end(content);
    });
  }

  /** 关闭子进程。 */
  stop(): void {
    this.intentionalStop = true;
    if (this.child) {
      try {
        this.child.kill('SIGTERM');
      } catch {
        /* ignore */
      }
      this.child = undefined;
    }
    this.started = false;
    this.startPromise = undefined;
  }
}
