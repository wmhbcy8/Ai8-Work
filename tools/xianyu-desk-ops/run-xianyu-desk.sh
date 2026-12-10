#!/bin/sh
# 客服台常驻入口：保持 6 个账号窗口 + bridge（17890）
export DESK_OPEN="${DESK_OPEN:-6}"
exec "/Applications/闲鱼客服台.app/Contents/MacOS/闲鱼客服台" "$@"
