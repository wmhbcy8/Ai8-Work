/**
 * 多端协作（S6）—— 调度中心核心状态机。
 *
 * **纯逻辑：不碰 socket、不碰 fs、不碰 Electron。** 所有 I/O 和副作用从外面注入。
 * 这样 `tests/unit/ai8hub/hubCore.test.ts` 可以在 CI 里把「配对 → 注册 → 心跳 →
 * 派单 → 审批 → 掉线」全流程跑一遍，不需要起真端口。
 *
 * ## 状态机职责
 *
 *   pairing code ──► hello ──► device record (token) ──► heartbeat ──► online
 *                        │
 *                        └─► hello-err（版本不对 / 码过期 / token 不匹配）
 *
 * ## 三条不能让步的规则
 *
 * 1. **token 只存哈希**。hub 的持久化文件被拿走也换不出凭证。
 * 2. **配对码一次性**。用掉就删，过期也删。同一个码不可能注册两台设备。
 * 3. **离线只是状态，不是删除**。设备断线后记录留着，重连能复用 deviceId 和名字；
 *    只有用户显式「解绑」才真删。
 */

import {
  AGENT_OFFLINE_AFTER_MS,
  HEARTBEAT_INTERVAL_MS,
  HUB_PROTOCOL_VERSION,
  PAIRING_CODE_TTL_MS,
  generatePairingCode,
  normalizePairingCode,
  type IApprovalDecideRequestMessage,
  type IApprovalDecisionMessage,
  type IApprovalMirrorMessage,
  type ICancelRequestMessage,
  type IDispatchRequestMessage,
  type IDispatchableDevice,
  type IHelloErrMessage,
  type IHelloMessage,
  type ITaskCancelMessage,
  type ITaskDispatchMessage,
  type ITaskMirrorMessage,
  type TAgentToHubMessage,
  type THubToAgentMessage,
} from './protocol';
import type { IDeviceRecord, IDeviceView, IPairingCodeView, TEnvironmentStatus } from './types';

/** 一条活跃连接的抽象。真实实现是 ws，测试里是个数组。 */
export interface IHubConnection {
  id: string;
  send(message: THubToAgentMessage): void;
  close(reason?: string): void;
}

export interface IHubCoreDeps {
  now?: () => number;
  randomInt?: (max: number) => number;
  /** 生成长期凭证明文。只在 hello-ok 里发一次。 */
  createToken?: () => string;
  /** 只拿得到哈希。 */
  hashToken?: (token: string) => string;
  hubName?: string;
  maxDevices?: number;
}

export interface IHubCoreCallbacks {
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

interface IDeviceSlot {
  record: IDeviceRecord;
  /** 当前挂着的连接 id；null 表示离线 */
  connectionId: string | null;
  busy: number;
  lastSeenAt: number;
}

interface IPairingSlot {
  code: string;
  createdAt: number;
  expiresAt: number;
}

/**
 * 一条「设备 A 派给设备 B」的任务。
 *
 * 只有**对等派单**的任务会登记在这里；调度中心自己发起的派单不走这条路
 * （那是本地任务，本来就有完整的状态）。登记的目的是把执行端的进度
 * 镜像回发起方，以及确认「取消/审批」是不是这条任务的发起者在操作。
 */
interface IPeerTask {
  requesterId: string;
  executorId: string;
}

const DEFAULT_MAX_DEVICES = 64;

export class HubCore {
  private readonly now: () => number;
  private readonly randomInt: (max: number) => number;
  private readonly createToken: () => string;
  private readonly hashToken: (token: string) => string;
  private readonly hubName: string;
  private readonly maxDevices: number;
  private readonly callbacks: IHubCoreCallbacks;

  private readonly devices = new Map<string, IDeviceSlot>();
  private readonly connectionToDevice = new Map<string, string>();
  private readonly pairingCodes = new Map<string, IPairingSlot>();
  /** 对等派单：taskId → 谁派给谁 */
  private readonly peerTasks = new Map<string, IPeerTask>();
  /** 对等派单里的待审批：approvalId → 归属 */
  private readonly peerApprovals = new Map<string, { taskId: string; callId: string }>();
  private deviceSeq = 0;
  private taskSeq = 0;

  constructor(deps: IHubCoreDeps = {}, callbacks: IHubCoreCallbacks = {}) {
    this.now = deps.now ?? (() => Date.now());
    this.randomInt = deps.randomInt ?? ((max) => Math.floor(Math.random() * max));
    this.createToken = deps.createToken ?? defaultCreateToken;
    this.hashToken = deps.hashToken ?? ((token) => `plain:${token}`);
    this.hubName = deps.hubName ?? 'AI8 调度中心';
    this.maxDevices = deps.maxDevices ?? DEFAULT_MAX_DEVICES;
    this.callbacks = callbacks;
  }

  // -------------------------------------------------------------------------
  // 配对码
  // -------------------------------------------------------------------------

  /** 发一个新配对码。同一时刻允许多个（多设备同时配）。 */
  createPairingCode(): IPairingCodeView {
    this.sweepPairingCodes();
    // 极小概率撞码，撞了就重摇。上限 8 次，再多说明随机源坏了。
    let code = generatePairingCode(this.randomInt);
    for (let i = 0; i < 8 && this.pairingCodes.has(code); i += 1) {
      code = generatePairingCode(this.randomInt);
    }
    const createdAt = this.now();
    const slot: IPairingSlot = { code, createdAt, expiresAt: createdAt + PAIRING_CODE_TTL_MS };
    this.pairingCodes.set(code, slot);
    return { code, createdAt, expiresAt: slot.expiresAt };
  }

  listPairingCodes(): IPairingCodeView[] {
    this.sweepPairingCodes();
    return [...this.pairingCodes.values()]
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((slot) => ({ code: slot.code, createdAt: slot.createdAt, expiresAt: slot.expiresAt }));
  }

  revokePairingCode(code: string): boolean {
    return this.pairingCodes.delete(normalizePairingCode(code));
  }

  private sweepPairingCodes(): void {
    const now = this.now();
    for (const [code, slot] of this.pairingCodes) {
      if (slot.expiresAt <= now) this.pairingCodes.delete(code);
    }
  }

  // -------------------------------------------------------------------------
  // 设备
  // -------------------------------------------------------------------------

  listDevices(): IDeviceView[] {
    const now = this.now();
    return [...this.devices.values()]
      .map((slot) => {
        const online = slot.connectionId !== null && now - slot.lastSeenAt <= AGENT_OFFLINE_AFTER_MS;
        // 显式逐字段构造，不用 rest 解构——tokenHash 是机密，绝不能因为
        // 将来给 IDeviceRecord 加字段就顺手漏出去。
        const view: IDeviceView = {
          deviceId: slot.record.deviceId,
          name: slot.record.name,
          platform: slot.record.platform,
          hostname: slot.record.hostname,
          capabilities: slot.record.capabilities,
          pairedAt: slot.record.pairedAt,
          lastSeenAt: slot.record.lastSeenAt,
          online,
          busy: slot.busy,
          lastStatus: deriveStatus(online, slot.lastSeenAt > 0),
        };
        if (!online) {
          view.note =
            slot.lastSeenAt > 0
              ? `已 ${Math.max(1, Math.round((now - slot.lastSeenAt) / 1000))} 秒没有心跳`
              : '还没连上过';
        }
        return view;
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  getDevice(deviceId: string): IDeviceRecord | undefined {
    return this.devices.get(deviceId)?.record;
  }

  /** 解绑：删记录并踢掉连接。用户点「移除设备」走这条路。 */
  revokeDevice(deviceId: string): boolean {
    const slot = this.devices.get(deviceId);
    if (!slot) return false;
    if (slot.connectionId) {
      this.connectionToDevice.delete(slot.connectionId);
    }
    this.devices.delete(deviceId);
    this.emitDevicesChanged();
    return true;
  }

  /** 把已经停止心跳但仍占着连接槽的设备标成离线。由外部定时器驱动。 */
  sweep(): void {
    const now = this.now();
    let changed = false;
    for (const slot of this.devices.values()) {
      if (slot.connectionId && now - slot.lastSeenAt > AGENT_OFFLINE_AFTER_MS) {
        slot.connectionId = null;
        slot.busy = 0;
        changed = true;
      }
    }
    if (changed) this.emitDevicesChanged();
  }

  // -------------------------------------------------------------------------
  // 连接生命周期
  // -------------------------------------------------------------------------

  /** 连接建立。此时还没握手，什么都不做，等 hello。 */
  registerConnection(): void {
    // 保留这个空方法的用意：让读代码的人明确知道「新连接 = 还不能用」，
    // 而不是去找一个不存在的自动注册逻辑。
  }

  /** 连接断开。只有已绑定的连接会改状态。 */
  handleDisconnect(connectionId: string): void {
    const deviceId = this.connectionToDevice.get(connectionId);
    this.connectionToDevice.delete(connectionId);
    if (!deviceId) return;
    const slot = this.devices.get(deviceId);
    if (!slot) return;
    // 只有当断开的正好是当前连接时才置空 —— 否则会出现
    // 「旧连接断开把新连接顶掉」这种竞态。
    if (slot.connectionId === connectionId) {
      slot.connectionId = null;
      slot.busy = 0;
      // 这个设备身上还有别人派来的活 → 明确告诉发起方「失败了」。
      // 不这么做的话，发起方那边会永远停在「运行中」，比报错更糟。
      this.failPeerTasksOf(deviceId, `${slot.record.name} 断开了连接，任务中断`);
      this.emitDevicesChanged();
    }
  }

  /** 设备掉线时，把它正在替别人跑的任务全部标失败 */
  private failPeerTasksOf(deviceId: string, reason: string): void {
    // 直接迭代：Map 的迭代器允许删掉「已经访问过的」当前项，会正常往下走。
    // （只有删掉尚未访问的项才会跳过，而那种情况本来就该跳。）
    for (const [taskId, peer] of this.peerTasks) {
      if (peer.executorId !== deviceId) continue;
      this.mirrorTask(taskId, { status: 'failed', event: { seq: 0, kind: 'status', text: reason, at: this.now() } });
      this.forgetPeerTask(taskId);
    }
  }

  /**
   * 处理一条来自执行端的消息。
   *
   * 返回 false 表示这条消息不该被继续信任（调用方应断开连接）。
   */
  handleMessage(connection: IHubConnection, message: TAgentToHubMessage): boolean {
    switch (message.t) {
      case 'hello':
        return this.acceptHello(connection, message);
      case 'heartbeat':
        return this.acceptHeartbeat(connection, message.busy);
      case 'task.accepted':
        this.touch(connection.id);
        this.callbacks.onTaskAccepted?.(this.deviceIdFor(connection.id), {
          taskId: message.taskId,
          conversationId: message.conversationId,
        });
        this.mirrorTask(message.taskId, { status: 'running' });
        return true;
      case 'task.event':
        this.touch(connection.id);
        this.callbacks.onTaskEvent?.(this.deviceIdFor(connection.id), {
          taskId: message.taskId,
          seq: message.seq,
          kind: message.kind,
          text: message.text,
        });
        this.mirrorTask(message.taskId, {
          event: { seq: message.seq, kind: message.kind, text: message.text, at: this.now() },
        });
        return true;
      case 'task.done':
        this.touch(connection.id);
        this.releaseBusy(connection.id);
        this.callbacks.onTaskDone?.(this.deviceIdFor(connection.id), {
          taskId: message.taskId,
          conversationId: message.conversationId,
          summary: message.summary,
        });
        this.mirrorTask(message.taskId, { status: 'done' });
        this.forgetPeerTask(message.taskId);
        return true;
      case 'task.failed':
        this.touch(connection.id);
        this.releaseBusy(connection.id);
        this.callbacks.onTaskFailed?.(this.deviceIdFor(connection.id), {
          taskId: message.taskId,
          reason: message.reason,
        });
        this.mirrorTask(message.taskId, { status: 'failed' });
        this.forgetPeerTask(message.taskId);
        return true;
      case 'approval.request': {
        this.touch(connection.id);
        // 对等派单的任务：审批只发给**发起方**。谁派的活谁批，
        // 调度中心那台机器不去抢这个决定权（否则两处都能批，容易互相打架）。
        const peer = this.peerTasks.get(message.taskId);
        if (peer) {
          this.peerApprovals.set(message.approvalId, { taskId: message.taskId, callId: message.callId });
          this.sendToPeerRequester(peer, {
            t: 'approval.mirror',
            approvalId: message.approvalId,
            taskId: message.taskId,
            callId: message.callId,
            msgId: message.msgId,
            summary: message.summary,
            options: message.options,
          });
          return true;
        }
        this.callbacks.onApprovalRequest?.(this.deviceIdFor(connection.id), {
          approvalId: message.approvalId,
          taskId: message.taskId,
          callId: message.callId,
          msgId: message.msgId,
          summary: message.summary,
          options: message.options,
        });
        return true;
      }
      case 'dispatch.request':
        return this.acceptDispatchRequest(connection, message);
      case 'task.cancel.request':
        return this.acceptCancelRequest(connection, message);
      case 'approval.decide.request':
        return this.acceptApprovalDecideRequest(connection, message);
      case 'pong':
        this.touch(connection.id);
        return true;
      default:
        return true;
    }
  }

  private acceptHello(connection: IHubConnection, message: IHelloMessage): boolean {
    if (message.v !== HUB_PROTOCOL_VERSION) {
      this.rejectHello(connection, 'bad-version', `协议版本 ${message.v}，本机只支持 ${HUB_PROTOCOL_VERSION}`);
      return false;
    }

    const now = this.now();

    // ---- 首配：配对码换长期凭证 ----
    if (message.pairingCode) {
      const code = normalizePairingCode(message.pairingCode);
      const slot = this.pairingCodes.get(code);
      if (!slot) {
        this.rejectHello(connection, 'bad-pairing-code', '配对码不存在或已被使用');
        return false;
      }
      if (slot.expiresAt <= now) {
        this.pairingCodes.delete(code);
        this.rejectHello(connection, 'pairing-code-expired', '配对码已过期，请在调度中心重新生成');
        return false;
      }
      if (this.devices.size >= this.maxDevices) {
        this.rejectHello(connection, 'too-many-devices', `最多支持 ${this.maxDevices} 台设备`);
        return false;
      }
      // 一次性：先消费再注册，注册失败也不给第二次机会。
      this.pairingCodes.delete(code);

      const token = this.createToken();
      const deviceId = this.nextDeviceId();
      const record: IDeviceRecord = {
        deviceId,
        name: message.name,
        platform: message.capabilities.platform,
        hostname: message.capabilities.hostname,
        capabilities: message.capabilities,
        tokenHash: this.hashToken(token),
        pairedAt: now,
        lastSeenAt: now,
      };
      this.devices.set(deviceId, { record, connectionId: connection.id, busy: 0, lastSeenAt: now });
      this.connectionToDevice.set(connection.id, deviceId);
      connection.send({
        t: 'hello-ok',
        v: HUB_PROTOCOL_VERSION,
        deviceId,
        token,
        hubName: this.hubName,
        heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
        offlineAfterMs: AGENT_OFFLINE_AFTER_MS,
      });
      this.emitDevicesChanged();
      return true;
    }

    // ---- 重连：token 认设备 ----
    if (message.token) {
      const hash = this.hashToken(message.token);
      const found = [...this.devices.values()].find((slot) => slot.record.tokenHash === hash);
      if (!found) {
        this.rejectHello(connection, 'bad-token', '凭证无效，请重新配对');
        return false;
      }
      // 显式声明了 deviceId 就必须对得上，否则是拿 A 的 token 冒充 B。
      if (message.deviceId && message.deviceId !== found.record.deviceId) {
        this.rejectHello(connection, 'unknown-device', '设备 id 与凭证不匹配');
        return false;
      }

      // 同一设备重复连接：踢掉旧的，保留新的。否则同一台机器会被算成两台。
      if (found.connectionId && found.connectionId !== connection.id) {
        this.connectionToDevice.delete(found.connectionId);
      }
      found.connectionId = connection.id;
      found.lastSeenAt = now;
      found.record.lastSeenAt = now;
      found.record.name = message.name;
      found.record.platform = message.capabilities.platform;
      found.record.hostname = message.capabilities.hostname;
      found.record.capabilities = message.capabilities;
      this.connectionToDevice.set(connection.id, found.record.deviceId);

      connection.send({
        t: 'hello-ok',
        v: HUB_PROTOCOL_VERSION,
        deviceId: found.record.deviceId,
        // 重连不回新凭证：客户端presented 的就是它自己的。回显是让它区分
        // 「握手成功」和「被降级成只读」用的。
        token: message.token,
        hubName: this.hubName,
        heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
        offlineAfterMs: AGENT_OFFLINE_AFTER_MS,
      });
      this.emitDevicesChanged();
      return true;
    }

    this.rejectHello(connection, 'bad-hello', '既没有配对码也没有凭证');
    return false;
  }

  private rejectHello(connection: IHubConnection, code: IHelloErrMessage['code'], text: string): void {
    connection.send({ t: 'hello-err', code, message: text });
    connection.close(`hello rejected: ${code}`);
  }

  private acceptHeartbeat(connection: IHubConnection, busy: number): boolean {
    const deviceId = this.connectionToDevice.get(connection.id);
    if (!deviceId) {
      // 没握过手就发心跳，直接断。
      connection.close('heartbeat before hello');
      return false;
    }
    const slot = this.devices.get(deviceId);
    if (!slot) return false;
    slot.busy = busy;
    this.touch(connection.id);
    return true;
  }

  private touch(connectionId: string): void {
    const deviceId = this.connectionToDevice.get(connectionId);
    if (!deviceId) return;
    const slot = this.devices.get(deviceId);
    if (!slot) return;
    slot.lastSeenAt = this.now();
    slot.record.lastSeenAt = slot.lastSeenAt;
  }

  private releaseBusy(connectionId: string): void {
    const deviceId = this.connectionToDevice.get(connectionId);
    if (!deviceId) return;
    const slot = this.devices.get(deviceId);
    if (!slot) return;
    slot.busy = Math.max(0, slot.busy - 1);
  }

  private deviceIdFor(connectionId: string): string {
    return this.connectionToDevice.get(connectionId) ?? 'unknown';
  }

  private nextDeviceId(): string {
    this.deviceSeq += 1;
    return `dev_${this.now().toString(36)}_${this.deviceSeq.toString(36)}`;
  }

  // -------------------------------------------------------------------------
  // 出站：派单 / 取消 / 审批决定
  // -------------------------------------------------------------------------

  /** 把一条消息发给某台在线设备。返回 false 表示它不在线，调用方应报错而不是假装成功。 */
  sendToDevice(
    deviceId: string,
    message: ITaskDispatchMessage | ITaskCancelMessage | IApprovalDecisionMessage
  ): boolean {
    const slot = this.devices.get(deviceId);
    if (!slot || !slot.connectionId) return false;
    const connection = this.connectionFor(slot.connectionId);
    if (!connection) return false;
    // 派单时先占一个 busy 槽，避免「派了但心跳还没回来」这段时间显示空闲。
    if (message.t === 'task.dispatch') slot.busy += 1;
    connection.send(message as THubToAgentMessage);
    return true;
  }

  /** 由宿主实现的连接查找。 */
  private connectionRegistry: Map<string, IHubConnection> = new Map();

  attachConnection(connection: IHubConnection): void {
    this.connectionRegistry.set(connection.id, connection);
    this.registerConnection();
  }

  detachConnection(connectionId: string): void {
    this.connectionRegistry.delete(connectionId);
    this.handleDisconnect(connectionId);
  }

  private connectionFor(connectionId: string): IHubConnection | undefined {
    return this.connectionRegistry.get(connectionId);
  }

  // -------------------------------------------------------------------------
  // 持久化钩子
  // -------------------------------------------------------------------------

  /** 导出可落盘的设备表（含 tokenHash，所以文件本身要按机密对待）。 */
  exportDevices(): IDeviceRecord[] {
    return [...this.devices.values()].map((slot) => ({ ...slot.record }));
  }

  /** 从磁盘恢复。恢复出来的设备默认离线，等它们自己连上来。 */
  importDevices(records: IDeviceRecord[]): void {
    for (const record of records) {
      this.devices.set(record.deviceId, {
        record: { ...record },
        connectionId: null,
        busy: 0,
        lastSeenAt: record.lastSeenAt ?? 0,
      });
    }
    this.emitDevicesChanged();
  }

  // -------------------------------------------------------------------------
  // 对等派单：设备之间互相派活，调度中心只做转发
  // -------------------------------------------------------------------------

  /**
   * 处理「设备 A 想把活派给设备 B」。
   *
   * 关键点：调用方的身份**只能**来自连接映射，不能信消息里自己声明的 id ——
   * 否则任何一台已配对的设备都能冒充别的设备派单。
   */
  private acceptDispatchRequest(connection: IHubConnection, message: IDispatchRequestMessage): boolean {
    this.touch(connection.id);
    const requesterId = this.connectionToDevice.get(connection.id);
    if (!requesterId) return false;

    const reply = (result: { ok: boolean; taskId?: string; deviceName?: string; error?: string }) => {
      connection.send({ t: 'dispatch.result', requestId: message.requestId, ...result });
      return true;
    };

    if (message.targetDeviceId === requesterId) {
      return reply({ ok: false, error: '不能派给自己，直接用本机执行即可' });
    }
    const target = this.devices.get(message.targetDeviceId);
    if (!target) return reply({ ok: false, error: '目标设备不存在，可能已被解绑' });
    if (!target.connectionId) return reply({ ok: false, error: `${target.record.name} 当前离线` });

    const taskId = this.nextTaskId();
    const delivered = this.sendToDevice(message.targetDeviceId, {
      t: 'task.dispatch',
      taskId,
      prompt: message.prompt,
      title: message.title,
      cwd: message.cwd,
    });
    if (!delivered) return reply({ ok: false, error: `${target.record.name} 当前离线` });

    this.peerTasks.set(taskId, { requesterId, executorId: message.targetDeviceId });
    return reply({ ok: true, taskId, deviceName: target.record.name });
  }

  private acceptCancelRequest(connection: IHubConnection, message: ICancelRequestMessage): boolean {
    this.touch(connection.id);
    const requesterId = this.connectionToDevice.get(connection.id);
    if (!requesterId) return false;
    const peer = this.peerTasks.get(message.taskId);
    // 不是自己派出去的任务就静默忽略：不报错，免得泄漏「这台机器上还有别人的任务」。
    if (!peer || peer.requesterId !== requesterId) return true;
    this.sendToDevice(peer.executorId, { t: 'task.cancel', taskId: message.taskId });
    return true;
  }

  private acceptApprovalDecideRequest(connection: IHubConnection, message: IApprovalDecideRequestMessage): boolean {
    this.touch(connection.id);
    const requesterId = this.connectionToDevice.get(connection.id);
    if (!requesterId) return false;
    const approval = this.peerApprovals.get(message.approvalId);
    if (!approval) return true;
    const peer = this.peerTasks.get(approval.taskId);
    if (!peer || peer.requesterId !== requesterId) return true;
    this.peerApprovals.delete(message.approvalId);
    this.sendToDevice(peer.executorId, {
      t: 'approval.decision',
      approvalId: message.approvalId,
      taskId: approval.taskId,
      callId: approval.callId,
      outcome: message.outcome,
    });
    return true;
  }

  /** 把执行端的进度镜像回发起方。不是对等任务就什么都不做。 */
  private mirrorTask(taskId: string, patch: Omit<ITaskMirrorMessage, 't' | 'taskId'>): void {
    const peer = this.peerTasks.get(taskId);
    if (!peer) return;
    this.sendToPeerRequester(peer, { t: 'task.mirror', taskId, ...patch });
  }

  private sendToPeerRequester(peer: IPeerTask, message: THubToAgentMessage): void {
    const requester = this.devices.get(peer.requesterId);
    if (!requester?.connectionId) return;
    const connection = this.connectionFor(requester.connectionId);
    if (!connection) return;
    // 顺手把执行端的名字补上，发起方就不用再查一次设备表才知道是谁在跑
    if (message.t === 'task.mirror' && !message.deviceName) {
      const executorName = this.devices.get(peer.executorId)?.record.name;
      if (executorName) {
        connection.send({ ...message, deviceName: executorName });
        return;
      }
    }
    connection.send(message);
  }

  private forgetPeerTask(taskId: string): void {
    this.peerTasks.delete(taskId);
    for (const [approvalId, info] of this.peerApprovals) {
      if (info.taskId === taskId) this.peerApprovals.delete(approvalId);
    }
  }

  private nextTaskId(): string {
    this.taskSeq += 1;
    return `task_${this.now().toString(36)}_${this.taskSeq.toString(36)}`;
  }

  /**
   * 把设备表推给所有已连接的设备，各自去掉自己那一项。
   *
   * 推而不是让它们拉：否则每台非调度中心的机器都要自己写定时器和重试。
   * 「自己」要从列表里剔掉 —— 下拉里出现「派给自己」纯属噪音。
   */
  private broadcastSnapshots(): void {
    const snapshot: IDispatchableDevice[] = [...this.devices.values()].map((slot) => {
      const online = Boolean(slot.connectionId);
      return {
        deviceId: slot.record.deviceId,
        name: slot.record.name,
        online,
        busy: slot.busy,
        // 和 listDevices 用同一套口径，别让设置页和下拉显示不一致的状态
        lastStatus: deriveStatus(online, slot.lastSeenAt > 0),
        capabilities: slot.record.capabilities,
      };
    });

    for (const [connectionId, deviceId] of this.connectionToDevice) {
      const connection = this.connectionFor(connectionId);
      if (!connection) continue;
      connection.send({
        t: 'devices.snapshot',
        devices: snapshot.filter((item) => item.deviceId !== deviceId),
      });
    }
  }

  private emitDevicesChanged(): void {
    this.callbacks.onDevicesChanged?.(this.listDevices());
    this.broadcastSnapshots();
  }
}

function deriveStatus(online: boolean, everSeen: boolean): TEnvironmentStatus {
  if (online) return 'ready';
  return everSeen ? 'disconnected' : 'unknown';
}

function defaultCreateToken(): string {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}
