# syntax=docker/dockerfile:1
# ============================================================
# Dockerfile — Web 生产镜像（单实例自托管）
# ============================================================
# builder 保留完整开发依赖执行类型检查与前端构建；production-deps 只装运行依赖；
# browser 阶段下载与 playwright-core 同版本的 Chrome Headless Shell；runtime 仅复制
# 浏览器二进制并安装最小运行库。minimal target 不包含浏览器，适合关闭 Browser Use。

ARG NODE_IMAGE=node:24.14.0-bookworm-slim@sha256:d8e448a56fc63242f70026718378bd4b00f8c82e78d20eefb199224a4d8e33d8
# 国内构建优先：npm 走 npmmirror、apt 走阿里云、Chrome 走 npmmirror CDN；任一镜像源
# 不可用时自动回退官方源（npmjs.org / Debian 官方源 / storage.googleapis.com）。
ARG NPM_REGISTRY=https://registry.npmmirror.com
ARG APT_MIRROR=http://mirrors.aliyun.com

FROM ${NODE_IMAGE} AS builder
ARG GIT_COMMIT=unknown
ARG BUILD_TIME=unknown
ARG RELEASE_CHANNEL=dev
# ARG 只在声明它的 stage 内可见：FROM 前的声明只供 FROM 替换，RUN 里要重声明才能继承默认值。
ARG NPM_REGISTRY=https://registry.npmmirror.com
ARG APT_MIRROR=http://mirrors.aliyun.com
WORKDIR /app
# npm 缓存指向 /tmp 并在层内清理，避免残留在镜像层的 $HOME/.npm
ENV npm_config_cache=/tmp/npm-cache
COPY package.json package-lock.json ./
# 依赖拉取一律经 run_npm：国内主源优先，失败自动回退国际源。
# - 探活：npm 对不可达源会按 tarball 逐一重试才放弃（实测连接被拒也要 70s），先用单次 15s 请求
#   探活；不通则本次尝试关闭逐包重试、快速失败后换源。不直接跳过，兼容不提供 /-/ping 的私有源。
# - replace-registry-host=always：lockfile 混有 npmjs 与 npmmirror 两类 resolved 地址，npm 默认
#   只把 npmjs 那部分改写到 --registry；always 保证无论用哪个源，所有包都只从该源拉取。
# - 排障看 [npm] 开头的行：每个源一次「使用源」，失败一次「执行 npm … 失败」。
RUN set -eu; \
    run_npm() { \
      for npm_registry in "${NPM_REGISTRY}" https://registry.npmjs.org; do \
        npm_retry_opts=""; \
        if ! npm ping --registry="${npm_registry}" --fetch-retries=0 --fetch-timeout=15000 >/dev/null 2>&1; then \
          echo "[npm] ${npm_registry} 探活不通：本次尝试关闭逐包重试，快速失败" >&2; \
          npm_retry_opts="--fetch-retries=0 --fetch-timeout=20000"; \
        fi; \
        echo "[npm] 使用源 ${npm_registry}" >&2; \
        if npm "$@" --registry="${npm_registry}" --replace-registry-host=always ${npm_retry_opts}; then return 0; fi; \
        echo "[npm] 源 ${npm_registry} 执行 npm ${1} 失败（源整体不可达时 npm 会附带 Exit handler never called，那是 npm 自身的报错缺陷，以本行为准）" >&2; \
      done; \
      return 1; \
    }; \
    run_npm ci --ignore-scripts; \
    rm -rf /tmp/npm-cache
COPY tsconfig.json tsconfig.client.json tsconfig.desktop.json vite.config.ts ./
COPY src ./src
COPY scripts ./scripts
COPY tests ./tests
COPY desktop ./desktop
RUN npm run typecheck \
 && RELEASE_CHANNEL="${RELEASE_CHANNEL}" GIT_COMMIT="${GIT_COMMIT}" BUILD_TIME="${BUILD_TIME}" npm run build:client \
 && node -e "const fs=require('fs');const files=['src/server/public/index.html','src/server/public/assets/app.js','src/server/public/build-info.json','src/server/public/styles/base/tokens.css','src/server/public/styles/base/ui.css'];for(const f of files)if(!fs.existsSync(f))throw new Error('missing build asset: '+f)"

FROM ${NODE_IMAGE} AS production-deps
ARG NPM_REGISTRY=https://registry.npmmirror.com
ARG APT_MIRROR=http://mirrors.aliyun.com
WORKDIR /app
# 同 builder：npm 缓存指向 /tmp 并在层内清理，node_modules 是层内唯一保留物
ENV npm_config_cache=/tmp/npm-cache
COPY package.json package-lock.json ./
# LangGraph SDK 将 Vue 声明为可选 peer；显式省略 optional，避免 devOptional 的 Vue/TypeScript
# 被 npm 自动补进完全不需要前端运行时的服务端镜像。
# omit=optional 会连同 esbuild 的 linux-x64 平台二进制一并排除，但运行期 tsx 仍需要它，
# 而该平台包只是纯二进制目录（package.json 无 scripts），可直接从 registry 拉 tarball
# 解包到 node_modules/@esbuild/linux-x64。这会取消 COPY --from=builder 的依赖，让
# production-deps 与 builder 完全并行，拉直镜像构建关键路径。
# npm pack 不会自动创建 --pack-destination 目录，不先 mkdir 会 ENOENT 打挂本层（真实事故）；
# 解包后 test -x 兜底可执行位，避免拖到容器启动、tsx 首次加载时才暴露。
# run_npm 的主源探活与国际源回退逻辑同 builder。
RUN set -eu; \
    run_npm() { \
      for npm_registry in "${NPM_REGISTRY}" https://registry.npmjs.org; do \
        npm_retry_opts=""; \
        if ! npm ping --registry="${npm_registry}" --fetch-retries=0 --fetch-timeout=15000 >/dev/null 2>&1; then \
          echo "[npm] ${npm_registry} 探活不通：本次尝试关闭逐包重试，快速失败" >&2; \
          npm_retry_opts="--fetch-retries=0 --fetch-timeout=20000"; \
        fi; \
        echo "[npm] 使用源 ${npm_registry}" >&2; \
        if npm "$@" --registry="${npm_registry}" --replace-registry-host=always ${npm_retry_opts}; then return 0; fi; \
        echo "[npm] 源 ${npm_registry} 执行 npm ${1} 失败（源整体不可达时 npm 会附带 Exit handler never called，那是 npm 自身的报错缺陷，以本行为准）" >&2; \
      done; \
      return 1; \
    }; \
    run_npm ci --omit=dev --omit=optional --ignore-scripts; \
    mkdir -p ./node_modules/@esbuild/linux-x64 /tmp/esbuild-fix; \
    run_npm pack --pack-destination /tmp/esbuild-fix @esbuild/linux-x64@0.28.2; \
    tar -xzf /tmp/esbuild-fix/esbuild-linux-x64-0.28.2.tgz --strip-components=1 -C ./node_modules/@esbuild/linux-x64; \
    test -x ./node_modules/@esbuild/linux-x64/bin/esbuild; \
    rm -rf /tmp/esbuild-fix /tmp/npm-cache

# 浏览器版本从 playwright-core/browsers.json 读取；升级 Playwright 后若校验和不匹配，
# 构建会失败并提示更新 CHROME_LINUX_SHA256，避免静默漂移。
FROM ${NODE_IMAGE} AS browser
ARG NPM_REGISTRY=https://registry.npmmirror.com
ARG APT_MIRROR=http://mirrors.aliyun.com
ARG CHROME_LINUX_BASE_URL=https://cdn.npmmirror.com/binaries/chrome-for-testing
ARG CHROME_LINUX_FALLBACK_URL=https://storage.googleapis.com/chrome-for-testing-public
# 完整 Chromium（非 headless-shell）：headless-shell 的 UA 报 HeadlessChrome 且缺
# 完整渲染栈，智联 EdgeOne 人机验证直接拦（真实事故）；full chromium + new headless
# 模式 UA 与有头一致，风控通过率实测可行。
ARG CHROME_LINUX_SHA256=43fd31766c7533a02dda2ded5ad50c2f861cd5400be7509c0abad71129f79d79
# BuildKit 自动注入的目标镜像平台；下载路径 linux64 只对应 linux/amd64。dpkg 校验
# 保留双保险：防 TARGETPLATFORM 为空的非 BuildKit 环境绕过平台检查。
ARG TARGETPLATFORM
WORKDIR /tmp/browser
COPY --from=production-deps /app/node_modules/playwright-core/browsers.json ./browsers.json
# 国内镜像优先：替换 Debian 官方源为阿里云镜像源加速浏览器依赖安装，镜像源不可用时恢复官方源重试。
# sed 是原地改写，动手前必须先备份官方源，否则镜像站故障时无路可退。
RUN \
  set -eu; \
    mirror="${APT_MIRROR:-http://mirrors.aliyun.com}"; \
    apt_backup=/tmp/apt-sources.orig; \
    install_apt() { \
      apt-get update \
      && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "$@"; \
    }; \
    mkdir -p "${apt_backup}"; \
    if [ -f /etc/apt/sources.list.d/debian.sources ]; then cp -a /etc/apt/sources.list.d/debian.sources "${apt_backup}/debian.sources"; fi; \
    if [ -f /etc/apt/sources.list ]; then cp -a /etc/apt/sources.list "${apt_backup}/sources.list"; fi; \
    if [ -f /etc/apt/sources.list.d/debian.sources ]; then \
      sed -i "s|https\?://[^ ]*\\(/debian-security\\)|${mirror}\1|g" /etc/apt/sources.list.d/debian.sources; \
      sed -i "s|http://deb.debian.org|${mirror}|g; s|https://deb.debian.org|${mirror}|g" /etc/apt/sources.list.d/debian.sources; \
    fi; \
    if [ -f /etc/apt/sources.list ]; then \
      sed -i "s|http://deb.debian.org|${mirror}|g; s|https://deb.debian.org|${mirror}|g; s|http://security.debian.org|${mirror}/debian-security|g; s|https://security.debian.org|${mirror}/debian-security|g" /etc/apt/sources.list; \
    fi; \
    if ! install_apt ca-certificates curl unzip; then \
      echo "[apt] 镜像源 ${mirror} 安装失败，恢复 Debian 官方源重试" >&2; \
      if [ -f "${apt_backup}/debian.sources" ]; then cp -a "${apt_backup}/debian.sources" /etc/apt/sources.list.d/debian.sources; fi; \
      if [ -f "${apt_backup}/sources.list" ]; then cp -a "${apt_backup}/sources.list" /etc/apt/sources.list; fi; \
      install_apt ca-certificates curl unzip; \
    fi; \
    rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/* "${apt_backup}"
# 不用断点续传：部分 CDN 对 302 跳转后的 Range 请求行为不一致，续传易得到损坏的
# zip；每次重试都先删除旧文件全新下载，SHA256 校验兜底防篡改与截断。
# 国内镜像优先、官方地址兜底：校验并入下载循环，镜像站给出损坏 zip 时同样换源重试，
# 而不是下载「成功」后在校验处直接失败。
RUN set -eu; \
    if [ -n "${TARGETPLATFORM:-}" ] && [ "$TARGETPLATFORM" != "linux/amd64" ]; then \
      echo "Chrome Headless Shell 仅支持 linux/amd64，当前目标平台：$TARGETPLATFORM" >&2; exit 1; \
    fi; \
    test "$(dpkg --print-architecture)" = "amd64" || { echo "构建容器架构为 $(dpkg --print-architecture)，无法产出 linux/amd64 的 Chrome Headless Shell" >&2; exit 1; }; \
    version="$(node -e "const b=require('./browsers.json').browsers.find(v=>v.name==='chromium');process.stdout.write(b.browserVersion)")"; \
    path="${version}/linux64/chrome-linux64.zip"; \
    download_ok=0; \
    for base in "$CHROME_LINUX_BASE_URL" "$CHROME_LINUX_FALLBACK_URL"; do \
      test -n "$base" || continue; \
      for attempt in 1 2 3; do \
    rm -f chrome-linux64.zip; \
    if curl -fL --connect-timeout 20 --max-time 600 "$base/$path" -o chrome-linux64.zip \
       && echo "${CHROME_LINUX_SHA256}  /tmp/browser/chrome-linux64.zip" | sha256sum -c -; then \
      download_ok=1; break 2; \
    fi; \
    sleep 3; \
  done; \
done; \
test "$download_ok" = "1"; \
test -s chrome-linux64.zip; \
unzip -q chrome-linux64.zip -d extracted; \
mkdir -p /opt/chrome-linux64; \
cp -a extracted/chrome-linux64/. /opt/chrome-linux64/; \
find /opt/chrome-linux64/locales -type f ! -name 'en-US.pak' ! -name 'zh-CN.pak' -delete; \
test -x /opt/chrome-linux64/chrome

FROM ${NODE_IMAGE} AS runtime-base
ARG IMAGE_VERSION=
ARG GIT_COMMIT=unknown
ARG BUILD_TIME=unknown
LABEL org.opencontainers.image.title="agentatlas" \
      org.opencontainers.image.description="Production self-hosted agentatlas workspace" \
      org.opencontainers.image.version="${IMAGE_VERSION}" \
      org.opencontainers.image.revision="${GIT_COMMIT}" \
      org.opencontainers.image.created="${BUILD_TIME}" \
      org.opencontainers.image.licenses="MIT"

# 运行镜像不提供 Yarn 包管理流程；移除 Node 镜像自带 Yarn，缩小攻击面与镜像体积。
RUN rm -rf /opt/yarn-v1.22.22 /usr/local/bin/yarn /usr/local/bin/yarnpkg

WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    LOG_LEVEL=info \
    WEB_CONFIG_FILE=/data/web-config.json \
    SESSIONS_FILE=/data/sessions.ndjson \
    CHECKPOINT_FILE=/data/checkpoints.ndjson \
    MEMORIES_FILE=/data/memories.json \
    MEMORY_STORE_DIR=/data/memory-store \
    SKILLS_DIR=/data/skills \
    AUDIT_FILE=/data/audit.ndjson \
    BACKUP_DIR=/data/backups \
    JOB_DATA_DIR=/data/job-data \
    BEIKE_INSTALL_DIR=/data/tools/beike \
    BEIKE_USER_HOME=/data/beike-home

COPY --from=production-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/package.json /app/tsconfig.json ./
# 整体复制 src 与 scripts：新增顶层目录或脚本自动带入，杜绝硬编码清单漏 COPY
# 导致「构建成功、运行时模块找不到」；多带几 MB 源码换来零维护。
COPY --from=builder --chown=node:node /app/src ./src
COPY --from=builder --chown=node:node /app/scripts ./scripts
# src/client 前端源码不进生产镜像（产物已构建到 src/server/public），构建期删除防误引用。
RUN mkdir -p /data /data/job-data && chown node:node /data /data/job-data && rm -rf src/client

USER node
EXPOSE 3000
VOLUME ["/data"]
# SIGTERM 由应用注册排空（见 lifecycle）；docker stop 的等待时长无法在镜像内设置，
# 由 compose 的 stop_grace_period: 15s 控制（开发与生产 compose 均已配置）。
STOPSIGNAL SIGTERM

# slim 基础镜像不带 curl，用 node 原生 fetch 探活（HOST 固定 0.0.0.0 为 IPv4 全接口，
# 127.0.0.1 必达，不依赖 tsx 运行环境）；失败时把 HTTP 状态码/异常写入 stderr，
# docker inspect 的健康日志可直接排障。
HEALTHCHECK --interval=30s --timeout=3s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>{if(!r.ok){console.error('healthz HTTP '+r.status);process.exit(1)}process.exit(0)}).catch(e=>{console.error('healthz '+e?.message);process.exit(1)})"

# 直接以 node 为 PID 1；应用自身注册 SIGTERM 并通过 lifecycle 完成排空。
CMD ["node", "--import", "tsx", "src/server/index.ts"]

# 无浏览器瘦镜像：docker build --target minimal -t agentatlas:minimal .
FROM runtime-base AS minimal

# 默认生产镜像：只安装完整 Chromium 运行库，不引入 Xvfb 与 X 字体栈（中文字体单独装）。
# apt 刻意不锁包版本：Debian point release 后旧版本包会从镜像源下架，锁死版本反而会在
# 安全更新后构建失败；可复现性由基础镜像 digest 与浏览器 SHA256 兜底。
FROM runtime-base AS runtime
ARG APT_MIRROR=http://mirrors.aliyun.com
USER root
# 国内镜像优先：runtime 阶段同样替换系统源安装 Chromium 运行库，镜像源不可用时恢复官方源重试（做法同 browser）。
RUN \
  set -eu; \
    mirror="${APT_MIRROR:-http://mirrors.aliyun.com}"; \
    apt_backup=/tmp/apt-sources.orig; \
    install_apt() { \
      apt-get update \
      && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "$@"; \
    }; \
    chromium_deps="fonts-wqy-microhei \
      libasound2 \
      libatk-bridge2.0-0 \
      libatk1.0-0 \
      libatspi2.0-0 \
      libcairo2 \
      libcups2 \
      libdbus-1-3 \
      libdrm2 \
      libgbm1 \
      libglib2.0-0 \
      libnspr4 \
      libnss3 \
      libpango-1.0-0 \
      libx11-6 \
      libxcb1 \
      libxcomposite1 \
      libxdamage1 \
      libxext6 \
      libxfixes3 \
      libxkbcommon0 \
      libxrandr2"; \
    mkdir -p "${apt_backup}"; \
    if [ -f /etc/apt/sources.list.d/debian.sources ]; then cp -a /etc/apt/sources.list.d/debian.sources "${apt_backup}/debian.sources"; fi; \
    if [ -f /etc/apt/sources.list ]; then cp -a /etc/apt/sources.list "${apt_backup}/sources.list"; fi; \
    if [ -f /etc/apt/sources.list.d/debian.sources ]; then \
      sed -i "s|https\?://[^ ]*\\(/debian-security\\)|${mirror}\1|g" /etc/apt/sources.list.d/debian.sources; \
      sed -i "s|http://deb.debian.org|${mirror}|g; s|https://deb.debian.org|${mirror}|g" /etc/apt/sources.list.d/debian.sources; \
    fi; \
    if [ -f /etc/apt/sources.list ]; then \
      sed -i "s|http://deb.debian.org|${mirror}|g; s|https://deb.debian.org|${mirror}|g; s|http://security.debian.org|${mirror}/debian-security|g; s|https://security.debian.org|${mirror}/debian-security|g" /etc/apt/sources.list; \
    fi; \
    if ! install_apt ${chromium_deps}; then \
      echo "[apt] 镜像源 ${mirror} 安装失败，恢复 Debian 官方源重试" >&2; \
      if [ -f "${apt_backup}/debian.sources" ]; then cp -a "${apt_backup}/debian.sources" /etc/apt/sources.list.d/debian.sources; fi; \
      if [ -f "${apt_backup}/sources.list" ]; then cp -a "${apt_backup}/sources.list" /etc/apt/sources.list; fi; \
      install_apt ${chromium_deps}; \
    fi; \
    rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/* /tmp/*
# 浏览器目录保持 root:root 只读（二进制 755 可执行）：Playwright 启动时以 --user-data-dir
# 指向 /tmp 下的临时 profile，运行不写安装目录；node 用户不可篡改浏览器二进制，降低进程
# 被入侵后替换二进制实现持久化的风险。
COPY --from=browser /opt/chrome-linux64 /opt/chrome-linux64
RUN ln -s /opt/chrome-linux64/chrome /usr/local/bin/chromium
# 这些是 Browser Use / 求职采集的无头 Chromium 配置，不包含 Computer Use 二进制；
# BROWSER_USE_CONTAINER=1 同时作为容器标记，让 Computer Use 始终保持 fail-closed。
ENV BROWSER_USE_EXECUTABLE_PATH=/opt/chrome-linux64/chrome \
    BROWSER_USE_CONTAINER=1 \
    JOB_BROWSER_HEADLESS=1
USER node
# 以 node 用户做真实启动 smoke：root 能跑不代表 node 能跑（动态库、权限位差异必须在
# 构建期暴露），完整拉起一次 about:blank 验证二进制加载、临时目录写入与渲染链路。
RUN set -eu; \
    /opt/chrome-linux64/chrome --version; \
    profile="$(mktemp -d)"; \
    /opt/chrome-linux64/chrome \
      --headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage \
      --user-data-dir="$profile" --dump-dom about:blank > /dev/null; \
    rm -rf "$profile"
