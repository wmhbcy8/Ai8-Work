/**
 * 多端协作（S6）—— 调度中心（hub）的网络宿主。
 *
 * 把 `common/ai8hub/hubCore.ts` 那个纯状态机挂到真实 WebSocket 上，
 * 并负责把设备表落盘。
 *
 * ## 为什么要独立端口而不是复用别的服务
 *
 * 桌面端本来就有若干本地 HTTP 服务（webui 等）。把 hub 塞进它们的路由里
 * 会让「谁能访问什么」变得很难讲清楚。独立端口 + 独立路径 = 用户能一眼看懂
 * 「我把这个端口开给局域网了」，也方便只在需要时启动。
 */

import { WebSocketServer, type WebSocket } from 'ws';
import { networkInterfaces } from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

import { HUB_WS_PATH, decodeFrame, type THubToAgentMessage } from '../../common/ai8hub/protocol';
import { HubCore, type IHubConnection } from '../../common/ai8hub/hubCore';
import type { IDeviceRecord, IDeviceView, IPairingCodeView } from '../../common/ai8hub/types';
import { createToken, hashToken } from './crypto';

/** 落盘文件结构。版本号留着将来迁移。 */
interface IHubStoreFile {
  version: 1;
  devices: IDeviceRecord[];
}

export interface IHubHostCallbacks {
  onDevicesChanged?: (devices: IDeviceView[]) => void;
  onTaskAccepted?: (deviceId: string, message: { taskId: string; conversationId: string }) => void;
  onTaskEvent?: (deviceId: string, message: { taskId: string; seq: number; kind: string; text: string }) => void;
  onTaskDone?: (deviceId: string, message: { taskId: string; conversationId?: string; summary?: string }) => void;
  onTaskFailed?: (deviceId: string, message: { taskId: string; reason: string }) => void;
  onApprovalRequest?: (
    deviceId: string,
    message: {
      approvalId: string;
      taskId: string;
      callId: string;
      msgId?: string;
      summary: string;
      options: { value: string; label: string }[];
    }
  ) => void;
}

export interface IHubHostOptions {
  dataDir: string;
  hubName: string;
  port: number;
  publicUrl?: string;
  callbacks?: IHubHostCallbacks;
}

export class HubHost {
  private server: WebSocketServer | null = null;
  private core: HubCore;
  private readonly opts: IHubHostOptions;
  private readonly storePath: string;
  private sweepTimer: NodeJS.Timeout | null = null;
  private saveTimer: NodeJS.Timeout | null = null;
  private connectionSeq = 0;
  private lastError: string | undefined;

  constructor(opts: IHubHostOptions) {
    this.opts = opts;
    this.storePath = path.join(opts.dataDir, 'ai8-hub-devices.json');

    // 显式构造回调对象，而不是 `{...(opts.callbacks ?? {})}`：
    // 空对象兜底的空展开没有任何作用，lint 会直接判错。
    const callbacks: IHubHostCallbacks = opts.callbacks ? { ...opts.callbacks } : {};
    // 设备表一变就异步落盘，避免每帧同步写盘。
    callbacks.onDevicesChanged = (devices) => {
      opts.callbacks?.onDevicesChanged?.(devices);
      this.scheduleSave();
    };

    this.core = new HubCore(
      {
        hubName: opts.hubName,
        createToken,
        hashToken,
      },
      callbacks
    );
  }

  // -------------------------------------------------------------------------
  // 生命周期
  // -------------------------------------------------------------------------

  async start(): Promise<{ ok: true; port: number } | { ok: false; error: string }> {
    if (this.server) return { ok: true, port: this.opts.port };
    this.lastError = undefined;

    this.loadFromDisk();

    const server = new WebSocketServer({
      host: '0.0.0.0',
      port: this.opts.port,
      path: HUB_WS_PATH,
      // 握手前就拒掉超大帧，省得解析层再挡一次。
      maxPayload: 512 * 1024,
    });

    // 用「带可选 error 的结果对象」而不是可辨识联合：联合在这里会被 tsc
    // 判成不可辨识（两个成员都只差一个字面量），索性用最朴素的形状。
    const started = await new Promise<{ error?: string }>((resolve) => {
      const onError = (error: Error) => resolve({ error: error.message });
      server.once('error', onError);
      server.once('listening', () => {
        server.off('error', onError);
        resolve({});
      });
    });

    if (started.error) {
      const message = started.error;
      this.lastError = message;
      try {
        server.close();
      } catch {
        // close 在没 listening 时可能抛，忽略即可。
      }
      return { ok: false, error: message };
    }

    // 运行期错误不要再走 promise，改走日志，避免未捕获异常。
    server.on('error', (error) => {
      this.lastError = error.message;
      console.warn('[ai8-hub] server error', error);
    });

    server.on('connection', (socket) => this.handleConnection(socket));

    this.server = server;
    this.sweepTimer = setInterval(() => this.core.sweep(), 5000);
    // 别让这个定时器拖住进程退出。
    this.sweepTimer.unref?.();

    return { ok: true, port: this.opts.port };
  }

  async stop(): Promise<void> {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.saveToDisk();

    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      // 主动断开所有客户端，否则 close 会一直等。
      for (const client of server.clients) {
        try {
          client.terminate();
        } catch {
          // 已经断了就算了。
        }
      }
    });
  }

  get running(): boolean {
    return this.server !== null;
  }

  get error(): string | undefined {
    return this.lastError;
  }

  // -------------------------------------------------------------------------
  // 对外操作
  // -------------------------------------------------------------------------

  createPairingCode(): IPairingCodeView {
    return this.core.createPairingCode();
  }

  listPairingCodes(): IPairingCodeView[] {
    return this.core.listPairingCodes();
  }

  listDevices(): IDeviceView[] {
    return this.core.listDevices();
  }

  revokeDevice(deviceId: string): boolean {
    return this.core.revokeDevice(deviceId);
  }

  /** 派单。设备离线时返回 false，由上层转成「那台机器不在线」的提示。 */
  dispatch(deviceId: string, message: Extract<THubToAgentMessage, { t: 'task.dispatch' }>): boolean {
    return this.core.sendToDevice(deviceId, message);
  }

  cancel(deviceId: string, message: Extract<THubToAgentMessage, { t: 'task.cancel' }>): boolean {
    return this.core.sendToDevice(deviceId, message);
  }

  decide(deviceId: string, message: Extract<THubToAgentMessage, { t: 'approval.decision' }>): boolean {
    return this.core.sendToDevice(deviceId, message);
  }

  /** 本机网卡上的可用地址，填给用户复制。 */
  lanUrls(): string[] {
    const urls: string[] = [];
    const interfaces = networkInterfaces();
    for (const name of Object.keys(interfaces)) {
      for (const info of interfaces[name] ?? []) {
        if (info.family !== 'IPv4' || info.internal) continue;
        urls.push(`ws://${info.address}:${this.opts.port}${HUB_WS_PATH}`);
      }
    }
    return urls.sort();
  }

  // -------------------------------------------------------------------------
  // 连接处理
  // -------------------------------------------------------------------------

  private handleConnection(socket: WebSocket): void {
    this.connectionSeq += 1;
    const connectionId = `conn_${this.connectionSeq}`;

    const connection: IHubConnection = {
      id: connectionId,
      send: (message) => {
        if (socket.readyState !== socket.OPEN) return;
        try {
          socket.send(JSON.stringify(message));
        } catch (error) {
          console.warn('[ai8-hub] send failed', error);
        }
      },
      close: (reason) => {
        try {
          // 1008 = policy violation。语义上是「你的消息不合规」。
          socket.close(1008, (reason ?? 'closed').slice(0, 120));
        } catch {
          // 已经关了。
        }
      },
    };

    this.core.attachConnection(connection);

    socket.on('message', (data, isBinary) => {
      if (isBinary) {
        // 协议规定只走文本 JSON。二进制帧一律视为异常。
        socket.close(1003, 'binary frames not supported');
        return;
      }
      const text = data.toString();
      const decoded = decodeFrame(text, 'agent-to-hub');
      if ('ignored' in decoded) {
        // 执行端比调度中心新，发了还不认识的类型：忽略，但连接必须留着。
        console.warn('[ai8-hub] ignoring unknown frame type', decoded.ignored);
        return;
      }
      if ('reason' in decoded) {
        // 只有「真的坏了」才断：JSON 坏、或者认识的类型字段残缺。
        console.warn('[ai8-hub] bad frame', decoded.reason);
        socket.close(1008, `bad frame: ${decoded.reason}`);
        return;
      }
      const keep = this.core.handleMessage(connection, decoded.value);
      if (!keep) {
        // core 已经在消息里回了 hello-err 并请求关闭，这里只做兜底。
        try {
          socket.close(1008, 'rejected');
        } catch {
          // ignore
        }
      }
    });

    socket.on('close', () => {
      this.core.detachConnection(connectionId);
    });

    socket.on('error', (error) => {
      console.warn('[ai8-hub] socket error', error);
      this.core.detachConnection(connectionId);
    });
  }

  // -------------------------------------------------------------------------
  // 持久化
  // -------------------------------------------------------------------------

  private loadFromDisk(): void {
    try {
      const raw = fs.readFileSync(this.storePath, 'utf8');
      const parsed = JSON.parse(raw) as IHubStoreFile;
      if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.devices)) return;
      this.core.importDevices(parsed.devices);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // 首次启动没有文件是正常的，不要报错吓人。
      if (code !== 'ENOENT') {
        console.warn('[ai8-hub] 设备表读取失败，按空表启动', error);
      }
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    // 300ms 防抖：一批设备同时上线时只写一次盘。
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveToDisk();
    }, 300);
    this.saveTimer.unref?.();
  }

  private saveToDisk(): void {
    const payload: IHubStoreFile = { version: 1, devices: this.core.exportDevices() };
    try {
      fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
      // 先写临时文件再 rename：断电时不会留下半个 JSON 把设备表搞坏。
      const tmp = `${this.storePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.storePath);
    } catch (error) {
      console.warn('[ai8-hub] 设备表写入失败', error);
    }
  }
}
