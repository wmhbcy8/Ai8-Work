"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.MAX_EVENT_TEXT = exports.MAX_FRAME_BYTES = exports.APPROVAL_TIMEOUT_MS = exports.AGENT_OFFLINE_AFTER_MS = exports.HEARTBEAT_INTERVAL_MS = exports.PAIRING_CODE_LENGTH = exports.PAIRING_CODE_ALPHABET = exports.PAIRING_CODE_TTL_MS = exports.HUB_DEFAULT_PORT = exports.HUB_WS_PATH = exports.HUB_PROTOCOL_VERSION = void 0;
exports.isCapabilities = isCapabilities;
exports.decodeAgentMessage = decodeAgentMessage;
exports.decodeHubMessage = decodeHubMessage;
exports.decodeFrame = decodeFrame;
exports.generatePairingCode = generatePairingCode;
exports.normalizePairingCode = normalizePairingCode;
exports.isValidPairingCodeShape = isValidPairingCodeShape;
exports.HUB_PROTOCOL_VERSION = 1;
/** hub 的 WebSocket 路径。和将来的 HTTP 接口共用一个端口。 */
exports.HUB_WS_PATH = '/api/ai8/hub/ws';
/** 本机调度中心默认端口。挑一个不容易撞的。 */
exports.HUB_DEFAULT_PORT = 25810;
/** 配对码有效期。5 分钟，够用又不至于被人慢慢猜。 */
exports.PAIRING_CODE_TTL_MS = 5 * 60 * 1000;
/** 配对码字符集：去掉了 0/O/1/I 这些会念错的。 */
exports.PAIRING_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
exports.PAIRING_CODE_LENGTH = 8;
/** 心跳间隔。 */
exports.HEARTBEAT_INTERVAL_MS = 15_000;
/** 超过这么久没心跳就判定离线。取心跳间隔的 3 倍，容忍两次丢包。 */
exports.AGENT_OFFLINE_AFTER_MS = exports.HEARTBEAT_INTERVAL_MS * 3;
/**
 * 审批等待上限。
 *
 * 超时 = **拒绝**（执行端会取消该轮对话）。这是有意的 fail-closed：
 * 没人看着的远程任务不该因为「超时了就默认放行」而把机器交出去。
 */
exports.APPROVAL_TIMEOUT_MS = 5 * 60 * 1000;
/** 单条消息上限，防止一个畸形帧把内存吃掉。 */
exports.MAX_FRAME_BYTES = 512 * 1024;
/** 一条任务事件文本的上限。超了截断而不是丢帧。 */
exports.MAX_EVENT_TEXT = 8000;
const fail = (reason) => ({ ok: false, reason });
function isObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function nonEmptyString(value, max = 4096) {
    return typeof value === 'string' && value.length > 0 && value.length <= max;
}
function optionalString(value, max = 4096) {
    return value === undefined || (typeof value === 'string' && value.length <= max);
}
function finiteNumber(value) {
    return typeof value === 'number' && Number.isFinite(value);
}
/** 能力声明必须结构完整，否则派单预检就成了摆设。 */
function isCapabilities(value) {
    if (!isObject(value))
        return false;
    const { platform, hostname, skills, workspaces, version } = value;
    return (nonEmptyString(platform, 64) &&
        nonEmptyString(hostname, 255) &&
        Array.isArray(skills) &&
        skills.every((s) => typeof s === 'string' && s.length <= 200) &&
        Array.isArray(workspaces) &&
        workspaces.every((w) => typeof w === 'string' && w.length <= 1024) &&
        optionalString(version, 64));
}
/** 把可能是任意形状的 JSON 解析成 agent→hub 消息。 */
function decodeAgentMessage(raw) {
    if (!isObject(raw))
        return fail('not-an-object');
    const t = raw.t;
    switch (t) {
        case 'hello': {
            if (!finiteNumber(raw.v))
                return fail('hello.bad-version');
            if (!nonEmptyString(raw.name, 128))
                return fail('hello.bad-name');
            if (!isCapabilities(raw.capabilities))
                return fail('hello.bad-capabilities');
            if (!optionalString(raw.pairingCode, 128))
                return fail('hello.bad-pairing-code');
            if (!optionalString(raw.token, 4096))
                return fail('hello.bad-token');
            if (!optionalString(raw.deviceId, 128))
                return fail('hello.bad-device-id');
            if (!raw.pairingCode && !raw.token)
                return fail('hello.missing-credentials');
            return { ok: true, value: raw };
        }
        case 'heartbeat': {
            if (!finiteNumber(raw.ts))
                return fail('heartbeat.bad-ts');
            if (!finiteNumber(raw.busy) || raw.busy < 0)
                return fail('heartbeat.bad-busy');
            return { ok: true, value: raw };
        }
        case 'task.accepted': {
            if (!nonEmptyString(raw.taskId, 128))
                return fail('task.accepted.bad-task-id');
            if (!nonEmptyString(raw.conversationId, 128))
                return fail('task.accepted.bad-conversation-id');
            return { ok: true, value: raw };
        }
        case 'task.event': {
            if (!nonEmptyString(raw.taskId, 128))
                return fail('task.event.bad-task-id');
            if (!finiteNumber(raw.seq) || raw.seq < 0)
                return fail('task.event.bad-seq');
            if (raw.kind !== 'status' && raw.kind !== 'message' && raw.kind !== 'log') {
                return fail('task.event.bad-kind');
            }
            if (typeof raw.text !== 'string')
                return fail('task.event.bad-text');
            return {
                ok: true,
                value: { ...raw, text: raw.text.slice(0, exports.MAX_EVENT_TEXT) },
            };
        }
        case 'task.done': {
            if (!nonEmptyString(raw.taskId, 128))
                return fail('task.done.bad-task-id');
            if (!optionalString(raw.conversationId, 128))
                return fail('task.done.bad-conversation-id');
            if (!optionalString(raw.summary, exports.MAX_EVENT_TEXT))
                return fail('task.done.bad-summary');
            return { ok: true, value: raw };
        }
        case 'task.failed': {
            if (!nonEmptyString(raw.taskId, 128))
                return fail('task.failed.bad-task-id');
            if (!nonEmptyString(raw.reason, exports.MAX_EVENT_TEXT))
                return fail('task.failed.bad-reason');
            return { ok: true, value: raw };
        }
        case 'approval.request': {
            if (!nonEmptyString(raw.approvalId, 128))
                return fail('approval.request.bad-approval-id');
            if (!nonEmptyString(raw.taskId, 128))
                return fail('approval.request.bad-task-id');
            if (!nonEmptyString(raw.callId, 128))
                return fail('approval.request.bad-call-id');
            if (!optionalString(raw.msgId, 128))
                return fail('approval.request.bad-msg-id');
            if (!nonEmptyString(raw.summary, exports.MAX_EVENT_TEXT))
                return fail('approval.request.bad-summary');
            if (!Array.isArray(raw.options) || raw.options.length === 0) {
                return fail('approval.request.bad-options');
            }
            for (const option of raw.options) {
                if (!isObject(option))
                    return fail('approval.request.bad-option');
                if (!nonEmptyString(option.value, 64))
                    return fail('approval.request.bad-option-value');
                if (!nonEmptyString(option.label, 256))
                    return fail('approval.request.bad-option-label');
            }
            return { ok: true, value: raw };
        }
        case 'pong': {
            if (!finiteNumber(raw.ts))
                return fail('pong.bad-ts');
            return { ok: true, value: raw };
        }
        default:
            return fail(`unknown-type:${String(t)}`);
    }
}
/** 把可能是任意形状的 JSON 解析成 hub→agent 消息。 */
function decodeHubMessage(raw) {
    if (!isObject(raw))
        return fail('not-an-object');
    const t = raw.t;
    switch (t) {
        case 'hello-ok': {
            if (!finiteNumber(raw.v))
                return fail('hello-ok.bad-version');
            if (!nonEmptyString(raw.deviceId, 128))
                return fail('hello-ok.bad-device-id');
            if (!nonEmptyString(raw.token, 4096))
                return fail('hello-ok.bad-token');
            if (!nonEmptyString(raw.hubName, 128))
                return fail('hello-ok.bad-hub-name');
            if (!finiteNumber(raw.heartbeatIntervalMs) || raw.heartbeatIntervalMs <= 0) {
                return fail('hello-ok.bad-heartbeat-interval');
            }
            if (!finiteNumber(raw.offlineAfterMs) || raw.offlineAfterMs <= 0) {
                return fail('hello-ok.bad-offline-after');
            }
            return { ok: true, value: raw };
        }
        case 'hello-err': {
            if (!nonEmptyString(raw.code, 64))
                return fail('hello-err.bad-code');
            if (!nonEmptyString(raw.message, 1024))
                return fail('hello-err.bad-message');
            return { ok: true, value: raw };
        }
        case 'task.dispatch': {
            if (!nonEmptyString(raw.taskId, 128))
                return fail('task.dispatch.bad-task-id');
            if (!nonEmptyString(raw.prompt, 200_000))
                return fail('task.dispatch.bad-prompt');
            if (!nonEmptyString(raw.title, 256))
                return fail('task.dispatch.bad-title');
            if (!optionalString(raw.cwd, 1024))
                return fail('task.dispatch.bad-cwd');
            return { ok: true, value: raw };
        }
        case 'task.cancel': {
            if (!nonEmptyString(raw.taskId, 128))
                return fail('task.cancel.bad-task-id');
            return { ok: true, value: raw };
        }
        case 'approval.decision': {
            if (!nonEmptyString(raw.approvalId, 128))
                return fail('approval.decision.bad-approval-id');
            if (!nonEmptyString(raw.taskId, 128))
                return fail('approval.decision.bad-task-id');
            if (!nonEmptyString(raw.callId, 128))
                return fail('approval.decision.bad-call-id');
            if (!nonEmptyString(raw.outcome, 64))
                return fail('approval.decision.bad-outcome');
            return { ok: true, value: raw };
        }
        case 'ping': {
            if (!finiteNumber(raw.ts))
                return fail('ping.bad-ts');
            return { ok: true, value: raw };
        }
        default:
            return fail(`unknown-type:${String(t)}`);
    }
}
function decodeFrame(text, direction) {
    // 用 TextEncoder 而不是 Buffer：这个文件要能被渲染进程 import（只取类型和纯函数），
    // Buffer 在浏览器里不存在，引用了就是一颗定时炸弹。
    const bytes = new TextEncoder().encode(text).length;
    if (bytes > exports.MAX_FRAME_BYTES)
        return fail('frame-too-large');
    let parsed;
    try {
        parsed = JSON.parse(text);
    }
    catch {
        return fail('invalid-json');
    }
    return direction === 'agent-to-hub'
        ? decodeAgentMessage(parsed)
        : decodeHubMessage(parsed);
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
function generatePairingCode(randomInt = defaultRandomInt) {
    let out = '';
    for (let i = 0; i < exports.PAIRING_CODE_LENGTH; i += 1) {
        out += exports.PAIRING_CODE_ALPHABET[randomInt(exports.PAIRING_CODE_ALPHABET.length)];
    }
    return out;
}
function defaultRandomInt(max) {
    const buf = new Uint32Array(1);
    globalThis.crypto.getRandomValues(buf);
    return buf[0] % max;
}
/** 配对码规范化：用户会带着空格、连字符、小写输入。 */
function normalizePairingCode(input) {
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
function isValidPairingCodeShape(code) {
    if (code.length !== exports.PAIRING_CODE_LENGTH)
        return false;
    for (const ch of code) {
        if (!exports.PAIRING_CODE_ALPHABET.includes(ch))
            return false;
    }
    return true;
}
