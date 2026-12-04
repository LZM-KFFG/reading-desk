#!/usr/bin/env bash
# 阅读台 · 本地推送脚本（在 Windows Git Bash 里执行）
# 用法：bash deploy/push.sh root@1.2.3.4 [ssh端口]
#   例：bash deploy/push.sh root@47.100.x.x 22
# 作用：把代码、书、笔记、数据库快照推到服务器 /opt/reading，并装依赖、启动服务
set -euo pipefail

HOST="${1:?用法: bash deploy/push.sh user@host [port]}"
PORT="${2:-22}"
ROOT=/opt/reading
LOCAL_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SSH="ssh -p $PORT -o ServerAliveInterval=30 $HOST"

say() { printf '\n\033[1;36m== %s\033[0m\n' "$*"; }

say "1/5 建目录"
$SSH "mkdir -p $ROOT/app $ROOT/data $ROOT/书 $ROOT/笔记"

say "2/5 推代码（不含 node_modules / tools / data）"
tar -C "$LOCAL_ROOT" -czf - \
  --exclude='app/node_modules' \
  --exclude='app/tools' \
  --exclude='app/data' \
  app deploy \
  | $SSH "tar -xzf - -C $ROOT --no-same-owner"

say "3/5 推封面缓存与数据库快照"
tar -C "$LOCAL_ROOT/app/data" -czf - covers 2>/dev/null | $SSH "tar -xzf - -C $ROOT/data --no-same-owner" || true
$SSH "test -f $ROOT/data/db.sqlite && cp -f $ROOT/data/db.sqlite $ROOT/data/db.sqlite.\$(date +%Y%m%d%H%M%S).bak || true"
cat "$LOCAL_ROOT/app/data/deploy-snapshot.sqlite" | $SSH "cat > $ROOT/data/db.sqlite"

say "4/5 推书与笔记（约 240MB，慢一点）"
tar -C "$LOCAL_ROOT" -czf - 书 笔记 | $SSH "tar -xzf - -C $ROOT --no-same-owner"

say "5/5 服务器上初始化并启动"
scp -P "$PORT" "$LOCAL_ROOT/deploy/bootstrap.sh" "$HOST:/tmp/bootstrap.sh"
$SSH "bash /tmp/bootstrap.sh"

say "完成，验证：curl http://127.0.0.1:6161/api/health （在服务器上）"
