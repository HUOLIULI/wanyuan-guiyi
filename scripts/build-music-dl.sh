#!/usr/bin/env bash
# 重新编译内置 go-music-dl（上游源码更新后执行；二进制不会自动跟随）。
# 默认 amd64；传 --arm64 产出 music-dl-arm64，供手机包使用。
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
DIR="$ROOT/vendor/projects/go-music-dl"
ARCH=amd64
BIN="$DIR/music-dl"
for a in "$@"; do
  case "$a" in --arm64) ARCH=arm64; BIN="$DIR/music-dl-arm64" ;; esac
done
if [ ! -d "$DIR" ]; then
  echo "缺少 $DIR；先按 apps/builtin/musicbox/app.json 的 repo 拉取上游" >&2
  exit 1
fi
if ! command -v go >/dev/null 2>&1; then
  echo "需要 Go 1.25+（或允许 GOTOOLCHAIN=auto 自动下载）" >&2
  exit 1
fi
cd "$DIR"
GOTOOLCHAIN="${GOTOOLCHAIN:-auto}" CGO_ENABLED=0 GOOS=linux GOARCH="$ARCH" \
  "${GO_BIN:-go}" build -trimpath -ldflags='-s -w' -o "$BIN" ./cmd/music-dl
echo "已重建 $BIN（$(du -h "$BIN" | cut -f1)）"
