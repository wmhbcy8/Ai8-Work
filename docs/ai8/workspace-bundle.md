# 换机迁移工具：工作区快照导出 / 合并（S5a）

> 对应架构文档：`cloud-architecture.md` §13（同步与合并）、§13.5（进度）
>
> 代码：`scripts/ai8/workspace-bundle.mjs`（CLI）、
> `packages/desktop/src/common/workspaceBundle/mergePlanCore.mjs`（决策逻辑，界面以后共用同一份）

---

## 1. 这个工具解决什么

服务端的 `GET /api/sync/state`、`POST /api/sync/import|export` 还没有做（见 §13.6），
但「换一台电脑就得从零开始」这个痛点一天都等不了。所以先用最土、最不会出事的办法顶上：

```
旧电脑  ──export──▶  快照 JSON  ──(U 盘 / scp / 微信传文件)──▶  新电脑  ──import──▶  合并进库
```

**它不是「同步」，是一次性搬运。** 搬完之后两台机器的数据各自独立演进，
真正的双向同步要等 S6（消息增量 + 配置 LWW + 附件寻址）。

关键在于：**搬过去之后怎么合并且不丢**。这部分决策逻辑不写在脚本里，
而是抽到了 `mergePlanCore.mjs`——同一个文件同时被脚本和（以后的）同步向导引用，
避免出现「脚本一个算法、界面另一个算法」的分叉。

---

## 2. 三条铁律

| 规则 | 具体做法 | 破坏它会发生什么 |
|---|---|---|
| **消息 append-only** | 只追加本地没有的消息 id，`INSERT OR IGNORE`，绝不 UPDATE/DELETE 已有消息 | 快照是旧的、甚至被人手改过，最坏只是多几条不该有的消息，不会覆盖你的历史 |
| **会话保留原 id** | 会话不换 id，直接沿用 | id 跨设备稳定 → 天然幂等 → 重复导入不会翻倍 |
| **机器绑定字段不带** | `project_id` / `folder_id` 导出时清洗，导入时置 `NULL` | 这两个字段是本机绝对路径的引用，带过去就是坏链（见架构文档 §13.4） |

另外两条「保守到有点笨」的选择：

- **元数据只报告不覆盖**：快照里的会话名/model 与本地不同时，只在 `plan` 里提示「元数据有差异」，
  默认不动本地。因为脚本无从判断「谁改的名字才是用户本意」。确实要刷，加 `--refresh-meta`。
- **`updated_at` 只进不退**：合并时取 `MAX(本地, 快照)`，保证会话列表排序正确，不会把老会话顶到中间。

---

## 3. 三步走

### 第 1 步：旧电脑上导出

```bash
node scripts/ai8/workspace-bundle.mjs export --out ai8.json
```

一般不需要指定数据库路径（会自动探测，见 §7）。输出形如：

```
数据库  .../aionui/aionui-backend.db  (node:sqlite)
用户    system_default_user
已导出  44 个会话 / 67600 条消息
已清洗  project_id, folder_id（本机路径不跨设备）
文件    /Users/me/ai8.json
```

### 第 2 步：新电脑上先预览（不写库）

```bash
node scripts/ai8/workspace-bundle.mjs plan --in ai8.json
```

```
情况    本地为空 → 纯拉取
计划    新增 44 个会话，追加 67600 条消息，已存在 0 个，快照共 44 个会话 / 67600 条消息

新增会话：
  + a1b2c3d4  (1077 条消息)
  ...

这只是预览，没有写入任何数据。
```

**先看这一步的输出再决定要不要导入**，尤其是「情况」这一行：

| 情况 | 含义 | 建议 |
|---|---|---|
| `纯拉取` | 本地一个会话都没有 | 放心导入 |
| `直接导入` | 快照是空的 | 方向反了，应该用 `export` |
| `合并（只追加）` | 两端都有数据 | 正常，导入只会增加不会减少 |
| `无事可做` | 两边都空 | 检查是不是选错了库 |

### 第 3 步：确认后真正导入

```bash
node scripts/ai8/workspace-bundle.mjs import --in ai8.json
```

```
已导入  44 个会话 / 67600 条消息
未改动  本地已有的消息一条都没动（append-only）

重新打开 AI8 Work 即可看到。建议重启后先抽查一个会话的首尾消息。
```

导入前**请先完全退出 AI8 Work**（见 §8「正在运行」一条）。

---

## 4. 命令参考

```
workspace-bundle.mjs <command> [options]

命令
  export    导出本地工作区快照为 JSON 文件
  import    把快照合并进本地数据库（只增不改不删）
  plan      只计算合并计划并打印，不写库（= import --dry-run）
  inspect   校验快照文件并打印摘要
  help      帮助
```

| 选项 | 适用 | 说明 |
|---|---|---|
| `--db <path>` | 全部 | 数据库文件路径。默认自动探测，也可用环境变量 `AI8_DB` |
| `--driver <name>` | 全部 | SQLite 驱动：`auto`（默认）/ `node` / `bun` / `bs3` / `cli`，也可用 `AI8_DB_DRIVER` |
| `--user <value>` | 全部 | 用户 id / username / email。只有一个用户有数据时可省略 |
| `--json` | 全部 | 输出 JSON，便于脚本/CI 消费 |
| `--quiet` | 全部 | 只输出错误 |
| `--out <path>` | export | 输出文件，默认 `./ai8-workspace-<user>-<yyyyMMdd-HHmm>.json` |
| `--include-empty` | export | 一并导出没有消息的空会话 |
| `--compact` | export | 不换行的 JSON，大库文件更小 |
| `--in <path>` | import / plan / inspect | 输入快照文件 |
| `--dry-run` | import | 只打印计划，不写库 |
| `--force` | import | 跳过「AI8 Work 可能正在运行」的检查 |
| `--refresh-meta` | import | 允许把会话名 / model 更新为快照里的值（默认不动本地） |

退出码：`0` 成功 / `1` 出错 / `2` 用法错误。适合包在 shell 脚本里。

**常用组合**

```bash
# 只迁移某个账号
workspace-bundle.mjs export --user me@example.com --out me.json

# 只看看会发生什么，CI 里判定是否要导入
workspace-bundle.mjs plan --in ai8.json --json | jq '{situation, append: .plan.messagesToAppend}'

# 大库：紧凑输出 + 只报告新增数量
workspace-bundle.mjs export --compact --quiet
```

---

## 5. 快照里有什么、没有什么

**有**（`ai8-workspace-bundle` v1）：

| 层级 | 字段 |
|---|---|
| 会话 | `id`、`name`、`type`、`extra`、`model`、`status`、`source`、`pinned`、`created_at`、`updated_at` |
| 消息 | `id`、`conversation_id`、`msg_id`、`type`、`content`、`position`、`status`、`hidden`、`created_at`、`backend_turn_id` |

**没有**（想清楚才没带，不是漏了）：

| 没带的东西 | 原因 | 以后怎么解 |
|---|---|---|
| `project_id` / `folder_id` | 指向本机绝对路径，换机即坏链 | S6 把 `projects.resource_uri` 拆成「云端项目 + 设备路径映射」 |
| `archived_at` / `channel_chat_id` | 纯本机 UI 状态与渠道绑定 | 不需要同步 |
| 附件原文件 | 体积大，必须内容寻址（sha256）才不重复 | S6 附件同步 |
| 记忆目录（markdown） | 需要文件级 3-way merge，不是逐条追加 | S7 记忆服务 |
| 用户表 / 密钥 | 账号属于服务器，不属于快照 | 自托管服务器直接备份 SQLite 即可（`deploy/selfhost/backup.sh`） |
| 搜索索引 / 向量 | **派生数据，不跨设备同步**——这是刻意设计（架构文档 §5） | 本机重建 |

> 一句话：**快照只搬「不可再生」的数据**（你打过的字），派生数据一律本机重建。

---

## 6. 数据安全

- **导入是纯追加**：脚本里没有一条 `DELETE`，没有一条「覆盖式」`UPDATE`（唯一的 UPDATE 是
  `updated_at = MAX(...)` 和可选的 `--refresh-meta`）。
- **坏文件一律拒绝**：`validateBundle` 校验格式标识、版本号、每个会话与消息的必填字段，
  任一不合法就整体拒绝，**一条都不写**。
- **整体事务**：原生驱动下一次导入包在 `BEGIN IMMEDIATE ... COMMIT` 里，中途出错全部回滚。
- **导入前会自动备份提示**：建议先把 `aionui-backend.db` 复制一份（或用 `deploy/selfhost/backup.sh`），
  这是任何动数据库的操作的基本礼貌。

---

## 7. 数据库在哪

脚本按下面的顺序自动探测，第一个存在的就用：

| 优先级 | 路径 |
|---|---|
| 1 | `--db <path>` |
| 2 | `$AI8_DB` |
| 3 | `$AI8_DATA_DIR/aionui/aionui-backend.db` |
| 4 | `/opt/ai8-work/data/aionui/aionui-backend.db`（自建服务器默认 data 目录） |
| 5 | 桌面端 userData：`<userData>/aionui/aionui-backend.db` |

`<userData>` 按平台：

| 平台 | 位置 |
|---|---|
| macOS | `~/Library/Application Support/Ai8Work`（历史版本也可能是 `AionUi`） |
| Windows | `%APPDATA%\Ai8Work` |
| Linux | `~/.config/Ai8Work` 或 `~/.local/share/Ai8Work` |

找不到时脚本会把**整张候选表打印出来**，照着 `--db` 指过去即可。

---

## 8. 常见问题

**导入时提示「检测到数据库仍在被写入（-wal 文件非空）」**

AI8 Work 还开着。它的主进程持有连接，边跑边写同一个库容易抢锁。
**先完全退出应用**再导入。确认另有一个只读的副本在工作时，可以 `--force`。

**提示「没有可用的 SQLite 驱动」**

脚本按 `node:sqlite`（Node ≥ 22.5 自带）→ `bun:sqlite` → `better-sqlite3` → `sqlite3` 命令行 的顺序找。
四个都没有时，装一个 `sqlite3` 命令就够了（macOS 自带，Ubuntu `apt install sqlite3`）。
也可以 `--driver cli` 强制走命令行。

**导出的文件几百 MB，正常吗**

正常。67600 条消息约 168 MB（含工具调用的完整 content）。
U 盘、`scp`、网盘都行；不想传这么大的可以先按会话挑（后续向导会支持）。

**重复导入会不会翻倍**

不会。会话沿用原 id、消息 `INSERT OR IGNORE`，第二次导入会输出「没有需要导入的内容」。

**导入后会话名变成旧的了**

导入不会覆盖名称。只有加了 `--refresh-meta` 才会刷。
如果两边名字不同但你不知道哪个对，可以 `plan` 看「元数据有差异」提示，再手工改。

**`plan` 说 `直接导入`，但我是想拿数据回来**

方向反了：`export` 是「从这台机器取」，`import` 是「往这台机器放」。
在有空数据的那台机器上跑 `export`，在需要数据的那台机器上跑 `import`。

---

## 9. 自测

改动合并逻辑后必须跑这个（`62` 项断言，覆盖幂等、坏文件、单引号转义、驱动兜底、往返一致性）：

```bash
bash scripts/ai8/test-workspace-bundle.sh
```

它会用 `sqlite3` 造两张和真实库同构的小表，在临时目录里跑完整流程，不碰本机真实数据。

纯决策逻辑另有一份单测（`18` 项断言，可直接在 vitest 里跑）：

```bash
npx vitest run packages/desktop/src/common/workspaceBundle/mergePlan.test.ts
```

两份测试都已经进 CI：
`.github/workflows/workspace-bundle-checks.yml`（Node 22 + `sqlite3` 跑 62 项断言，
再用 bun 拉起 vitest 跑 18 项决策单测）。改动 `scripts/ai8/**` 或
`packages/desktop/src/common/workspaceBundle/**` 会自动触发。

---

## 10. 和 S5b 的关系

| | S5a（本文） | S5b′（已上线） | S5b（待做） |
|---|---|---|---|
| 形态 | CLI，手工导出文件 | 设置 → 迁移与备份 图形向导 | 登录后的自动同步 |
| 通道 | 文件 | 同一个文件 | `POST /api/sync/import\|export` |
| 决策逻辑 | `mergePlanCore.mjs` | **同一份** | **同一份** |
| 写库时机 | 命令行当场写（需先退出应用） | 下次启动、aioncore 起来之前 | 服务端分页 | 
| 阻塞点 | 无 | 无 | 需要 aioncore 提供 sync API |

也就是说：S5a 不是临时垃圾，**它的合并引擎就是 S5b 的核心**，S5b 只是把
「文件搬运」换成「HTTP 分页搬运」，并补上三态选择界面（架构文档 §13.3）。

### 图形向导怎么用

1. 旧电脑上按本文 §3 导出一个 `ai8.json`
2. 新电脑：设置 → **迁移与备份** → 选择快照文件 → 看三态预览
3. 点「应用并重启后导入」→ 应用自动重启 → 下次启动时在 aioncore 起来之前完成合并
4. 回到设置页会看到「上次导入完成：新增 N 个会话 / M 条消息」

为什么非要重启：数据库由 aioncore 进程独占，插进去写虽然技术上可行（WAL 支持多进程），
但它的缓存不会失效，界面看不到新数据，还可能被回写覆盖。把写入挪到「库里没别人」的
那一瞬间，是唯一不需要赌缓存行为的地方。

