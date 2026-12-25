#!/usr/bin/env bash
# 万源归一 一键安装（在已解压的目录里执行；drpy-node 的 autorun 同款体验）
#
#   bash install/install.sh              安装并启动
#   bash install/install.sh --autostart  安装 + 注册开机自启（有 pm2 用 pm2，没有则写 crontab @reboot）
#   bash install/install.sh --no-start   只装依赖、生成配置，不启动
#
# 可重复执行：依赖已装、配置已存在都会跳过，所以「更新代码后重跑一遍」也是对的。
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
AUTOSTART=0
DO_START=1
for arg in "$@"; do
  case "$arg" in
    --autostart) AUTOSTART=1 ;;
    --no-start) DO_START=0 ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
  esac
done

g() { printf '\033[32m%s\033[0m\n' "$*"; }
y() { printf '\033[33m%s\033[0m\n' "$*"; }
r() { printf '\033[31m%s\033[0m\n' "$*"; }
step() { printf '\n\033[36m==> %s\033[0m\n' "$*"; }

step "检查环境"
if [ ! -f "$ROOT/package.json" ] || [ ! -f "$ROOT/src/index.js" ]; then
  r "这里不是万源归一目录（缺 package.json / src/index.js）。先把绿色包解压，再进来执行。"
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  r "没找到 node。"
  echo "  Termux:        pkg install nodejs-lts"
  echo "  Ubuntu/Debian: curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install -y nodejs"
  echo "  CentOS:        curl -fsSL https://rpm.nodesource.com/setup_22.x | sudo bash - && sudo yum install -y nodejs"
  echo "  或用 nvm:      curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash && source ~/.bashrc && nvm install 22"
  exit 1
fi
NODE_V="$(node -p 'process.versions.node')"
NODE_MAJOR="${NODE_V%%.*}"
if [ "$NODE_MAJOR" -lt 20 ]; then
  r "Node $NODE_V 太旧，需要 >= 20。"
  exit 1
fi
g "  Node $NODE_V"

step "安装依赖"
# 「装过」的判据是 npm 自己写的 $ROOT/node_modules/.package-lock.json，不是「目录非空」：
# 装到一半断网时 npm 会留下半成品（没有 .package-lock.json），旧逻辑会把它当成装好了，
# 于是下次联网重跑直接跳过、永远补不齐（V57 实测）。半成品一律先清掉再重装。
if [ -d "$ROOT/node_modules" ] && [ -f "$ROOT/node_modules/.package-lock.json" ]; then
  g "  已存在 node_modules，跳过（要强制重装就删掉它再跑）"
else
  if [ -d "$ROOT/node_modules" ] && [ -n "$(ls -A "$ROOT/node_modules" 2>/dev/null | head -1)" ]; then
    y "  发现上次没装完的 node_modules（缺 .package-lock.json），清掉重装…"
    rm -rf "$ROOT/node_modules" "$ROOT/.staging" 2>/dev/null || true
  fi
  if ! npm install --omit=dev --no-audit --no-fund; then
    y "  默认源失败，换 npmmirror 再试…"
    npm install --omit=dev --no-audit --no-fund --registry=https://registry.npmmirror.com || {
      r "依赖装不上"
      y "  已清理半成品，联网后重跑 bash install/install.sh 即可补齐"
      rm -rf "$ROOT/node_modules" "$ROOT/.staging" 2>/dev/null || true
      exit 1
    }
  fi
  g "  依赖就绪"
fi

step "生成配置"
if [ ! -f "$ROOT/.env" ]; then
  TOKEN="wy-$(node -e "process.stdout.write(Math.random().toString(36).slice(2,10))")"
  cat > "$ROOT/.env" <<EOF
# 万源归一 配置（改完 bash install/start.sh restart）
WANYUAN_PORT=7788
WANYUAN_HOST=0.0.0.0
WANYUAN_TOKEN=$TOKEN
EOF
  g "  已生成 .env（口令 $TOKEN）"
else
  g "  .env 已存在，保持不动"
fi

if [ ! -f "$ROOT/config/sources.runtime.json" ]; then
  y "  警告：没有 config/sources.runtime.json，壳子里会一个源都没有。"
  y "        管理台 http://127.0.0.1:7788/ 里可以导入源，或用 wanyuan import。"
fi

if [ "$AUTOSTART" = "1" ]; then
  step "注册开机自启"
  if command -v pm2 >/dev/null 2>&1; then
    pm2 delete wanyuan >/dev/null 2>&1 || true
    pm2 start "$ROOT/src/index.js" --name wanyuan --cwd "$ROOT" --time -- serve >/dev/null 2>&1 \
      && pm2 save >/dev/null 2>&1 \
      && { g "  已用 pm2 托管"; y "  开机自启还需执行一次：pm2 startup（按它打印的命令再执行一遍）"; } \
      || y "  pm2 托管失败，退回手动启动"
  else
    if command -v crontab >/dev/null 2>&1; then
      LINE="@reboot cd $ROOT && bash install/start.sh start >/dev/null 2>&1"
      # 去重按「精确安装目录」+ 固定 marker，而不是 grep -v wanyuan：
      # 解压目录名不含 wanyuan（比如 wanyuan-1.3.0）时旧写法去不掉旧行，
      # 每跑一次 --autostart 就多一条 @reboot（V57 实测重复）。
      MARK="# wanyuan-autostart"
      ( crontab -l 2>/dev/null | grep -v -F "cd $ROOT && bash install/start.sh start" | grep -v -F "$MARK" ; echo "$LINE $MARK" ) | crontab - \
        && g "  已写入 crontab @reboot" || y "  crontab 写入失败"
    else
      y "  没有 pm2 也没有 crontab，跳过自启（可自己加 systemd 单元，见 docs/08）"
    fi
  fi
fi

if [ "$DO_START" = "1" ]; then
  step "启动"
  bash install/start.sh start
else
  step "完成（未启动）"
  echo "  启动：bash install/start.sh start"
fi
