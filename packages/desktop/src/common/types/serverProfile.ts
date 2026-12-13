/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 服务器档案（Server Profile）
 *
 * 设计意图：AI8 Work 采用「自带服务器」模式（BYO Server）。
 * 账号属于某台服务器，不存在全局账号中心；客户端只维护一份服务器档案列表。
 * 因此档案是**设备本地数据**，不参与云端同步（见 docs/ai8/cloud-architecture.md §14.3）。
 *
 * 本模块只包含纯逻辑与类型，不依赖 React / Electron，便于单测。
 */

/**
 * 档案用途（决定「任务在哪台机器上执行」）
 *
 * 这是 AI8 与纯云产品最关键的差别，必须在 UI 上讲清楚：
 *
 * - `hub`      共享数据中心：NAS / VPS。存会话、助理、记忆，供多设备访问。
 *              它**自己不会**调用你家里那台电脑的本地 MCP。
 * - `executor` 执行节点：你自己的一台电脑，开着「Web 服务」。
 *              从手机连它的 WebUI，任务就在**这台电脑**上跑，
 *              因此能用到它的本地文件、CLI 与本地 MCP（闲鱼客服台 / 微信 iLink 等）。
 * - `both`     同一台机器既是数据中心也是执行节点（单机自托管常见）。
 */
export type ServerRole = 'hub' | 'executor' | 'both';

export interface ServerProfile {
  /** 稳定唯一 id，创建后不变 */
  id: string;
  /** 展示名称，如「家里 NAS」「公司 VPS」 */
  name: string;
  /** 内网地址，如 http://192.168.1.10:25808（可为空） */
  internalUrl?: string;
  /** 外网地址，如 https://ai8.example.com（可为空） */
  externalUrl?: string;
  /** 用途；未指定时按 `both` 处理（不打断已有档案） */
  role?: ServerRole;
  /** 最近一次连接实际使用的入口，用于下次优先尝试 */
  preferredEntry?: 'internal' | 'external';
  /** 最近一次成功连接时间（ms 时间戳） */
  lastConnectedAt?: number;
  /** 创建时间（ms 时间戳） */
  createdAt: number;
}

export type ServerEntryKind = 'internal' | 'external';

export interface ServerEntry {
  kind: ServerEntryKind;
  url: string;
}

export type ProbeStatus = 'ok' | 'unreachable' | 'invalid';

export interface ProbeResult {
  status: ProbeStatus;
  /** 往返耗时（ms），仅 ok 时有意义 */
  latencyMs?: number;
  /** 失败原因（面向开发者/诊断，不直接展示给普通用户） */
  error?: string;
}

/** 档案列表持久化键（设备本地） */
export const SERVER_PROFILES_STORAGE_KEY = 'ai8.serverProfiles.v1';
/** 当前选中的档案 id 持久化键 */
export const ACTIVE_SERVER_ID_STORAGE_KEY = 'ai8.activeServerId.v1';

const MAX_NAME_LENGTH = 64;
const MAX_URL_LENGTH = 2048;

/**
 * 规范化用户输入的地址：
 * - 允许省略协议（补 http://）
 * - 去掉结尾斜杠与多余空白
 * - 丢弃 query / hash（服务器地址不应带它们）
 * 返回 null 表示无法解析。
 */
export function normalizeServerUrl(input: string): string | null {
  const raw = (input ?? '').trim();
  if (!raw) return null;
  if (raw.length > MAX_URL_LENGTH) return null;

  // 只接受 http/https；未写协议时按 http 处理（自托管常见内网场景）
  let withScheme = raw;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(withScheme)) {
    withScheme = `http://${withScheme}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (!parsed.hostname) return null;

  // 统一去掉末尾斜杠，保证拼接 /api/... 时不会出现双斜杠
  const path = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.protocol}//${parsed.host}${path}`;
}

/** 是否使用了明文 HTTP（公网场景需要提醒用户） */
export function isInsecureUrl(url: string): boolean {
  return url.trim().toLowerCase().startsWith('http://');
}

/**
 * 判断地址是否属于内网/本机（用于「明文 HTTP 可以接受」的提示降噪）。
 * 覆盖：localhost、127.0.0.0/8、10/8、172.16/12、192.168/16、169.254/16、
 * 100.64/10（Tailscale / CGNAT）、.local、.lan、.home、无点主机名。
 */
export function isPrivateHost(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }

  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.local') || host.endsWith('.lan') || host.endsWith('.home')) return true;
  // IPv6 的 hostname 带方括号（new URL('http://[::1]').hostname === '[::1]'）
  if (host === '[::1]' || host === '::1') return true;
  if (!host.includes('.') && !host.includes(':')) return true; // 无点主机名（如 nas）

  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 127 || a === 10) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

/** 列出该档案可尝试的入口：优先上次成功的，其次内网（同名网络下更快），最后外网 */
export function listServerEntries(profile: ServerProfile): ServerEntry[] {
  const internal = profile.internalUrl ? normalizeServerUrl(profile.internalUrl) : null;
  const external = profile.externalUrl ? normalizeServerUrl(profile.externalUrl) : null;

  const entries: ServerEntry[] = [];
  const push = (kind: ServerEntryKind, url: string | null) => {
    if (url && !entries.some((e) => e.url === url)) entries.push({ kind, url });
  };

  if (profile.preferredEntry === 'external') {
    push('external', external);
    push('internal', internal);
  } else {
    push('internal', internal);
    push('external', external);
  }
  return entries;
}

/** 主入口地址（用于展示、复制、在浏览器打开） */
export function primaryServerUrl(profile: ServerProfile): string | null {
  const [first] = listServerEntries(profile);
  return first?.url ?? null;
}

export interface ProfileDraft {
  name: string;
  internalUrl?: string;
  externalUrl?: string;
  role?: ServerRole;
}

export type ValidationError =
  | { field: 'name'; code: 'empty' | 'too-long' }
  | { field: 'url'; code: 'empty' | 'invalid' }
  | { field: 'url'; code: 'duplicate' };

export interface ValidationResult {
  ok: boolean;
  errors: ValidationError[];
  /** 规范化后的值，仅在 ok 时可用 */
  value?: { name: string; internalUrl?: string; externalUrl?: string; role: ServerRole };
}

/**
 * 校验并规范化新建/编辑档案的输入。
 * @param draft 用户输入
 * @param existing 现有档案（用于重名与重复地址检查）
 * @param selfId 编辑时传入自身 id，避免与自己比较
 */ export function validateProfileDraft(
  draft: ProfileDraft,
  existing: ServerProfile[] = [],
  selfId?: string
): ValidationResult {
  const errors: ValidationError[] = [];

  const name = (draft.name ?? '').trim();
  if (!name) errors.push({ field: 'name', code: 'empty' });
  else if (name.length > MAX_NAME_LENGTH) errors.push({ field: 'name', code: 'too-long' });

  const internalRaw = (draft.internalUrl ?? '').trim();
  const externalRaw = (draft.externalUrl ?? '').trim();

  // 至少要有一个地址，否则这条档案没法连
  if (!internalRaw && !externalRaw) errors.push({ field: 'url', code: 'empty' });

  const internalUrl = internalRaw ? normalizeServerUrl(internalRaw) : undefined;
  const externalUrl = externalRaw ? normalizeServerUrl(externalRaw) : undefined;

  if (internalRaw && !internalUrl) errors.push({ field: 'url', code: 'invalid' });
  if (externalRaw && !externalUrl) errors.push({ field: 'url', code: 'invalid' });

  // 重复地址检查：同一地址只应出现在一条档案里，否则用户会困惑「登录到了哪个」
  const others = existing.filter((p) => p.id !== selfId);
  const taken = new Set<string>();
  for (const p of others) {
    for (const entry of listServerEntries(p)) taken.add(entry.url);
  }
  for (const url of [internalUrl, externalUrl]) {
    if (url && taken.has(url)) {
      errors.push({ field: 'url', code: 'duplicate' });
      break;
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    errors: [],
    value: { name, internalUrl, externalUrl, role: draft.role ?? 'both' },
  };
}

/** 生成档案 id（避免依赖 crypto.randomUUID 在旧环境缺失） */
export function createProfileId(existing: ServerProfile[] = []): string {
  const ids = new Set(existing.map((p) => p.id));
  for (let i = 0; i < 50; i += 1) {
    const candidate = `srv_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    if (!ids.has(candidate)) return candidate;
  }
  return `srv_${Date.now().toString(36)}${existing.length}`;
}

/** 从持久化的 JSON 文本安全还原档案列表（损坏/旧版本时不抛异常） */
export function parseProfiles(raw: string | null | undefined): ServerProfile[] {
  if (!raw) return [];
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];

  const out: ServerProfile[] = [];
  for (const item of data) {
    if (!item || typeof item !== 'object') continue;
    const p = item as Partial<ServerProfile>;
    if (typeof p.id !== 'string' || !p.id) continue;
    if (typeof p.name !== 'string' || !p.name.trim()) continue;
    const internalUrl = p.internalUrl ? (normalizeServerUrl(p.internalUrl) ?? undefined) : undefined;
    const externalUrl = p.externalUrl ? (normalizeServerUrl(p.externalUrl) ?? undefined) : undefined;
    if (!internalUrl && !externalUrl) continue;
    out.push({
      id: p.id,
      name: p.name.trim().slice(0, MAX_NAME_LENGTH),
      internalUrl,
      externalUrl,
      role: isServerRole(p.role) ? p.role : undefined,
      preferredEntry:
        p.preferredEntry === 'external' ? 'external' : p.preferredEntry === 'internal' ? 'internal' : undefined,
      lastConnectedAt: typeof p.lastConnectedAt === 'number' ? p.lastConnectedAt : undefined,
      createdAt: typeof p.createdAt === 'number' ? p.createdAt : Date.now(),
    });
  }
  return out;
}

/** 探活请求的 URL：命中后端真实路由，未登录会返回 401，同样说明服务活着 */
export function probeEndpoint(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/api/auth/user`;
}

export function isServerRole(value: unknown): value is ServerRole {
  return value === 'hub' || value === 'executor' || value === 'both';
}

/** 档案用途，未指定时按 both 处理（兼容早期没有该字段的档案） */
export function roleOf(profile: ServerProfile): ServerRole {
  return isServerRole(profile.role) ? profile.role : 'both';
}

/**
 * 该档案能否承载「本地工具」任务。
 * 只有执行节点（或两者兼具）上的 agent 才能调用其所在机器的本地 MCP。
 */
export function canRunLocalTools(profile: ServerProfile): boolean {
  const role = roleOf(profile);
  return role === 'executor' || role === 'both';
}

/** 该档案是否承载共享数据（会话 / 记忆） */
export function isDataHub(profile: ServerProfile): boolean {
  const role = roleOf(profile);
  return role === 'hub' || role === 'both';
}
