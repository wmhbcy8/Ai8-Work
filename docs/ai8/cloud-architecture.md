# AI8 Work 云化架构设计（多用户 / 多设备 / 云端记忆）

> 基于 2026-12 本地仓库与真实库（`~/.aionui/aionui-backend.db` 189 MB + `~/.aionui/conversations` 353 MB）的现状分析。
> 结论先行：**不重写**。aioncore 内核已经是「单机可部署的服务器」，多用户数据模型、JWT 鉴权、设备密钥都在库里。
> 需要新增的是：账号/设备生命周期、同步协议、执行面分离、记忆服务。

---

## 1. 现状盘点（事实，不是推测）

### 1.1 形态

```
Electron 壳 ──HTTP/WS──> aioncore（Rust sidecar，SQLite）
     │                        │
   renderer              agent 子进程（claude-code / codex / ACP…）
     │
  web-host（静态站点 + 反代）——浏览器模式才出登录页
```

- 渲染层已经全部走 HTTP（`common/adapter/httpBridge.ts`），不依赖 Electron IPC 也能跑 → **天生支持"连远程后端"**。
- 桌面端 `--local` 启动时鉴权中间件直接注入 `system_default_user`，不弹登录；WebUI 模式才走登录页。
- 也就是说：**"远端 aioncore + 登录"这条链路在内核里已经存在，只是桌面端还不会连远端。**

### 1.2 数据库里已经有的多用户原语

| 表 | 已有能力 | 云化用途 |
|---|---|---|
| `users` | `user_type`（含 `aionpro` 外部账户）、`jwt_secret`、`encryption_secret`、密码哈希 | 账户体系底座 |
| `conversations` / `messages` | 全部带 `user_id`；messages **append-only**（无 `updated_at`） | 天然适合增量同步 |
| `assistants` / `assistant_users` / `assistant_overlays` | 助理级共享、按用户覆盖 | 团队共享助手 |
| `teams` / `team_tasks` / `mailbox` | 多 agent 协作、信箱 | 组织级能力 |
| `remote_agents` | `device_id` / `device_public_key` / `device_token` / `protocol` / `url` | **设备配对与本地节点注册** |
| `assistant_pairing_codes` | 短码授权流程 | 设备/渠道配对复用 |
| `oauth_tokens(server_url)` | 已支持对接外部 IdP/OAuth | 云 SSO |
| `providers` | 各模型 provider 配置与 key | 模型网关迁移 |
| `client_preferences` / `system_settings` | 按 `(user_id, key)` 存储 | 偏好同步 |
| `projects` / `folders` | `resource_uri` 可能是**本机绝对路径** | ⚠️ 多机同步的最大坑 |

### 1.3 本地化资产（不在库里，必须单独设计同步）

| 资产 | 位置 | 同步难度 |
|---|---|---|
| 会话附件/artifact 文件 | `~/.aionui/conversations/*`（353 MB） | 中（对象存储 + 内容寻址） |
| 知识库 vault | `~/Documents/ai8-note`（markdown） | 低（Git/CRDT） |
| memory 目录 | 按**绝对项目路径**派生：`.../projects/-Users-king-code-AI8-work/memory` | ⚠️ 高：换机器路径就变，记忆直接"丢了" |
| skills / MCP 配置 | `~/.aionui` + `~/Ai8Work-config` | 低（JSON LWW） |
| launchd 守护 / 本地 App MCP（闲鱼、微信） | 只能在本机跑 | **不可云化** |

---

## 2. 目标与非目标

**目标**
1. 一个账号，任何设备打开都是同一份会话、同一套助理/技能/偏好。
2. 多人（家庭/团队）可共享指定会话库、知识库、助理，权限可控。
3. 换机 0 配置（模型 key、MCP、cron 都跟着账号走）。
4. 越用越懂用户：显式偏好 + 情景记忆 + 语义检索，且**可查看、可纠正、可遗忘**。

**非目标（第一期不做）**
- 多人实时协作编辑同一会话（消息 append-only，不需要 CRDT 会话）。
- 把本地 App 类 MCP（闲鱼客服台、微信 iLink 守护）搬上云。
- 跨用户共享的"公共大脑"（隐私 + 污染风险，收益为负）。

---

## 3. 总体架构：四层

```
┌─────────────────────────────────────────────────────────────────┐
│  控制面 Control Plane（新服务，Go/TS 均可）                        │
│  账号/OIDC 登录 · 设备配对 · 订阅计费 · 模型网关 · 审计 · 配额       │
└───────────────┬─────────────────────────────┬───────────────────┘
                │ 签发 JWT / 设备令牌          │ /v1/ai/* 模型代理
┌───────────────▼─────────────────┐  ┌────────▼───────────────────┐
│ 数据面 Workspace Store           │  │ 智能面 Memory Service       │
│ aioncore(server) × N             │  │ 抽取管线 · 向量库 · 检索 API │
│ SQLite per workspace / PG 分片    │◄─┤ 偏好卡 · 情景摘要 · 语义知识库│
│ S3/R2：附件、artifact、导出       │  │ 以 MCP 工具暴露给所有 agent  │
└───────────────┬─────────────────┘  └────────────────────────────┘
                │ WS 隧道（出站，无需公网 IP）
┌───────────────▼─────────────────────────────────────────────────┐
│  运行面 Runtime                                                   │
│  A. 云沙箱：每会话一个容器（gVisor/Firecracker），用户卷隔离         │
│  B. 本地节点：用户机器上的 aioncore 作为 executor，能碰本地文件/CLI   │
│  路由：会话级 executor 绑定 + 工具能力探测                          │
└─────────────────────────────────────────────────────────────────┘
```

### 3.1 为什么数据面建议「每工作区一个 aioncore 实例」而不是改造成共享大后端

- aioncore 是 SQLite 单写者，天然不适合一个进程扛 N 个活跃租户的写。
- 现有 API/迁移/加密密钥全是**按库**设计的，一库一实例 = 0 改造、故障隔离、按用户迁走容易。
- 一台 4C8G 跑 20–40 个空闲实例没问题（空闲实例内存 ~50–100 MB），早期完全够。
- 用户量上来后按 `workspace_id` 做一致性哈希分片，路由层不需要改。

> 如果只服务自己/家庭（≤5 个活跃用户），**直接一台 aioncore + 多 user_id** 即可，schema 已经支持，别提前上容器编排。

---

## 4. 账号与设备（解决"换电脑从 0 开始"）

### 4.1 身份

- 主登录：邮箱 OTP + OAuth（GitHub/微信/Apple 任选）。控制面签发 `access(15min) + refresh(30d)` 双 token —— 内核 v0.2.2 已经支持双 token 模型，直接对上。
- `users` 增列：`auth_provider`、`oidc_sub`、`email`、`avatar_url`；外部账户继续复用 `user_type='aionpro'` 的兼容路径。
- 加密：`encryption_secret` 由云端 KMS 包裹后存库；API key 永不以明文下发，设备端解密后仅内存持有。

### 4.2 设备

复用 `remote_agents` 的 `device_public_key / device_token`，新增语义：

1. 新设备安装 → 显示 6 位配对码或扫码。
2. 已登录设备确认 → 控制面下发设备令牌（绑定 `device_id` + 用户）。
3. 设备令牌只能访问该用户名下 workspace；`session_generation` 自增实现"全设备登出"。

### 4.3 桌面端改造点（文件级）

| 文件 | 改动 |
|---|---|
| `packages/web-host/src/backend-launcher.ts` | 增加 `--server <url>` 模式：不拉起本地 aioncore，直连云端 |
| `packages/desktop/src/common/adapter/httpBridge.ts` | baseURL 支持 https + 注入 `Authorization`，401 自动 refresh |
| aioncore 鉴权中间件 | 信任控制面 JWKS 签名（新增 `/api/auth/jwks` 或共享密钥） |
| 桌面 `设置 → 账号` | 登录 / 设备管理 / "此设备作为执行节点"开关 |
| `packages/desktop/src/process/utils/webuiConfig.ts` | 服务器地址写入配置而非硬编码 127.0.0.1 |

---

## 5. 同步协议（最难的一块，先定原则）

**原则：服务端是唯一真相（server-authoritative），客户端本地库只做缓存 + 离线队列。**
不要做"双向 CRDT 数据库"，那是最容易把工程拖死的方案。

### 5.1 分实体策略

| 数据 | 策略 | 冲突处理 |
|---|---|---|
| `messages` | append-only 增量拉取，按 `(conversation_id, created_at)` 游标 | 无冲突（只追加） |
| `conversations` | 元数据 LWW（`updated_at` + 服务端时钟）+ 删除墓碑（`deleted_at`） | LWW + 服务端仲裁 |
| 附件/artifact | 内容寻址（SHA-256），S3 存储，本地 LRU 缓存 | 无冲突 |
| 知识库/memory（markdown） | **每文件 Git 化**（服务端为 origin，rebase 冲突弹 UI） | 文件级三方合并 |
| assistants / skills / MCP / cron | 记录级 LWW + `updated_at` | LWW + 冲突提示 |
| `providers`（模型 key） | 只上行，云端 KMS 加密；设备只拿"是否有 key" | 服务端唯一 |
| `projects` / `folders`（路径） | **路径不参与同步**：云端存 `project_id`，设备维护 `project_id → 本地路径` 映射表 | 设备本地表 |

> ⚠️ 两个必须先修的历史债：
> 1. **memory 目录按绝对路径派生**（`projects/-Users-king-code-AI8-work/memory`）→ 必须改成 `projects/<project_id>/memory`，否则换机/换目录记忆立刻断档。
> 2. `projects.resource_uri` 存本机路径 → 拆成 `cloud project` 与 `device_path` 两层，否则 A 机的路径到 B 机就是坏链。

### 5.2 多设备同时写同一会话

- 会话级软锁：一方进入"运行中"状态时其它设备只读（通过 WS 广播 `conversation.lock`）。
- 消息本身无冲突：两个设备各自的 agent 回复按 `created_at` 排序即可（和现在多标签页行为一致）。

### 5.3 首次迁移（老用户/你自己）

```
aioncore server --import <sqlite> --conversations-dir <dir>
```
一次性上传：库 189 MB（压缩后 ~40 MB）+ 会话目录 353 MB（大量可去重的截图/附件，内容寻址后预计 <150 MB）。
迁移时重建 memory 目录 key（见 5.1）。

---

## 6. 执行面：agent 到底在哪跑

这是 AI8 与豆包最大的结构性差别 —— 你的 agent 要碰本地文件、跑 claude-code/codex CLI、调用闲鱼客服台和微信守护进程，**这些无法搬进云**。

### 6.1 双执行器

| | 云沙箱 | 本地节点 |
|---|---|---|
| 用户场景 | 手机/网页/新设备/纯问答 | 代码、本地文件、本地 MCP、定时任务 |
| 实现 | 每会话容器，挂载用户 workspace 卷，egress 白名单 | 设备侧 aioncore 以 WS 出站长连，接收任务 |
| 工具 | 云侧 MCP only | 全部本地工具 |
| 密钥 | **不进沙箱**，由模型网关换发短时 token | 设备本地解密 |

### 6.2 路由

- 会话创建时选 executor（可改），默认：检测会话是否引用本地路径/MCP → 是则必须本地节点。
- 离线设备：任务入队，设备上线补跑；cron 任务按 executor 归属调度。

### 6.3 安全基线

- 沙箱：gVisor（或 Firecracker），只读根 + 用户卷可写，禁 ptrace，禁出网除网关。
- 每用户独立卷命名空间，路径穿越校验。
- 模型网关统一出口：按用户配额限流、记录用量、可审计；这也是"云端统一配 key、换机不用重填"的实现方式。

---

## 7. 云端大脑（记忆系统）设计

**不要训练/微调一个"你的模型"** —— 收益低、成本高、无法解释、无法遗忘。正确做法是**分层记忆 + 检索注入**。

### 7.1 五层

| 层 | 内容 | 写入时机 | 能否手改 |
|---|---|---|---|
| L0 原文 | 会话 messages | 实时 | 否 |
| L1 偏好卡 | 称呼、语气、报价口径、禁忌、常用工作流 | 显式"记住这个" + 抽取候选 | ✅ 必做 UI |
| L2 情景摘要 | 每会话/每天：主题、结论、待办、涉及项目 | 会话结束 / 每日 cron | 可编辑 |
| L3 语义知识库 | 笔记、文档 chunk + embedding | 导入 + 增量 | ✅ |
| L4 程序性记忆 | 成功的多步操作 → 沉淀为 skill | 用户确认后 | ✅ |

### 7.2 写入闸门（决定"越用越聪明"还是"越用越蠢"）

```
候选抽取 → 去重（与已有记忆向量相似度）→ 冲突检测（新旧矛盾）→
置信度打分 → 低分进"待确认"队列 → 用户确认/自动过期
```

- 每条记忆带 `source_conversation_id`、`confidence`、`last_used_at`、`expires_at`。
- 检索注入预算：偏好卡全量（很小）+ 摘要 top-k + 知识库 top-k，总 token 上限硬约束。
- 提供"它记住了什么"页面：搜索、编辑、删除、导出。**这是产品信任的分水岭。**

### 7.3 检索

- hybrid：BM25（SQLite FTS5 或 OpenSearch）+ 向量（pgvector / Qdrant）+ 时间衰减 + 重要性加权。
- 以 MCP 工具暴露：`memory_search` / `memory_write` / `profile_get` —— 你现在 `recall-mcp` 已经验证了这个模式，云化就是把它变成服务端实现（一次实现，桌面/网页/渠道全可用）。
- 隔离：**按 user_id / workspace_id 硬隔离**，索引层物理分库，禁止跨用户检索。

### 7.4 评测（别跳过）

留 20–30 条回归问题（"我常去的场馆""上次这个 itemId 报多少价"），每次改抽取/检索策略先跑分。
没有评测的记忆系统，三个月后一定会变成上下文污染源。

---

## 8. 多人共享（不只是多设备）

- 新增 `workspace`（团队/家庭）概念，或直接复用 `teams`。
- `conversation_shares(conversation_id, user_id, role)`：只读/可继续对话。
- 共享知识库：ACL 到目录/文件级；共享 KB 与个人 KB 检索时合并排序。
- 助理共享已有 `assistant_users`，补 UI 即可。
- 审计：谁在哪个 workspace 用了哪个模型、花了多少 token。

---

## 9. 演进路线（每期独立可上线）

| 期 | 内容 | 产出 | 估时（1 人） |
|---|---|---|---|
| P0 | 控制面账号 + 云端单实例 aioncore + 桌面 `--server` + 设备配对 | 换机登录即可看到全部会话 | 2–3 周 |
| P1 | 同步引擎（messages 增量 / 配置 LWW / memory 重新按 project_id）+ 迁移工具 + 附件上 S3 | 多设备真正共享，离线可用 | 3–4 周 |
| P2 | 本地节点 WS 隧道 + 云沙箱 + 模型网关 | 手机/网页也能用；key 不用重配 | 4–6 周 |
| P3 | 记忆服务（L1–L3）+ 记忆管理 UI + 评测集 | "越用越懂你" | 4–6 周（持续迭代） |

**P0 就可以解决你说的 90% 痛点**（换电脑从 0 开始、对话不共享），并且几乎不动内核代码。

---

## 10. 成本与选型（早期）

| 组件 | 选型 | 备注 |
|---|---|---|
| 计算 | 1× 4C8G VPS（Docker Compose） | 20–40 个 workspace 实例够用 |
| 数据库 | 每 workspace SQLite（WAL）→ 后期 PG 分片 | 不建议一上来上 PG 迁 schema |
| 对象存储 | Cloudflare R2 | 出网免费，附件成本极低 |
| 向量 | pgvector 或 Qdrant（单机） | 百万级 chunk 单机足够 |
| 反代/TLS | Caddy | 自动证书 |
| 观测 | Sentry + OTel | 已有 Sentry 接入 |

早期总成本约 **$40–100/月**，用户过百再考虑 K8s 与沙箱池化。

---

## 11. 明确不做

1. 不做跨用户的"公共大脑"。
2. 不做消息级双向 CRDT。
3. 不把本地 App 类 MCP 搬上云（闲鱼/微信只能本地节点跑）。
4. 不给每个用户起一套 K8s namespace（早期过度设计）。
5. 不在没有记忆评测集的情况下上线自动记忆写入。

---

## 12. 风险清单（都是踩过的/可预见的）

| 风险 | 说明 | 对策 |
|---|---|---|
| SQLite 单写 | 一个实例多设备并发写 | 会话级锁 + 服务端串行化；分实例 |
| 绝对路径 | projects/folders/memory 依赖本机路径 | 全部改为 ID + 设备映射表 |
| 密钥泄露 | `providers` 表存 key | KMS 包裹 + 网关代理 + 不下发明文 |
| 内核升级 | 换 aioncore 需重签名（已踩坑） | 云侧用官方 Linux 包，无签名问题；桌面本地节点继续用脚本 |
| 记忆污染 | 错误记忆被反复注入 | 置信度 + 待确认队列 + 遗忘机制 + 评测 |

---

## 13. 登录入口与首登同步 UX（"点登录就同步"的正确打开方式）

### 13.1 入口

侧栏 footer 已经有槽位：`Sider/SiderFooter.tsx` 的 `showLogout / onLogoutClick`，但 `Sider/index.tsx:43` 只在 **Web 模式且已登录** 时才显示。
桌面端要做的只是把条件反过来：

```ts
// Sider/index.tsx
const showLogin  = !authenticated;            // 未登录 → 显示"登录"
const showLogout = authenticated;             // 已登录 → 显示"退出登录"
```

UI：未登录显示人形图标 + "登录"，已登录显示头像 + 名字（点击进账号页）。不要用首次启动弹窗拦截，游客模式必须保留。

### 13.2 不能"登录即盲同步"——五个会真实发生的失败

1. **两端都有数据**：盲拉→覆盖掉本机最近的会话；盲推→覆盖掉另一台机器的。静默丢数据，且不可恢复。
2. **189 MB 库 + 353 MB 会话目录**：一次性上传要几分钟到十几分钟，弱网断点重来，首登体验直接崩。
3. **机器绑定状态被一并上传**：`projects.resource_uri` 的绝对路径、按路径派生的 memory 目录、cron 里调本地 MCP 的任务、launchd 守护——到新机器全是坏链，cron 每 5 分钟报错一次。
4. **密钥与隐私**：`providers` 的模型 key、`oauth_tokens`、MCP 的闲鱼/微信凭据，未经确认就上行是安全事故。
5. **SQLite 运行中直接拷贝** = WAL 不一致快照，可能坏库。必须 checkpoint 或走 API 分页导出。

### 13.3 正确流程：三态探测 + 合并向导

```
点击登录 → 认证成功
   → GET /api/sync/state（返回 counts：conversations/messages/files/assistants/skills/settings，双向）
   → 三选一：
      A. 云端为空、本地有数据 → 「导入本机到账号」（推荐，默认选中）
      B. 本机为空（新设备）    → 自动拉清单，按需水合（先最近 30 天 + 缩略图，文件点开再下）
      C. 两端都有数据          → 「合并模式」：
                                 同 id 会话以服务端为基准、本地追加差异消息；
                                 本地独有会话上行并保留原 id；
                                 同 id 配置冲突 → 列出让用户选（不静默覆盖）
   → 后台增量任务（托盘进度、可暂停、断点续传、逐条 checkpoint）
   → 完成页：导入 N 个会话 / 跳过 M 项机器绑定数据
```

关键实现细节：

- **粒度**：按 conversation 导入/导出，幂等键用原 `conversation_id`（UUID）；文件按 `sha256` 内容寻址，天然去重（353 MB 里截图重复率很高）。
- **不搬 SQLite 文件**，走 aioncore 的 REST 分页导出/导入，保证迁移和 schema 升级走同一套路径。
- **先小后大**：先同步元数据（会话标题/时间/助理），正文和附件懒加载；首登 10 秒内能看到历史列表。
- **可撤销**：导入前本地库做一次自动备份（`aionui-backend.db.bak-<ts>`），提供"回滚到登录前"。
- **配额与提示**：开始前显示"将上传约 X MB / N 个会话"，支持"仅最近 90 天"。

### 13.4 哪些绝不上行（或需显式开关）

| 数据 | 处理 |
|---|---|
| `projects.resource_uri` / `folders` 绝对路径 | 不上行，落地为设备本地映射 |
| memory 目录（按路径派生） | 上线前改为 `projects/<project_id>/memory` 后上行 |
| cron 调本地 MCP 的任务 | 上行但**默认禁用**，新设备提示"该任务依赖仅本机可用的能力" |
| launchd / 守护进程状态 | 不上行 |
| providers key / oauth_tokens | 默认不上行；提供"托管到云端（推荐，换机免重配）"开关 |
| MCP 凭据 | 默认为设备本地，按 MCP 粒度可勾选同步 |

### 13.5 "登录效益最大化"的真正杠杆（不是同步本身）

同步是底座，用户感知最强的其实是：

1. **云端模型 key**：换机不用再填 5 个 provider → 感知最强，成本由网关统一结算。
2. **跨设备续聊**：手机/网页打开同一会话继续，会话级锁保证不打架。
3. **记忆跟着账号走**：`project_id` 重键后，"我记得你"跨设备成立。
4. **共享知识库/助理**：多人场景的价值点。
5. **本地节点开关**：在新机器上"把此设备作为执行节点"，远程派活。

建议在完成页把这 5 项做成勾选清单（默认开启同步与记忆，密钥托管需单独确认），比单纯"已同步 372 个会话"更能体现登录价值。

### 13.6 落地清单

| 位置 | 改动 |
|---|---|
| `Sider/SiderFooter.tsx` | 增加 `showLogin / onLoginClick`，头像+名字态 |
| `Sider/index.tsx` | 放开桌面端登录按钮；登录后触发 `SyncSetup` 向导 |
| 新增 `pages/auth/AuthModal.tsx` | 复用 WebUI 登录页表单（邮箱 OTP / OAuth / 设备配对码） |
| 新增 `pages/sync/SyncSetup.tsx` | 三态探测 → 策略选择 → 进度 → 完成清单 |
| aioncore | `GET /api/sync/state`、`POST /api/sync/import|export`（分页、幂等）、WS 进度事件 |
| 迁移工具 | `aioncore server --import <sqlite> --conversations <dir>`，含路径重写与 memory 重键 |

### 13.7 过渡方案：换机迁移 CLI（S5a，已完成）

服务端 sync API 没做之前，用 `scripts/ai8/workspace-bundle.mjs` 先把痛点堵上：
导出快照 JSON → 拷到新机 → 预演合并计划 → 合并进库。

- 完整手册：[`workspace-bundle.md`](./workspace-bundle.md)
- 决策逻辑与界面共用：`packages/desktop/src/common/workspaceBundle/mergePlanCore.mjs`
- 自测：`bash scripts/ai8/test-workspace-bundle.sh`（62 项断言）

它**不是**同步引擎，S6 才是；但它的合并引擎（三态判定 + 幂等追加）就是 S5b 的核心，
S5b 只是把「文件搬运」换成「HTTP 分页搬运」，并要求 aioncore 提供
`GET /api/sync/state`、`POST /api/sync/import|export`。

#### 13.7.1 图形入口：迁移向导（S5b′）

CLI 之后补了设置页「迁移与备份」，让不想开终端的人也能用：

| 步骤 | 位置 | 是否写库 |
|---|---|---|
| 1. 选快照文件 | 设置 → 迁移与备份 → 选择快照 | ❌ 纯读 |
| 2. 三态预览 | 同一页，显示情况/新增/追加/样例 | ❌ 纯读 |
| 3. 应用 | 点「应用并重启后导入」 | ❌ 只写一条待办 |
| 4. 真正合并 | 下次启动、**aioncore 启动之前** | ✅ 纯追加 |

第 4 步的位置是刻意的：数据库由 aioncore 进程独占，主进程虽然也能用 `node:sqlite`
写进去（WAL 允许多进程），但 aioncore 的缓存不会失效，界面上看不到新数据，还可能被
它回写覆盖。与其赌缓存行为，不如把写入挪到「库里没有别人」的那一瞬间——
`index.ts` 的 `startBackend()` 里、`backendManager.start()` 之前。
启动钩子全程 try/catch：**一次迁移的失败绝不能把应用卡在启动阶段**。

三层代码分工（同一条链路，只有一份实现）：

```
mergePlanCore.mjs   纯决策（三态判定 / 幂等追加 / 字段清洗）   ← 可穷举测试
bundleIO.mjs        决策 → SQLite（读快照、读索引、纯追加写入）
sqliteDriver.mjs    用哪个驱动开库（node:sqlite / bun / better-sqlite3 / sqlite3 CLI）
  ├─ scripts/ai8/workspace-bundle.mjs      CLI 外壳
  └─ process/services/workspaceMigration.ts 桌面端外壳（IPC）
```

---

## 13.5 实现进度（随代码更新）

| 阶段 | 内容 | 状态 | 入口 |
|---|---|---|---|
| S1 | 自托管部署包（install.sh / systemd / nginx / Docker / 备份 / 自检） | ✅ 完成 | `deploy/selfhost/` |
| S2 | 客户端「服务器档案」：多服务器登记、双地址、探活、自动择路 | ✅ 完成 | 设置 → 服务器 |
| S3 | 侧栏账号/登录入口（未配置时显示「登录 / 同步」） | ✅ 完成 | 侧栏底部，设置按钮旁 |
| S4 | 桌面端连接远端服务器（远程工作区窗口 + 独立 session） | ✅ 完成 | 侧栏账号入口 / 设置 → 服务器 |
| S4b | 角色模型：区分「数据中心」与「执行节点」 | ✅ 完成 | 设置 → 服务器 → 用途 |
| S4c | 数据中心统一派活到各 PC（入站 agent + 任务队列） | ⏳ 待上游协议 | — |
| S5a | 工作区快照导出/导入（三态判定 + 幂等合并） | ✅ 完成 | [`workspace-bundle.md`](./workspace-bundle.md) / `scripts/ai8/workspace-bundle.mjs` |
| S5b′ | 图形化迁移向导：选快照 → 三态预览 → 重启前合并 | ✅ 完成 | 设置 → 迁移与备份 |
| S5b | 首登自动同步向导（需要服务端 import/export API） | ⏳ 待上游 API | — |
| S6 | 多端协作：执行环境 / 调度中心 / 设备注册 / 派单 / 远程审批 | ✅ 完成（S6-i、S6-j、S6-k 待做） | [`multi-device-architecture.md`](./multi-device-architecture.md) |
| S6 | 同步引擎（消息增量 / 配置 LWW / 附件内容寻址） | ⏳ 待做 | — |
| S7 | 记忆服务（分层 + 闸门 + 检索 MCP） | ⏳ 待做 | — |

### S2 客户端实现说明

| 文件 | 职责 |
|---|---|
| `packages/desktop/src/common/types/serverProfile.ts` | 纯逻辑：地址规范化、内网判定、入口排序、草稿校验、存档解析（可单测） |
| `packages/desktop/src/common/types/serverProfile.test.ts` | 单测（vitest，29 项断言） |
| `packages/desktop/src/renderer/services/serverProfileStore.ts` | localStorage 持久化 + 订阅 + 探活（`probeServer` / `probeProfile`） |
| `packages/desktop/src/renderer/pages/settings/ServerSettings.tsx` | 设置 → 服务器 页面 |
| `Sider/SiderFooter.tsx` + `Sider/index.tsx` | 侧栏底部账号入口 |

几个刻意的选择：

1. **档案存 localStorage 而非账号配置**——「连哪台服务器」是设备属性（家里台式机走内网、笔记本走外网），
   不该跨设备同步；同步的是服务器上的数据，不是"连哪儿"。
2. **地址自动规范化**——允许省略协议（`192.168.1.10:25808` → `http://...`），统一去尾斜杠，
   丢弃 query/hash，拒绝非 http(s)。单标签主机名（`nas`）视为合法，自托管很常见。
3. **双地址自动择路**——`listServerEntries` 按"上次成功的入口 → 内网 → 外网"排序，
   `probeProfile` 逐个尝试，第一个可达即命中；成功后写回 `preferredEntry`。
4. **探活用 `mode: 'no-cors'`**——自托管服务器默认不会给桌面端 origin 开 CORS，
   普通 fetch 会被拦成网络错误，无法区分"服务器挂了"和"被 CORS 拦了"。
   no-cors 下只要能建连拿到响应就 resolve，足以判断存活（代价是读不到状态码）。
5. **明文 HTTP 提示只在公网地址上出现**——内网 `192.168.x` 用 http 是常态，不该一直报警。

### S3 侧栏入口行为

| 运行形态 | 未登录 / 未配置 | 已配置 |
|---|---|---|
| Web 端 | 显示「登录 / 同步」，点击跳 `/login`（服务器自带的登录页） | 已登录显示「退出登录」（原有行为） |
| 桌面端 | 显示「登录 / 同步」，点击进 设置 → 服务器 | 显示服务器名 + 地址 + 连接状态点 |

状态点：绿 = 最近一次连接成功，橙 = 尚未连通。
桌面端已配置服务器时，点击账号入口 = 直接打开该服务器的远程工作区窗口（见 S4）。

### S4 远程工作区窗口

代码位置：

| 文件 | 职责 |
|---|---|
| `packages/desktop/src/process/services/remoteServerWindow.ts` | 创建/复用/关闭远程窗口，独立 session，导航与弹窗白名单 |
| `packages/desktop/src/process/bridge/remoteServerBridge.ts` | IPC：`remote-server.open / close / list` |
| `common/adapter/ipcBridge.ts` | `remoteServer` 通道定义 |
| `pages/settings/ServerSettings.tsx` | 行操作「打开工作区」 |
| `Sider/index.tsx` | 点击账号入口直接打开 |
| `src/index.ts` | `before-quit` 关闭全部远程窗口 |

**为什么是「独立窗口加载服务器自身的 WebUI」，而不是把 desktop renderer 指到远端？**

1. **鉴权是 cookie 会话**。renderer 跨源请求远端属于第三方 cookie，现代浏览器含 Electron 一律拦截；
   而 aioncore 也不发 CORS 头，`credentials: 'include'` 必然失败。
2. **即使做本地反代**（把远端映射到 `127.0.0.1`，复用 `web-host/static-server` 的做法），
   还要处理 TLS、WebSocket 升级、`Set-Cookie` 的 `Domain`/`Secure` 改写，维护成本高且脆弱。
3. **服务器本来就会托管完整 Web UI**（`web-host`）。直接加载它：登录页、会话列表、
   WebSocket、token 刷新全部原生工作，**零协议改造**，也不碰任何上游业务代码。

代价与边界（写清楚，不藏）：

- **执行位置由档案用途决定，不由「是不是远程」决定**（见 §15.1 角色模型）。
  连到一台「执行节点」上，任务就在那台机器上跑，可以用它的本地文件与本地 MCP；
  连到一台「数据中心」，任务在数据中心上跑，用不到任何 PC 的本地工具。
  这正是「云端大脑 + 本地手脚」的分工。
- 每个档案使用独立 session（`persist:ai8-server-<profileId>`），
  不同服务器的登录态互不干扰，卸载档案后也不会串号。
- 导航被限制在该服务器源内，外链一律交给系统浏览器；
  只允许 `http/https`，`javascript:`/`data:`/`file:` 在规范化阶段就被拒绝。

### 15.1 角色模型：任务到底在哪台机器上执行

这是踩过一次坑后修正的结论。最初的描述「远程窗口里的 agent 在服务器上执行」
只说对了一半，容易误导成「连上服务器就能用家里 PC 的本地 MCP」——那是做不到的。

**关键事实（已用二进制实测确认）**：aioncore 只实现了 remote-agent 协议中的
**客户端一侧**（`/api/remote-agents/*`、`hello` 握手），没有实现「被调度」的
网关一侧（二进制里没有任何 `hello-ok` / 入站 agent 服务端）。因此
**中心端无法主动把任务推给某台 PC**。

能成立、且不需要改协议的做法是：**让每台 PC 自己成为可远程登录的执行节点。**

| 角色 | 典型部署 | 任务在哪执行 | 能否用本地 MCP |
|---|---|---|---|
| `hub` 数据中心 | NAS / VPS | 该服务器 | ❌ |
| `executor` 执行节点 | 你的某台电脑，开着「Web 服务」 | **那台电脑** | ✅ |
| `both` | 单机自托管 | 本机 | ✅ |

所以「在手机上给书房那台 Mac 派活」的正确链路是：

```
手机 / 任意设备  ──HTTP──▶  书房 Mac 的 WebUI（执行节点档案）
                                   │ agent 在这台 Mac 上跑
                                   └─▶ 本地 MCP：闲鱼客服台 / 微信 iLink / 本地 CLI
NAS / VPS（数据中心档案）── 只负责会话与记忆的共享存放
```

**落地方式（zero 代码）**：在每台要做执行节点的电脑上，设置 → Web 界面 → 开启 Web 服务；
然后在任意设备的「设置 → 服务器」里把它的地址加成 `executor` 档案即可。
详见 §15.2。

**未做（需要真正的协议开发）**：由数据中心统一持有任务并按设备路由
（task mailbox / 出站 WS 隧道）。这需要给 aioncore 增加入站 agent 服务端与任务队列，
属于上游协议改动，不能在这个增量分支里硬塞。

### 15.2 把一台电脑变成执行节点（三步，无需改代码）

1. 在那台电脑上：**设置 → Web 界面 → 开启 Web 服务**，记下地址（如 `http://192.168.1.10:25808`）。
   首次开启会提示设置访问密码。
2. 在你要远程操作它的设备上：**设置 → 服务器 → 添加**，
   填名称（如「书房 MacBook」）、内网地址，用途选 **执行节点**。
3. 点侧栏账号入口（或行内「打开工作区」）→ 弹出该电脑的工作区窗口 → 登录。

此时你在手机上发的每条消息，都由**那台电脑**的 agent 执行，
因此它的本地 MCP（闲鱼客服台、微信 iLink）、本地文件、本地 CLI 全部可用。

再加一台 NAS/VPS 作为 `hub` 档案，则：**历史与记忆放 hub，算力与工具留在各台 PC。**

---

## 14. 自托管优先（BYO Server）架构

### 14.1 判断

先做自托管、后做公有云，是正确顺序，理由有三：

1. **信任成本最低**：记忆和会话是最私密的数据，用户自带服务器 = 零信任门槛，和 Immich / Nextcloud / 群晖 Drive 一个模式。
2. **成本结构最优**：你不承担存储和带宽，早期没有固定支出；用户量起来前也不需要多租户、计费、合规。
3. **技术债最小**：公有云无非是"同一份二进制的托管实例"。协议不分裂，未来切换只是客户端多一个服务器档案。

**纪律：一套服务端实现，两种部署形态。** 现在不为公有云做任何多租户设计（不加 tenant 表、不加 workspace 计费、不加共享大脑），避免过度设计。

### 14.2 内核已经具备的能力（实测）

```
aioncore --host 0.0.0.0 --port 8787          # 可对外监听
aioncore --identity-mode webui|local|aionpro # 身份模式
aioncore user set-password --email ...        # 自托管首启引导（无需先通过 HTTP）
aioncore secret                               # 预置存储加密密钥，重启不丢
```

- 构建产物已有 `linux-x64` / `linux-arm64`（`unknown-linux-gnu`），VPS 与群晖（x86_64 / arm64）都覆盖。
- `packages/web-host` 的职责就是"静态 SPA + 反代 `/api/*`、`/login`、`/logout`、`/ws`"——**这层可以被 nginx/宝塔完全替代，不需要 Node 运行时。**

### 14.3 账号模型：账号属于服务器，不属于你

```
客户端 = 服务器档案列表
  [{ name: "家里 NAS",  url: "https://ai8.home.lan",     token },
   { name: "公司 VPS",  url: "https://ai8.example.com",  token }]
```

- 没有全局账号中心。注册/登录发生在**某台服务器**上，凭据存该服务器的 `users` 表。
- 一个客户端可连多台服务器（个人 + 团队），会话/记忆按档案隔离，UI 顶部可切换。
- 这避开了最难的"账号联邦"问题：不做 SSO、不做账号合并，只做服务器切换。

### 14.4 部署形态

**A. 宝塔 / 任意 VPS（推荐，最简单）**

```
/opt/ai8/
├── aioncore            # 单个静态二进制
├── web/                # renderer 构建产物（静态文件）
├── data/               # SQLite + conversations（唯一需要备份的目录）
└── .env                # 端口、加密密钥、数据目录
```

宝塔操作：上传解压 → 添加站点（绑定域名、开 SSL）→ 站点根目录指向 `web/` → 加三条反代规则：

```nginx
location /api/   { proxy_pass http://127.0.0.1:8787; proxy_set_header Host $host; }
location /login  { proxy_pass http://127.0.0.1:8787; }
location /logout { proxy_pass http://127.0.0.1:8787; }
location /ws {
  proxy_pass http://127.0.0.1:8787;
  proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
}
location / { try_files $uri $uri/ /index.html; }
```

加一个 systemd unit 或宝塔"进程守护"托管 `aioncore`，`Restart=always`。首次访问进入初始化向导：设管理员邮箱/密码 → 生成 `encryption_secret` → 关掉开放注册。

**B. 群晖 / NAS（Docker）**

```yaml
services:
  ai8:
    image: ai8work/server:latest       # 内含 aioncore + 静态站点
    ports: ["8787:8787"]
    volumes: ["./ai8-data:/data"]
    environment:
      - AI8_DATA_DIR=/data
      - AI8_PUBLIC_URL=https://ai8.example.com
    restart: unless-stopped
```

一个容器 + 一个卷，备份 = 打包 `/data`。

**C. 一键脚本**（可选）：`curl -fsSL https://get.ai8.work | sh` 完成下载、systemd、Caddy 自动证书。

### 14.5 客户端"选服务器"

- 设置 → 服务器：新增档案（名称 + 地址），先 `GET /api/system/info` 探活并读 `protocol_version`。
- 登录方式：邮箱密码 / 邀请码注册 / 设备配对码（复用 `assistant_pairing_codes`）。
- **双地址**：每条档案可存内网地址（`http://192.168.1.10:8787`）与外网地址，自动探测、失败切换。
- **离线降级**：服务器不可达 → 进入只读本地模式，队列待同步；恢复后自动补推。
- 内网穿透不自己造：文档推荐 Tailscale（首选）、Cloudflare Tunnel、群晖 DDNS + 端口映射三选一。

### 14.6 同步什么、怎么同步

| 数据 | 方式 |
|---|---|
| 会话 / 消息 | append-only，`(conversation_id, seq)` 游标增量；运行中会话由服务端加锁 |
| 记忆 | **事实条目 append-only**（jsonl，每条带 id / supersedes / 来源会话），分歧靠追加而非覆盖 |
| 知识库 | markdown 文件级三方合并，服务端为 origin |
| 配置（助理/技能/cron/偏好） | 记录级 LWW + `updated_at` |
| 附件 | sha256 内容寻址，懒加载 + LRU |
| 绝对路径 | 不上行，设备本地映射表 |

**关键洞察：检索索引是派生状态，不参与同步。** 向量/FTS 索引由每个设备从 markdown 本地重建，所以 NAS 不需要跑 embedding、不需要 GPU。若用户想统一语义检索质量，可选"服务端计算 embedding"（配 API key），但默认关闭。

**这条设计同时让端到端加密成立**：记忆/知识库以密文存服务器时，索引仍可在设备侧构建。可以给"高隐私模式"加一个开关。

### 14.7 运维与安全基线

- 首启向导：建管理员 → 关注册（默认）→ 生成邀请码给家人 → 强制 HTTPS 提示。
- 登录限流 + 失败锁定；所有写操作要求已配对设备令牌。
- `/api/system/info` 返回 `server_version` / `protocol_version` / `min_client`，客户端做握手，不匹配给明确提示而非静默失败。
- 一键导出：`data/` 打包 + SQLite 一致性快照（`VACUUM INTO`），支持定时 rsync 到 NAS 目录。
- 诊断包：版本、日志尾部、库统计，用户可一键导出贴给你——**这是自托管产品最重要的支持手段**。

### 14.8 已知风险与对策

| 风险 | 对策 |
|---|---|
| 版本碎片化（用户长期不升级） | 协议握手 + 客户端提示 + `ai8-server upgrade` 一条命令；破坏性变更走 `protocol_version` 双版本兼容期 |
| 用户把 NAS 直接暴露公网 | 默认只监听内网、向导里明确风险、推荐 Tunnel/Tailscale、内置登录限流 |
| NAT / 无公网 IP | 双地址档案 + 穿透方案文档，不做内置中继 |
| 备份缺失 | 首启即提示配置自动备份；提供 `data/` 导出按钮 |
| 分发合规 | aioncore 为上游二进制，自托管分发同桌面端打包，发布前确认上游许可与再分发条款 |
| 存储膨胀 | 附件配额、去重、冷数据归档；NAS 卷可用空间检查 |

### 14.9 与公有云的衔接

未来公有云 = 同一二进制的托管实例（每用户一个容器 + 一个卷）。届时才引入：控制面（计费/配额/审计）、托管域名、多区域。客户端侧只多一条"AI8 Cloud"服务器档案，**协议与自托管完全一致**，用户也能从公有云迁回自托管（导出 `data/` 即可）。
| 沙箱逃逸 | 用户 agent 跑任意命令 | gVisor + egress 白名单 + 卷隔离 |
| 会话体积 | 353 MB 且持续增长 | 内容寻址去重 + 本地 LRU + 冷数据归档 |
