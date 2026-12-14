/**
 * 对话里的「执行环境」条 —— 选电脑、派任务、看进度。
 *
 * ## 为什么要有这个组件
 *
 * 后端把「对话 ↔ 执行环境」的绑定、派单通道、远程审批都做好了，但**没有入口**：
 * v2.1.78 只把设备表放进了设置页，用户在聊天窗口里找不到「发给哪台电脑」。
 * 而这个功能的心智模型就是聊天窗口里的一个下拉（豆包工作、Codex 都是这么放的），
 * 藏到设置里等于没做。
 *
 * ## 几个刻意的取舍
 *
 * 1. **没有配对设备时整条都不渲染**。绝大多数用户只有一台机器，不该被这个功能打扰。
 * 2. 派单用的是**独立的输入框**，不是复用下面的主输入框。因为主输入框有三个平台
 *    各自的实现（acp / aionrs / gemini），去拦它等于在三处改发送逻辑，
 *    风险远大于收益；而「选电脑 + 写任务 + 派发」放在一条上，用户也不会误解成
 *    「这条消息会记进当前对话」。
 * 3. 任务按 `originConversationId` 认领回当前对话 —— 不做全局任务列表，
 *    否则用户切个对话就找不到自己刚派出去的活。
 */
import { Button, Input, Message, Select, Tag } from '@arco-design/web-react';
import { CloseOne, Computer, LinkCloud, Send } from '@icon-park/react';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { IApprovalRequest, IDispatchTask, TEnvironmentStatus } from '@/common/ai8hub/types';
import { LOCAL_ENVIRONMENT_ID } from '@/common/ai8hub/protocol';
import { ipcBridge } from '@/common';
import type { IAi8Overview } from '@/common/adapter/ipcBridge';

const POLL_INTERVAL_MS = 3000;
const MAX_EVENTS_SHOWN = 6;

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

export interface IRemoteDispatchBarProps {
  conversationId: string;
}

const RemoteDispatchBar: React.FC<IRemoteDispatchBarProps> = ({ conversationId }) => {
  const { t } = useTranslation();
  const isDesktop = Boolean(window.electronAPI);

  const [overview, setOverview] = useState<IAi8Overview | null>(null);
  const [approvals, setApprovals] = useState<IApprovalRequest[]>([]);
  const [environmentId, setEnvironmentId] = useState<string>(LOCAL_ENVIRONMENT_ID);
  const [prompt, setPrompt] = useState('');
  const [sending, setSending] = useState(false);
  const [deciding, setDeciding] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!isDesktop) return;
    try {
      const [next, pending] = await Promise.all([
        ipcBridge.ai8Environment.overview.invoke(),
        ipcBridge.ai8Environment.listApprovals.invoke(),
      ]);
      setOverview(next ?? null);
      setApprovals(pending ?? []);
    } catch (error) {
      // 这条是 3 秒一次的高频轮询，失败时只记日志，绝不弹窗 ——
      // 否则一台设备掉线就能把聊天界面刷成一片红。
      console.warn('[ai8] 读取执行环境状态失败', error);
    }
  }, [isDesktop]);

  useEffect(() => {
    if (!isDesktop) return;
    void refresh();
    const unsubscribe = ipcBridge.ai8Environment.changed.on(() => {
      void refresh();
    });
    // 兜底轮询：设备掉线是「事件的缺失」，只靠事件永远收不到。
    const timer = setInterval(() => {
      void refresh();
    }, POLL_INTERVAL_MS);
    return () => {
      unsubscribe?.();
      clearInterval(timer);
    };
  }, [isDesktop, refresh]);

  // 恢复这个对话上次选的执行环境
  useEffect(() => {
    if (!isDesktop || !conversationId) return;
    let alive = true;
    void ipcBridge.ai8Environment.getBinding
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
  }, [conversationId, isDesktop]);

  /** 只列「设备」类环境。本机单独作为一个选项，云端沙箱还没做，不占位置。 */
  const deviceEnvironments = useMemo(
    () => (overview?.environments ?? []).filter((item) => item.kind === 'device'),
    [overview]
  );

  const activeEnvironment = useMemo(
    () => deviceEnvironments.find((item) => item.id === environmentId),
    [deviceEnvironments, environmentId]
  );

  const isRemote = environmentId !== LOCAL_ENVIRONMENT_ID;

  /** 当前对话派出去的任务，最新的在最前面 */
  const myTasks = useMemo(() => {
    const all = overview?.tasks ?? [];
    return all.filter((task) => task.originConversationId === conversationId).sort((a, b) => b.createdAt - a.createdAt);
  }, [overview, conversationId]);

  const latestTask = myTasks[0];
  const latestApprovals = useMemo(
    () => (latestTask ? approvals.filter((item) => item.taskId === latestTask.taskId) : []),
    [approvals, latestTask]
  );

  const handleChangeEnvironment = useCallback(
    (value: string) => {
      setEnvironmentId(value);
      if (!conversationId) return;
      const action =
        value === LOCAL_ENVIRONMENT_ID
          ? ipcBridge.ai8Environment.clearBinding.invoke({ conversationId })
          : ipcBridge.ai8Environment.bindConversation.invoke({ conversationId, environmentId: value });
      void action.catch((error: unknown) => {
        console.warn('[ai8] 保存执行环境绑定失败', error);
      });
    },
    [conversationId]
  );

  const handleSend = useCallback(async () => {
    const text = prompt.trim();
    if (!text) {
      Message.warning(t('settings.environment.remote.needPrompt', { defaultValue: '先写点任务内容' }));
      return;
    }
    setSending(true);
    try {
      const result = await ipcBridge.ai8Environment.dispatch.invoke({
        environmentId,
        prompt: text,
        originConversationId: conversationId,
      });
      if (result?.error) {
        Message.error(result.error);
        return;
      }
      setPrompt('');
      Message.success(t('settings.environment.remote.sent', { defaultValue: '已派发' }));
      await refresh();
    } catch (error) {
      Message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSending(false);
    }
  }, [environmentId, conversationId, prompt, refresh, t]);

  const handleCancel = useCallback(async () => {
    if (!latestTask) return;
    try {
      await ipcBridge.ai8Environment.cancelTask.invoke({ taskId: latestTask.taskId });
      await refresh();
    } catch (error) {
      Message.error(error instanceof Error ? error.message : String(error));
    }
  }, [latestTask, refresh]);

  const handleDecide = useCallback(
    async (approval: IApprovalRequest, value: string) => {
      setDeciding(approval.approvalId);
      try {
        await ipcBridge.ai8Environment.decideApproval.invoke({ approvalId: approval.approvalId, outcome: value });
        await refresh();
      } catch (error) {
        Message.error(error instanceof Error ? error.message : String(error));
      } finally {
        setDeciding(null);
      }
    },
    [refresh]
  );

  // 没有任何配对设备 → 整条不渲染，别打扰只有一台机器的用户
  if (!isDesktop || deviceEnvironments.length === 0) return null;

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

  return (
    <div className='shrink-0 border-b border-[var(--bg-3)] bg-[var(--bg-2)] px-16px py-8px'>
      <div className='flex flex-wrap items-center gap-8px'>
        <span className='flex items-center gap-4px text-12px text-t-secondary'>
          <Computer theme='outline' size='14' />
          {t('settings.environment.remote.title', { defaultValue: '执行环境' })}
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
        {isRemote && (
          <span className='flex items-center gap-4px text-12px text-t-tertiary'>
            <LinkCloud theme='outline' size='14' />
            {t('settings.environment.remote.hintRemote', {
              defaultValue: '任务会发到这台电脑上执行，用的是它的模型和文件',
              name: activeEnvironment?.name ?? '',
            })}
          </span>
        )}
      </div>

      {isRemote && (
        <div className='mt-8px flex items-center gap-8px'>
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
          <Button
            type='primary'
            size='small'
            loading={sending}
            icon={<Send theme='outline' size='14' />}
            onClick={() => void handleSend()}
          >
            {t('settings.environment.remote.send', { defaultValue: '派发' })}
          </Button>
        </div>
      )}

      {isRemote && latestTask && (
        <div className='mt-8px rounded-4px bg-[var(--bg-1)] p-8px text-12px'>
          <div className='flex flex-wrap items-center gap-8px'>
            <Tag size='small' color={TASK_STATUS_COLOR[latestTask.status]}>
              {t(`settings.environment.taskStatus.${latestTask.status}`, {
                defaultValue: latestTask.status,
              })}
            </Tag>
            <span className='text-t-secondary'>{latestTask.prompt.slice(0, 80)}</span>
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
};

export default RemoteDispatchBar;
