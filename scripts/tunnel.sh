#!/usr/bin/env bash
# 把本机端口挂到公网，给手机/壳子测试用。
#
# 免费隧道都会到期或临时拒连（pinggy 有时对同一出口 IP 直接 kex 拒绝），
# 所以这里排了三个后端，一个连不上就换下一个；连上后把当前地址写进
# .runtime/public_url，其它脚本读这里，不写死域名。
#
# 用法：bash scripts/tunnel.sh [端口，默认 7788]
# 看地址：cat .runtime/public_url
set -u
cd "$(dirname "$0")/.." || exit 1
PORT="${1:-7788}"
LOG=".runtime/tunnel2.log"
PIDFILE=".runtime/tunnel2.pid"
URLFILE=".runtime/public_url"
mkdir -p .runtime

# 后端：名字|ssh 目标|解析地址的正则|远端端口（0 让服务端挑）|ssh 端口
# ssh 端口按后端给：pinggy 走 443 是为了绕开公司网封 22，
# 但这台的 443 近来常被直接 kex 拒绝，所以 22 也排上了，谁通用谁。
# 顺序也是优先级：serveo 目前最稳；localhost.run 免费层会被限速到
# 一分钟延迟（502），放最后只是兜底。
BACKENDS=(
  # 顺序就是优先级，按实测排的：
  #   localhost.run 稳定给域名，但免费层持续请求会被限速（拖到一分钟延迟、502）；
  #   serveo 建连正常，可它自己对 HTTP 回 503；
  #   pinggy 近来直接 kex 拒绝。
  # 想要更稳就自己跑 Cloudflare 隧道（quick tunnel 现在常回 503）：
  #   cloudflared tunnel --url http://127.0.0.1:7788
  "localhost.run|nokey@localhost.run|https://[a-z0-9]+\.(app\.)?lhr\.life|80|22"
  "serveo|serveo.net|https://[a-z0-9-]+\.serveo[a-z.]*|80|22"
  "pinggy|a.pinggy.io|https://[a-z0-9-]*\.run\.pinggy-free\.link|0|443"
  "pinggy22|a.pinggy.io|https://[a-z0-9-]*\.run\.pinggy-free\.link|0|22"
)
IDX=0
MISS=0   # 连续几次判不通，两次才换后端，避免把刚连上的隧道误杀

start() {
  local target="$1" rport="$2" sport="${3:-443}" pid
  pid=$(cat "$PIDFILE" 2>/dev/null || true)
  [ -n "$pid" ] && kill "$pid" 2>/dev/null
  : > "$LOG"
  setsid nohup ssh -p "$sport" \
    -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    -o ServerAliveInterval=30 -o ExitOnForwardFailure=yes -o ConnectTimeout=12 \
    -R"$rport":127.0.0.1:"$PORT" "$target" >> "$LOG" 2>&1 < /dev/null &
  echo $! > "$PIDFILE"
}

current() {
  grep -aoE "$1" "$LOG" 2>/dev/null | head -1
}

# 200/30x 都算活：有的后端首页会跳一下
alive() {
  local code
  # 免费层会给新域名垫几百毫秒延，12s 容易误判成「不通」，放宽到 25s
  code=$(curl -s -m 25 -o /dev/null -w '%{http_code}' "$1/tv/" 2>/dev/null || true)
  case "$code" in 2*|3*) return 0 ;; *) return 1 ;; esac
}

echo "[tunnel] 端口 $PORT，开始盯"
while :; do
  IFS='|' read -r name target re rport sport <<< "${BACKENDS[$IDX]}"
  url=$(current "$re")
  if [ -n "$url" ] && alive "$url"; then
    if [ "$(cat "$URLFILE" 2>/dev/null)" != "$url" ]; then
      echo "$url" > "$URLFILE"
      echo "[tunnel] $name 就绪：$url"
    fi
    sleep 45
    continue
  fi
  MISS=$((MISS + 1))
  echo "[tunnel] $(date '+%H:%M:%S') $name 不可用（第 $MISS 次）"
  start "$target" "$rport" "$sport"
  sleep 22
  if [ "$MISS" -ge 2 ] || [ -z "$(current "$re")" ]; then
    MISS=0
    IDX=$(( (IDX + 1) % ${#BACKENDS[@]} ))
  fi
done
