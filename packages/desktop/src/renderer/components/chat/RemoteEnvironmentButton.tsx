/**
 * 聊天输入框左下角的「执行环境」图标按钮 —— 点开选电脑、派任务、看进度。
 *
 * ## 为什么是图标 + 弹层
 *
 * v2.1.78 只把设备表放进了设置页；v2.1.80 在对话顶部加了一条常驻的「执行环境」条，
 * 但顶部很占地方，而且**新对话页（Guid）根本没有这条**，用户在新对话里没法给
 * 其它电脑上的 AI8 派活。现在改成 `+` 与草稿箱之间的一个圆图标（和 `+` 同款），
 * 点开才是原来的面板；对话页和 Guid 页共用同一个入口。
 *
 * ## 几个刻意的取舍
 *
 * 1. **没有配对设备时整个图标都不渲染**。绝大多数用户只有一台机器，不该被这个功能打扰。
 * 2. 派单用的是弹层里的**独立输入框**，不是复用主输入框。因为主输入框有三个平台
 *    各自的实现（acp / aionrs / gemini），去拦它等于在三处改发送逻辑，
 *    风险远大于收益；而「选电脑 + 写任务 + 派发」放在一起，用户也不会误解成
 *    「这条消息会记进当前对话」。
 * 3. 对话页里任务按 `originConversationId` 认领回当前对话 —— 不做全局任务列表，
 *    否则用户切个对话就找不到自己刚派出去的活。Guid 页还没有 conversationId，
 *    就只认领本次在这个弹层里派出去的任务。
 * 4. 弹层关着且没有配对设备时不轮询；有设备时原来 3 秒的兜底轮询照旧
 *    （设备掉线是「事件的缺失」，只靠 changed 事件永远收不到）。
 */
import { Button, Input, Message, Popover, Select, Tag, Tooltip } from '@arco-design/web-react';
import { CloseOne, Computer, LinkCloud, Send } from '@icon-park/react';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { IApprovalRequest, IDispatchTask, TEnvironmentStatus } from '@/common/ai8hub/types';
import { LOCAL_ENVIRONMENT_ID } from '@/common/ai8hub/protocol';
import { ipcBridge } from '@/common';
import type { IAi8Overview } from '@/common/adapter/ipcBridge';
import { iconColors } from '@/renderer/styles/colors';

const POLL_INTERVAL_MS = 3000;
const MAX_EVENTS_SHOWN = 6;
const MAX_LOCAL_TASKS = 10;

/** 状态 → Tag 颜色。和设置页保持一致的语气：绿=能用，橙=等确认，红=废了。 */
const STATUS_COLOR: Record<TEnvironmentStatus, string> = {
  ready: 'green',
  pending: 'orange',
  disconnected: 'gray',
  unknown: 'gray',
};

const TASK_STATUS_COLOR: Record<IDispatchTask['status'], string> = {
  queued: 'gray',
  dispatched: 'blue',
  running: 'blue',
  'awaiting-approval': 'orange',
  done: 'green',
  failed: 'red',
  cancelled: 'gray',
};

export interface IRemoteEnvironmentButtonProps {
  /**
   * 当前对话 id。对话页传 conversation_id；
   * 新对话页（Guid）还没有对话，不传 —— 此时不读写对话绑定，派出的任务不带归属。
   */
  conversationId?: string;
}

const RemoteEnvironmentButton: React.FC<IRemoteEnvironmentButtonProps> = ({ conversationId }) => {
  const { t } = useTranslation();
  const isDesktop = Boolean(window.electronAPI);
  // 单元测试里的 ipcBridge 是局部 mock，可能没挂 ai8Environment —— 这里当可选对待，
  // 拿不到就当「没有配对设备」，组件返回 null，别让一个聊天框里的图标把测试炸掉。
  const envApi = ipcBridge.ai8Environment as typeof ipcBridge.ai8Environment | undefined;

  const [visible, setVisible] = useState(false);
  const [overview, setOverview] = useState<IAi8Overview | null>(null);
  const [approvals, setApprovals] = useState<IApprovalRequest[]>([]);
  const [environmentId, setEnvironmentId] = useState<string>(LOCAL_ENVIRONMENT_ID);
  const [prompt, setPrompt] = useState('');
  const [sending, setSending] = useState(false);
  const [deciding, setDeciding] = useState<string | null>(null);
  // Guid 页没有 conversationId，只能记住本次在这个弹层里派出去的任务
  const [localTaskIds, setLocalTaskIds] = useState<string[]>([]);

  const refresh = useCallback(async () => {
    if (!isDesktop || !envApi?.overview || !envApi.listApprovals) return;
    try {
      const [next, pending] = await Promise.all([envApi.overview.invoke(), envApi.listApprovals.invoke()]);
      setOverview(next ?? null);
      setApprovals(pending ?? []);
    } catch (error) {
      // 这是高频轮询，失败时只记日志，绝不弹窗 ——
      // 否则一台设备掉线就能把聊天界面刷成一片红。
      console.warn('[ai8] 读取执行环境状态失败', error);
    }
  }, [envApi, isDesktop]);

  useEffect(() => {
    if (!isDesktop || !envApi?.changed?.on) return;
    void refresh();
    const unsubscribe = envApi.changed.on(() => {
      void refresh();
    });
    return () => {
      unsubscribe?.();
    };
  }, [envApi, isDesktop, refresh]);

  /** 只列「设备」类环境。本机单独作为一个选项，云端沙箱还没做，不占位置。 */
  const deviceEnvironments = useMemo(
    () => (overview?.environments ?? []).filter((item) => item.kind === 'device'),
    [overview]
  );

  // 兜底轮询：有配对设备（要显示状态）或弹层正开着时才跑；一台设备都没有就别空转。
  useEffect(() => {
    if (!isDesktop) return;
    if (!visible && deviceEnvironments.length === 0) return;
    const timer = setInterval(() => {
      void refresh();
    }, POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [isDesktop, refresh, visible, deviceEnvironments.length]);

  // 每次点开都拉一次最新状态，别让用户盯着三秒前的数据
  useEffect(() => {
    if (!isDesktop || !visible) return;
    void refresh();
  }, [isDesktop, refresh, visible]);

  // 恢复这个对话上次选的执行环境
  useEffect(() => {
    if (!isDesktop || !conversationId || !envApi?.getBinding) return;
    let alive = true;
    void envApi.getBinding
      .invoke({ conversationId })
      .then((bound) => {
        if (alive && bound) setEnvironmentId(bound);
      })
      .catch(() => {
        /* 没绑定过就没绑定，不用惊动用户 */
      });
    return () => {
      alive = false;
    };
  }, [conversationId, envApi, isDesktop]);

  const activeEnvironment = useMemo(
    () => deviceEnvironments.find((item) => item.id === environmentId),
    [deviceEnvironments, environmentId]
  );

  const isRemote = environmentId !== LOCAL_ENVIRONMENT_ID;

  /** 当前对话派出去的任务，最新的在最前面；Guid 页按本次派发的 id 认领 */
  const myTasks = useMemo(() => {
    const all = overview?.tasks ?? [];
    const claimed = conversationId
      ? all.filter((task) => task.originConversationId === conversationId)
      : all.filter((task) => localTaskIds.includes(task.taskId));
    return claimed.toSorted((a, b) => b.createdAt - a.createdAt);
  }, [overview, conversationId, localTaskIds]);

  const latestTask = myTasks[0];
  const latestApprovals = useMemo(
    () => (latestTask ? approvals.filter((item) => item.taskId === latestTask.taskId) : []),
    [approvals, latestTask]
  );

  const handleChangeEnvironment = useCallback(
    (value: string) => {
      setEnvironmentId(value);
      // 新对话还没有 conversationId，选中的环境只在本弹层里生效
      if (!conversationId || !envApi?.clearBinding || !envApi.bindConversation) return;
      const action =
        value === LOCAL_ENVIRONMENT_ID
          ? envApi.clearBinding.invoke({ conversationId })
          : envApi.bindConversation.invoke({ conversationId, environmentId: value });
      void action.catch((error: unknown) => {
        console.warn('[ai8] 保存执行环境绑定失败', error);
      });
    },
    [conversationId, envApi]
  );

  const handleSend = useCallback(async () => {
    const text = prompt.trim();
    if (!text) {
      Message.warning(t('settings.environment.remote.needPrompt', { defaultValue: '先写点任务内容' }));
      return;
    }
    if (!envApi?.dispatch) return;
    setSending(true);
    try {
      const result = await envApi.dispatch.invoke({
        environmentId,
        prompt: text,
        originConversationId: conversationId,
      });
      if (result?.error) {
        Message.error(result.error);
        return;
      }
      setPrompt('');
      if (!conversationId && result?.task?.taskId) {
        const taskId = result.task.taskId;
        setLocalTaskIds((current) => [taskId, ...current.filter((id) => id !== taskId)].slice(0, MAX_LOCAL_TASKS));
      }
      Message.success(t('settings.environment.remote.sent', { defaultValue: '已派发' }));
      await refresh();
    } catch (error) {
      Message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSending(false);
    }
  }, [envApi, environmentId, conversationId, prompt, refresh, t]);

  const handleCancel = useCallback(async () => {
    if (!latestTask || !envApi?.cancelTask) return;
    try {
      await envApi.cancelTask.invoke({ taskId: latestTask.taskId });
      await refresh();
    } catch (error) {
      Message.error(error instanceof Error ? error.message : String(error));
    }
  }, [envApi, latestTask, refresh]);

  const handleDecide = useCallback(
    async (approval: IApprovalRequest, value: string) => {
      if (!envApi?.decideApproval) return;
      setDeciding(approval.approvalId);
      try {
        await envApi.decideApproval.invoke({ approvalId: approval.approvalId, outcome: value });
        await refresh();
      } catch (error) {
        Message.error(error instanceof Error ? error.message : String(error));
      } finally {
        setDeciding(null);
      }
    },
    [envApi, refresh]
  );

  // 没有任何配对设备 → 整个图标不渲染，别打扰只有一台机器的用户
  if (!isDesktop || !envApi || deviceEnvironments.length === 0) return null;

  const title = t('settings.environment.remote.title', { defaultValue: '执行环境' });
  const tooltip = activeEnvironment ? `${title} · ${activeEnvironment.name}` : title;

  const options = [
    { label: t('settings.environment.remote.local', { defaultValue: '本机' }), value: LOCAL_ENVIRONMENT_ID },
    ...deviceEnvironments.map((item) => ({
      label: item.online
        ? item.name
        : `${item.name} · ${t('settings.environment.remote.offline', { defaultValue: '离线' })}`,
      value: item.id,
      disabled: !item.online,
    })),
  ];

  // 注意：Arco Popover 外层自带 max-width:350px（内层可用宽度只有 316px），
  // 这里绝对不能写死宽度（之前写 w-360px 直接把内容撑出白色背景框，派发按钮就跑到边框外了）。
  // 用 w-full 填满弹层给的内容区，所有子行都靠 flex 自己收缩。
  const panel = (
    <div className='flex w-full min-w-280px flex-col gap-8px'>
      <div className='flex flex-wrap items-center gap-8px'>
        <span className='flex items-center gap-4px text-12px text-t-secondary'>
          <Computer theme='outline' size='14' />
          {title}
        </span>
        <Select
          size='small'
          value={environmentId}
          options={options}
          onChange={handleChangeEnvironment}
          style={{ width: 180 }}
        />
        {activeEnvironment && (
          <Tag color={STATUS_COLOR[activeEnvironment.status]}>
            {t(`settings.environment.status.${activeEnvironment.status}`, {
              defaultValue: activeEnvironment.status,
            })}
          </Tag>
        )}
      </div>

      {isRemote && (
        <span className='flex items-start gap-4px text-12px text-t-tertiary'>
          <LinkCloud theme='outline' size='14' className='mt-2px shrink-0' />
          {t('settings.environment.remote.hintRemote', {
            defaultValue: '任务会发到这台电脑上执行，用的是它的模型和文件',
            name: activeEnvironment?.name ?? '',
          })}
        </span>
      )}

      {isRemote && (
        <div className='flex w-full items-center gap-8px'>
          {/* Arco Input 自带 width:100%，直接放进 flex 行会把按钮挤出弹层边框；
              必须套一层 min-w-0 flex-1 让它自己收缩。 */}
          <div className='min-w-0 flex-1'>
            <Input
              value={prompt}
              onChange={setPrompt}
              onPressEnter={() => void handleSend()}
              disabled={sending}
              placeholder={t('settings.environment.remote.taskPlaceholder', {
                defaultValue: '写下要在这台电脑上执行的任务…',
                name: activeEnvironment?.name ?? '',
              })}
            />
          </div>
          <Button
            type='primary'
            size='small'
            className='shrink-0'
            loading={sending}
            icon={<Send theme='outline' size='14' />}
            onClick={() => void handleSend()}
          >
            {t('settings.environment.remote.send', { defaultValue: '派发' })}
          </Button>
        </div>
      )}

      {isRemote && latestTask && (
        <div className='rounded-4px bg-[var(--bg-1)] p-8px text-12px'>
          <div className='flex flex-wrap items-center gap-8px'>
            <Tag size='small' color={TASK_STATUS_COLOR[latestTask.status]}>
              {t(`settings.environment.taskStatus.${latestTask.status}`, {
                defaultValue: latestTask.status,
              })}
            </Tag>
            <span className='min-w-0 flex-1 truncate text-t-secondary'>{latestTask.prompt.slice(0, 80)}</span>
            {(latestTask.status === 'queued' ||
              latestTask.status === 'dispatched' ||
              latestTask.status === 'running' ||
              latestTask.status === 'awaiting-approval') && (
              <Button
                size='mini'
                type='text'
                icon={<CloseOne theme='outline' size='12' />}
                onClick={() => void handleCancel()}
              >
                {t('settings.environment.remote.cancel', { defaultValue: '取消' })}
              </Button>
            )}
          </div>

          {latestApprovals.map((approval) => (
            <div key={approval.approvalId} className='mt-6px rounded-4px bg-[var(--bg-2)] p-6px'>
              <div className='text-t-primary'>{approval.summary}</div>
              <div className='mt-4px flex flex-wrap gap-6px'>
                {approval.options.map((option) => (
                  <Button
                    key={option.value}
                    size='mini'
                    loading={deciding === approval.approvalId}
                    onClick={() => void handleDecide(approval, option.value)}
                  >
                    {option.label}
                  </Button>
                ))}
              </div>
            </div>
          ))}

          {latestTask.events.length > 0 && (
            <div className='mt-6px flex flex-col gap-2px'>
              {latestTask.events.slice(-MAX_EVENTS_SHOWN).map((event) => (
                <div key={`${event.seq}-${event.at}`} className='truncate text-t-tertiary'>
                  {event.text}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );

  return (
    <Popover
      trigger='click'
      position='top'
      popupVisible={visible}
      onVisibleChange={setVisible}
      content={panel}
      className='ai8-remote-env-popover'
    >
      <span className='relative inline-flex'>
        <Tooltip content={tooltip} mini>
          <Button
            type='secondary'
            shape='circle'
            aria-label={tooltip}
            data-testid='ai8-remote-environment-btn'
            icon={<Computer theme='outline' size='14' strokeWidth={2} fill={iconColors.primary} />}
          />
        </Tooltip>
        {isRemote && (
          <span
            aria-hidden='true'
            className='pointer-events-none absolute right-1px top-1px h-6px w-6px rounded-full'
            style={{ background: 'var(--color-success)' }}
          />
        )}
      </span>
    </Popover>
  );
};

export default RemoteEnvironmentButton;
