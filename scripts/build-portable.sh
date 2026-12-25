#!/usr/bin/env bash
# 打一个「绿色包」：解压即用，不用 npm install（依赖已经装好打进去）。
# 这是给「自己起服务、壳子填地址」这条路用的，和 DSPlayer 服务包是两条腿。
#
# 用法：bash scripts/build-portable.sh
# 产物：dist/wanyuan-<version>-green.zip
#
# 里面是什么：
#   wanyuan/               全部代码 + 生产依赖 + 配置（token 已清空、只带启用源）
#   wanyuan/install/       start.sh / start.bat / install.sh
#   wanyuan/.env.example   配置模板（首次启动会自动生成 .env 和口令）
# 不含：test/、dist/、.runtime/、.git/
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# 默认把子项目依赖一起打进去（解压就能起 4 个子服务）；--slim 出一份不带依赖的小包
# --no-sources 出一份不带内置源、示例源、源仓库、直播/猫源实例的干净壳子。
WITH_DEPS=1
NO_SOURCES=0
for a in "$@"; do
  [ "$a" = "--slim" ] && WITH_DEPS=0
  [ "$a" = "--no-sources" ] && NO_SOURCES=1
done

VER="$(node -p "require('./package.json').version")"
OUT="$ROOT/dist"
WORK="$(mktemp -d)"
APP="$WORK/wanyuan"
if [ "$NO_SOURCES" = "1" ]; then
  ZIP_NAME="wanyuan-$VER-nosource.zip"
  KIND="无源包"
else
  ZIP_NAME="wanyuan-$VER-green.zip"
  KIND="绿色包"
fi

echo "== $KIND v$VER，工作目录 $WORK"
mkdir -p "$APP" "$OUT"

cp -r src "$APP/"
# 通用应用：apps/builtin 声明 + apps/local 用户项目入口
[ -d apps ] && cp -r apps "$APP/" || true
# 示例源随包走：Python / drpy 源是文件形态，不带着就只剩配置里一条空壳。
# 无源包不带走 examples，避免用户拿到一份“没有源却还有源文件”的包。
if [ "$NO_SOURCES" = "0" ] && [ -d examples ]; then cp -r examples "$APP/"; fi
[ -d scripts ] && cp -r scripts "$APP/" || true
# JX 解析规则目录：自带的示例规则随包走，用户规则仍放 config/jx
[ -d jx ] && cp -r jx "$APP/" || true
cp -r install "$APP/"
cp package.json package-lock.json "$APP/" 2>/dev/null || cp package.json "$APP/"
# 构建时间随包走：同版本覆盖发布时，自更新靠它区分新构建。
printf '{"version":"%s","builtAt":"%s"}\n' "$VER" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$APP/build-info.json"
[ -f README.md ] && cp README.md "$APP/"
[ -f 使用说明.md ] && cp 使用说明.md "$APP/"
[ -f CHANGELOG.md ] && cp CHANGELOG.md "$APP/"
# 解压第一眼能看到的最短路径：不是所有人都能直接打开 .md
[ -f install/先看这里.txt ] && cp install/先看这里.txt "$APP/先看这里.txt"
[ -d docs ] && cp -r docs "$APP/"
# 包只带“读得完”的文档：历史截图、脑图源文件属于开发资料，不塞进安装包
rm -rf "$APP/docs/shots"
find "$APP/docs" -maxdepth 1 -type f -name '*.png' -delete 2>/dev/null || true
[ -f .env.example ] && cp .env.example "$APP/"

# 合并进来的项目本体：源码 + 源集合，不含子项目的 node_modules（体积 77MB）与运行数据
if [ -d vendor ]; then
  mkdir -p "$APP/vendor"
  if [ "$NO_SOURCES" = "0" ] && [ -d vendor/collections ]; then
    cp -r vendor/collections "$APP/vendor/"
  fi
  if [ -d vendor/projects ]; then
    mkdir -p "$APP/vendor/projects"
    for d in vendor/projects/*/; do
      name="$(basename "$d")"
      cp -r "$d" "$APP/vendor/projects/$name"
      rm -rf "$APP/vendor/projects/$name/node_modules" \
             "$APP/vendor/projects/$name/data" \
             "$APP/vendor/projects/$name/logs" \
             "$APP/vendor/projects/$name/.git" \
             "$APP/vendor/projects/$name/config/.env" \
             "$APP/vendor/projects/$name/.env"
      if [ "$WITH_DEPS" = "1" ] && [ -d "$d/node_modules" ]; then
        cp -r "$d/node_modules" "$APP/vendor/projects/$name/"
        echo "   子项目依赖：$name $(du -sh "$d/node_modules" | cut -f1)"
      fi
    done
  fi
  # 上游项目自带的演示截图与开发文档图片不是运行所需，安装包只留代码、模板和图标
  find "$APP/vendor/projects" -type d -name screenshots -prune -exec rm -rf {} + 2>/dev/null || true
  echo "   合并项目：$(ls "$APP/vendor/projects" 2>/dev/null | wc -l) 个（$(du -sh "$APP/vendor" | cut -f1)）"
fi

if [ -d node_modules ]; then
  cp -r node_modules "$APP/"
  # 测试工具的临时缓存（误跑 vitest 会留下几百个文件、几 MB），不进包
  rm -rf "$APP/node_modules/.vitest-cache" "$APP/node_modules/.vite" "$APP/node_modules/.cache"
  echo "   依赖：$(ls node_modules | wc -l) 个包（原生模块 $(find node_modules -name '*.node' | wc -l) 个，跨平台可用）"
else
  echo "! 没有 node_modules，先 npm install" >&2
  exit 1
fi

# 配置：清口令、只带启用中的源（和插件包同一套规则）
mkdir -p "$APP/config"
# 用户 JX 规则目录：空目录也带上，解压后直接丢 *.js/*.json 即可，不用自己 mkdir
mkdir -p "$APP/config/jx"
node - "$ROOT" "$APP" "$NO_SOURCES" <<'NODE'
const fs = require('fs');
const path = require('path');
const [root, app, noSourcesArg] = process.argv.slice(2);
const noSources = String(noSourcesArg) === '1';
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };

const main = readJson(path.join(root, 'config/sources.json'), {});
const iptv = readJson(path.join(root, 'config/iptv.json'), { sources: [] });
main.server = { ...(main.server || {}), port: 7788, host: '127.0.0.1', token: '' };
// 有直播源就随包开启；没有源时保持关闭，避免装完出现一个空直播页
main.iptv = { enabled: !noSources && (iptv.sources || []).length > 0 };
// 不把开发机的模型 Key 打进安装包：买家自己在 config/sources.json 里填
if (main.ai) main.ai.apiKey = '';
main.sources = [];
fs.writeFileSync(path.join(app, 'config/sources.json'), JSON.stringify(main, null, 2));
if (!noSources && (iptv.sources || []).length) fs.copyFileSync(path.join(root, 'config/iptv.json'), path.join(app, 'config/iptv.json'));
// 节目单源随包（只带地址，不带 6MB 解析缓存）：装完点「刷新」即可用，epg-cache.json 不随包。
const epg = readJson(path.join(root, 'config/epg.json'), { sources: [] });
if (!noSources && (epg.sources || []).length) fs.copyFileSync(path.join(root, 'config/epg.json'), path.join(app, 'config/epg.json'));

const runtime = readJson(path.join(root, 'config/sources.runtime.json'), { sources: [] });
// 服务型应用（jdd / 红果）的源由模块启动时自己导入。出厂配置如果还带着它们，
// 模块一启动就会多出一份同名的无哈希 id（旧记录又不在新机器的 sourceIds 里，摘不掉）。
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
const kept = noSources ? [] : (runtime.sources || []).filter(
  (s) => s && s.enabled !== false && s.channel !== 'adult' && !moduleManaged.has(s.module)
);
fs.writeFileSync(path.join(app, 'config/sources.runtime.json'), JSON.stringify({ sources: kept }, null, 2));

// 模块开关与出口开关：出厂一律「成人出口关闭」，不给第一次启动留隐患
for (const f of ['modules.json', 'channels.json']) {
  const p = path.join(root, 'config', f);
  if (!fs.existsSync(p)) continue;
  let data = readJson(p, {});
  if (f === 'channels.json' && data.adult) {
    data.adult = { ...data.adult, enabled: false, reason: '出厂默认关闭' };
  }
  if (f === 'modules.json') {
    // 出厂状态：内置模块全部已装+启用，成人模块一律关；不带开发机的绝对路径与已导入标记
    const ids = [];
    for (const base of ['src/modules/builtin', 'src/modules']) {
      const dir = path.join(app, base);
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir)) {
        if (fs.existsSync(path.join(dir, name, 'manifest.json'))) ids.push(name);
      }
    }
    // 通用应用（jdd / danmu / music / musicbox / hongguo / duoju / pikpak）没有 manifest，只有 app.json；
    // 漏掉它们，出厂配置会把子服务全判成「没装」，装完只剩一个空壳。
    // 同时读取 autostart/channel：声明「默认不启动」或「成人」的应用，出厂必须是关的，
    // 否则首次启动会绕过 app.json 直接拉起（PikPak 这类成人源尤其不能漏）。
    const appOff = new Set();
    for (const base of ['apps/builtin', 'apps/local']) {
      const dir = path.join(root, base);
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
    for (const id of new Set(ids)) {
      // 无源包关掉所有会自带/导入源的模块，避免启动后又偷偷长出源。
      const sourceModules = new Set(['packs-cn', 'adult', 'music', ...moduleManaged]);
      modules[id] = {
        installed: true,
        // 成人模块与声明 autostart:false 的应用默认关，其余内置模块首次启动即可用
        enabled: id !== 'adult' && !appOff.has(id) && !(noSources && sourceModules.has(id)),
        origin: 'builtin',
      };
    }
    data = { version: 1, modules };
  }
  fs.writeFileSync(path.join(app, 'config', f), JSON.stringify(data, null, 2));
}

// 自动化出厂：总开关开、作业用代码里的默认（备份/归位开，停源/同步关），
// 不带开发机上的运行记录与失败计数
fs.writeFileSync(
  path.join(app, 'config/automation.json'),
  JSON.stringify({ enabled: true, jobs: {}, quarantineFails: {} }, null, 2)
);

// 各板块自己的库：不带的话装完 IPTV 没台、猫源没实例、订阅是空的
const sharedConfigs = noSources
  ? ['vars.json', 'endpoints.json']
  : ['vars.json', 'catvod.json', 'catvod-sites.json', 'catvod-probe.json', 'endpoints.json', 'subscriptions.json'];
for (const f of sharedConfigs) {
  const src = path.join(root, 'config', f);
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(app, 'config', f));
}
// 外部接口只带地址与角色，不带开发机的检测结果（88 个站点 × 4 份镜像会把包撑大，
// 也会让新机器第一眼看到别人的耗时）。安装后点「全部检测」再落盘。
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
// 源仓库：不可用候选只留摘要，否则 repo.json 单文件就 8MB+
const repoPath = path.join(root, 'config/repo.json');
if (noSources) {
  fs.writeFileSync(path.join(app, 'config/repo.json'), JSON.stringify({ sources: [] }, null, 2));
} else if (fs.existsSync(repoPath)) {
  const { execFileSync } = require('node:child_process');
  execFileSync(process.execPath, [
    path.join(root, 'scripts/prune-repo.mjs'),
    repoPath,
    path.join(app, 'config/repo.json'),
  ], { stdio: 'inherit' });
}
console.log(`   源：${kept.length} 条（${noSources ? '无源包' : '已过滤停用源'}）`);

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

# 给 bat 补 CRLF，免得 Windows 下换行错乱
if [ -f "$APP/install/start.bat" ]; then
  python3 - "$APP/install/start.bat" <<'PY'
import sys
p = sys.argv[1]
data = open(p, 'rb').read().replace(b'\r\n', b'\n').replace(b'\n', b'\r\n')
open(p, 'wb').write(data)
PY
fi

chmod +x "$APP/install/start.sh" "$APP/install/install.sh"

# 打包前跑发布闸门：检查的是「真正要发出去的暂存目录」，不是源仓库。
# 这里固定要求至少 10 项真实断言；任何一项失败都非 0 退出，杜绝“没测试也绿”。
DEPS_ARG=""; [ "$WITH_DEPS" = "0" ] && DEPS_ARG="--allow-no-deps"
node scripts/check-release.mjs "$APP" $DEPS_ARG || { echo "发布闸门未通过，停止打包"; rm -rf "$WORK"; exit 1; }

# 架构与界面接线：依赖方向反了、页面引用了不存在的 id，都不许发版
node scripts/check-arch.mjs || { echo "架构检查未通过，停止打包"; rm -rf "$WORK"; exit 1; }
node scripts/check-ui.mjs || { echo "界面接线检查未通过，停止打包"; rm -rf "$WORK"; exit 1; }
node scripts/check-features.mjs || { echo "功能主表检查未通过，停止打包"; rm -rf "$WORK"; exit 1; }

cd "$WORK"
rm -f "$OUT/$ZIP_NAME"
if command -v zip >/dev/null 2>&1; then
  zip -qr "$OUT/$ZIP_NAME" wanyuan
else
  python3 - "$OUT/$ZIP_NAME" <<'PY'
import os, sys, zipfile
out = sys.argv[1]
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
    for base, _, files in os.walk('wanyuan'):
        for f in files:
            p = os.path.join(base, f)
            z.write(p, p)
PY
fi
rm -rf "$WORK"

SIZE="$(du -h "$OUT/$ZIP_NAME" | cut -f1)"
echo "== 完成：$OUT/$ZIP_NAME（$SIZE）"
echo "   Linux/macOS/Termux：unzip → cd wanyuan → bash install/install.sh"
echo "   Windows：          解压 → 双击 install\\start.bat"
echo "   起好后壳子填：      http://<本机IP>:7788/t4.json?pwd=<命令行打印的口令>"
