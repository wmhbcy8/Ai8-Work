/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 *
 * IPC bridge for 远程服务器窗口（自托管 / BYO Server）。
 */

import { ipcBridge } from '@/common';
import type {
  IRemoteServerOpenParams,
  IRemoteServerOpenResult,
} from '@/common/adapter/ipcBridge';
import {
  closeRemoteServerWindow,
  listRemoteServerWindows,
  openRemoteServerWindow,
} from '@process/services/remoteServerWindow';

export function initRemoteServerBridge(): void {
  ipcBridge.remoteServer.open.provider(async (params: IRemoteServerOpenParams): Promise<IRemoteServerOpenResult> => {
    try {
      const result = openRemoteServerWindow({
        profileId: params.profileId,
        name: params.name,
        url: params.url,
      });
      return result.ok
        ? { ok: true }
        : { ok: false, error: (result.error as IRemoteServerOpenResult['error']) ?? 'unavailable' };
    } catch (error) {
      console.error('[remote-server] open failed', error);
      return { ok: false, error: 'unavailable' };
    }
  });

  ipcBridge.remoteServer.close.provider(async ({ profileId }): Promise<void> => {
    closeRemoteServerWindow(profileId);
  });

  ipcBridge.remoteServer.list.provider(async () => listRemoteServerWindows());
}
