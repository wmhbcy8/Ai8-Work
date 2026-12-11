/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 *
 * 工作区快照（Workspace Bundle）——TS 侧的入口。
 *
 * 真正的实现在 `mergePlanCore.mjs`：它是纯 ESM + JSDoc，既能被渲染进程（vite）
 * 打包，也能被 `scripts/ai8/workspace-bundle.mjs` 在裸 Node/Bun 下直接 import，
 * 不需要构建步骤，也不会出现「脚本一份实现、界面一份实现」的分叉。
 *
 * 本文件只做两件事：
 * 1. 把 JSDoc 里的结构重导出成 TS 类型，给调用方补全和检查；
 * 2. 提供带类型的函数签名（值本身仍然来自 core）。
 *
 * 三条铁律（实现见 core 头部注释）：
 * 1. 消息 append-only，绝不改写或删除。
 * 2. 会话保留原 id，重复导入幂等。
 * 3. 机器绑定字段（project_id / folder_id）不进快照。
 */

import {
  buildMergePlan as buildMergePlanCore,
  detectSituation as detectSituationCore,
  planConversation as planConversationCore,
  validateBundle as validateBundleCore,
} from './mergePlanCore.mjs';

export type {
  BundleConversation,
  BundleMessage,
  ConversationPlan,
  LocalConversationIndex,
  MergeAction,
  MergePlan,
  MetadataDiff,
  SyncSituation,
  WorkspaceBundle,
} from './mergePlanCore.mjs';

export {
  BUNDLE_FORMAT,
  BUNDLE_VERSION,
  MACHINE_BOUND_FIELDS,
  stripMachineBoundFields,
} from './mergePlanCore.mjs';

import type {
  BundleConversation,
  ConversationPlan,
  LocalConversationIndex,
  MergePlan,
  SyncSituation,
  WorkspaceBundle,
} from './mergePlanCore.mjs';

/** 为单个会话生成决策（纯函数） */
export const planConversation = planConversationCore as (
  incoming: BundleConversation,
  index: LocalConversationIndex
) => ConversationPlan;

/** 为整份快照生成合并计划 */
export const buildMergePlan = buildMergePlanCore as (
  bundle: WorkspaceBundle,
  index: LocalConversationIndex
) => MergePlan;

/** 三态探测：import-local / pull-all / merge / nothing */
export const detectSituation = detectSituationCore as (
  localConversations: number,
  incomingConversations: number
) => SyncSituation;

/** 快照结构校验：宁可拒绝，也不要把半截数据写进用户的库 */
export const validateBundle = validateBundleCore as (
  raw: unknown
) => { ok: true; bundle: WorkspaceBundle } | { ok: false; reason: string };
