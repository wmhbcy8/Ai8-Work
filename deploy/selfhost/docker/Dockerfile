# AI8 Work 服务端镜像
#
# 构建：docker build --build-arg VERSION=1.2.3 -t ai8-work/server:1.2.3 .
# 运行：见 docker-compose.yml
#
# 镜像内直接复用官方发布包（aionui-web + aioncore + 静态资源），
# 不重新编译，保证与桌面端同源。

FROM debian:bookworm-slim AS runtime

ARG VERSION
# 与 docker compose 的 TARGETARCH 对齐；amdad64/arm64 会自动映射
ARG TARGETARCH=amd64

RUN set -eux; \
    case "$TARGETARCH" in \
      amd64|X86_64|x86_64) ASSET_ARCH=x86_64; NODE_ARCH=x64 ;; \
      arm64|aarch64)       ASSET_ARCH=arm64;  NODE_ARCH=arm64 ;; \
      *) echo "unsupported TARGETARCH: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    test -n "$VERSION" || { echo "VERSION build-arg is required" >&2; exit 1; }; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl; \
    rm -rf /var/lib/apt/lists/*; \
    URL="https://github.com/wmhbcy8/Ai8-Work/releases/download/v${VERSION}/aionui-web-${VERSION}-linux-${ASSET_ARCH}.tar.gz"; \
    echo "downloading $URL"; \
    mkdir -p /opt/_ai8_extract; \
    curl -fsSL --retry 3 "$URL" | tar -xz -C /opt/_ai8_extract; \
    mv /opt/_ai8_extract/aionui-web /opt/ai8-work; \
    rmdir /opt/_ai8_extract; \
    test -x /opt/ai8-work/aionui-web; \
    chmod +x /opt/ai8-work/aionui-web; \
    test -f "/opt/ai8-work/bundled-aioncore/linux-${NODE_ARCH}/aioncore" \
      && chmod +x "/opt/ai8-work/bundled-aioncore/linux-${NODE_ARCH}/aioncore"; \
    ln -sf /opt/ai8-work/aionui-web /usr/local/bin/aionui-web; \
    groupadd -g 10001 ai8; \
    useradd -u 10001 -g ai8 -M -d /data -s /usr/sbin/nologin ai8; \
    mkdir -p /data /var/lib/ai8-work; \
    chown -R ai8:ai8 /data /opt/ai8-work

ENV TZ=Asia/Shanghai \
    HOME=/data

VOLUME ["/data"]
EXPOSE 25808

# 后端真实路由是 /api/auth/user；未登录返回 401 也说明进程健康，
# 所以用「非 000 且非 5xx」判定，并接受 401/403。
HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
  CMD code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:25808/api/auth/user || echo 000); \
      case "$code" in 200|204|401|403) exit 0;; *) exit 1;; esac

USER ai8
WORKDIR /opt/ai8-work

# --remote 在容器内是必需的（否则只监听容器的 loopback，宿主转发不进来）。
# 对外暴露由端口映射控制，默认只映射到宿主 127.0.0.1。
ENTRYPOINT ["/opt/ai8-work/aionui-web", "start", "--remote", "--no-open"]
CMD ["--port", "25808", "--data-dir", "/data", "--log-dir", "/data/logs"]
