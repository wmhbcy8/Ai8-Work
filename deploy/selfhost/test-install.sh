#!/usr/bin/env bash
#
# 离线安装演练：不需要 Linux、不需要 root、不联网。
# 用假的发布包 + 桩命令（uname/systemctl/useradd/chown/journalctl）真跑一遍 install.sh，
# 校验布局、权限位、单元渲染、幂等升级与卸载。
#
#   bash deploy/selfhost/test-install.sh
#
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
HERE="$(pwd)"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

FAKE_VERSION="9.9.9"
release="$WORK/release/v${FAKE_VERSION}"
bindir="$WORK/bin"
inst="$WORK/opt/ai8-work"
data="$WORK/var/ai8-work"
sysd="$WORK/systemd"
conf="$WORK/etc/ai8-work"
mkdir -p "$release" "$bindir" "$sysd"

pass=0; fail=0
ok()  { echo "  ✅ $*"; pass=$((pass+1)); }
bad() { echo "  ❌ $*"; fail=$((fail+1)); }
assert_file() { [[ -f "$1" ]] && ok "存在 $2" || bad "缺失 $2 ($1)"; }
assert_exec() { [[ -x "$1" ]] && ok "可执行 $2" || bad "不可执行 $2 ($1)"; }

# ---------- 1. 造一个与真实发布包同结构的 tar.gz ----------
stage="$WORK/stage/aionui-web"
mkdir -p "$stage/static" "$stage/bundled-aioncore/linux-x64" "$stage/bundled-aioncore/linux-arm64" "$stage/managed-resources"
printf '#!/bin/sh\necho "aionui-web stub $*"\n' > "$stage/aionui-web"
printf '#!/bin/sh\necho "aioncore stub"\n' > "$stage/bundled-aioncore/linux-x64/aioncore"
cp "$stage/bundled-aioncore/linux-x64/aioncore" "$stage/bundled-aioncore/linux-arm64/aioncore"
echo '<html></html>' > "$stage/static/index.html"
echo '{"version":"9.9.9"}' > "$stage/manifest.json"
chmod 644 "$stage/aionui-web"           # 故意不带可执行位，验证安装脚本会补
chmod 644 "$stage/bundled-aioncore/linux-x64/aioncore"
for a in x86_64 arm64; do
  node_arch=$([[ "$a" == "x86_64" ]] && echo x64 || echo arm64)
  # 每个包只保留自己架构的 aioncore，模拟真实包
  rm -rf "$WORK/pack-$$" && mkdir -p "$WORK/pack-$$"
  cp -R "$stage" "$WORK/pack-$$/aionui-web"
  for other in x64 arm64; do
    [[ "$other" != "$node_arch" ]] && rm -rf "$WORK/pack-$$/aionui-web/bundled-aioncore/linux-$other"
  done
  tar -czf "$release/aionui-web-${FAKE_VERSION}-linux-${a}" -C "$WORK/pack-$$" aionui-web
  ( cd "$release" && shasum -a 256 "aionui-web-${FAKE_VERSION}-linux-${a}" \
      | awk '{print $1}' > "aionui-web-${FAKE_VERSION}-linux-${a}.tar.gz.sha256" ) 2>/dev/null || true
  mv "$release/aionui-web-${FAKE_VERSION}-linux-${a}" "$release/aionui-web-${FAKE_VERSION}-linux-${a}.tar.gz"
done
rm -rf "$WORK/pack-$$"

# ---------- 2. 桩命令 ----------
cat > "$bindir/uname" <<'EOF'
#!/bin/sh
case "$1" in -m) echo "x86_64" ;; *) echo "Linux" ;; esac
EOF
cat > "$bindir/systemctl" <<'EOF'
#!/bin/sh
echo "systemctl $*" >> "$STUB_LOG"
exit 0
EOF
cat > "$bindir/useradd" <<'EOF'
#!/bin/sh
echo "useradd $*" >> "$STUB_LOG"
exit 0
EOF
cat > "$bindir/id" <<'EOF'
#!/bin/sh
exit 1   # 让脚本走"创建用户"分支
EOF
cat > "$bindir/chown" <<'EOF'
#!/bin/sh
exit 0
EOF
cat > "$bindir/journalctl" <<'EOF'
#!/bin/sh
exit 0
EOF
# macOS 没有 sha256sum，用 shasum 兜底；Linux（含 CI）用系统自带的
if ! command -v sha256sum >/dev/null 2>&1; then
  cat > "$bindir/sha256sum" <<'EOF'
#!/bin/sh
exec shasum -a 256 "$@"
EOF
fi
chmod +x "$bindir"/*
export STUB_LOG="$WORK/stub.log"; : > "$STUB_LOG"
export PATH="$bindir:$PATH"

# 用本地目录冒充 releases 下载前缀（file:// 也支持，这里用绝对路径 + curl 的 file 支持）
# install.sh 用 curl -fsSL，curl 支持 file:// 协议
MIRROR_URL="file://$WORK/release"

# ---------- 3. 首次安装 ----------
echo "1) 首次安装（演练模式）"
out="$(AI8_FAKE_OS=Linux AI8_SYSTEMD_DIR="$sysd" AI8_CONF_DIR="$conf" \
  MIRROR="$MIRROR_URL" VERSION="$FAKE_VERSION" NO_START=1 BACKUP_DIR="$WORK/backups" \
  bash "$HERE/install.sh" \
    --dir "$inst" --data-dir "$data" --port 25808 --user ai8 2>&1)" || {
      echo "$out" | tail -20; bad "install.sh 执行失败"; echo; echo "FAILED"; exit 1; }

assert_file "$inst/aionui-web" "主程序"
assert_exec "$inst/aionui-web" "主程序（权限位被补上）"
assert_exec "$inst/bundled-aioncore/linux-x64/aioncore" "内置 aioncore"
assert_file "$inst/static/index.html" "静态资源"
[[ -d "$inst/aionui-web" ]] && bad "出现了嵌套的 aionui-web/ 目录" || ok "无嵌套目录"
assert_file "$sysd/ai8-work.service" "systemd 单元"
assert_file "$conf/ai8-work.env" "环境变量文件"

unit="$(cat "$sysd/ai8-work.service")"
echo "$unit" | grep -q "@" && bad "单元仍含未替换占位符" || ok "占位符全部替换"
echo "$unit" | grep -q "ExecStart=$inst/aionui-web start" && ok "ExecStart 指向正确" || bad "ExecStart 异常"
echo "$unit" | grep -q -- "--data-dir $data" && ok "数据目录参数正确" || bad "数据目录参数异常"
echo "$unit" | grep -q -- "--remote" && bad "默认不应带 --remote" || ok "默认仅监听本机"
echo "$unit" | grep -q "EnvironmentFile=-$conf/ai8-work.env" && ok "环境文件路径已注入" || bad "环境文件路径异常"
grep -q "systemctl enable ai8-work" "$STUB_LOG" && ok "已设置开机自启" || bad "未设置开机自启"

# ---------- 4. 幂等升级 ----------
echo "2) 重复安装（升级路径）"
out="$(AI8_FAKE_OS=Linux AI8_SYSTEMD_DIR="$sysd" AI8_CONF_DIR="$conf" \
  MIRROR="$MIRROR_URL" VERSION="$FAKE_VERSION" NO_START=1 BACKUP_DIR="$WORK/backups" \
  bash "$HERE/install.sh" --dir "$inst" --data-dir "$data" --port 25808 --user ai8 2>&1)" || {
    echo "$out" | tail -20; bad "重复安装失败"; }
assert_exec "$inst/aionui-web" "升级后主程序"
echo "$out" | grep -q "已备份旧版本" && ok "旧版本已备份而非直接覆盖" || bad "未备份旧版本"
ls -d "$inst".old.* >/dev/null 2>&1 && ok "旧版本目录存在（可回滚）" || bad "找不到旧版本目录"

# ---------- 5. --bind 0.0.0.0 渲染 --remote ----------
echo "3) 对外监听渲染"
AI8_FAKE_OS=Linux AI8_SYSTEMD_DIR="$sysd" AI8_CONF_DIR="$conf" \
  MIRROR="$MIRROR_URL" VERSION="$FAKE_VERSION" NO_START=1 BACKUP_DIR="$WORK/backups" \
  bash "$HERE/install.sh" --dir "$inst" --data-dir "$data" --port 25808 --user ai8 --bind 0.0.0.0 >/dev/null 2>&1 || true
grep -q -- "--remote" "$sysd/ai8-work.service" && ok "--bind 0.0.0.0 → --remote" || bad "未渲染 --remote"

# ---------- 6. 卸载保留数据 ----------
echo "4) 卸载"
AI8_FAKE_OS=Linux AI8_SYSTEMD_DIR="$sysd" AI8_CONF_DIR="$conf" \
  bash "$HERE/install.sh" --dir "$inst" --data-dir "$data" --uninstall >/dev/null 2>&1 || true
[[ -d "$inst" ]] && bad "程序目录未删除" || ok "程序目录已删除"
[[ -d "$sysd/ai8-work.service" ]] && bad "单元未删除" || ok "单元已删除"
[[ -d "$data" ]] && ok "数据目录保留（符合预期）" || bad "数据目录被误删"

# ---------- 7. 校验失败应中止 ----------
echo "5) 校验和防篡改"
bad_release="$WORK/badrel/v${FAKE_VERSION}"
mkdir -p "$bad_release"
cp "$release/aionui-web-${FAKE_VERSION}-linux-x86_64.tar.gz" "$bad_release/"
echo "0000000000000000000000000000000000000000000000000000000000000000" \
  > "$bad_release/aionui-web-${FAKE_VERSION}-linux-x86_64.tar.gz.sha256"
if AI8_FAKE_OS=Linux AI8_SYSTEMD_DIR="$sysd" AI8_CONF_DIR="$conf" \
   MIRROR="file://$WORK/badrel" VERSION="$FAKE_VERSION" NO_START=1 \
   bash "$HERE/install.sh" --dir "$WORK/opt2" --data-dir "$WORK/var2" --user ai8 >/dev/null 2>&1; then
  bad "校验和不匹配却安装成功（严重）"
else
  ok "校验和不匹配时中止"
fi
[[ -d "$WORK/opt2/aionui-web" ]] && bad "篡改包被写入磁盘" || ok "篡改包未落盘"

echo
echo "  通过 $pass 项，失败 $fail 项"
[[ "$fail" == "0" ]] && echo "全部通过 ✅" || { echo "存在失败 ❌"; exit 1; }
