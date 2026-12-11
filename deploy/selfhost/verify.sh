#!/usr/bin/env bash
#
# 部署包静态自检（不需要 Linux 服务器，可在 macOS/CI 上运行）
#   bash deploy/selfhost/verify.sh
#
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

fail=0
ok()   { echo "  ✅ $*"; }
bad()  { echo "  ❌ $*"; fail=1; }
warn() { echo "  ⚠️  $*"; }

echo "1) Shell 语法"
for f in install.sh backup.sh; do
  if bash -n "$f"; then ok "$f"; else bad "$f"; fi
done

echo "2) systemd 单元占位符"
UNIT=systemd/ai8-work.service
for p in '@INSTALL_DIR@' '@DATA_DIR@' '@PORT@' '@USER@' '@BIND_FLAG@' '@CONF_DIR@'; do
  grep -q -- "$p" "$UNIT" && ok "$p 存在" || bad "$p 缺失"
done

echo "3) 单元渲染（模拟 install.sh 的 sed）"
rendered="$(sed -e 's|@INSTALL_DIR@|/opt/ai8-work|g' \
                -e 's|@DATA_DIR@|/var/lib/ai8-work|g' \
                -e 's|@PORT@|25808|g' \
                -e 's|@USER@|ai8|g' \
                -e 's|@CONF_DIR@|/etc/ai8-work|g' \
                -e 's|@BIND_FLAG@||g' "$UNIT")"
if echo "$rendered" | grep -q '@'; then bad "渲染后仍含占位符"; else ok "无残留占位符"; fi
echo "$rendered" | grep -q 'ExecStart=/opt/ai8-work/aionui-web start' && ok "ExecStart 正确" || bad "ExecStart 异常"
echo "$rendered" | grep -q -- '--data-dir /var/lib/ai8-work' && ok "数据目录参数正确" || bad "数据目录参数异常"

echo "4) Nginx 关键指令（否则表现为：能登录但对话不动 / 回复憋到最后）"
NG=nginx/ai8-work.conf
grep -q 'proxy_set_header Upgrade' "$NG"        && ok "WebSocket Upgrade" || bad "缺少 Upgrade"
grep -q 'proxy_buffering off' "$NG"             && ok "SSE 不缓冲"       || bad "缺少 proxy_buffering off"
grep -q 'client_max_body_size' "$NG"            && ok "上传大小限制"      || bad "缺少 client_max_body_size"
grep -q 'map \$http_upgrade \$connection_upgrade' "$NG" && ok "connection_upgrade map" || bad "缺少 map"

echo "5) Docker"
if command -v docker >/dev/null 2>&1; then
  ( cd docker && VERSION=0.0.0 docker compose config -q ) && ok "compose 可解析" || bad "compose 解析失败"
else
  echo "  ⏭  未安装 docker，跳过"
fi
grep -q 'HEALTHCHECK' docker/Dockerfile && ok "Dockerfile healthcheck" || bad "缺少 healthcheck"

echo "6) 健康检查端点与架构命名一致性"
# 统一口径：所有探活都打 /api/auth/user。
# 已登录返回 200，未登录返回 401——401 恰恰证明服务活着，所以健康检查要接受它。
# /api/auth/status 虽然也存在（恒返回 200），但它不区分登录态，作为口径不如前者，
# 这里锁死一个端点，避免两套探活逻辑平时一致、升级后悄悄不一致。
if grep -rq --exclude=verify.sh 'api/auth/status' .; then
  bad "探活端点不统一（请统一用 /api/auth/user，未登录返回 401 也算健康）"
else
  ok "健康检查端点统一（/api/auth/user）"
fi
# 发布包名用 x86_64/arm64，包内 bundled-aioncore 目录用 x64/arm64
grep -q 'linux-${NODE_ARCH}' install.sh && ok "install.sh 用 NODE_ARCH 定位 aioncore" || bad "install.sh 架构命名不一致"
grep -q 'linux-${ASSET_ARCH}.tar.gz' install.sh && ok "install.sh 用 ASSET_ARCH 拼包名" || bad "包名架构不一致"
grep -q 'linux-${NODE_ARCH}/aioncore' docker/Dockerfile && ok "Dockerfile 用 NODE_ARCH 定位 aioncore" || bad "Dockerfile 架构命名不一致"
# 安装包根目录是 aionui-web/，解包后必须进入子目录
grep -q 'EXTRACT_TMP}/aionui-web' install.sh && ok "install.sh 处理包内子目录" || bad "install.sh 未处理包内子目录"

echo "7) 文档与入口"
[[ -f README.md ]] && ok "部署文档存在" || bad "缺少部署文档"
if grep -q 'deploy/selfhost/README.md' ../../readme.md 2>/dev/null \
  || grep -q 'deploy/selfhost/README.md' ../../README.md 2>/dev/null; then
  ok "主 README 已链接部署文档"
else
  warn "主 README 未链接部署文档"
fi

echo
if [[ "$fail" == "0" ]]; then
  echo "全部通过 ✅"
else
  echo "存在失败项 ❌" >&2
  exit 1
fi
