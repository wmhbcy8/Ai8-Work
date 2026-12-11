/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  canRunLocalTools,
  createProfileId,
  isDataHub,
  isInsecureUrl,
  isPrivateHost,
  listServerEntries,
  primaryServerUrl,
  roleOf,
  validateProfileDraft,
  type ProbeResult,
  type ServerProfile,
  type ServerRole,
} from '@/common/types/serverProfile';
import { ipcBridge } from '@/common';
import {
  getActiveProfile,
  loadProfiles,
  markConnected,
  probeProfile,
  removeProfile,
  saveActiveServerId,
  subscribeProfiles,
  upsertProfile,
} from '@/renderer/services/serverProfileStore';
import AionModal from '@/renderer/components/base/AionModal';
import { Button, Empty, Input, Message, Popconfirm, Radio, Tag, Tooltip } from '@arco-design/web-react';
import { Browser, CheckOne, Copy, Delete, Earth, Link, Plus, Signal } from '@icon-park/react';
import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import SettingsPageWrapper from './components/SettingsPageWrapper';

type ProbeState = { status: 'idle' } | { status: 'probing' } | ProbeResult;

/**
 * 服务器设置页
 *
 * 自托管（BYO Server）模式的核心入口：用户在这里登记自己的一台或多台服务器。
 * 账号属于服务器本身，本页只负责「连到哪里」，档案是设备本地数据、不参与同步。
 */
const ServerSettings: React.FC = () => {
  const { t } = useTranslation();
  const [profiles, setProfiles] = useState<ServerProfile[]>(() => loadProfiles());
  const [activeId, setActiveId] = useState<string | null>(() => getActiveProfile()?.id ?? null);
  const [probe, setProbe] = useState<Record<string, ProbeState>>({});
  const [modalVisible, setModalVisible] = useState(false);
  const [editing, setEditing] = useState<ServerProfile | null>(null);
  const [form, setForm] = useState<{ name: string; internalUrl: string; externalUrl: string; role: ServerRole }>({
    name: '',
    internalUrl: '',
    externalUrl: '',
    role: 'both',
  });
  const [errors, setErrors] = useState<string[]>([]);

  useEffect(() => subscribeProfiles((next) => setProfiles(next)), []);

  const openCreate = useCallback(() => {
    setEditing(null);
    setForm({ name: '', internalUrl: '', externalUrl: '', role: 'both' });
    setErrors([]);
    setModalVisible(true);
  }, []);

  const openEdit = useCallback((profile: ServerProfile) => {
    setEditing(profile);
    setForm({
      name: profile.name,
      internalUrl: profile.internalUrl ?? '',
      externalUrl: profile.externalUrl ?? '',
      role: roleOf(profile),
    });
    setErrors([]);
    setModalVisible(true);
  }, []);

  const handleSave = useCallback(() => {
    const result = validateProfileDraft(form, profiles, editing?.id);
    if (!result.ok) {
      setErrors(
        result.errors.map((e) => {
          if (e.field === 'name') return t(`settings.server.errors.name.${e.code}`);
          if (e.code === 'duplicate') return t('settings.server.errors.url.duplicate');
          return t(`settings.server.errors.url.${e.code}`);
        })
      );
      return;
    }
    const value = result.value!;
    const profile: ServerProfile = {
      id: editing?.id ?? createProfileId(profiles),
      name: value.name,
      internalUrl: value.internalUrl,
      externalUrl: value.externalUrl,
      role: value.role,
      preferredEntry: editing?.preferredEntry,
      lastConnectedAt: editing?.lastConnectedAt,
      createdAt: editing?.createdAt ?? Date.now(),
    };
    upsertProfile(profile);
    if (!editing && !activeId) {
      saveActiveServerId(profile.id);
      setActiveId(profile.id);
    }
    setModalVisible(false);
    Message.success(t(editing ? 'settings.server.saved' : 'settings.server.added'));
  }, [form, profiles, editing, activeId, t]);

  const handleProbe = useCallback(async (profile: ServerProfile) => {
    setProbe((prev) => ({ ...prev, [profile.id]: { status: 'probing' } }));
    const { entry, result } = await probeProfile(profile);
    setProbe((prev) => ({ ...prev, [profile.id]: result }));
    if (entry && result.status === 'ok') {
      markConnected(profile, entry.url);
      setProfiles(loadProfiles());
    }
  }, []);

  const handleActivate = useCallback(
    (profile: ServerProfile) => {
      saveActiveServerId(profile.id);
      setActiveId(profile.id);
      Message.success(t('settings.server.activated'));
    },
    [t]
  );

  const handleCopy = useCallback(
    async (profile: ServerProfile) => {
      const url = primaryServerUrl(profile);
      if (!url) return;
      try {
        await navigator.clipboard.writeText(url);
        Message.success(t('settings.server.copied'));
      } catch {
        Message.error(t('settings.server.copyFailed'));
      }
    },
    [t]
  );

  const handleOpenInBrowser = useCallback((profile: ServerProfile) => {
    const url = primaryServerUrl(profile);
    if (!url) return;
    // 登录页由服务器自身提供，交给系统浏览器最稳妥（cookie/HSTS 都在服务器域下）
    window.open(url, '_blank', 'noopener,noreferrer');
  }, []);

  /**
   * 在桌面端打开「远程工作区」窗口。
   * 窗口直接加载服务器自身的 WebUI，登录态与实时更新由服务器负责；
   * Web 端（无 electronAPI）退化为新标签页打开。
   */
  const handleOpenWorkspace = useCallback(
    async (profile: ServerProfile) => {
      const url = primaryServerUrl(profile);
      if (!url) {
        Message.error(t('settings.server.errors.url.empty'));
        return;
      }
      const bridge = ipcBridge.remoteServer;
      if (!window.electronAPI || !bridge?.open) {
        window.open(url, '_blank', 'noopener,noreferrer');
        return;
      }
      const result = await bridge.open.invoke({ profileId: profile.id, name: profile.name, url });
      if (!result?.ok) {
        const code = result?.error ?? 'unavailable';
        Message.error(t(`settings.server.openErrors.${code}`, { defaultValue: t('settings.server.openFailed') }));
        return;
      }
      // 能打开就认为连通，顺带刷新最近连接时间
      markConnected(profile, url);
      setProfiles(loadProfiles());
    },
    [t]
  );

  const renderStatus = (profile: ServerProfile) => {
    const state = probe[profile.id] ?? { status: 'idle' as const };
    if (state.status === 'idle') {
      return <Tag size='small'>{t('settings.server.status.unknown')}</Tag>;
    }
    if (state.status === 'probing') {
      return (
        <Tag size='small' color='arcoblue'>
          {t('settings.server.status.probing')}
        </Tag>
      );
    }
    if (state.status === 'ok') {
      return (
        <Tag size='small' color='green'>
          {t('settings.server.status.ok')}
          {typeof state.latencyMs === 'number' ? ` · ${state.latencyMs}ms` : ''}
        </Tag>
      );
    }
    if (state.status === 'invalid') {
      return (
        <Tag size='small' color='orange'>
          {t('settings.server.status.invalid')}
        </Tag>
      );
    }
    return (
      <Tooltip content={state.error ?? ''}>
        <Tag size='small' color='red'>
          {t('settings.server.status.unreachable')}
        </Tag>
      </Tooltip>
    );
  };

  const renderEntries = (profile: ServerProfile) => {
    const entries = listServerEntries(profile);
    if (entries.length === 0) return null;
    return (
      <div className='flex flex-col gap-2px mt-4px'>
        {entries.map((entry) => (
          <div key={`${profile.id}-${entry.url}`} className='flex items-center gap-6px text-12px text-t-tertiary'>
            <span className='shrink-0'>{t(`settings.server.entry.${entry.kind}`)}</span>
            <span className='truncate font-mono'>{entry.url}</span>
            {isInsecureUrl(entry.url) && !isPrivateHost(entry.url) && (
              <Tooltip content={t('settings.server.insecureHint')}>
                <Tag size='small' color='orange'>
                  {t('settings.server.insecure')}
                </Tag>
              </Tooltip>
            )}
          </div>
        ))}
      </div>
    );
  };

  return (
    <SettingsPageWrapper>
      <div className='flex flex-col gap-16px'>
        <div className='flex items-start justify-between gap-16px'>
          <div className='min-w-0'>
            <div className='text-16px text-t-primary font-medium'>{t('settings.server.title')}</div>
            <div className='text-13px text-t-tertiary mt-4px leading-relaxed'>{t('settings.server.description')}</div>
          </div>
          <Button type='primary' icon={<Plus theme='outline' size='16' />} onClick={openCreate}>
            {t('settings.server.add')}
          </Button>
        </div>

        {profiles.length === 0 ? (
          <div className='py-40px'>
            <Empty description={t('settings.server.empty')} />
            <div className='text-center mt-8px'>
              <Button type='text' onClick={openCreate}>
                {t('settings.server.addFirst')}
              </Button>
            </div>
          </div>
        ) : (
          <div className='flex flex-col gap-10px'>
            {profiles.map((profile) => {
              const isActive = profile.id === activeId;
              return (
                <div
                  key={profile.id}
                  className={`p-14px rd-10px border ${isActive ? 'border-primary bg-fill-1' : 'border-[color:var(--border-base)]'}`}
                >
                  <div className='flex items-start justify-between gap-12px'>
                    <div className='min-w-0 flex-1'>
                      <div className='flex items-center gap-8px flex-wrap'>
                        <span className='text-14px text-t-primary font-medium truncate'>{profile.name}</span>
                        {isActive && (
                          <Tag size='small' color='arcoblue'>
                            {t('settings.server.active')}
                          </Tag>
                        )}
                        <Tooltip content={t(`settings.server.role.${roleOf(profile)}Hint`)}>
                          <Tag size='small' color={roleOf(profile) === 'hub' ? 'gray' : 'green'}>
                            {t(`settings.server.role.${roleOf(profile)}`)}
                          </Tag>
                        </Tooltip>
                        {renderStatus(profile)}
                      </div>
                      {renderEntries(profile)}
                      {profile.lastConnectedAt && (
                        <div className='text-11px text-t-tertiary mt-6px'>
                          {t('settings.server.lastConnected', {
                            time: new Date(profile.lastConnectedAt).toLocaleString(),
                          })}
                        </div>
                      )}
                    </div>

                    <div className='flex items-center gap-4px shrink-0'>
                      <Tooltip content={t('settings.server.openWorkspace')}>
                        <Button
                          type='text'
                          size='small'
                          data-testid={`open-workspace-${profile.id}`}
                          icon={<Browser theme='outline' size='16' />}
                          onClick={() => void handleOpenWorkspace(profile)}
                        />
                      </Tooltip>
                      <Tooltip content={t('settings.server.probe')}>
                        <Button
                          type='text'
                          size='small'
                          loading={probe[profile.id]?.status === 'probing'}
                          icon={<Signal theme='outline' size='16' />}
                          onClick={() => handleProbe(profile)}
                        />
                      </Tooltip>
                      <Tooltip content={t('settings.server.openInBrowser')}>
                        <Button
                          type='text'
                          size='small'
                          icon={<Earth theme='outline' size='16' />}
                          onClick={() => handleOpenInBrowser(profile)}
                        />
                      </Tooltip>
                      <Tooltip content={t('settings.server.copyUrl')}>
                        <Button
                          type='text'
                          size='small'
                          icon={<Copy theme='outline' size='16' />}
                          onClick={() => handleCopy(profile)}
                        />
                      </Tooltip>
                      <Tooltip content={t('settings.server.edit')}>
                        <Button
                          type='text'
                          size='small'
                          icon={<Link theme='outline' size='16' />}
                          onClick={() => openEdit(profile)}
                        />
                      </Tooltip>
                      {!isActive && (
                        <Tooltip content={t('settings.server.setActive')}>
                          <Button
                            type='text'
                            size='small'
                            icon={<CheckOne theme='outline' size='16' />}
                            onClick={() => handleActivate(profile)}
                          />
                        </Tooltip>
                      )}
                      <Popconfirm
                        title={t('settings.server.deleteConfirm')}
                        okText={t('settings.server.delete')}
                        cancelText={t('settings.server.cancel')}
                        onOk={() => {
                          const next = removeProfile(profile.id);
                          if (profile.id === activeId) setActiveId(next[0]?.id ?? null);
                        }}
                      >
                        <Button type='text' size='small' status='danger' icon={<Delete theme='outline' size='16' />} />
                      </Popconfirm>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <div className='text-12px text-t-tertiary leading-relaxed border-t border-[color:var(--border-base)] pt-12px'>
          {t('settings.server.footnote')}
        </div>
      </div>

      <AionModal
        visible={modalVisible}
        title={t(editing ? 'settings.server.editTitle' : 'settings.server.addTitle')}
        onCancel={() => setModalVisible(false)}
        onOk={handleSave}
        okText={t('settings.server.save')}
        cancelText={t('settings.server.cancel')}
      >
        <div className='flex flex-col gap-12px py-8px'>
          {errors.length > 0 && (
            <div className='text-12px text-danger flex flex-col gap-2px'>
              {errors.map((e) => (
                <span key={e}>{e}</span>
              ))}
            </div>
          )}
          <div>
            <div className='text-13px text-t-primary mb-4px'>{t('settings.server.form.role')}</div>
            <Radio.Group
              type='button'
              value={form.role}
              onChange={(v) => setForm((f) => ({ ...f, role: v as ServerRole }))}
            >
              <Radio value='hub'>{t('settings.server.role.hub')}</Radio>
              <Radio value='executor'>{t('settings.server.role.executor')}</Radio>
              <Radio value='both'>{t('settings.server.role.both')}</Radio>
            </Radio.Group>
            <div className='text-12px text-t-tertiary mt-6px leading-relaxed'>
              {t(`settings.server.role.${form.role}Hint`)}
            </div>
          </div>
          <div>
            <div className='text-13px text-t-primary mb-4px'>{t('settings.server.form.name')}</div>
            <Input
              value={form.name}
              onChange={(v) => setForm((f) => ({ ...f, name: v }))}
              placeholder={t('settings.server.form.namePlaceholder')}
            />
          </div>
          <div>
            <div className='text-13px text-t-primary mb-4px'>{t('settings.server.form.internalUrl')}</div>
            <Input
              value={form.internalUrl}
              onChange={(v) => setForm((f) => ({ ...f, internalUrl: v }))}
              placeholder={t('settings.server.form.internalPlaceholder')}
            />
            <div className='text-12px text-t-tertiary mt-4px'>{t('settings.server.form.internalHint')}</div>
          </div>
          <div>
            <div className='text-13px text-t-primary mb-4px'>{t('settings.server.form.externalUrl')}</div>
            <Input
              value={form.externalUrl}
              onChange={(v) => setForm((f) => ({ ...f, externalUrl: v }))}
              placeholder={t('settings.server.form.externalPlaceholder')}
            />
            <div className='text-12px text-t-tertiary mt-4px'>{t('settings.server.form.externalHint')}</div>
          </div>
        </div>
      </AionModal>
    </SettingsPageWrapper>
  );
};

export default ServerSettings;
