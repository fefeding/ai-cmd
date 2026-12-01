import * as net from 'net';
import * as tls from 'tls';
import { EventEmitter } from 'events';
import type { WebSocket } from 'ws';
import { ConnectionService } from './connection.service';
import {
  connectWithProxy, describeSocketError, errnoToWsa, isDnsResolutionError,
  isTransientConnectError, looksLikeMacLocalNetworkBlock, MAC_LOCAL_NETWORK_HINT,
  resolveProxy, SocketPhaseError,
} from '../utils/proxy';
import { isLnpRelayEnabled, startTcpRelay, type TcpRelay } from '../utils/tcp-relay';

/**
 * RDCleanPath WebSocket 代理。
 *
 * IronRDP-WASM 在浏览器里跑完整 RDP 协议栈，但浏览器无法直连任意 TCP:3389，
 * 因此通过一个 WebSocket 字节管道连到本机服务端，由本服务把字节转成到目标
 * Windows RDP 服务器的 TLS 连接。这不是纯 TCP 转发，而是 RDCleanPath 协议：
 *
 *   1) WASM 客户端发第一条二进制消息 = RDCleanPath Request (ASN.1 DER)
 *      含 [2] destination、[6] x224_connection_pdu（X.224 Connection Request）
 *   2) 服务端解析 destination、连目标 TCP:3389、发 X.224、收 X.224 Confirm
 *   3) 在同一 socket 上做 TLS 握手（RDP 服务器普遍自签名，rejectUnauthorized:false），
 *      提取服务端证书链
 *   4) 回 RDCleanPath Response（DER，含 x224 confirm + 证书链）
 *   5) 之后 WebSocket <-> TLS 双向原始字节转发
 *
 * 安全：destination 一律以连接配置里的 host/port 为准，忽略客户端声明的地址，
 * 避免被当作内网任意 host 的 SSRF 跳板。
 *
 * 协议参考：https://github.com/electerm/ironrdp-wasm/blob/HEAD/example/lib/rdp-proxy.js
 */

const VERSION_1 = 3390; // 3389 + 1

// Windows 默认自签名 RDP 证书的 KeyUsage 可能不含 digitalSignature，新版本
// BoringSSL 会据此拒绝握手（KEY_USAGE_BIT_INCORRECT）。仅在命中该错误时才
// 尝试受限套件，避免被主动攻击者随意触发降级。
const RDP_TLS_FALLBACKS: tls.ConnectionOptions[] = [
  // 证书只有 keyEncipherment 时用静态 RSA（无前向保密）
  {
    minVersion: 'TLSv1.2',
    maxVersion: 'TLSv1.2',
    ciphers: 'AES256-GCM-SHA384:AES128-GCM-SHA256:AES256-SHA256:AES128-SHA256:AES256-SHA:AES128-SHA',
  },
  // 证书只有 digitalSignature 时改用 ECDHE
  {
    minVersion: 'TLSv1.2',
    maxVersion: 'TLSv1.2',
    ciphers: 'ECDHE-RSA-AES256-GCM-SHA384:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-SHA384:ECDHE-RSA-AES128-SHA256:ECDHE-RSA-AES256-SHA:ECDHE-RSA-AES128-SHA',
  },
];

const TAG_SEQUENCE = 0x30;
const TAG_INTEGER = 0x02;
const TAG_OCTET_STRING = 0x04;
const TAG_UTF8STRING = 0x0c;
const TAG_CTX = (n: number) => 0xa0 + n;

function derEncodeLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  let temp = length;
  while (temp > 0) {
    bytes.unshift(temp & 0xff);
    temp >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derWrap(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derEncodeLength(content.length), content]);
}

function derEncodeInteger(value: number): Buffer {
  if (value === 0) return derWrap(TAG_INTEGER, Buffer.from([0]));
  const bytes: number[] = [];
  let temp = value;
  while (temp > 0) {
    bytes.unshift(temp & 0xff);
    temp >>= 8;
  }
  if (bytes[0] & 0x80) bytes.unshift(0);
  return derWrap(TAG_INTEGER, Buffer.from(bytes));
}

function derEncodeUtf8String(str: string): Buffer {
  return derWrap(TAG_UTF8STRING, Buffer.from(str, 'utf-8'));
}

function derEncodeOctetString(buf: Buffer): Buffer {
  return derWrap(TAG_OCTET_STRING, buf);
}

function derWrapContext(tagNum: number, content: Buffer): Buffer {
  return derWrap(TAG_CTX(tagNum), content);
}

function derDecodeLength(buf: Buffer, offset: number): { length: number; bytesRead: number } {
  const first = buf[offset];
  if (first === undefined) throw new Error('RDCleanPath: DER 长度字段截断');
  if (first < 0x80) return { length: first, bytesRead: 1 };
  const numBytes = first & 0x7f;
  // 长度字节数非法或越界时直接拒绝，避免构造出 NaN 长度让解析循环异常
  if (numBytes === 0 || numBytes > 8 || offset + 1 + numBytes > buf.length) {
    throw new Error('RDCleanPath: DER 长度字段非法');
  }
  let length = 0;
  for (let i = 0; i < numBytes; i++) length = (length << 8) | buf[offset + 1 + i];
  return { length, bytesRead: 1 + numBytes };
}

function derDecodeTLV(buf: Buffer, offset: number): { tag: number; value: Buffer; totalLength: number } {
  const tag = buf[offset];
  if (tag === undefined) throw new Error('RDCleanPath: DER 标签截断');
  const { length, bytesRead } = derDecodeLength(buf, offset + 1);
  const headerLen = 1 + bytesRead;
  if (offset + headerLen + length > buf.length) throw new Error('RDCleanPath: DER 值截断');
  return {
    tag,
    value: buf.slice(offset + headerLen, offset + headerLen + length),
    totalLength: headerLen + length,
  };
}

function derDecodeInteger(buf: Buffer): number {
  let val = 0;
  for (let i = 0; i < buf.length; i++) val = (val << 8) | buf[i];
  return val;
}

function derDecodeChildren(buf: Buffer): Array<{ tag: number; value: Buffer; totalLength: number }> {
  const children: Array<{ tag: number; value: Buffer; totalLength: number }> = [];
  let offset = 0;
  while (offset < buf.length) {
    const tlv = derDecodeTLV(buf, offset);
    children.push(tlv);
    offset += tlv.totalLength;
  }
  return children;
}

interface RDCleanPathRequest {
  destination: string;
  x224ConnectionRequest: Buffer;
}

function parseRDCleanPathRequest(data: Buffer): RDCleanPathRequest {
  const outer = derDecodeTLV(data, 0);
  if (outer.tag !== TAG_SEQUENCE) throw new Error(`RDCleanPath: expected SEQUENCE, got 0x${outer.tag.toString(16)}`);

  let version: number | null = null;
  let destination: string | null = null;
  let x224ConnectionRequest: Buffer | null = null;

  for (const child of derDecodeChildren(outer.value)) {
    const ctxTag = child.tag & 0x1f;
    switch (ctxTag) {
      case 0:
        version = derDecodeInteger(derDecodeTLV(child.value, 0).value);
        break;
      case 2:
        destination = derDecodeTLV(child.value, 0).value.toString('utf-8');
        break;
      case 6:
        x224ConnectionRequest = derDecodeTLV(child.value, 0).value;
        break;
      default:
        break;
    }
  }

  if (version !== VERSION_1) throw new Error(`RDCleanPath: unsupported version ${version}`);
  if (!destination) throw new Error('RDCleanPath: missing destination');
  if (!x224ConnectionRequest || x224ConnectionRequest.length === 0) {
    throw new Error('RDCleanPath: missing x224_connection_pdu');
  }
  return { destination, x224ConnectionRequest };
}

function buildRDCleanPathResponse(serverAddr: string, x224Response: Buffer, certChain: Buffer[]): Buffer {
  const parts: Buffer[] = [
    derWrapContext(0, derEncodeInteger(VERSION_1)),
    derWrapContext(6, derEncodeOctetString(x224Response)),
  ];
  const certSeq = derWrap(TAG_SEQUENCE, Buffer.concat(certChain.map((c) => derEncodeOctetString(c))));
  parts.push(derWrapContext(7, certSeq));
  parts.push(derWrapContext(9, derEncodeUtf8String(serverAddr)));
  return derWrap(TAG_SEQUENCE, Buffer.concat(parts));
}

/**
 * RDCleanPath 标准原因码（ironrdp-rdcleanpath）：1 通用错误、103 目标不可达、
 * 104 目标域名解析失败、105 代理到目标的 TLS 握手失败。旧客户端不认识的码
 * 一律按通用错误处理，不影响解码。
 */
const RDP_ERROR_GENERAL = 1;
const RDP_ERROR_TARGET_UNREACHABLE = 103;
const RDP_ERROR_DNS_RESOLUTION_FAILED = 104;
const RDP_ERROR_TLS_HANDSHAKE_FAILED = 105;

/** TCP 瞬时失败（EHOSTUNREACH / ENOTFOUND 等）后的重试间隔 */
const TCP_RETRY_DELAY_MS = 400;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 握手失败 → RDCleanPath 错误明细。
 * 只发 code=1 + http=502 的话，客户端只能显示「502 bad gateway」，看不出是
 * 域名解析失败、网络不可达还是 TLS 握手失败；这些都不是 HTTP 错误，不再伪造 502。
 */
function toRdpErrorDetail(err: unknown): RdpErrorDetail {
  const phase = err instanceof SocketPhaseError ? err.phase : undefined;
  if (phase === 'tls') return { errorCode: RDP_ERROR_TLS_HANDSHAKE_FAILED };
  if (phase === 'tcp-connect') {
    return {
      errorCode: isDnsResolutionError(err) ? RDP_ERROR_DNS_RESOLUTION_FAILED : RDP_ERROR_TARGET_UNREACHABLE,
      wsaErrorCode: errnoToWsa(err),
    };
  }
  if (phase === 'handshake') return { errorCode: RDP_ERROR_GENERAL, wsaErrorCode: errnoToWsa(err) };
  return { errorCode: RDP_ERROR_GENERAL };
}

interface RdpErrorDetail {
  errorCode: number;
  httpStatusCode?: number;
  wsaErrorCode?: number;
  tlsAlertCode?: number;
}

/**
 * 编码 RDCleanPathErr。字段是 EXPLICIT 标签且必须按 tag 升序、可整体省略：
 *   [0] error_code  [1] http_status_code  [2] wsa_last_error  [3] tls_alert_code
 * 中间缺字段没问题，但顺序不能乱（DER 解码器按顺序匹配）。
 */
function buildRDCleanPathError(detail: RdpErrorDetail): Buffer {
  const fields: Array<[number, number | undefined]> = [
    [0, detail.errorCode],
    [1, detail.httpStatusCode],
    [2, detail.wsaErrorCode],
    [3, detail.tlsAlertCode],
  ];
  const errParts = fields
    .filter(([, value]) => value != null)
    .map(([tag, value]) => derWrapContext(tag, derEncodeInteger(value as number)));
  const parts = [
    derWrapContext(0, derEncodeInteger(VERSION_1)),
    derWrapContext(1, derWrap(TAG_SEQUENCE, Buffer.concat(errParts))),
  ];
  return derWrap(TAG_SEQUENCE, Buffer.concat(parts));
}

function extractCertChain(peerCert: tls.PeerCertificate | any): Buffer[] {
  const certs: Buffer[] = [];
  if (!peerCert || !peerCert.raw) return certs;
  const seen = new Set<string>();
  let current: any = peerCert;
  while (current && current.raw) {
    const fingerprint = current.fingerprint256 || current.raw.toString('hex');
    if (seen.has(fingerprint)) break;
    seen.add(fingerprint);
    certs.push(Buffer.from(current.raw));
    if (current.issuerCertificate && current.issuerCertificate !== current) {
      current = current.issuerCertificate;
    } else {
      break;
    }
  }
  return certs;
}

interface RdpHandshakeResult {
  x224Response: Buffer;
  certChain: Buffer[];
  tlsSocket: tls.TLSSocket;
}

/**
 * 在已收到 X.224 Confirm 的 TCP socket 上做 TLS 握手。
 * 超时仅覆盖握手阶段：成功后必须清掉，否则 15 秒空闲会触发 setTimeout 把中继连接销毁。
 */
function connectRdpTls(
  host: string,
  port: number,
  x224ConnectionRequest: Buffer,
  sessionId: string,
  log: (msg: string) => void,
  tlsOptions: tls.ConnectionOptions = {},
  createSocket?: () => Promise<net.Socket>,
): Promise<RdpHandshakeResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn: () => void) => { if (!settled) { settled = true; fn(); } };
    // createSocket 由连接配置的代理设置决定；每次握手（含 TLS 降级重试）都建立新 socket
    const openSocket: Promise<net.Socket> = createSocket
      ? createSocket()
      : new Promise<net.Socket>((resolveSocket, rejectSocket) => {
        const socket = net.createConnection({ host, port }, () => resolveSocket(socket));
        socket.once('error', rejectSocket);
      });
    openSocket.then((tcpSocket) => {
      log(`session ${sessionId}: TCP connected`);
      tcpSocket.write(x224ConnectionRequest, () => {
        log(`session ${sessionId}: sent X.224 Connection Request (${x224ConnectionRequest.length} bytes)`);
      });
      tcpSocket.once('error', (err) => done(() => reject(new SocketPhaseError('handshake', `TCP 连接失败: ${describeSocketError(err)}`, err))));
      tcpSocket.once('data', (x224Response: Buffer) => {
        log(`session ${sessionId}: received X.224 Connection Confirm (${x224Response.length} bytes)`);
        if (x224Response.length === 0) {
          done(() => { tcpSocket.destroy(); reject(new SocketPhaseError('handshake', 'RDP 服务器关闭连接且未返回 X.224 响应')); });
          return;
        }
        tcpSocket.removeAllListeners('error');
        tcpSocket.removeAllListeners('data');
        // SNI 只能用于域名（RFC 6066），IP 地址需省略避免 Node 弃用警告
        const sniHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
        const isIp = net.isIP(sniHost) !== 0;
        const tlsSocket = tls.connect({
          socket: tcpSocket,
          ...(isIp ? {} : { servername: sniHost }),
          rejectUnauthorized: false, // RDP 服务器普遍自签名
          ...tlsOptions,
        }, () => {
          tcpSocket.setTimeout(0);
          // 握手阶段的临时 error 监听必须摘掉，否则后续中继阶段的错误会先被这里
          // 消费掉（settled 已 true，不会 reject，但错误被静默吞掉）
          tlsSocket.removeAllListeners('error');
          log(`session ${sessionId}: TLS handshake completed`);
          const certChain = extractCertChain(tlsSocket.getPeerCertificate(true));
          log(`session ${sessionId}: extracted ${certChain.length} certificate(s)`);
          done(() => resolve({ x224Response: Buffer.from(x224Response), certChain, tlsSocket }));
        });
        tlsSocket.once('error', (err) => done(() => {
          tlsSocket.destroy();
          tcpSocket.destroy();
          reject(new SocketPhaseError('tls', `TLS 握手失败: ${describeSocketError(err)}`, err));
        }));
      });
      tcpSocket.setTimeout(15000, () => {
        done(() => { tcpSocket.destroy(); reject(new SocketPhaseError('handshake', 'RDP 握手超时')); });
      });
    }).catch((err: any) => done(() => {
      // connectWithProxy 已抛 SocketPhaseError（保留 cause）；兜底包装一层以免丢失阶段
      reject(err instanceof SocketPhaseError
        ? err
        : new SocketPhaseError('tcp-connect', `TCP 连接失败: ${describeSocketError(err)}`, err));
    }));
  });
}

interface RdpTunnelSession {
  id: string;
  connectionId: string;
  tlsSocket: tls.TLSSocket;
  ws: WebSocket;
  createdAt: Date;
  relay?: TcpRelay;
}

export class RdpTunnelService extends EventEmitter {
  private sessions = new Map<string, RdpTunnelSession>();
  /** 最近一次是否检测到 macOS 本地网络权限拦截（供 /health 暴露给扩展宿主，触发换运行时重启） */
  private _localNetworkBlocked = false;

  constructor(private connectionService: ConnectionService) {
    super();
  }

  /** 是否检测到本进程被 macOS 本地网络隐私权限拦截 */
  get localNetworkBlocked(): boolean {
    return this._localNetworkBlocked;
  }

  /**
   * 事件「local-network-blocked」：后端进程被 macOS 本地网络隐私权限拦截，无法访问局域网设备。
   * VSCode 扩展宿主监听此事件，用宿主自带的 Electron（已获授权的 app）重启后端以继承授权。
   * 参数为触发拦截的目标 host。
   */
  static readonly LOCAL_NETWORK_BLOCKED_EVENT = 'local-network-blocked';

  getSessions(): Array<{ id: string; connectionId: string; createdAt: Date }> {
    return Array.from(this.sessions.values()).map((s) => ({
      id: s.id, connectionId: s.connectionId, createdAt: s.createdAt,
    }));
  }

  closeSession(id: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    if (!s.tlsSocket.destroyed) s.tlsSocket.destroy();
    try { if (s.ws.readyState === 1) s.ws.close(); } catch { /* ignore */ }
    s.relay?.close();
    this.sessions.delete(id);
  }

  closeAllSessions(): void {
    for (const id of Array.from(this.sessions.keys())) this.closeSession(id);
  }

  /**
   * 处理一条来自 WASM 客户端的 WebSocket 连接。
   * @param ws WebSocket 实例（browser/VSCode 由 server.js 或 vite 提供，Electron 由本地代理提供）
   * @param connectionId 连接配置 id，host/port 以此为权威来源
   */
  async handleConnection(ws: WebSocket, connectionId: string, onLog?: (msg: string) => void): Promise<void> {
    const log = (msg: string) => {
      console.log(`[RDP-Tunnel] ${msg}`);
      onLog?.(msg);
    };
    const sessionId = `rdp-tunnel-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    // 握手成功后、session 登记前若发送 response 失败，fail() 需要能释放已建立的 TLS 连接
    let activeTlsSocket: tls.TLSSocket | null = null;
    // macOS LNP 后备通道：失败路径也要关闭，避免 python3 子进程泄漏
    let activeRelay: TcpRelay | null = null;

    const fail = (err: unknown) => {
      const message = describeSocketError(err);
      log(`session ${sessionId} failed: ${message}`);
      if (activeTlsSocket && !activeTlsSocket.destroyed) activeTlsSocket.destroy();
      activeRelay?.close();
      activeRelay = null;
      try {
        if (ws.readyState === 1) ws.send(buildRDCleanPathError(toRdpErrorDetail(err)));
      } catch { /* ignore */ }
      try { if (ws.readyState === 1) ws.close(); } catch { /* ignore */ }
    };

    // 只处理第一条消息：RDCleanPath Request
    ws.once('message', async (data: any) => {
      try {
        const requestData = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        const request = parseRDCleanPathRequest(requestData);
        log(`session ${sessionId}: RDCleanPath request (${requestData.length} bytes), client destination=${request.destination}`);

        // 以连接配置为权威目标，忽略客户端声明的 destination（防 SSRF）
        const connection = await this.connectionService.getConnectionById(connectionId);
        if (!connection) throw new Error('连接配置不存在');
        if (connection.type !== 'rdp') throw new Error('该连接不是 RDP 类型');
        const host = String(connection.host || '').trim();
        if (!host) throw new Error('连接配置缺少主机地址');
        const port = Number(connection.port || 3389);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`无效 RDP 端口: ${port}`);
        log(`session ${sessionId}: connecting to configured RDP server ${host}:${port}`);
        // 每次握手都按连接配置重新建链（直连 / 系统代理 / 自定义代理）。
        // 被 macOS LNP 拦截时，connectTarget 会切换到本地 Python 中转的 loopback 地址。
        let connectTarget: { host: string; port: number } | null = null;
        const createSocket = async (): Promise<net.Socket> => {
          if (connectTarget) {
            // 本地中转本身就是直连通道，不能再用连接配置里的代理去连 loopback
            return new Promise<net.Socket>((resolveSocket, rejectSocket) => {
              const sock = net.createConnection(
                { host: connectTarget.host, port: connectTarget.port },
                () => resolveSocket(sock),
              );
              sock.once('error', rejectSocket);
            });
          }
          return connectWithProxy(connection, host, port, 15000, log);
        };

        let handshake: RdpHandshakeResult | null = null;
        try {
          try {
            handshake = await connectRdpTls(host, port, request.x224ConnectionRequest, sessionId, log, {}, createSocket);
          } catch (err) {
            // 局域网抖动 / mDNS 偶发解析失败通常下一次就好了：秒级失败的瞬时错误自动重试一次，
            // 用户不必手动再点；超时类错误不重试（见 waitForConnect 处说明）
            if (!isTransientConnectError(err)) throw err;
            log(`session ${sessionId}: TCP 连接瞬时失败（${describeSocketError(err)}），${TCP_RETRY_DELAY_MS}ms 后重试一次`);
            await delay(TCP_RETRY_DELAY_MS);
            if (ws.readyState !== 1) { log(`session ${sessionId}: 客户端已断开，取消重试`); return; }
            handshake = await connectRdpTls(host, port, request.x224ConnectionRequest, sessionId, log, {}, createSocket);
          }
        } catch (err) {
          const message = describeSocketError(err);
          log(`session ${sessionId}: 首次 TLS 握手失败: ${message}`);
          if (looksLikeMacLocalNetworkBlock(err, host, resolveProxy(connection, host, port) !== null)) {
            this._localNetworkBlocked = true;
            this.emit(RdpTunnelService.LOCAL_NETWORK_BLOCKED_EVENT, host);
            if (isLnpRelayEnabled()) {
              try {
                log(`session ${sessionId}: 检测到 macOS 本地网络权限拦截，尝试通过 Python 本地中转连接`);
                activeRelay = await startTcpRelay(host, port, log);
                connectTarget = { host: activeRelay.host, port: activeRelay.port };
                if (ws.readyState !== 1) return;
                handshake = await connectRdpTls(host, port, request.x224ConnectionRequest, sessionId, log, {}, createSocket);
                log(`session ${sessionId}: 已通过本地中转连上 RDP 服务器`);
              } catch (relayErr) {
                activeRelay?.close();
                activeRelay = null;
                connectTarget = null;
                log(`session ${sessionId}: Python 本地中转失败: ${describeSocketError(relayErr)}`);
                log(`session ${sessionId}: ${MAC_LOCAL_NETWORK_HINT}`);
                throw err;
              }
            } else {
              if (process.platform === 'darwin' && process.env.AICMD_LNP_RELAY !== '0') {
                log('session ' + sessionId + ': 宿主没有可用的 Python，无法启用本地中转后备通道');
              }
              log(`session ${sessionId}: ${MAC_LOCAL_NETWORK_HINT}`);
              throw err;
            }
          } else if (!/KEY_USAGE|key usage|ee key|handshake failure/i.test(message)) {
            // Electron 宿主用 BoringSSL（KEY_USAGE_BIT_INCORRECT），纯 Node 用 OpenSSL
            // （ee key too small / handshake failure 等），两种文案都要能触发降级
            throw err;
          } else {
            log(`session ${sessionId}: 服务端证书 KeyUsage 与协商套件不匹配，尝试受限 TLS 套件`);
            let lastError: unknown = err;
            for (const options of RDP_TLS_FALLBACKS) {
              try {
                handshake = await connectRdpTls(host, port, request.x224ConnectionRequest, sessionId, log, options, createSocket);
                break;
              } catch (fallbackErr) {
                lastError = fallbackErr;
              }
            }
            if (!handshake) {
              log(`session ${sessionId}: 受限套件仍无法握手，建议为 RDP 服务器配置同时含 digitalSignature 与 keyEncipherment 的证书`);
              throw lastError;
            }
          }
        }
        if (!handshake) throw new Error('TLS 握手未完成');
        const { x224Response, certChain, tlsSocket } = handshake;
        activeTlsSocket = tlsSocket;

        const serverAddr = `${host}:${port}`;
        const responsePdu = buildRDCleanPathResponse(serverAddr, x224Response, certChain);
        if (ws.readyState !== 1) { tlsSocket.destroy(); return; }
        ws.send(responsePdu);
        log(`session ${sessionId}: sent RDCleanPath response (${responsePdu.length} bytes), relay started`);

        this.sessions.set(sessionId, {
          id: sessionId, connectionId, tlsSocket, ws, relay: activeRelay || undefined, createdAt: new Date(),
        });
        this.setupRelay(sessionId, ws, tlsSocket);
      } catch (err) {
        fail(err);
      }
    });

    ws.on('error', (err) => log(`session ${sessionId}: websocket error: ${err.message}`));
  }

  private setupRelay(sessionId: string, ws: WebSocket, tlsSocket: tls.TLSSocket): void {
    let wsBytes = 0;
    let tlsBytes = 0;
    let cleaned = false;

    const cleanup = (source: string) => {
      if (cleaned) return;
      cleaned = true;
      logRelay(`session ${sessionId}: ${source} closed — WS→TLS ${wsBytes}B, TLS→WS ${tlsBytes}B`);
      if (!tlsSocket.destroyed) tlsSocket.destroy();
      try { if (ws.readyState === 1) ws.close(); } catch { /* ignore */ }
      this.sessions.delete(sessionId);
    };
    const logRelay = (msg: string) => {
      console.log(`[RDP-Tunnel] ${msg}`);
    };

    tlsSocket.on('data', (data: Buffer) => {
      tlsBytes += data.length;
      try { if (ws.readyState === 1) ws.send(data); }
      catch (err: any) { logRelay(`session ${sessionId}: TLS→WS error: ${err.message}`); cleanup('TLS (write error)'); }
    });
    tlsSocket.on('end', () => cleanup('TLS'));
    tlsSocket.on('error', (err) => { logRelay(`session ${sessionId}: TLS error: ${err.message}`); cleanup('TLS (error)'); });

    ws.on('message', (data: any) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      wsBytes += buf.length;
      try { if (!tlsSocket.destroyed) tlsSocket.write(buf); }
      catch (err: any) { logRelay(`session ${sessionId}: WS→TLS error: ${err.message}`); cleanup('WS (write error)'); }
    });
    ws.on('close', () => cleanup('WebSocket'));
  }
}
