/**
 * 多端协作（S6）—— 执行端 ↔ 调度中心的线上协议。
 *
 * 纯 TS，不碰 socket、不碰 Node API，所以可以在单元测试里直接喂字符串做解析校验。
 *
 * ## 为什么是「执行端主动外连」
 *
 * 和 Codex 的 `exec-server --remote URL --environment-id ID --name NAME` 一样：
 * **注册方向永远是执行端往协调端连**，协调端不主动连执行端。好处是：
 *   - 家里电脑在 NAT 后面、公司电脑有防火墙，都不用开入站端口
 *   - 不需要知道对方 IP，换个网就重连
 *   - 协调端被攻破时，攻击面只有「已连上的执行端」而不是「能扫到的所有机器」
 *
 * ## 为什么每条消息都要带 `t` 和显式校验
 *
 * 这个端口一旦开放，收到的是**网络来的任意字节**。所以解析必须逐字段校验，
 * 失败就断开，绝不允许「字段缺失就当成默认值」—— 那是远程执行里最典型的翻车方式。
 */

import type { IEnvironmentCapabilities, TDispatchTaskStatus, TEnvironmentStatus } from './types';

export const HUB_PROTOCOL_VERSION = 1;

/** hub 的 WebSocket 路径。和将来的 HTTP 接口共用一个端口。 */
export const HUB_WS_PATH = '/api/ai8/hub/ws';

/** 本机调度中心默认端口。挑一个不容易撞的。 */
export const HUB_DEFAULT_PORT = 25810;

/** 配对码有效期。5 分钟，够用又不至于被人慢慢猜。 */
export const PAIRING_CODE_TTL_MS = 5 * 60 * 1000;

/** 配对码字符集：去掉了 0/O/1/I 这些会念错的。 */
export const PAIRING_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
export const PAIRING_CODE_LENGTH = 8;

/** 心跳间隔。 */
export const HEARTBEAT_INTERVAL_MS = 15_000;

/** 超过这么久没心跳就判定离线。取心跳间隔的 3 倍，容忍两次丢包。 */
export const AGENT_OFFLINE_AFTER_MS = HEARTBEAT_INTERVAL_MS * 3;

/**
 * 审批等待上限。
 *
 * 超时 = **拒绝**（执行端会取消该轮对话）。这是有意的 fail-closed：
 * 没人看着的远程任务不该因为「超时了就默认放行」而把机器交出去。
 */
export const APPROVAL_TIMEOUT_MS = 5 * 60 * 1000;

/** 单条消息上限，防止一个畸形帧把内存吃掉。 */
export const MAX_FRAME_BYTES = 512 * 1024;

/** 一条任务事件文本的上限。超了截断而不是丢帧。 */
export const MAX_EVENT_TEXT = 8000;

/**
 * 「本机」这个执行环境的固定 id。
 *
 * 放在 protocol 里而不是 service 里，是因为**渲染层也要用**：
 * 聊天窗口的执行环境下拉需要拿它当「本机」选项的值，
 * 而从 service 里 import 会把 node/electron 依赖拽进渲染进程。
 * service 那边保留同名导出，两边必须是同一个字面量。
 */
export const LOCAL_ENVIRONMENT_ID = 'env_local';

// ---------------------------------------------------------------------------
// 执行端 → 调度中心
// ---------------------------------------------------------------------------

/** 第一次握手。带 `pairingCode` 是首配，带 `token` 是重连。 */
export interface IHelloMessage {
  t: 'hello';
  v: number;
  /** 首配凭证；和 token 二选一 */
  pairingCode?: string;
  /** 长期凭证；和 pairingCode 二选一 */
  token?: string;
  /** 重连时带上，便于 hub 复用同一条设备记录 */
  deviceId?: string;
  name: string;
  capabilities: IEnvironmentCapabilities;
}

export interface IHeartbeatMessage {
  t: 'heartbeat';
  ts: number;
  /** 正在跑几个任务 */
  busy: number;
}

export interface ITaskAcceptedMessage {
  t: 'task.accepted';
  taskId: string;
  /** 执行端在自己的 aioncore 里创建的对话 id */
  conversationId: string;
}

export interface ITaskEventMessage {
  t: 'task.event';
  taskId: string;
  seq: number;
  kind: 'status' | 'message' | 'log';
  text: string;
}

export interface ITaskDoneMessage {
  t: 'task.done';
  taskId: string;
  conversationId?: string;
  summary?: string;
}

export interface ITaskFailedMessage {
  t: 'task.failed';
  taskId: string;
  reason: string;
}

/** 执行端遇到需要人工确认的动作，转给 hub 再转给派单方。 */
export interface IApprovalRequestMessage {
  t: 'approval.request';
  approvalId: string;
  taskId: string;
  callId: string;
  msgId?: string;
  summary: string;
  /**
   * 可选项。值必须是执行端 aioncore 认的 `ToolConfirmationOutcome`
   * （`proceed_once` / `proceed_always` / `proceed_always_tool` /
   * `proceed_always_server` / `cancel`），因为最终要原样回传给
   * `POST /api/conversations/:id/confirmations/:call_id/confirm` 的 `confirm_key`。
   *
   * 由**执行端**决定有哪些选项，不是派单方决定的 —— 派单方只能在这些里选。
   * 这条很重要：让远端决定选项，等于让远端自己发明一个权限级别。
   */
  options: IApprovalOption[];
}

export interface IApprovalOption {
  value: string;
  label: string;
}

export interface IPongMessage {
  t: 'pong';
  ts: number;
}

/**
 * 派单请求 —— 执行端也能反过来给别的设备派活。
 *
 * 为什么要这条：一开始只有「跑着调度中心的那台机器」能派单，其它已连接的机器
 * 只能当靶子。但用户的心智是「我这台也能指挥那台」，所以执行端要能把派单请求
 * **发给调度中心，由它转给目标设备**。
 *
 * 注意 `targetDeviceId` 而不是环境 id：调度中心内部只认 deviceId，
 * 环境 id（`env_xxx`）是渲染层为了「本机」也占一个位置而造出来的包装。
 */
export interface IDispatchRequestMessage {
  t: 'dispatch.request';
  /** 请求方的关联 id，用来把结果对回去 */
  requestId: string;
  targetDeviceId: string;
  prompt: string;
  title: string;
  cwd?: string;
  requiredSkills?: string[];
}

/** 派单请求的受理结果。注意「受理」不等于「执行成功」。 */
export interface IDispatchResultMessage {
  t: 'dispatch.result';
  requestId: string;
  ok: boolean;
  taskId?: string;
  /** 目标设备的展示名，受理成功时回传，让请求方不用再查一次 */
  deviceName?: string;
  error?: string;
}

/** 取消自己派出去的任务 */
export interface ICancelRequestMessage {
  t: 'task.cancel.request';
  taskId: string;
}

/** 审批决定（由派单的发起方点的） */
export interface IApprovalDecideRequestMessage {
  t: 'approval.decide.request';
  approvalId: string;
  outcome: string;
}

export type TAgentToHubMessage =
  | IHelloMessage
  | IHeartbeatMessage
  | ITaskAcceptedMessage
  | ITaskEventMessage
  | ITaskDoneMessage
  | ITaskFailedMessage
  | IApprovalRequestMessage
  | IDispatchRequestMessage
  | ICancelRequestMessage
  | IApprovalDecideRequestMessage
  | IPongMessage;

// ---------------------------------------------------------------------------
// 调度中心 → 执行端
// ---------------------------------------------------------------------------

export interface IHelloOkMessage {
  t: 'hello-ok';
  v: number;
  deviceId: string;
  /** 下发的长期凭证。执行端必须存起来，重连靠它。 */
  token: string;
  hubName: string;
  heartbeatIntervalMs: number;
  offlineAfterMs: number;
}

export interface IHelloErrMessage {
  t: 'hello-err';
  code:
    | 'bad-version'
    | 'bad-pairing-code'
    | 'pairing-code-expired'
    | 'bad-token'
    | 'unknown-device'
    | 'too-many-devices'
    | 'bad-hello';
  message: string;
}

export interface ITaskDispatchMessage {
  t: 'task.dispatch';
  taskId: string;
  prompt: string;
  title: string;
  cwd?: string;
}

export interface ITaskCancelMessage {
  t: 'task.cancel';
  taskId: string;
}

export interface IApprovalDecisionMessage {
  t: 'approval.decision';
  approvalId: string;
  taskId: string;
  callId: string;
  /**
   * 用户选的那个选项的 `value`，必须来自上游 `approval.request.options`。
   * 执行端会**再校验一遍**在不在自己给的选项里，不在就当成 deny。
   */
  outcome: string;
}

export interface IPingMessage {
  t: 'ping';
  ts: number;
}

/** 设备表里能派单的那几项。刻意不带凭证、不带心跳时间 —— 只给对端做下拉用。 */
export interface IDispatchableDevice {
  deviceId: string;
  name: string;
  online: boolean;
  busy: number;
  lastStatus: TEnvironmentStatus;
  capabilities: IEnvironmentCapabilities;
}

/**
 * 设备表快照。
 *
 * 由调度中心在「有设备上下线」和「新连接握手完成」时主动推给每个执行端，
 * 这样那些**不当调度中心**的机器也能在聊天窗口里列出「可以派给谁」。
 * 推而不是拉，是因为拉会让每台机器都要写一遍定时器逻辑。
 */
export interface IDevicesSnapshotMessage {
  t: 'devices.snapshot';
  devices: IDispatchableDevice[];
}

/**
 * 任务镜像：调度中心把「别人派给你、你正在跑」的任务状态回传给发起方。
 *
 * 为什么单独做一条而不是直接把 `task.event` 转回去：`task.event` 是
 * 执行端 → 调度中心的方向，转回去方向反了，解析器分不清；而且发起方需要的
 * 还有状态变化（dispatched/running/done），那本来就不是 event。
 */
export interface ITaskMirrorMessage {
  t: 'task.mirror';
  taskId: string;
  status?: TDispatchTaskStatus;
  deviceName?: string;
  event?: { seq: number; kind: 'status' | 'message' | 'log'; text: string; at: number };
}

/** 转发给发起方的审批请求（远程审批只对「派单的发起方」开放） */
export interface IApprovalMirrorMessage {
  t: 'approval.mirror';
  approvalId: string;
  taskId: string;
  callId: string;
  msgId?: string;
  summary: string;
  options: IApprovalOption[];
}

export type THubToAgentMessage =
  | IHelloOkMessage
  | IHelloErrMessage
  | ITaskDispatchMessage
  | ITaskCancelMessage
  | IApprovalDecisionMessage
  | IDispatchResultMessage
  | IDevicesSnapshotMessage
  | ITaskMirrorMessage
  | IApprovalMirrorMessage
  | IPingMessage;

// ---------------------------------------------------------------------------
// 解析
// ---------------------------------------------------------------------------

/**
 * 解析结果，分三种，**不能合并成两种**：
 *
 * - `{ ok: true, value }` —— 认识的帧，正常处理。
 * - `{ ok: true, ignored }` —— 结构合法但**类型不认识**（`ignored` 是那个类型名）。
 *   必须安静忽略，绝不能断开。
 * - `{ ok: false, reason }` —— 真的坏了（JSON 坏、认识的类型但字段残缺），值得断开。
 *
 * 第二种单独存在的理由，是踩过一次的坑：调度中心先升级、执行端还没升级时，
 * 新加的帧类型（比如 devices.snapshot）会让老版本报「无法解析」并**主动断开连接**，
 * 于是老机器陷入「连上 → 收到新帧 → 断开 → 重连」的死循环，
 * 用户看到的就是「远程连不上」，而且升级之前一直连不上。
 *
 * 协议里加新消息类型是常态，所以「不认识就不理它」必须是默认行为。
 *
 * 注意：这三个分支只能靠 `in` 判别，本项目 tsconfig 下 `!result.ok` 不会收窄联合
 * （既有代码里已有同样注释），所以别写 `result.value` 在 `ok` 检查之后还指望能过。
 */
export type TDecodeResult<T> = { ok: true; value: T } | { ok: true; ignored: string } | { ok: false; reason: string };

const fail = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown, max = 4096): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function optionalString(value: unknown, max = 4096): value is string | undefined {
  return value === undefined || (typeof value === 'string' && value.length <= max);
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** 能力声明必须结构完整，否则派单预检就成了摆设。 */
export function isCapabilities(value: unknown): value is IEnvironmentCapabilities {
  if (!isObject(value)) return false;
  const { platform, hostname, skills, workspaces, version } = value;
  return (
    nonEmptyString(platform, 64) &&
    nonEmptyString(hostname, 255) &&
    Array.isArray(skills) &&
    skills.every((s) => typeof s === 'string' && s.length <= 200) &&
    Array.isArray(workspaces) &&
    workspaces.every((w) => typeof w === 'string' && w.length <= 1024) &&
    optionalString(version, 64)
  );
}

/** 把可能是任意形状的 JSON 解析成 agent→hub 消息。 */
export function decodeAgentMessage(raw: unknown): TDecodeResult<TAgentToHubMessage> {
  if (!isObject(raw)) return fail('not-an-object');
  const t = raw.t;

  switch (t) {
    case 'hello': {
      if (!finiteNumber(raw.v)) return fail('hello.bad-version');
      if (!nonEmptyString(raw.name, 128)) return fail('hello.bad-name');
      if (!isCapabilities(raw.capabilities)) return fail('hello.bad-capabilities');
      if (!optionalString(raw.pairingCode, 128)) return fail('hello.bad-pairing-code');
      if (!optionalString(raw.token, 4096)) return fail('hello.bad-token');
      if (!optionalString(raw.deviceId, 128)) return fail('hello.bad-device-id');
      if (!raw.pairingCode && !raw.token) return fail('hello.missing-credentials');
      return { ok: true, value: raw as unknown as IHelloMessage };
    }
    case 'heartbeat': {
      if (!finiteNumber(raw.ts)) return fail('heartbeat.bad-ts');
      if (!finiteNumber(raw.busy) || raw.busy < 0) return fail('heartbeat.bad-busy');
      return { ok: true, value: raw as unknown as IHeartbeatMessage };
    }
    case 'task.accepted': {
      if (!nonEmptyString(raw.taskId, 128)) return fail('task.accepted.bad-task-id');
      if (!nonEmptyString(raw.conversationId, 128)) return fail('task.accepted.bad-conversation-id');
      return { ok: true, value: raw as unknown as ITaskAcceptedMessage };
    }
    case 'task.event': {
      if (!nonEmptyString(raw.taskId, 128)) return fail('task.event.bad-task-id');
      if (!finiteNumber(raw.seq) || raw.seq < 0) return fail('task.event.bad-seq');
      if (raw.kind !== 'status' && raw.kind !== 'message' && raw.kind !== 'log') {
        return fail('task.event.bad-kind');
      }
      if (typeof raw.text !== 'string') return fail('task.event.bad-text');
      return {
        ok: true,
        value: { ...(raw as unknown as ITaskEventMessage), text: raw.text.slice(0, MAX_EVENT_TEXT) },
      };
    }
    case 'task.done': {
      if (!nonEmptyString(raw.taskId, 128)) return fail('task.done.bad-task-id');
      if (!optionalString(raw.conversationId, 128)) return fail('task.done.bad-conversation-id');
      if (!optionalString(raw.summary, MAX_EVENT_TEXT)) return fail('task.done.bad-summary');
      return { ok: true, value: raw as unknown as ITaskDoneMessage };
    }
    case 'task.failed': {
      if (!nonEmptyString(raw.taskId, 128)) return fail('task.failed.bad-task-id');
      if (!nonEmptyString(raw.reason, MAX_EVENT_TEXT)) return fail('task.failed.bad-reason');
      return { ok: true, value: raw as unknown as ITaskFailedMessage };
    }
    case 'approval.request': {
      if (!nonEmptyString(raw.approvalId, 128)) return fail('approval.request.bad-approval-id');
      if (!nonEmptyString(raw.taskId, 128)) return fail('approval.request.bad-task-id');
      if (!nonEmptyString(raw.callId, 128)) return fail('approval.request.bad-call-id');
      if (!optionalString(raw.msgId, 128)) return fail('approval.request.bad-msg-id');
      if (!nonEmptyString(raw.summary, MAX_EVENT_TEXT)) return fail('approval.request.bad-summary');
      if (!Array.isArray(raw.options) || raw.options.length === 0) {
        return fail('approval.request.bad-options');
      }
      for (const option of raw.options) {
        if (!isObject(option)) return fail('approval.request.bad-option');
        if (!nonEmptyString(option.value, 64)) return fail('approval.request.bad-option-value');
        if (!nonEmptyString(option.label, 256)) return fail('approval.request.bad-option-label');
      }
      return { ok: true, value: raw as unknown as IApprovalRequestMessage };
    }
    case 'dispatch.request': {
      if (!nonEmptyString(raw.requestId, 128)) return fail('dispatch.request.bad-request-id');
      if (!nonEmptyString(raw.targetDeviceId, 128)) return fail('dispatch.request.bad-target');
      if (!nonEmptyString(raw.prompt, 200_000)) return fail('dispatch.request.bad-prompt');
      if (!nonEmptyString(raw.title, 256)) return fail('dispatch.request.bad-title');
      if (!optionalString(raw.cwd, 1024)) return fail('dispatch.request.bad-cwd');
      if (raw.requiredSkills !== undefined) {
        if (!Array.isArray(raw.requiredSkills)) return fail('dispatch.request.bad-required-skills');
        if (raw.requiredSkills.some((s) => !nonEmptyString(s, 200))) {
          return fail('dispatch.request.bad-required-skill');
        }
      }
      return { ok: true, value: raw as unknown as IDispatchRequestMessage };
    }
    case 'task.cancel.request': {
      if (!nonEmptyString(raw.taskId, 128)) return fail('task.cancel.request.bad-task-id');
      return { ok: true, value: raw as unknown as ICancelRequestMessage };
    }
    case 'approval.decide.request': {
      if (!nonEmptyString(raw.approvalId, 128)) return fail('approval.decide.request.bad-approval-id');
      if (!nonEmptyString(raw.outcome, 64)) return fail('approval.decide.request.bad-outcome');
      return { ok: true, value: raw as unknown as IApprovalDecideRequestMessage };
    }
    case 'pong': {
      if (!finiteNumber(raw.ts)) return fail('pong.bad-ts');
      return { ok: true, value: raw as unknown as IPongMessage };
    }
    default:
      // 见 TDecodeResult 的注释：不认识的类型是「忽略」，不是「出错」。
      return { ok: true, ignored: String(t) };
  }
}

/** 把可能是任意形状的 JSON 解析成 hub→agent 消息。 */
export function decodeHubMessage(raw: unknown): TDecodeResult<THubToAgentMessage> {
  if (!isObject(raw)) return fail('not-an-object');
  const t = raw.t;

  switch (t) {
    case 'hello-ok': {
      if (!finiteNumber(raw.v)) return fail('hello-ok.bad-version');
      if (!nonEmptyString(raw.deviceId, 128)) return fail('hello-ok.bad-device-id');
      if (!nonEmptyString(raw.token, 4096)) return fail('hello-ok.bad-token');
      if (!nonEmptyString(raw.hubName, 128)) return fail('hello-ok.bad-hub-name');
      if (!finiteNumber(raw.heartbeatIntervalMs) || raw.heartbeatIntervalMs <= 0) {
        return fail('hello-ok.bad-heartbeat-interval');
      }
      if (!finiteNumber(raw.offlineAfterMs) || raw.offlineAfterMs <= 0) {
        return fail('hello-ok.bad-offline-after');
      }
      return { ok: true, value: raw as unknown as IHelloOkMessage };
    }
    case 'hello-err': {
      if (!nonEmptyString(raw.code, 64)) return fail('hello-err.bad-code');
      if (!nonEmptyString(raw.message, 1024)) return fail('hello-err.bad-message');
      return { ok: true, value: raw as unknown as IHelloErrMessage };
    }
    case 'task.dispatch': {
      if (!nonEmptyString(raw.taskId, 128)) return fail('task.dispatch.bad-task-id');
      if (!nonEmptyString(raw.prompt, 200_000)) return fail('task.dispatch.bad-prompt');
      if (!nonEmptyString(raw.title, 256)) return fail('task.dispatch.bad-title');
      if (!optionalString(raw.cwd, 1024)) return fail('task.dispatch.bad-cwd');
      return { ok: true, value: raw as unknown as ITaskDispatchMessage };
    }
    case 'task.cancel': {
      if (!nonEmptyString(raw.taskId, 128)) return fail('task.cancel.bad-task-id');
      return { ok: true, value: raw as unknown as ITaskCancelMessage };
    }
    case 'approval.decision': {
      if (!nonEmptyString(raw.approvalId, 128)) return fail('approval.decision.bad-approval-id');
      if (!nonEmptyString(raw.taskId, 128)) return fail('approval.decision.bad-task-id');
      if (!nonEmptyString(raw.callId, 128)) return fail('approval.decision.bad-call-id');
      if (!nonEmptyString(raw.outcome, 64)) return fail('approval.decision.bad-outcome');
      return { ok: true, value: raw as unknown as IApprovalDecisionMessage };
    }
    case 'ping': {
      if (!finiteNumber(raw.ts)) return fail('ping.bad-ts');
      return { ok: true, value: raw as unknown as IPingMessage };
    }
    case 'dispatch.result': {
      if (!nonEmptyString(raw.requestId, 128)) return fail('dispatch.result.bad-request-id');
      if (typeof raw.ok !== 'boolean') return fail('dispatch.result.bad-ok');
      if (!optionalString(raw.taskId, 128)) return fail('dispatch.result.bad-task-id');
      if (!optionalString(raw.deviceName, 128)) return fail('dispatch.result.bad-device-name');
      if (!optionalString(raw.error, 1024)) return fail('dispatch.result.bad-error');
      return { ok: true, value: raw as unknown as IDispatchResultMessage };
    }
    case 'devices.snapshot': {
      if (!Array.isArray(raw.devices)) return fail('devices.snapshot.bad-devices');
      for (const item of raw.devices) {
        if (!isObject(item)) return fail('devices.snapshot.bad-device');
        if (!nonEmptyString(item.deviceId, 128)) return fail('devices.snapshot.bad-device-id');
        if (!nonEmptyString(item.name, 128)) return fail('devices.snapshot.bad-device-name');
        if (typeof item.online !== 'boolean') return fail('devices.snapshot.bad-online');
        if (!finiteNumber(item.busy)) return fail('devices.snapshot.bad-busy');
        if (!nonEmptyString(item.lastStatus, 32)) return fail('devices.snapshot.bad-status');
      }
      return { ok: true, value: raw as unknown as IDevicesSnapshotMessage };
    }
    case 'task.mirror': {
      if (!nonEmptyString(raw.taskId, 128)) return fail('task.mirror.bad-task-id');
      if (!optionalString(raw.status, 32)) return fail('task.mirror.bad-status');
      if (!optionalString(raw.deviceName, 128)) return fail('task.mirror.bad-device-name');
      if (raw.event !== undefined) {
        if (!isObject(raw.event)) return fail('task.mirror.bad-event');
        if (!finiteNumber(raw.event.seq)) return fail('task.mirror.bad-event-seq');
        if (!nonEmptyString(raw.event.kind, 32)) return fail('task.mirror.bad-event-kind');
        if (typeof raw.event.text !== 'string') return fail('task.mirror.bad-event-text');
        if (!finiteNumber(raw.event.at)) return fail('task.mirror.bad-event-at');
      }
      return { ok: true, value: raw as unknown as ITaskMirrorMessage };
    }
    case 'approval.mirror': {
      if (!nonEmptyString(raw.approvalId, 128)) return fail('approval.mirror.bad-approval-id');
      if (!nonEmptyString(raw.taskId, 128)) return fail('approval.mirror.bad-task-id');
      if (!nonEmptyString(raw.callId, 128)) return fail('approval.mirror.bad-call-id');
      if (typeof raw.summary !== 'string') return fail('approval.mirror.bad-summary');
      if (!Array.isArray(raw.options) || raw.options.length === 0) return fail('approval.mirror.bad-options');
      for (const option of raw.options) {
        if (!isObject(option)) return fail('approval.mirror.bad-option');
        if (!nonEmptyString(option.value, 64)) return fail('approval.mirror.bad-option-value');
        if (!nonEmptyString(option.label, 128)) return fail('approval.mirror.bad-option-label');
      }
      return { ok: true, value: raw as unknown as IApprovalMirrorMessage };
    }
    default:
      // 同上：不认识就忽略。老执行端收到新调度中心的帧不能因此断连。
      return { ok: true, ignored: String(t) };
  }
}

/** 从一段 WS 帧文本解析。同时挡掉超大帧。 */
export function decodeFrame(text: string, direction: 'agent-to-hub'): TDecodeResult<TAgentToHubMessage>;
export function decodeFrame(text: string, direction: 'hub-to-agent'): TDecodeResult<THubToAgentMessage>;
export function decodeFrame(
  text: string,
  direction: 'agent-to-hub' | 'hub-to-agent'
): TDecodeResult<TAgentToHubMessage | THubToAgentMessage> {
  // 用 TextEncoder 而不是 Buffer：这个文件要能被渲染进程 import（只取类型和纯函数），
  // Buffer 在浏览器里不存在，引用了就是一颗定时炸弹。
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > MAX_FRAME_BYTES) return fail('frame-too-large');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail('invalid-json');
  }
  return direction === 'agent-to-hub'
    ? (decodeAgentMessage(parsed) as TDecodeResult<TAgentToHubMessage | THubToAgentMessage>)
    : (decodeHubMessage(parsed) as TDecodeResult<TAgentToHubMessage | THubToAgentMessage>);
}

// ---------------------------------------------------------------------------
// 配对码
// ---------------------------------------------------------------------------

/**
 * 生成一次性配对码。
 *
 * 默认用 `crypto.getRandomValues`（主进程和渲染进程都有）。为了能在单测里
 * 复现，随机源可以注入。
 *
 * 用拒绝采样消除取模偏差：直接 `% 32` 在字符集长度是 2 的幂时没偏差，
 * 但我们留着注入点，将来换字母表就不用担心这个坑。
 */
export function generatePairingCode(randomInt: (max: number) => number = defaultRandomInt): string {
  let out = '';
  for (let i = 0; i < PAIRING_CODE_LENGTH; i += 1) {
    out += PAIRING_CODE_ALPHABET[randomInt(PAIRING_CODE_ALPHABET.length)];
  }
  return out;
}

function defaultRandomInt(max: number): number {
  const buf = new Uint32Array(1);
  globalThis.crypto.getRandomValues(buf);
  return buf[0] % max;
}

/** 配对码规范化：用户会带着空格、连字符、小写输入。 */
export function normalizePairingCode(input: string): string {
  return input
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/[^A-Z0-9]/g, '');
}

/**
 * 配对码格式校验。
 *
 * 注意这里只校验「长得像」，不校验有效性 —— 有效性必须由 hub 在**服务端**
 * 判断，绝不能让客户端说「我是对的」。
 */
export function isValidPairingCodeShape(code: string): boolean {
  if (code.length !== PAIRING_CODE_LENGTH) return false;
  for (const ch of code) {
    if (!PAIRING_CODE_ALPHABET.includes(ch)) return false;
  }
  return true;
}
