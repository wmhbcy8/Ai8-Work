/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 *
 * IPC bridge for 多端协作（S6）：执行环境 / 调度中心 / 设备 / 派单。
 *
 * 这一层只做三件事：参数转交、异常兜底、把服务层的单例初始化接上。
 * 业务判断全在 `process/services/ai8EnvironmentService.ts` 里，避免出现
 * 「同一套规则在 bridge 和服务里各写一份、慢慢走偏」。
 */

import { ipcBridge } from '@/common';
import type { IAi8DispatchResult, IAi8Overview } from '@/common/adapter/ipcBridge';
import type { IDispatchParams, IApprovalRequest } from '@/common/ai8hub/types';
import { ai8EnvironmentService } from '@process/services/ai8EnvironmentService';

export function initAi8EnvironmentBridge(): void {
  // 服务在这里初始化：此时 app 已 ready（getDataPath 可用），IPC 也刚就绪。
  // 初始化本身幂等，重复调用无副作用。
  try {
    ai8EnvironmentService.init();
  } catch (error) {
    console.warn('[ai8] 多端协作服务初始化失败，功能将不可用', error);
  }

  ipcBridge.ai8Environment.overview.provider((): IAi8Overview => {
    return ai8EnvironmentService.getOverview();
  });

  ipcBridge.ai8Environment.startHub.provider(async (params): Promise<IAi8Overview['hub']> => {
    return await ai8EnvironmentService.startHub(params ?? undefined);
  });

  ipcBridge.ai8Environment.stopHub.provider(async (): Promise<IAi8Overview['hub']> => {
    return await ai8EnvironmentService.stopHub();
  });

  ipcBridge.ai8Environment.createPairingCode.provider(() => {
    return ai8EnvironmentService.createPairingCode();
  });

  ipcBridge.ai8Environment.revokeDevice.provider(({ deviceId }): boolean => {
    return ai8EnvironmentService.revokeDevice(deviceId);
  });

  ipcBridge.ai8Environment.configureAgent.provider((params): IAi8Overview['agent'] => {
    return ai8EnvironmentService.configureAgent(params);
  });

  ipcBridge.ai8Environment.dispatch.provider((params: IDispatchParams): Promise<IAi8DispatchResult> => {
    // 派单可能要走调度中心转一手（对等派单），所以要等它答复，
    // 拿回来的 taskId 才是两边一致的 id。
    return ai8EnvironmentService.dispatch(params);
  });

  ipcBridge.ai8Environment.cancelTask.provider(({ taskId }): boolean => {
    return ai8EnvironmentService.cancelTask(taskId);
  });

  ipcBridge.ai8Environment.listApprovals.provider((): IApprovalRequest[] => {
    return ai8EnvironmentService.listApprovals();
  });

  ipcBridge.ai8Environment.decideApproval.provider(({ approvalId, outcome }): boolean => {
    return ai8EnvironmentService.decideApproval(approvalId, outcome);
  });

  ipcBridge.ai8Environment.bindConversation.provider(({ conversationId, environmentId }): void => {
    ai8EnvironmentService.bindConversation(conversationId, environmentId);
  });

  ipcBridge.ai8Environment.getBinding.provider(({ conversationId }): string | undefined => {
    return ai8EnvironmentService.getBinding(conversationId);
  });

  ipcBridge.ai8Environment.clearBinding.provider(({ conversationId }): void => {
    ai8EnvironmentService.clearBinding(conversationId);
  });
}
