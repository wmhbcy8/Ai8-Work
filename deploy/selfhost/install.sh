#!/usr/bin/env bash
#
# AI8 Work self-host installer (Linux x86_64 / arm64)
# Idempotent: re-running upgrades in place and keeps the data directory.
#
set -euo pipefail

APP_NAME="ai8-work"
SERVICE_NAME="ai8-work"
REPO="wmhbcy8/Ai8-Work"
MIRROR="${MIRROR:-https://github.com/${REPO}/releases/download}"
API_URL="https://api.github.com/repos/${REPO}/releases/latest"

VERSION="${VERSION:-latest}"
PORT="${PORT:-25808}"
INSTALL_DIR="${INSTALL_DIR:-/opt/ai8-work}"
DATA_DIR="${DATA_DIR:-/var/lib/ai8-work}"
SERVICE_USER="${SERVICE_USER:-ai8}"
BIND="${BIND:-127.0.0.1}"
NO_START=0
BACKUP_DIR="${BACKUP_DIR:-/var/backups/ai8}"
# 下面三个仅用于离线演练/测试，生产保持默认即可
SYSTEMD_DIR="${AI8_SYSTEMD_DIR:-/etc/systemd/system}"
CONF_DIR="${AI8_CONF_DIR:-/etc/ai8-work}"

BOLD=$'\033[1m'; DIM=$'\033[2m'; RED=$'\033[31m'; GREEN=$'\033[32m'; YELLOW=$'\033[33m'; NC=$'\033[0m'
info()  { echo "${BOLD}[ai8]${NC} $*"; }
warn()  { echo "${YELLOW}[ai8]${NC} $*"; }
die()   { echo "${RED}[ai8]${NC} $*" >&2; exit 1; }

usage() {
  cat <<'EOF'
AI8 Work 自托管安装脚本

  sudo bash install.sh [options]

Options:
  --version <ver>     指定版本（默认 latest）
  --port <n>          监听端口（默认 25808）
  --dir <path>        程序目录（默认 /opt/ai8-work）
  --data-dir <path>   数据目录（默认 /var/lib/ai8-work）
  --bind <addr>       监听地址（默认 127.0.0.1；0.0.0.0 表示直接对外）
  --user <name>       服务运行用户（默认 ai8）
  --no-start          只安装，不启动服务
  --uninstall         停止并卸载程序（保留数据目录）
  -h, --help          显示本帮助

环境变量: MIRROR=<release 下载前缀>  VERSION/PORT/INSTALL_DIR/DATA_DIR/BIND
EOF
}

log() { :; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version)   VERSION="${2:?}"; shift 2 ;;
    --port)      PORT="${2:?}"; shift 2 ;;
    --dir)       INSTALL_DIR="${2:?}"; shift 2 ;;
    --data-dir)  DATA_DIR="${2:?}"; shift 2 ;;
    --bind)      BIND="${2:?}"; shift 2 ;;
    --user)      SERVICE_USER="${2:?}"; shift 2 ;;
    --no-start)  NO_START=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help)   usage; exit 0 ;;
    *) die "未知参数: $1（--help 查看用法）" ;;
  esac
done

# AI8_FAKE_OS / AI8_SKIP_ROOT_CHECK 仅供离线演练脚本使用，生产不要设置
if [[ "${AI8_FAKE_OS:-}" == "Linux" ]]; then
  info "⚠️  演练模式（跳过真实平台与 root 检查）"
else
  [[ "$(uname -s)" == "Linux" ]] || die "本脚本仅支持 Linux；macOS 请直接使用桌面客户端。"
  if [[ $EUID -ne 0 ]]; then
    die "请用 root 运行：sudo bash $0"
  fi
fi

# ---------- uninstall ----------
if [[ "${UNINSTALL:-0}" == "1" ]]; then
  info "停止并卸载 ${APP_NAME} 服务（数据目录 ${DATA_DIR} 保留）"
  systemctl disable --now "${SERVICE_NAME}" 2>/dev/null || true
  rm -f "${SYSTEMD_DIR}/${SERVICE_NAME}.service"
  systemctl daemon-reload || true
  rm -rf "${INSTALL_DIR}"
  info "完成。删除数据请手动执行：rm -rf ${DATA_DIR}"
  exit 0
fi

# ---------- platform ----------
# ASSET_ARCH：发布文件名里的架构（x86_64 / arm64）
# NODE_ARCH ：包内 bundled-aioncore/ 目录名（x64 / arm64，沿用上游打包约定）
case "$(uname -m)" in
  x86_64|amd64)  ASSET_ARCH="x86_64"; NODE_ARCH="x64" ;;
  aarch64|arm64) ASSET_ARCH="arm64";  NODE_ARCH="arm64" ;;
  *) die "不支持的架构: $(uname -m)" ;;
esac

command -v curl >/dev/null 2>&1 || command -v wget >/dev/null 2>&1 \
  || die "需要 curl 或 wget"
command -v tar >/dev/null 2>&1 || die "需要 tar"

fetch() { # fetch <url> <out>
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 --connect-timeout 15 "$1" -o "$2"
  else
    wget -q --tries=3 --timeout=15 -O "$2" "$1"
  fi
}
fetch_stdout() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 --connect-timeout 15 "$1"
  else
    wget -q --tries=3 --timeout=15 -O - "$1"
  fi
}

if [[ "$VERSION" == "latest" ]]; then
  info "解析最新版本…"
  VERSION="$(fetch_stdout "$API_URL" | grep '"tag_name"' | head -1 | sed 's/.*"v\{0,1\}\([^"]*\)".*/\1/')"
  [[ -n "$VERSION" ]] || die "无法获取最新版本，请用 --version 指定"
fi
VERSION="${VERSION#v}"

TARBALL="aionui-web-${VERSION}-linux-${ASSET_ARCH}.tar.gz"
BASE_URL="${MIRROR%/}/v${VERSION}"
info "版本 ${VERSION} / 架构 ${ASSET_ARCH}"
info "下载 ${BASE_URL}/${TARBALL}"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
fetch "${BASE_URL}/${TARBALL}" "${TMP_DIR}/${TARBALL}" || die "下载失败，可用 MIRROR= 指定镜像"

if fetch "${BASE_URL}/${TARBALL}.sha256" "${TMP_DIR}/sum" 2>/dev/null; then
  ( cd "$TMP_DIR" && expected="$(awk '{print $1}' sum)" \
    && actual="$(sha256sum "${TARBALL}" | awk '{print $1}')" \
    && [[ "$expected" == "$actual" ]] ) || die "SHA-256 校验失败"
  info "校验通过"
else
  warn "未找到 .sha256，跳过校验"
fi

# ---------- pre-upgrade backup ----------
if [[ -d "$DATA_DIR" ]] && [[ -n "$(ls -A "$DATA_DIR" 2>/dev/null || true)" ]]; then
  mkdir -p "$BACKUP_DIR"
  SNAP="${BACKUP_DIR}/pre-upgrade-$(date +%Y%m%d-%H%M%S).tar.gz"
  info "升级前备份数据目录 → ${SNAP}"
  tar -czf "$SNAP" -C "$(dirname "$DATA_DIR")" "$(basename "$DATA_DIR")" 2>/dev/null || warn "备份失败（继续安装）"
fi

# ---------- install ----------
info "安装到 ${INSTALL_DIR}"
if id "$SERVICE_USER" >/dev/null 2>&1; then :; else
  useradd -r -s /usr/sbin/nologin "$SERVICE_USER"
fi

systemctl stop "${SERVICE_NAME}" 2>/dev/null || true

# tarball 根部是 aionui-web/ 目录，先解到临时目录再整体替换，
# 避免旧版本残留文件混在新版本里。
EXTRACT_TMP="$(mktemp -d)"
tar -xzf "${TMP_DIR}/${TARBALL}" -C "$EXTRACT_TMP"
if [[ -d "${EXTRACT_TMP}/aionui-web" ]]; then
  SRC_DIR="${EXTRACT_TMP}/aionui-web"
else
  SRC_DIR="$EXTRACT_TMP"
fi

mkdir -p "$(dirname "$INSTALL_DIR")"
if [[ -d "$INSTALL_DIR" ]]; then
  OLD_DIR="${INSTALL_DIR}.old.$(date +%s)"
  mv "$INSTALL_DIR" "$OLD_DIR"
  info "已备份旧版本 → ${OLD_DIR}（可手动删除）"
fi
mv "$SRC_DIR" "$INSTALL_DIR"

chmod +x "${INSTALL_DIR}/aionui-web"
BUNDLED="${INSTALL_DIR}/bundled-aioncore/linux-${NODE_ARCH}/aioncore"
if [[ -f "$BUNDLED" ]]; then
  chmod +x "$BUNDLED"
else
  warn "未找到内置 aioncore（${BUNDLED}），服务将依赖系统 PATH 中的 aioncore"
fi
chown -R "${SERVICE_USER}:${SERVICE_USER}" "$INSTALL_DIR"

mkdir -p "$DATA_DIR" "$CONF_DIR"
chown -R "${SERVICE_USER}:${SERVICE_USER}" "$DATA_DIR" 2>/dev/null || true

if [[ ! -f "${CONF_DIR}/ai8-work.env" ]]; then
  cat > "${CONF_DIR}/ai8-work.env" <<EOF
# AI8 Work 服务端环境变量（systemd 读取）
TZ=Asia/Shanghai
EOF
fi

# ---------- systemd ----------
UNIT_SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/systemd/ai8-work.service"
if [[ -f "$UNIT_SRC" ]]; then
  BIND_FLAG=""
  [[ "$BIND" == "0.0.0.0" ]] && BIND_FLAG="--remote"
  sed -e "s|@INSTALL_DIR@|${INSTALL_DIR}|g" \
      -e "s|@DATA_DIR@|${DATA_DIR}|g" \
      -e "s|@PORT@|${PORT}|g" \
      -e "s|@USER@|${SERVICE_USER}|g" \
      -e "s|@BIND_FLAG@|${BIND_FLAG}|g" \
      -e "s|@CONF_DIR@|${CONF_DIR}|g" \
      "$UNIT_SRC" > "${SYSTEMD_DIR}/${SERVICE_NAME}.service"
else
  die "缺少 systemd 单元模板: $UNIT_SRC"
fi

systemctl daemon-reload
systemctl enable "${SERVICE_NAME}"

if [[ "$NO_START" == "1" ]]; then
  info "已安装（未启动）。启动：systemctl start ${SERVICE_NAME}"
  exit 0
fi

systemctl restart "${SERVICE_NAME}"

# ---------- wait for health ----------
# 健康判定：/api/auth/user 是后端真实路由；未登录返回 401/403 也说明服务已就绪，
# 因此只要拿到任何 2xx/401/403 即视为成功（连接失败或 5xx 才继续等）。
HOST_FOR_CHECK="127.0.0.1"
info "等待服务就绪…"
ready=0
for i in $(seq 1 30); do
  if command -v curl >/dev/null 2>&1; then
    code="$(curl -s -o /dev/null -w '%{http_code}' "http://${HOST_FOR_CHECK}:${PORT}/api/auth/user" || true)"
  else
    code="$(wget -q -S -O /dev/null "http://${HOST_FOR_CHECK}:${PORT}/api/auth/user" 2>&1 | awk '/HTTP\//{print $2; exit}' || true)"
  fi
  case "$code" in
    200|204|401|403) ready=1; break ;;
  esac
  sleep 1
done
if [[ "$ready" != "1" ]]; then
  warn "服务未在 30s 内就绪（最后状态码: ${code:-无}）"
  warn "排查：systemctl status ${SERVICE_NAME} / journalctl -u ${SERVICE_NAME} -n 100"
fi

echo
info "安装完成 ✅"
echo
echo "  程序目录 : ${INSTALL_DIR}"
echo "  数据目录 : ${DATA_DIR}"
echo "  监听地址 : ${BIND}:${PORT}"
echo "  服务管理 : systemctl {status|restart|stop} ${SERVICE_NAME}"
echo "  查看日志 : journalctl -u ${SERVICE_NAME} -f"
echo
echo "  首次启动自动生成管理员密码，执行："
echo "    journalctl -u ${SERVICE_NAME} -n 200 --no-pager | grep -A5 -i admin"
echo
if [[ "$BIND" == "127.0.0.1" ]]; then
  echo "  当前只监听本机。上公网请配置 Nginx/宝塔反代到 127.0.0.1:${PORT}，"
  echo "  或用 --bind 0.0.0.0 直接对外（不推荐，需自备 TLS）。"
else
  echo "  ⚠️  已对外监听 ${PORT}，请务必配置防火墙与 HTTPS。"
fi
echo
echo "  文档: deploy/selfhost/README.md"
