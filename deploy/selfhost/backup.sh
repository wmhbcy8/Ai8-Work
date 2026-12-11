#!/usr/bin/env bash
#
# AI8 Work 数据备份（在线一致性快照）
#
#   sudo bash backup.sh --data-dir /var/lib/ai8-work --dest /var/backups/ai8 --keep 7
#
# 产出：<dest>/ai8-backup-YYYYmmdd-HHMMSS.tar.gz
# 内容：SQLite 在线快照（.backup，不锁库）+ conversations/ + 其它配置
# 不含：logs/ 与 *-wal/*-shm（快照已包含其内容）
#
set -euo pipefail

DATA_DIR="${DATA_DIR:-/var/lib/ai8-work}"
DEST="${DEST:-/var/backups/ai8}"
KEEP="${KEEP:-7}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --data-dir) DATA_DIR="${2:?}"; shift 2 ;;
    --dest)     DEST="${2:?}"; shift 2 ;;
    --keep)     KEEP="${2:?}"; shift 2 ;;
    -h|--help)  sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "未知参数: $1" >&2; exit 2 ;;
  esac
done

[[ -d "$DATA_DIR" ]] || { echo "数据目录不存在: $DATA_DIR" >&2; exit 1; }
mkdir -p "$DEST"

TS="$(date +%Y%m%d-%H%M%S)"
OUT="${DEST}/ai8-backup-${TS}.tar.gz"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

STAGE_ROOT="${STAGE}/root"
mkdir -p "$STAGE_ROOT"

echo "[ai8] 快照 SQLite…"
found_db=0
while IFS= read -r -d '' db; do
  found_db=1
  base="$(basename "$db")"
  if command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 "$db" ".backup '${STAGE_ROOT}/${base}'"
  else
    echo "[ai8] 警告：未安装 sqlite3，直接复制 ${base}（可能不一致，建议安装 sqlite3）" >&2
    cp "$db" "${STAGE_ROOT}/${base}"
  fi
done < <(find "$DATA_DIR" -maxdepth 1 -name '*.db' -print0)

[[ "$found_db" == "1" ]] || echo "[ai8] 警告：数据目录下没有找到 .db 文件" >&2

echo "[ai8] 打包会话与配置…"
# 先过滤复制到暂存目录（排除日志与原始库文件），再整体打包，
# 这样 SQLite 快照不会被 --exclude 规则误伤。
tar -cf - \
  --exclude='logs' \
  --exclude='*.db' \
  --exclude='*.db-wal' \
  --exclude='*.db-shm' \
  --exclude='*.log' \
  -C "$DATA_DIR" . \
  | tar -xf - -C "$STAGE_ROOT"

tar -czf "$OUT" -C "$STAGE_ROOT" .

echo "[ai8] 完成: ${OUT} ($(du -h "$OUT" | awk '{print $1}'))"

# 清理旧备份
if [[ "$KEEP" =~ ^[0-9]+$ ]] && [[ "$KEEP" -gt 0 ]]; then
  ls -1t "${DEST}"/ai8-backup-*.tar.gz 2>/dev/null \
    | tail -n +"$((KEEP + 1))" \
    | while IFS= read -r old; do echo "[ai8] 清理旧备份: $old"; rm -f "$old"; done
fi
