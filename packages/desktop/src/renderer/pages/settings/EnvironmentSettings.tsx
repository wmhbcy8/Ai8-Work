/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { ipcBridge } from '@/common';
import type { IAi8Overview } from '@/common/adapter/ipcBridge';
import type { IApprovalRequest, IDispatchTask, TEnvironmentStatus } from '@/common/ai8hub/types';
import { Alert, Button, Empty, Input, Message, Popconfirm, Switch, Tag, Tooltip } from '@arco-design/web-react';
import { Copy, Delete, Link, Play, Refresh, Time } from '@icon-park/react';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import SettingsPageWrapper from './components/SettingsPageWrapper';

/**
 * 多端协作设置页（S6）
 *
 * 这一页解决的是「任务在哪儿跑」：
 *   - 开一个调度中心，让别的 AI8 主动连过来注册成设备
 *   - 让本机去连别人的调度中心，成为可被派单的设备
 *   - 看设备在不在线、跑什么任务、要不要人工确认
 *
 * 设计上和「服务器」那一页刻意分开：
 *   服务器 = 数据在哪儿（对话历史、文件）
 *   执行环境 = 活在哪儿干（用哪台机器的模型、MCP、本地文件）
 * 两者可以不同 —— 数据放在 NAS 上，活让书房的电脑干，这才是常态。
 */
const EnvironmentSettings: React.FC = () => {
  const { t } = useTranslation();
  const isDesktop = Boolean(window.electronAPI);

  const [overview, setOverview] = useState<IAi8Overview | null>(null);
  const [approvals, setApprovals] = useState<IApprovalRequest[]>([]);
  const [portDraft, setPortDraft] = useState('25810');
  const [hubNameDraft, setHubNameDraft] = useState('');
  const [hubUrlDraft, setHubUrlDraft] = useState('');
  const [pairingDraft, setPairingDraft] = useState('');
  const [deviceNameDraft, setDeviceNameDraft] = useState('');
  const [busy, setBusy] = useState<string | null>(null);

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
      // 这一页的刷新是高频的（3 秒一次），失败时不要每次都弹提示，
      // 否则断线时会把界面刷成一片红。
      console.warn('[ai8] 刷新多端协作状态失败', error);
    }
  }, [isDesktop]);

  useEffect(() => {
    if (!isDesktop) return;
    void refresh();
    const unsubscribe = ipcBridge.ai8Environment.changed.on(() => {
      void refresh();
    });
    // 兜底轮询：设备掉线是「没有事件」的，光靠事件推不动状态。
    const timer = setInterval(() => {
      void refresh();
    }, 3000);
    return () => {
      unsubscribe?.();
      clearInterval(timer);
    };
  }, [isDesktop, refresh]);

  // 首次拿到数据时把输入框填上，之后不再覆盖用户的编辑。
  useEffect(() => {
    if (!overview) return;
    setPortDraft((current) => (current === '25810' ? String(overview.hub.port) : current));
    setHubNameDraft((current) => current || overview.hub.name);
    setHubUrlDraft((current) => current || overview.agent.hubUrl || '');
    setDeviceNameDraft((current) => current || overview.agent.deviceName);
  }, [overview]);

  const run = useCallback(
    async (key: string, action: () => Promise<void>) => {
      setBusy(key);
      try {
        await action();
      } catch (error) {
        Message.error(error instanceof Error ? error.message : String(error));
      } finally {
        setBusy(null);
      }
    },
    []
  );

  const handleToggleHub = useCallback(
    (checked: boolean) => {
      void run('hub', async () => {
        if (checked) {
          const port = Number.parseInt(portDraft, 10);
          const next = await ipcBridge.ai8Environment.startHub.invoke({
            port: Number.isFinite(port) ? port : undefined,
            name: hubNameDraft || undefined,
          });
          if (next?.error) Message.error(next.error);
          else Message.success(t('settings.environment.hub.started'));
        } else {
          await ipcBridge.ai8Environment.stopHub.invoke();
        }
        await refresh();
      });
    },
    [hubNameDraft, portDraft, refresh, run, t]
  );

  const handleCreatePairingCode = useCallback(() => {
    void run('code', async () => {
      const code = await ipcBridge.ai8Environment.createPairingCode.invoke();
      if (!code) {
        Message.error(t('settings.environment.hub.notRunning'));
        return;
      }
      await refresh();
    });
  }, [refresh, run, t]);

  const handleConfigureAgent = useCallback(
    (enabled: boolean) => {
      void run('agent', async () => {
        const view = await ipcBridge.ai8Environment.configureAgent.invoke({
          enabled,
          hubUrl: hubUrlDraft || undefined,
          deviceName: deviceNameDraft || undefined,
          pairingCode: enabled && pairingDraft ? pairingDraft : undefined,
        });
        if (enabled && view?.lastError) Message.error(view.lastError);
        if (enabled && view?.connected) Message.success(t('settings.environment.agent.connected'));
        setPairingDraft('');
        await refresh();
      });
    },
    [deviceNameDraft, hubUrlDraft, pairingDraft, refresh, run, t]
  );

  const handleCopy = useCallback((text: string) => {
    void navigator.clipboard
      .writeText(text)
      .then(() => Message.success('已复制'))
      .catch(() => Message.error('复制失败'));
  }, []);

  const environments = useMemo(() => overview?.environments ?? [], [overview]);

  const statusTag = useCallback(
    (status: TEnvironmentStatus) => {
      const map: Record<TEnvironmentStatus, { color: string; label: string }> = {
        ready: { color: 'green', label: t('settings.environment.status.ready') },
        pending: { color: 'orange', label: t('settings.environment.status.pending') },
        disconnected: { color: 'red', label: t('settings.environment.status.disconnected') },
        unknown: { color: 'gray', label: t('settings.environment.status.unknown') },
      };
      const entry = map[status];
      return <Tag color={entry.color}>{entry.label}</Tag>;
    },
    [t]
  );

  if (!isDesktop) {
    return (
      <SettingsPageWrapper>
        <Alert type='info' content={t('settings.environment.desktopOnly')} />
      </SettingsPageWrapper>
    );
  }

  return (
    <SettingsPageWrapper>
      <div className='flex flex-col gap-16px'>
        <div>
          <div className='text-16px text-t-primary font-medium'>{t('settings.environment.title')}</div>
          <div className='text-13px text-t-tertiary mt-4px leading-relaxed'>
            {t('settings.environment.description')}
          </div>
        </div>

        {/* ---------------- 调度中心 ---------------- */}
        <section className='border border-b-base rd-8px p-16px flex flex-col gap-12px'>
          <div className='flex items-start justify-between gap-16px'>
            <div className='min-w-0'>
              <div className='text-14px text-t-primary font-medium'>{t('settings.environment.hub.title')}</div>
              <div className='text-12px text-t-tertiary mt-2px leading-relaxed'>
                {t('settings.environment.hub.description')}
              </div>
            </div>
            <Switch
              checked={overview?.hub.running ?? false}
              loading={busy === 'hub'}
              onChange={handleToggleHub}
            />
          </div>

          {overview?.hub.error && <Alert type='error' content={overview.hub.error} />}

          <div className='grid grid-cols-2 gap-12px'>
            <label className='flex flex-col gap-4px'>
              <span className='text-12px text-t-secondary'>{t('settings.environment.hub.name')}</span>
              <Input
                value={hubNameDraft}
                onChange={setHubNameDraft}
                onBlur={() =>
                  void run('hub', async () => {
                    if (!overview?.hub.running) return;
                    await ipcBridge.ai8Environment.startHub.invoke({
                      name: hubNameDraft,
                      port: overview.hub.port,
                    });
                    await refresh();
                  })
                }
              />
            </label>
            <label className='flex flex-col gap-4px'>
              <span className='text-12px text-t-secondary'>{t('settings.environment.hub.port')}</span>
              <Input
                value={portDraft}
                disabled={overview?.hub.running}
                onChange={setPortDraft}
                placeholder='25810'
              />
            </label>
          </div>

          {overview?.hub.running && (
            <>
              <div className='flex flex-wrap items-center gap-8px'>
                <Button
                  type='primary'
                  size='small'
                  icon={<Link />}
                  loading={busy === 'code'}
                  onClick={handleCreatePairingCode}
                >
                  {t('settings.environment.hub.createCode')}
                </Button>
                <span className='text-12px text-t-tertiary'>{t('settings.environment.hub.codeHint')}</span>
              </div>

              {(overview.pairingCodes ?? []).length > 0 && (
                <div className='flex flex-col gap-6px'>
                  {overview.pairingCodes.map((code) => (
                    <div key={code.code} className='flex items-center gap-8px'>
                      <code className='text-16px tracking-2px font-medium px-8px py-2px rd-4px bg-2'>
                        {code.code}
                      </code>
                      <span className='text-12px text-t-tertiary'>
                        <Time /> {Math.max(0, Math.ceil((code.expiresAt - Date.now()) / 1000))}s
                      </span>
                      <Button size='mini' icon={<Copy />} onClick={() => handleCopy(code.code)} />
                    </div>
                  ))}
                </div>
              )}

              <div className='flex flex-col gap-4px'>
                <span className='text-12px text-t-secondary'>{t('settings.environment.hub.lanUrls')}</span>
                {(overview.hub.lanUrls ?? []).length === 0 ? (
                  <span className='text-12px text-t-tertiary'>
                    {t('settings.environment.hub.noLanUrl')}
                  </span>
                ) : (
                  overview.hub.lanUrls.map((url) => (
                    <div key={url} className='flex items-center gap-8px'>
                      <code className='text-12px break-all'>{url}</code>
                      <Tooltip content={t('settings.environment.copy')}>
                        <Button size='mini' icon={<Copy />} onClick={() => handleCopy(url)} />
                      </Tooltip>
                    </div>
                  ))
                )}
              </div>
            </>
          )}

          <div className='flex flex-col gap-8px'>
            <div className='text-12px text-t-secondary'>
              {t('settings.environment.hub.devices')} ({overview?.hub.onlineCount ?? 0}/
              {overview?.hub.deviceCount ?? 0})
            </div>
            {(overview?.devices ?? []).length === 0 ? (
              <span className='text-12px text-t-tertiary'>{t('settings.environment.hub.noDevice')}</span>
            ) : (
              (overview?.devices ?? []).map((device) => (
                <div
                  key={device.deviceId}
                  className='flex items-center justify-between gap-12px py-6px border-b border-b-base last:border-b-0'
                >
                  <div className='min-w-0'>
                    <div className='text-13px text-t-primary truncate'>{device.name}</div>
                    <div className='text-11px text-t-tertiary truncate'>
                      {device.platform} · {device.hostname}
                      {device.note ? ` · ${device.note}` : ''}
                    </div>
                  </div>
                  <div className='flex items-center gap-8px shrink-0'>
                    {statusTag(device.lastStatus)}
                    <Popconfirm
                      title={t('settings.environment.hub.revokeConfirm')}
                      onOk={() =>
                        void run('revoke', async () => {
                          await ipcBridge.ai8Environment.revokeDevice.invoke({ deviceId: device.deviceId });
                          await refresh();
                        })
                      }
                    >
                      <Button size='mini' status='danger' icon={<Delete />} />
                    </Popconfirm>
                  </div>
                </div>
              ))
            )}
          </div>
        </section>

        {/* ---------------- 本机作为执行端 ---------------- */}
        <section className='border border-b-base rd-8px p-16px flex flex-col gap-12px'>
          <div className='flex items-start justify-between gap-16px'>
            <div className='min-w-0'>
              <div className='text-14px text-t-primary font-medium'>
                {t('settings.environment.agent.title')}
              </div>
              <div className='text-12px text-t-tertiary mt-2px leading-relaxed'>
                {t('settings.environment.agent.description')}
              </div>
            </div>
            <Switch
              checked={overview?.agent.enabled ?? false}
              loading={busy === 'agent'}
              onChange={handleConfigureAgent}
            />
          </div>

          {overview?.agent.lastError && <Alert type='warning' content={overview.agent.lastError} />}

          <div className='grid grid-cols-2 gap-12px'>
            <label className='flex flex-col gap-4px'>
              <span className='text-12px text-t-secondary'>{t('settings.environment.agent.hubUrl')}</span>
              <Input
                value={hubUrlDraft}
                onChange={setHubUrlDraft}
                placeholder='192.168.1.5:25810'
              />
            </label>
            <label className='flex flex-col gap-4px'>
              <span className='text-12px text-t-secondary'>{t('settings.environment.agent.deviceName')}</span>
              <Input value={deviceNameDraft} onChange={setDeviceNameDraft} />
            </label>
          </div>

          <label className='flex flex-col gap-4px'>
            <span className='text-12px text-t-secondary'>{t('settings.environment.agent.pairingCode')}</span>
            <Input
              value={pairingDraft}
              onChange={setPairingDraft}
              placeholder={t('settings.environment.agent.pairingCodePlaceholder')}
            />
          </label>

          <div className='flex items-center gap-8px'>
            <Button
              type='primary'
              size='small'
              loading={busy === 'agent'}
              onClick={() => handleConfigureAgent(true)}
            >
              {t('settings.environment.agent.save')}
            </Button>
            <span className='text-12px text-t-tertiary'>
              {overview?.agent.connected
                ? t('settings.environment.agent.connected')
                : t('settings.environment.agent.disconnected')}
            </span>
          </div>
        </section>

        {/* ---------------- 执行环境 ---------------- */}
        <section className='border border-b-base rd-8px p-16px flex flex-col gap-12px'>
          <div>
            <div className='text-14px text-t-primary font-medium'>
              {t('settings.environment.list.title')}
            </div>
            <div className='text-12px text-t-tertiary mt-2px leading-relaxed'>
              {t('settings.environment.list.description')}
            </div>
          </div>

          {environments.length === 0 ? (
            <Empty description={t('settings.environment.list.empty')} />
          ) : (
            environments.map((environment) => (
              <div
                key={environment.id}
                className='flex items-center justify-between gap-12px py-6px border-b border-b-base last:border-b-0'
              >
                <div className='min-w-0'>
                  <div className='text-13px text-t-primary truncate'>{environment.name}</div>
                  <div className='text-11px text-t-tertiary truncate'>
                    {environment.kind === 'local'
                      ? t('settings.environment.kind.local')
                      : t('settings.environment.kind.device')}
                    {environment.note ? ` · ${environment.note}` : ''}
                  </div>
                </div>
                {statusTag(environment.status)}
              </div>
            ))
          )}
        </section>

        {/* ---------------- 待确认 ---------------- */}
        {approvals.length > 0 && (
          <section className='border border-l-base rd-8px p-16px flex flex-col gap-12px'>
            <div>
              <div className='text-14px text-t-primary font-medium'>
                {t('settings.environment.approval.title')}
              </div>
              <div className='text-12px text-t-tertiary mt-2px leading-relaxed'>
                {t('settings.environment.approval.description')}
              </div>
            </div>
            {approvals.map((request) => (
              <div key={request.approvalId} className='flex flex-col gap-8px py-6px border-b border-b-base last:border-b-0'>
                <div className='text-13px text-t-primary break-all'>{request.summary}</div>
                <div className='flex flex-wrap gap-8px'>
                  {request.options.map((option) => (
                    <Button
                      key={option.value}
                      size='mini'
                      type={option.value === 'cancel' ? 'secondary' : 'primary'}
                      onClick={() =>
                        void run('approval', async () => {
                          await ipcBridge.ai8Environment.decideApproval.invoke({
                            approvalId: request.approvalId,
                            outcome: option.value,
                          });
                          await refresh();
                        })
                      }
                    >
                      {option.label}
                    </Button>
                  ))}
                </div>
                <div className='text-11px text-t-tertiary'>
                  {t('settings.environment.approval.timeoutHint')}
                </div>
              </div>
            ))}
          </section>
        )}

        {/* ---------------- 任务 ---------------- */}
        <section className='border border-b-base rd-8px p-16px flex flex-col gap-12px'>
          <div className='flex items-start justify-between gap-16px'>
            <div className='min-w-0'>
              <div className='text-14px text-t-primary font-medium'>
                {t('settings.environment.tasks.title')}
              </div>
              <div className='text-12px text-t-tertiary mt-2px leading-relaxed'>
                {t('settings.environment.tasks.description')}
              </div>
            </div>
            <Button size='mini' icon={<Refresh />} onClick={() => void refresh()} />
          </div>

          {(overview?.tasks ?? []).length === 0 ? (
            <Empty description={t('settings.environment.tasks.empty')} />
          ) : (
            (overview?.tasks ?? []).map((task) => <TaskRow key={task.taskId} task={task} onCancel={refresh} />)
          )}
        </section>
      </div>
    </SettingsPageWrapper>
  );
};

const taskStatusColor: Record<IDispatchTask['status'], string> = {
  queued: 'gray',
  dispatched: 'orange',
  running: 'arcoblue',
  'awaiting-approval': 'gold',
  done: 'green',
  failed: 'red',
  cancelled: 'gray',
};

const TaskRow: React.FC<{ task: IDispatchTask; onCancel: () => Promise<void> }> = ({ task, onCancel }) => {
  const { t } = useTranslation();
  const active = ['queued', 'dispatched', 'running', 'awaiting-approval'].includes(task.status);

  return (
    <div className='flex flex-col gap-6px py-8px border-b border-b-base last:border-b-0'>
      <div className='flex items-center justify-between gap-12px'>
        <div className='min-w-0'>
          <div className='text-13px text-t-primary truncate'>{task.title}</div>
          <div className='text-11px text-t-tertiary truncate'>
            {task.deviceName} · {new Date(task.createdAt).toLocaleString()}
          </div>
        </div>
        <div className='flex items-center gap-8px shrink-0'>
          <Tag color={taskStatusColor[task.status]}>
            {t(`settings.environment.taskStatus.${task.status}`)}
          </Tag>
          {active && (
            <Button
              size='mini'
              status='danger'
              icon={<Play />}
              onClick={() =>
                void ipcBridge.ai8Environment.cancelTask
                  .invoke({ taskId: task.taskId })
                  .then(() => onCancel())
              }
            />
          )}
        </div>
      </div>

      {task.error && <div className='text-12px text-[rgb(var(--danger-6))] break-all'>{task.error}</div>}

      {task.events.length > 0 && (
        <div className='flex flex-col gap-2px max-h-160px overflow-y-auto text-12px text-t-secondary'>
          {task.events.slice(-40).map((event) => (
            <div key={`${task.taskId}-${event.seq}`} className='flex gap-6px'>
              <span className='text-t-tertiary shrink-0'>
                {new Date(event.at).toLocaleTimeString()}
              </span>
              <span className='break-all whitespace-pre-wrap'>{event.text}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export default EnvironmentSettings;
