#!/usr/bin/env bash
# 阅读台 · 服务器初始化（Alibaba Cloud Linux 3 / CentOS 7+ / 通用 RHEL 系）
# 用法：以 root 执行  bash bootstrap.sh
# 幂等：可以重复跑，不会覆盖已有的数据目录
set -euo pipefail

APP_ROOT=/opt/reading
NODE_VER=22.22.2
NODE_PREFIX=/usr/local
NPM_REGISTRY=https://registry.npmmirror.com

say() { printf '\n\033[1;36m== %s\033[0m\n' "$*"; }

if [ "$(id -u)" != "0" ]; then
  echo "请用 root 执行：sudo bash $0" >&2
  exit 1
fi

# ---------- 1. 系统依赖 ----------
say "安装系统依赖"
if command -v dnf >/dev/null 2>&1; then
  dnf install -y tar xz curl poppler-utils >/dev/null
elif command -v yum >/dev/null 2>&1; then
  yum install -y tar xz curl poppler-utils >/dev/null
elif command -v apt-get >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq && apt-get install -y -qq tar xz-utils curl poppler-utils >/dev/null
fi
# poppler-utils 提供 pdftotext：PDF 的全文检索/文字模式要用；装不上不影响阅读

# ---------- 2. Node ----------
say "安装 Node ${NODE_VER}"
if [ "$("$NODE_PREFIX/bin/node" -v 2>/dev/null || echo none)" != "v${NODE_VER}" ]; then
  ARCH=$(uname -m)
  case "$ARCH" in
    x86_64) NARCH=x64 ;;
    aarch64|arm64) NARCH=arm64 ;;
    *) echo "不支持的架构：$ARCH" >&2; exit 1 ;;
  esac

  # 官方二进制要求 glibc >= 2.28；CentOS 7 是 2.17，得用 unofficial 的 glibc-217 构建
  GLIBC_VER=$(ldd --version 2>/dev/null | head -1 | grep -oE '[0-9]+\.[0-9]+$' | head -1)
  GLIBC_MAJ=${GLIBC_VER%%.*}
  GLIBC_MIN=${GLIBC_VER##*.}
  if [ "${GLIBC_MAJ:-0}" -lt 2 ] || { [ "${GLIBC_MAJ:-0}" -eq 2 ] && [ "${GLIBC_MIN:-0}" -lt 28 ]; }; then
    NODE_URL="https://unofficial-builds.nodejs.org/download/release/v${NODE_VER}/node-v${NODE_VER}-linux-${NARCH}-glibc-217.tar.gz"
    echo "glibc ${GLIBC_VER} < 2.28，改用 glibc-217 构建"
  else
    NODE_URL="https://nodejs.org/dist/v${NODE_VER}/node-v${NODE_VER}-linux-${NARCH}.tar.xz"
  fi

  TMP=$(mktemp -d)
  curl -fsSL "$NODE_URL" -o "$TMP/node.pkg"
  case "$NODE_URL" in
    *.tar.xz) tar -xJf "$TMP/node.pkg" -C "$NODE_PREFIX" --strip-components=1 ;;
    *)        tar -xzf "$TMP/node.pkg" -C "$NODE_PREFIX" --strip-components=1 ;;
  esac
  rm -rf "$TMP"
fi
"$NODE_PREFIX/bin/node" -v
"$NODE_PREFIX/bin/npm" -v
# node:sqlite 从 22.5 起内置；跑一下确认这个构建带了它
"$NODE_PREFIX/bin/node" -e "require('node:sqlite'); console.log('node:sqlite 可用')"

# ---------- 3. 运行用户与目录 ----------
say "创建运行用户 reading 与目录"
id -u reading >/dev/null 2>&1 || useradd -r -m -d "$APP_ROOT" -s /sbin/nologin reading
mkdir -p "$APP_ROOT"/{app,data,书,笔记}
# 已有数据不要动，只补权限
chown -R reading:reading "$APP_ROOT"
chmod 755 "$APP_ROOT"

# ---------- 4. systemd ----------
say "安装 systemd 服务"
if [ -f "$APP_ROOT/deploy/reading-desk.service" ]; then
  install -m 644 "$APP_ROOT/deploy/reading-desk.service" /etc/systemd/system/reading-desk.service
elif [ -f /tmp/reading-desk.service ]; then
  install -m 644 /tmp/reading-desk.service /etc/systemd/system/reading-desk.service
else
  echo "找不到 reading-desk.service，请先把 deploy 目录一起上传" >&2
  exit 1
fi
touch /var/log/reading-desk.log
chown reading:reading /var/log/reading-desk.log
systemctl daemon-reload
systemctl enable reading-desk >/dev/null
echo "已设置开机自启（systemctl enable reading-desk）"

# ---------- 5. 防火墙 ----------
if command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then
  say "放行 6161/tcp"
  firewall-cmd --permanent --add-port=6161/tcp >/dev/null
  firewall-cmd --reload >/dev/null
  echo "已放行（阿里云安全组还需要在控制台单独放行 6161，见交付说明）"
fi

# ---------- 6. 装依赖 + 启动 ----------
if [ -f "$APP_ROOT/app/package.json" ]; then
  say "安装生产依赖"
  cd "$APP_ROOT/app"
  if [ -f package-lock.json ]; then
    "$NODE_PREFIX/bin/npm" ci --omit=dev --registry="$NPM_REGISTRY" --no-audit --no-fund
  else
    "$NODE_PREFIX/bin/npm" install --omit=dev --registry="$NPM_REGISTRY" --no-audit --no-fund
  fi
  chown -R reading:reading "$APP_ROOT/app"

  say "启动服务"
  systemctl restart reading-desk
  sleep 3
  systemctl --no-pager --lines=5 status reading-desk || true
  if curl -fsS -m 5 "http://127.0.0.1:6161/api/health" >/dev/null; then
    echo "健康检查通过：http://127.0.0.1:6161/api/health"
  else
    echo "健康检查失败，看日志：journalctl -u reading-desk -n 100 --no-pager  或  tail -n 100 /var/log/reading-desk.log" >&2
    exit 1
  fi
else
  echo "app 目录还没有内容，先上传代码后再执行：cd $APP_ROOT/app && npm ci --omit=dev && systemctl restart reading-desk"
fi

say "完成"
