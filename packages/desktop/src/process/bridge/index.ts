/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { initApplicationBridge } from './applicationBridge';
import { initDialogBridge } from './dialogBridge';
import { initUpdateBridge } from './updateBridge';
import { initSystemSettingsBridge } from './systemSettingsBridge';
import { initWindowControlsBridge } from './windowControlsBridge';
import { initNotificationBridge } from './notificationBridge';
import { initWebuiBridge } from './webuiBridge';
import { initThemeBridge } from './themeBridge';
import { initKnowledgeBaseBridge } from './knowledgeBaseBridge';
import { initRemoteServerBridge } from './remoteServerBridge';
import { initWorkspaceMigrationBridge } from './workspaceMigrationBridge';
import { initAi8EnvironmentBridge } from './ai8EnvironmentBridge';

export type BridgeDependencies = Record<string, never>;

export function initAllBridges(_deps: BridgeDependencies = {}): void {
  initDialogBridge();
  initApplicationBridge();
  initWindowControlsBridge();
  initUpdateBridge();
  initSystemSettingsBridge();
  initNotificationBridge();
  initWebuiBridge();
  initThemeBridge();
  initKnowledgeBaseBridge();
  initRemoteServerBridge();
  initWorkspaceMigrationBridge();
  initAi8EnvironmentBridge();
}

export {
  initAi8EnvironmentBridge,
  initApplicationBridge,
  initDialogBridge,
  initKnowledgeBaseBridge,
  initNotificationBridge,
  initRemoteServerBridge,
  initSystemSettingsBridge,
  initThemeBridge,
  initUpdateBridge,
  initWindowControlsBridge,
  initWebuiBridge,
  initWorkspaceMigrationBridge,
};
export { registerWindowMaximizeListeners } from './windowControlsBridge';
export const disposeAllTeamSessions = (): Promise<void> => Promise.resolve();
