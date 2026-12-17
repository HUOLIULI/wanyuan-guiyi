#!/usr/bin/env bash
# Cloudflare Quick Tunnel 守护
#
# 为什么不用 serveo：serveo 匿名隧道 **10 分钟就过期**（
#   "anonymous tunnels last 10 minutes"），每次刚测完就断，
# 壳子再打开就是 502/空白。Cloudflare quick tunnel 只要进程活着就一直有效，
# 域名也不变（进程重启才换域名）。
#
# 用法：
#   bash scripts/tunnel-watch.sh          # 前台守护（Ctrl-C 退出）
#   nohup bash scripts/tunnel-watch.sh &  # 后台
#
# 环境变量：WANYUAN_PORT（默认 7788）、CLOUDFLARED（默认自动找 cloudflared）
set -u
cd "$(dirname "$0")/.." || exit 1
mkdir -p .runtime

PORT="${WANYUAN_PORT:-7788}"
LOG=".runtime/cf.log"
BIN="${CLOUDFLARED:-}"

find_bin() {
  if [ -n "$BIN" ] && command -v "$BIN" >/dev/null 2>&1; then return 0; fi
  for c in cloudflared /home/user/bin/cloudflared "$HOME/bin/cloudflared" /usr/local/bin/cloudflared; do
    if command -v "$c" >/dev/null 2>&1 || [ -x "$c" ]; then BIN="$c"; return 0; fi
  done
  return 1
}

if ! find_bin; then
  echo "没找到 cloudflared。装一个："
  echo "  curl -L -o ~/bin/cloudflared https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 && chmod +x ~/bin/cloudflared"
  exit 1
fi

echo "使用 $BIN，端口 $PORT"

while true; do
  : > "$LOG"
  "$BIN" tunnel --url "http://127.0.0.1:$PORT" --no-autoupdate >> "$LOG" 2>&1 &
  CF_PID=$!
  echo "$CF_PID" > .runtime/cf.pid

  URL=""
  for _ in $(seq 1 40); do
    URL=$(grep -oE 'https://[a-z0-9.-]+\.trycloudflare\.com' "$LOG" | head -1)
    [ -n "$URL" ] && break
    sleep 1
  done

  if [ -n "$URL" ]; then
    echo "$URL" > .runtime/public_url
    echo "[$(date '+%H:%M:%S')] 公网地址：$URL"
    echo "[$(date '+%H:%M:%S')] T4 配置：$URL/t4.json?token=$(cat .runtime/token 2>/dev/null || echo '<token>')"
  else
    echo "[$(date '+%H:%M:%S')] 40s 内没拿到域名，看 $LOG"
  fi

  wait "$CF_PID" 2>/dev/null
  echo "[$(date '+%H:%M:%S')] 隧道断开，5s 后重连（重连后域名会变，见 .runtime/public_url）"
  sleep 5
done
