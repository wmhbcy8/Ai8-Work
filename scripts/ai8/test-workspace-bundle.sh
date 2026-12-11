#!/usr/bin/env bash
# AI8 Work 工作区快照工具（S5a）自测
#
# 为什么要有这个脚本：合并逻辑的正确性没法靠「打开界面看一眼」验证——
# 要证明的是「两边都有数据时不会丢、重复导入不会翻倍、坏文件不会被写进库」，
# 这些只能在真实 SQLite 上跑一遍才算数。
#
# 用法：
#   bash scripts/ai8/test-workspace-bundle.sh
#   AI8_NODE=/path/to/node bash scripts/ai8/test-workspace-bundle.sh
#
# 依赖：sqlite3 命令（造测试数据用）+ node ≥22.5 / bun 之一（跑被测脚本）。
# 全程在临时目录里作业，不会碰你本机的真实数据库。

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
CLI="${SCRIPT_DIR}/workspace-bundle.mjs"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/ai8-bundle-test.XXXXXX")"
KEEP="${KEEP:-0}"

cleanup() {
  if [[ "${KEEP}" == "1" ]]; then
    echo "（保留现场：${WORK}）"
  else
    rm -rf "${WORK}"
  fi
}
trap cleanup EXIT

PASS=0
FAIL=0
CURRENT=""

ok()   { PASS=$((PASS + 1)); printf '  \033[32m✓\033[0m %s\n' "$1"; }
bad()  { FAIL=$((FAIL + 1)); printf '  \033[31m✗\033[0m %s\n' "$1"; }
case_start() { CURRENT="$1"; printf '\n\033[1m%s\033[0m\n' "${CURRENT}"; }

# assert_eq <期望> <实际> <说明>
assert_eq() {
  if [[ "$1" == "$2" ]]; then ok "$3"; else bad "$3 （期望 [$1]，实际 [$2]）"; fi
}
# assert_contains <needle> <haystack> <说明>
assert_contains() {
  if [[ "$2" == *"$1"* ]]; then ok "$3"; else bad "$3 （输出里找不到 [$1]）"; fi
}
# assert_not_contains <needle> <haystack> <说明>
assert_not_contains() {
  if [[ "$2" != *"$1"* ]]; then ok "$3"; else bad "$3 （输出里不该出现 [$1]）"; fi
}
# assert_true <退出码> <说明>
assert_exit() {
  if [[ "$1" == "$2" ]]; then ok "$3"; else bad "$3 （期望退出码 $2，实际 $1）"; fi
}

# ---------------------------------------------------------------------------
# 运行环境
# ---------------------------------------------------------------------------

find_runtime() {
  if [[ -n "${AI8_NODE:-}" ]]; then echo "${AI8_NODE}"; return; fi
  if command -v node >/dev/null 2>&1; then echo "node"; return; fi
  if command -v bun >/dev/null 2>&1; then echo "bun"; return; fi
  # macOS 上没装 node，可以用 Electron 充当 Node
  for app in "/Applications/Ai8Work.app/Contents/MacOS/Ai8Work" "/Applications/AionUi.app/Contents/MacOS/AionUi"; do
    if [[ -x "${app}" ]]; then echo "ELECTRON:${app}"; return; fi
  done
  echo ""
}

RUNTIME="$(find_runtime)"
if [[ -z "${RUNTIME}" ]]; then
  echo "找不到可用的运行时：需要 node ≥22.5 或 bun（也可用 AI8_NODE 指定路径）。" >&2
  exit 1
fi
if [[ "${RUNTIME}" == ELECTRON:* ]]; then
  AI8_RUN=(env ELECTRON_RUN_AS_NODE=1 "${RUNTIME#ELECTRON:}")
elif [[ "${RUNTIME}" == "bun" ]]; then
  AI8_RUN=(bun)
else
  AI8_RUN=("${RUNTIME}")
fi

if ! command -v sqlite3 >/dev/null 2>&1; then
  echo "找不到 sqlite3 命令（造测试数据需要）。" >&2
  exit 1
fi

run_cli() { "${AI8_RUN[@]}" "${CLI}" "$@"; }
sqlq() { sqlite3 "$1" "$2"; }

echo "运行时：${RUNTIME}"
echo "工作区：${WORK}"

# ---------------------------------------------------------------------------
# 测试夹具：一张和真实库同构的小表
# ---------------------------------------------------------------------------

make_schema() {
  cat >"${WORK}/schema.sql" <<'SQL'
CREATE TABLE users (
    id TEXT PRIMARY KEY NOT NULL,
    user_type TEXT NOT NULL DEFAULT 'local' CHECK(user_type IN ('local','aionpro')),
    external_user_id TEXT, username TEXT, email TEXT, password_hash TEXT,
    avatar_path TEXT, jwt_secret TEXT,
    status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','disabled')),
    session_generation INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    last_login INTEGER, adopted_by TEXT, adopted_at INTEGER, encryption_secret TEXT
);
CREATE TABLE conversations (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    extra TEXT NOT NULL DEFAULT '{}',
    model TEXT,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','running','finished')),
    source TEXT, channel_chat_id TEXT,
    pinned INTEGER NOT NULL DEFAULT 0, pinned_at INTEGER,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    project_id TEXT, folder_id TEXT, name_source TEXT, archived_at INTEGER,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE messages (
    id TEXT PRIMARY KEY NOT NULL,
    conversation_id TEXT NOT NULL,
    msg_id TEXT, type TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '{}',
    position TEXT CHECK(position IN ('left','right','center','pop')),
    status TEXT CHECK(status IN ('finish','pending','error','work')),
    hidden INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, backend_turn_id TEXT,
    FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
);
CREATE INDEX idx_messages_conversation ON messages(conversation_id, created_at);
SQL
}

make_db() {
  local path="$1" name="$2"
  rm -f "${path}"
  sqlite3 "${path}" <"${WORK}/schema.sql"
  sqlite3 "${path}" <<SQL
INSERT INTO users (id, user_type, username, email, password_hash, status, created_at, updated_at)
VALUES ('u_local', 'local', 'me', 'me@example.com', 'hash', 'active', 1700000000000, 1700000000000),
       ('u_pro', 'aionpro', 'pro', 'pro@example.com', NULL, 'active', 1700000000001, 1700000000001);
INSERT INTO conversations (id, user_id, name, type, extra, model, status, created_at, updated_at, project_id, folder_id)
VALUES ('c1', 'u_local', '${name} 会话一', 'aionrs', '{}', 'gpt-x', 'finished', 1700000100000, 1700000500000, 'p-abc', 'f-abc'),
       ('c2', 'u_local', '${name} 会话二', 'aionrs', '{}', NULL, 'finished', 1700000200000, 1700000600000, NULL, NULL);
INSERT INTO messages (id, conversation_id, msg_id, type, content, position, status, hidden, created_at, backend_turn_id)
VALUES ('m1', 'c1', 'msg-1', 'text', '{"content":"你好"}', 'right', 'finish', 0, 1700000110000, NULL),
       ('m2', 'c1', 'msg-2', 'text', '{"content":"你好呀"}', 'left',  'finish', 0, 1700000120000, NULL),
       ('m3', 'c1', 'msg-3', 'text', '{"content":"帮我看看"}', 'right', 'finish', 0, 1700000130000, NULL),
       ('m4', 'c2', 'msg-4', 'text', '{"content":"第二条会话"}', 'right', 'finish', 0, 1700000210000, NULL),
       ('m5', 'c2', 'msg-5', 'text', '{"content":"收到"}', 'left',  'finish', 0, 1700000220000, NULL);
SQL
}

make_schema
make_db "${WORK}/a.db" "旧机"
make_db "${WORK}/b.db" "新机"
# 新机是干净状态：清掉业务数据，只留用户
sqlq "${WORK}/b.db" "DELETE FROM messages; DELETE FROM conversations;"

# ---------------------------------------------------------------------------
case_start "1. 基本命令"
# ---------------------------------------------------------------------------

OUT="$(run_cli --help 2>&1)"; RC=$?
assert_exit "${RC}" 0 "--help 正常退出"
assert_contains "export" "${OUT}" "帮助里列出 export"
assert_contains "import" "${OUT}" "帮助里列出 import"

OUT="$(run_cli nosuchcmd 2>&1)"; RC=$?
assert_exit "${RC}" 2 "未知命令返回用法错误码 2"
assert_contains "未知命令" "${OUT}" "未知命令有明确提示"

# ---------------------------------------------------------------------------
case_start "2. export：清洗机器绑定字段"
# ---------------------------------------------------------------------------

OUT="$(run_cli export --db "${WORK}/a.db" --user u_local --out "${WORK}/bundle.json" 2>&1)"; RC=$?
assert_exit "${RC}" 0 "导出成功"
assert_contains "2 个会话" "${OUT}" "导出 2 个会话"
assert_contains "5 条消息" "${OUT}" "导出 5 条消息"

if [[ -f "${WORK}/bundle.json" ]]; then
  ok "快照文件已生成"
else
  bad "快照文件未生成"
fi

assert_not_contains '"project_id":' "$(cat "${WORK}/bundle.json")" "快照里没有 project_id 字段"
assert_not_contains '"folder_id":' "$(cat "${WORK}/bundle.json")" "快照里没有 folder_id 字段"
KEYS="$("${AI8_RUN[@]}" -e '
const b = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const k = Object.keys(b.conversations[0]);
console.log(k.includes("project_id") ? "HAS" : "clean");
' "${WORK}/bundle.json")"
assert_eq "${KEYS}" "clean" "会话对象里确实没有 project_id 键"
assert_contains "droppedFields" "$(cat "${WORK}/bundle.json")" "快照记录了被清洗的字段"
assert_contains "ai8-workspace-bundle" "$(cat "${WORK}/bundle.json")" "带格式标识符"

# 有数据的用户只有一个时，应能自动选中，不必每次写 --user
OUT="$(run_cli export --db "${WORK}/a.db" --out "${WORK}/auto.json" 2>&1)"; RC=$?
assert_exit "${RC}" 0 "唯一有数据的用户可自动识别"
assert_contains "u_local" "${OUT}" "自动选中的是 u_local"
OUT="$(run_cli export --db "${WORK}/a.db" --user nobody --out "${WORK}/x.json" 2>&1)"; RC=$?
assert_exit "${RC}" 1 "未知用户报错"
assert_contains "u_local" "${OUT}" "报错里列出可选用户"

# ---------------------------------------------------------------------------
case_start "3. inspect：只读校验"
# ---------------------------------------------------------------------------

OUT="$(run_cli inspect --in "${WORK}/bundle.json" 2>&1)"; RC=$?
assert_exit "${RC}" 0 "inspect 成功"
assert_contains "2 个会话 / 5 条消息" "${OUT}" "inspect 摘要正确"

OUT="$(run_cli inspect --in "${WORK}/bundle.json" --json 2>&1)"
assert_contains '"messages": 5' "${OUT}" "--json 输出可机读"

# ---------------------------------------------------------------------------
case_start "4. plan：新机为空 → 纯拉取"
# ---------------------------------------------------------------------------

OUT="$(run_cli plan --db "${WORK}/b.db" --user u_local --in "${WORK}/bundle.json" 2>&1)"; RC=$?
assert_exit "${RC}" 0 "plan 成功"
assert_contains "纯拉取" "${OUT}" "识别为纯拉取"
assert_contains "新增 2 个会话" "${OUT}" "计划新增 2 个会话"
assert_eq "$(sqlq "${WORK}/b.db" "SELECT COUNT(*) FROM conversations;")" "0" "plan 没有写入会话"
assert_eq "$(sqlq "${WORK}/b.db" "SELECT COUNT(*) FROM messages;")" "0" "plan 没有写入消息"

# ---------------------------------------------------------------------------
case_start "5. import：导入 + 幂等"
# ---------------------------------------------------------------------------

OUT="$(run_cli import --db "${WORK}/b.db" --user u_local --in "${WORK}/bundle.json" 2>&1)"; RC=$?
assert_exit "${RC}" 0 "导入成功"
assert_contains "2 个会话 / 5 条消息" "${OUT}" "报告导入数量"
assert_eq "$(sqlq "${WORK}/b.db" "SELECT COUNT(*) FROM conversations;")" "2" "会话数为 2"
assert_eq "$(sqlq "${WORK}/b.db" "SELECT COUNT(*) FROM messages;")" "5" "消息数为 5"
assert_eq "$(sqlq "${WORK}/b.db" "SELECT name FROM conversations WHERE id='c1';")" "旧机 会话一" "会话名正确"
assert_eq "$(sqlq "${WORK}/b.db" "SELECT project_id IS NULL FROM conversations WHERE id='c1';")" "1" "project_id 被置空（不留坏链）"
assert_eq "$(sqlq "${WORK}/b.db" "SELECT msg_id FROM messages WHERE id='m2';")" "msg-2" "msg_id 保留"

OUT="$(run_cli import --db "${WORK}/b.db" --user u_local --in "${WORK}/bundle.json" 2>&1)"; RC=$?
assert_exit "${RC}" 0 "重复导入不报错"
assert_contains "没有需要导入的内容" "${OUT}" "重复导入被识别为空操作"
assert_eq "$(sqlq "${WORK}/b.db" "SELECT COUNT(*) FROM messages;")" "5" "重复导入没有翻倍"

# ---------------------------------------------------------------------------
case_start "6. import：两端都有数据 → 只追加、不改写"
# ---------------------------------------------------------------------------

# 模拟「新机本地已经有内容，但快照里那台机器多聊了几句」
sqlq "${WORK}/b.db" "INSERT INTO messages (id, conversation_id, msg_id, type, content, position, status, hidden, created_at)
  VALUES ('mA', 'c1', 'msg-A', 'text', '{\"content\":\"本地独有\"}', 'left', 'finish', 0, 1700000140000);"
"${AI8_RUN[@]}" -e '
const fs = require("fs");
const p = process.argv[1];
const b = JSON.parse(fs.readFileSync(p, "utf8"));
b.conversations[0].messages.push({ id: "m6", conversation_id: "c1", msg_id: "msg-6", type: "text",
  content: "{\"content\":\"快照里多出来的一条\"}", position: "left", status: "finish", hidden: 0, created_at: 1700000150000 });
b.conversations[0].name = "被改过的名字";
fs.writeFileSync(p, JSON.stringify(b));
' "${WORK}/bundle.json"

OUT="$(run_cli plan --db "${WORK}/b.db" --user u_local --in "${WORK}/bundle.json" 2>&1)"
assert_contains "追加 1 条消息" "${OUT}" "plan 识别出需要追加 1 条"
assert_contains "元数据有差异" "${OUT}" "plan 提示元数据差异（不自动覆盖）"

OUT="$(run_cli import --db "${WORK}/b.db" --user u_local --in "${WORK}/bundle.json" 2>&1)"; RC=$?
assert_exit "${RC}" 0 "合并成功"
assert_eq "$(sqlq "${WORK}/b.db" "SELECT COUNT(*) FROM messages;")" "7" "只多了一条（本地 6 条 → 合并后 7 条）"
assert_eq "$(sqlq "${WORK}/b.db" "SELECT content FROM messages WHERE id='mA';")" '{"content":"本地独有"}' "本地独有消息没被动"
assert_eq "$(sqlq "${WORK}/b.db" "SELECT name FROM conversations WHERE id='c1';")" "旧机 会话一" "会话名没被覆盖（需 --refresh-meta）"

# ---------------------------------------------------------------------------
case_start "7. 坏快照必须被拒绝，且不写库"
# ---------------------------------------------------------------------------

BEFORE="$(sqlq "${WORK}/b.db" "SELECT COUNT(*) FROM messages;")"

"${AI8_RUN[@]}" -e '
const fs = require("fs");
const b = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
b.version = 99;
fs.writeFileSync(process.argv[2], JSON.stringify(b));
' "${WORK}/bundle.json" "${WORK}/bad-version.json"
OUT="$(run_cli import --db "${WORK}/b.db" --user u_local --in "${WORK}/bad-version.json" 2>&1)"; RC=$?
assert_exit "${RC}" 1 "版本不匹配被拒绝"
assert_contains "unsupported-version" "${OUT}" "拒绝原因明确"

"${AI8_RUN[@]}" -e '
const fs = require("fs");
const b = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
delete b.conversations[0].messages[0].content;
fs.writeFileSync(process.argv[2], JSON.stringify(b));
' "${WORK}/bundle.json" "${WORK}/bad-message.json"
OUT="$(run_cli import --db "${WORK}/b.db" --user u_local --in "${WORK}/bad-message.json" 2>&1)"; RC=$?
assert_exit "${RC}" 1 "缺字段被拒绝"
assert_contains "bad-message-content" "${OUT}" "拒绝原因明确"

echo '{ this is not json' >"${WORK}/bad-json.json"
OUT="$(run_cli import --db "${WORK}/b.db" --user u_local --in "${WORK}/bad-json.json" 2>&1)"; RC=$?
assert_exit "${RC}" 1 "非法 JSON 被拒绝"

assert_eq "$(sqlq "${WORK}/b.db" "SELECT COUNT(*) FROM messages;")" "${BEFORE}" "三次坏输入都没有改动数据库"

OUT="$(run_cli import --db "${WORK}/b.db" --user u_local 2>&1)"; RC=$?
assert_exit "${RC}" 2 "缺少 --in 是用法错误"

# ---------------------------------------------------------------------------
case_start "8. 运行中保护"
# ---------------------------------------------------------------------------

: >"${WORK}/b.db-wal"
printf 'x' >"${WORK}/b.db-wal"
OUT="$(run_cli import --db "${WORK}/b.db" --user u_local --in "${WORK}/bundle.json" 2>&1)"; RC=$?
assert_exit "${RC}" 1 "检测到 -wal 非空时拒绝写入"
assert_contains "正在运行" "${OUT}" "提示先退出应用"
OUT="$(run_cli import --db "${WORK}/b.db" --user u_local --in "${WORK}/bundle.json" --force 2>&1)"; RC=$?
assert_exit "${RC}" 0 "--force 可以跳过检查"
rm -f "${WORK}/b.db-wal" "${WORK}/b.db-shm"

# ---------------------------------------------------------------------------
case_start "9. sqlite3 命令行驱动（零依赖兜底路径）"
# ---------------------------------------------------------------------------

make_db "${WORK}/c.db" "驱动测试"
sqlq "${WORK}/c.db" "DELETE FROM messages; DELETE FROM conversations;"
OUT="$(run_cli export --db "${WORK}/a.db" --user u_local --out "${WORK}/bundle-c.json" --driver cli 2>&1)"; RC=$?
assert_exit "${RC}" 0 "cli 驱动可以导出"
assert_contains "sqlite3-cli" "${OUT}" "报告使用了 sqlite3 驱动"

OUT="$(run_cli import --db "${WORK}/c.db" --user u_local --in "${WORK}/bundle-c.json" --driver cli 2>&1)"; RC=$?
assert_exit "${RC}" 0 "cli 驱动可以导入"
assert_eq "$(sqlq "${WORK}/c.db" "SELECT COUNT(*) FROM messages;")" "5" "cli 驱动导入数量正确"
assert_eq "$(sqlq "${WORK}/c.db" "SELECT content FROM messages WHERE id='m1';")" '{"content":"你好"}' "cli 驱动内容正确（转义没出错）"

# 单引号是最容易在命令行兜底路径上出错的地方，单独验一次
sqlq "${WORK}/c.db" "INSERT INTO messages (id, conversation_id, msg_id, type, content, position, status, hidden, created_at)
  VALUES ('mQuote', 'c1', 'msg-Q', 'text', '{\"content\":\"他说：''你好''\"}', 'left', 'finish', 0, 1700000160000);"
OUT="$(run_cli export --db "${WORK}/c.db" --user u_local --out "${WORK}/quote.json" --driver cli 2>&1)"; RC=$?
assert_exit "${RC}" 0 "含单引号的导出成功"
assert_contains "他说" "$(cat "${WORK}/quote.json")" "单引号内容没有丢"

OUT="$(run_cli export --db "${WORK}/a.db" --driver nosuch --out "${WORK}/x.json" 2>&1)"; RC=$?
assert_exit "${RC}" 2 "未知驱动名是用法错误"

# ---------------------------------------------------------------------------
case_start "10. 与真实库同构的往返一致性"
# ---------------------------------------------------------------------------

run_cli export --db "${WORK}/a.db" --user u_local --out "${WORK}/rt1.json" --quiet >/dev/null 2>&1
make_db "${WORK}/d.db" "往返"
sqlq "${WORK}/d.db" "DELETE FROM messages; DELETE FROM conversations;"
run_cli import --db "${WORK}/d.db" --user u_local --in "${WORK}/rt1.json" --quiet >/dev/null 2>&1
run_cli export --db "${WORK}/d.db" --user u_local --out "${WORK}/rt2.json" --quiet >/dev/null 2>&1

DIFF="$(sqlite3 "${WORK}/d.db" "
  ATTACH '${WORK}/a.db' AS src;
  SELECT (SELECT COUNT(*) FROM (SELECT id,conversation_id,content,created_at FROM messages EXCEPT SELECT id,conversation_id,content,created_at FROM src.messages))
       + (SELECT COUNT(*) FROM (SELECT id,conversation_id,content,created_at FROM src.messages EXCEPT SELECT id,conversation_id,content,created_at FROM messages));" 2>&1)"
assert_eq "${DIFF}" "0" "往返后消息逐字节一致"

CONV_DIFF="$(sqlite3 "${WORK}/d.db" "
  ATTACH '${WORK}/a.db' AS src;
  SELECT COUNT(*) FROM (SELECT id,name,type,created_at,updated_at FROM conversations EXCEPT SELECT id,name,type,created_at,updated_at FROM src.conversations);")"
assert_eq "${CONV_DIFF}" "0" "往返后会话元数据一致"

# ---------------------------------------------------------------------------
echo ""
echo "======================================"
if [[ ${FAIL} -eq 0 ]]; then
  printf '\033[32m全部通过：%d 项\033[0m\n' "${PASS}"
else
  printf '\033[31m失败 %d 项 / 通过 %d 项\033[0m\n' "${FAIL}" "${PASS}"
fi
echo "======================================"
[[ ${FAIL} -eq 0 ]]
