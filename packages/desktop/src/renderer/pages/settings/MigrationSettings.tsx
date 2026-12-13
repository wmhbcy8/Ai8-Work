/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { ipcBridge } from '@/common';
import type {
  IWorkspaceImportPlan,
  IWorkspaceImportResultSummary,
  TWorkspaceImportPlanResult,
} from '@/common/adapter/ipcBridge';
import { Alert, Button, Checkbox, Empty, Message, Spin, Tag } from '@arco-design/web-react';
import { Copy, Download, FileText, Upload } from '@icon-park/react';
import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import SettingsPageWrapper from './components/SettingsPageWrapper';

/**
 * 迁移与备份页（S5b′：文件版向导）
 *
 * 这里做的是**换机迁移**，不是实时同步：
 *   旧机 export → 一个快照文件 → 这份文件 → 预览 → 应用 → 重启后合并进库
 *
 * 两个刻意的设计：
 * 1. **预览和写入分两次**。预览只读，随便点；写入要重启，因为库被 aioncore 独占，
 *    只有它还没启动的那一瞬间写进去才安全（见 process/services/workspaceMigration.ts）。
 * 2. **只增不改**。合并永远不会删改本地已有消息，最坏情况是「多几条」，
 *    而不是「你的历史被覆盖」。
 */
const MigrationSettings: React.FC = () => {
  const { t } = useTranslation();
  const [plan, setPlan] = useState<TWorkspaceImportPlanResult | null>(null);
  const [picking, setPicking] = useState(false);
  const [applying, setApplying] = useState(false);
  const [refreshMeta, setRefreshMeta] = useState(false);
  const [lastResult, setLastResult] = useState<IWorkspaceImportResultSummary | null>(null);

  const isDesktop = Boolean(window.electronAPI);

  // 上次启动时的导入结果：读一次就删，避免每次进来都弹同一条
  useEffect(() => {
    if (!isDesktop) return;
    ipcBridge.workspaceMigration.lastResult
      .invoke()
      .then((result) => setLastResult(result ?? null))
      .catch(() => setLastResult(null));
  }, [isDesktop]);

  const handlePick = useCallback(async () => {
    setPicking(true);
    try {
      const picked = await ipcBridge.workspaceMigration.pickFile.invoke();
      if (!picked || picked.canceled || !picked.filePath) return;
      const result = await ipcBridge.workspaceMigration.plan.invoke({ filePath: picked.filePath });
      setPlan(result ?? null);
      if (result && 'error' in result) Message.error(result.error);
    } catch (error) {
      Message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setPicking(false);
    }
  }, []);

  const handleApply = useCallback(async () => {
    if (!plan || !plan.ok) return;
    setApplying(true);
    try {
      const result = await ipcBridge.workspaceMigration.apply.invoke({
        filePath: plan.file,
        userId: plan.userId,
        refreshMeta,
      });
      if (!result || !result.ok) {
        const reason = result && 'error' in result ? result.error : t('settings.migration.applyFailed');
        Message.error(reason);
        setApplying(false);
      }
      // 成功时应用会在 0.5 秒内重启，这里保持 loading 即可
    } catch (error) {
      Message.error(error instanceof Error ? error.message : String(error));
      setApplying(false);
    }
  }, [plan, refreshMeta, t]);

  const handleCopy = useCallback(async () => {
    const command = `node scripts/ai8/workspace-bundle.mjs export --out ai8.json`;
    try {
      await navigator.clipboard.writeText(command);
      Message.success(t('settings.migration.copied'));
    } catch {
      Message.warning(command);
    }
  }, [t]);

  const situationLabel = (value: string) => t(`settings.migration.situation.${value}`, { defaultValue: value });

  const canApply = (value: IWorkspaceImportPlan) =>
    value.situation !== 'nothing' && (value.conversationsToInsert > 0 || value.messagesToAppend > 0);

  const renderSummary = (value: IWorkspaceImportPlan) => (
    <div className='flex flex-col gap-12px'>
      <div className='flex flex-wrap items-center gap-8px'>
        <Tag color={value.situation === 'merge' ? 'arcoblue' : 'green'}>{situationLabel(value.situation)}</Tag>
        <span className='text-13px text-t-secondary'>
          {t('settings.migration.summary', {
            conversations: value.totalConversations,
            messages: value.totalMessages,
            local: value.localConversations,
          })}
        </span>
      </div>

      <div className='grid grid-cols-3 gap-8px'>
        {[
          { label: t('settings.migration.insert'), value: value.conversationsToInsert, tone: 'text-t-primary' },
          { label: t('settings.migration.append'), value: value.messagesToAppend, tone: 'text-t-primary' },
          { label: t('settings.migration.identical'), value: value.identical, tone: 'text-t-tertiary' },
        ].map((item) => (
          <div key={item.label} className='rounded-8px border border-[color:var(--border-base)] px-12px py-10px'>
            <div className={`text-18px font-medium ${item.tone}`}>{item.value}</div>
            <div className='text-12px text-t-tertiary mt-2px'>{item.label}</div>
          </div>
        ))}
      </div>

      {value.droppedFields.length > 0 && (
        <div className='text-12px text-t-tertiary'>
          {t('settings.migration.droppedFields', { fields: value.droppedFields.join(', ') })}
        </div>
      )}

      {value.sample.length > 0 && (
        <div className='rounded-8px border border-[color:var(--border-base)] overflow-hidden'>
          <div className='px-12px py-8px text-12px text-t-tertiary border-b border-[color:var(--border-base)] bg-fill-1'>
            {t('settings.migration.sampleTitle')}
          </div>
          <div className='max-h-220px overflow-y-auto'>
            {value.sample.map((item) => (
              <div
                key={item.id}
                className='flex items-center gap-8px px-12px py-8px text-12px border-b border-[color:var(--border-base)] last:border-b-0'
              >
                <span className='shrink-0 text-t-tertiary'>{item.action === 'insert' ? '+' : '~'}</span>
                <span className='truncate flex-1'>{item.name}</span>
                <span className='shrink-0 text-t-tertiary'>
                  {item.action === 'insert'
                    ? t('settings.migration.sampleNew', { count: item.incomingMessages })
                    : t('settings.migration.sampleAppend', { count: item.appendMessages })}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className='flex flex-col gap-8px mt-4px'>
        <Checkbox checked={refreshMeta} onChange={(checked) => setRefreshMeta(Boolean(checked))}>
          {t('settings.migration.refreshMeta')}
        </Checkbox>
        <div className='text-12px text-t-tertiary leading-relaxed'>{t('settings.migration.applyHint')}</div>
        <div className='flex items-center gap-8px'>
          <Button
            type='primary'
            loading={applying}
            disabled={!canApply(value)}
            icon={<Download theme='outline' size='16' />}
            onClick={handleApply}
          >
            {applying ? t('settings.migration.applying') : t('settings.migration.apply')}
          </Button>
          <Button onClick={handlePick} disabled={applying}>
            {t('settings.migration.repick')}
          </Button>
        </div>
      </div>
    </div>
  );

  return (
    <SettingsPageWrapper>
      <div className='flex flex-col gap-16px'>
        <div>
          <div className='text-16px text-t-primary font-medium'>{t('settings.migration.title')}</div>
          <div className='text-13px text-t-tertiary mt-4px leading-relaxed'>{t('settings.migration.description')}</div>
        </div>

        {!isDesktop && <Alert type='info' content={t('settings.migration.notDesktop')} />}

        {lastResult && (
          <Alert
            type={lastResult.ok ? 'success' : 'error'}
            closable
            onClose={() => setLastResult(null)}
            content={
              lastResult.ok
                ? t('settings.migration.lastResultOk', {
                    conversations: lastResult.insertedConversations ?? 0,
                    messages: lastResult.insertedMessages ?? 0,
                  })
                : t('settings.migration.lastResultFail', { error: lastResult.error ?? '' })
            }
          />
        )}

        <div className='rounded-12px border border-[color:var(--border-base)] p-16px flex flex-col gap-12px'>
          <div className='flex items-center gap-8px'>
            <FileText theme='outline' size='18' />
            <span className='text-14px text-t-primary font-medium'>{t('settings.migration.importTitle')}</span>
          </div>

          {!plan ? (
            <div className='py-16px'>
              <Empty description={t('settings.migration.noFile')} />
              <div className='text-center mt-8px'>
                <Button
                  type='primary'
                  loading={picking}
                  disabled={!isDesktop}
                  icon={<Upload theme='outline' size='16' />}
                  onClick={handlePick}
                >
                  {t('settings.migration.pick')}
                </Button>
              </div>
            </div>
          ) : plan.ok ? (
            renderSummary(plan)
          ) : (
            <Alert type='error' content={'error' in plan ? plan.error : t('settings.migration.applyFailed')} />
          )}
        </div>

        <div className='rounded-12px border border-[color:var(--border-base)] p-16px flex flex-col gap-10px'>
          <div className='flex items-center gap-8px'>
            <Upload theme='outline' size='18' />
            <span className='text-14px text-t-primary font-medium'>{t('settings.migration.exportTitle')}</span>
          </div>
          <div className='text-13px text-t-secondary leading-relaxed'>{t('settings.migration.exportHint')}</div>
          <div className='flex items-center gap-8px rounded-8px bg-fill-1 px-12px py-8px'>
            <code className='text-12px font-mono flex-1 break-all'>
              node scripts/ai8/workspace-bundle.mjs export --out ai8.json
            </code>
            <Button size='mini' icon={<Copy theme='outline' size='14' />} onClick={handleCopy}>
              {t('settings.migration.copyCommand')}
            </Button>
          </div>
          {plan && plan.ok && (
            <div className='text-12px text-t-tertiary break-all'>
              {t('settings.migration.dbPath', { path: plan.dbPath })}
            </div>
          )}
          <div className='text-12px text-t-tertiary leading-relaxed'>{t('settings.migration.safetyNote')}</div>
        </div>

        {picking && (
          <div className='text-center py-8px'>
            <Spin size={16} />{' '}
            <span className='text-12px text-t-tertiary ml-6px'>{t('settings.migration.reading')}</span>
          </div>
        )}
      </div>
    </SettingsPageWrapper>
  );
};

export default MigrationSettings;
