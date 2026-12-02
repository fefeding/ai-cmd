/**
 * 连接代理配置
 * - direct：直连，不使用代理
 * - system：系统代理（读取 HTTP_PROXY / HTTPS_PROXY / ALL_PROXY，遵循 NO_PROXY）
 * - custom：自定义 HTTP / HTTPS / SOCKS4 / SOCKS5 代理
 */
export interface ConnectionProxy {
  mode: 'direct' | 'system' | 'custom';
  type: 'http' | 'https' | 'socks4' | 'socks5';
  host?: string;
  port?: number;
  username?: string;
  /** 代理密码（加密存储） */
  password?: string;
}

/**
 * SSH 端口转发规则
 * - local：本地端口 → 远端目标（ssh -L，常用于访问远程数据库 / 内网服务）
 * - remote：远端端口 → 本地目标（ssh -R）
 */
export interface PortForwardRule {
  /** 规则 ID */
  id: string;
  /** 规则名称（可选） */
  name?: string;
  /** 转发方向 */
  direction: 'local' | 'remote';
  /** 监听地址（local: 本地监听；remote: 远端监听），默认 127.0.0.1 */
  listenHost: string;
  /** 监听端口 */
  listenPort: number;
  /** 目标地址（local: 相对 SSH 服务器；remote: 相对本机），默认 127.0.0.1 */
  targetHost: string;
  /** 目标端口 */
  targetPort: number;
  /** 会话建立后是否自动启动，默认 true */
  autoStart?: boolean;
  /** 是否启用 */
  enabled?: boolean;
}

/**
 * 连接配置实体
 * 实际数据保存在本地 JSON 文件中（~/.aicmd/connections.json）
 */
export class ConnectionEntity {
  /** 连接 ID */
  id!: string;

  /** 连接名称 */
  name!: string;

  /** 侧栏分组名（空表示未分组） */
  group?: string;

  /** 侧栏标签，用于搜索与分类 */
  tags?: string[];

  /** 连接类型：ssh / local（本地 shell）/ rdp（Windows 远程桌面）/ local-desktop / adb（Android 设备） */
  type: 'ssh' | 'local' | 'rdp' | 'local-desktop' | 'adb' = 'ssh';

  /**
   * 目标平台提示（用于 Windows/macOS 远程主机的正确处理）。
   * - 'auto'（默认）：连接后自动探测（通过 exec 通道运行 uname 判断）
   * - 'linux'：Linux（默认 shell 为 bash/sh，CWD 走 /proc）
   * - 'macos'：macOS（默认 shell 为 zsh/bash，CWD 走 lsof）
   * - 'windows'：Windows（默认 shell 为 PowerShell，CWD 走注入式探测）
   */
  platform?: 'auto' | 'linux' | 'macos' | 'windows';

  /** 主机地址 */
  host!: string;

  /** SSH 端口，默认 22 */
  port: number = 22;

  /** 用户名 */
  username!: string;

  /** 认证方式：password（密码）、privateKey（私钥）、auto（自动使用本机密钥） */
  authType: 'password' | 'privateKey' | 'auto' = 'auto';

  /** 密码（加密存储） */
  password?: string;

  /** 私钥内容 */
  privateKey?: string;

  /** 私钥密码 */
  passphrase?: string;

  /** 本地 shell 路径（仅 type='local' 时使用） */
  shell?: string;

  /** 连接后自动执行的脚本（如跳板机跳转命令） */
  startupScript?: string;

  /** 是否启用 SSH Agent 转发（用于跳板机密钥认证） */
  forwardAgent?: boolean;

  /** SSH 端口转发规则（本地隧道 / 远程转发） */
  portForwards?: PortForwardRule[];

  /** 终端配置 */
  terminal: {
    cols: number;
    rows: number;
    fontSize: number;
    fontFamily: string;
    theme: string;
    cursorStyle: 'block' | 'underline' | 'bar';
  } = {
    cols: 80,
    rows: 24,
    fontSize: 14,
    fontFamily: 'Menlo, Monaco, "Courier New", monospace',
    theme: 'dark',
    cursorStyle: 'block',
  };

  /** 网络代理配置（SSH / RDP 均支持） */
  proxy?: ConnectionProxy;

  /** 扩展选项（keepalive 间隔等） */
  options: Record<string, any> = {};

  /** 是否启用 */
  enabled: boolean = true;

  /** 创建时间 */
  createdAt: Date = new Date();

  /** 更新时间 */
  updatedAt: Date = new Date();
}
