#!/usr/bin/env bash
# 给合并进来的子项目装依赖。
#
# 为什么不在绿色包里直接带 node_modules：
#   三个子项目加起来 77MB，包里一大半体积是它们的依赖；
#   而它们只在「真的要用那个服务」时才需要 —— 不带依赖也能启服务本体，
#   模块页会明确写「缺依赖：xxx（在该目录执行 npm install --omit=dev）」。
#
# 用法：
#   bash install/modules-deps.sh            # 装全部
#   bash install/modules-deps.sh jdd music  # 只装某几个
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT" || exit 1

ALL="djnode danmu-api lx-music-sync-server"
TARGETS="${*:-$ALL}"
FAIL=0

for name in $TARGETS; do
  dir="vendor/projects/$name"
  if [ ! -d "$dir" ]; then
    echo "！跳过 $name：目录不存在（$dir）"
    continue
  fi
  if [ ! -f "$dir/package.json" ]; then
    echo "！跳过 $name：没有 package.json"
    continue
  fi
  echo "== $name"
  if ( cd "$dir" && npm install --omit=dev --no-audit --no-fund ); then
    echo "   ok"
  else
    echo "   ！失败（网络不通就先手动进目录跑 npm install）"
    FAIL=1
  fi
done

echo
if [ "$FAIL" = "0" ]; then
  echo "依赖装好了。重启服务后到管理台「模块」页看状态是否变成 running。"
else
  echo "有项目没装上，其余模块不受影响（缺依赖的模块会显示 need-deps，不会拖垮主服务）。"
fi
exit "$FAIL"
