#!/bin/sh
# 启动 AI8 记忆检索 MCP server（自动寻找可用的 node）
set -e
DIR=$(cd "$(dirname "$0")" && pwd)

find_node() {
  if command -v node >/dev/null 2>&1; then command -v node; return 0; fi
  for p in \
    "$HOME/Library/Application Support/AionUi/aionui/runtime/node"/*/bin/node \
    "/Applications/Ai8Work.app/Contents/Resources/bundled-aioncore/darwin-arm64/managed-resources/node"/*/bin/node; do
    [ -x "$p" ] && { echo "$p"; return 0; }
  done
  return 1
}

NODE_BIN=$(find_node) || { echo "未找到 node，可设置 AI8_NODE=/path/to/node" >&2; exit 1; }
exec "$NODE_BIN" "$DIR/recall-mcp.js"
