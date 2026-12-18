#!/usr/bin/env bash
# 重建内置 hongguo-multi-tv-openapi（Linux，纯 Go，无 CGO）。
# 默认 amd64；传 --arm64 产出 hongguo-multi-tv-openapi-arm64，供手机包使用。
# Android 的 Node 插件跑在 bionic 上，不能拿 glibc 的 linux/arm64 二进制；
# 这里直接交叉编译 GOOS=android，解释器为 /system/bin/linker64。
# 上游更新后先同步源码，再跑这个脚本；不要只替换源码不重编二进制。
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$ROOT/vendor/projects/hongguo-multi-tv-openapi"
ARCH=amd64
TARGET_OS=linux
BIN="$SRC/hongguo-multi-tv-openapi"
for a in "$@"; do
  case "$a" in --arm64) ARCH=arm64; TARGET_OS=android; BIN="$SRC/hongguo-multi-tv-openapi-arm64" ;; esac
done

cd "$SRC"
echo "==> 构建 $BIN"
GOPROXY="${GOPROXY:-https://proxy.golang.org,direct}" GOTOOLCHAIN="${GOTOOLCHAIN:-auto}" \
CGO_ENABLED=0 GOOS="$TARGET_OS" GOARCH="$ARCH" \
  "${GO_BIN:-go}" build -trimpath -ldflags='-s -w' -o "$BIN" ./cmd/openapi-server
ls -lh "$BIN"
