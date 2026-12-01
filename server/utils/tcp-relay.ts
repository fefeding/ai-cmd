/**
 * macOS 本地网络权限（LNP）拦截时使用的 TCP 中转。
 *
 * Node 后端进程若未获「本地网络」授权，无法直连同网段主机（EHOSTUNREACH），
 * 而系统自带的 python3 不受该限制。本模块在 127.0.0.1 上拉起一个 Python
 * 中转进程，Node 只连 loopback，由 Python 把原始字节转发到真正的 RDP 主机。
 * 中转不做任何协议解析，X.224 / TLS 仍由 Node 侧完成。
 *
 * Python 脚本以内联字符串方式提供给 `python3 -c`，这样不需要构建步骤复制
 * 额外的 .py 文件（tsc 只编译 .ts），Electron / VSCode runtime 打包也不会漏文件。
 */
import * as cp from 'child_process';
import * as net from 'net';

/** 等待 Python 进程报告 READY 的最长时间 */
const READY_TIMEOUT_MS = 5000;

const RELAY_PY = `
import os, signal, socket, sys, threading

def pipe(src, dst):
    try:
        while True:
            data = src.recv(65536)
            if not data: break
            dst.sendall(data)
    except Exception:
        pass
    finally:
        for sock in (src, dst):
            try: sock.shutdown(socket.SHUT_RDWR)
            except Exception: pass

target_host, target_port, listen_port = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(('127.0.0.1', listen_port))
srv.listen(8)
print('READY %d' % srv.getsockname()[1], flush=True)

def stop(*_):
    try: srv.close()
    except Exception: pass
    os._exit(0)

signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
while True:
    try: client, _ = srv.accept()
    except OSError: break
    try:
        upstream = socket.create_connection((target_host, target_port), timeout=10)
        upstream.settimeout(None)
        threading.Thread(target=pipe, args=(client, upstream), daemon=True).start()
        threading.Thread(target=pipe, args=(upstream, client), daemon=True).start()
    except Exception as exc:
        print('UPSTREAM_FAIL %r' % (exc,), flush=True)
        try: client.close()
        except Exception: pass
`;

export interface TcpRelay {
  host: string;
  port: number;
  close: () => void;
}

/**
 * 是否应启用该后备通道：仅 macOS（LNP 是该平台特性）、可通过 AICMD_LNP_RELAY=0
 * 显式关闭，且宿主必须真的有可执行的 Python（否则直接走系统授权提示）。
 */
export function isLnpRelayEnabled(): boolean {
  return process.platform === 'darwin'
    && process.env.AICMD_LNP_RELAY !== '0'
    && resolvePythonBin() !== null;
}

/** 探测候选 Python 可执行文件；显式配置 AICMD_LNP_RELAY_PYTHON 可覆盖 */
function pythonCandidates(): string[] {
  const configured = process.env.AICMD_LNP_RELAY_PYTHON;
  const common = [
    'python3', 'python',
    '/usr/bin/python3',           // macOS CLT
    '/opt/homebrew/bin/python3',  // Apple Silicon Homebrew
    '/usr/local/bin/python3',     // Intel Homebrew / python.org
  ];
  return [...new Set(configured ? [configured, ...common] : common)];
}

let cachedPythonBin: string | null | undefined;
/** 找一个真的能执行标准库代码的 Python（GUI 宿主 PATH 常不含 Homebrew；未装 CLT 时也没有 /usr/bin/python3） */
export function resolvePythonBin(): string | null {
  if (cachedPythonBin !== undefined) return cachedPythonBin;
  for (const candidate of pythonCandidates()) {
    try {
      // `-c pass` 比 --version 更可靠：某些 shim（App Store 占位符）能打印版本号但无法真正执行脚本
      const result = cp.spawnSync(candidate, ['-c', 'pass'], {
        stdio: 'ignore', timeout: 3000,
      });
      if (result.status === 0) {
        cachedPythonBin = candidate;
        return candidate;
      }
    } catch {
      /* 不存在或不可执行，试下一个 */
    }
  }
  cachedPythonBin = null;
  return null;
}

/**
 * 启动一个到 targetHost:targetPort 的本地 TCP 中转。
 * 宿主没有可用的 Python 时抛错，调用方应降级为原有的授权提示。
 */
export async function startTcpRelay(
  targetHost: string,
  targetPort: number,
  log: (msg: string) => void,
): Promise<TcpRelay> {
  const pythonBin = resolvePythonBin();
  if (!pythonBin) {
    throw new Error(
      '宿主环境未找到可用的 Python（已尝试 python3 / python 及常见安装路径）。' +
      '可安装 Xcode Command Line Tools 或设置 AICMD_LNP_RELAY_PYTHON 指定解释器路径；' +
      '也可设置 AICMD_LNP_RELAY=0 关闭中转并改用系统「本地网络」授权。'
    );
  }
  if (!net.isIP(targetHost)) {
    // 域名由 Python 侧解析（mDNS / .local 同样可用），无需 Node 参与
    log(`[LNP-Relay] 目标为域名 ${targetHost}，由中转进程解析`);
  }
  const child = cp.spawn(pythonBin, ['-c', RELAY_PY, targetHost, String(targetPort), '0'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let stderr = '';
  child.stdout?.on('data', (chunk) => (output += chunk.toString()));
  child.stderr?.on('data', (chunk) => (stderr += chunk.toString()));

  const port = await new Promise<number>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => { if (!settled) { settled = true; fn(); } };
    const timer = setTimeout(
      () => finish(() => reject(new Error(`TCP 中转启动超时: ${stderr || output || '无输出'}`))),
      READY_TIMEOUT_MS,
    );
    const onData = () => {
      const match = output.match(/READY (\d+)/);
      if (match) {
        finish(() => { clearTimeout(timer); resolve(Number(match[1])); });
      } else if (/UPSTREAM_FAIL|Traceback|USAGE/.test(output + stderr)) {
        finish(() => { clearTimeout(timer); reject(new Error(`TCP 中转启动失败: ${(output + stderr).trim()}`)); });
      }
    };
    child.stdout?.on('data', onData);
    child.once('error', (err) => {
      finish(() => { clearTimeout(timer); reject(new Error(`无法启动 python3 中转（${pythonBin}）: ${err.message}`)); });
    });
    child.once('exit', (code) => {
      finish(() => { clearTimeout(timer); reject(new Error(`python3 中转提前退出(code=${code}): ${stderr.trim()}`)); });
    });
  });

  log(`[LNP-Relay] 本地中转就绪 127.0.0.1:${port} -> ${targetHost}:${targetPort}`);
  return {
    host: '127.0.0.1',
    port,
    close: () => {
      if (!child.killed) {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
      }
    },
  };
}
