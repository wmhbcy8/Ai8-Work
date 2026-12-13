/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 *
 * 工作区快照（Workspace Bundle）——合并决策的纯逻辑层。
 *
 * 背景：服务端目前没有 import/export API，因此跨设备迁移先走「导出文件 → 另一台导入」。
 * 但真正难的不是搬运，而是**两端都有数据时怎么合并且不丢**。
 * 本模块只做决策，不碰数据库、不碰文件系统，便于穷举测试。
 *
 * 为什么是 .mjs 而不是 .ts：
 * 同一份逻辑要同时被渲染进程（TS，经 vite 打包）和运维脚本
 * （`node scripts/ai8/workspace-bundle.mjs`，裸 Node/Bun，无构建步骤）使用。
 * 放在 .mjs 里只写一遍，两边都 import，避免「脚本里的实现和界面上的实现悄悄分叉」。
 * 类型用 JSDoc 表达，tsc 依然能推导，`mergePlan.ts` 负责给它套一层 TS 类型。
 *
 * 三条铁律：
 * 1. 消息 append-only：只追加本地没有的消息 id，绝不改写或删除已有消息。
 * 2. 会话保留原 id：id 跨设备稳定，天然幂等，重复导入不会产生重复会话。
 * 3. 机器绑定字段不进快照：project_id / folder_id 指向本机目录，导入时置空，
 *    否则换机后就是坏链（见 cloud-architecture.md §13.4）。
 */

/**
 * @typedef {Object} BundleMessage
 * @property {string} id
 * @property {string} conversation_id
 * @property {string} type
 * @property {string} content
 * @property {number} created_at
 */

/**
 * @typedef {Object} BundleConversation
 * @property {string} id
 * @property {string} name
 * @property {string} type
 * @property {number} created_at
 * @property {number} updated_at
 * @property {string} [extra]
 * @property {string} [model]
 * @property {string} [status]
 * @property {string} [source]
 * @property {number} [pinned]
 * @property {BundleMessage[]} messages
 */

/**
 * @typedef {Object} WorkspaceBundle
 * @property {'ai8-workspace-bundle'} format
 * @property {1} version
 * @property {string} exportedAt
 * @property {{ app?: string, dataDir?: string, user?: { id: string, username?: string | null } }} [source]
 * @property {string[]} [droppedFields] 机器绑定字段的清洗记录，导入时提示用户
 * @property {BundleConversation[]} conversations
 */

/**
 * @typedef {'insert' | 'append-messages' | 'identical' | 'merge-metadata'} MergeAction
 */

/**
 * @typedef {Object} MetadataDiff
 * @property {'name' | 'updated_at' | 'model'} field
 * @property {unknown} local
 * @property {unknown} incoming
 */

/**
 * @typedef {Object} ConversationPlan
 * @property {string} conversationId
 * @property {MergeAction} action
 * @property {BundleMessage[]} messagesToAppend 需要追加的消息（已按 created_at 升序）
 * @property {MetadataDiff[]} metadataDiffs 元数据差异，供用户确认（不自动覆盖本地）
 */

/**
 * @typedef {Object} LocalConversationIndex
 * @property {Record<string, Set<string> | string[]>} messages 会话 id → 已有消息 id 集合
 * @property {Record<string, { name?: string, updated_at?: number, model?: string | null } | undefined>} conversations
 */

/**
 * @typedef {Object} MergePlan
 * @property {number} totalConversations
 * @property {number} totalIncomingMessages
 * @property {number} conversationsToInsert
 * @property {number} messagesToAppend
 * @property {number} identical
 * @property {ConversationPlan[]} plans
 */

/**
 * @typedef {'import-local' | 'pull-all' | 'merge' | 'nothing'} SyncSituation
 */

export const BUNDLE_FORMAT = 'ai8-workspace-bundle';
export const BUNDLE_VERSION = 1;

/**
 * 机器绑定字段：指向「这台机器上的绝对路径」，跨设备毫无意义。
 * 单独导出成常量，方便在导出与导入两侧都断言，避免以后有人「顺手加回来」。
 */
export const MACHINE_BOUND_FIELDS = ['project_id', 'folder_id'];

/**
 * @param {LocalConversationIndex} index
 * @param {string} conversationId
 * @param {string} messageId
 * @returns {boolean}
 */
function hasMessage(index, conversationId, messageId) {
  const set = index.messages[conversationId];
  if (!set) return false;
  return set instanceof Set ? set.has(messageId) : set.includes(messageId);
}

/**
 * 为单个会话生成决策。
 * 纯函数：同样的输入永远得到同样的输出，便于在真库上重放验证。
 *
 * @param {BundleConversation} incoming
 * @param {LocalConversationIndex} index
 * @returns {ConversationPlan}
 */
export function planConversation(incoming, index) {
  const localConversation = index.conversations[incoming.id];
  const incomingMessages = Array.isArray(incoming.messages) ? incoming.messages : [];

  // 追加的消息：按 id 去重，再按 created_at、id 稳定排序（同毫秒并发时靠 id 定序）
  const messagesToAppend = incomingMessages
    .filter((m) => !hasMessage(index, incoming.id, m.id))
    .sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  /** @type {MetadataDiff[]} */
  const metadataDiffs = [];
  if (localConversation) {
    if (typeof localConversation.name === 'string' && localConversation.name !== incoming.name) {
      metadataDiffs.push({ field: 'name', local: localConversation.name, incoming: incoming.name });
    }
    if (typeof localConversation.updated_at === 'number' && incoming.updated_at > localConversation.updated_at) {
      metadataDiffs.push({ field: 'updated_at', local: localConversation.updated_at, incoming: incoming.updated_at });
    }
    if ((localConversation.model ?? null) !== (incoming.model ?? null)) {
      metadataDiffs.push({ field: 'model', local: localConversation.model ?? null, incoming: incoming.model ?? null });
    }
  }

  /** @type {MergeAction} */
  let action;
  if (!localConversation) {
    action = 'insert';
  } else if (messagesToAppend.length === 0) {
    action = 'identical';
  } else {
    action = metadataDiffs.length > 0 ? 'merge-metadata' : 'append-messages';
  }

  return { conversationId: incoming.id, action, messagesToAppend, metadataDiffs };
}

/**
 * @param {WorkspaceBundle} bundle
 * @param {LocalConversationIndex} index
 * @returns {MergePlan}
 */
export function buildMergePlan(bundle, index) {
  const conversations = Array.isArray(bundle.conversations) ? bundle.conversations : [];
  const plans = conversations.map((c) => planConversation(c, index));

  return {
    totalConversations: conversations.length,
    totalIncomingMessages: conversations.reduce(
      (sum, c) => sum + (Array.isArray(c.messages) ? c.messages.length : 0),
      0
    ),
    conversationsToInsert: plans.filter((p) => p.action === 'insert').length,
    messagesToAppend: plans.reduce((sum, p) => sum + p.messagesToAppend.length, 0),
    identical: plans.filter((p) => p.action === 'identical').length,
    plans,
  };
}

/**
 * 三态探测（对应 cloud-architecture.md §13.3 的 A/B/C）：
 * - `import-local`：云端（或目标端）为空，应把本地导入过去
 * - `pull-all`    ：本地为空，纯拉取
 * - `merge`       ：两端都有数据，必须走合并
 *
 * @param {number} localConversations
 * @param {number} incomingConversations
 * @returns {SyncSituation}
 */
export function detectSituation(localConversations, incomingConversations) {
  if (localConversations === 0 && incomingConversations === 0) return 'nothing';
  if (incomingConversations === 0) return 'import-local';
  if (localConversations === 0) return 'pull-all';
  return 'merge';
}

/**
 * 快照结构校验：宁可拒绝，也不要把半截数据写进用户的库。
 *
 * @param {unknown} raw
 * @returns {{ ok: true, bundle: WorkspaceBundle } | { ok: false, reason: string }}
 */
export function validateBundle(raw) {
  if (!raw || typeof raw !== 'object') return { ok: false, reason: 'not-an-object' };
  /** @type {Partial<WorkspaceBundle>} */
  const b = /** @type {any} */ (raw);

  if (b.format !== BUNDLE_FORMAT) return { ok: false, reason: 'bad-format' };
  if (b.version !== BUNDLE_VERSION) return { ok: false, reason: 'unsupported-version' };
  if (!Array.isArray(b.conversations)) return { ok: false, reason: 'no-conversations' };

  for (const c of b.conversations) {
    if (!c || typeof c !== 'object') return { ok: false, reason: 'bad-conversation' };
    if (typeof c.id !== 'string' || !c.id) return { ok: false, reason: 'bad-conversation-id' };
    if (typeof c.name !== 'string') return { ok: false, reason: 'bad-conversation-name' };
    if (!Array.isArray(c.messages)) return { ok: false, reason: 'bad-messages' };
    for (const m of c.messages) {
      if (!m || typeof m.id !== 'string' || !m.id) return { ok: false, reason: 'bad-message-id' };
      if (typeof m.created_at !== 'number') return { ok: false, reason: 'bad-message-created-at' };
      if (typeof m.content !== 'string') return { ok: false, reason: 'bad-message-content' };
    }
  }
  return { ok: true, bundle: /** @type {WorkspaceBundle} */ (b) };
}

/**
 * 机器绑定字段清洗：快照里不保留 project/folder 归属。
 *
 * @template {Record<string, unknown>} T
 * @param {T} row
 * @returns {Omit<T, 'project_id' | 'folder_id'>}
 */
export function stripMachineBoundFields(row) {
  /** @type {any} */
  const copy = { ...row };
  for (const field of MACHINE_BOUND_FIELDS) delete copy[field];
  return copy;
}
