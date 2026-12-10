#!/bin/sh
# 闲鱼客服台常驻（launchd）
#   ./install-xianyu-ops.sh install|uninstall|status
set -e
DIR=$(cd "$(dirname "$0")" && pwd)
LABEL="com.ai8.xianyu-ops"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOGDIR="$HOME/Ai8Work-logs"

chmod +x "$DIR/run-xianyu-desk.sh" 2>/dev/null || true

case "${1:-install}" in
  install)
    mkdir -p "$LOGDIR" "$HOME/Library/LaunchAgents"
    sed -e "s|__RUNNER__|$DIR/run-xianyu-desk.sh|g" -e "s|__HOME__|$HOME|g" \
      "$DIR/com.ai8.xianyu-ops.plist.template" > "$PLIST"
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    launchctl bootstrap "gui/$(id -u)" "$PLIST"
    launchctl enable "gui/$(id -u)/$LABEL" 2>/dev/null || true
    echo "installed: $PLIST"
    sleep 2
    launchctl print "gui/$(id -u)/$LABEL" 2>/dev/null | grep -E "state =|pid =" || true
    ;;
  uninstall)
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    rm -f "$PLIST"
    echo "uninstalled"
    ;;
  status)
    launchctl print "gui/$(id -u)/$LABEL" 2>/dev/null | grep -E "state =|pid =|last exit" || echo "not loaded"
    echo "--- bridge:"
    curl -s -m 3 http://127.0.0.1:17890/health || echo "(bridge 未响应)"
    echo
    ;;
  *)
    echo "usage: $0 {install|uninstall|status}"; exit 1 ;;
esac
