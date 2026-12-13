"use strict";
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
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.AgentHost = void 0;
exports.defaultDeviceName = defaultDeviceName;
exports.buildWsUrl = buildWsUrl;
exports.findPendingConfirmation = findPendingConfirmation;
exports.optionsForConfirmation = optionsForConfirmation;
const ws_1 = require("ws");
const node_fs_1 = __importDefault(require("node:fs"));
const node_path_1 = __importDefault(require("node:path"));
const node_os_1 = require("node:os");
const protocol_1 = require("../../common/ai8hub/protocol");
const DEFAULT_RECONNECT_MIN = 1000;
const DEFAULT_RECONNECT_MAX = 30_000;
const TASK_POLL_INTERVAL = 1500;
const TASK_TIMEOUT_MS = 30 * 60 * 1000;
class AgentHost {
    opts;
    storePath;
    store = { version: 1 };
    socket = null;
    heartbeatTimer = null;
    reconnectTimer = null;
    reconnectDelay = DEFAULT_RECONNECT_MIN;
    closing = false;
    connected = false;
    lastError;
    lastConnectedAt;
    tasks = new Map();
    eventSeq = 0;
    approvalSeq = 0;
    constructor(opts) {
        this.opts = opts;
        this.storePath = node_path_1.default.join(opts.dataDir, 'ai8-agent.json');
        this.loadFromDisk();
    }
    // -------------------------------------------------------------------------
    // 视图
    // -------------------------------------------------------------------------
    getView() {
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
    get token() {
        return this.store.token;
    }
    get deviceId() {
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
    configure(params) {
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
        if (nextHub)
            this.store.hubUrl = nextHub;
        if (params.deviceName?.trim())
            this.store.deviceName = params.deviceName.trim();
        this.saveToDisk();
        this.emitView();
        if (this.store.enabled && this.store.hubUrl) {
            this.connect(params.pairingCode ? (0, protocol_1.normalizePairingCode)(params.pairingCode) : undefined);
        }
        else {
            this.disconnect();
        }
    }
    // -------------------------------------------------------------------------
    // 连接
    // -------------------------------------------------------------------------
    connect(pairingCode) {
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
        let socket;
        try {
            socket = new ws_1.WebSocket(url, { handshakeTimeout: 10_000 });
        }
        catch (error) {
            this.lastError = `连接地址不合法：${String(error)}`;
            this.emitView();
            return;
        }
        this.socket = socket;
        socket.on('open', () => {
            // 握手成功不代表认证明白，真正的成功以 hello-ok 为准。
            socket.send(JSON.stringify({
                t: 'hello',
                v: protocol_1.HUB_PROTOCOL_VERSION,
                pairingCode,
                token: pairingCode ? undefined : this.store.token,
                deviceId: this.store.deviceId,
                name: this.store.deviceName ?? defaultDeviceName(),
                capabilities: this.collectCapabilities(),
            }));
        });
        socket.on('message', (data) => {
            const decoded = (0, protocol_1.decodeFrame)(data.toString(), 'hub-to-agent');
            if (!decoded.ok) {
                const reason = 'reason' in decoded ? decoded.reason : 'unknown';
                // 收到看不懂的帧不能装作没看见：说明两端协议不一致，断开重来更安全。
                this.lastError = `调度中心发来无法解析的帧：${reason}`;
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
            if (wasConnected)
                this.emitView();
            if (!this.closing && this.store.enabled)
                this.scheduleReconnect();
        });
        socket.on('error', (error) => {
            this.lastError = error.message;
            this.emitView();
        });
    }
    disconnect() {
        this.closing = true;
        this.stopHeartbeat();
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        this.teardownSocket();
        this.connected = false;
        this.emitView();
    }
    teardownSocket() {
        const socket = this.socket;
        this.socket = null;
        if (!socket)
            return;
        socket.removeAllListeners();
        try {
            socket.close();
        }
        catch {
            // 已经断了。
        }
    }
    scheduleReconnect() {
        if (this.reconnectTimer)
            return;
        const delay = this.reconnectDelay;
        // 指数退避 + 上限，避免一台离线机器对 hub 形成拒绝服务。
        this.reconnectDelay = Math.min(this.reconnectDelay * 2, DEFAULT_RECONNECT_MAX);
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            if (this.store.enabled && !this.closing)
                this.connect();
        }, delay);
        this.reconnectTimer.unref?.();
    }
    handleHubMessage(message) {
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
            case 'ping':
                this.send({ t: 'pong', ts: Date.now() });
                return;
            default:
                return;
        }
    }
    startHeartbeat(intervalMs) {
        this.stopHeartbeat();
        const interval = Math.max(5000, intervalMs || protocol_1.HEARTBEAT_INTERVAL_MS);
        this.heartbeatTimer = setInterval(() => {
            this.send({ t: 'heartbeat', ts: Date.now(), busy: this.tasks.size });
        }, interval);
        this.heartbeatTimer.unref?.();
        // 立刻发一次，让 hub 侧尽快把状态从 pending 变成 ready。
        this.send({ t: 'heartbeat', ts: Date.now(), busy: this.tasks.size });
    }
    stopHeartbeat() {
        if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = null;
        }
    }
    send(message) {
        const socket = this.socket;
        if (!socket || socket.readyState !== socket.OPEN)
            return;
        try {
            socket.send(JSON.stringify(message));
        }
        catch (error) {
            console.warn('[ai8-agent] send failed', error);
        }
    }
    emitView() {
        this.opts.callbacks?.onViewChanged?.(this.getView());
    }
    collectCapabilities() {
        return {
            platform: (0, node_os_1.platform)(),
            hostname: (0, node_os_1.hostname)(),
            // v1 不上报具体 MCP 清单：读它需要解析 aioncore 的配置，那条链路还没打通。
            // 空数组表示「不声明能力」，派单侧的 requiredSkills 预检因此不会误判为通过。
            skills: [],
            workspaces: [],
        };
    }
    // -------------------------------------------------------------------------
    // 任务执行
    // -------------------------------------------------------------------------
    async runTask(message) {
        if (this.tasks.has(message.taskId)) {
            // 重复派单：直接拒绝而不是覆盖，覆盖会让第一个任务失控。
            this.send({ t: 'task.failed', taskId: message.taskId, reason: '同一个任务 id 已经在执行中' });
            return;
        }
        const task = {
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
        }
        catch (error) {
            this.finishTask(task, 'failed', `启动失败：${errorText(error)}`);
        }
    }
    startPolling(task) {
        const tick = async () => {
            if (task.cancelled || !this.tasks.has(task.taskId))
                return;
            if (Date.now() - task.startedAt > TASK_TIMEOUT_MS) {
                await this.cancelConversation(task);
                this.finishTask(task, 'failed', '超过 30 分钟仍未结束，已取消');
                return;
            }
            try {
                await this.pollOnce(task);
            }
            catch (error) {
                this.emitTaskEvent(task, 'log', `轮询出错：${errorText(error)}`);
            }
            if (task.cancelled || !this.tasks.has(task.taskId))
                return;
            task.pollTimer = setTimeout(() => void tick(), TASK_POLL_INTERVAL);
            task.pollTimer.unref?.();
        };
        void tick();
    }
    async pollOnce(task) {
        const conversationId = task.conversationId;
        if (!conversationId)
            return;
        const detail = await this.request('GET', `/api/conversations/${encodeURIComponent(conversationId)}`);
        const status = pickString(detail, ['status', 'data.status']);
        const messages = await this.request('GET', `/api/conversations/${encodeURIComponent(conversationId)}/messages`);
        const list = pickArray(messages);
        for (const item of list) {
            const text = extractText(item);
            if (!text)
                continue;
            // aioncore 每次返回全量消息，所以靠文本去重而不是靠 id —— id 在某些消息上不稳定。
            if (task.reportedText.has(text))
                continue;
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
    askApproval(task, pending) {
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
            if (!task.pendingApproval)
                return;
            task.pendingApproval = undefined;
            this.emitTaskEvent(task, 'status', '确认请求超时未处理，已按拒绝处理');
            void this.applyOutcome(task, pending.callId, pending.msgId, 'cancel');
        }, protocol_1.APPROVAL_TIMEOUT_MS);
        task.approvalTimer.unref?.();
    }
    async applyDecision(message) {
        const task = this.tasks.get(message.taskId);
        if (!task)
            return;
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
    async applyOutcome(task, callId, msgId, outcome) {
        const conversationId = task.conversationId;
        if (!conversationId)
            return;
        try {
            await this.request('POST', `/api/conversations/${encodeURIComponent(conversationId)}/confirmations/${encodeURIComponent(callId)}/confirm`, { msg_id: msgId, data: outcome });
            this.emitTaskEvent(task, 'status', `已回传确认结果：${outcome}`);
            // 允许继续跑之后要重新允许它再报下一个确认。
            task.approvalAsked = false;
        }
        catch (error) {
            this.emitTaskEvent(task, 'log', `回传确认失败：${errorText(error)}`);
            this.finishTask(task, 'failed', `回传确认失败：${errorText(error)}`);
        }
    }
    async cancelTask(message) {
        const task = this.tasks.get(message.taskId);
        if (!task)
            return;
        task.cancelled = true;
        if (task.pollTimer)
            clearTimeout(task.pollTimer);
        if (task.approvalTimer)
            clearTimeout(task.approvalTimer);
        await this.cancelConversation(task);
        this.finishTask(task, 'cancelled', '已被派单方取消');
    }
    finishTask(task, outcome, reason, conversationId) {
        if (!this.tasks.has(task.taskId))
            return;
        this.tasks.delete(task.taskId);
        if (task.pollTimer)
            clearTimeout(task.pollTimer);
        if (task.approvalTimer)
            clearTimeout(task.approvalTimer);
        if (outcome === 'done') {
            this.send({ t: 'task.done', taskId: task.taskId, conversationId, summary: reason });
            this.opts.callbacks?.onTaskDone?.({ taskId: task.taskId, conversationId, summary: reason });
        }
        else {
            this.send({ t: 'task.failed', taskId: task.taskId, reason: reason ?? '未知原因' });
            this.opts.callbacks?.onTaskFailed?.({ taskId: task.taskId, reason: reason ?? '未知原因' });
        }
        this.emitView();
    }
    emitTaskEvent(task, kind, text) {
        this.eventSeq += 1;
        this.send({ t: 'task.event', taskId: task.taskId, seq: this.eventSeq, kind, text });
        this.opts.callbacks?.onTaskEvent?.({ taskId: task.taskId, seq: this.eventSeq, kind, text });
    }
    // -------------------------------------------------------------------------
    // 本机 aioncore REST
    // -------------------------------------------------------------------------
    backendBaseUrl() {
        if (this.opts.resolveBackendBaseUrl)
            return this.opts.resolveBackendBaseUrl();
        const port = globalThis.__backendPort;
        return `http://127.0.0.1:${port ?? 13400}`;
    }
    async request(method, pathname, body) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 20_000);
        try {
            const response = await fetch(`${this.backendBaseUrl()}${pathname}`, {
                method,
                headers: body === undefined ? {} : { 'content-type': 'application/json' },
                body: body === undefined ? undefined : JSON.stringify(body),
                signal: controller.signal,
            });
            if (!response.ok) {
                const text = await response.text().catch(() => '');
                throw new Error(`${method} ${pathname} -> ${response.status} ${text.slice(0, 200)}`);
            }
            if (response.status === 204)
                return undefined;
            return await response.json();
        }
        finally {
            clearTimeout(timer);
        }
    }
    async createConversation(title) {
        const payload = {
            type: 'acp',
            name: title.slice(0, 120),
            extra: { ai8Remote: true, ai8StartedAt: Date.now() },
        };
        const created = await this.request('POST', '/api/conversations', payload);
        const id = pickString(created, ['id', 'data.id', 'conversationId', 'data.conversationId']);
        if (!id)
            throw new Error('创建对话后没有拿到对话 id');
        return id;
    }
    async sendPrompt(conversationId, prompt) {
        await this.request('POST', `/api/conversations/${encodeURIComponent(conversationId)}/messages`, {
            content: prompt,
            files: [],
        });
    }
    async cancelConversation(task) {
        if (!task.conversationId)
            return;
        try {
            await this.request('POST', `/api/conversations/${encodeURIComponent(task.conversationId)}/cancel`);
        }
        catch (error) {
            console.warn('[ai8-agent] cancel failed', error);
        }
    }
    // -------------------------------------------------------------------------
    // 持久化
    // -------------------------------------------------------------------------
    loadFromDisk() {
        try {
            const raw = node_fs_1.default.readFileSync(this.storePath, 'utf8');
            const parsed = JSON.parse(raw);
            if (parsed && parsed.version === 1)
                this.store = parsed;
        }
        catch (error) {
            const code = error.code;
            if (code !== 'ENOENT')
                console.warn('[ai8-agent] 凭证文件读取失败', error);
        }
    }
    saveToDisk() {
        try {
            node_fs_1.default.mkdirSync(node_path_1.default.dirname(this.storePath), { recursive: true });
            const tmp = `${this.storePath}.tmp`;
            // 权限 0600：这里存着能让别人调度本机的凭证，不能给同机其他用户读。
            node_fs_1.default.writeFileSync(tmp, JSON.stringify(this.store, null, 2), { mode: 0o600 });
            node_fs_1.default.renameSync(tmp, this.storePath);
        }
        catch (error) {
            console.warn('[ai8-agent] 凭证文件写入失败', error);
        }
    }
    /** 关闭时清理定时器，避免退出被拖住。 */
    dispose() {
        this.disconnect();
        for (const task of this.tasks.values()) {
            if (task.pollTimer)
                clearTimeout(task.pollTimer);
            if (task.approvalTimer)
                clearTimeout(task.approvalTimer);
        }
        this.tasks.clear();
    }
}
exports.AgentHost = AgentHost;
// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------
function defaultDeviceName() {
    return (0, node_os_1.hostname)() || 'AI8 设备';
}
/**
 * 把用户填的地址收敛成 ws(s) 地址。
 *
 * 用户会填 `192.168.1.5:25810`、`http://x`、`ws://x/api/...` 各种形态，
 * 全部在这里归一，别指望渲染进程填对。
 */
function buildWsUrl(input) {
    const trimmed = input.trim();
    let url;
    try {
        url = new URL(trimmed.includes('://') ? trimmed : `ws://${trimmed}`);
    }
    catch {
        throw new Error(`地址不合法：${input}`);
    }
    if (url.protocol === 'http:')
        url.protocol = 'ws:';
    if (url.protocol === 'https:')
        url.protocol = 'wss:';
    if (url.pathname === '/' || url.pathname === '')
        url.pathname = protocol_1.HUB_WS_PATH;
    return url.toString();
}
function errorText(error) {
    if (error instanceof Error)
        return error.message;
    return String(error);
}
/** 从可能嵌套 `{data: ...}` 的响应里取字符串。 */
function pickString(value, paths) {
    for (const path of paths) {
        const found = resolvePath(value, path);
        if (typeof found === 'string' && found.length > 0)
            return found;
    }
    return undefined;
}
function pickArray(value) {
    if (Array.isArray(value))
        return value;
    if (value && typeof value === 'object') {
        for (const key of ['data', 'messages', 'items', 'list']) {
            const candidate = value[key];
            if (Array.isArray(candidate))
                return candidate;
        }
    }
    return [];
}
function resolvePath(value, path) {
    let current = value;
    for (const segment of path.split('.')) {
        if (!current || typeof current !== 'object')
            return undefined;
        current = current[segment];
    }
    return current;
}
/** 尽量从一条消息里挖出可读文本。挖不到就返回空，不抛异常。 */
function extractText(item) {
    if (!item || typeof item !== 'object')
        return undefined;
    const record = item;
    const rawContent = record.content ?? record.data;
    let content = rawContent;
    if (typeof rawContent === 'string') {
        try {
            content = JSON.parse(rawContent);
        }
        catch {
            return rawContent.trim() || undefined;
        }
    }
    const items = Array.isArray(content) ? content : [content];
    const parts = [];
    for (const entry of items) {
        if (!entry || typeof entry !== 'object')
            continue;
        const entryRecord = entry;
        if (typeof entryRecord.text === 'string')
            parts.push(entryRecord.text);
        else if (typeof entryRecord.content === 'string')
            parts.push(entryRecord.content);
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
function findPendingConfirmation(list) {
    for (const item of list) {
        if (!item || typeof item !== 'object')
            continue;
        const record = item;
        const rawContent = record.content;
        const content = typeof rawContent === 'string' ? safeJson(rawContent) : Array.isArray(rawContent) ? rawContent : [];
        if (!Array.isArray(content))
            continue;
        for (const entry of content) {
            if (!entry || typeof entry !== 'object')
                continue;
            const card = entry;
            if (card.status !== 'Confirming')
                continue;
            const details = card.confirmationDetails;
            const callId = typeof card.call_id === 'string' ? card.call_id : undefined;
            if (!callId || !details)
                continue;
            const type = typeof details.type === 'string' ? details.type : 'info';
            const summary = typeof details.command === 'string'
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
function safeJson(text) {
    try {
        return JSON.parse(text);
    }
    catch {
        return undefined;
    }
}
/**
 * 确认卡片的可选项。
 *
 * 这些字面值必须和 aioncore / 渲染进程的 `ToolConfirmationOutcome` 完全一致，
 * 因为最终会作为 `confirm_key` 原样回传。写错一个字符，确认就会失败。
 */
function optionsForConfirmation(type) {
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
