#!/usr/bin/env node
/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 *
 * AI8 Work 工作区快照工具（S5a）
 * =====================================================================
 * 解决什么问题
 * ---------------------------------------------------------------------
 * 服务端还没有 `/api/sync/*` 接口之前，换机要「从 0 开始」。这个脚本用最土但
 * 最可靠的方式先把这个坑填上：**导出成一个 JSON 文件，拷过去，再合并进去**。
 *
 * 但真正难的不是搬运，是「两台机器都已经有数据时，怎么合并且不丢」。
 * 所以决策逻辑一行都没有写在这里，全部来自
 * `packages/desktop/src/common/workspaceBundle/mergePlanCore.mjs`——
 * 和界面以后要用的完全是同一份代码，不是「另写一个脚本版」。
 *
 * 合并规则（三条铁律）
 * ---------------------------------------------------------------------
 * 1. 消息 append-only：只追加本地没有的消息 id，**绝不改写、绝不删除**。
 *    即使快照是旧的、甚至被手工改过，最坏结果也只是「多几条不该有的消息」，
 *    不会是「你的历史被覆盖」。
 * 2. 会话保留原 id：id 跨设备稳定，导入天然幂等，重复导入不会翻倍。
 * 3. 机器绑定字段不带走：`project_id` / `folder_id` 指向本机绝对路径，
 *    换机后是坏链，导出时清洗掉并在快照里留一条 `droppedFields` 记录。
 * 4. 元数据（name/model）只报告不覆盖：快照更旧还是更新，脚本无从判断谁的
 *    「改名」才是用户本意，交给以后的三态向导确认（§13.3）。
 *
 * 用法
 * ---------------------------------------------------------------------
 *   # 1) 在旧电脑导出（数据库路径一般能自动找到）
 *   node scripts/ai8/workspace-bundle.mjs export --user me@example.com --out ai8.json
 *
 *   # 2) 在新电脑先看一遍会发生什么（不写库）
 *   node scripts/ai8/workspace-bundle.mjs plan --in ai8.json
 *
 *   # 3) 确认没问题再真正合并
 *   node scripts/ai8/workspace-bundle.mjs import --in ai8.json --dry-run
 *   node scripts/ai8/workspace-bundle.mjs import --in ai8.json
 *
 *   node scripts/ai8/workspace-bundle.mjs inspect --in ai8.json
 *   node scripts/ai8/workspace-bundle.mjs --help
 *
 * 运行环境
 * ---------------------------------------------------------------------
 * 需要能读 SQLite 的 Node（≥22.5 自带 node:sqlite）或 Bun（bun:sqlite）。
 * 两者都没有时退回 `sqlite3` 命令行（macOS 自带、Linux 装 sqlite3 即可）。
 * 全程零 npm 依赖，服务器上扔一个文件就能跑。
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join, resolve, isAbsolute } from 'node:path';

import {
  BUNDLE_FORMAT,
  BUNDLE_VERSION,
  buildMergePlan,
  detectSituation,
  stripMachineBoundFields,
  validateBundle,
} from '../../packages/desktop/src/common/workspaceBundle/mergePlanCore.mjs';

const EXIT_OK = 0;
const EXIT_ERROR = 1;
const EXIT_USAGE = 2;

/** SQLite 单条语句的变量上限默认 999，留余量 */
const PARAM_CHUNK = 400;

const USAGE = `AI8 Work 工作区快照工具

用法:
  workspace-bundle.mjs <command> [options]

命令:
  export    导出本地工作区快照为 JSON 文件
  import    把快照合并进本地数据库（只增不改不删）
  plan      只计算合并计划并打印，不写库（等价于 import --dry-run）
  inspect   校验快照文件并打印摘要
  help      显示本帮助

通用选项:
  --db <path>       数据库文件路径（默认自动探测，也可用环境变量 AI8_DB）
  --driver <name>   SQLite 驱动：auto / node / bun / bs3 / cli（默认 auto，可用 AI8_DB_DRIVER）
  --user <value>    用户 id / username / email（只有一个真实用户时可省略）
  --json            以 JSON 输出结果（便于脚本消费）
  --quiet           只输出错误

export 选项:
  --out <path>      输出文件（默认 ./ai8-workspace-<user>-<时间>.json）
  --include-empty   一并导出没有任何消息的空会话
  --compact         输出不换行的 JSON（大库导出的文件更小）

import / plan 选项:
  --in <path>       输入快照文件（必填）
  --dry-run         只打印计划，不写库
  --force           跳过「AI8 Work 可能正在运行」的检查
  --refresh-meta    允许把会话名/model 更新为快照中的值（默认不动本地）

示例:
  node scripts/ai8/workspace-bundle.mjs export --out ai8.json
  node scripts/ai8/workspace-bundle.mjs plan --in ai8.json
  node scripts/ai8/workspace-bundle.mjs import --in ai8.json

退出码: 0 成功 / 1 出错 / 2 用法错误
`;

// ---------------------------------------------------------------------------
// 参数解析
// ---------------------------------------------------------------------------

/** @returns {{ command: string, flags: Record<string, string | boolean>, _: string[] }} */
function parseArgs(argv) {
  /** @type {Record<string, string | boolean>} */
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      flags.help = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
      continue;
    }
    positional.push(arg);
  }
  return { command: positional[0] ?? 'help', flags, _: positional.slice(1) };
}

function usageError(message) {
  const err = new Error(message);
  err.exitCode = EXIT_USAGE;
  err.showUsage = true;
  return err;
}

// ---------------------------------------------------------------------------
// 数据库路径探测
// ---------------------------------------------------------------------------

/**
 * Electron userData 目录候选项。桌面端历史上 productName 改过几次，
 * 所以这里列多个，谁存在用谁——探测失败时会把整张候选表打印出来。
 * @returns {string[]}
 */
function appDataDirs() {
  const home = homedir();
  const names = ['Ai8Work', 'AionUi', 'ai8-work', 'Ai8 Work'];
  const platform = process.platform;
  const bases = [];
  if (platform === 'darwin') {
    bases.push(join(home, 'Library', 'Application Support'));
  } else if (platform === 'win32') {
    if (process.env.APPDATA) bases.push(process.env.APPDATA);
    bases.push(join(home, 'AppData', 'Roaming'));
  } else {
    bases.push(process.env.XDG_CONFIG_HOME || join(home, '.config'));
    bases.push(join(home, '.local', 'share'));
  }
  const dirs = [];
  for (const base of bases) for (const name of names) dirs.push(join(base, name));
  return dirs;
}

/**
 * @param {Record<string, string | boolean>} flags
 * @returns {{ path: string, candidates: string[] }}
 */
function resolveDbPath(flags) {
  /** @type {string[]} */
  const candidates = [];
  if (typeof flags.db === 'string') {
    const p = isAbsolute(flags.db) ? flags.db : resolve(flags.db);
    return { path: p, candidates: [p] };
  }
  if (process.env.AI8_DB) candidates.push(resolve(process.env.AI8_DB));

  // 自建服务器的 data 目录（install.sh 默认 /opt/ai8-work/data）
  const dataDirs = [process.env.AI8_DATA_DIR, '/opt/ai8-work/data', '/var/lib/ai8-work/data'].filter(Boolean);
  for (const dataDir of dataDirs) {
    candidates.push(join(String(dataDir), 'aionui', 'aionui-backend.db'));
    candidates.push(join(String(dataDir), 'aionui-backend.db'));
  }
  for (const dir of appDataDirs()) {
    candidates.push(join(dir, 'aionui', 'aionui-backend.db'));
  }

  for (const candidate of candidates) {
    if (existsSync(candidate)) return { path: candidate, candidates };
  }
  throw new Error(
    ['找不到 AI8 Work 的数据库文件。', '已尝试以下路径：', ...candidates.map((c) => `  - ${c}`), '请用 --db <path> 指定。'].join('\n')
  );
}

// ---------------------------------------------------------------------------
// 数据库驱动：node:sqlite / bun:sqlite / better-sqlite3 / sqlite3 CLI
// ---------------------------------------------------------------------------

const require = createRequire(import.meta.url);

/**
 * sqlite3 命令行驱动用的字面量转义。这里不接受变量绑定，因为 CLI 没有
 * prepared statement；字符串只需把单引号翻倍（SQLite 里反斜杠不是转义符）。
 * @param {unknown} value
 */
function sqlLiteral(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
  const text = String(value);
  if (text.includes('\u0000')) throw new Error('SQL 字面量不支持 NUL 字节');
  return `'${text.replace(/'/g, "''")}'`;
}

/** @param {string} sql @param {unknown[]} params */
function interpolate(sql, params) {
  let i = 0;
  return sql.replace(/\?/g, () => {
    if (i >= params.length) throw new Error('占位符数量多于参数');
    return sqlLiteral(params[i++]);
  });
}

function chunk(list, size) {
  /** @type {any[][]} */
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/**
 * @typedef {Object} DbDriver
 * @property {(sql: string, params?: unknown[]) => any[]} all
 * @property {(sql: string, params?: unknown[]) => void} run
 * @property {(fn: () => void) => void} transaction
 * @property {() => void} close
 * @property {string} kind
 */

/**
 * 依次尝试四种后端，返回第一个可用的。
 * @param {string} path
 * @returns {DbDriver}
 */
function openDatabase(path, preferred = 'auto') {
  /**
   * 每种后端单独一个构造器，按顺序试；显式指定 `--driver` 时只试它，
   * 失败就直接报错而不是悄悄换一个——否则测试「sqlite3 兜底路径」会测了个寂寞。
   * @type {Array<[string, () => DbDriver]>}
   */
  const builders = [
    [
      'node',
      () => {
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(path);
        return {
          kind: 'node:sqlite',
          all: (sql, params = []) => db.prepare(sql).all(...params),
          run: (sql, params = []) => {
            db.prepare(sql).run(...params);
          },
          transaction: (fn) => {
            db.exec('BEGIN IMMEDIATE');
            try {
              fn();
              db.exec('COMMIT');
            } catch (err) {
              try {
                db.exec('ROLLBACK');
              } catch {
                /* 回滚失败不掩盖原始错误 */
              }
              throw err;
            }
          },
          close: () => db.close(),
        };
      },
    ],
    [
      'bun',
      () => {
        const { Database } = require('bun:sqlite');
        const db = new Database(path, { readwrite: true });
        return {
          kind: 'bun:sqlite',
          all: (sql, params = []) => db.query(sql).all(...params),
          run: (sql, params = []) => {
            db.query(sql).run(...params);
          },
          transaction: (fn) => db.transaction(fn)(),
          close: () => db.close(),
        };
      },
    ],
    [
      'bs3',
      () => {
        const Database = require('better-sqlite3');
        const db = new Database(path, { fileMustExist: true });
        return {
          kind: 'better-sqlite3',
          all: (sql, params = []) => db.prepare(sql).all(...params),
          run: (sql, params = []) => {
            db.prepare(sql).run(...params);
          },
          transaction: (fn) => db.transaction(fn)(),
          close: () => db.close(),
        };
      },
    ],
    [
      'cli',
      () => {
        execFileSync('sqlite3', ['-version'], { stdio: 'ignore' });
        return {
          kind: 'sqlite3-cli',
          all: (sql, params = []) => {
            const out = execFileSync('sqlite3', ['-json', path, interpolate(sql, params)], {
              encoding: 'utf8',
              maxBuffer: 512 * 1024 * 1024,
            });
            const text = out.trim();
            return text ? JSON.parse(text) : [];
          },
          run: (sql, params = []) => {
            execFileSync('sqlite3', ['-bail', path, interpolate(sql, params)], { encoding: 'utf8' });
          },
          transaction: (fn) => {
            // CLI 后端没有连接对象，事务退化为「逐条执行、失败即抛」。
            // 导入本身是纯追加且靠 INSERT OR IGNORE 幂等，中断后重跑是安全的。
            fn();
          },
          close: () => {},
        };
      },
    ],
  ];

  const allowed = builders.map(([name]) => name);
  if (preferred !== 'auto' && !allowed.includes(preferred)) {
    throw usageError(`未知的驱动名 "${preferred}"，可选：auto / ${allowed.join(' / ')}`);
  }

  /** @type {string[]} */
  const failures = [];
  for (const [name, build] of builders) {
    if (preferred !== 'auto' && preferred !== name) continue;
    try {
      return build();
    } catch (err) {
      failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
      if (preferred !== 'auto') throw new Error(`指定的驱动 "${name}" 不可用：${failures.join('; ')}`);
    }
  }
  throw new Error(
    `没有可用的 SQLite 驱动（${failures.join('; ')}）。\n需要 Node ≥ 22.5（自带 node:sqlite）、Bun，或系统里的 sqlite3 命令。`
  );
}

/**
 * 按 `--driver` / `AI8_DB_DRIVER` 选择驱动后打开数据库。
 * @param {Record<string, string | boolean>} flags
 * @param {string} dbPath
 */
function openDbForFlags(flags, dbPath) {
  const preferred = (typeof flags.driver === 'string' && flags.driver) || process.env.AI8_DB_DRIVER || 'auto';
  return openDatabase(dbPath, preferred);
}

// ---------------------------------------------------------------------------
// 用户解析
// ---------------------------------------------------------------------------

/**
 * 用户解析。
 *
 * 单机模式下所有数据都挂在 `system_default_user` 这个占位账号上，
 * 一旦登录过服务器又会多出真正的 `aionpro` 用户，所以「谁是真实用户」
 * 不能靠 id 前缀猜，而要看**谁名下真的挂着会话**：
 *   1. --user 明确指定 → 直接匹配
 *   2. 只有一个用户名下有会话 → 就是他
 *   3. 全库只有一个用户 → 就是他
 *   4. 其余情况 → 报错并列出「用户名 + 会话数」，让用户自己选
 *
 * @param {DbDriver} db
 * @param {string | boolean | undefined} wanted
 * @returns {{ id: string, username: string | null, email: string | null, user_type: string }}
 */
function resolveUser(db, wanted) {
  const users = db.all(
    `SELECT u.id, u.username, u.email, u.user_type,
            (SELECT COUNT(*) FROM conversations c WHERE c.user_id = u.id) AS conversation_count
       FROM users u`
  );
  if (users.length === 0) throw new Error('数据库里没有任何用户，请先启动一次 AI8 Work 完成初始化。');

  const describe = (u) =>
    `  - ${u.id}${u.username ? ` (${u.username})` : ''}${u.email ? ` <${u.email}>` : ''}  ${u.conversation_count} 个会话`;

  if (typeof wanted === 'string' && wanted) {
    const hit = users.find((u) => u.id === wanted || u.username === wanted || u.email === wanted);
    if (!hit) throw new Error(`找不到用户 "${wanted}"。库里的用户：\n${users.map(describe).join('\n')}`);
    return hit;
  }

  const withData = users.filter((u) => Number(u.conversation_count) > 0);
  if (withData.length === 1) return withData[0];
  if (users.length === 1) return users[0];
  throw new Error(`库里有多个用户，请用 --user 指定：\n${users.map(describe).join('\n')}`);
}

// ---------------------------------------------------------------------------
// export
// ---------------------------------------------------------------------------

/**
 * @param {DbDriver} db
 * @param {{ id: string }} user
 * @param {{ includeEmpty?: boolean }} options
 */
function readWorkspace(db, user, options = {}) {
  const rows = db.all(
    `SELECT * FROM conversations WHERE user_id = ? ORDER BY created_at ASC`,
    [user.id]
  );

  /** @type {string[]} */
  const droppedFields = [];
  /** @type {Map<string, any[]>} */
  const messagesByConversation = new Map();
  for (const c of rows) messagesByConversation.set(c.id, []);

  const ids = rows.map((c) => c.id);
  for (const group of chunk(ids, PARAM_CHUNK)) {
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

  const conversations = [];
  for (const original of rows) {
    // 铁律 3：机器绑定字段不进快照。用共享函数做，保证和界面上的判断一致。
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

function defaultOutPath(user) {
  const label = String(user.username || user.id).replace(/[^\w.-]+/g, '_').slice(0, 40) || 'workspace';
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
  return resolve(`ai8-workspace-${label}-${stamp}.json`);
}

async function cmdExport(flags) {
  const { path: dbPath } = resolveDbPath(flags);
  const db = openDbForFlags(flags, dbPath);
  try {
    const user = resolveUser(db, flags.user);
    const { conversations, droppedFields } = readWorkspace(db, user, { includeEmpty: Boolean(flags['include-empty']) });
    const totalMessages = conversations.reduce((sum, c) => sum + c.messages.length, 0);

    /** @type {any} */
    const bundle = {
      format: BUNDLE_FORMAT,
      version: BUNDLE_VERSION,
      exportedAt: new Date().toISOString(),
      source: { app: 'ai8-work', dataDir: dbPath, user: { id: user.id, username: user.username } },
      conversations,
    };
    if (droppedFields.length > 0) bundle.droppedFields = droppedFields;

    const out = typeof flags.out === 'string' ? resolve(flags.out) : defaultOutPath(user);
    writeFileSync(out, JSON.stringify(bundle, null, flags.compact ? 0 : 2) + '\n', 'utf8');

    if (flags.json) {
      console.log(JSON.stringify({ ok: true, out, db: dbPath, user: user.id, conversations: conversations.length, messages: totalMessages, droppedFields }, null, 2));
    } else if (!flags.quiet) {
      console.log(`数据库  ${dbPath}  (${db.kind})`);
      console.log(`用户    ${user.id}${user.username ? ` (${user.username})` : ''}`);
      console.log(`已导出  ${conversations.length} 个会话 / ${totalMessages} 条消息`);
      if (droppedFields.length > 0) console.log(`已清洗  ${droppedFields.join(', ')}（本机路径不跨设备）`);
      console.log(`文件    ${out}`);
      console.log('');
      console.log('下一步：把文件拷到另一台电脑，先跑 plan 看一眼，再 run import。');
    }
    return EXIT_OK;
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// import / plan
// ---------------------------------------------------------------------------

/** @param {Record<string, string | boolean>} flags */
function readBundleFile(flags) {
  if (typeof flags.in !== 'string' || !flags.in) throw usageError('缺少 --in <path>');
  const file = resolve(flags.in);
  if (!existsSync(file)) throw new Error(`找不到快照文件：${file}`);
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`快照文件不是合法 JSON：${err instanceof Error ? err.message : String(err)}`);
  }
  const result = validateBundle(raw);
  if (!result.ok) throw new Error(`快照校验失败：${result.reason}（拒绝写入，避免弄坏数据库）`);
  return { bundle: result.bundle, file };
}

/**
 * 读取本地索引（会话元信息 + 已有消息 id），供纯函数决策使用。
 * @param {DbDriver} db
 * @param {string} userId
 * @param {string[]} incomingConversationIds
 */
function readLocalIndex(db, userId, incomingConversationIds) {
  const conversations = {};
  for (const row of db.all('SELECT id, name, updated_at, model FROM conversations WHERE user_id = ?', [userId])) {
    conversations[row.id] = { name: row.name, updated_at: row.updated_at, model: row.model ?? null };
  }

  /** @type {Record<string, Set<string>>} */
  const messages = {};
  for (const group of chunk(incomingConversationIds, PARAM_CHUNK)) {
    if (group.length === 0) continue;
    const placeholders = group.map(() => '?').join(',');
    const rows = db.all(`SELECT conversation_id, id FROM messages WHERE conversation_id IN (${placeholders})`, group);
    for (const row of rows) {
      if (!messages[row.conversation_id]) messages[row.conversation_id] = new Set();
      messages[row.conversation_id].add(row.id);
    }
  }
  return { conversations, messages };
}

function printPlan(plan, situation) {
  const label = {
    'import-local': '目标端为空 → 直接导入',
    'pull-all': '本地为空 → 纯拉取',
    merge: '两端都有数据 → 合并（只追加）',
    nothing: '两端都为空 → 无事可做',
  }[situation];
  console.log(`情况    ${label}`);
  console.log(
    `计划    新增 ${plan.conversationsToInsert} 个会话，追加 ${plan.messagesToAppend} 条消息，已存在 ${plan.identical} 个，快照共 ${plan.totalConversations} 个会话 / ${plan.totalIncomingMessages} 条消息`
  );

  const inserts = plan.plans.filter((p) => p.action === 'insert');
  if (inserts.length > 0) {
    console.log('');
    console.log('新增会话：');
    for (const p of inserts.slice(0, 20)) console.log(`  + ${p.conversationId}  (${p.messagesToAppend.length} 条消息)`);
    if (inserts.length > 20) console.log(`  ... 另有 ${inserts.length - 20} 个`);
  }

  const appends = plan.plans.filter((p) => p.action !== 'insert' && p.messagesToAppend.length > 0);
  if (appends.length > 0) {
    console.log('');
    console.log('追加上下文：');
    for (const p of appends.slice(0, 20)) console.log(`  ~ ${p.conversationId}  +${p.messagesToAppend.length} 条，原有 ${p.metadataDiffs.length ? '元数据有差异' : '元数据一致'}`);
    if (appends.length > 20) console.log(`  ... 另有 ${appends.length - 20} 个`);
  }

  const metaOnly = plan.plans.filter((p) => p.action === 'identical' && p.metadataDiffs.length > 0);
  if (metaOnly.length > 0) {
    console.log('');
    console.log(`提示    有 ${metaOnly.length} 个会话消息已一致但元数据不同（默认不覆盖，加 --refresh-meta 才更新名称/model）`);
  }
}

/**
 * 正在运行的 AI8 Work 会持有 WAL，边跑边写库不靠谱。
 * 用「-wal 文件存在且非空」作为启发式判断，误报时 --force 可跳过。
 */
function assertDbIdle(dbPath, flags) {
  if (flags.force) return;
  const wal = `${dbPath}-wal`;
  if (!existsSync(wal)) return;
  let size = 0;
  try {
    size = statSync(wal).size;
  } catch {
    return;
  }
  if (size === 0) return;
  throw new Error(
    [
      '检测到数据库仍在被写入（-wal 文件非空），AI8 Work 很可能正在运行。',
      '请先完全退出 AI8 Work 再执行导入，避免和主进程抢锁。',
      '确认无风险时可用 --force 跳过此检查。',
    ].join('\n')
  );
}

async function cmdImport(flags, { dryRun = false } = {}) {
  const { bundle, file } = readBundleFile(flags);
  const { path: dbPath } = resolveDbPath(flags);
  if (!dryRun) assertDbIdle(dbPath, flags);

  const db = openDbForFlags(flags, dbPath);
  try {
    const user = resolveUser(db, flags.user);
    const localCountRows = db.all('SELECT COUNT(*) AS n FROM conversations WHERE user_id = ?', [user.id]);
    const localCount = Number(localCountRows[0]?.n ?? 0);
    const situation = detectSituation(localCount, bundle.conversations.length);
    const index = readLocalIndex(db, user.id, bundle.conversations.map((c) => c.id));
    const plan = buildMergePlan(bundle, index);

    if (dryRun) {
      if (flags.json) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              dryRun: true,
              db: dbPath,
              user: user.id,
              file,
              situation,
              plan: {
                ...plan,
                plans: plan.plans.filter((p) => p.action !== 'identical' || p.metadataDiffs.length > 0),
              },
            },
            null,
            2
          )
        );
      } else {
        console.log(`数据库  ${dbPath}  (${db.kind})`);
        console.log(`用户    ${user.id}${user.username ? ` (${user.username})` : ''}`);
        console.log(`快照    ${file}`);
        console.log('');
        printPlan(plan, situation);
        console.log('');
        console.log('这只是预览，没有写入任何数据。');
      }
      return EXIT_OK;
    }

    if (plan.messagesToAppend === 0 && plan.conversationsToInsert === 0) {
      if (flags.json) {
        console.log(JSON.stringify({ ok: true, db: dbPath, user: user.id, situation, insertedConversations: 0, insertedMessages: 0 }, null, 2));
      } else if (!flags.quiet) {
        console.log('没有需要导入的内容，数据库已是最新。');
      }
      return EXIT_OK;
    }

    const appendByConversation = new Map(plan.plans.map((p) => [p.conversationId, p.messagesToAppend]));
    const insertIds = new Set(plan.plans.filter((p) => p.action === 'insert').map((p) => p.conversationId));
    const refreshMeta = Boolean(flags['refresh-meta']);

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
              user.id,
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
            user.id,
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
          // 只让 updated_at 前进，不回退：会话列表排序才对。
          db.run('UPDATE conversations SET updated_at = MAX(updated_at, ?) WHERE id = ? AND user_id = ?', [
            conv.updated_at ?? conv.created_at,
            conv.id,
            user.id,
          ]);
        }
      }
    });

    if (flags.json) {
      console.log(JSON.stringify({ ok: true, db: dbPath, user: user.id, situation, insertedConversations, insertedMessages }, null, 2));
    } else if (!flags.quiet) {
      console.log(`已导入  ${insertedConversations} 个会话 / ${insertedMessages} 条消息`);
      console.log(`未改动  本地已有的消息一条都没动（append-only）`);
      console.log('');
      console.log('重新打开 AI8 Work 即可看到。建议重启后先抽查一个会话的首尾消息。');
    }
    return EXIT_OK;
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// inspect
// ---------------------------------------------------------------------------

async function cmdInspect(flags) {
  const { bundle, file } = readBundleFile(flags);
  const conversations = bundle.conversations;
  const totalMessages = conversations.reduce((sum, c) => sum + c.messages.length, 0);
  const first = conversations.reduce((min, c) => Math.min(min, c.messages[0]?.created_at ?? c.created_at), Number.MAX_SAFE_INTEGER);
  const last = conversations.reduce((max, c) => Math.max(max, c.messages[c.messages.length - 1]?.created_at ?? c.updated_at), 0);
  const fmt = (ms) => (Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString().replace('T', ' ').slice(0, 19) : '-');

  if (flags.json) {
    console.log(JSON.stringify({ ok: true, file, format: bundle.format, version: bundle.version, exportedAt: bundle.exportedAt, source: bundle.source, conversations: conversations.length, messages: totalMessages, firstAt: fmt(first), lastAt: fmt(last), droppedFields: bundle.droppedFields ?? [] }, null, 2));
    return EXIT_OK;
  }
  console.log(`文件    ${file}`);
  console.log(`格式    ${bundle.format} v${bundle.version}`);
  console.log(`导出    ${bundle.exportedAt ?? '-'}`);
  if (bundle.source?.user) console.log(`来源    用户 ${bundle.source.user.id}${bundle.source.user.username ? ` (${bundle.source.user.username})` : ''}`);
  console.log(`内容    ${conversations.length} 个会话 / ${totalMessages} 条消息`);
  console.log(`时间    ${fmt(first)} → ${fmt(last)}`);
  if (bundle.droppedFields?.length) console.log(`已清洗  ${bundle.droppedFields.join(', ')}`);
  return EXIT_OK;
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (flags.help || command === 'help') {
    console.log(USAGE);
    return EXIT_OK;
  }
  switch (command) {
    case 'export':
      return cmdExport(flags);
    case 'import':
      return cmdImport(flags, { dryRun: Boolean(flags['dry-run']) });
    case 'plan':
      return cmdImport(flags, { dryRun: true });
    case 'inspect':
      return cmdInspect(flags);
    default:
      throw usageError(`未知命令：${command}`);
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    const code = err && typeof err === 'object' && 'exitCode' in err ? Number(err.exitCode) : EXIT_ERROR;
    console.error(`错误：${err instanceof Error ? err.message : String(err)}`);
    if (err && typeof err === 'object' && 'showUsage' in err && err.showUsage) console.error(`\n${USAGE}`);
    process.exit(code || EXIT_ERROR);
  }
);
