/**
 * S6 多端协作 —— 调度中心核心状态机单测。
 *
 * 这些测试跑在 CI 的 `bunx vitest run` 里，**不需要起真端口**：HubCore 是纯逻辑，
 * socket 只是一个 `{ send, close }` 的鸭子类型。所以配对、注册、心跳、掉线、
 * 派单、审批这整条链路都能在这里被锁死。
 *
 * 重点保护的是「安全边界」而不是「功能能跑」：
 *   - 配对码只能换一次凭证
 *   - 过期码必须拒绝
 *   - 拿 A 的 token 冒充 B 必须拒绝
 *   - token 明文不能出现在设备视图里
 *   - 离线设备派单必须失败而不是假装成功
 */

import { describe, expect, it } from 'vitest';

import { HubCore, type IHubConnection, type IHubCoreCallbacks } from '@/common/ai8hub/hubCore';
import {
  AGENT_OFFLINE_AFTER_MS,
  HUB_PROTOCOL_VERSION,
  PAIRING_CODE_TTL_MS,
  decodeAgentMessage,
  decodeFrame,
  decodeHubMessage,
  isValidPairingCodeShape,
  normalizePairingCode,
  type THubToAgentMessage,
} from '@/common/ai8hub/protocol';
import { optionsForConfirmation } from '@process/ai8hub/agentHost';

class FakeConnection implements IHubConnection {
  readonly sent: THubToAgentMessage[] = [];
  closed = false;
  closeReason?: string;

  constructor(public readonly id: string) {}

  send(message: THubToAgentMessage): void {
    this.sent.push(message);
  }

  close(reason?: string): void {
    this.closed = true;
    this.closeReason = reason;
  }

  lastOfType<T extends THubToAgentMessage['t']>(type: T): Extract<THubToAgentMessage, { t: T }> | undefined {
    for (let i = this.sent.length - 1; i >= 0; i -= 1) {
      if (this.sent[i].t === type) return this.sent[i] as Extract<THubToAgentMessage, { t: T }>;
    }
    return undefined;
  }
}

interface Harness {
  core: HubCore;
  clock: { value: number };
  connections: FakeConnection[];
  next: () => FakeConnection;
  connect: () => FakeConnection;
}

function makeHarness(callbacks: IHubCoreCallbacks = {}): Harness {
  const clock = { value: 1_700_000_000_000 };
  const connections: FakeConnection[] = [];
  let seq = 0;
  let tokenSeq = 0;

  const core = buildCore(clock, callbacks, () => {
    tokenSeq += 1;
    return `token-${tokenSeq}`;
  });

  const next = () => {
    seq += 1;
    const connection = new FakeConnection(`conn-${seq}`);
    connections.push(connection);
    core.attachConnection(connection);
    return connection;
  };

  const connect = () => {
    const connection = next();
    core.registerConnection();
    return connection;
  };

  return { core, clock, connections, next, connect };
}

function buildCore(clock: { value: number }, callbacks: IHubCoreCallbacks, createToken: () => string): HubCore {
  return new HubCore(
    {
      now: () => clock.value,
      randomInt: (max) => 0,
      createToken,
      hashToken: (token) => `hash(${token})`,
      hubName: '测试调度中心',
    },
    callbacks
  );
}

const hello = (overrides: Record<string, unknown> = {}) => ({
  t: 'hello' as const,
  v: HUB_PROTOCOL_VERSION,
  name: 'BOOK',
  capabilities: { platform: 'darwin', hostname: 'book.local', skills: [], workspaces: [] },
  ...overrides,
});

/**
 * 走一遍「发码 → 握手」。
 *
 * 注意：这里**不是 async**。它是纯同步逻辑（HubCore 不碰 I/O），
 * 写成 async 会让调用方忘了 await，解构出来全是 undefined —— 这种错
 * 在 review 里极难看出来，所以刻意保持同步。
 */
function pairDevice(harness: Harness, name = 'BOOK') {
  const code = harness.core.createPairingCode();
  const connection = harness.connect();
  const ok = harness.core.handleMessage(connection, hello({ name, pairingCode: code.code }));
  const helloOk = connection.lastOfType('hello-ok');
  return { code, connection, ok, helloOk };
}

describe('配对与注册', () => {
  it('配对码可以换到长期凭证，并登记成一设备', () => {
    const harness = makeHarness();
    const { ok, helloOk } = pairDevice(harness);

    expect(ok).toBe(true);
    expect(helloOk?.deviceId).toBeTruthy();
    expect(helloOk?.token).toBe('token-1');
    expect(helloOk?.hubName).toBe('测试调度中心');

    const devices = harness.core.listDevices();
    expect(devices).toHaveLength(1);
    expect(devices[0].name).toBe('BOOK');
    expect(devices[0].online).toBe(true);
    expect(devices[0].lastStatus).toBe('ready');
  });

  it('配对码是一次性的：同一个码不能用第二次', () => {
    const harness = makeHarness();
    const { code } = pairDevice(harness);

    const second = harness.connect();
    const accepted = harness.core.handleMessage(second, hello({ pairingCode: code.code }));

    expect(accepted).toBe(false);
    expect(second.lastOfType('hello-err')?.code).toBe('bad-pairing-code');
    expect(harness.core.listDevices()).toHaveLength(1);
  });

  it('过期的配对码被拒绝', () => {
    const harness = makeHarness();
    const code = harness.core.createPairingCode();
    harness.clock.value += PAIRING_CODE_TTL_MS + 1;

    const connection = harness.connect();
    const accepted = harness.core.handleMessage(connection, hello({ pairingCode: code.code }));

    expect(accepted).toBe(false);
    expect(connection.lastOfType('hello-err')?.code).toBe('pairing-code-expired');
  });

  it('协议版本不对直接拒绝', () => {
    const harness = makeHarness();
    const code = harness.core.createPairingCode();
    const connection = harness.connect();

    const accepted = harness.core.handleMessage(
      connection,
      hello({ v: HUB_PROTOCOL_VERSION + 1, pairingCode: code.code })
    );

    expect(accepted).toBe(false);
    expect(connection.lastOfType('hello-err')?.code).toBe('bad-version');
  });

  it('凭证可以重连，且不会重复登记设备', () => {
    const harness = makeHarness();
    const { helloOk } = pairDevice(harness);

    const again = harness.connect();
    const accepted = harness.core.handleMessage(again, hello({ token: helloOk?.token, deviceId: helloOk?.deviceId }));

    expect(accepted).toBe(true);
    expect(harness.core.listDevices()).toHaveLength(1);
    // 重连回显的是客户端自己带来的凭证，不会下发新的。
    expect(again.lastOfType('hello-ok')?.token).toBe(helloOk?.token);
  });

  it('拿 A 的设备 id 配 B 的凭证必须被拒', () => {
    const harness = makeHarness();
    const { helloOk } = pairDevice(harness);

    const attacker = harness.connect();
    const accepted = harness.core.handleMessage(
      attacker,
      hello({ token: helloOk?.token, deviceId: 'dev_someone_else' })
    );

    expect(accepted).toBe(false);
    expect(attacker.lastOfType('hello-err')?.code).toBe('unknown-device');
  });

  it('未知凭证被拒', () => {
    const harness = makeHarness();
    const connection = harness.connect();
    const accepted = harness.core.handleMessage(connection, hello({ token: 'not-a-real-token' }));

    expect(accepted).toBe(false);
    expect(connection.lastOfType('hello-err')?.code).toBe('bad-token');
  });

  it('设备视图里绝不能出现 token 哈希', () => {
    const harness = makeHarness();
    pairDevice(harness);
    const [device] = harness.core.listDevices();

    expect(Object.keys(device)).not.toContain('tokenHash');
    expect(JSON.stringify(device)).not.toContain('hash(');
  });

  it('同一设备重复连接会踢掉旧连接，而不是变成两台', () => {
    const harness = makeHarness();
    const { connection: first, helloOk } = pairDevice(harness);

    const second = harness.connect();
    harness.core.handleMessage(second, hello({ token: helloOk?.token }));

    // 旧连接被断开后不能再派单到它身上。
    harness.core.handleDisconnect(first.id);
    expect(harness.core.listDevices()).toHaveLength(1);
    expect(harness.core.listDevices()[0].online).toBe(true);
  });
});

describe('心跳与离线', () => {
  it('心跳过久未到会判定离线，但设备记录保留', () => {
    const harness = makeHarness();
    const { connection } = pairDevice(harness);

    harness.clock.value += AGENT_OFFLINE_AFTER_MS + 1000;
    harness.core.sweep();

    const [device] = harness.core.listDevices();
    expect(device.online).toBe(false);
    // 关键：不是 unknown，而是「曾经在线过，现在断了」，两者对用户意义不同。
    expect(device.lastStatus).toBe('disconnected');
    expect(device.note).toContain('没有心跳');

    // 记录还在，重连能复用。
    expect(harness.core.getDevice(device.deviceId)).toBeTruthy();
    harness.core.handleDisconnect(connection.id);
  });

  it('没握手就发心跳的连接会被断开', () => {
    const harness = makeHarness();
    const connection = harness.connect();

    const keep = harness.core.handleMessage(connection, { t: 'heartbeat', ts: 1, busy: 0 });

    expect(keep).toBe(false);
    expect(connection.closed).toBe(true);
  });

  it('心跳里的 busy 会体现在设备视图上', () => {
    const harness = makeHarness();
    const { connection } = pairDevice(harness);
    harness.core.handleMessage(connection, { t: 'heartbeat', ts: harness.clock.value, busy: 2 });

    expect(harness.core.listDevices()[0].busy).toBe(2);
  });

  it('解绑会删掉记录', () => {
    const harness = makeHarness();
    const { helloOk } = pairDevice(harness);

    expect(harness.core.revokeDevice(helloOk?.deviceId ?? '')).toBe(true);
    expect(harness.core.listDevices()).toHaveLength(0);
  });
});

describe('派单', () => {
  it('在线设备可以收到派单', () => {
    const harness = makeHarness();
    const { connection, helloOk } = pairDevice(harness);

    const sent = harness.core.sendToDevice(helloOk?.deviceId ?? '', {
      t: 'task.dispatch',
      taskId: 'task-1',
      prompt: '看看我桌面上的报表',
      title: '看报表',
    });

    expect(sent).toBe(true);
    expect(connection.lastOfType('task.dispatch')?.prompt).toBe('看看我桌面上的报表');
    // 派单会先占一个 busy 槽，避免「已派发但心跳还没回来」这段时间显示空闲。
    expect(harness.core.listDevices()[0].busy).toBe(1);
  });

  it('离线设备派单返回 false，不能假装成功', () => {
    const harness = makeHarness();
    const { helloOk } = pairDevice(harness);
    harness.clock.value += AGENT_OFFLINE_AFTER_MS + 1000;
    harness.core.sweep();

    const sent = harness.core.sendToDevice(helloOk?.deviceId ?? '', {
      t: 'task.dispatch',
      taskId: 'task-1',
      prompt: 'x',
      title: 'x',
    });

    expect(sent).toBe(false);
  });

  it('未知设备派单返回 false', () => {
    const harness = makeHarness();
    expect(harness.core.sendToDevice('dev_nope', { t: 'task.cancel', taskId: 't' })).toBe(false);
  });
});

describe('事件与审批回调', () => {
  it('任务事件会带上是哪台设备发来的', () => {
    const events: Array<{ deviceId: string; taskId: string; text: string }> = [];
    const harness = makeHarness({
      onTaskEvent: (deviceId, message) => {
        events.push({ deviceId, taskId: message.taskId, text: message.text });
      },
    });
    const { connection, helloOk } = pairDevice(harness);

    harness.core.handleMessage(connection, {
      t: 'task.event',
      taskId: 'task-1',
      seq: 1,
      kind: 'message',
      text: '第一步做完了',
    });

    expect(events).toEqual([{ deviceId: helloOk?.deviceId, taskId: 'task-1', text: '第一步做完了' }]);
  });

  it('审批请求把选项原样转上去，派单方只能在里面选', () => {
    const requests: Array<{ taskId: string; options: string[] }> = [];
    const harness = makeHarness({
      onApprovalRequest: (_deviceId, message) => {
        requests.push({ taskId: message.taskId, options: message.options.map((o) => o.value) });
      },
    });
    const { connection, helloOk } = pairDevice(harness);

    harness.core.handleMessage(connection, {
      t: 'approval.request',
      approvalId: 'ap-1',
      taskId: 'task-1',
      callId: 'call-1',
      summary: 'rm -rf build',
      options: [
        { value: 'proceed_once', label: '仅本次允许' },
        { value: 'cancel', label: '拒绝' },
      ],
    });

    expect(requests).toEqual([{ taskId: 'task-1', options: ['proceed_once', 'cancel'] }]);

    // 回传决定，选项值必须原样带给执行端。
    harness.core.sendToDevice(helloOk?.deviceId ?? '', {
      t: 'approval.decision',
      approvalId: 'ap-1',
      taskId: 'task-1',
      callId: 'call-1',
      outcome: 'cancel',
    });
    expect(connection.lastOfType('approval.decision')?.outcome).toBe('cancel');
  });
});

describe('配对码格式', () => {
  it('生成的码是 8 位且在字母表内', () => {
    const harness = makeHarness();
    const code = harness.core.createPairingCode();
    expect(code.code).toHaveLength(8);
    expect(isValidPairingCodeShape(code.code)).toBe(true);
  });

  it('用户输入会被规范化（小写、空格、连字符）', () => {
    expect(normalizePairingCode(' ab-cd ef23 ')).toBe('ABCDEF23');
  });

  it('长度不对或字符非法都不算合法形状', () => {
    expect(isValidPairingCodeShape('ABCD')).toBe(false);
    expect(isValidPairingCodeShape('ABCDEFG0')).toBe(false); // 0 不在字母表里
  });

  it('生成的码不重复（同一时刻多码共存）', () => {
    const clock = { value: 1_700_000_000_000 };
    let counter = 0;
    const core = new HubCore({
      now: () => clock.value,
      // 每次取 +1 的随机源。字母表 32 个字符、每个码占 8 次取值，
      // 所以最多能出 4 个互不相同的码（第 5 个会绕回第 1 个的取值）。
      randomInt: () => {
        counter += 1;
        return counter % 32;
      },
      createToken: () => 'token',
      hashToken: (token) => `hash(${token})`,
    });

    const codes = new Set<string>();
    for (let i = 0; i < 4; i += 1) codes.add(core.createPairingCode().code);
    expect(codes.size).toBe(4);
  });
});

describe('协议解析的防御性', () => {
  it('非对象 / 缺字段被拒绝，未知类型只被忽略', () => {
    expect(decodeAgentMessage(null).ok).toBe(false);
    expect(decodeAgentMessage([]).ok).toBe(false);
    // 未知类型**不算拒绝**：它是「忽略」。以前这里是 ok:false，导致版本错配时
    // 老版本主动断连（见「版本错配时的前向兼容」那组测试）。
    expect(decodeAgentMessage({ t: 'nope' })).toMatchObject({ ok: true, ignored: 'nope' });
    expect(decodeAgentMessage({ t: 'hello', v: 1 }).ok).toBe(false);
    expect(decodeAgentMessage({ t: 'heartbeat' }).ok).toBe(false);
  });

  it('hello 必须带凭证（配对码或 token 至少一个）', () => {
    const result = decodeAgentMessage({
      t: 'hello',
      v: 1,
      name: 'BOOK',
      capabilities: { platform: 'darwin', hostname: 'h', skills: [], workspaces: [] },
    });
    expect(result.ok).toBe(false);
  });

  it('能力声明结构不完整会被拒（否则派单预检就是摆设）', () => {
    const result = decodeAgentMessage({
      t: 'hello',
      v: 1,
      name: 'BOOK',
      token: 'x',
      capabilities: { platform: 'darwin', hostname: 'h' },
    });
    expect(result.ok).toBe(false);
  });

  it('审批决定必须带合法 outcome', () => {
    expect(decodeHubMessage({ t: 'approval.decision', approvalId: 'a', taskId: 't', callId: 'c' }).ok).toBe(false);
    expect(
      decodeHubMessage({
        t: 'approval.decision',
        approvalId: 'a',
        taskId: 't',
        callId: 'c',
        outcome: 'cancel',
      }).ok
    ).toBe(true);
  });

  it('审批请求必须带非空选项', () => {
    expect(
      decodeAgentMessage({
        t: 'approval.request',
        approvalId: 'a',
        taskId: 't',
        callId: 'c',
        summary: 's',
        options: [],
      }).ok
    ).toBe(false);
  });

  it('超长事件文本会被截断而不是整帧丢掉', () => {
    const long = 'x'.repeat(20_000);
    const result = decodeAgentMessage({ t: 'task.event', taskId: 't', seq: 1, kind: 'log', text: long });
    expect(result.ok).toBe(true);
    if (result.ok && result.value.t === 'task.event') {
      expect(result.value.text.length).toBeLessThan(long.length);
      expect(result.value.text.length).toBeGreaterThan(0);
    }
  });
});

describe('确认选项字面量', () => {
  it('exec / edit 给「仅本次 / 总是 / 拒绝」三个选项', () => {
    expect(optionsForConfirmation('exec').map((o) => o.value)).toEqual(['proceed_once', 'proceed_always', 'cancel']);
  });

  it('mcp 多给两个「总是允许」粒度', () => {
    expect(optionsForConfirmation('mcp').map((o) => o.value)).toEqual([
      'proceed_once',
      'proceed_always_tool',
      'proceed_always_server',
      'cancel',
    ]);
  });

  it('未知类型也至少给出「继续 / 拒绝」，不会返回空数组', () => {
    const options = optionsForConfirmation('whatever');
    expect(options.length).toBeGreaterThanOrEqual(2);
    expect(options.some((o) => o.value === 'cancel')).toBe(true);
  });
});

/**
 * 对等派单：设备之间互相派活，调度中心只做转发。
 *
 * 这一组守的是「谁有资格派单」和「进度一定要回到发起方」两件事：
 *   - 没握手的连接不能派单（不能靠消息里自称的 id 冒充）
 *   - 派给离线设备必须当场失败，不能假装成功让人干等
 *   - 执行端的审批只发给发起方，调度中心不抢决定权
 *   - 执行端断线，发起方必须立刻收到「失败」，不能永远停在运行中
 */
describe('对等派单', () => {
  const dispatchRequest = (overrides: Record<string, unknown> = {}) => ({
    t: 'dispatch.request' as const,
    requestId: 'req-1',
    targetDeviceId: '',
    prompt: '把桌面文件列一下',
    title: '列目录',
    ...overrides,
  });

  /** 拉起两台已经配好对的设备 */
  function twoDevices(callbacks: IHubCoreCallbacks = {}) {
    const harness = makeHarness(callbacks);
    const a = pairDevice(harness, 'LAPTOP');
    const b = pairDevice(harness, 'BOOK');
    return {
      harness,
      aConnection: a.connection,
      aDeviceId: a.helloOk?.deviceId ?? '',
      bConnection: b.connection,
      bDeviceId: b.helloOk?.deviceId ?? '',
    };
  }

  it('A 能派给 B：B 收到任务，A 收到受理结果和同款 taskId', () => {
    const { harness, aConnection, bConnection, bDeviceId } = twoDevices();

    const accepted = harness.core.handleMessage(aConnection, dispatchRequest({ targetDeviceId: bDeviceId }));

    expect(accepted).toBe(true);
    const taskDispatch = bConnection.lastOfType('task.dispatch');
    expect(taskDispatch?.prompt).toBe('把桌面文件列一下');

    const result = aConnection.lastOfType('dispatch.result');
    expect(result?.ok).toBe(true);
    expect(result?.taskId).toBe(taskDispatch?.taskId);
    expect(result?.deviceName).toBe('BOOK');
  });

  it('派给离线设备当场失败，不会让发起方干等', () => {
    const { harness, aConnection, bConnection, bDeviceId } = twoDevices();
    harness.core.handleDisconnect(bConnection.id);

    harness.core.handleMessage(aConnection, dispatchRequest({ targetDeviceId: bDeviceId }));

    const result = aConnection.lastOfType('dispatch.result');
    expect(result?.ok).toBe(false);
    expect(result?.error).toContain('离线');
  });

  it('派给自己被拒绝', () => {
    const { harness, aConnection, aDeviceId } = twoDevices();

    harness.core.handleMessage(aConnection, dispatchRequest({ targetDeviceId: aDeviceId }));

    expect(aConnection.lastOfType('dispatch.result')?.ok).toBe(false);
  });

  it('没有握手的连接不能派单——身份只能来自连接，不能信消息里自称的 id', () => {
    const { harness, bDeviceId } = twoDevices();
    const stranger = harness.next();

    const handled = harness.core.handleMessage(stranger, dispatchRequest({ targetDeviceId: bDeviceId }));

    expect(handled).toBe(false);
    expect(stranger.sent).toHaveLength(0);
  });

  it('执行端的进度会镜像回发起方', () => {
    const { harness, aConnection, bConnection, bDeviceId } = twoDevices();
    harness.core.handleMessage(aConnection, dispatchRequest({ targetDeviceId: bDeviceId }));
    const taskId = bConnection.lastOfType('task.dispatch')?.taskId ?? '';
    aConnection.sent.length = 0;

    harness.core.handleMessage(bConnection, { t: 'task.accepted', taskId, conversationId: 'conv-1' });
    harness.core.handleMessage(bConnection, { t: 'task.event', taskId, seq: 1, kind: 'log', text: '正在读文件' });
    harness.core.handleMessage(bConnection, { t: 'task.done', taskId, conversationId: 'conv-1', summary: '好了' });

    const mirrors = aConnection.sent.filter((item) => item.t === 'task.mirror');
    expect(mirrors.map((item) => item.status)).toEqual(['running', undefined, 'done']);
    const eventMirror = mirrors[1] as Extract<THubToAgentMessage, { t: 'task.mirror' }>;
    expect(eventMirror.event?.text).toBe('正在读文件');
    // 执行端的名字要带回去，发起方不用再查一次设备表
    expect(eventMirror.deviceName).toBe('BOOK');
  });

  it('审批只发给发起方，调度中心不抢决定权', () => {
    const approvals: string[] = [];
    const { harness, aConnection, bConnection, bDeviceId } = twoDevices({
      onApprovalRequest: (_deviceId, message) => approvals.push(message.approvalId),
    });
    harness.core.handleMessage(aConnection, dispatchRequest({ targetDeviceId: bDeviceId }));
    const taskId = bConnection.lastOfType('task.dispatch')?.taskId ?? '';

    harness.core.handleMessage(bConnection, {
      t: 'approval.request',
      approvalId: 'ap-1',
      taskId,
      callId: 'call-1',
      summary: '要执行 rm -rf',
      options: [{ value: 'proceed_once', label: '允许一次' }],
    });

    expect(aConnection.lastOfType('approval.mirror')?.approvalId).toBe('ap-1');
    expect(approvals).toEqual([]);
  });

  it('发起方的审批决定能转发到执行端', () => {
    const { harness, aConnection, bConnection, bDeviceId } = twoDevices();
    harness.core.handleMessage(aConnection, dispatchRequest({ targetDeviceId: bDeviceId }));
    const taskId = bConnection.lastOfType('task.dispatch')?.taskId ?? '';
    harness.core.handleMessage(bConnection, {
      t: 'approval.request',
      approvalId: 'ap-1',
      taskId,
      callId: 'call-1',
      summary: '要执行 rm -rf',
      options: [{ value: 'proceed_once', label: '允许一次' }],
    });

    harness.core.handleMessage(aConnection, { t: 'approval.decide.request', approvalId: 'ap-1', outcome: 'cancel' });

    const decision = bConnection.lastOfType('approval.decision');
    expect(decision?.outcome).toBe('cancel');
    expect(decision?.callId).toBe('call-1');
  });

  it('发起方能取消自己派出去的任务，但取消不了别人的', () => {
    const { harness, aConnection, bConnection, bDeviceId } = twoDevices();
    harness.core.handleMessage(aConnection, dispatchRequest({ targetDeviceId: bDeviceId }));
    const taskId = bConnection.lastOfType('task.dispatch')?.taskId ?? '';

    // B 自己去取消 A 派的活 —— 应该被静默忽略
    harness.core.handleMessage(bConnection, { t: 'task.cancel.request', taskId });
    expect(bConnection.lastOfType('task.cancel')).toBeUndefined();

    harness.core.handleMessage(aConnection, { t: 'task.cancel.request', taskId });
    expect(bConnection.lastOfType('task.cancel')?.taskId).toBe(taskId);
  });

  it('执行端断线，发起方立刻收到失败而不是永远转圈', () => {
    const { harness, aConnection, bConnection, bDeviceId } = twoDevices();
    harness.core.handleMessage(aConnection, dispatchRequest({ targetDeviceId: bDeviceId }));
    const taskId = bConnection.lastOfType('task.dispatch')?.taskId ?? '';
    aConnection.sent.length = 0;

    harness.core.handleDisconnect(bConnection.id);

    const mirror = aConnection.lastOfType('task.mirror');
    expect(mirror?.taskId).toBe(taskId);
    expect(mirror?.status).toBe('failed');
  });

  it('设备表快照推给每条连接，并且各自剔掉自己', () => {
    const { harness, aConnection, bConnection } = twoDevices();

    const snapshotForA = aConnection.lastOfType('devices.snapshot');
    const snapshotForB = bConnection.lastOfType('devices.snapshot');

    expect(snapshotForA?.devices.map((item) => item.name)).toEqual(['BOOK']);
    expect(snapshotForB?.devices.map((item) => item.name)).toEqual(['LAPTOP']);
    expect(harness.core.listDevices()).toHaveLength(2);
  });
});

/**
 * 新增的对等派单消息必须过得了解析器。
 *
 * 这条看着像废话，但它守的是一个真实的坑：解析器是「不认识的类型直接丢弃」，
 * 所以一旦漏加一个 case，功能不会报错，只会**安静地什么都不发生** ——
 * 排查起来比崩溃难十倍。
 */
describe('对等派单消息的解析', () => {
  it('执行端能解析 dispatch.request', () => {
    const decoded = decodeAgentMessage({
      t: 'dispatch.request',
      requestId: 'req-1',
      targetDeviceId: 'dev-2',
      prompt: '做事',
      title: '标题',
    });
    expect(decoded.ok).toBe(true);
  });

  it('发起方能解析 devices.snapshot 与 dispatch.result', () => {
    const snapshot = decodeHubMessage({
      t: 'devices.snapshot',
      devices: [
        {
          deviceId: 'dev-2',
          name: 'BOOK',
          online: true,
          busy: 0,
          lastStatus: 'ready',
          capabilities: { platform: 'darwin', hostname: 'book.local', skills: [], workspaces: [] },
        },
      ],
    });
    expect(snapshot.ok).toBe(true);

    const result = decodeHubMessage({
      t: 'dispatch.result',
      requestId: 'req-1',
      ok: true,
      taskId: 'task_1',
      deviceName: 'BOOK',
    });
    expect(result.ok).toBe(true);
  });

  it('task.mirror 的事件字段残缺时会被拒绝，而不是带着半截数据往下走', () => {
    const bad = decodeHubMessage({ t: 'task.mirror', taskId: 'task_1', event: { seq: 1, kind: 'log' } });
    expect(bad.ok).toBe(false);
  });

  it('派单请求缺 prompt 时被拒绝', () => {
    const bad = decodeAgentMessage({ t: 'dispatch.request', requestId: 'r', targetDeviceId: 'd', title: 't' });
    expect(bad.ok).toBe(false);
  });

  it('线上跑的是文本：decodeFrame 才做 JSON.parse，decodeAgentMessage 只吃对象', () => {
    // 这条是给「以后再加消息类型」的人看的：两个入口分工不同，
    // 把 JSON 字符串塞给 decodeAgentMessage 会一路 not-an-object 静默失败。
    const text = JSON.stringify({
      t: 'dispatch.request',
      requestId: 'r',
      targetDeviceId: 'd',
      prompt: 'p',
      title: 't',
    });
    expect(decodeFrame(text, 'agent-to-hub').ok).toBe(true);
    expect(decodeAgentMessage(text).ok).toBe(false);
    expect(decodeFrame('{', 'agent-to-hub')).toMatchObject({ ok: false, reason: 'invalid-json' });
  });
});

describe('版本错配时的前向兼容', () => {
  // 真实事故：调度中心先升级到 2.1.81，开始推 devices.snapshot，
  // 另一台还在 2.1.80 的机器解析失败后**主动断开**，
  // 于是陷入「连上→收到新帧→断开→重连」，用户看到的是「远程连不上」。
  //
  // 结论：不认识的类型必须被忽略，不能算解析失败。

  it('执行端忽略不认识的 hub→agent 类型，而不是报错', () => {
    const decoded = decodeFrame(JSON.stringify({ t: 'some.future.frame', x: 1 }), 'hub-to-agent');
    expect(decoded).toMatchObject({ ok: true, ignored: 'some.future.frame' });
  });

  it('调度中心忽略不认识的 agent→hub 类型', () => {
    const decoded = decodeFrame(JSON.stringify({ t: 'some.future.frame' }), 'agent-to-hub');
    expect(decoded).toMatchObject({ ok: true, ignored: 'some.future.frame' });
  });

  it('认识的类型不会走忽略分支，字段残缺仍按各自校验处理', () => {
    const decoded = decodeFrame(JSON.stringify({ t: 'task.mirror', taskId: 'x' }), 'hub-to-agent');
    expect('ignored' in decoded).toBe(false);
    expect('reason' in decoded).toBe(false);
  });

  it('坏 JSON 依然是硬失败', () => {
    expect(decodeFrame('not json', 'hub-to-agent').ok).toBe(false);
  });
});
