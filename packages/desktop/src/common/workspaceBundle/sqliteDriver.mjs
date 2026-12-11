/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 *
 * SQLite 访问层——「有什么用什么」。
 *
 * 为什么需要这一层：同一个数据库要被三种运行环境打开
 *   1. 桌面端主进程（Electron 的 Node 22，自带 node:sqlite）
 *   2. 运维脚本（裸 Node ≥22.5 / Bun，无 npm 依赖）
 *   3. 用户机器上什么都没有时（只剩 sqlite3 命令）
 * 如果各写一份，转义、事务、幂等这些细节迟早会分叉。所以只在这里写一遍。
 *
 * 四个后端按顺序尝试：node:sqlite → bun:sqlite → better-sqlite3 → sqlite3 命令行。
 * 前三个都是 prepared statement（参数化，天然防注入）；
 * 最后一个没有参数绑定，只能拼字符串，因此单独实现了 `sqlLiteral` 做转义
 * （SQLite 里字符串只靠单引号翻倍转义，反斜杠不是转义符）。
 *
 * 注意：本文件有 node 依赖（child_process），**只能**在主进程 / 脚本里用，
 * 渲染进程请只引用 mergePlanCore.mjs。
 */

import { execFileSync } from 'node:child_process';

/**
 * 取一个 require 函数。
 *
 * 主进程 / CJS 里全局 require 直接可用；纯 ESM（脚本、Bun）里没有 require，
 * 由调用方通过 options.require 传进来（它自己 createRequire(import.meta.url)）。
 * 这里刻意不碰 import.meta：本文件会被 electron-vite 打进 CJS 主进程包，
 * CJS 输出里 import.meta 是空的，写在这里就等于埋一个只在某一种打包方式下爆的雷。
 *
 * @param {{ require?: NodeRequire }} [options]
 */
function resolveRequire(options = {}) {
  if (typeof options.require === 'function') return options.require;
  if (typeof require === 'function') return require;
  return null;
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
 * 拼进 SQL 的字面量转义。仅用于没有参数绑定的 sqlite3 命令行后端。
 * @param {unknown} value
 */
export function sqlLiteral(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
  const text = String(value);
  // NUL 字节没法安全地放进 SQL 文本，直接拒绝而不是悄悄截断
  if (text.includes('\u0000')) throw new Error('SQL 字面量不支持 NUL 字节');
  return `'${text.replace(/'/g, "''")}'`;
}

/**
 * @param {string} sql
 * @param {unknown[]} params
 */
export function interpolate(sql, params) {
  let i = 0;
  return sql.replace(/\?/g, () => {
    if (i >= params.length) throw new Error('SQL 占位符数量多于传入参数');
    return sqlLiteral(params[i++]);
  });
}

/**
 * 打开数据库。`preferred` 非 auto 时只尝试指定后端，失败直接报错
 * （否则测试「兜底路径」会测了个寂寞）。
 * @param {string} path
 * @param {string} [preferred]
 * @param {{ require?: NodeRequire }} [options] 纯 ESM 环境必须传 require
 * @returns {DbDriver}
 */
export function openDatabase(path, preferred = 'auto', options = {}) {
  const nodeRequire = resolveRequire(options);
  if (!nodeRequire) {
    throw new Error('当前环境没有 require：纯 ESM 下请以 openDatabase(path, driver, { require }) 传入。');
  }
  /** @type {Array<[string, () => DbDriver]>} */
  const builders = [
    [
      'node',
      () => {
        const { DatabaseSync } = nodeRequire('node:sqlite');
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
                /* 回滚失败不要掩盖原始错误 */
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
        const { Database } = nodeRequire('bun:sqlite');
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
        const Database = nodeRequire('better-sqlite3');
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
          // CLI 后端没有连接对象，事务退化为「逐条执行、失败即抛」。
          // 导入是纯追加且靠 INSERT OR IGNORE 幂等，中断后重跑是安全的。
          transaction: (fn) => fn(),
          close: () => {},
        };
      },
    ],
  ];

  const allowed = builders.map(([name]) => name);
  if (preferred !== 'auto' && !allowed.includes(preferred)) {
    throw new Error(`未知的数据库驱动 "${preferred}"，可选：auto / ${allowed.join(' / ')}`);
  }

  /** @type {string[]} */
  const failures = [];
  for (const [name, build] of builders) {
    if (preferred !== 'auto' && preferred !== name) continue;
    try {
      return build();
    } catch (err) {
      failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
      if (preferred !== 'auto') throw new Error(`指定的数据库驱动 "${name}" 不可用：${failures.join('; ')}`);
    }
  }
  throw new Error(
    `没有可用的 SQLite 驱动（${failures.join('; ')}）。\n需要 Node ≥ 22.5（自带 node:sqlite）、Bun，或系统里的 sqlite3 命令。`
  );
}
