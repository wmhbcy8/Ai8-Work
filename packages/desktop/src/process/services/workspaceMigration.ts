/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 *
 * 换机迁移的桌面端落地（S5b′，文件版向导）
 *
 * 为什么不是「服务端向导」：aioncore 目前没有 `/api/sync/*`，也没有能按任意 id /
 * 时间戳写历史的接口（详见 docs/ai8/cloud-architecture.md §15.1 里已验证的限制）。
 * 所以向导先走文件：用户选一个快照文件，这里给出三态预览，确认后**在下次启动、
 * aioncore 还没启动之前**把数据合进 SQLite。
 *
 * 为什么必须等到「aioncore 启动之前」：
 * 数据库由 aioncore 进程持有。主进程哪怕用 node:sqlite 也能写进去（WAL 允许
 * 多进程），但 aioncore 的缓存不会自动失效，界面上看不到，甚至会被它回写覆盖。
 * 与其赌缓存行为，不如把写入挪到「库里没别人」的那一瞬间——也就是启动早期。
 * 这也是本文件唯一一个会写库的函数 `applyPendingWorkspaceImport` 的调用位置
 * （index.ts 里 `startBackend()` 中、`backendManager.start()` 之前）。
 *
 * 安全边界：
 * - 预览是纯读，随时可以点，不写任何东西
 * - 真正写入前，快照必须通过 validateBundle 校验，坏文件整体拒绝
 * - 写入是纯追加（见 bundleIO.applyMergePlan），没有 DELETE
 * - 启动钩子全程 try/catch，任何异常都只记录结果，绝不阻断启动
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type {
  IWorkspaceFailure,
  IWorkspaceImportPlan,
  IWorkspaceImportResultSummary,
  IWorkspaceImportSample,
  TWorkspaceSituation,
} from '@/common/adapter/ipcBridge';
import { applyMergePlan, findWorkspaceDb, planMerge } from '@/common/workspaceBundle/bundleIO.mjs';
import { detectSituation, validateBundle } from '@/common/workspaceBundle/mergePlanCore.mjs';
import { openDatabase } from '@/common/workspaceBundle/sqliteDriver.mjs';

/** 待执行的导入指令（写这个文件 = 用户点过「应用并在重启后导入」） */
const PENDING_FILE = 'ai8-pending-import.json';
/** 上次启动时导入的结果（渲染进程读一次就删） */
const RESULT_FILE = 'ai8-import-result.json';

// 类型定义放在 common/adapter/ipcBridge.ts（IPC 契约），这里只做别名，
// 避免「主进程一份、渲染进程一份」两套结构体慢慢漂移。
export type WorkspaceSituation = TWorkspaceSituation;
export type WorkspaceImportPlanSummary = IWorkspaceImportPlan;
export type WorkspaceImportFailure = IWorkspaceFailure;
export type WorkspaceImportPlanResult = IWorkspaceImportPlan | IWorkspaceFailure;
export type WorkspaceImportResult = IWorkspaceImportResultSummary;

interface PendingImport {
  file: string;
  userId: string;
  refreshMeta: boolean;
  scheduledAt: string;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 找到 aioncore 的数据库。dataDir 在桌面端是 Electron 的 userData，
 * 在自托管里是 `--data-dir`，内部布局一致（`<dataDir>/aionui/aionui-backend.db`）。
 */
export function getWorkspaceDbPath(dataDir: string): string | null {
  return findWorkspaceDb(dataDir);
}

/**
 * 只读预览：这份快照合进来会发生什么。
 * 任何情况下都不写数据库。
 */
export function planWorkspaceImport(params: {
  dataDir: string;
  filePath: string;
  user?: string;
}): WorkspaceImportPlanResult {
  const { dataDir, filePath, user } = params;
  try {
    const dbPath = getWorkspaceDbPath(dataDir);
    if (!dbPath) {
      return { ok: false, error: '找不到 AI8 Work 的数据库，请先正常登录一次应用再试。' };
    }
    if (!existsSync(filePath)) {
      return { ok: false, error: `快照文件不存在：${filePath}` };
    }

    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(filePath, 'utf8'));
    } catch (err) {
      return { ok: false, error: `快照文件不是合法 JSON：${errorMessage(err)}` };
    }
    const validated = validateBundle(raw);
    if (!validated.ok) {
      // reason 是稳定标识符，翻成人话再给界面
      const human: Record<string, string> = {
        'not-an-object': '文件内容不是一个对象',
        'bad-format': '这不是 AI8 Work 的工作区快照（缺少格式标识）',
        'unsupported-version': '快照版本不兼容，请升级 AI8 Work 后重试',
        'no-conversations': '快照里没有会话列表',
        'bad-conversation': '快照里有损坏的会话',
        'bad-conversation-id': '快照里有会话缺少 id',
        'bad-conversation-name': '快照里有会话缺少名称',
        'bad-messages': '快照里有会话缺少消息列表',
        'bad-message-id': '快照里有消息缺少 id',
        'bad-message-created-at': '快照里有消息缺少时间戳',
        'bad-message-content': '快照里有消息缺少内容',
      };
      const reason = 'reason' in validated ? validated.reason : 'unknown';
      return { ok: false, error: human[reason] ?? `快照校验失败：${reason}` };
    }
    const bundle = validated.bundle;

    const db = openDatabase(dbPath);
    try {
      const { user: resolvedUser, localConversations, plan } = planMerge(db, bundle, { user });
      const situation = detectSituation(localConversations, bundle.conversations.length);

      const byId = new Map(bundle.conversations.map((c) => [c.id, c]));
      const sample: IWorkspaceImportSample[] = plan.plans
        .filter((p) => p.action !== 'identical')
        .slice(0, 20)
        .map((p) => ({
          id: p.conversationId,
          name: byId.get(p.conversationId)?.name ?? p.conversationId,
          action: p.action,
          incomingMessages: byId.get(p.conversationId)?.messages.length ?? 0,
          appendMessages: p.messagesToAppend.length,
        }));

      return {
        ok: true,
        file: filePath,
        dbPath,
        userId: resolvedUser.id,
        username: resolvedUser.username,
        situation,
        localConversations,
        totalConversations: plan.totalConversations,
        totalMessages: plan.totalIncomingMessages,
        conversationsToInsert: plan.conversationsToInsert,
        messagesToAppend: plan.messagesToAppend,
        identical: plan.identical,
        exportedAt: bundle.exportedAt,
        sourceApp: bundle.source?.app,
        droppedFields: bundle.droppedFields ?? [],
        sample,
      };
    } finally {
      db.close();
    }
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

/**
 * 记下「下次启动时导入」的指令。**不写数据库**。
 * 调用方随后应该重启应用（bridge 里做），让 applyPendingWorkspaceImport 拿到独占的库。
 */
export function scheduleWorkspaceImport(params: {
  dataDir: string;
  filePath: string;
  userId: string;
  refreshMeta?: boolean;
}): { ok: true } | WorkspaceImportFailure {
  const { dataDir, filePath, userId, refreshMeta } = params;
  try {
    const pending: PendingImport = {
      file: filePath,
      userId,
      refreshMeta: Boolean(refreshMeta),
      scheduledAt: new Date().toISOString(),
    };
    writeFileSync(join(dataDir, PENDING_FILE), JSON.stringify(pending, null, 2), 'utf8');
    return { ok: true };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

/**
 * 启动早期执行待办的导入。**必须在 aioncore 启动之前调用。**
 *
 * 这个函数永远不抛异常：启动流程比一次迁移重要得多，
 * 出错就把错误写进结果文件，让界面告诉用户「没导成功」。
 */
export function applyPendingWorkspaceImport(dataDir: string): WorkspaceImportResult | null {
  const pendingPath = join(dataDir, PENDING_FILE);
  if (!existsSync(pendingPath)) return null;

  const at = new Date().toISOString();
  let pending: PendingImport | null = null;
  try {
    pending = JSON.parse(readFileSync(pendingPath, 'utf8')) as PendingImport;
  } catch {
    pending = null;
  }

  const finish = (result: WorkspaceImportResult): WorkspaceImportResult => {
    try {
      writeFileSync(join(dataDir, RESULT_FILE), JSON.stringify(result, null, 2), 'utf8');
    } catch {
      /* 结果写不进去也不能影响启动 */
    }
    try {
      rmSync(pendingPath, { force: true });
    } catch {
      /* 删不掉下次会重跑；导入是幂等的，最坏也只是白跑一次 */
    }
    return result;
  };

  if (!pending || typeof pending.file !== 'string' || typeof pending.userId !== 'string') {
    return finish({ ok: false, at, file: '', error: '待办导入指令已损坏，已忽略。' });
  }

  try {
    const dbPath = getWorkspaceDbPath(dataDir);
    if (!dbPath) return finish({ ok: false, at, file: pending.file, error: '找不到数据库，导入没有执行。' });
    if (!existsSync(pending.file)) {
      return finish({ ok: false, at, file: pending.file, error: '快照文件已不在原路径，导入没有执行。' });
    }

    const validated = validateBundle(JSON.parse(readFileSync(pending.file, 'utf8')));
    if (!validated.ok) {
      const reason = 'reason' in validated ? validated.reason : 'unknown';
      return finish({ ok: false, at, file: pending.file, error: `快照校验失败：${reason}` });
    }
    const bundle = validated.bundle;

    const db = openDatabase(dbPath);
    try {
      const { user, plan } = planMerge(db, bundle, { user: pending.userId });
      if (plan.messagesToAppend === 0 && plan.conversationsToInsert === 0) {
        return finish({
          ok: true,
          at,
          file: pending.file,
          dbPath,
          userId: user.id,
          insertedConversations: 0,
          insertedMessages: 0,
        });
      }
      const { insertedConversations, insertedMessages } = applyMergePlan(db, {
        bundle,
        plan,
        userId: user.id,
        refreshMeta: pending.refreshMeta,
      });
      return finish({
        ok: true,
        at,
        file: pending.file,
        dbPath,
        userId: user.id,
        insertedConversations,
        insertedMessages,
      });
    } finally {
      db.close();
    }
  } catch (err) {
    return finish({ ok: false, at, file: pending.file, error: errorMessage(err) });
  }
}

/**
 * 取走上次启动的导入结果（读一次就删，避免每次启动都弹同一条提示）。
 */
export function takeWorkspaceImportResult(dataDir: string): WorkspaceImportResult | null {
  const resultPath = join(dataDir, RESULT_FILE);
  if (!existsSync(resultPath)) return null;
  try {
    const result = JSON.parse(readFileSync(resultPath, 'utf8')) as WorkspaceImportResult;
    rmSync(resultPath, { force: true });
    return result;
  } catch {
    try {
      rmSync(resultPath, { force: true });
    } catch {
      /* 忽略 */
    }
    return null;
  }
}
