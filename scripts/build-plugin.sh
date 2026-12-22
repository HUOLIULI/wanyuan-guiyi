#!/usr/bin/env bash
# 打一个 DSPlayer 服务包（type=server）：跑在手机/盒子本机，不需要公网、不需要隧道。
#
# 用法：bash scripts/build-plugin.sh [--arm64]
# 产物：dist/wanyuan-<version>.zip（--arm64 时为 wanyuan-<version>-arm64.zip）
# 安装：DSPlayer → 插件 → 导入（选该 zip）→ 先装 nodejs 运行时插件 → 服务页启动「万源归一」
#
# 包结构必须严格按 DSPlayer 的服务包规范（lib/services/plugin_market/market_manager.dart
# 的 installServerPackageLocal / installServerPackage）：
#   zip 根部 server.json + workDir 指向的目录
# 两点容易踩：① server.json 必须在**根部**，它在子目录里会被判成"没找到 .so"而拒装；
#             ② workDir/entry 都是相对 <sdcard>/dsplayer/server/node/ 的路径。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# --arm64：只打 Android arm64 的 DSPlayer 服务包，去掉 x64/macOS/Windows 二进制和
# x64 专用子模块（jdd / hongguo / musicbox）。不传时保持原来的全平台服务包。
MOBILE=0
for a in "$@"; do
  case "$a" in --arm64|--mobile|--phone) MOBILE=1 ;; esac
done

VER="$(node -p "require('./package.json').version")"
SUFFIX=""
if [ "$MOBILE" = "1" ]; then SUFFIX="-arm64"; fi
NAME="wanyuan-$VER$SUFFIX"
OUT="$ROOT/dist"
WORK="$(mktemp -d)"
APP="$WORK/wanyuan"

echo "== 版本 $VER，工作目录 $WORK"
mkdir -p "$APP" "$OUT"

# ---- 代码与依赖（devDependencies 为空，node_modules 即生产依赖）----
cp -r src "$APP/"
# 通用应用：apps/builtin 声明 + apps/local 用户项目入口
[ -d apps ] && cp -r apps "$APP/" || true
# --arm64 不再剔除 jdd / hongguo / musicbox：三者在 vendor/projects 里都带 arm64 产物，
# 打包时把 Go 二进制换成 *-arm64，并清掉聚多多的 x64/win 原生依赖。缺 arm64 产物会在下面直接报错，
# 避免再打出一个“模块凭空消失”的包。
# 示例源随包走：Python / drpy 源是文件形态，不带着就只剩配置里一条空壳
[ -d examples ] && cp -r examples "$APP/" || true
[ -d scripts ] && cp -r scripts "$APP/" || true
cp package.json "$APP/"
# 构建时间随包走：同版本覆盖发布时，自更新靠它区分新构建。
printf '{"version":"%s","builtAt":"%s"}\n' "$VER" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$APP/build-info.json"
[ -f package-lock.json ] && cp package-lock.json "$APP/" || true
[ -f README.md ] && cp README.md "$APP/" || true
[ -f 使用说明.md ] && cp 使用说明.md "$APP/" || true
[ -f CHANGELOG.md ] && cp CHANGELOG.md "$APP/" || true
# 解压第一眼能看到的最短路径：不是所有人都能直接打开 .md
[ -f install/先看这里.txt ] && cp install/先看这里.txt "$APP/先看这里.txt" || true
# 文档一起带上：装到手机上也能就地查口径；历史截图/脑图源文件不进包
[ -d docs ] && cp -r docs "$APP/" || true
rm -rf "$APP/docs/shots"
find "$APP/docs" -maxdepth 1 -type f -name '*.png' -delete 2>/dev/null || true
# 整份拷贝：作用域包 @xmldom/xmldom 这类按包名逐个拷会丢目录层级
if [ -d "node_modules" ]; then
  cp -r node_modules "$APP/"
  # 测试工具的临时缓存（误跑 vitest 会留下几百个文件、几 MB），不进包
  rm -rf "$APP/node_modules/.vitest-cache" "$APP/node_modules/.vite" "$APP/node_modules/.cache"
  echo "   依赖：$(ls node_modules | wc -l) 个包（原生模块 $(find node_modules -name '*.node' | wc -l) 个）"
else
  echo "! 没有 node_modules，先 npm install" >&2
  exit 1
fi

# ---- 增强服务的子项目：必须随包（否则手机上点「模块」全部报缺目录）----
# vendor/projects 里每个子项目都有自己的 node_modules；只清数据/缓存，不动依赖。
if [ -d vendor/projects ]; then
  mkdir -p "$APP/vendor/projects"
  for d in vendor/projects/*/; do
    [ -d "$d" ] || continue
    name="$(basename "$d")"
    cp -r "$d" "$APP/vendor/projects/$name"
    rm -rf "$APP/vendor/projects/$name/data" \
           "$APP/vendor/projects/$name/logs" \
           "$APP/vendor/projects/$name/jdd-data" \
           "$APP/vendor/projects/$name/.git" \
           "$APP/vendor/projects/$name/.github" \
           "$APP/vendor/projects/$name/node_modules/.cache" \
           "$APP/vendor/projects/$name/node_modules/.vitest-cache"
    # 子项目可能自带 .env / 凭证 / 私钥；安装包只允许带 .env.example，绝不能再把开发机密钥发出去。
    find "$APP/vendor/projects/$name" -type f \( -name '.env' -o -name '.env.*' -o -name 'credentials.json' -o -name '*.pem' -o -name '*.key' \) ! -name '*.example' -delete 2>/dev/null || true
    if [ "$MOBILE" = "1" ]; then
      P="$APP/vendor/projects/$name"
      case "$name" in
        hongguo-multi-tv-openapi)
          [ -f "$d/hongguo-multi-tv-openapi-arm64" ] || { echo "! 缺少 $name 的 arm64 二进制，先跑 scripts/build-hongguo.sh --arm64" >&2; exit 1; }
          install -m 0755 "$d/hongguo-multi-tv-openapi-arm64" "$P/hongguo-multi-tv-openapi"
          rm -f "$P/hongguo-multi-tv-openapi-arm64"
          ;;
        go-music-dl)
          [ -f "$d/music-dl-arm64" ] || { echo "! 缺少 $name 的 arm64 二进制，先跑 scripts/build-music-dl.sh --arm64" >&2; exit 1; }
          install -m 0755 "$d/music-dl-arm64" "$P/music-dl"
          rm -f "$P/music-dl-arm64"
          ;;
        duoju)
          [ -f "$d/duoju-arm64" ] || { echo "! 缺少 $name 的 arm64 二进制，先跑 scripts/build-duoju.sh --arm64" >&2; exit 1; }
          install -m 0755 "$d/duoju-arm64" "$P/duoju"
          rm -f "$P/duoju-arm64"
          ;;
        djnode)
          # 聚多多是纯 Node，但依赖里带了 koffi/nice 的多平台原生包：只留 arm64，别把 x64/win 塞进手机包
          find "$P/node_modules" -type d \( -name '*linux-x64*' -o -name '*win32*' -o -name '*darwin*' \) -prune -exec rm -rf {} + 2>/dev/null || true
          find "$P/node_modules" -type f -name '*.node' \( -path '*x64*' -o -path '*win32*' -o -path '*darwin*' \) -delete 2>/dev/null || true
          ;;
      esac
    fi
    echo "   子项目 $name $(du -sh "$APP/vendor/projects/$name" | cut -f1)"
    find "$APP/vendor/projects/$name" -type d -name screenshots -prune -exec rm -rf {} + 2>/dev/null || true
  done
fi
[ -d vendor/collections ] && mkdir -p "$APP/vendor" && cp -r vendor/collections "$APP/vendor/" || true

# 手机 arm64：fpcalc 只留 Linux arm64，music-tag 只留 Android arm64，去掉 win/mac/x64 原生包
if [ "$MOBILE" = "1" ]; then
  LX="$APP/vendor/projects/lx-music-sync-server"
  if [ -d "$LX" ]; then
    rm -f "$LX/public/music/bin/fpcalc-macos"           "$LX/public/music/bin/fpcalc-win-x64.exe"           "$LX/public/music/bin/fpcalc-linux-x64"
    rm -rf "$LX/node_modules/music-tag-native-linux-x64-gnu"
    find "$LX/node_modules" -type d \( -name 'win32-*' -o -name 'darwin-*' -o -name 'linux-x64' \) -prune -exec rm -rf {} + 2>/dev/null || true
    node "$ROOT/scripts/patch-lx-mobile.mjs" "$LX"
  fi
  echo "   手机裁剪：已去掉 x64/macOS/Windows 二进制与 x64 专用模块"
fi

# ---- 配置：清掉口令、只带启用中的源 ----
mkdir -p "$APP/config"
node - "$ROOT" "$APP" <<'NODE'
const fs = require('fs');
const path = require('path');
const [root, app] = process.argv.slice(2);

const readJson = (f, d) => {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; }
};

// 主配置：token 置空（本机跑，不设口令），只监听回环
const main = readJson(path.join(root, 'config/sources.json'), {});
const iptv = readJson(path.join(root, 'config/iptv.json'), { sources: [] });
main.server = { ...(main.server || {}), port: 7788, host: '127.0.0.1', token: '' };
// 有直播源就随包开启；没有源时保持关闭，避免装完出现一个空直播页
main.iptv = { enabled: (iptv.sources || []).length > 0 };
// 不把开发机的模型 Key 打进安装包：买家自己在 config/sources.json 里填
if (main.ai) main.ai.apiKey = '';
main.sources = [];
fs.writeFileSync(path.join(app, 'config/sources.json'), JSON.stringify(main, null, 2));
if ((iptv.sources || []).length) fs.copyFileSync(path.join(root, 'config/iptv.json'), path.join(app, 'config/iptv.json'));

// 运行时源：只保留启用中的；模块托管的源（jdd / 红果）由模块启动时自己导入，
// 不写进厂配置，否则第一次启动会多出一份同名的无哈希 id。
const runtime = readJson(path.join(root, 'config/sources.runtime.json'), { sources: [] });
const moduleManaged = new Set();
for (const base of ['apps/builtin', 'apps/local']) {
  const dir = path.join(root, base);
  if (!fs.existsSync(dir)) continue;
  for (const name of fs.readdirSync(dir)) {
    const f = path.join(dir, name, 'app.json');
    if (!fs.existsSync(f)) continue;
    try { const d = JSON.parse(fs.readFileSync(f, 'utf8')); if (d.id && (d.sourceExport || (Array.isArray(d.sources) && d.sources.length))) moduleManaged.add(d.id); } catch {}
  }
}
const kept = (runtime.sources || []).filter((s) => s && s.enabled !== false && !moduleManaged.has(s.module));
fs.writeFileSync(
  path.join(app, 'config/sources.runtime.json'),
  JSON.stringify({ sources: kept }, null, 2)
);

// 各板块自己的库：不带的话装完 IPTV 没台、猫源没实例、订阅是空的
for (const f of [
  'vars.json',
  'catvod.json',
  'catvod-sites.json',
  'catvod-probe.json',
  'endpoints.json',
  'subscriptions.json'
]) {
  const src = path.join(root, 'config', f);
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(app, 'config', f));
}
// 外部接口只带地址与角色，不带开发机的检测结果；安装后点「全部检测」再落盘。
{
  const epPath = path.join(app, 'config/endpoints.json');
  if (fs.existsSync(epPath)) {
    const ep = JSON.parse(fs.readFileSync(epPath, 'utf8'));
    ep.endpoints = (ep.endpoints || []).map(({ id, name, role, url, priority, enabled, note }) => ({
      id, name, role, url, priority, enabled, note
    }));
    fs.writeFileSync(epPath, JSON.stringify(ep, null, 2));
  }
}
// 模块开关：手机端要「装完就能用」，所以除了成人模块，其余模块全开。
{
  const ids = [];
  for (const base of ['src/modules/builtin', 'src/modules']) {
    const dir = path.join(app, base);
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (fs.existsSync(path.join(dir, name, 'manifest.json'))) ids.push(name);
    }
  }
  // 通用应用只有 app.json：漏掉它们，装到壳子里会看到子服务「没装」。
  // 这里必须扫打包后的 app 目录，而不是源仓库，否则 --arm64 删掉的 x64 模块又会被写回来。
  // autostart:false / channel:adult 的应用出厂必须关；只按 id !== 'adult' 判断会漏掉 PikPak。
  const appOff = new Set();
  for (const base of ['apps/builtin', 'apps/local']) {
    const dir = path.join(app, base);
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      const f = path.join(dir, name, 'app.json');
      if (!fs.existsSync(f)) continue;
      try {
        const d = JSON.parse(fs.readFileSync(f, 'utf8'));
        if (d.id) ids.push(d.id);
        if (d.id && (d.autostart === false || String(d.channel || '').toLowerCase() === 'adult')) appOff.add(d.id);
      } catch {}
    }
  }
  const modules = {};
  for (const id of new Set(ids)) modules[id] = { installed: true, enabled: id !== 'adult' && !appOff.has(id), origin: 'builtin' };
  fs.writeFileSync(path.join(app, 'config/modules.json'), JSON.stringify({ version: 1, modules }, null, 2));
}

// 源仓库：不可用候选只留摘要，否则 repo.json 单文件就 8MB+
const repoPath = path.join(root, 'config/repo.json');
if (fs.existsSync(repoPath)) {
  const { execFileSync } = require('node:child_process');
  execFileSync(process.execPath, [
    path.join(root, 'scripts/prune-repo.mjs'),
    repoPath,
    path.join(app, 'config/repo.json'),
  ], { stdio: 'inherit' });
}
console.log(`   源：${kept.length} 条（已过滤停用源）`);

// 体检结果一起带上：装完打开管理台就能看到哪些源「能用但不顺手」，不用先自己跑一遍
// 运行态体检现在落在 config/health.json；旧位置只做回退。打包必须带最新报告，
// 否则包里永远是上一次的 180 条，质量闸门看起来像没跑过。
const hsrc = [path.join(root, 'config/health.json'), path.join(root, '.runtime/health.json')].find((f) => fs.existsSync(f)) || '';
if (fs.existsSync(hsrc)) {
  parse: {
    let data;
    try { data = JSON.parse(fs.readFileSync(hsrc, 'utf8')); } catch { break parse; }
    // 模块源自带 app.json 声明，运行时才登记，不在 repo.json 里；
    // 若只按 repo 源过滤，多聚/PikPak 的体检证据会被丢掉，首装 T4 就不出源。
    const ids = new Set([...kept.map((x) => x.id), ...Object.keys(data.sources || {})]);
    const picked = {};
    for (const [id, row] of Object.entries(data.sources || {})) if (ids.has(id)) picked[id] = row;
    fs.mkdirSync(path.join(app, '.runtime'), { recursive: true });
    fs.writeFileSync(path.join(app, '.runtime/health.json'), JSON.stringify({ ...data, sources: picked }, null, 2));
    console.log(`   体检记录：${Object.keys(picked).length} 条`);
  }
}
NODE

# ---- 服务包 manifest：DSPlayer 认的字段 ----
# 解压落点 <sdcard>/dsplayer/server/node/，启动 = __plugin:nodejs__/bin/node24-arm64 <workDir>/<entry>
cat > "$WORK/server.json" <<JSON
{
  "serviceName": "万源归一",
  "workDir": "wanyuan",
  "entry": "src/index.js",
  "port": 7788,
  "runtime": "node",
  "autoStart": true,
  "version": "$VER",
  "desc": "万源归一 v$VER：把 Legado 书源/漫画源/订阅源与影视 py/js/json/xml 源统一成一套 T4 + CMS 接口，跑在本机 7788 端口。小说带 [书]、漫画带 [画] 后缀，壳子按标签归书架。管理台 http://127.0.0.1:7788 ，配置地址 /t4.json（DSPlayer 推荐，T4 原生，单源可直接贴 /t4/<key>），另有 /api.php/provide/vod CMS 兼容、/diag 诊断、/health-report 体检。启动需 nodejs 运行时插件。"
}
JSON

# ---- 打成 zip（根部 server.json + wanyuan/）----
cd "$WORK"
rm -f "$OUT/$NAME.zip"
if command -v zip >/dev/null 2>&1; then
  zip -qr "$OUT/$NAME.zip" server.json wanyuan
else
  python3 - "$OUT/$NAME.zip" <<'PY'
import os, sys, zipfile
out = sys.argv[1]
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
    z.write('server.json', 'server.json')
    for base, _, files in os.walk('wanyuan'):
        for f in files:
            p = os.path.join(base, f)
            z.write(p, p)
PY
fi

SIZE="$(du -h "$OUT/$NAME.zip" | cut -f1)"
echo "== 完成：$OUT/$NAME.zip（$SIZE）"
echo "   安装：DSPlayer → 插件 → 导入 → 选这个 zip（先装 nodejs 运行时插件）"
echo "   启动：插件/服务页 → 万源归一 → 启动（首次自启，端口 7788）"
echo "   使用：配置地址 http://127.0.0.1:7788/t4.json"
echo "        或单源 http://127.0.0.1:7788/api/源名（照 drpy-node 习惯）"
