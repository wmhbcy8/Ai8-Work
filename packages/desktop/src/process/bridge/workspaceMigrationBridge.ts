/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 *
 * 换机迁移向导的 IPC 桥（S5b′）
 *
 * 四个能力：选文件 / 只读预览 / 排入待办并重启 / 取上次结果。
 * 「排入待办并重启」看起来绕，但这是唯一安全的分工：
 *   - 现在写 → aioncore 正持有数据库，缓存看不见还会被回写
 *   - 重启后写 → 启动早期、aioncore 还没起来，独占
 * 详细原因见 services/workspaceMigration.ts 头部。
 */

import { app, dialog } from 'electron';

import { ipcBridge } from '@/common';
import { getDataPath } from '@process/utils';
import {
  planWorkspaceImport,
  scheduleWorkspaceImport,
  takeWorkspaceImportResult,
} from '@process/services/workspaceMigration';

const SNAPSHOT_FILTER = [{ name: 'AI8 Work 工作区快照', extensions: ['json'] }];

export function initWorkspaceMigrationBridge(): void {
  // 选文件：交给系统对话框，不用自己写文件浏览器
  ipcBridge.workspaceMigration.pickFile.provider(async () => {
    const result = await dialog.showOpenDialog({
      title: '选择工作区快照',
      buttonLabel: '选择',
      filters: SNAPSHOT_FILTER,
      properties: ['openFile'],
    });
    if (result.canceled || result.filePaths.length === 0) return { canceled: true };
    return { canceled: false, filePath: result.filePaths[0] };
  });

  // 预览：纯读，不写库，可以随便点
  ipcBridge.workspaceMigration.plan.provider(async (params) =>
    planWorkspaceImport({
      dataDir: getDataPath(),
      filePath: params.filePath,
      user: params.user,
    })
  );

  // 应用：写一条待办，然后重启应用。真正的合并在下次启动时完成。
  ipcBridge.workspaceMigration.apply.provider(async (params) => {
    const scheduled = scheduleWorkspaceImport({
      dataDir: getDataPath(),
      filePath: params.filePath,
      userId: params.userId,
      refreshMeta: params.refreshMeta,
    });
    if (!scheduled.ok) return scheduled;

    // 先让本次 IPC 把 { ok: true } 送回渲染进程，界面上能显示「正在重启」再退出
    setTimeout(() => {
      app.relaunch();
      app.exit(0);
    }, 500);
    return { ok: true } as const;
  });

  // 上次启动的导入结果：渲染进程读一次就删，避免每次启动都弹同一条提示
  ipcBridge.workspaceMigration.lastResult.provider(async () => takeWorkspaceImportResult(getDataPath()));
}
