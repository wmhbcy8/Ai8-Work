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

`xianyu_draft` 只要传 `nick`（或 `key`）就会自动把最近 12 条对话抓成上下文再生成，返回里带 `historyUsed`。
`xianyu_send` 现在默认等真实回执（`wait:true`，15s 超时），返回 `result.ok` / `result.via`，不会“假成功”。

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

## 4.1 闲鱼客服台：DOM 适配的实测结论（2026-12-06 校准）

goofish 卖家控制台的类名带构建哈希（`conversation-item--JReyg97P`、`message-row--pIWaXNhZ`），
所以只能用 `[class*=...]` 前缀匹配。实测要点：

| 事实 | 结论 |
|---|---|
| 会话列表是虚拟列表，只渲染可视区 ~9 条 | 找不到目标时要滚动容器（`convScroller()`）再找一次 |
| 会话条目首行 = 买家昵称，第二行 = 预览，末尾 = 时间 | 昵称取 `innerText` 首行；头像 `alt`（常是 `reminder`/图标名）**不能**当昵称 |
| 列表项吃 pointer/mouse 全套事件 | `element.click()` 不一定触发路由切换，要用 `hardClick()` 派发 pointerdown→click |
| 切换会话可能失败且界面静默不变 | 必须用右侧面板头部昵称 `paneNick()` 校验，校验不过就不读、不发 |
| **自己发的消息在右侧**（x 偏大），对方在左侧 | 用「消息文字所在节点的横向中心」判定 role（`seller`/`buyer`），比昵称可靠 |
| 每条 `.message-row` 文本 = `[发送方昵称, 内容, (未读/已读)]` | 首行是发送方；单行是事件行（“正在输入”），丢弃 |
| 输入框 placeholder = `请输入消息，按Enter键发送或点击发送按钮发送` | 必须点“发 送”按钮，直接回车会被吞 |
| 占位提示「尚未选择任何联系人」 | 表示根本没切换成功，不是这个会话没消息 |

调试端点（只读 / 校准用，`x-bridge-token` 鉴权）：
```
GET /probe?accountId=acc_002        # 类名清单、会话条目、输入框、右面板结构
GET /click?accountId=acc_002&index=1  # 点第 N 条会话并回传行级几何信息（自查用）
GET /thread?accountId=..&nick=..     # 打开并读最近 12 条（带 role/opened/convNotFound）
POST /draft  {accountId,nick,key}    # 自动抓上下文再生成草稿
POST /send   {accountId,nick,text}   # 默认 wait=true，等 acc:sent 回执（15s）
```

已实测跑通的链路：未读 → 打开会话（校验）→ 读上下文（role 正确）→ AI 草稿（`historyUsed>0`）
→ 发送 → `acc:sent` 回执 + “最近消息里能读到这段文本”二次校验。

---

## 4.2 微信（iLink Bot）渠道：接入现状 + 运营守护

AionCore 0.2.2 自带 `weixin` 渠道插件（`crates/aionui-channel/src/plugins/weixin/plugin.rs`），
走官方 iLink Bot 长轮询（`ilinkai.weixin.qq.com`），实测状态：`enabled=true / status=running / connected=true / has_token=true`。

相关 API（桌面 local 模式无需鉴权）：
```
GET  /api/channel/plugins                  # 插件状态（含 weixin）
GET  /api/channel/settings/weixin          # 绑定的助理 + 默认模型
PUT  /api/channel/settings/weixin/assistant
GET  /api/channel/pairings                 # 待授权请求
POST /api/channel/pairings/approve {code}
GET  /api/channel/users
```

`tools/wechat-ops/`（补齐插件没做的运营层）：

| 文件 | 作用 |
|---|---|
| `wechat-ops.js` | 守护进程：pairing 自动批准、新消息 macOS 通知、命中转人工关键词强提醒（Basso 音） |
| `wechat-mcp.js` / `.sh` | MCP：`wechat_status` `wechat_pairings` `wechat_approve` `wechat_reject` `wechat_users` `wechat_conversations` `wechat_log` |
| `install-wechat-ops.sh` | launchd 常驻（`com.ai8.wechat-ops`，KeepAlive，AI8 重启后自动重连新端口） |

命令：
```bash
./install-wechat-ops.sh install      # 常驻
./install-wechat-ops.sh status       # 状态 + 日志尾部
node wechat-ops.js --status          # 渠道/用户/待授权
node wechat-ops.js --once            # 跑一轮
node wechat-ops.js --test-notify     # 测试通知链路
```

配置 `~/Ai8Work-config/wechat-ops.json`：
```json
{ "autoApprove": true, "intervalMs": 8000, "notify": true,
  "escalateKeywords": ["人工","客服","投诉","退款","退货","差评","发票","对账"] }
```
日志：`~/Ai8Work-logs/wechat.log`（JSONL，`incoming` / `escalate` / `escalate-by-assistant` / `pairing-approved`）

**转人工的两层**：
1. 助理提示词里写死触发条件 → AI 自己回“已为你转接人工客服”
2. 守护进程监听：命中关键词 or AI 回复里含“转人工/转接人工/人工客服” → 弹强提醒 + 记日志

> 注意：插件本身没有“暂停某个会话自动回复”的接口，所以 v1 的转人工＝把人叫醒，人工接管后由人在客服台/微信里直接回；
> 需要真正停掉 AI 回复，只能临时把 weixin 插件停用。

---

## 4.3 闲鱼「链接资料库」：按商品链接报价 + 价格口径闸门

要解决的问题：同一场演出的票在多个链接里卖，每个链接的票档/面值/成本/最低折扣都不同；AI 不能靠猜，必须**先认出这个会话对应哪个链接**，再只按该链接的资料报价。

**1) 链接身份（唯一 key）**

会话右侧面板头部有商品卡片：
```js
document.querySelector('[class*=conv-header] a[href*="/item?id="]')  // → itemId=1104574934618
```
`itemId` 是权威 key；`/thread`、`/draft`、收件箱都会带上它。**取不到 itemId 的会话一律不报价**（`catalog_miss`）。
`/draft` 现在如果打不开这个会话会直接返回 `{ok:false, reason:"open_failed"}`，不再拿全局文本瞎匹配。

**2) 资料行（`~/XianyuDesk/config/pricing.json`）**

| 字段 | 含义 |
|---|---|
| `id` | `pr_<itemId>_<票档>`，同 id 覆盖写 → 重复导入即更新 |
| `itemId` | 链接商品 ID |
| `演出名`/`城市`/`场馆`/`场次`/`票档`/`face` | 演出与票档信息 |
| `costRate` | 成本折扣（0.65 = 65 折；CSV 里可写 `65%` / `65折`） |
| `cost` | 真实成本 = `face × costRate` |
| `feeRate` | 闲鱼手续费，默认 `0.016` |
| `floor` | **硬底线**（含手续费），低于此不谈 |
| `targetMin`/`targetMax` | 报价（`targetMin == targetMax` 即「最低报价」，让价空间到 `floor`） |
| `stock` | 真实库存，手改；0 → AI 明确“没票” |
| `updatedAt` / `updatedBy` | 口径时间戳 / 谁改的（`manual` `csv`） |
| `quoteGate` | `auto` 可自动报价；`manual` 锁人工确认 |

计算：`floor = ceil((face×floorRate + margin) / (1 - feeRate))`，报价同理。例：面值 399、成本 65 折、最低 = 65折+15 → 279；6 折+15 → 259。

**3) 价格口径闸门（用户最关心的一条）**

`aiConfig.quoteMaxAgeHours`（默认 24）+ 每行 `quoteGate`：
- `quoteGate === 'manual'` 或 `updatedAt` 超过 24h → `isQuoteStale = true`
- 过期时：**不下发任何价格给规则和 DeepSeek**（`rows = []`，且**完全不调模型**），直接回
  “在的，这单我确认一下今天的最新价格，马上回您～”，`intent=price`、`risk=medium`，`decide()` 返回 `confirm/quote_stale` → 不自动发 + 弹通知
- 所以主办方降价后，只要在编辑器里改数 + 保存（自动打时间戳）或重新导一次 CSV，报价立刻恢复

**4) 三个填口径的入口**

| 入口 | 用法 |
|---|---|
| 编辑器页面 | `tools/xianyu-desk-ops/open-catalog.sh` → `http://127.0.0.1:17890/catalog-editor?token=<bridge token>`：左侧按链接聚合（带"过期"标记），右侧改报价/底线/库存/口径（自动\|人工），一键「保存并刷新口径」 |
| CSV 一键导入 | 把 `tools/xianyu-desk-ops/catalog-template.csv` 复制成新文件丢进 `~/XianyuDesk/import/`，4 秒内自动导入并移到 `import/done/`；**库存列留空 = 保留原库存**；导入即 `quoteGate=auto`、`updatedBy=csv` |
| MCP 工具 | `xianyu_catalog_list` `xianyu_catalog_get` `xianyu_catalog_import` `xianyu_catalog_rule` `xianyu_catalog_stock` `xianyu_auto` `xianyu_escalations` |

CSV 表头（中英别名都认）：
```
商品ID,演出名,城市,场馆,场次,票档,面值,成本折扣,售价,最低价,库存,备注
```

**5) 自动发送开关 / 转人工**

```
GET  /auto                                  # {autoSend, autoBargain, quoteMaxAgeHours}
POST /auto {"autoSend":true}                # 打开后强制 owner=desk，客服台自己的 AI 让位
GET  /escalations                           # 升级人工的事件列表
```
`decide()` 顺序：`catalogMiss` → `catalogStale` → 红线/风险 → 置信度 → `autoSendIntents`（含 `price`/`stock`/`greeting`/`how_to_buy`/`ship_time`/`spec`）→ 议价走 `autoBargain`（要求 `quote >= floor` 且无 guard）→ `autoSend` 开关 → 冷却 ≥2。任何一步不过就 `confirm`，`action=human` 时 5 分钟一次 macOS 通知（`osascript` + Basso）。

**6) 常驻**

```bash
tools/xianyu-desk-ops/install-xianyu-ops.sh install|uninstall|status
```
`com.ai8.xianyu-ops`：`RunAtLoad` + `KeepAlive{SuccessfulExit:false}`（崩溃自启、主动退出不自启），日志 `~/Ai8Work-logs/xianyu-ops.*.log`。

**7) 补充的 DOM 事实（2026-12-06 二次校准）**

- **会话列表是 `rc-virtual-list`，行 `div` 没有 className**（`[class*=conversation-item]` 只剩"当前选中"那一条）→ 必须读 `.rc-virtual-list-holder-inner > div`，滚动 `.rc-virtual-list-holder`
- 用「会话条数」判断掉登录时，同上；否则会把正常登录误判成掉线并清空收件箱
- 调试端点：`POST /eval {accountId, code}` 在该账号窗口里执行任意 JS（仅本机 + token），用于再校准时快速取 DOM

---

## 5. 已知未完成

1. **P1/P2 cherry-pick**（剪贴板回退、`<kbd>` 渲染、ACP 面板预加载、Codex 打包路径、触屏换行）：补丁已定位，待应用
2. **重新构建**：本机 `node_modules` 是 Windows 产物（只有 `@rollup/rollup-win32-x64-msvc`），Mac 上跑不了 vite build；渲染层改动需在你的 Windows 构建机重新打包
3. **acc_004 掉登录**：`goofish.com/im` 只剩空页 + 0 个会话条目，需要在该窗口重新扫码登录（acc_001/002/003/005 均正常，10/9/9/9 条会话）
4. **真实买家自动发送**：链路已验证（草稿→决策→真实发送回执；价格 399→279、699×2→954、240 低价→转人工）。目前 `autoSend=false`，打开方式见 4.3 第 5 条；首次开启建议只开 `price`/`stock` 观察一天
5. **微信实测**：需要机主本人用微信给 bot 发一条消息，确认「新会话 → AI 回复 → 通知/转人工」闭环

