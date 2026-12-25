#!/usr/bin/env bash
# 万源归一 启停脚本（Linux / macOS / Termux 通用）
#
#   bash install/start.sh            启动（后台常驻，有 pm2 就用 pm2）
#   bash install/start.sh stop       停止
#   bash install/start.sh restart    重启
#   bash install/start.sh status     看状态
#   bash install/start.sh log        跟日志
#   bash install/start.sh fg         前台跑（调试用，Ctrl+C 退出）
#
# 配置走 .env（WANYUAN_PORT / WANYUAN_HOST / WANYUAN_TOKEN），改完 restart 即可。
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

RUNTIME="$ROOT/.runtime"
PID_FILE="$RUNTIME/serve.pid"
LOG_FILE="$RUNTIME/serve.log"
mkdir -p "$RUNTIME"
# 先建日志文件：首次启动时 wc -c < 一个不存在的文件会在控制台留一行
# “No such file or directory”，看起来像启动失败，其实只是日志还没创建。
touch "$LOG_FILE"

APP_NAME="wanyuan"
CMD="${1:-start}"

# ---------- 小工具 ----------
c_g() { printf '\033[32m%s\033[0m\n' "$*"; }
c_y() { printf '\033[33m%s\033[0m\n' "$*"; }
c_r() { printf '\033[31m%s\033[0m\n' "$*"; }

need_node() {
  if ! command -v node >/dev/null 2>&1; then
    c_r "没找到 node。请先装 Node.js 20 或更高版本：https://nodejs.org/"
    c_r "  Termux: pkg install nodejs-lts"
    c_r "  Ubuntu/Debian: curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install -y nodejs"
    exit 1
  fi
  local v major
  v="$(node -p 'process.versions.node')"
  major="${v%%.*}"
  if [ "$major" -lt 20 ]; then
    c_r "Node 版本太低（当前 $v），需要 >= 20。"
    exit 1
  fi
}

ensure_deps() {
  if [ -d "$ROOT/node_modules" ] && [ -f "$ROOT/node_modules/.package-lock.json" ]; then
    return 0
  fi
  # 目录非空不算装好：装到一半断网会留下没有 .package-lock.json 的半成品，
  # 旧写法会直接 return 0，之后每次都跳过、永远补不齐（V57 实测）。
  if [ -d "$ROOT/node_modules" ] && [ "$(ls -A "$ROOT/node_modules" 2>/dev/null | head -1)" ]; then
    c_y "上次依赖没装完，清掉重装…"
    rm -rf "$ROOT/node_modules" "$ROOT/.staging" 2>/dev/null || true
  fi
  c_y "首次运行，安装依赖（纯 JS，无编译，约 10–30 秒）…"
  if ! npm install --omit=dev --no-audit --no-fund; then
    c_y "默认源失败，换国内镜像再试…"
    npm install --omit=dev --no-audit --no-fund --registry=https://registry.npmmirror.com || {
      c_r "依赖安装失败。手动执行：npm install --omit=dev"
      exit 1
    }
  fi
}

ensure_env() {
  local token=""
  if [ -f "$ROOT/.env" ]; then
    token="$(grep -E '^[[:space:]]*(export[[:space:]]+)?WANYUAN_TOKEN=' "$ROOT/.env" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '"'"'"' ')"
  fi
  if [ -f "$RUNTIME/token" ]; then
    token="$(cat "$RUNTIME/token" 2>/dev/null)"
  fi
  if [ -z "$token" ]; then
    token="wy-$(node -e "process.stdout.write(Math.random().toString(36).slice(2,10))")"
    printf '%s' "$token" > "$RUNTIME/token"
  fi
  if [ ! -f "$ROOT/.env" ]; then
    cat > "$ROOT/.env" <<EOF
# 万源归一 配置（改完执行 bash install/start.sh restart）
# 端口，被占就改这里
WANYUAN_PORT=7788
# 监听地址：0.0.0.0 = 同一局域网/公网可访问；127.0.0.1 = 只本机（装进壳子本机时用）
WANYUAN_HOST=0.0.0.0
# 访问口令，壳子地址里带 ?pwd= 这个值
WANYUAN_TOKEN=$token
EOF
  fi
  [ -f "$RUNTIME/token" ] || printf '%s' "$token" > "$RUNTIME/token"
}

read_env() {
  local key="$1" def="${2:-}"
  local val=""
  if [ -f "$ROOT/.env" ]; then
    val="$(grep -E "^[[:space:]]*(export[[:space:]]+)?$key=" "$ROOT/.env" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '"'"'"' ')"
  fi
  [ -n "$val" ] && printf '%s' "$val" || printf '%s' "$def"
}

lan_ip() {
  local ip=""
  # 跳过回环与 169.254/172.17 这类链路本地、docker 网段，取第一个像样的内网/公网地址
  ip="$(hostname -I 2>/dev/null | tr ' ' '\n' | grep -vE '^(127\.|169\.254\.|172\.1[7-9]\.|172\.2[0-9]\.|172\.3[01]\.)' | head -1)"
  [ -z "$ip" ] && ip="$(ip route get 1.1.1.1 2>/dev/null | awk '/src/ {for(i=1;i<=NF;i++) if($i=="src") print $(i+1)}')"
  [ -z "$ip" ] && ip="$(ifconfig 2>/dev/null | awk '/inet / && $2!="127.0.0.1" && $2 !~ /^169\.254/ {print $2; exit}')"
  case "$ip" in 169.254.*|127.*|"") ip="" ;; esac
  printf '%s' "$ip"
}

running_pid() {
  local pid=""
  if [ -f "$PID_FILE" ]; then pid="$(cat "$PID_FILE" 2>/dev/null)"; fi
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then printf '%s' "$pid"; return 0; fi
  # 端口上如果是本工程起的，兜底认领
  pid="$(ss -ltnp 2>/dev/null | grep ":$PORT " | sed -E 's/.*pid=([0-9]+).*/\1/' | head -1)"
  [ -n "$pid" ] && printf '%s' "$pid"
}

has_pm2() { command -v pm2 >/dev/null 2>&1; }

print_urls() {
  local ip token port
  ip="$(lan_ip)"
  port="$(read_env WANYUAN_PORT 7788)"
  token="$(read_env WANYUAN_TOKEN '')"
  [ -z "$token" ] && [ -f "$RUNTIME/token" ] && token="$(cat "$RUNTIME/token" 2>/dev/null)"
  local shown="$ip"
  [ -z "$shown" ] && shown="<本机IP>"
  echo
  c_g "万源归一已就绪"
  [ -z "$ip" ] && c_y "  （没探到局域网地址，请用 ifconfig/ip addr 查本机 IP 替换 <本机IP>）"
  echo "  管理台     http://$shown:$port/"
  echo "  单源接口   http://$shown:$port/api/<源名>?pwd=$token"
  echo "  DSPlayer   http://$shown:$port/json/all.json?pwd=$token"
  echo "             （drpy-node 同结构，type=4，一条地址导入全部源）"
  echo "  本机自测   curl --noproxy '*' \"http://127.0.0.1:$port/api/v1/ping?token=$token\""
  echo "  口令       $token"
  echo "  配置       $ROOT/.env     日志 $LOG_FILE"
  echo
}

PORT="$(read_env WANYUAN_PORT 7788)"

case "$CMD" in
  fg|dev)
    need_node; ensure_deps; ensure_env
    exec node src/index.js serve
    ;;

  stop)
    pid="$(running_pid)"
    if [ -n "$pid" ]; then
      kill "$pid" 2>/dev/null
      for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$pid" 2>/dev/null || break; sleep 0.3; done
      kill -9 "$pid" 2>/dev/null || true
      rm -f "$PID_FILE"
      c_g "已停止（pid $pid）"
    else
      c_y "没在运行"
    fi
    if has_pm2 && pm2 describe "$APP_NAME" >/dev/null 2>&1; then
      pm2 delete "$APP_NAME" >/dev/null 2>&1 || true
      c_g "已停止 pm2 进程 $APP_NAME"
    fi
    ;;

  restart)
    "$0" stop >/dev/null 2>&1 || true
    sleep 1
    exec "$0" start
    ;;

  status)
    pid="$(running_pid)"
    if [ -n "$pid" ]; then
      c_g "运行中（pid $pid，端口 $PORT）"
      print_urls
    else
      c_y "未运行"
    fi
    ;;

  log|logs)
    tail -n 100 -f "$LOG_FILE"
    ;;

  start)
    need_node
    ensure_deps
    ensure_env
    PORT="$(read_env WANYUAN_PORT 7788)"

    pid="$(running_pid)"
    if [ -n "$pid" ]; then
      c_y "已经在跑了（pid $pid）"
      print_urls
      exit 0
    fi

    if has_pm2; then
      c_y "检测到 pm2，用它托管（开机自启：pm2 startup && pm2 save）"
      pm2 delete "$APP_NAME" >/dev/null 2>&1 || true
      if pm2 start src/index.js --name "$APP_NAME" --time -- serve >>"$LOG_FILE" 2>&1 \
        && pm2 describe "$APP_NAME" >/dev/null 2>&1; then
        pm2 save >/dev/null 2>&1 || true
        sleep 2
        print_urls
        exit 0
      fi
      c_r "pm2 启动失败，退回后台直跑"
    fi

    # setsid：必须脱离当前会话的进程组。只用 nohup 时，父 shell 被回收会连带把
    # 整个进程组 KILL 掉——表现就是「服务无声无息没了、端口不监听、隧道跟着空转」。
    # 日志是追加的，旧的一次 EADDRINUSE 会永远留在里面。只认本次启动之后新写的那段，
    # 否则「端口被占用」会误报，把一次本来成功的启动判成失败。
    LOG_MARK=$(wc -c < "$LOG_FILE" 2>/dev/null | tr -d ' ' || echo 0)
    [ -z "$LOG_MARK" ] && LOG_MARK=0
    new_log() { tail -c "+$((LOG_MARK + 1))" "$LOG_FILE" 2>/dev/null; }

    setsid nohup node src/index.js serve >>"$LOG_FILE" 2>&1 &
    echo $! > "$PID_FILE"

    for _ in $(seq 1 40); do
      if new_log | grep -q "已启动"; then break; fi
      if ! kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
        c_r "启动失败，最后 20 行日志："
        tail -n 20 "$LOG_FILE"
        exit 1
      fi
      sleep 0.5
    done

    if new_log | grep -q "EADDRINUSE"; then
      c_r "端口 $PORT 被占用。改 .env 里的 WANYUAN_PORT 再 start。"
      exit 1
    fi

    print_urls
    ;;

  *)
    echo "用法：bash install/start.sh [start|stop|restart|status|log|fg]"
    exit 2
    ;;
esac
