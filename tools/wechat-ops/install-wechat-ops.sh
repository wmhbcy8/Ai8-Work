#!/bin/sh
# 安装 / 卸载微信运营守护（launchd 常驻）
#   ./install-wechat-ops.sh install
#   ./install-wechat-ops.sh uninstall
#   ./install-wechat-ops.sh status
set -e

DIR=$(cd "$(dirname "$0")" && pwd)
LABEL="com.ai8.wechat-ops"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOGDIR="$HOME/Ai8Work-logs"

find_node() {
  for c in "$HOME/Library/Application Support/AionUi/aionui/runtime/node"/*/bin/node; do
    [ -x "$c" ] && echo "$c" && return
  done
  for c in /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
    [ -x "$c" ] && echo "$c" && return
  done
}

case "${1:-install}" in
  install)
    NODE_BIN=$(find_node)
    [ -z "$NODE_BIN" ] && echo "node not found" && exit 1
    mkdir -p "$LOGDIR" "$HOME/Library/LaunchAgents"
    sed -e "s|__NODE__|$NODE_BIN|g" \
        -e "s|__SCRIPT__|$DIR/wechat-ops.js|g" \
        -e "s|__HOME__|$HOME|g" \
        "$DIR/com.ai8.wechat-ops.plist.template" > "$PLIST"
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    launchctl bootstrap "gui/$(id -u)" "$PLIST"
    launchctl enable "gui/$(id -u)/$LABEL" 2>/dev/null || true
    echo "installed: $PLIST"
    launchctl print "gui/$(id -u)/$LABEL" 2>/dev/null | grep -E "state|pid" | head -3 || true
    ;;
  uninstall)
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    rm -f "$PLIST"
    echo "uninstalled"
    ;;
  status)
    launchctl print "gui/$(id -u)/$LABEL" 2>/dev/null | grep -E "state =|pid =|last exit" || echo "not loaded"
    echo "--- recent log:"
    tail -5 "$LOGDIR/wechat.log" 2>/dev/null || echo "(no log)"
    ;;
  *)
    echo "usage: $0 {install|uninstall|status}"
    exit 1
    ;;
esac
