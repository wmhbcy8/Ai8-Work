/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 *
 * 工作区快照的读写层（数据库那一半）。
 *
 * 分工：
 *   mergePlanCore.mjs  —— 纯决策，不碰数据库（可穷举测试）
 *   bundleIO.mjs       —— 本文件：把决策落到真实 SQLite 上
 *   sqliteDriver.mjs   —— 用哪个驱动打开 SQLite
 *
 * 为什么决策和落地要分开：S5b 的界面向导、S5a 的 CLI、以后的服务端导入
 * 共用同一套决策；但「怎么把计划写进库」必须具备同一个安全性质，
 * 所以也只能有一份实现。
 *
 * 本文件有 node 依赖（sqliteDriver 里的 child_process），只能主进程 / 脚本用。
 */

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { buildMergePlan, stripMachineBoundFields } from './mergePlanCore.mjs';

/** SQLite 单条语句变量上限默认 999，留余量 */
export const PARAM_CHUNK = 400;

/**
 * @template T
 * @param {T[]} list
 * @param {number} size
 * @returns {T[][]}
 */
export function chunk(list, size) {
  /** @type {T[][]} */
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/**
 * 在给定 data 目录下找 aioncore 的 SQLite 文件。
 * 自托管（--data-dir）和桌面端（Electron userData）都是同一个布局：
 * `<dataDir>/aionui/aionui-backend.db`，早期版本可能少一层。
 *
 * @param {string} dataDir
 * @returns {string | null}
 */
export function findWorkspaceDb(dataDir) {
  if (!dataDir) return null;
  const direct = [join(dataDir, 'aionui', 'aionui-backend.db'), join(dataDir, 'aionui-backend.db')];
  for (const candidate of direct) {
    if (existsSync(candidate)) return candidate;
  }
  // 兜底：aionui 子目录里任何 .db（文件名变过也能找到），优先名字像后端的
  const nested = join(dataDir, 'aionui');
  if (existsSync(nested)) {
    try {
      const dbs = readdirSync(nested).filter((name) => name.endsWith('.db'));
      if (dbs.length > 0) {
        const preferred = dbs.find((name) => name.includes('backend')) ?? dbs[0];
        return join(nested, preferred);
      }
    } catch {
      /* 读不了就当没有 */
    }
  }
  return null;
}

/**
 * 用户解析。
 *
 * 单机模式下所有数据都挂在 `system_default_user` 这个占位账号上，登录过服务器
 * 之后又会多出真正的 `aionpro` 用户，所以「谁是真实用户」不能靠 id 前缀猜，
 * 而要看**谁名下真的挂着会话**：
 *   1. 明确指定 → 直接匹配 id / username / email
 *   2. 只有一个用户名下有会话 → 就是他
 *   3. 全库只有一个用户 → 就是他
 *   4. 其余 → 报错并列出「用户名 + 会话数」，让人自己选
 *
 * @param {import('./sqliteDriver.mjs').DbDriver} db
 * @param {string} [wanted]
 * @returns {{ id: string, username: string | null, email: string | null, user_type: string, conversation_count?: number }}
 */
export function resolveWorkspaceUser(db, wanted) {
  const users = db.all(
    `SELECT u.id, u.username, u.email, u.user_type,
            (SELECT COUNT(*) FROM conversations c WHERE c.user_id = u.id) AS conversation_count
       FROM users u`
  );
  if (users.length === 0) throw new Error('数据库里没有任何用户，请先启动一次 AI8 Work 完成初始化。');

  const describe = (u) =>
    `  - ${u.id}${u.username ? ` (${u.username})` : ''}${u.email ? ` <${u.email}>` : ''}  ${u.conversation_count} 个会话`;

  if (wanted) {
    const hit = users.find((u) => u.id === wanted || u.username === wanted || u.email === wanted);
    if (!hit) throw new Error(`找不到用户 "${wanted}"。库里的用户：\n${users.map(describe).join('\n')}`);
    return hit;
  }

  const withData = users.filter((u) => Number(u.conversation_count) > 0);
  if (withData.length === 1) return withData[0];
  if (users.length === 1) return users[0];
  throw new Error(`库里有多个用户，请指定用户（--user <id|username|email>）：\n${users.map(describe).join('\n')}`);
}

/**
 * @param {import('./sqliteDriver.mjs').DbDriver} db
 * @param {string} userId
 */
export function countUserConversations(db, userId) {
  const rows = db.all('SELECT COUNT(*) AS n FROM conversations WHERE user_id = ?', [userId]);
  return Number(rows[0]?.n ?? 0);
}

/**
 * 读出一个用户的全部会话与消息，产出快照结构。
 *
 * 铁律 3 在这里落地：`stripMachineBoundFields` 把 project_id / folder_id 摘掉，
 * 同时记录到底摘了什么，导入端可以据此提示用户「归属关系没跟过来」。
 *
 * @param {import('./sqliteDriver.mjs').DbDriver} db
 * @param {{ id: string }} user
 * @param {{ includeEmpty?: boolean }} [options]
 */
export function readWorkspace(db, user, options = {}) {
  const rows = db.all('SELECT * FROM conversations WHERE user_id = ? ORDER BY created_at ASC', [user.id]);

  /** @type {string[]} */
  const droppedFields = [];
  /** @type {Map<string, any[]>} */
  const messagesByConversation = new Map();
  for (const c of rows) messagesByConversation.set(c.id, []);

  for (const group of chunk(
    rows.map((c) => c.id),
    PARAM_CHUNK
  )) {
    if (group.length === 0) continue;
    const placeholders = group.map(() => '?').join(',');
    const messages = db.all(
      `SELECT id, conversation_id, msg_id, type, content, position, status, hidden, created_at, backend_turn_id
         FROM messages
        WHERE conversation_id IN (${placeholders})
        ORDER BY created_at ASC, id ASC`,
      group
    );
    for (const m of messages) messagesByConversation.get(m.conversation_id)?.push(m);
  }

  /** @type {any[]} */
  const conversations = [];
  for (const original of rows) {
    const row = stripMachineBoundFields(/** @type {Record<string, any>} */ (original));
    for (const field of ['project_id', 'folder_id']) {
      if (original[field] !== null && original[field] !== undefined && !droppedFields.includes(field)) {
        droppedFields.push(field);
      }
    }
    const messages = messagesByConversation.get(row.id) ?? [];
    if (messages.length === 0 && !options.includeEmpty) continue;

    conversations.push({
      id: row.id,
      name: row.name,
      type: row.type,
      created_at: row.created_at,
      updated_at: row.updated_at,
      extra: row.extra ?? '{}',
      model: row.model ?? null,
      status: row.status,
      source: row.source ?? null,
      pinned: row.pinned ?? 0,
      messages: messages.map((m) => ({
        id: m.id,
        conversation_id: m.conversation_id,
        msg_id: m.msg_id ?? null,
        type: m.type,
        content: m.content ?? '{}',
        position: m.position ?? null,
        status: m.status ?? null,
        hidden: m.hidden ?? 0,
        created_at: m.created_at,
        backend_turn_id: m.backend_turn_id ?? null,
      })),
    });
  }

  return { conversations, droppedFields };
}

/**
 * 读本地索引（会话元信息 + 已有消息 id），喂给纯函数 buildMergePlan。
 *
 * 只查快照里出现过的会话，避免为了几十个会话把几十万条消息 id 全拉进内存。
 *
 * @param {import('./sqliteDriver.mjs').DbDriver} db
 * @param {string} userId
 * @param {string[]} incomingConversationIds
 * @returns {import('./mergePlanCore.mjs').LocalConversationIndex}
 */
export function readLocalIndex(db, userId, incomingConversationIds) {
  /** @type {Record<string, any>} */
  const conversations = {};
  for (const row of db.all('SELECT id, name, updated_at, model FROM conversations WHERE user_id = ?', [userId])) {
    conversations[row.id] = { name: row.name, updated_at: row.updated_at, model: row.model ?? null };
  }

  /** @type {Record<string, Set<string>>} */
  const messages = {};
  for (const group of chunk(incomingConversationIds, PARAM_CHUNK)) {
    if (group.length === 0) continue;
    const placeholders = group.map(() => '?').join(',');
    for (const row of db.all(
      `SELECT conversation_id, id FROM messages WHERE conversation_id IN (${placeholders})`,
      group
    )) {
      if (!messages[row.conversation_id]) messages[row.conversation_id] = new Set();
      messages[row.conversation_id].add(row.id);
    }
  }
  return { conversations, messages };
}

/**
 * 把合并计划写进数据库。**纯追加**：函数里没有一条 DELETE，
 * 唯一的 UPDATE 是 `updated_at = MAX(...)`（只进不退）与显式开启的 refreshMeta。
 *
 * @param {import('./sqliteDriver.mjs').DbDriver} db
 * @param {{
 *   bundle: import('./mergePlanCore.mjs').WorkspaceBundle,
 *   plan: import('./mergePlanCore.mjs').MergePlan,
 *   userId: string,
 *   refreshMeta?: boolean,
 * }} options
 * @returns {{ insertedConversations: number, insertedMessages: number }}
 */
export function applyMergePlan(db, { bundle, plan, userId, refreshMeta = false }) {
  const appendByConversation = new Map(plan.plans.map((p) => [p.conversationId, p.messagesToAppend]));
  const insertIds = new Set(plan.plans.filter((p) => p.action === 'insert').map((p) => p.conversationId));

  let insertedConversations = 0;
  let insertedMessages = 0;

  db.transaction(() => {
    for (const conv of bundle.conversations) {
      const messages = appendByConversation.get(conv.id) ?? [];
      const isNew = insertIds.has(conv.id);

      if (isNew) {
        db.run(
          `INSERT OR IGNORE INTO conversations
             (id, user_id, name, type, extra, model, status, source, pinned, created_at, updated_at, project_id, folder_id)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,NULL,NULL)`,
          [
            conv.id,
            userId,
            conv.name || '未命名会话',
            conv.type || 'aionrs',
            conv.extra || '{}',
            conv.model ?? null,
            conv.status || 'finished',
            conv.source ?? null,
            conv.pinned ? 1 : 0,
            conv.created_at,
            conv.updated_at ?? conv.created_at,
          ]
        );
        insertedConversations++;
      } else if (refreshMeta) {
        db.run('UPDATE conversations SET name = ?, model = ? WHERE id = ? AND user_id = ?', [
          conv.name || '未命名会话',
          conv.model ?? null,
          conv.id,
          userId,
        ]);
      }

      for (const m of messages) {
        db.run(
          `INSERT OR IGNORE INTO messages
             (id, conversation_id, msg_id, type, content, position, status, hidden, created_at, backend_turn_id)
           VALUES (?,?,?,?,?,?,?,?,?,?)`,
          [
            m.id,
            conv.id,
            m.msg_id ?? null,
            m.type || 'text',
            m.content ?? '{}',
            m.position ?? 'left',
            m.status ?? 'finish',
            m.hidden ? 1 : 0,
            m.created_at,
            m.backend_turn_id ?? null,
          ]
        );
        insertedMessages++;
      }

      if (!isNew && messages.length > 0) {
        // 只让 updated_at 前进，不回退：会话列表排序才对
        db.run('UPDATE conversations SET updated_at = MAX(updated_at, ?) WHERE id = ? AND user_id = ?', [
          conv.updated_at ?? conv.created_at,
          conv.id,
          userId,
        ]);
      }
    }
  });

  return { insertedConversations, insertedMessages };
}

/**
 * 计算「把 bundle 合并进这个库」的计划。读路径，不写库。
 *
 * @param {import('./sqliteDriver.mjs').DbDriver} db
 * @param {import('./mergePlanCore.mjs').WorkspaceBundle} bundle
 * @param {{ user?: string }} [options]
 */
export function planMerge(db, bundle, options = {}) {
  const user = resolveWorkspaceUser(db, options.user);
  const localConversations = countUserConversations(db, user.id);
  const index = readLocalIndex(
    db,
    user.id,
    bundle.conversations.map((c) => c.id)
  );
  return { user, localConversations, plan: buildMergePlan(bundle, index) };
}
