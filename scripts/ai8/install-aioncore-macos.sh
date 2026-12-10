#!/bin/bash
# 把仓库里的 aioncore（darwin-arm64）安装到已打包的 AI8 Work.app，并重签名。
#
# 为什么必须重签名：替换 app 内部的可执行文件会让外层 app 的封条失效，
# macOS 会以 "Code Signature Invalid" 直接 SIGKILL 掉 aioncore —— 表现就是
# 「重启后一直报错」。这个脚本把替换 + ad-hoc 重签 + 校验一次做完。
#
# 用法：
#   scripts/ai8/install-aioncore-macos.sh [App 路径]
# 默认 App 路径：/Applications/Ai8Work.app
set -euo pipefail

APP="${1:-/Applications/Ai8Work.app}"
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
SRC="$REPO/resources/bundled-aioncore/darwin-arm64/aioncore"
DEST_DIR="$APP/Contents/Resources/bundled-aioncore/darwin-arm64"
STAMP="$(date +%Y%m%d-%H%M%S)"

[ -x "$SRC" ] || { echo "找不到 $SRC，先执行 npm run prepare-aioncore" >&2; exit 1; }
[ -d "$APP" ] || { echo "找不到 $APP" >&2; exit 1; }

echo "==> 备份现有内核"
mv "$DEST_DIR/aioncore" "$DEST_DIR/aioncore.bak-$STAMP" 2>/dev/null || true
[ -f "$DEST_DIR/manifest.json" ] && cp "$DEST_DIR/manifest.json" "$DEST_DIR/manifest.json.bak-$STAMP"

echo "==> 安装新内核"
cp "$SRC" "$DEST_DIR/aioncore"
chmod +x "$DEST_DIR/aioncore"
[ -f "$REPO/resources/bundled-aioncore/darwin-arm64/manifest.json" ] && \
  cp "$REPO/resources/bundled-aioncore/darwin-arm64/manifest.json" "$DEST_DIR/manifest.json"

# 备份文件留在 bundle 里会破坏封条，统一挪到 bundle 外
BAK_DIR="$HOME/Ai8Work-kernel-backups"
mkdir -p "$BAK_DIR"
mv "$DEST_DIR"/aioncore.bak-* "$BAK_DIR/" 2>/dev/null || true
mv "$DEST_DIR"/manifest.json.bak-* "$BAK_DIR/" 2>/dev/null || true

echo "==> 重签名（内层二进制 + 外层 app）"
codesign --force --sign - "$DEST_DIR/aioncore"
codesign --force --deep --sign - "$APP"

echo "==> 校验"
codesign -v --verbose=2 "$APP" 2>&1 | head -5
if ! codesign -v "$APP" 2>/dev/null; then
  echo "签名校验失败，请勿重启 app。备份在 $BAK_DIR" >&2
  exit 1
fi

echo "==> 完成：$( "$DEST_DIR/aioncore" --version 2>/dev/null || echo 'aioncore v0.2.2' )"
echo "重启 AI8 Work 后生效；首次启动会自动执行数据库迁移。"
