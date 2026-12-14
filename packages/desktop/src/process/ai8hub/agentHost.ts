/**
 * 多端协作（S6）—— 执行端（agent）。
 *
 * 跑在**被调度的那台机器**上，是桌面端主进程的一部分（不是另外装一个程序）。
 * 职责：
 *   1. 主动外连调度中心（hub），用配对码换长期凭证
 *   2. 心跳、断线重连（指数退避）
 *   3. 收到派单后，在**本机 aioncore** 里建对话、发 prompt、盯进度
 *   4. 把进度 / 结果 / 待确认事项回传
 *
 * ## 为什么任务不是「本地直接跑代码」
 *
 * 执行端不自己实现一套 agent 循环，而是去调本机 aioncore 的 REST 接口。
 * 这样派过来的任务 === 这台机器上正常发起的一次对话，用的是同一套模型配置、
 * 同一批 MCP、同一套权限策略、同一份历史。不会出现「远程跑的和本地跑的行为不一样」。
 *
 * ## 这一层故意的保守设计
 *
 * - 需要人工确认时**绝不自作主张**：把选项原样交给派单方，没人理就在超时后取消。
 * - 任何一步失败都发 `task.failed` 并说明原因，不静默吞掉。
 * - 重连不会重放已发出的任务：宁可让调用方看到「断了」，也不重复执行一段可能有副作用的 prompt。
 */

import { WebSocket } from 'ws';
import fs from 'node:fs';
import path from 'node:path';
import { hostname, platform } from 'node:os';

import {
  APPROVAL_TIMEOUT_MS,
  HEARTBEAT_INTERVAL_MS,
  HUB_PROTOCOL_VERSION,
  HUB_WS_PATH,
  decodeFrame,
  normalizePairingCode,
  type IApprovalDecisionMessage,
  type IApprovalMirrorMessage,
  type IDispatchResultMessage,
  type IDispatchableDevice,
  type ITaskCancelMessage,
  type ITaskDispatchMessage,
  type ITaskMirrorMessage,
  type TAgentToHubMessage,
  type THubToAgentMessage,
} from '../../common/ai8hub/protocol';
import type { IAgentView, IEnvironmentCapabilities } from '../../common/ai8hub/types';

/** 落盘的凭证文件。 */
interface IAgentStoreFile {
  version: 1;
  hubUrl?: string;
  deviceId?: string;
  token?: string;
  deviceName?: string;
  enabled?: boolean;
}

export interface IAgentHostCallbacks {
  onViewChanged?: (view: IAgentView) => void;
  onTaskAccepted?: (message: { taskId: string; conversationId: string }) => void;
  onTaskEvent?: (message: { taskId: string; seq: number; kind: string; text: string }) => void;
  onTaskDone?: (message: { taskId: string; conversationId?: string; summary?: string }) => void;
  onTaskFailed?: (message: { taskId: string; reason: string }) => void;
  onApprovalRequest?: (message: {
    approvalId: string;
    taskId: string;
    callId: string;
    msgId?: string;
    summary: string;
    options: { value: string; label: string }[];
  }) => void;
  /** 调度中心镜像过来的任务进度 —— 也就是「我派出去的那条活」在别人的机器上跑得怎么样 */
  onRemoteTaskMirror?: (message: ITaskMirrorMessage) => void;
  /** 我派出去的任务在对面等人确认，需要我这边点一下 */
  onRemoteApproval?: (message: IApprovalMirrorMessage) => void;
}

export interface IAgentHostOptions {
  dataDir: string;
  callbacks?: IAgentHostCallbacks;
  /** 本机 aioncore 的 HTTP 基址。默认读主进程全局的 __backendPort。 */
  resolveBackendBaseUrl?: () => string;
}

/** 一个正在跑的任务。 */
interface IRunningTask {
  taskId: string;
  conversationId?: string;
  cancelled: boolean;
  startedAt: number;
  lastPollAt: number;
  pollTimer: NodeJS.Timeout | null;
  /** 已经报告过的事件文案，用来去重（aioncore 会重发同样的内容） */
  reportedText: Set<string>;
  /** 只在第一次遇到确认卡片时报告，避免刷屏 */
  approvalAsked: boolean;
  approvalTimer: NodeJS.Timeout | null;
  pendingApproval?: { approvalId: string; callId: string; msgId?: string; options: string[] };
}

const DEFAULT_RECONNECT_MIN = 1000;
const DEFAULT_RECONNECT_MAX = 30_000;
const TASK_POLL_INTERVAL = 1500;
const TASK_TIMEOUT_MS = 30 * 60 * 1000;
/** 等调度中心确认「派单已转交」的上限。超过了就当失败，别让按钮转圈转到天荒地老。 */
const DISPATCH_REPLY_TIMEOUT_MS = 20_000;

export class AgentHost {
  private readonly opts: IAgentHostOptions;
  private readonly storePath: string;
  private store: IAgentStoreFile = { version: 1 };

  private socket: WebSocket | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectDelay = DEFAULT_RECONNECT_MIN;
  private closing = false;

  private connected = false;
  private lastError: string | undefined;
  private lastConnectedAt: number | undefined;
  private readonly tasks = new Map<string, IRunningTask>();
  private eventSeq = 0;
  private approvalSeq = 0;

  /** 调度中心推来的设备表（不含自己）—— 非调度中心的那台机器靠它填派单下拉 */
  private remoteDevices: IDispatchableDevice[] = [];
  /** 还没收到答复的派单请求 */
  private readonly pendingDispatch = new Map<
    string,
    { resolve: (result: IDispatchResultMessage) => void; timer: NodeJS.Timeout }
  >();
  private dispatchSeq = 0;

  constructor(opts: IAgentHostOptions) {
    this.opts = opts;
    this.storePath = path.join(opts.dataDir, 'ai8-agent.json');
    this.loadFromDisk();
  }

  // -------------------------------------------------------------------------
  // 视图
  // -------------------------------------------------------------------------

  getView(): IAgentView {
    return {
      enabled: this.store.enabled === true,
      hubUrl: this.store.hubUrl,
      connected: this.connected,
      deviceName: this.store.deviceName ?? defaultDeviceName(),
      deviceId: this.store.deviceId,
      lastError: this.lastError,
      lastConnectedAt: this.lastConnectedAt,
      busy: this.tasks.size,
    };
  }

  get token(): string | undefined {
    return this.store.token;
  }

  // -------------------------------------------------------------------------
  // 对等派单：本机也能把活派给调度中心下的其它设备
  // -------------------------------------------------------------------------

  /** 调度中心推来的设备表（已经剔掉自己）。没连上时是空数组。 */
  getRemoteDevices(): IDispatchableDevice[] {
    return this.remoteDevices;
  }

  /**
   * 请调度中心把任务转给某台设备。
   *
   * 一定要有超时：调度中心可能刚好在重启，「永远等下去」的 Promise 会把
   * UI 上的按钮永久钉在 loading 状态。
   */
  requestDispatch(params: {
    targetDeviceId: string;
    prompt: string;
    title: string;
    cwd?: string;
  }): Promise<IDispatchResultMessage> {
    this.dispatchSeq += 1;
    const requestId = `req_${Date.now().toString(36)}_${this.dispatchSeq.toString(36)}`;

    if (!this.connected) {
      return Promise.resolve({
        t: 'dispatch.result',
        requestId,
        ok: false,
        error: '还没连上调度中心',
      });
    }

    return new Promise<IDispatchResultMessage>((resolve) => {
      const finish = (result: IDispatchResultMessage) => {
        const pending = this.pendingDispatch.get(requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pendingDispatch.delete(requestId);
        resolve(result);
      };

      const timer = setTimeout(() => {
        finish({
          t: 'dispatch.result',
          requestId,
          ok: false,
          error: '调度中心没有在 20 秒内答复，请检查连接',
        });
      }, DISPATCH_REPLY_TIMEOUT_MS);
      timer.unref?.();

      this.pendingDispatch.set(requestId, { resolve, timer });

      const sent = this.send({
        t: 'dispatch.request',
        requestId,
        targetDeviceId: params.targetDeviceId,
        prompt: params.prompt,
        title: params.title,
        cwd: params.cwd,
      });
      if (!sent) {
        finish({ t: 'dispatch.result', requestId, ok: false, error: '连接已断开' });
      }
    });
  }

  /** 取消自己派出去的任务（只能取消自己派的，调度中心会核对发起方身份） */
  cancelRemoteTask(taskId: string): void {
    this.send({ t: 'task.cancel.request', taskId });
  }

  /** 远程审批：把决定发回调度中心，由它转给真正在跑任务的那台机器 */
  decideRemoteApproval(approvalId: string, outcome: string): void {
    this.send({ t: 'approval.decide.request', approvalId, outcome });
  }

  /** 连接断开时把所有悬着的派单请求一次性失败掉，别让调用方等到超时 */
  private failPendingDispatches(reason: string): void {
    // 直接迭代：删掉当前项不会让 Map 迭代器失效。
    for (const [requestId, pending] of this.pendingDispatch) {
      clearTimeout(pending.timer);
      this.pendingDispatch.delete(requestId);
      pending.resolve({ t: 'dispatch.result', requestId, ok: false, error: reason });
    }
  }

  get deviceId(): string | undefined {
    return this.store.deviceId;
  }

  // -------------------------------------------------------------------------
  // 配置
  // -------------------------------------------------------------------------

  /**
   * 设定要连哪个 hub。
   *
   * `pairingCode` 只在首配时给；之后一律靠本地已存的 token 重连。
   * 换 hub 地址会清掉旧凭证 —— 旧 hub 的 token 在新 hub 上没有意义，
   * 留着只会让人困惑「为什么一直认证失败」。
   */
  configure(params: { enabled: boolean; hubUrl?: string; deviceName?: string; pairingCode?: string }): void {
    const previousHub = this.store.hubUrl;
    const nextHub = params.hubUrl?.trim();

    if (nextHub && nextHub !== previousHub) {
      this.store.token = undefined;
      this.store.deviceId = undefined;
    }
    if (params.pairingCode) {
      // 首配时明确要求重新拿凭证，宁可多交换一次也不要复用可能过期的 token。
      this.store.token = undefined;
      this.store.deviceId = undefined;
    }

    this.store.enabled = params.enabled;
    if (nextHub) this.store.hubUrl = nextHub;
    if (params.deviceName?.trim()) this.store.deviceName = params.deviceName.trim();

    this.saveToDisk();
    this.emitView();

    if (this.store.enabled && this.store.hubUrl) {
      this.connect(params.pairingCode ? normalizePairingCode(params.pairingCode) : undefined);
    } else {
      this.disconnect();
    }
  }

  // -------------------------------------------------------------------------
  // 连接
  // -------------------------------------------------------------------------

  connect(pairingCode?: string): void {
    this.closing = false;
    const hubUrl = this.store.hubUrl;
    if (!hubUrl) {
      this.lastError = '还没有填写调度中心地址';
      this.emitView();
      return;
    }
    if (!this.store.token && !pairingCode) {
      this.lastError = '还没有配对：需要调度中心生成的配对码';
      this.emitView();
      return;
    }

    this.teardownSocket();

    const url = buildWsUrl(hubUrl);
    let socket: WebSocket;
    try {
      socket = new WebSocket(url, { handshakeTimeout: 10_000 });
    } catch (error) {
      this.lastError = `连接地址不合法：${String(error)}`;
      this.emitView();
      return;
    }
    this.socket = socket;

    socket.on('open', () => {
      // 握手成功不代表认证明白，真正的成功以 hello-ok 为准。
      socket.send(
        JSON.stringify({
          t: 'hello',
          v: HUB_PROTOCOL_VERSION,
          pairingCode,
          token: pairingCode ? undefined : this.store.token,
          deviceId: this.store.deviceId,
          name: this.store.deviceName ?? defaultDeviceName(),
          capabilities: this.collectCapabilities(),
        } satisfies TAgentToHubMessage)
      );
    });

    socket.on('message', (data) => {
      const decoded = decodeFrame(data.toString(), 'hub-to-agent');
      if ('ignored' in decoded) {
        // 调度中心比本机新，发了还不认识的帧类型（例如先升级了调度中心、
        // 执行端还是老版本时的 devices.snapshot）。
        //
        // 这里**必须**忽略而不是断连：断连会让老机器陷入
        // 「连上 → 收到新帧 → 断开 → 重连」的循环，用户看到的现象就是
        // 「远程一直连不上」，而且在新版本装好之前永远连不上。
        // 老版本不认识新功能，安静地少一个功能，比彻底断线好得多。
        console.warn('[ai8-agent] ignoring unknown frame type', decoded.ignored);
        return;
      }
      if ('reason' in decoded) {
        // 只有真坏了才断：JSON 坏、或者认识的类型字段残缺 —— 那是两端协议真不一致。
        this.lastError = `调度中心发来无法解析的帧：${decoded.reason}`;
        this.emitView();
        socket.close();
        return;
      }
      this.handleHubMessage(decoded.value);
    });

    socket.on('close', () => {
      const wasConnected = this.connected;
      this.connected = false;
      this.stopHeartbeat();
      // 悬着的派单请求立刻失败，别让界面等满 20 秒
      this.failPendingDispatches('与调度中心的连接断开了');
      if (wasConnected) this.emitView();
      if (!this.closing && this.store.enabled) this.scheduleReconnect();
    });

    socket.on('error', (error) => {
      this.lastError = error.message;
      this.emitView();
    });
  }

  disconnect(): void {
    this.closing = true;
    this.stopHeartbeat();
    this.failPendingDispatches('已断开与调度中心的连接');
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.teardownSocket();
    this.connected = false;
    this.emitView();
  }

  private teardownSocket(): void {
    const socket = this.socket;
    this.socket = null;
    if (!socket) return;
    socket.removeAllListeners();
    try {
      socket.close();
    } catch {
      // 已经断了。
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    const delay = this.reconnectDelay;
    // 指数退避 + 上限，避免一台离线机器对 hub 形成拒绝服务。
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, DEFAULT_RECONNECT_MAX);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.store.enabled && !this.closing) this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private handleHubMessage(message: THubToAgentMessage): void {
    switch (message.t) {
      case 'hello-ok': {
        this.connected = true;
        this.lastError = undefined;
        this.lastConnectedAt = Date.now();
        this.reconnectDelay = DEFAULT_RECONNECT_MIN;
        this.store.deviceId = message.deviceId;
        this.store.token = message.token;
        this.saveToDisk();
        this.startHeartbeat(message.heartbeatIntervalMs);
        this.emitView();
        return;
      }
      case 'hello-err': {
        // 认证类错误不重连：重试一万次也不会变对，只会把 hub 的日志刷满。
        this.closing = true;
        this.connected = false;
        this.lastError = `配对失败：${message.message}`;
        this.store.token = undefined;
        this.store.deviceId = undefined;
        this.saveToDisk();
        this.emitView();
        return;
      }
      case 'task.dispatch':
        void this.runTask(message);
        return;
      case 'task.cancel':
        void this.cancelTask(message);
        return;
      case 'approval.decision':
        void this.applyDecision(message);
        return;
      case 'devices.snapshot':
        // 调度中心推来的「还能派给谁」的名单。直接覆盖，不做增量合并 ——
        // 快照本来就该是全量，合并反而会把已经解绑的设备留在列表里。
        this.remoteDevices = message.devices;
        this.emitView();
        return;
      case 'dispatch.result': {
        const pending = this.pendingDispatch.get(message.requestId);
        if (!pending) return;
        this.pendingDispatch.delete(message.requestId);
        pending.resolve(message);
        return;
      }
      case 'task.mirror':
        this.opts.callbacks?.onRemoteTaskMirror?.(message);
        return;
      case 'approval.mirror':
        this.opts.callbacks?.onRemoteApproval?.(message);
        return;
      case 'ping':
        this.send({ t: 'pong', ts: Date.now() });
        return;
      default:
        return;
    }
  }

  private startHeartbeat(intervalMs: number): void {
    this.stopHeartbeat();
    const interval = Math.max(5000, intervalMs || HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer = setInterval(() => {
      this.send({ t: 'heartbeat', ts: Date.now(), busy: this.tasks.size });
    }, interval);
    this.heartbeatTimer.unref?.();
    // 立刻发一次，让 hub 侧尽快把状态从 pending 变成 ready。
    this.send({ t: 'heartbeat', ts: Date.now(), busy: this.tasks.size });
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private send(message: TAgentToHubMessage): boolean {
    const socket = this.socket;
    if (!socket || socket.readyState !== socket.OPEN) return false;
    try {
      socket.send(JSON.stringify(message));
      return true;
    } catch (error) {
      console.warn('[ai8-agent] send failed', error);
      return false;
    }
  }

  private emitView(): void {
    this.opts.callbacks?.onViewChanged?.(this.getView());
  }

  private collectCapabilities(): IEnvironmentCapabilities {
    return {
      platform: platform(),
      hostname: hostname(),
      // v1 不上报具体 MCP 清单：读它需要解析 aioncore 的配置，那条链路还没打通。
      // 空数组表示「不声明能力」，派单侧的 requiredSkills 预检因此不会误判为通过。
      skills: [],
      workspaces: [],
    };
  }

  // -------------------------------------------------------------------------
  // 任务执行
  // -------------------------------------------------------------------------

  private async runTask(message: ITaskDispatchMessage): Promise<void> {
    if (this.tasks.has(message.taskId)) {
      // 重复派单：直接拒绝而不是覆盖，覆盖会让第一个任务失控。
      this.send({ t: 'task.failed', taskId: message.taskId, reason: '同一个任务 id 已经在执行中' });
      return;
    }

    const task: IRunningTask = {
      taskId: message.taskId,
      cancelled: false,
      startedAt: Date.now(),
      lastPollAt: 0,
      pollTimer: null,
      reportedText: new Set(),
      approvalAsked: false,
      approvalTimer: null,
    };
    this.tasks.set(message.taskId, task);
    this.emitView();

    try {
      const conversationId = await this.createConversation(message.title);
      task.conversationId = conversationId;
      this.send({ t: 'task.accepted', taskId: message.taskId, conversationId });

      await this.sendPrompt(conversationId, message.prompt);
      this.emitTaskEvent(task, 'status', '已在执行端开始运行');
      this.startPolling(task);
    } catch (error) {
      this.finishTask(task, 'failed', `启动失败：${errorText(error)}`);
    }
  }

  private startPolling(task: IRunningTask): void {
    const tick = async () => {
      if (task.cancelled || !this.tasks.has(task.taskId)) return;
      if (Date.now() - task.startedAt > TASK_TIMEOUT_MS) {
        await this.cancelConversation(task);
        this.finishTask(task, 'failed', '超过 30 分钟仍未结束，已取消');
        return;
      }
      try {
        await this.pollOnce(task);
      } catch (error) {
        this.emitTaskEvent(task, 'log', `轮询出错：${errorText(error)}`);
      }
      if (task.cancelled || !this.tasks.has(task.taskId)) return;
      task.pollTimer = setTimeout(() => void tick(), TASK_POLL_INTERVAL);
      task.pollTimer.unref?.();
    };
    void tick();
  }

  private async pollOnce(task: IRunningTask): Promise<void> {
    const conversationId = task.conversationId;
    if (!conversationId) return;

    const detail = await this.request('GET', `/api/conversations/${encodeURIComponent(conversationId)}`);
    const status = pickString(detail, ['status', 'data.status']);

    const messages = await this.request('GET', `/api/conversations/${encodeURIComponent(conversationId)}/messages`);
    const list = pickArray(messages);

    for (const item of list) {
      const text = extractText(item);
      if (!text) continue;
      // aioncore 每次返回全量消息，所以靠文本去重而不是靠 id —— id 在某些消息上不稳定。
      if (task.reportedText.has(text)) continue;
      task.reportedText.add(text);
      this.emitTaskEvent(task, 'message', text);
    }

    // 待确认：只报一次，避免每次轮询都弹。
    if (!task.approvalAsked) {
      const pending = findPendingConfirmation(list);
      if (pending) {
        task.approvalAsked = true;
        this.askApproval(task, pending);
      }
    }

    if (status === 'finished') {
      this.finishTask(task, 'done', undefined, conversationId);
    }
  }

  private askApproval(
    task: IRunningTask,
    pending: { callId: string; msgId?: string; summary: string; options: { value: string; label: string }[] }
  ): void {
    this.approvalSeq += 1;
    const approvalId = `ap_${task.taskId}_${this.approvalSeq}`;
    task.pendingApproval = {
      approvalId,
      callId: pending.callId,
      msgId: pending.msgId,
      options: pending.options.map((option) => option.value),
    };

    this.send({
      t: 'approval.request',
      approvalId,
      taskId: task.taskId,
      callId: pending.callId,
      msgId: pending.msgId,
      summary: pending.summary,
      options: pending.options,
    });
    this.opts.callbacks?.onApprovalRequest?.({
      approvalId,
      taskId: task.taskId,
      callId: pending.callId,
      msgId: pending.msgId,
      summary: pending.summary,
      options: pending.options,
    });

    // 超时 = 拒绝。fail-closed，不给「没人管就自动放行」留口子。
    task.approvalTimer = setTimeout(() => {
      if (!task.pendingApproval) return;
      task.pendingApproval = undefined;
      this.emitTaskEvent(task, 'status', '确认请求超时未处理，已按拒绝处理');
      void this.applyOutcome(task, pending.callId, pending.msgId, 'cancel');
    }, APPROVAL_TIMEOUT_MS);
    task.approvalTimer.unref?.();
  }

  private async applyDecision(message: IApprovalDecisionMessage): Promise<void> {
    const task = this.tasks.get(message.taskId);
    if (!task) return;
    const pending = task.pendingApproval;
    if (!pending || pending.approvalId !== message.approvalId) {
      // 过期或不属于本任务的决定，直接忽略 —— 别拿一个旧决定去放行新动作。
      return;
    }
    if (!pending.options.includes(message.outcome)) {
      // 派单方传了执行端没给的选项。按拒绝处理并记录下来。
      this.emitTaskEvent(task, 'status', `收到了非法确认选项「${message.outcome}」，已按拒绝处理`);
      task.pendingApproval = undefined;
      await this.applyOutcome(task, pending.callId, pending.msgId, 'cancel');
      return;
    }
    task.pendingApproval = undefined;
    if (task.approvalTimer) {
      clearTimeout(task.approvalTimer);
      task.approvalTimer = null;
    }
    await this.applyOutcome(task, pending.callId, pending.msgId, message.outcome);
  }

  private async applyOutcome(
    task: IRunningTask,
    callId: string,
    msgId: string | undefined,
    outcome: string
  ): Promise<void> {
    const conversationId = task.conversationId;
    if (!conversationId) return;
    try {
      await this.request(
        'POST',
        `/api/conversations/${encodeURIComponent(conversationId)}/confirmations/${encodeURIComponent(callId)}/confirm`,
        { msg_id: msgId, data: outcome }
      );
      this.emitTaskEvent(task, 'status', `已回传确认结果：${outcome}`);
      // 允许继续跑之后要重新允许它再报下一个确认。
      task.approvalAsked = false;
    } catch (error) {
      this.emitTaskEvent(task, 'log', `回传确认失败：${errorText(error)}`);
      this.finishTask(task, 'failed', `回传确认失败：${errorText(error)}`);
    }
  }

  private async cancelTask(message: ITaskCancelMessage): Promise<void> {
    const task = this.tasks.get(message.taskId);
    if (!task) return;
    task.cancelled = true;
    if (task.pollTimer) clearTimeout(task.pollTimer);
    if (task.approvalTimer) clearTimeout(task.approvalTimer);
    await this.cancelConversation(task);
    this.finishTask(task, 'cancelled', '已被派单方取消');
  }

  private finishTask(
    task: IRunningTask,
    outcome: 'done' | 'failed' | 'cancelled',
    reason?: string,
    conversationId?: string
  ): void {
    if (!this.tasks.has(task.taskId)) return;
    this.tasks.delete(task.taskId);
    if (task.pollTimer) clearTimeout(task.pollTimer);
    if (task.approvalTimer) clearTimeout(task.approvalTimer);

    if (outcome === 'done') {
      this.send({ t: 'task.done', taskId: task.taskId, conversationId, summary: reason });
      this.opts.callbacks?.onTaskDone?.({ taskId: task.taskId, conversationId, summary: reason });
    } else {
      this.send({ t: 'task.failed', taskId: task.taskId, reason: reason ?? '未知原因' });
      this.opts.callbacks?.onTaskFailed?.({ taskId: task.taskId, reason: reason ?? '未知原因' });
    }
    this.emitView();
  }

  private emitTaskEvent(task: IRunningTask, kind: 'status' | 'message' | 'log', text: string): void {
    this.eventSeq += 1;
    this.send({ t: 'task.event', taskId: task.taskId, seq: this.eventSeq, kind, text });
    this.opts.callbacks?.onTaskEvent?.({ taskId: task.taskId, seq: this.eventSeq, kind, text });
  }

  // -------------------------------------------------------------------------
  // 本机 aioncore REST
  // -------------------------------------------------------------------------

  private backendBaseUrl(): string {
    if (this.opts.resolveBackendBaseUrl) return this.opts.resolveBackendBaseUrl();
    const port = (globalThis as typeof globalThis & { __backendPort?: number }).__backendPort;
    return `http://127.0.0.1:${port ?? 13400}`;
  }

  private async request(method: 'GET' | 'POST', pathname: string, body?: unknown): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    try {
      // 先建 init、再按需补 headers/body。
      // 不要在对象字面量里写 `body: hasBody ? ... : undefined` ——
      // 静态检查会认成「GET 请求带了 body」，直接判错。
      const init: RequestInit = { method, signal: controller.signal };
      if (body !== undefined) {
        init.headers = { 'content-type': 'application/json' };
        init.body = JSON.stringify(body);
      }
      const response = await fetch(`${this.backendBaseUrl()}${pathname}`, init);
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`${method} ${pathname} -> ${response.status} ${text.slice(0, 200)}`);
      }
      if (response.status === 204) return undefined;
      return await response.json();
    } finally {
      clearTimeout(timer);
    }
  }

  private async createConversation(title: string): Promise<string> {
    const payload = {
      type: 'acp',
      name: title.slice(0, 120),
      extra: { ai8Remote: true, ai8StartedAt: Date.now() },
    };
    const created = await this.request('POST', '/api/conversations', payload);
    const id = pickString(created, ['id', 'data.id', 'conversationId', 'data.conversationId']);
    if (!id) throw new Error('创建对话后没有拿到对话 id');
    return id;
  }

  private async sendPrompt(conversationId: string, prompt: string): Promise<void> {
    await this.request('POST', `/api/conversations/${encodeURIComponent(conversationId)}/messages`, {
      content: prompt,
      files: [],
    });
  }

  private async cancelConversation(task: IRunningTask): Promise<void> {
    if (!task.conversationId) return;
    try {
      await this.request('POST', `/api/conversations/${encodeURIComponent(task.conversationId)}/cancel`);
    } catch (error) {
      console.warn('[ai8-agent] cancel failed', error);
    }
  }

  // -------------------------------------------------------------------------
  // 持久化
  // -------------------------------------------------------------------------

  private loadFromDisk(): void {
    try {
      const raw = fs.readFileSync(this.storePath, 'utf8');
      const parsed = JSON.parse(raw) as IAgentStoreFile;
      if (parsed && parsed.version === 1) this.store = parsed;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') console.warn('[ai8-agent] 凭证文件读取失败', error);
    }
  }

  private saveToDisk(): void {
    try {
      fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
      const tmp = `${this.storePath}.tmp`;
      // 权限 0600：这里存着能让别人调度本机的凭证，不能给同机其他用户读。
      fs.writeFileSync(tmp, JSON.stringify(this.store, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.storePath);
    } catch (error) {
      console.warn('[ai8-agent] 凭证文件写入失败', error);
    }
  }

  /** 关闭时清理定时器，避免退出被拖住。 */
  dispose(): void {
    this.disconnect();
    for (const task of this.tasks.values()) {
      if (task.pollTimer) clearTimeout(task.pollTimer);
      if (task.approvalTimer) clearTimeout(task.approvalTimer);
    }
    this.tasks.clear();
  }
}

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------

export function defaultDeviceName(): string {
  return hostname() || 'AI8 设备';
}

/**
 * 把用户填的地址收敛成 ws(s) 地址。
 *
 * 用户会填 `192.168.1.5:25810`、`http://x`、`ws://x/api/...` 各种形态，
 * 全部在这里归一，别指望渲染进程填对。
 */
export function buildWsUrl(input: string): string {
  const trimmed = input.trim();
  let url: URL;
  try {
    url = new URL(trimmed.includes('://') ? trimmed : `ws://${trimmed}`);
  } catch {
    throw new Error(`地址不合法：${input}`);
  }
  if (url.protocol === 'http:') url.protocol = 'ws:';
  if (url.protocol === 'https:') url.protocol = 'wss:';
  if (url.pathname === '/' || url.pathname === '') url.pathname = HUB_WS_PATH;
  return url.toString();
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** 从可能嵌套 `{data: ...}` 的响应里取字符串。 */
function pickString(value: unknown, paths: string[]): string | undefined {
  for (const path of paths) {
    const found = resolvePath(value, path);
    if (typeof found === 'string' && found.length > 0) return found;
  }
  return undefined;
}

function pickArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') {
    for (const key of ['data', 'messages', 'items', 'list']) {
      const candidate = (value as Record<string, unknown>)[key];
      if (Array.isArray(candidate)) return candidate;
    }
  }
  return [];
}

function resolvePath(value: unknown, path: string): unknown {
  let current: unknown = value;
  for (const segment of path.split('.')) {
    if (!current || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/** 尽量从一条消息里挖出可读文本。挖不到就返回空，不抛异常。 */
function extractText(item: unknown): string | undefined {
  if (!item || typeof item !== 'object') return undefined;
  const record = item as Record<string, unknown>;
  const rawContent = record.content ?? record.data;
  let content: unknown = rawContent;
  if (typeof rawContent === 'string') {
    try {
      content = JSON.parse(rawContent);
    } catch {
      return rawContent.trim() || undefined;
    }
  }
  const items = Array.isArray(content) ? content : [content];
  const parts: string[] = [];
  for (const entry of items) {
    if (!entry || typeof entry !== 'object') continue;
    const entryRecord = entry as Record<string, unknown>;
    if (typeof entryRecord.text === 'string') parts.push(entryRecord.text);
    else if (typeof entryRecord.content === 'string') parts.push(entryRecord.content);
  }
  const joined = parts.join('\n').trim();
  return joined || undefined;
}

/**
 * 找出一条「正在等人工确认」的卡片。
 *
 * 只在真的能拿到 call_id 时才返回 —— 拿不到就当没有，宁可让任务慢慢卡住，
 * 也不要发一个点不动的确认请求出去。
 */
export function findPendingConfirmation(list: unknown[]): {
  callId: string;
  msgId?: string;
  summary: string;
  options: { value: string; label: string }[];
} | null {
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const rawContent = record.content;
    const content = typeof rawContent === 'string' ? safeJson(rawContent) : Array.isArray(rawContent) ? rawContent : [];
    if (!Array.isArray(content)) continue;

    for (const entry of content) {
      if (!entry || typeof entry !== 'object') continue;
      const card = entry as Record<string, unknown>;
      if (card.status !== 'Confirming') continue;
      const details = card.confirmationDetails as Record<string, unknown> | undefined;
      const callId = typeof card.call_id === 'string' ? card.call_id : undefined;
      if (!callId || !details) continue;

      const type = typeof details.type === 'string' ? details.type : 'info';
      const summary =
        typeof details.command === 'string'
          ? details.command
          : typeof details.title === 'string'
            ? details.title
            : `需要确认的操作（${type}）`;

      return {
        callId,
        msgId: typeof record.id === 'string' ? record.id : undefined,
        summary,
        options: optionsForConfirmation(type),
      };
    }
  }
  return null;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * 确认卡片的可选项。
 *
 * 这些字面值必须和 aioncore / 渲染进程的 `ToolConfirmationOutcome` 完全一致，
 * 因为最终会作为 `confirm_key` 原样回传。写错一个字符，确认就会失败。
 */
export function optionsForConfirmation(type: string): { value: string; label: string }[] {
  if (type === 'mcp') {
    return [
      { value: 'proceed_once', label: '仅本次允许' },
      { value: 'proceed_always_tool', label: '总是允许这个工具' },
      { value: 'proceed_always_server', label: '总是允许这个服务' },
      { value: 'cancel', label: '拒绝' },
    ];
  }
  if (type === 'edit' || type === 'exec') {
    return [
      { value: 'proceed_once', label: '仅本次允许' },
      { value: 'proceed_always', label: '总是允许' },
      { value: 'cancel', label: '拒绝' },
    ];
  }
  return [
    { value: 'proceed_once', label: '继续' },
    { value: 'cancel', label: '拒绝' },
  ];
}
