#!/usr/bin/env bash
# 重建内置 hongguo-multi-tv-openapi（Linux x64，纯 Go，无 CGO）。
# 上游更新后先同步源码，再跑这个脚本；不要只替换源码不重编二进制。
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$ROOT/vendor/projects/hongguo-multi-tv-openapi"
BIN="$SRC/hongguo-multi-tv-openapi"

cd "$SRC"
echo "==> 构建 $BIN"
GOPROXY="${GOPROXY:-https://proxy.golang.org,direct}" \
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 \
  go build -trimpath -ldflags='-s -w' -o "$BIN" ./cmd/openapi-server
ls -lh "$BIN"
