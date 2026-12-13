/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 *
 * 远程服务器窗口（自托管 / BYO Server）
 *
 * 设计取舍：为什么是「独立窗口加载服务器自身的 WebUI」，而不是把桌面 renderer
 * 直接指到远端地址？
 *
 * 1. 鉴权是 cookie 会话。renderer 若跨源请求远端，属于第三方 cookie，
 *    现代浏览器（含 Electron）会拦截；而 aioncore 也不提供 CORS 头。
 * 2. 即使在主进程里做反向代理把远端「映射」到 127.0.0.1，还要处理 TLS、
 *    WebSocket 升级、Set-Cookie 的 Domain/Secure 改写，维护成本高且易碎。
 * 3. 服务器本来就会托管完整的 Web UI（web-host），直接加载它：
 *    登录页、会话列表、WebSocket、token 刷新全部原生工作，零协议改造。
 *
 * 代价：远程窗口里的 agent 在服务器上执行，碰不到本机文件 / 本机 MCP。
 * 这正是「云端大脑 + 本地手脚」的分工：本地窗口跑本地能力，远程窗口跑共享数据。
 */

import { BrowserWindow, shell } from 'electron';
import { normalizeServerUrl } from '@/common/types/serverProfile';

interface WindowEntry {
  window: BrowserWindow;
  url: string;
}

/** 每个档案一个窗口，重复点击只聚焦，不叠加窗口 */
const windows = new Map<string, WindowEntry>();

/**
 * 复用 serverProfile 里的规范化逻辑（省略协议时补 http://、去掉尾斜杠、
 * 丢弃 query/hash），额外区分「协议不支持」与「地址非法」，便于前端提示。
 */
function normalizeUrl(raw: string): { url: string } | { error: 'invalid-url' | 'unsupported-protocol' } {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return { error: 'invalid-url' };

  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
  if (scheme && !/^https?$/i.test(scheme[1])) return { error: 'unsupported-protocol' };

  const url = normalizeServerUrl(trimmed);
  return url ? { url } : { error: 'invalid-url' };
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

export interface OpenRemoteServerParams {
  profileId: string;
  name: string;
  url: string;
}

export function openRemoteServerWindow(params: OpenRemoteServerParams): { ok: boolean; error?: string } {
  const normalized = normalizeUrl(params.url);
  if ('error' in normalized) return { ok: false, error: normalized.error };
  const targetUrl = normalized.url;

  const existing = windows.get(params.profileId);
  if (existing && !existing.window.isDestroyed()) {
    if (existing.url !== targetUrl) {
      void existing.window.loadURL(targetUrl);
      existing.url = targetUrl;
    }
    existing.window.setTitle(params.name);
    if (existing.window.isMinimized()) existing.window.restore();
    existing.window.focus();
    return { ok: true };
  }

  // 每个档案独立 session：不同服务器的 cookie / 登录态互不干扰，
  // 且卸载档案后不会残留登录凭据（配合 forgetRemoteServerSession 使用）。
  const partition = `persist:ai8-server-${params.profileId}`;

  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 720,
    minHeight: 520,
    title: params.name,
    autoHideMenuBar: true,
    backgroundColor: '#ffffff',
    webPreferences: {
      // 远程页面是纯 web 应用，不注入任何 preload、不给 Node 能力
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      partition,
      // 允许服务器使用自己的登录态与弹窗
      spellcheck: false,
    },
  });

  // 导航限制：只允许停留在该服务器源内，其他链接交给系统浏览器
  const guardNavigation = (event: Electron.Event, url: string) => {
    if (!sameOrigin(url, targetUrl)) {
      event.preventDefault();
      void shell.openExternal(url);
    }
  };
  win.webContents.on('will-navigate', guardNavigation);
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (sameOrigin(url, targetUrl)) return { action: 'allow' };
    void shell.openExternal(url);
    return { action: 'deny' };
  });

  // 服务器要求 HTTPS 时给出明确提示，而不是白屏
  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
    console.warn('[remote-server] 加载失败', { errorCode, errorDescription, validatedURL, targetUrl });
  });

  win.on('closed', () => {
    windows.delete(params.profileId);
  });

  void win.loadURL(targetUrl);

  windows.set(params.profileId, { window: win, url: targetUrl });
  return { ok: true };
}

export function closeRemoteServerWindow(profileId: string): void {
  const entry = windows.get(profileId);
  if (!entry) return;
  windows.delete(profileId);
  if (!entry.window.isDestroyed()) entry.window.close();
}

/** 供调试 / 概览使用：当前打开着哪些远程窗口 */
export function listRemoteServerWindows(): Array<{ profileId: string; url: string }> {
  return [...windows.entries()]
    .filter(([, entry]) => !entry.window.isDestroyed())
    .map(([profileId, entry]) => ({ profileId, url: entry.url }));
}

/** 关闭全部远程窗口（应用退出前调用） */
export function closeAllRemoteServerWindows(): void {
  // 直接遍历 map 的 key 迭代器,不再展开成数组:closeRemoteServerWindow
  // 只删除「当前正在访问的 key」,而 Map 迭代器在删除当前项后仍会正常前进,
  // 所以边遍历边删是安全的,额外复制一份数组纯属浪费。
  for (const profileId of windows.keys()) closeRemoteServerWindow(profileId);
}
