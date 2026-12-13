/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildMergePlan,
  detectSituation,
  planConversation,
  stripMachineBoundFields,
  validateBundle,
  BUNDLE_FORMAT,
  BUNDLE_VERSION,
  type BundleConversation,
  type LocalConversationIndex,
  type WorkspaceBundle,
} from '@/common/workspaceBundle/mergePlan';

const msg = (id: string, conversationId: string, createdAt: number) => ({
  id,
  conversation_id: conversationId,
  type: 'text' as const,
  content: JSON.stringify({ content: id }),
  created_at: createdAt,
});

const conv = (over: Partial<BundleConversation> = {}): BundleConversation => ({
  id: 'conv-1',
  name: '会话',
  type: 'aionrs',
  created_at: 1000,
  updated_at: 2000,
  messages: [msg('m1', 'conv-1', 1001), msg('m2', 'conv-1', 1002)],
  ...over,
});

const emptyIndex = (): LocalConversationIndex => ({ messages: {}, conversations: {} });

describe('planConversation', () => {
  it('本地没有该会话 → insert，带上全部消息且升序', () => {
    const reversed = conv({ messages: [msg('m2', 'conv-1', 1002), msg('m1', 'conv-1', 1001)] });
    const plan = planConversation(reversed, emptyIndex());
    expect(plan.action).toBe('insert');
    expect(plan.messagesToAppend.map((m) => m.id)).toEqual(['m1', 'm2']);
    expect(plan.metadataDiffs).toHaveLength(0);
  });

  it('本地已完全包含 → identical，不追加任何消息（幂等）', () => {
    const index: LocalConversationIndex = {
      messages: { 'conv-1': ['m1', 'm2'] },
      conversations: { 'conv-1': { name: '会话', updated_at: 2000 } },
    };
    const plan = planConversation(conv(), index);
    expect(plan.action).toBe('identical');
    expect(plan.messagesToAppend).toHaveLength(0);
  });

  it('本地只有部分消息 → append-messages，只补缺的', () => {
    const index: LocalConversationIndex = {
      messages: { 'conv-1': new Set(['m1']) },
      conversations: { 'conv-1': { name: '会话', updated_at: 2000 } },
    };
    const plan = planConversation(conv(), index);
    expect(plan.action).toBe('append-messages');
    expect(plan.messagesToAppend.map((m) => m.id)).toEqual(['m2']);
  });

  it('本地消息更全时 → identical，绝不回滚', () => {
    const index: LocalConversationIndex = {
      messages: { 'conv-1': new Set(['m1', 'm2', 'm3']) },
      conversations: { 'conv-1': { name: '会话', updated_at: 2000 } },
    };
    expect(planConversation(conv(), index).action).toBe('identical');
  });

  it('元数据有差异时报差异，但不自动覆盖本地', () => {
    const index: LocalConversationIndex = {
      messages: { 'conv-1': new Set(['m1']) },
      conversations: { 'conv-1': { name: '本地名字', updated_at: 1500, model: 'old' } },
    };
    const plan = planConversation(conv({ model: 'new' }), index);
    expect(plan.action).toBe('merge-metadata');
    expect(plan.metadataDiffs.map((d) => d.field).sort()).toEqual(['model', 'name', 'updated_at']);
    // 决策里没有任何"写入元数据"的字段，元数据必须由用户确认
    expect(Object.keys(plan).includes('metadataToWrite')).toBe(false);
  });

  it('同毫秒消息用 id 稳定定序（不依赖数据库返回顺序）', () => {
    const c = conv({ messages: [msg('mz', 'conv-1', 5), msg('ma', 'conv-1', 5)] });
    const plan = planConversation(c, emptyIndex());
    expect(plan.messagesToAppend.map((m) => m.id)).toEqual(['ma', 'mz']);
  });

  it('支持 Set 与数组两种索引形式', () => {
    const withArray: LocalConversationIndex = {
      messages: { 'conv-1': ['m1', 'm2'] },
      conversations: { 'conv-1': { name: '会话' } },
    };
    const withSet: LocalConversationIndex = {
      messages: { 'conv-1': new Set(['m1', 'm2']) },
      conversations: { 'conv-1': { name: '会话' } },
    };
    expect(planConversation(conv(), withArray).action).toBe('identical');
    expect(planConversation(conv(), withSet).action).toBe('identical');
  });
});

const bundleOf = (conversations: BundleConversation[]): WorkspaceBundle => ({
  format: BUNDLE_FORMAT,
  version: BUNDLE_VERSION,
  exportedAt: new Date(0).toISOString(),
  conversations,
});

describe('buildMergePlan', () => {
  it('混合场景的统计正确', () => {
    const bundle = bundleOf([
      conv({ id: 'new-1', messages: [msg('a', 'new-1', 1)] }),
      conv({ id: 'partial', messages: [msg('b1', 'partial', 1), msg('b2', 'partial', 2)] }),
      conv({ id: 'same' }),
    ]);
    const index: LocalConversationIndex = {
      messages: { partial: new Set(['b1']), same: new Set(['m1', 'm2']) },
      conversations: {
        partial: { name: '会话', updated_at: 2000 },
        same: { name: '会话', updated_at: 2000 },
      },
    };
    const plan = buildMergePlan(bundle, index);
    expect(plan.totalConversations).toBe(3);
    expect(plan.totalIncomingMessages).toBe(5);
    expect(plan.conversationsToInsert).toBe(1);
    // new-1 的 a + partial 的 b2；same 已完整，不追加
    expect(plan.messagesToAppend).toBe(2);
  });

  it('空快照不产生任何写入', () => {
    const plan = buildMergePlan(bundleOf([]), emptyIndex());
    expect(plan.totalConversations).toBe(0);
    expect(plan.messagesToAppend).toBe(0);
    expect(plan.identical).toBe(0);
  });
});

describe('detectSituation（三态）', () => {
  it('两边都空 → nothing', () => {
    expect(detectSituation(0, 0)).toBe('nothing');
  });
  it('目标端为空、本地有数据 → import-local（A）', () => {
    expect(detectSituation(10, 0)).toBe('import-local');
  });
  it('本地为空 → pull-all（B）', () => {
    expect(detectSituation(0, 10)).toBe('pull-all');
  });
  it('两边都有 → merge（C）', () => {
    expect(detectSituation(3, 4)).toBe('merge');
  });
});

describe('validateBundle', () => {
  it('合法快照通过', () => {
    const r = validateBundle(bundleOf([conv()]));
    expect(r.ok).toBe(true);
  });

  it('拒绝错误 format / 版本 / 结构', () => {
    expect(validateBundle(null).ok).toBe(false);
    expect(validateBundle({ format: 'other', version: 1, conversations: [] }).ok).toBe(false);
    expect(validateBundle({ format: BUNDLE_FORMAT, version: 2, conversations: [] }).ok).toBe(false);
    expect(validateBundle({ format: BUNDLE_FORMAT, version: 1 }).ok).toBe(false);
  });

  it('拒绝缺字段的会话与消息（宁可拒绝也不写坏库）', () => {
    const badConv = { format: BUNDLE_FORMAT, version: 1, conversations: [{ name: 'x', messages: [] as never[] }] };
    expect(validateBundle(badConv).ok).toBe(false);

    const badMsg = {
      format: BUNDLE_FORMAT,
      version: 1,
      conversations: [conv({ messages: [{ id: 'x', conversation_id: 'conv-1', type: 't', content: '{}' } as never] })],
    };
    const r = validateBundle(badMsg);
    expect(r.ok).toBe(false);
    expect('reason' in r ? r.reason : '').toBe('bad-message-created-at');
  });
});

describe('stripMachineBoundFields', () => {
  it('去掉 project_id / folder_id，保留其余字段', () => {
    const row = { id: 'c1', name: 'x', project_id: 'p1', folder_id: 'f1', updated_at: 5 };
    expect(stripMachineBoundFields(row)).toEqual({ id: 'c1', name: 'x', updated_at: 5 });
  });

  it('本来没有这两个字段时原样返回', () => {
    expect(stripMachineBoundFields({ id: 'c1' })).toEqual({ id: 'c1' });
  });
});
