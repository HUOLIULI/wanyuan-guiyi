#!/usr/bin/env node
/**
 * DSPlayer 手机包专用的 LX 兼容补丁。
 *
 * 背景：lx-music-sync-server 在 server.js / customMusicManager.js 顶层直接
 * require('music-tag-native')。这个原生模块只带 x64 和 android-arm64 绑定时，
 * 在部分 Android Node（process.platform 报 linux、实际是 bionic）上会加载失败，
 * 整个 LX 子服务直接退出，管理台显示「服务没有启动」。
 *
 * 这里做两件事：
 * 1. 把顶层 require 改成可降级：原生绑定不可用时仍能启动，搜索/播放/歌单不受影响，
 *    只有写标签/内嵌封面这类增强能力停用。
 * 2. 给 music-tag-native 的 linux-arm64 分支加 android-arm64 回退，尽量让原生绑定真正加载。
 *
 * 用法：node scripts/patch-lx-mobile.mjs <lx-music-sync-server 目录>
 */
import fs from 'node:fs';
import path from 'node:path';

const root = process.argv[2];
if (!root || !fs.existsSync(root)) process.exit(0);

const read = (p) => fs.readFileSync(p, 'utf8');
const write = (p, s) => fs.writeFileSync(p, s);

const SAFE = `let MusicTagger, MetaPicture;
try {
    ({ MusicTagger, MetaPicture } = require('music-tag-native'));
}
catch (err) {
    const reason = 'music-tag-native 原生绑定不可用（' + String((err && err.message) || err).split('\\n')[0] + '）';
    console.warn('[music] ' + reason + '；标签读写停用，搜索/播放/歌单不受影响');
    MusicTagger = class MusicTaggerUnavailable {
        constructor() { throw new Error(reason); }
    };
    MetaPicture = class MetaPictureUnavailable {
        constructor() { throw new Error(reason); }
    };
}`;

for (const rel of ['server/server/server.js', 'server/server/customMusicManager.js']) {
  const file = path.join(root, rel);
  if (!fs.existsSync(file)) continue;
  let s = read(file);
  const old = "const { MusicTagger, MetaPicture } = require('music-tag-native');";
  if (s.includes(old)) write(file, s.replace(old, SAFE));
}

const nativeIndex = path.join(root, 'node_modules/music-tag-native/index.js');
if (fs.existsSync(nativeIndex)) {
  let s = read(nativeIndex);
  const anchor = "require('music-tag-native-linux-arm64-gnu')";
  const at = s.indexOf(anchor);
  const marker = `        } catch (e) {
          loadErrors.push(e)
        }
      }
    } else if (process.arch === 'arm') {`;
  if (at !== -1 && !s.includes('Android 上的 Node 有时把 platform 报成 linux')) {
    const pos = s.indexOf(marker, at);
    if (pos !== -1) {
      const fallback = `        } catch (e) {
          loadErrors.push(e)
        }
        // Android 上的 Node 有时把 platform 报成 linux；glibc 绑定加载失败时回退到 android-arm64。
        try {
          return require('music-tag-native-android-arm64')
        } catch (e) {
          loadErrors.push(e)
        }
      }
    } else if (process.arch === 'arm') {`;
      s = s.slice(0, pos) + fallback + s.slice(pos + marker.length);
      write(nativeIndex, s);
    }
  }
}

console.log('   LX 手机兼容补丁：已应用');
