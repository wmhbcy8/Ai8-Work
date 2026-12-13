/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  canRunLocalTools,
  createProfileId,
  isDataHub,
  isInsecureUrl,
  isPrivateHost,
  listServerEntries,
  normalizeServerUrl,
  parseProfiles,
  primaryServerUrl,
  probeEndpoint,
  roleOf,
  validateProfileDraft,
  type ServerProfile,
} from '@/common/types/serverProfile';

const mk = (over: Partial<ServerProfile> = {}): ServerProfile => ({
  id: 'srv_a',
  name: 'NAS',
  internalUrl: 'http://192.168.1.10:25808',
  externalUrl: 'https://ai8.example.com',
  createdAt: 1,
  ...over,
});

describe('normalizeServerUrl', () => {
  it('省略协议时补 http://', () => {
    expect(normalizeServerUrl('192.168.1.10:25808')).toBe('http://192.168.1.10:25808');
    expect(normalizeServerUrl('nas.lan')).toBe('http://nas.lan');
  });

  it('去掉结尾斜杠，避免拼 /api 时出现双斜杠', () => {
    expect(normalizeServerUrl('https://ai8.example.com///')).toBe('https://ai8.example.com');
    expect(normalizeServerUrl('https://ai8.example.com/ai8/')).toBe('https://ai8.example.com/ai8');
  });

  it('丢弃 query 与 hash', () => {
    expect(normalizeServerUrl('https://a.com/x?y=1#z')).toBe('https://a.com/x');
  });

  it('拒绝非 http/https 协议', () => {
    expect(normalizeServerUrl('ftp://a.com')).toBeNull();
    expect(normalizeServerUrl('file:///etc/passwd')).toBeNull();
    expect(normalizeServerUrl('javascript:alert(1)')).toBeNull();
  });

  it('危险协议不会被补成 http 后蒙混过关', () => {
    // 远程窗口会把用户输入直接 loadURL，这类输入必须被挡住
    expect(normalizeServerUrl('javascript://x')).toBeNull();
    expect(normalizeServerUrl('data:text/html,<script>1</script>')).toBeNull();
    expect(normalizeServerUrl('file:///Applications/Calculator.app')).toBeNull();
  });

  it('拒绝空值与超长值', () => {
    expect(normalizeServerUrl('')).toBeNull();
    expect(normalizeServerUrl('   ')).toBeNull();
    expect(normalizeServerUrl(`http://a.com/${'x'.repeat(3000)}`)).toBeNull();
  });
});

describe('isInsecureUrl / isPrivateHost', () => {
  it('识别明文 http', () => {
    expect(isInsecureUrl('http://nas.lan')).toBe(true);
    expect(isInsecureUrl('https://ai8.example.com')).toBe(false);
  });

  it('识别内网与穿透地址', () => {
    expect(isPrivateHost('http://localhost:25808')).toBe(true);
    expect(isPrivateHost('http://127.0.0.1')).toBe(true);
    expect(isPrivateHost('http://192.168.1.10')).toBe(true);
    expect(isPrivateHost('http://10.0.0.5')).toBe(true);
    expect(isPrivateHost('http://172.20.1.1')).toBe(true);
    expect(isPrivateHost('http://100.101.102.103')).toBe(true); // Tailscale
    expect(isPrivateHost('http://nas')).toBe(true);
    expect(isPrivateHost('http://ai8.home')).toBe(true);
    expect(isPrivateHost('http://[::1]:25808')).toBe(true);
  });

  it('公网域名不算内网', () => {
    expect(isPrivateHost('https://ai8.example.com')).toBe(false);
    expect(isPrivateHost('http://8.8.8.8')).toBe(false);
    expect(isPrivateHost('http://172.32.0.1')).toBe(false); // 不在 172.16/12 内
  });
});

describe('listServerEntries', () => {
  it('默认优先内网', () => {
    expect(listServerEntries(mk()).map((e) => e.kind)).toEqual(['internal', 'external']);
  });

  it('上次走外网则优先外网', () => {
    expect(listServerEntries(mk({ preferredEntry: 'external' })).map((e) => e.kind)).toEqual([
      'external',
      'internal',
    ]);
  });

  it('只有外网时只剩一项', () => {
    const entries = listServerEntries(mk({ internalUrl: undefined }));
    expect(entries).toHaveLength(1);
    expect(entries[0].url).toBe('https://ai8.example.com');
  });

  it('内外网地址相同时去重', () => {
    const entries = listServerEntries(mk({ internalUrl: 'https://a.com', externalUrl: 'https://a.com/' }));
    expect(entries).toHaveLength(1);
  });

  it('地址非法时被忽略而不是整条丢弃', () => {
    const entries = listServerEntries(mk({ internalUrl: 'ftp://x' }));
    expect(entries.map((e) => e.url)).toEqual(['https://ai8.example.com']);
  });
});

describe('primaryServerUrl', () => {
  it('返回首个可用入口', () => {
    expect(primaryServerUrl(mk())).toBe('http://192.168.1.10:25808');
    expect(primaryServerUrl(mk({ preferredEntry: 'external' }))).toBe('https://ai8.example.com');
  });

  it('全非法返回 null', () => {
    // 注意：'bad' 是合法的单标签主机名（如 nas / homeserver），会补 http:// 而非判为非法
    expect(normalizeServerUrl('bad')).toBe('http://bad');
    expect(primaryServerUrl(mk({ internalUrl: 'http://', externalUrl: '' }))).toBeNull();
  });
});

describe('validateProfileDraft', () => {
  it('正常输入规范化后通过', () => {
    const r = validateProfileDraft({ name: ' 家里 NAS ', internalUrl: '192.168.1.10:25808' });
    expect(r.ok).toBe(true);
    expect(r.value).toEqual({
      name: '家里 NAS',
      internalUrl: 'http://192.168.1.10:25808',
      externalUrl: undefined,
      role: 'both',
    });
  });

  it('缺少名称报错', () => {
    const r = validateProfileDraft({ name: '   ', externalUrl: 'https://a.com' });
    expect(r.ok).toBe(false);
    expect(r.errors).toContainEqual({ field: 'name', code: 'empty' });
  });

  it('名称过长报错', () => {
    const r = validateProfileDraft({ name: 'x'.repeat(65), externalUrl: 'https://a.com' });
    expect(r.ok).toBe(false);
    expect(r.errors).toContainEqual({ field: 'name', code: 'too-long' });
  });

  it('两个地址都为空报错（档案无法连接）', () => {
    const r = validateProfileDraft({ name: 'x' });
    expect(r.ok).toBe(false);
    expect(r.errors).toContainEqual({ field: 'url', code: 'empty' });
  });

  it('地址非法报错', () => {
    const r = validateProfileDraft({ name: 'x', internalUrl: 'ftp://a' });
    expect(r.ok).toBe(false);
    expect(r.errors).toContainEqual({ field: 'url', code: 'invalid' });
  });

  it('与其他档案地址重复时报错', () => {
    const existing = [mk()];
    const r = validateProfileDraft({ name: '另一个', externalUrl: 'https://ai8.example.com/' }, existing);
    expect(r.ok).toBe(false);
    expect(r.errors).toContainEqual({ field: 'url', code: 'duplicate' });
  });

  it('编辑自身时不与自己的地址冲突', () => {
    const existing = [mk()];
    const r = validateProfileDraft(
      { name: 'NAS 改名', internalUrl: 'http://192.168.1.10:25808' },
      existing,
      'srv_a'
    );
    expect(r.ok).toBe(true);
  });
});

describe('createProfileId', () => {
  it('不与现有 id 冲突', () => {
    const existing = [mk()];
    const id = createProfileId(existing);
    expect(id).toMatch(/^srv_/);
    expect(existing.some((p) => p.id === id)).toBe(false);
  });
});

describe('parseProfiles', () => {
  it('损坏 JSON 返回空数组而不抛异常', () => {
    expect(parseProfiles('{not json')).toEqual([]);
    expect(parseProfiles(null)).toEqual([]);
    expect(parseProfiles('{"a":1}')).toEqual([]);
  });

  it('丢弃缺 id/名称/地址的条目', () => {
    const raw = JSON.stringify([
      { id: 'ok', name: 'keep', internalUrl: 'http://a.com', createdAt: 5 },
      { name: 'no-id' },
      { id: 'no-name', name: '', internalUrl: 'http://b.com' },
      { id: 'no-url', name: 'x' },
    ]);
    const parsed = parseProfiles(raw);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].id).toBe('ok');
  });

  it('规范化已存地址', () => {
    const parsed = parseProfiles(JSON.stringify([{ id: 'a', name: 'n', internalUrl: '192.168.1.2:8080/' }]));
    expect(parsed[0].internalUrl).toBe('http://192.168.1.2:8080');
  });

  it('保留 preferredEntry 与 lastConnectedAt', () => {
    const parsed = parseProfiles(
      JSON.stringify([{ id: 'a', name: 'n', externalUrl: 'https://a.com', preferredEntry: 'external', lastConnectedAt: 99 }])
    );
    expect(parsed[0].preferredEntry).toBe('external');
    expect(parsed[0].lastConnectedAt).toBe(99);
  });

  it('preferredEntry 非法值被丢弃', () => {
    const parsed = parseProfiles(JSON.stringify([{ id: 'a', name: 'n', externalUrl: 'https://a.com', preferredEntry: 'weird' }]));
    expect(parsed[0].preferredEntry).toBeUndefined();
  });
});

describe('probeEndpoint', () => {
  it('拼接真实健康路由并去掉多余斜杠', () => {
    expect(probeEndpoint('https://a.com/')).toBe('https://a.com/api/auth/user');
    expect(probeEndpoint('https://a.com/ai8')).toBe('https://a.com/ai8/api/auth/user');
  });
});

describe('用途（任务在哪台机器上执行）', () => {
  it('未指定用途时按 both 处理（兼容旧档案）', () => {
    expect(roleOf(mk())).toBe('both');
    expect(roleOf(mk({ role: undefined }))).toBe('both');
  });

  it('数据中心不承载本地工具任务', () => {
    const hub = mk({ role: 'hub' });
    expect(canRunLocalTools(hub)).toBe(false);
    expect(isDataHub(hub)).toBe(true);
  });

  it('执行节点能用本地 MCP，但不承担共享数据', () => {
    const executor = mk({ role: 'executor' });
    expect(canRunLocalTools(executor)).toBe(true);
    expect(isDataHub(executor)).toBe(false);
  });

  it('both 同时承担两种角色', () => {
    const both = mk({ role: 'both' });
    expect(canRunLocalTools(both)).toBe(true);
    expect(isDataHub(both)).toBe(true);
  });

  it('校验时未指定用途默认 both', () => {
    const r = validateProfileDraft({ name: 'x', externalUrl: 'https://a.com' });
    expect(r.ok).toBe(true);
    expect(r.value?.role).toBe('both');
  });

  it('校验时保留显式指定的用途', () => {
    const r = validateProfileDraft({ name: 'x', externalUrl: 'https://a.com', role: 'executor' });
    expect(r.value?.role).toBe('executor');
  });

  it('存档里保留合法用途，丢弃非法值', () => {
    const raw = JSON.stringify([
      { id: 'a', name: 'n', externalUrl: 'https://a.com', role: 'executor' },
      { id: 'b', name: 'n2', externalUrl: 'https://b.com', role: 'weird' },
    ]);
    const parsed = parseProfiles(raw);
    expect(parsed[0].role).toBe('executor');
    expect(parsed[1].role).toBeUndefined();
  });
});
