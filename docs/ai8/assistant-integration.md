# AI8 Work × 私人助理：接入说明（2026-12）

本文件记录本次落地的三件事：内核升级、P0 修复、两个本地 MCP 接入（闲鱼 / 记忆检索）。

---

## 1. 内核升级：aioncore v0.1.71 → v0.2.2

- `package.json` 的 `aioncoreVersion` 已改为 `v0.2.2`
- macOS 二进制已就位：`resources/bundled-aioncore/darwin-arm64/`（88 MB，含 managed-resources）
- 已用**真实数据库副本**验证：0.2.2 可正常启动，migration **042（加密密钥解耦）/ 043（skills 交付）** 均成功应用
- 本次升级带来的能力：`/api/conversations/{id}/messages/latest`（修 PlanBar 恢复）、@@ 提及路由、`conversation create`（agent 可派生子会话）、auth 双 token、scm linked worktrees、Claude/Codex/Antigravity 适配修复

### 回滚
```bash
# 数据
~/Ai8Work-backup-<时间戳>/aionui-backend.db
# 二进制（安装包内）
~/Ai8Work-kernel-backups/aioncore.bak-<时间戳>
```

### ⚠️ 换内核后必须重签名（2026-12-06 踩过的坑）
直接替换 `Ai8Work.app` 内的 `aioncore` 会让外层 app 封条失效，macOS 以
`Code Signature Invalid` 直接 SIGKILL 掉内核进程，表现就是「重启后一直报错、早上又能打开」。

以后统一用脚本完成「替换 + ad-hoc 重签 + 校验」：
```bash
scripts/ai8/install-aioncore-macos.sh          # 默认 /Applications/Ai8Work.app
```
诊断命令：
```bash
codesign -v /Applications/Ai8Work.app            # 封条是否有效
ls -lt ~/Library/Logs/DiagnosticReports/aioncore-*.ips | head   # 内核崩溃记录
```

Windows 构建机执行 `npm run prepare-aioncore` 即可取到 win-x64 的 v0.2.2。

### 登录
桌面端以 `--local` 启动 AionCore（`packages/web-host/src/backend-launcher.ts`），鉴权中间件在 local 模式下直接注入默认用户 —— **不需要登录**，升级后依然如此。登录页只出现在 WebUI（浏览器）模式。

---

## 2. P0 修复

| 项 | 文件 | 说明 |
|---|---|---|
| API key 明文泄露 | `packages/desktop/src/common/api/ApiKeyManager.ts` | `getStatus()` 改为返回 `maskedKeys`（`maskApiKey`），不再把明文 key 写进日志/Sentry/IPC |
| 中文输入法回车误发 | `packages/desktop/src/renderer/hooks/chat/useCompositionInput.ts` | 增加 `nativeEvent.isComposing` / `keyCode === 229` 判断，覆盖 Safari 先 compositionend 后 keydown 的情况 |

---

## 3. 闲鱼客服台接入（bridge + MCP）

### 3.1 桥（运行在客服台内部）
`/Applications/闲鱼客服台.app/Contents/Resources/app/bridge.js`（源码：`xianyu-desk/bridge.js`）

- 只监听 `127.0.0.1`，端口默认 17890（占用则自动 +1），token 写在 `~/XianyuDesk/config/bridge.json`（0600）
- 端点：`/health` `/accounts` `/inbox` `/thread` `/send` `/draft` `/owner` `/stats`
- **单写者锁**：`POST /owner {owner:"ai8"}` 后，客服台自己的自动回复立即让位（`feedAuto` 里提前 return），避免双发

### 3.2 MCP
`xianyu-desk/mcp/xianyu-mcp.js`（stdio，零依赖），工具：
`xianyu_health` `xianyu_accounts` `xianyu_inbox` `xianyu_thread` `xianyu_send` `xianyu_draft` `xianyu_set_owner` `xianyu_stats`

在 AI8「设置 → MCP 服务器」里添加：
```
命令：/Applications/闲鱼客服台.app/Contents/Resources/app/mcp/xianyu-mcp.sh
参数：（无）
```
（或 `aioncore config mcp servers create` 走 JSON 配置）

### 3.3 分工建议
- 简单问句：客服台自己的 AI 自动回复（延迟低）
- 议价 / 纠纷 / 退款 / 需要查资料：AI8 接管（`owner=ai8`）
- 每天 9:00：AI8 用 `xianyu_stats` + `inbox.json` 出日报

---

## 4. 记忆检索 MCP（recall）

`tools/recall-mcp/recall-mcp.js`（stdio，零依赖），工具：
`recall_search`（跨全部会话全文搜索）`recall_conversations` `recall_conversation`（读某会话消息）`recall_notes` `recall_read_note` `recall_health`

- 通过 `lsof` 自动发现 AionCore 端口，直连本地 API（local 模式无需鉴权）
- 知识库根目录取自 `~/Library/Application Support/AionUi/knowledge-base.json`
  （当前为 `~/Documents/ai8-note`，尚未写入任何笔记）

在 AI8「设置 → MCP 服务器」添加：
```
命令：/Users/king/code/AI8-work/AionUi/tools/recall-mcp/recall-mcp.sh
```

> 这一步补上了「单会话 Agent 看不到其它会话」的缺口：现在它可以跨会话搜索、读取旧会话原文、检索知识库。

---

## 5. 已知未完成

1. **P1/P2 cherry-pick**（剪贴板回退、`<kbd>` 渲染、ACP 面板预加载、Codex 打包路径、触屏换行）：补丁已定位，待应用
2. **重新构建**：本机 `node_modules` 是 Windows 产物（只有 `@rollup/rollup-win32-x64-msvc`），Mac 上跑不了 vite build；渲染层改动需在你的 Windows 构建机重新打包
