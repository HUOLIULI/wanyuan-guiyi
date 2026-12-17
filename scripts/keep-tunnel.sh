#!/usr/bin/env bash
# 免费隧道看门狗：pinggy 免费会话约 60 分钟就被断开，断了要有人重开并把新地址写出来。
# 只做一件事——保一条能用的公网地址，地址变化记进 .runtime/public.log。
set -u
cd "$(dirname "$0")/.." || exit 1
PORT="${1:-7788}"
URLFILE=".runtime/public_url"
LOG=".runtime/keep-tunnel.log"
PIDF=".runtime/keep-tunnel-ssh.pid"
: > "$LOG"

fail=0
while :; do
  url=$(cat "$URLFILE" 2>/dev/null || true)
  code=$(curl -s -m 25 -o /dev/null -w '%{http_code}' "${url}/tv/" 2>/dev/null || echo 000)
  case "$code" in
    2*|3*) fail=0; sleep 45; continue ;;
    *) fail=$((fail + 1)) ;;
  esac
  echo "$(date '+%F %T') 地址不可用（$code，连续 $fail 次）：$url" >> "$LOG"
  [ "$fail" -lt 2 ] && { sleep 15; continue; }
  fail=0
  old=$(cat "$PIDF" 2>/dev/null || true); [ -n "$old" ] && kill "$old" 2>/dev/null
  sess=".runtime/pg-$(date +%s).log"
  setsid nohup ssh -p 443 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    -o ServerAliveInterval=30 -o ExitOnForwardFailure=yes -o ConnectTimeout=15 \
    -R0:127.0.0.1:"$PORT" a.pinggy.io >> "$sess" 2>&1 < /dev/null &
  echo $! > "$PIDF"
  new=""
  for i in $(seq 1 15); do
    new=$(grep -aoE "https://[a-z0-9-]+\.run\.pinggy-free\.link" "$sess" 2>/dev/null | head -1)
    [ -n "$new" ] && break
    sleep 2
  done
  if [ -n "$new" ]; then
    echo "$new" > "$URLFILE"
    echo "$(date '+%F %T') 新地址：$new" >> "$LOG"
  else
    echo "$(date '+%F %T') 重开失败" >> "$LOG"
    sleep 20
  fi
done
