#!/usr/bin/env node
/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 *
 * AI8 Work 工作区快照工具（S5a）—— 命令行外壳
 * =====================================================================
 * 解决什么问题
 * ---------------------------------------------------------------------
 * 服务端还没有 `/api/sync/*` 接口之前，换机要「从 0 开始」。这个脚本用最土但
 * 最可靠的方式先把这个坑填上：**导出成一个 JSON 文件，拷过去，再合并进去**。
 *
 * 但真正难的不是搬运，是「两台机器都已经有数据时，怎么合并且不丢」。
 * 所以本文件只做三件事：解析参数、拼接给人看的输出、落地文件。
 * 决策逻辑在 `packages/desktop/src/common/workspaceBundle/mergePlanCore.mjs`，
 * 数据库读写在同目录的 `bundleIO.mjs` —— 和桌面端向导用的是**同一份代码**，
 * 不会出现「脚本一个算法、界面另一个算法」的分叉。
 *
 * 合并规则（三条铁律，实现见 bundleIO.applyMergePlan）
 * ---------------------------------------------------------------------
 * 1. 消息 append-only：只追加本地没有的消息 id，**绝不改写、绝不删除**。
 * 2. 会话保留原 id：id 跨设备稳定，导入天然幂等，重复导入不会翻倍。
 * 3. 机器绑定字段不进快照：project_id / folder_id 指向本机绝对路径，
 *    导出时清洗掉并在快照里留 `droppedFields` 记录。
 * 4. 元数据（name/model）只报告不覆盖，要刷得显式 --refresh-meta。
 *
 * 用法
 * ---------------------------------------------------------------------
 *   node scripts/ai8/workspace-bundle.mjs export --user me@example.com --out ai8.json
 *   node scripts/ai8/workspace-bundle.mjs plan   --in ai8.json
 *   node scripts/ai8/workspace-bundle.mjs import --in ai8.json
 *   node scripts/ai8/workspace-bundle.mjs inspect --in ai8.json
 *
 * 完整手册：docs/ai8/workspace-bundle.md
 * 自测：bash scripts/ai8/test-workspace-bundle.sh
 */

import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

import { applyMergePlan, planMerge, readWorkspace, resolveWorkspaceUser } from '../../packages/desktop/src/common/workspaceBundle/bundleIO.mjs';
import { BUNDLE_FORMAT, BUNDLE_VERSION, detectSituation, validateBundle } from '../../packages/desktop/src/common/workspaceBundle/mergePlanCore.mjs';
import { openDatabase } from '../../packages/desktop/src/common/workspaceBundle/sqliteDriver.mjs';

const EXIT_OK = 0;
const EXIT_ERROR = 1;
const EXIT_USAGE = 2;

/**
 * 本脚本是纯 ESM（裸 Node / Bun 直接跑，没有构建步骤），所以没有全局 require。
 * 用 createRequire 造一个传给数据库驱动层，让它能去 repo 的 node_modules 里
 * 找 better-sqlite3 之类的原生模块。
 */
const scriptRequire = createRequire(import.meta.url);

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
  --user <value>    用户 id / username / email（只有一个用户有数据时可省略）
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
 * Electron userData 目录候选项。桌面端 productName 改过几次，所以列多个，
 * 谁存在用谁——探测失败时会把整张候选表打印出来。
 * @returns {string[]}
 */
function appDataDirs() {
  const home = homedir();
  const names = ['Ai8Work', 'AionUi', 'ai8-work', 'Ai8 Work'];
  const bases = [];
  if (process.platform === 'darwin') {
    bases.push(join(home, 'Library', 'Application Support'));
  } else if (process.platform === 'win32') {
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
 * @returns {string}
 */
function resolveDbPath(flags) {
  /** @type {string[]} */
  const candidates = [];
  if (typeof flags.db === 'string') {
    const p = isAbsolute(flags.db) ? flags.db : resolve(flags.db);
    if (!existsSync(p)) throw new Error(`指定的数据库不存在：${p}`);
    return p;
  }
  if (process.env.AI8_DB) candidates.push(resolve(process.env.AI8_DB));

  // 自建服务器的 data 目录（install.sh 默认 /opt/ai8-work/data）
  for (const dataDir of [process.env.AI8_DATA_DIR, '/opt/ai8-work/data', '/var/lib/ai8-work/data'].filter(Boolean)) {
    candidates.push(join(String(dataDir), 'aionui', 'aionui-backend.db'));
    candidates.push(join(String(dataDir), 'aionui-backend.db'));
  }
  for (const dir of appDataDirs()) {
    candidates.push(join(dir, 'aionui', 'aionui-backend.db'));
  }

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    ['找不到 AI8 Work 的数据库文件。', '已尝试以下路径：', ...candidates.map((c) => `  - ${c}`), '请用 --db <path> 指定。'].join('\n')
  );
}

/** @param {Record<string, string | boolean>} flags @param {string} dbPath */
function openDb(flags, dbPath) {
  const preferred = (typeof flags.driver === 'string' && flags.driver) || process.env.AI8_DB_DRIVER || 'auto';
  try {
    return openDatabase(dbPath, preferred, { require: scriptRequire });
  } catch (err) {
    if (preferred !== 'auto') throw usageError(err instanceof Error ? err.message : String(err));
    throw err;
  }
}

// ---------------------------------------------------------------------------
// export
// ---------------------------------------------------------------------------

function defaultOutPath(user) {
  const label = String(user.username || user.id).replace(/[^\w.-]+/g, '_').slice(0, 40) || 'workspace';
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
  return resolve(`ai8-workspace-${label}-${stamp}.json`);
}

async function cmdExport(flags) {
  const dbPath = resolveDbPath(flags);
  const db = openDb(flags, dbPath);
  try {
    const user = resolveWorkspaceUser(db, typeof flags.user === 'string' ? flags.user : undefined);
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
      console.log(
        JSON.stringify(
          { ok: true, out, db: dbPath, driver: db.kind, user: user.id, conversations: conversations.length, messages: totalMessages, droppedFields },
          null,
          2
        )
      );
    } else if (!flags.quiet) {
      console.log(`数据库  ${dbPath}  (${db.kind})`);
      console.log(`用户    ${user.id}${user.username ? ` (${user.username})` : ''}`);
      console.log(`已导出  ${conversations.length} 个会话 / ${totalMessages} 条消息`);
      if (droppedFields.length > 0) console.log(`已清洗  ${droppedFields.join(', ')}（本机路径不跨设备）`);
      console.log(`文件    ${out}`);
      console.log('');
      console.log('下一步：把文件拷到另一台电脑，先跑 plan 看一眼，再跑 import。');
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
    for (const p of appends.slice(0, 20)) {
      console.log(`  ~ ${p.conversationId}  +${p.messagesToAppend.length} 条${p.metadataDiffs.length ? '，元数据有差异' : ''}`);
    }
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
  const dbPath = resolveDbPath(flags);
  if (!dryRun) assertDbIdle(dbPath, flags);

  const db = openDb(flags, dbPath);
  try {
    const { user, localConversations, plan } = planMerge(db, bundle, {
      user: typeof flags.user === 'string' ? flags.user : undefined,
    });
    const situation = detectSituation(localConversations, bundle.conversations.length);

    if (dryRun) {
      if (flags.json) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              dryRun: true,
              db: dbPath,
              driver: db.kind,
              user: user.id,
              file,
              situation,
              plan: { ...plan, plans: plan.plans.filter((p) => p.action !== 'identical' || p.metadataDiffs.length > 0) },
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
        console.log(
          JSON.stringify({ ok: true, db: dbPath, user: user.id, situation, insertedConversations: 0, insertedMessages: 0 }, null, 2)
        );
      } else if (!flags.quiet) {
        console.log('没有需要导入的内容，数据库已是最新。');
      }
      return EXIT_OK;
    }

    const { insertedConversations, insertedMessages } = applyMergePlan(db, {
      bundle,
      plan,
      userId: user.id,
      refreshMeta: Boolean(flags['refresh-meta']),
    });

    if (flags.json) {
      console.log(JSON.stringify({ ok: true, db: dbPath, user: user.id, situation, insertedConversations, insertedMessages }, null, 2));
    } else if (!flags.quiet) {
      console.log(`已导入  ${insertedConversations} 个会话 / ${insertedMessages} 条消息`);
      console.log('未改动  本地已有的消息一条都没动（append-only）');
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
  const fmt = (ms) => (Number.isFinite(ms) && ms > 0 && ms !== Number.MAX_SAFE_INTEGER ? new Date(ms).toISOString().replace('T', ' ').slice(0, 19) : '-');

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          file,
          format: bundle.format,
          version: bundle.version,
          exportedAt: bundle.exportedAt,
          source: bundle.source,
          conversations: conversations.length,
          messages: totalMessages,
          firstAt: fmt(first),
          lastAt: fmt(last),
          droppedFields: bundle.droppedFields ?? [],
        },
        null,
        2
      )
    );
    return EXIT_OK;
  }
  console.log(`文件    ${file}`);
  console.log(`格式    ${bundle.format} v${bundle.version}`);
  console.log(`导出    ${bundle.exportedAt ?? '-'}`);
  if (bundle.source?.user) {
    console.log(`来源    用户 ${bundle.source.user.id}${bundle.source.user.username ? ` (${bundle.source.user.username})` : ''}`);
  }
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
