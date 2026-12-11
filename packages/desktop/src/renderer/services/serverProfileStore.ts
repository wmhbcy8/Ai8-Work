/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 服务器档案的设备本地存储 + 探活。
 *
 * 为什么放 localStorage 而不是走云端配置：
 * 「连哪台服务器」是设备属性（家里的台式机走内网、笔记本走外网），
 * 不属于账号数据，不该跨设备同步。见 docs/ai8/cloud-architecture.md §14.3。
 */

import {
  ACTIVE_SERVER_ID_STORAGE_KEY,
  SERVER_PROFILES_STORAGE_KEY,
  listServerEntries,
  normalizeServerUrl,
  parseProfiles,
  probeEndpoint,
  type ProbeResult,
  type ServerProfile,
} from '@/common/types/serverProfile';

type Listener = (profiles: ServerProfile[]) => void;

const listeners = new Set<Listener>();

function notify(profiles: ServerProfile[]): void {
  for (const fn of listeners) {
    try {
      fn(profiles);
    } catch {
      // 单个订阅者异常不应影响其他订阅者
    }
  }
}

function storage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null; // 隐私模式等场景下 localStorage 可能抛异常
  }
}

export function loadProfiles(): ServerProfile[] {
  return parseProfiles(storage()?.getItem(SERVER_PROFILES_STORAGE_KEY));
}

export function saveProfiles(profiles: ServerProfile[]): void {
  try {
    storage()?.setItem(SERVER_PROFILES_STORAGE_KEY, JSON.stringify(profiles));
  } catch {
    // 配额满或不可用时静默失败，避免阻断 UI
  }
  notify(profiles);
}

export function subscribeProfiles(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function loadActiveServerId(): string | null {
  return storage()?.getItem(ACTIVE_SERVER_ID_STORAGE_KEY) ?? null;
}

export function saveActiveServerId(id: string | null): void {
  const s = storage();
  if (!s) return;
  if (id) s.setItem(ACTIVE_SERVER_ID_STORAGE_KEY, id);
  else s.removeItem(ACTIVE_SERVER_ID_STORAGE_KEY);
}

/** 取当前生效的档案：优先记住的那台，否则第一台 */
export function getActiveProfile(profiles = loadProfiles()): ServerProfile | null {
  const id = loadActiveServerId();
  const found = id ? profiles.find((p) => p.id === id) : undefined;
  return found ?? profiles[0] ?? null;
}

export function upsertProfile(profile: ServerProfile): ServerProfile[] {
  const all = loadProfiles();
  const index = all.findIndex((p) => p.id === profile.id);
  const next = index >= 0 ? all.map((p) => (p.id === profile.id ? profile : p)) : [...all, profile];
  saveProfiles(next);
  return next;
}

export function removeProfile(id: string): ServerProfile[] {
  const next = loadProfiles().filter((p) => p.id !== id);
  saveProfiles(next);
  if (loadActiveServerId() === id) saveActiveServerId(next[0]?.id ?? null);
  return next;
}

/** 记录一次成功连接，用于下次优先走同一个入口 */
export function markConnected(profile: ServerProfile, usedUrl: string, profiles = loadProfiles()): ServerProfile[] {
  const entry = listServerEntries(profile).find((e) => e.url === usedUrl);
  const updated: ServerProfile = {
    ...profile,
    preferredEntry: entry?.kind ?? profile.preferredEntry,
    lastConnectedAt: Date.now(),
  };
  return upsertProfile(updated);
}

/**
 * 探活单个地址。
 *
 * 用 `mode: 'no-cors'`：自托管服务器默认不会给桌面端 origin 开 CORS，
 * 用普通 fetch 会被浏览器拦成网络错误，无法区分「服务器挂了」和「被 CORS 拦了」。
 * no-cors 下只要 TCP/TLS 建连并拿到响应就 resolve（响应体不可读，但足够判断存活）。
 */
export async function probeServer(baseUrl: string, timeoutMs = 6000): Promise<ProbeResult> {
  const normalized = normalizeServerUrl(baseUrl);
  if (!normalized) return { status: 'invalid', error: 'invalid-url' };

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  const startedAt = Date.now();

  try {
    await fetch(probeEndpoint(normalized), {
      method: 'GET',
      mode: 'no-cors',
      credentials: 'omit',
      cache: 'no-store',
      signal: controller?.signal,
    });
    return { status: 'ok', latencyMs: Date.now() - startedAt };
  } catch (error) {
    const aborted = error instanceof Error && error.name === 'AbortError';
    return {
      status: 'unreachable',
      error: aborted ? 'timeout' : error instanceof Error ? error.name : 'network-error',
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 按优先级逐个尝试档案的入口，返回第一个可达的。
 * 这就是「内网优先、失败自动切外网」的实现。
 */
export async function probeProfile(
  profile: ServerProfile,
  timeoutMs?: number
): Promise<{ entry: { kind: 'internal' | 'external'; url: string } | null; result: ProbeResult }> {
  const entries = listServerEntries(profile);
  if (entries.length === 0) return { entry: null, result: { status: 'invalid', error: 'no-url' } };

  let last: ProbeResult = { status: 'unreachable', error: 'no-url' };
  for (const entry of entries) {
    // eslint-disable-next-line no-await-in-loop
    const result = await probeServer(entry.url, timeoutMs);
    if (result.status === 'ok') return { entry, result };
    last = result;
  }
  return { entry: null, result: last };
}
