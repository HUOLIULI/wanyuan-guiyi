#!/usr/bin/env bash
# 多聚三合一：x64 Linux 给绿色包，arm64 Android 给 DSPlayer 服务包。
# 源在 vendor/projects/duoju，前端在 webassets/apps/{drama,read,music}。
# 每次构建先跑前缀补丁，保证上游更新后不会把 location.origin 的旧写法带进包里。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PROJ="$ROOT/vendor/projects/duoju"
GO="${GO:-$(command -v go)}"
[ -x "$GO" ] || { echo "! 找不到 go，先装 Go 1.25+" >&2; exit 1; }

TARGET="all"
for a in "$@"; do
  case "$a" in
    --x64) TARGET="x64" ;;
    --arm64) TARGET="arm64" ;;
  esac
done

node "$ROOT/scripts/patch-duoju-web.mjs" "$PROJ/webassets/apps"
cd "$PROJ"
gofmt -w rule.go main.go
GOTOOLCHAIN=auto "$GO" vet ./...

if [ "$TARGET" = "all" ] || [ "$TARGET" = "x64" ]; then
  echo "== duoju linux/amd64"
  GOTOOLCHAIN=auto GOOS=linux GOARCH=amd64 CGO_ENABLED=0 "$GO" build -trimpath -ldflags '-s -w' -o duoju .
  ls -lh duoju
fi

if [ "$TARGET" = "all" ] || [ "$TARGET" = "arm64" ]; then
  echo "== duoju android/arm64"
  GOTOOLCHAIN=auto GOOS=android GOARCH=arm64 CGO_ENABLED=0 "$GO" build -trimpath -ldflags '-s -w' -o duoju-arm64 .
  file duoju-arm64 || true
  ls -lh duoju-arm64
fi
