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
WITH_DEPS=1
for a in "$@"; do [ "$a" = "--slim" ] && WITH_DEPS=0; done

VER="$(node -p "require('./package.json').version")"
OUT="$ROOT/dist"
WORK="$(mktemp -d)"
APP="$WORK/wanyuan"

echo "== 绿色包 v$VER，工作目录 $WORK"
mkdir -p "$APP" "$OUT"

cp -r src "$APP/"
# 通用应用：apps/builtin 声明 + apps/local 用户项目入口
[ -d apps ] && cp -r apps "$APP/" || true
# 示例源随包走：Python / drpy 源是文件形态，不带着就只剩配置里一条空壳
[ -d examples ] && cp -r examples "$APP/" || true
[ -d scripts ] && cp -r scripts "$APP/" || true
cp -r install "$APP/"
cp package.json package-lock.json "$APP/" 2>/dev/null || cp package.json "$APP/"
[ -f README.md ] && cp README.md "$APP/"
[ -f 使用说明.md ] && cp 使用说明.md "$APP/"
[ -f CHANGELOG.md ] && cp CHANGELOG.md "$APP/"
[ -d docs ] && cp -r docs "$APP/"
[ -f .env.example ] && cp .env.example "$APP/"

# 合并进来的项目本体：源码 + 源集合，不含子项目的 node_modules（体积 77MB）与运行数据
if [ -d vendor ]; then
  mkdir -p "$APP/vendor"
  [ -d vendor/collections ] && cp -r vendor/collections "$APP/vendor/" || true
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
node - "$ROOT" "$APP" <<'NODE'
const fs = require('fs');
const path = require('path');
const [root, app] = process.argv.slice(2);
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };

const main = readJson(path.join(root, 'config/sources.json'), {});
const iptv = readJson(path.join(root, 'config/iptv.json'), { sources: [] });
main.server = { ...(main.server || {}), port: 7788, host: '0.0.0.0', token: '' };
// 有直播源就随包开启；没有源时保持关闭，避免装完出现一个空直播页
main.iptv = { enabled: (iptv.sources || []).length > 0 };
// 不把开发机的模型 Key 打进安装包：买家自己在 config/sources.json 里填
if (main.ai) main.ai.apiKey = '';
main.sources = [];
fs.writeFileSync(path.join(app, 'config/sources.json'), JSON.stringify(main, null, 2));
if ((iptv.sources || []).length) fs.copyFileSync(path.join(root, 'config/iptv.json'), path.join(app, 'config/iptv.json'));

const runtime = readJson(path.join(root, 'config/sources.runtime.json'), { sources: [] });
// 服务型应用（jdd / hghubx）的源由模块启动时自己导入。出厂配置如果还带着它们，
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
const kept = (runtime.sources || []).filter(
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
    // 通用应用（jdd / danmu / music / hghubx）没有 manifest，只有 app.json；
    // 漏掉它们，出厂配置会把四个子服务全判成「没装」，装完只剩一个空壳。
    for (const base of ['apps/builtin', 'apps/local']) {
      const dir = path.join(root, base);
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir)) {
        const f = path.join(dir, name, 'app.json');
        if (!fs.existsSync(f)) continue;
        try { const d = JSON.parse(fs.readFileSync(f, 'utf8')); if (d.id) ids.push(d.id); } catch {}
      }
    }
    const modules = {};
    for (const id of new Set(ids)) {
      modules[id] = {
        installed: true,
        // 只有成人模块默认关，其余内置模块首次启动即可用
        enabled: id !== 'adult',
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
    const ids = new Set(kept.map((x) => x.id));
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

# 打包前跑一遍架构检查：依赖方向反了就别发版，免得用户拿到一个「能跑但改不动」的包
node scripts/check-arch.mjs || { echo "架构检查未通过，停止打包"; exit 1; }
node scripts/check-ui.mjs || { echo "界面接线检查未通过，停止打包"; exit 1; }

cd "$WORK"
rm -f "$OUT/wanyuan-$VER-green.zip"
if command -v zip >/dev/null 2>&1; then
  zip -qr "$OUT/wanyuan-$VER-green.zip" wanyuan
else
  python3 - "$OUT/wanyuan-$VER-green.zip" <<'PY'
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

SIZE="$(du -h "$OUT/wanyuan-$VER-green.zip" | cut -f1)"
echo "== 完成：$OUT/wanyuan-$VER-green.zip（$SIZE）"
echo "   Linux/macOS/Termux：unzip → cd wanyuan → bash install/install.sh"
echo "   Windows：          解压 → 双击 install\\start.bat"
echo "   Docker：           docker compose up -d"
echo "   起好后壳子填：      http://<本机IP>:7788/t4.json?pwd=<命令行打印的口令>"
