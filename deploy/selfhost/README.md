# AI8 Work 自托管服务端部署指南

本目录是 AI8 Work 服务端（AionUi Web UI + aioncore）的官方自托管部署包。
面向的场景：**一台服务器 / NAS，一个域名，若干台设备共享同一份会话、助理、技能与记忆。**

支持三种部署方式，任选其一：

| 方式             | 适合                    | 需要                        | 用时    |
| ---------------- | ----------------------- | --------------------------- | ------- |
| A. 一键脚本      | VPS、云主机、已装 Linux | 一个域名（可选，可先用 IP） | 3 分钟  |
| B. 宝塔面板      | 有宝塔、习惯可视化操作  | 宝塔 + 站点 + 反代          | 10 分钟 |
| C. Docker / 群晖 | NAS、容器环境           | Docker / Container Manager  | 10 分钟 |

> 服务端是一个**单文件程序** `aionui-web`，内置 `aioncore` 后端、Web 界面静态资源与反向代理。
> 数据全部落在一个目录里（默认 `/var/lib/ai8-work`），备份 = 打包这个目录。

---

## 0. 架构与端口

```
浏览器 / 桌面端
      │  HTTPS (443)
      ▼
  Nginx / Caddy / 宝塔（TLS 终止，可选）
      │  HTTP 127.0.0.1:25808
      ▼
  aionui-web  ──spawn──▶ aioncore（REST + WebSocket）
      │
      └── 数据目录：SQLite + conversations + 附件 + 日志
```

- 默认端口 **25808**，默认只监听 `127.0.0.1`（推荐由反代暴露）。
- 三种鉴权入口：登录页账号密码、邀请码注册、设备配对码。
- 首次启动会**自动生成管理员账号，密码打印在日志里**，见第 5 节。

---

## 1. 前置条件

| 项   | 要求                                                      |
| ---- | --------------------------------------------------------- |
| 系统 | Linux x86_64 或 arm64（Debian/Ubuntu/CentOS/Alpine 均可） |
| 内存 | ≥ 1 GB（空闲约 100–200 MB）                               |
| 磁盘 | ≥ 10 GB 起，按会话量增长（附件是大头）                    |
| 网络 | 能访问 GitHub Releases（国内可用镜像，见 §2.1）           |
| 域名 | 可选。用 IP 也能跑，但**上公网必须配 HTTPS**              |

检查架构：

```bash
uname -m          # x86_64 或 aarch64
```

---

## 2. 方式 A：一键脚本（systemd）

```bash
curl -fsSL https://raw.githubusercontent.com/wmhbcy8/Ai8-Work/master/deploy/selfhost/install.sh -o install.sh
sudo bash install.sh --port 25808
```

脚本会完成：下载对应架构的发布包 → 校验 SHA-256 → 安装到 `/opt/ai8-work` →
创建系统用户 `ai8` → 数据目录 `/var/lib/ai8-work` → 写入 systemd 服务 → 启动。

常用参数：

```bash
sudo bash install.sh \
  --version 1.2.3 \       # 指定版本，默认 latest
  --port 25808 \
  --dir /opt/ai8-work \
  --data-dir /var/lib/ai8-work \
  --bind 127.0.0.1        # 或 0.0.0.0（直接对外监听，不推荐）
```

查看状态与日志：

```bash
systemctl status ai8-work
journalctl -u ai8-work -n 100 --no-pager
```

### 2.1 国内下载慢

```bash
sudo MIRROR=https://ghproxy.example.com/https://github.com/wmhbcy8/Ai8-Work/releases/download \
  bash install.sh
```

`MIRROR` 只需指向 `releases/download` 这一层，末段 `v<版本>/<文件名>` 由脚本拼接。

### 2.2 手动安装（不走脚本）

发布包内部结构固定为 `aionui-web/{aionui-web,static,bundled-aioncore,...}`，
所以安装目录要指到**子目录里面**，注意这一点，否则 systemd 找不到可执行文件。

```bash
VERSION=2.1.77; ARCH=x86_64            # 架构：x86_64 或 arm64
PKG="aionui-web-$VERSION-linux-$ARCH.tar.gz"

curl -fLO "https://github.com/wmhbcy8/Ai8-Work/releases/download/v$VERSION/$PKG"
curl -fLO "https://github.com/wmhbcy8/Ai8-Work/releases/download/v$VERSION/$PKG.sha256"
sha256sum -c "$PKG.sha256"

sudo mkdir -p /etc/ai8-work /var/lib/ai8-work
sudo tar -xzf "$PKG" -C /tmp
sudo rm -rf /opt/ai8-work
sudo mv /tmp/aionui-web /opt/ai8-work
sudo chmod +x /opt/ai8-work/aionui-web /opt/ai8-work/bundled-aioncore/linux-*/aioncore

# 系统用户与数据目录
id ai8 >/dev/null 2>&1 || sudo useradd -r -s /usr/sbin/nologin ai8
sudo chown -R ai8:ai8 /opt/ai8-work /var/lib/ai8-work

# 渲染 systemd 单元（替换全部占位符）
sudo sed -e 's|@INSTALL_DIR@|/opt/ai8-work|g' \
         -e 's|@DATA_DIR@|/var/lib/ai8-work|g' \
         -e 's|@PORT@|25808|g' \
         -e 's|@USER@|ai8|g' \
         -e 's|@BIND_FLAG@||g' \
         deploy/selfhost/systemd/ai8-work.service \
  | sudo tee /etc/systemd/system/ai8-work.service >/dev/null

sudo systemctl daemon-reload && sudo systemctl enable --now ai8-work
sudo journalctl -u ai8-work -n 200 --no-pager | grep -A5 -i admin   # 取初始密码
```

> 想直接对外监听（不推荐）就把 `@BIND_FLAG@` 替换成 `--remote`。

---

## 3. 方式 B：宝塔面板

思路：**站点只做反向代理**，静态资源由 `aionui-web` 自己发，避免路径与 SPA 回退踩坑。

1. **上传程序**

   把发布包上传到 `/opt`（宝塔「文件」→ 上传），然后在终端解压：

   ```bash
   cd /opt && tar -xzf aionui-web-<版本>-linux-<架构>.tar.gz
   rm -rf /opt/ai8-work && mv /opt/aionui-web /opt/ai8-work
   chmod +x /opt/ai8-work/aionui-web /opt/ai8-work/bundled-aioncore/linux-*/aioncore
   ```

   确认存在：`/opt/ai8-work/aionui-web`、`/opt/ai8-work/static/`、`/opt/ai8-work/bundled-aioncore/`。
   （包内自带 `aionui-web/` 一级目录，不要把它和多一层目录叠起来。）

2. **建系统用户与数据目录**

   ```bash
   useradd -r -s /usr/sbin/nologin ai8 || true
   mkdir -p /var/lib/ai8-work && chown -R ai8:ai8 /var/lib/ai8-work
   ```

3. **加进程守护**（宝塔 → 软件商店 → 「进程守护管理器」，或直接 systemd）

   启动命令：

   ```bash
   /opt/ai8-work/aionui-web start --no-open --port 25808 --data-dir /var/lib/ai8-work
   ```

   运行用户 `ai8`，工作目录 `/opt/ai8-work`，开机自启。

4. **建站点**
   - 域名：`ai8.example.com`
   - 根目录：随便建一个空目录（站点根目录不承载文件）
   - SSL：宝塔 →「SSL」→ Let's Encrypt 一键申请，**开启强制 HTTPS**

5. **加反向代理**

   宝塔 → 站点 →「反向代理」→ 添加：

   | 项       | 值                       |
   | -------- | ------------------------ |
   | 代理名称 | ai8                      |
   | 目标 URL | `http://127.0.0.1:25808` |
   | 发送域名 | `$host`                  |

   宝塔默认会带上 WebSocket 升级头；若没有，用本目录的 `nginx/ai8-work.conf` 覆盖站点配置（含 WS、SSE、大文件上传）。关键三行：

   ```nginx
   proxy_set_header Upgrade $http_upgrade;
   proxy_set_header Connection "upgrade";
   proxy_buffering off;          # 流式输出必需，否则回复"憋"到最后才出
   ```

6. **放行端口**：云厂商安全组只开 80/443，**不要开 25808**。

---

## 4. 方式 C：Docker / 群晖

`docker/docker-compose.yml`：

```yaml
services:
  ai8-work:
    build:
      context: .
      args:
        VERSION: '1.2.3' # 改成目标版本
    ports:
      - '127.0.0.1:25808:25808' # 只给本机反代用
    volumes:
      - ai8-data:/data
    environment:
      - TZ=Asia/Shanghai
    restart: unless-stopped

volumes:
  ai8-data:
```

```bash
cd deploy/selfhost/docker
sudo docker compose up -d --build
sudo docker logs -f ai8-work          # 首次启动会打印管理员密码
```

**群晖 Container Manager**：

1. 「项目」→ 新增 → 选择本目录 → 构建。
2. 或「注册表」导入构建好的镜像，挂载卷 `ai8-data → /data`，端口映射 `25808`。
3. 群晖自带反向代理：控制面板 →「登录门户」→「高级」→「反向代理服务器」→ 新增
   `https://ai8.你的域名` → `http://127.0.0.1:25808`，勾选 WebSocket。
4. 证书在「安全性 → 证书」里签发并绑定到该反代。

> 用**绑定挂载**（把宿主机目录挂到 `/data`）时，需先 `chown -R 10001:10001 <目录>`，容器以非 root 运行。

---

## 5. 首次登录与安全

首次启动会自动创建管理员并把密码打印到日志：

```bash
journalctl -u ai8-work -n 200 --no-pager | grep -A5 -i "admin"
```

- 账号默认 `admin`，密码为一次性随机串。**登录后立即改密**（设置 → 账号）。
- 忘记密码：

  ```bash
  sudo -u ai8 /opt/ai8-work/aionui-web resetpass --data-dir /var/lib/ai8-work
  ```

- 关闭开放注册，改用邀请码（设置 → 成员）。
- 上公网前确认：强制 HTTPS、登录限流、强密码、只开 443。

---

## 6. 数据与备份

| 内容       | 路径                                  |
| ---------- | ------------------------------------- |
| 数据库     | `/var/lib/ai8-work/aionui-backend.db` |
| 会话与附件 | `/var/lib/ai8-work/conversations/`    |
| 日志       | `/var/lib/ai8-work/logs/`             |

**备份（推荐 cron 每天一次）**：

```bash
sudo bash deploy/selfhost/backup.sh --data-dir /var/lib/ai8-work --dest /var/backups/ai8 --keep 7
```

脚本对 SQLite 走 `.backup`（在线一致性快照），再打包会话目录，产出 `ai8-backup-YYYY-MM-DD-HHMM.tar.gz`。
把它同步到另一台机器或对象存储：

```bash
rsync -az /var/backups/ai8/ nas:/volume1/backup/ai8/
```

**恢复**：停服务 → 解包覆盖数据目录 → `chown -R ai8:ai8` → 启动。

---

## 7. 升级与回滚

```bash
# 升级
sudo bash install.sh --version 1.2.4
systemctl status ai8-work

# 回滚
sudo bash install.sh --version 1.2.3
```

升级前会自动把当前数据目录打一个 `pre-upgrade-<时间>.tar.gz` 到 `/var/backups/ai8/`。
跨大版本升级前请先手动备份一次。

---

## 8. 内网 / 无公网 IP

三种方案，按推荐顺序：

1. **Tailscale**（首选）：服务器与本机都装，用 `100.x.y.z` 内网地址访问，不暴露公网。
2. **Cloudflare Tunnel**：无需公网 IP，`cloudflared` 反代到 `127.0.0.1:25808`，自带证书。
3. **群晖 DDNS + 端口映射**：路由器转发 443，需自行处理证书。

客户端支持给同一台服务器配「内网地址 + 外网地址」两个入口，自动探测切换（见 `docs/ai8/cloud-architecture.md` §14.5）。

---

## 9. 常见问题

| 现象                   | 原因与处理                                                                      |
| ---------------------- | ------------------------------------------------------------------------------- |
| 502 Bad Gateway        | 后端没起：`systemctl status ai8-work`；或反代目标写成了 `https`                 |
| 能登录，但对话不刷新   | WebSocket 没通：反代缺少 `Upgrade`/`Connection` 头；宝塔需开启 WS               |
| 回复要等很久才整段出现 | 少了 `proxy_buffering off`（SSE 被缓冲）                                        |
| 上传附件 413           | nginx `client_max_body_size` 太小，调到 `1g`                                    |
| 登录后立刻被踢         | 服务器时间不同步，装 `chrony`/`ntp` 校时；或 cookie 域与访问域名不一致          |
| 端口被占用             | `ss -lntp \| grep 25808`，改 `--port` 后同步改反代                              |
| 忘记管理员密码         | `aionui-web resetpass --data-dir <数据目录>`                                    |
| 磁盘涨得快             | 附件为主：清理旧 `conversations/`，或挂载独立磁盘到数据目录                     |
| 数据库损坏（断电）     | SQLite WAL 有 `-wal/-shm` 残留：停服务后删 `-shm/-wal` 再启；仍失败则从备份恢复 |

---

## 10. 与桌面端对接

服务端跑起来后，在桌面端「设置 → 服务器」新增档案，填入地址即可登录并同步
（该功能在 `feat/selfhost` 分支的客户端阶段交付，见 `docs/ai8/cloud-architecture.md` §13–§14）。

---

## 11. 开发自检与 CI

本目录自带两套检查，**不需要服务器**即可运行：

```bash
bash deploy/selfhost/verify.sh        # 静态自检：占位符、渲染结果、nginx 关键指令、架构命名
bash deploy/selfhost/test-install.sh  # 离线安装演练：桩命令跑安装/升级/卸载/防篡改（22 项断言）
```

`test-install.sh` 会造一个与真实发布包同结构的假包，本地冒充 release 源，
完整走一遍 `install.sh`，因此改脚本后务必先跑它。

GitHub Actions 版本放在 `ci/selfhost-deploy-checks.yml.disabled`（文件名带 `.disabled` 不会被触发）。
启用：

```bash
git mv deploy/selfhost/ci/selfhost-deploy-checks.yml.disabled \
       .github/workflows/selfhost-deploy-checks.yml
git commit -m "ci: enable selfhost deploy checks" && git push
```

推送该文件要求 token 具备 `workflow` scope，否则 GitHub 会拒绝：
`gh auth refresh -s workflow`，或重新生成 PAT 并勾选 `workflow`。

---

## 12. 许可与分发

服务端打包的是 AionUi / aioncore 的上游二进制（与桌面端同源）。
自托管分发前请确认上游许可与再分发条款；本目录的脚本与文档属于 AI8 Work 的增量部分。
