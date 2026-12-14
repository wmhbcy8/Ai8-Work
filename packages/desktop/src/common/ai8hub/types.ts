/**
 * 多端协作（S6）—— 共享类型。
 *
 * 这一层刻意做成**纯类型 + 纯函数**，不 import 任何 Electron / Node / React 的东西，
 * 因为同一份定义要被三个地方用：
 *   1. 主进程（调度中心 hub + 执行端 agent）
 *   2. 渲染进程（设置页、对话里的执行位置下拉）
 *   3. 单元测试（CI 里跑 tests/unit/，不需要起真 socket）
 *
 * ## 为什么要有「执行环境」这个概念
 *
 * 在此之前，我们的「远程」只有一个含义：**换个窗口去看同一台服务器上的同一个后端**。
 * 那解决的是「共享对话」，不解决「换个地方干活」。
 *
 * 执行环境（Environment）把「在哪儿跑」抽成一个可命名、可查询状态、可绑定到对话上的对象。
 * 这是 Codex 的做法（codex-rs 里的 exec-server + environment-id），也是豆包工作
 * 「云端 / 本地电脑 / BOOK」下拉背后的模型。
 *
 * 关键设计约束（照抄 Codex 踩过的坑）：
 *   - **查询状态绝不触发连接**。列表页刷新不能去拉起一台关机的电脑，
 *     否则打开设置页会被一台离线设备卡住十几秒。
 *   - 环境是**数据**，不是连接。断线了环境还在，状态字段变而已。
 *   - 能力（skills/workspaces）要能预检，不能等跑到一半才发现那台机器没装 MCP。
 */

// ---------------------------------------------------------------------------
// 执行环境
// ---------------------------------------------------------------------------

/** 执行环境种类。`cloud` 目前只是占位，留给将来的自建云端沙箱。 */
export type TEnvironmentKind = 'local' | 'device' | 'cloud';

/**
 * 环境状态，四态，和 Codex 的 `EnvironmentStatusKind` 对齐。
 *
 * - `ready`        在线且可接任务
 * - `pending`      刚注册 / 正在握手，还不知道能不能用
 * - `disconnected` 曾经连上过，现在断了。**不是终态**，下次心跳回来就自愈
 * - `unknown`      从没连上过，或者状态过期了不敢下结论
 */
export type TEnvironmentStatus = 'ready' | 'pending' | 'disconnected' | 'unknown';

/** 一台机器能干什么。派单前拿它做预检。 */
export interface IEnvironmentCapabilities {
  platform: string;
  hostname: string;
  /** 装了的 MCP / 技能名，用于「这活它干得了吗」的判断 */
  skills: string[];
  /** 报上来的工作目录，用户派单时可以选 */
  workspaces: string[];
  version?: string;
}

/** 落盘的环境记录。不含瞬时状态。 */
export interface IEnvironmentRecord {
  id: string;
  kind: TEnvironmentKind;
  /** 展示名，就是豆包那个「BOOK」的位置 */
  name: string;
  /** kind === 'device' 时：它是从哪个调度中心注册来的 */
  hubUrl?: string;
  /** kind === 'device' 时：hub 侧分配的设备 id */
  deviceId?: string;
  capabilities?: IEnvironmentCapabilities;
  /** 最后一次确认在线的时间（毫秒） */
  lastSeenAt?: number;
  createdAt: number;
  updatedAt: number;
}

/** 给渲染进程看的环境视图：记录 + 此刻算出来的状态。 */
export interface IEnvironmentView extends IEnvironmentRecord {
  status: TEnvironmentStatus;
  online: boolean;
  /** 状态的理由，直接显示给用户（「45 秒没有心跳」这种），不许留空让人猜 */
  note?: string;
}

/** 对话绑定到哪个环境。Codex 把 ThreadEnvironment 存在 thread 上，我们存在本地：
 *  「我这台机器想让哪个设备跑」本质上是客户端偏好，两台客户端可以不一样。 */
export interface IConversationEnvironmentBinding {
  conversationId: string;
  environmentId: string;
  updatedAt: number;
}

// ---------------------------------------------------------------------------
// 调度中心（hub）与设备
// ---------------------------------------------------------------------------

/** 本机调度中心的对外状态。 */
export interface IHubView {
  running: boolean;
  /** 监听的端口 */
  port: number;
  /** hub 自己给自己起的名字 */
  name: string;
  /** 局域网/公网可填的地址，用来生成配对链接 */
  publicUrl?: string;
  /** 本机网卡的推测地址，方便用户直接复制 */
  lanUrls: string[];
  deviceCount: number;
  onlineCount: number;
  /** 最近一次启动失败的原因 */
  error?: string;
}

/** hub 侧的设备注册表条目。token 只存哈希。 */
export interface IDeviceRecord {
  deviceId: string;
  name: string;
  platform: string;
  hostname: string;
  capabilities: IEnvironmentCapabilities;
  /** sha256(token)，绝不落明文 */
  tokenHash: string;
  pairedAt: number;
  lastSeenAt: number;
}

/** 设备视图 = 记录 + 此刻在线与否。 */
export interface IDeviceView extends Omit<IDeviceRecord, 'tokenHash'> {
  online: boolean;
  busy: number;
  lastStatus: TEnvironmentStatus;
  note?: string;
}

/** 一次性配对码。 */
export interface IPairingCodeView {
  code: string;
  /** 毫秒时间戳 */
  expiresAt: number;
  createdAt: number;
}

/** 本机作为执行端（被别的 hub 调度）时的状态。 */
export interface IAgentView {
  /** 用户是否打开了「允许被远程调度」 */
  enabled: boolean;
  /** 当前连着的 hub，没连上为 undefined */
  hubUrl?: string;
  connected: boolean;
  /** 本机在这个 hub 里的设备名 */
  deviceName: string;
  deviceId?: string;
  lastError?: string;
  lastConnectedAt?: number;
  /** 正在跑几个任务 */
  busy: number;
}

// ---------------------------------------------------------------------------
// 任务派发
// ---------------------------------------------------------------------------

export type TDispatchTaskStatus =
  | 'queued'
  | 'dispatched'
  | 'running'
  | 'awaiting-approval'
  | 'done'
  | 'failed'
  | 'cancelled';

export type TDispatchEventKind = 'status' | 'message' | 'log' | 'approval';

export interface IDispatchEvent {
  seq: number;
  at: number;
  kind: TDispatchEventKind;
  text: string;
}

/** 一条派发出去的任务。这是「进度监控」的数据源。 */
export interface IDispatchTask {
  taskId: string;
  environmentId: string;
  deviceId?: string;
  deviceName: string;
  title: string;
  prompt: string;
  cwd?: string;
  status: TDispatchTaskStatus;
  createdAt: number;
  updatedAt: number;
  /** 执行端在那台机器上创建的对话 id，用来「跳过去看」 */
  conversationId?: string;
  /**
   * 发起这次派单的**本机**对话 id。
   *
   * 注意和上面的 conversationId 区分：那个是远端机器上新建的对话，
   * 这个是「我在哪个对话里点了派发」。聊天窗口里的远端任务条靠它把
   * 任务认领回原来的对话，否则用户一刷新就找不到自己刚派出去的活了。
   */
  originConversationId?: string;
  error?: string;
  events: IDispatchEvent[];
}

/**
 * 远程审批请求。
 *
 * 为什么必须做：远程执行如果默认放行所有命令，等于把你家里那台电脑的所有权限
 * 交给一个远端 prompt。Codex 的做法是 fail-closed —— 没有客户端连着审批，
 * 命令直接拒绝。我们照做。
 */
export interface IApprovalRequest {
  approvalId: string;
  taskId: string;
  /** aioncore 侧的 call_id，用户点了同意要原样回传 */
  callId: string;
  msgId?: string;
  /** 要执行的命令 / 动作描述 */
  summary: string;
  /** 可选结果，由**执行端**给出，派单方只能在其中选 */
  options: IApprovalOption[];
  askedAt: number;
}

export interface IApprovalOption {
  /** 上游 `ToolConfirmationOutcome` 的字面值，原样回传 */
  value: string;
  label: string;
}

/** 派单参数。 */
export interface IDispatchParams {
  environmentId: string;
  prompt: string;
  title?: string;
  cwd?: string;
  /** 要求执行端必须具备的技能，缺一个就拒绝派单而不是让它跑到一半失败 */
  requiredSkills?: string[];
  /** 是「在哪个本机对话里」发起的，聊天窗口靠它把任务认领回来 */
  originConversationId?: string;
}
