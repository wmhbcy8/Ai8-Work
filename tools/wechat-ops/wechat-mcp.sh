#!/bin/sh
# wechat-mcp 启动包装：自动挑选可用的 node
set -e
DIR=$(cd "$(dirname "$0")" && pwd)
NODE_BIN=""
for c in "$HOME/Library/Application Support/AionUi/aionui/runtime/node"/*/bin/node; do
  [ -x "$c" ] && NODE_BIN="$c" && break
done
if [ -z "$NODE_BIN" ]; then
  for c in /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
    [ -x "$c" ] && NODE_BIN="$c" && break
  done
fi
if [ -z "$NODE_BIN" ]; then
  echo "node not found" >&2
  exit 127
fi
exec "$NODE_BIN" "$DIR/wechat-mcp.js" "$@"
