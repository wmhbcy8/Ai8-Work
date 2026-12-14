/**
 * 多端协作（S6）—— 服务门面。
 *
 * 把「调度中心（hub）」和「执行端（agent）」两套能力收在一个服务里，
 * 对外只暴露渲染进程需要的几件事：看环境、开 hub、发配对码、派单、看进度、审批。
 *
 * ## 为什么环境列表要「即算即用」
 *
 * 环境**不单独持久化**，而是每次从「本机 + hub 的设备表」实时算出来。
 * 理由：环境的在线状态是会变的，落盘一份就等于存了一份必然会过期的副本，
 * 之后所有代码都得处理「磁盘上说明在线、其实早断了」这种假象。
 *
 * 只有**对话绑定**需要落盘，因为那是用户的意图，不是瞬时的观测结果。
 */

import fs from 'node:fs';
import path from 'node:path';

import { ipcBridge } from '@/common';
// 总览的形状只有一份定义，放在 ipcBridge 里（渲染层也要用），这里只引用不复制。
import type { IAi8Overview } from '@/common/adapter/ipcBridge';
import { getDataPath } from '@process/utils';
import { AgentHost } from '@process/ai8hub/agentHost';
import { HubHost } from '@process/ai8hub/hubHost';
import { HUB_DEFAULT_PORT, LOCAL_ENVIRONMENT_ID } from '@/common/ai8hub/protocol';
import type {
  IAgentView,
  IApprovalRequest,
  IConversationEnvironmentBinding,
  IDispatchParams,
  IDispatchTask,
  IEnvironmentView,
  IHubView,
  IDeviceView,
  IPairingCodeView,
} from '@/common/ai8hub/types';
import { defaultDeviceName } from '@process/ai8hub/agentHost';

interface IHubConfigFile {
  version: 1;
  enabled: boolean;
  port: number;
  name: string;
  publicUrl?: string;
}

interface ITaskStoreFile {
  version: 1;
  tasks: IDispatchTask[];
}

interface IBindingsFile {
  version: 1;
  bindings: IConversationEnvironmentBinding[];
}

/**
 * 本地环境（本机）永远存在，id 固定。
 *
 * 真正的定义在 `common/ai8hub/protocol.ts`（渲染层也要用，而 service 里有
 * node/electron 依赖不能被渲染层 import）。这里重导出一次，保持既有调用点不变；
 * 两边必须是同一个字面量，所以不要再在这里写一遍字符串。
 */
export { LOCAL_ENVIRONMENT_ID };

const MAX_TASKS_KEPT = 100;
const MAX_EVENTS_PER_TASK = 500;

class Ai8EnvironmentService {
  private dataDir = '';
  private hubConfig: IHubConfigFile = {
    version: 1,
    enabled: false,
    port: HUB_DEFAULT_PORT,
    name: 'AI8 调度中心',
  };
  private tasks = new Map<string, IDispatchTask>();
  private bindings = new Map<string, IConversationEnvironmentBinding>();

  private hub: HubHost | null = null;
  private agent: AgentHost | null = null;
  private taskStoreDirty = false;
  private saveTimer: NodeJS.Timeout | null = null;
  private approvalSeq = 0;
  private pendingApprovals = new Map<string, IApprovalRequest>();
  private started = false;

  // -------------------------------------------------------------------------
  // 初始化
  // -------------------------------------------------------------------------

  init(): void {
    if (this.started) return;
    this.started = true;
    this.dataDir = getDataPath();

    this.loadHubConfig();
    this.loadTasks();
    this.loadBindings();

    this.agent = new AgentHost({
      dataDir: this.dataDir,
      callbacks: {
        onViewChanged: () => this.notifyChanged(),
        onTaskEvent: (message) => this.appendEvent(message.taskId, message.kind, message.text),
        onTaskDone: (message) => this.markTaskDone(message.taskId, message.conversationId),
        onTaskFailed: (message) => this.markTaskFailed(message.taskId, message.reason),
        onApprovalRequest: (message) => this.rememberApproval(message),
      },
    });

    // 上次退出时 hub 是开着的，就自动恢复。用户不用每次开机手动点开。
    if (this.hubConfig.enabled) {
      void this.startHub();
    } else if (this.agent.getView().enabled && this.agent.getView().hubUrl) {
      // hub 没开但本机是别人的设备：把连接恢复上，这样开机即在线。
      this.agent.connect();
    }
  }

  dispose(): void {
    this.agent?.dispose();
    this.agent = null;
    void this.hub?.stop();
    this.hub = null;
    this.flushTaskStore();
  }

  // -------------------------------------------------------------------------
  // 总览
  // -------------------------------------------------------------------------

  getOverview(): IAi8Overview {
    const devices = this.hub?.listDevices() ?? [];
    return {
      hub: this.getHubView(),
      agent: this.agent?.getView() ?? {
        enabled: false,
        connected: false,
        deviceName: defaultDeviceName(),
        busy: 0,
      },
      environments: this.listEnvironments(devices),
      devices,
      pairingCodes: this.hub?.listPairingCodes() ?? [],
      tasks: this.listTasks(),
    };
  }

  private getHubView(): IHubView {
    const running = this.hub?.running === true;
    const devices = this.hub?.listDevices() ?? [];
    return {
      running,
      port: this.hubConfig.port,
      name: this.hubConfig.name,
      publicUrl: this.hubConfig.publicUrl,
      lanUrls: this.hub?.lanUrls() ?? [],
      deviceCount: devices.length,
      onlineCount: devices.filter((device) => device.online).length,
      error: this.hub?.error,
    };
  }

  /**
   * 环境列表 = 本机 + hub 上的设备。
   *
   * 注意 `status` 的算法：设备在线才 ready，其他的都退回 disconnected/unknown。
   * **这里绝不会去连接任何设备** —— 打开设置页不应该让一台关机的电脑把界面卡住。
   */
  private listEnvironments(devices: IDeviceView[]): IEnvironmentView[] {
    const now = Date.now();
    const environments: IEnvironmentView[] = [
      {
        id: LOCAL_ENVIRONMENT_ID,
        kind: 'local',
        name: '本机',
        status: 'ready',
        online: true,
        createdAt: now,
        updatedAt: now,
        note: '在这台电脑上运行',
      },
    ];

    for (const device of devices) {
      environments.push({
        id: `env_${device.deviceId}`,
        kind: 'device',
        name: device.name,
        deviceId: device.deviceId,
        status: device.lastStatus,
        online: device.online,
        lastSeenAt: device.lastSeenAt,
        capabilities: device.capabilities,
        createdAt: device.pairedAt,
        updatedAt: device.lastSeenAt,
        note:
          device.note ?? (device.online ? `在线${device.busy > 0 ? `，正在跑 ${device.busy} 个任务` : ''}` : undefined),
      });
    }

    return environments;
  }

  // -------------------------------------------------------------------------
  // 调度中心（hub）
  // -------------------------------------------------------------------------

  async startHub(options?: { port?: number; name?: string; publicUrl?: string }): Promise<IHubView> {
    if (options?.port) this.hubConfig.port = options.port;
    if (options?.name) this.hubConfig.name = options.name;
    if (options?.publicUrl !== undefined) this.hubConfig.publicUrl = options.publicUrl;

    if (!this.hub) {
      this.hub = new HubHost({
        dataDir: this.dataDir,
        hubName: this.hubConfig.name,
        port: this.hubConfig.port,
        callbacks: {
          onDevicesChanged: () => this.notifyChanged(),
          onTaskAccepted: (deviceId, message) => this.markTaskAccepted(message.taskId, message.conversationId),
          onTaskEvent: (deviceId, message) => this.appendEvent(message.taskId, message.kind, message.text),
          onTaskDone: (deviceId, message) => this.markTaskDone(message.taskId, message.conversationId),
          onTaskFailed: (deviceId, message) => this.markTaskFailed(message.taskId, message.reason),
          onApprovalRequest: (deviceId, message) => {
            this.approvalSeq += 1;
            this.pendingApprovals.set(message.approvalId, {
              approvalId: message.approvalId,
              taskId: message.taskId,
              callId: message.callId,
              msgId: message.msgId,
              summary: message.summary,
              options: message.options,
              askedAt: Date.now(),
            });
            this.appendEvent(message.taskId, 'approval', message.summary);
            this.notifyChanged();
          },
        },
      });
    }

    const result = await this.hub.start();
    // 只有真的起来了才记「下次自动启动」，否则一个占用了 25810 的程序
    // 会让用户每次开机都看到一次失败。
    this.hubConfig.enabled = result.ok;
    this.saveHubConfig();
    this.notifyChanged();
    return this.getHubView();
  }

  async stopHub(): Promise<IHubView> {
    if (this.hub) await this.hub.stop();
    this.hubConfig.enabled = false;
    this.saveHubConfig();
    this.notifyChanged();
    return this.getHubView();
  }

  createPairingCode(): IPairingCodeView | null {
    if (!this.hub?.running) return null;
    const code = this.hub.createPairingCode();
    this.notifyChanged();
    return code;
  }

  revokeDevice(deviceId: string): boolean {
    const revoked = this.hub?.revokeDevice(deviceId) ?? false;
    if (revoked) this.notifyChanged();
    return revoked;
  }

  // -------------------------------------------------------------------------
  // 执行端（agent）
  // -------------------------------------------------------------------------

  configureAgent(params: { enabled: boolean; hubUrl?: string; deviceName?: string; pairingCode?: string }): IAgentView {
    if (!this.agent) {
      this.agent = new AgentHost({ dataDir: this.dataDir });
    }
    this.agent.configure(params);
    this.notifyChanged();
    return this.agent.getView();
  }

  // -------------------------------------------------------------------------
  // 任务
  // -------------------------------------------------------------------------

  /**
   * 派单。
   *
   * 本机环境不经过 hub —— 直接返回错误，让调用方走正常的本地发送逻辑。
   * 硬把「本机」也塞进网络路径只会让本机任务莫名其妙多一层依赖。
   */
  dispatch(params: IDispatchParams): { ok: true; task: IDispatchTask } | { ok: false; error: string } {
    if (params.environmentId === LOCAL_ENVIRONMENT_ID) {
      return { ok: false, error: '本机环境不需要远程派单' };
    }
    const prompt = params.prompt.trim();
    if (!prompt) return { ok: false, error: '任务内容是空的' };
    if (!this.hub?.running) return { ok: false, error: '调度中心没有启动' };

    const deviceId = params.environmentId.startsWith('env_') ? params.environmentId.slice(4) : '';
    if (!deviceId) return { ok: false, error: '未知的执行环境' };

    const device = this.hub.listDevices().find((item) => item.deviceId === deviceId);
    if (!device) return { ok: false, error: '这台设备已经解绑了' };
    if (!device.online) return { ok: false, error: `${device.name} 当前不在线` };

    // 能力预检：缺技能就当场拒绝，而不是让它跑到一半失败。
    const required = params.requiredSkills ?? [];
    const missing = required.filter((skill) => !device.capabilities.skills.includes(skill));
    if (missing.length > 0) {
      return { ok: false, error: `${device.name} 上缺少：${missing.join('、')}` };
    }

    const taskId = `task_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const now = Date.now();
    const task: IDispatchTask = {
      taskId,
      environmentId: params.environmentId,
      deviceId,
      deviceName: device.name,
      title: (params.title ?? prompt.slice(0, 40)).slice(0, 120),
      prompt,
      cwd: params.cwd,
      status: 'dispatched',
      createdAt: now,
      updatedAt: now,
      // 记下「在本机哪个对话里点的派发」，聊天窗口靠它把任务认领回去
      originConversationId: params.originConversationId,
      events: [],
    };

    const sent = this.hub.dispatch(deviceId, {
      t: 'task.dispatch',
      taskId,
      prompt,
      title: task.title,
      cwd: params.cwd,
    });
    if (!sent) return { ok: false, error: `无法把任务发给 ${device.name}` };

    this.tasks.set(taskId, task);
    this.trimTasks();
    this.scheduleTaskSave();
    this.notifyChanged();
    return { ok: true, task };
  }

  cancelTask(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    if (!task || !task.deviceId) return false;
    if (['done', 'failed', 'cancelled'].includes(task.status)) return false;
    this.hub?.cancel(task.deviceId, { t: 'task.cancel', taskId });
    task.status = 'cancelled';
    task.updatedAt = Date.now();
    this.appendEvent(taskId, 'status', '已被你取消');
    return true;
  }

  decideApproval(approvalId: string, outcome: string): boolean {
    const request = this.pendingApprovals.get(approvalId);
    if (!request) return false;
    const task = this.tasks.get(request.taskId);
    if (!task || !task.deviceId) return false;
    this.pendingApprovals.delete(approvalId);
    const sent = this.hub?.decide(task.deviceId, {
      t: 'approval.decision',
      approvalId,
      taskId: request.taskId,
      callId: request.callId,
      outcome,
    });
    this.appendEvent(request.taskId, 'status', sent ? `已回传确认：${outcome}` : '回传确认失败：设备已离线');
    return sent === true;
  }

  listApprovals(): IApprovalRequest[] {
    return [...this.pendingApprovals.values()].sort((a, b) => a.askedAt - b.askedAt);
  }

  private markTaskAccepted(taskId: string, conversationId: string): void {
    const task = this.tasks.get(taskId);
    if (!task) return;
    task.status = 'running';
    task.conversationId = conversationId;
    task.updatedAt = Date.now();
    this.appendEvent(taskId, 'status', '设备已接单，开始执行');
  }

  private markTaskDone(taskId: string, conversationId?: string): void {
    const task = this.tasks.get(taskId);
    if (!task) return;
    task.status = 'done';
    if (conversationId) task.conversationId = conversationId;
    task.updatedAt = Date.now();
    this.appendEvent(taskId, 'status', '任务完成');
  }

  private markTaskFailed(taskId: string, reason: string): void {
    const task = this.tasks.get(taskId);
    if (!task) return;
    task.status = 'failed';
    task.error = reason;
    task.updatedAt = Date.now();
    this.appendEvent(taskId, 'status', `任务失败：${reason}`);
  }

  private appendEvent(taskId: string, kind: string, text: string): void {
    const task = this.tasks.get(taskId);
    if (!task) return;
    const normalizedKind = kind === 'message' || kind === 'log' || kind === 'approval' ? kind : 'status';
    task.events.push({
      seq: task.events.length + 1,
      at: Date.now(),
      kind: normalizedKind,
      text,
    });
    // 事件只留最近 N 条：一个长任务能产生上千条，全留着会把内存和磁盘吃掉。
    if (task.events.length > MAX_EVENTS_PER_TASK) {
      task.events.splice(0, task.events.length - MAX_EVENTS_PER_TASK);
    }
    task.updatedAt = Date.now();
    if (normalizedKind === 'approval') {
      task.status = 'awaiting-approval';
    } else if (task.status === 'awaiting-approval' && normalizedKind === 'status') {
      task.status = 'running';
    }
    this.scheduleTaskSave();
    this.notifyChanged();
  }

  private rememberApproval(message: {
    approvalId: string;
    taskId: string;
    callId: string;
    msgId?: string;
    summary: string;
    options: { value: string; label: string }[];
  }): void {
    this.pendingApprovals.set(message.approvalId, { ...message, askedAt: Date.now() });
  }

  private listTasks(): IDispatchTask[] {
    return [...this.tasks.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  private trimTasks(): void {
    const all = this.listTasks();
    if (all.length <= MAX_TASKS_KEPT) return;
    for (const task of all.slice(MAX_TASKS_KEPT)) {
      this.tasks.delete(task.taskId);
    }
  }

  // -------------------------------------------------------------------------
  // 对话绑定
  // -------------------------------------------------------------------------

  bindConversation(conversationId: string, environmentId: string): void {
    this.bindings.set(conversationId, { conversationId, environmentId, updatedAt: Date.now() });
    this.saveBindings();
    this.notifyChanged();
  }

  getBinding(conversationId: string): string | undefined {
    return this.bindings.get(conversationId)?.environmentId;
  }

  clearBinding(conversationId: string): void {
    if (!this.bindings.delete(conversationId)) return;
    this.saveBindings();
    this.notifyChanged();
  }

  // -------------------------------------------------------------------------
  // 通知渲染进程
  // -------------------------------------------------------------------------

  private notifyTimer: NodeJS.Timeout | null = null;

  private notifyChanged(): void {
    if (this.notifyTimer) return;
    // 50ms 合流：一个任务可能在一帧里连发好几条事件，没必要每次都推一遍全量。
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null;
      try {
        ipcBridge.ai8Environment.changed.emit();
      } catch (error) {
        console.warn('[ai8] 通知渲染进程失败', error);
      }
    }, 50);
    this.notifyTimer.unref?.();
  }

  // -------------------------------------------------------------------------
  // 持久化
  // -------------------------------------------------------------------------

  private filePath(name: string): string {
    return path.join(this.dataDir, name);
  }

  private readJson<T>(name: string): T | null {
    try {
      const raw = fs.readFileSync(this.filePath(name), 'utf8');
      return JSON.parse(raw) as T;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') console.warn(`[ai8] 读取 ${name} 失败`, error);
      return null;
    }
  }

  private writeJson(name: string, value: unknown): void {
    const target = this.filePath(name);
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const tmp = `${target}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, target);
    } catch (error) {
      console.warn(`[ai8] 写入 ${name} 失败`, error);
    }
  }

  private loadHubConfig(): void {
    const loaded = this.readJson<IHubConfigFile>('ai8-hub.json');
    if (loaded && loaded.version === 1) {
      this.hubConfig = { ...this.hubConfig, ...loaded };
    }
  }

  private saveHubConfig(): void {
    this.writeJson('ai8-hub.json', this.hubConfig);
  }

  private loadTasks(): void {
    const loaded = this.readJson<ITaskStoreFile>('ai8-tasks.json');
    if (!loaded || loaded.version !== 1 || !Array.isArray(loaded.tasks)) return;
    for (const task of loaded.tasks) {
      // 进程重启时还在跑的任务实际已经失联，标成失败而不是假装还在跑。
      if (task.status === 'running' || task.status === 'dispatched') {
        task.status = 'failed';
        task.error = '应用重启，任务中断';
        task.events.push({
          seq: task.events.length + 1,
          at: Date.now(),
          kind: 'status',
          text: '应用重启，任务中断',
        });
      }
      this.tasks.set(task.taskId, task);
    }
  }

  private scheduleTaskSave(): void {
    this.taskStoreDirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flushTaskStore();
    }, 500);
    this.saveTimer.unref?.();
  }

  private flushTaskStore(): void {
    if (!this.taskStoreDirty) return;
    this.taskStoreDirty = false;
    const payload: ITaskStoreFile = { version: 1, tasks: this.listTasks() };
    this.writeJson('ai8-tasks.json', payload);
  }

  private loadBindings(): void {
    const loaded = this.readJson<IBindingsFile>('ai8-bindings.json');
    if (!loaded || loaded.version !== 1 || !Array.isArray(loaded.bindings)) return;
    for (const binding of loaded.bindings) {
      this.bindings.set(binding.conversationId, binding);
    }
  }

  private saveBindings(): void {
    const payload: IBindingsFile = { version: 1, bindings: [...this.bindings.values()] };
    this.writeJson('ai8-bindings.json', payload);
  }
}

export const ai8EnvironmentService = new Ai8EnvironmentService();
