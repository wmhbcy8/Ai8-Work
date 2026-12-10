#!/bin/sh
# 打开「链接资料库 / 价格口径」编辑器（需要客服台 bridge 在跑）
#   ./open-catalog.sh            # 浏览器打开
#   ./open-catalog.sh print      # 只打印 URL
set -e
CFG="$HOME/XianyuDesk/config/bridge.json"
if [ ! -f "$CFG" ]; then
  echo "找不到 $CFG —— 客服台没启动过？" >&2
  exit 1
fi
TOKEN=$(/usr/bin/python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['token'])" "$CFG")
URL="http://127.0.0.1:17890/catalog-editor?token=$TOKEN"
if [ "${1:-open}" = "print" ]; then
  echo "$URL"
  exit 0
fi
curl -s -m 3 http://127.0.0.1:17890/health >/dev/null || { echo "bridge 没响应，先启动客服台" >&2; exit 1; }
open "$URL"
echo "已打开：$URL"
