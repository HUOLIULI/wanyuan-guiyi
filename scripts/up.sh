#!/usr/bin/env bash
# 一键起服务 + 公网映射。
#   优先 serveo（无插页、速度快）；失败自动回退 pinggy（首次访问需点一下继续）。
# 用法：bash scripts/up.sh              # 端口默认 7788，token 自动生成并复用
#       WANYUAN_PORT=8899 bash scripts/up.sh
#       TUNNEL=pinggy bash scripts/up.sh  # 指定隧道
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

PORT="${WANYUAN_PORT:-7788}"
TUNNEL="${TUNNEL:-auto}"
RUNTIME=".runtime"
mkdir -p "$RUNTIME"

if [ ! -s "$RUNTIME/token" ]; then
  node -e "process.stdout.write('wy-'+require('node:crypto').randomBytes(9).toString('base64url').slice(0,12))" > "$RUNTIME/token"
fi
TOKEN="$(cat "$RUNTIME/token")"

strip_ansi() { sed -e 's/\x1b\[[0-9;]*m//g' "$1"; }

# ---------- 1. 服务 ----------
if [ -s "$RUNTIME/serve.pid" ]; then kill "$(cat "$RUNTIME/serve.pid")" 2>/dev/null || true; fi
pkill -f "node src/index.js serve" 2>/dev/null || true
sleep 1

WANYUAN_PORT="$PORT" WANYUAN_TOKEN="$TOKEN" nohup node src/index.js serve > "$RUNTIME/serve.log" 2>&1 &
echo $! > "$RUNTIME/serve.pid"

for _ in $(seq 1 30); do
  [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:$PORT/api/v1/ping?token=$TOKEN")" = "200" ] && break
  sleep 1
done
if [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:$PORT/api/v1/ping?token=$TOKEN")" != "200" ]; then
  echo "服务启动失败，看日志：$RUNTIME/serve.log" >&2
  tail -20 "$RUNTIME/serve.log" >&2
  exit 1
fi

# ---------- 2. 隧道 ----------
pkill -f "a.pinggy.io" 2>/dev/null || true
pkill -f "serveo.net" 2>/dev/null || true
sleep 1

PROVIDER=""
URL=""

start_serveo() {
  : > "$RUNTIME/tunnel.log"
  nohup ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    -o ServerAliveInterval=20 -o ExitOnForwardFailure=yes \
    -R 80:"localhost:$PORT" serveo.net > "$RUNTIME/tunnel.log" 2>&1 &
  echo $! > "$RUNTIME/tunnel.pid"
  for _ in $(seq 1 20); do
    URL="$(strip_ansi "$RUNTIME/tunnel.log" | grep -oE 'https://[a-z0-9.-]+\.serveousercontent\.com' | head -1)"
    [ -n "$URL" ] && break
    sleep 1
  done
}

start_pinggy() {
  : > "$RUNTIME/tunnel.log"
  nohup ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    -o ServerAliveInterval=20 -p 443 -R0:"localhost:$PORT" a.pinggy.io > "$RUNTIME/tunnel.log" 2>&1 &
  echo $! > "$RUNTIME/tunnel.pid"
  for _ in $(seq 1 25); do
    URL="$(strip_ansi "$RUNTIME/tunnel.log" \
      | grep -oE 'https://[a-zA-Z0-9.-]+\.(free\.pinggy\.net|run\.pinggy-free\.link|pinggy-free\.link|pinggy\.link)' \
      | grep -v dashboard | head -1)"
    [ -n "$URL" ] && break
    sleep 1
  done
}

probe() {
  [ -z "$URL" ] && return 1
  [ "$(curl --noproxy '*' -s -o /dev/null -w '%{http_code}' --max-time 20 "$URL/api/v1/ping?token=$TOKEN")" = "200" ]
}

case "$TUNNEL" in
  serveo) start_serveo; PROVIDER="serveo" ;;
  pinggy) start_pinggy; PROVIDER="pinggy" ;;
  *)
    start_serveo
    if probe; then PROVIDER="serveo"; else
      start_pinggy
      probe && PROVIDER="pinggy"
    fi
    ;;
esac

# ---------- 3. 输出 ----------
echo "服务端口：$PORT"
echo "访问口令：$TOKEN"
if [ -z "${PROVIDER:-}" ] || ! probe; then
  echo "公网映射没成功（日志：$RUNTIME/tunnel.log），本机仍可用：http://127.0.0.1:$PORT/?token=$TOKEN" >&2
  exit 2
fi

echo "隧道服务：$PROVIDER"
echo "管理台：   $URL/?token=$TOKEN"
echo "T4 配置：  $URL/t4.json?token=$TOKEN"
echo "T4 搜索：  $URL/t4/<key>?wd=剑来&token=$TOKEN"
echo "兼容接口： $URL/api.php/provide/vod?ac=list&token=$TOKEN"
echo
echo "地址是临时的，重启脚本会换域名；手机打不开时换个隧道重试：TUNNEL=pinggy bash scripts/up.sh"
