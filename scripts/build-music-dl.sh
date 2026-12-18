#!/usr/bin/env bash
# 重新编译内置 go-music-dl（上游源码更新后执行；二进制不会自动跟随）。
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
DIR="$ROOT/vendor/projects/go-music-dl"
if [ ! -d "$DIR" ]; then
  echo "缺少 $DIR；先按 apps/builtin/musicbox/app.json 的 repo 拉取上游" >&2
  exit 1
fi
if ! command -v go >/dev/null 2>&1; then
  echo "需要 Go 1.25+（或允许 GOTOOLCHAIN=auto 自动下载）" >&2
  exit 1
fi
cd "$DIR"
GOTOOLCHAIN=auto CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o music-dl ./cmd/music-dl
echo "已重建 $DIR/music-dl（$(du -h music-dl | cut -f1)）"
