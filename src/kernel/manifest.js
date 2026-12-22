/**
 * 模块清单（manifest.json）：模块的一切都由它描述，不靠约定俗成的目录名。
 *
 * 一个模块 = 一个 manifest + 可选 index.js：
 *   - kind=native   纯 JS，跑在 wanyuan 进程内（主题、内置源包）
 *   - kind=service  被合并进来的独立项目，子进程托管 + 桥接（聚多多、圣人源、弹幕、LX 同步）
 *   - kind=binary   只有平台专属可执行体，能跑就托管，不能跑就明确报「平台不支持」
 *
 * 清单里所有相对路径都相对 manifest 自己所在目录解析 —— 模块被整体挪走也能找到自己的服务。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { CATEGORIES, MODULE_GROUPS, categoryFromMedia } from '../core/taxonomy.js';
import { normalizeRepoConfig } from './repo.js';

const ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
const KINDS = new Set(['native', 'service', 'binary']);
const CATEGORY_IDS = new Set(CATEGORIES.map((c) => c.id));
const GROUP_IDS = new Set(MODULE_GROUPS.map((g) => g.id));

/** 没写 group 时按「它是什么」推：系统内核 / 源包 / 子服务 / 设备插件 / 圣人。 */
function defaultGroup({ kind, system, channel }) {
  if (channel === 'adult') return 'adult';
  if (system) return 'core';
  if (kind === 'service') return 'service';
  if (kind === 'binary') return 'plugin';
  return 'sources';
}

/** 没写 category 时按包的类型推：直播/网页/音源各成一类，其余按媒体类型。 */
function defaultCategory(pack) {
  if (pack.channel === 'adult') return 'adult';
  if (pack.kind === 'live') return 'live';
  if (pack.kind === 'web') return 'web';
  if (pack.kind === 'music') return 'music';
  return categoryFromMedia(pack.mediaType);
}

function fail(id, message) {
  const err = new Error(`模块清单不合法（${id || '未知'}）：${message}`);
  err.code = 'BAD_MANIFEST';
  return err;
}

/**
 * 校验并归一 manifest。宁可在加载时报错，也不要在运行到一半时才发现 cwd 指向一个不存在的目录。
 */
export function normalizeManifest(raw = {}, { dir = '', origin = '' } = {}) {
  const id = String(raw.id || path.basename(dir) || '').trim();
  if (!ID_RE.test(id)) throw fail(id, `id 只能是小写字母/数字/中划线，收到「${id}」`);
  const kind = String(raw.kind || 'native').toLowerCase();
  if (!KINDS.has(kind)) throw fail(id, `kind 只能是 native/service/binary，收到「${kind}」`);
  const name = String(raw.name || id).trim();
  const channel = ['pure', 'adult'].includes(String(raw.channel || '').toLowerCase())
    ? String(raw.channel).toLowerCase()
    : 'pure';

  const rawGroup = String(raw.group || '').toLowerCase();
  const group = GROUP_IDS.has(rawGroup)
    ? rawGroup
    : defaultGroup({ kind, system: Boolean(raw.system), channel });

  let repo = null;
  try {
    repo = normalizeRepoConfig(raw.repo || raw.repository || raw.upstream);
  } catch (err) {
    throw fail(id, err.message);
  }

  const manifest = {
    id,
    name,
    group,
    parent: raw.parent ? String(raw.parent) : '',
    kind,
    version: String(raw.version || '1.0.0'),
    // 上游仓库：模块卡上的「检查更新 / 自动更新」都以这里为唯一来源。
    repo,
    desc: String(raw.desc || ''),
    system: Boolean(raw.system),
    hidden: Boolean(raw.hidden),
    // 子服务前端写死根路径时，桥要改写 HTML（jdd / danmu 这种单页界面）
    bridgeRewrite: Boolean(raw.bridgeRewrite),
    // 只改写这些站点根段；接口片段（/feed）由前端自己拼接，不能再加前缀
    bridgeRoots: Array.isArray(raw.bridgeRoots) ? raw.bridgeRoots.map(String).filter(Boolean) : [],
    // 子服务没有可用首页（纯 API）时，根路径换成一张接口索引页，别让「打开」落在 JSON 上
    infoRoot: Boolean(raw.infoRoot),
    // 子服务自带的网页前端：webAlias 是它写死在根路径下的目录（djnode 的 /__jdd），
    // webEntry 是首页入口，管理台据此给「打开网页版」按钮
    webAlias: String(raw.webAlias || '').replace(/\/$/, ''),
    webEntry: String(raw.webEntry || ''),
    apiIndex: Array.isArray(raw.apiIndex)
      ? raw.apiIndex
          .filter((a) => a && a.path)
          .map((a) => ({ path: String(a.path), desc: String(a.desc || '') }))
      : [],
    // 模块对外声明的壳子地址（如 /danmu、/t4-adult.json）：界面据此渲染，不再按 id 写特判
    outlets: Array.isArray(raw.outlets)
      ? raw.outlets
          .filter((o) => o && o.path)
          .map((o) => ({ path: String(o.path), label: String(o.label || o.path), desc: String(o.desc || '') }))
      : [],
    order: Number(raw.order) || 100,
    channel,
    requires: Array.isArray(raw.requires) ? raw.requires.map(String) : [],
    autoEnable: raw.autoEnable !== false,
    tags: Array.isArray(raw.tags) ? raw.tags.map(String) : [],
    dir,
    origin: origin || dir,
    entry: raw.entry ? path.resolve(dir, raw.entry) : '',
    routes: Array.isArray(raw.routes)
      ? raw.routes
          .filter((r) => r && r.path && (r.action || typeof r.handler === 'function'))
          .map((r) => ({
            method: String(r.method || 'GET').toUpperCase(),
            // 路由统一挂在 /api/v1/modules/<id> 下面，清单里只写相对路径
            path: String(r.path).startsWith('/') ? String(r.path) : `/${r.path}`,
            action: String(r.action || ''),
            desc: String(r.desc || '')
          }))
      : [],
    actions: Array.isArray(raw.actions) ? raw.actions.map(String) : [],
    // 源包：目录 + 类型 + 频道。类型的含义见 kernel/pack.js
    packs: Array.isArray(raw.packs)
      ? raw.packs
          .filter((p) => p && p.path)
          .map((p) => ({
            id: String(p.id || path.basename(String(p.path))).trim(),
            label: String(p.label || p.id || ''),
            kind: String(p.kind || 'sources').toLowerCase(),
            path: path.resolve(dir, String(p.path)),
            channel: ['pure', 'adult'].includes(String(p.channel || '').toLowerCase())
              ? String(p.channel).toLowerCase()
              : channel,
            mediaType: p.mediaType ? String(p.mediaType) : '',
            // 一级分类只认字典里的 id；写了不认识的直接报错，避免又长出一套分类
            category: (() => {
              const want = String(p.category || '').toLowerCase();
              if (!want) return defaultCategory({
                channel: ['pure', 'adult'].includes(String(p.channel || '').toLowerCase())
                  ? String(p.channel).toLowerCase()
                  : channel,
                kind: String(p.kind || 'sources').toLowerCase(),
                mediaType: p.mediaType || ''
              });
              if (!CATEGORY_IDS.has(want)) throw fail(id, `源包 ${p.id} 的 category「${want}」不在字典里`);
              return want;
            })(),
            auto: Boolean(p.auto),
            limit: Number(p.limit) || 0,
            exts: Array.isArray(p.exts) ? p.exts.map(String) : null
          }))
      : []
  };

  if (kind !== 'native' && raw.service) {
    const svc = raw.service || {};
    manifest.service = {
      cwd: path.resolve(dir, String(svc.cwd || '.')),
      entry: svc.entry ? String(svc.entry) : '',
      // 二进制模块：直接执行的可执行体，相对 cwd
      bin: svc.bin ? String(svc.bin) : '',
      args: Array.isArray(svc.args) ? svc.args.map(String) : [],
      env: svc.env && typeof svc.env === 'object' ? svc.env : {},
      port: Number(svc.port) || 0,
      host: String(svc.host || '127.0.0.1'),
      healthPath: String(svc.healthPath || ''),
      startMs: Number(svc.startMs) || 25_000,
      restartLimit: Number(svc.restartLimit) || 3,
      lazy: Boolean(svc.lazy),
      // 依赖缺了不启动，直接告诉用户装什么（平台专属可执行体常见：只认指定架构）
      requireDeps: Array.isArray(svc.requireDeps) ? svc.requireDeps.map(String) : [],
      // 首次启动要补的出厂文件（相对数据目录）：没有它就停在「青少年模式」这类默认态
      seedFiles: svc.seedFiles && typeof svc.seedFiles === 'object' ? svc.seedFiles : null,
      requireArch: Array.isArray(svc.requireArch) ? svc.requireArch.map(String) : [],
      // 外部应用（apps/）默认开：原包写死端口也能被 --require listen-shim 收口到分配端口
      shim: Boolean(svc.shim),
      // 原包把回环地址写进 JSON/HTML 时，桥把它改写成对外地址
      rewriteUrls: Boolean(svc.rewriteUrls),
      rewriteManifest: Boolean(svc.rewriteManifest),
      // 原包把完整模块前缀写进自己的路由（go-music-dl 的 /m/musicbox/...），桥转发时保留前缀
      keepPrefix: Boolean(svc.keepPrefix),
      // 子服务固定鉴权头（hongguo 的 Bearer），只由模块声明注入
      headers: svc.headers && typeof svc.headers === 'object' ? svc.headers : {},
      requireBins: Array.isArray(svc.requireBins) ? svc.requireBins.map(String) : [],
      // 子服务自带「源清单」接口时，启动后自动拉取并入（子服务自带的 /config 就是这种）
      sourceExport: svc.sourceExport && typeof svc.sourceExport === 'object' && svc.sourceExport.path
        ? { path: String(svc.sourceExport.path), timeout: Number(svc.sourceExport.timeout) || 20_000 }
        : null,
      // 子服务自身的源怎么进注册表（大多数自带 CMS 接口，登记成 tvbox-json 即可）
      sources: Array.isArray(svc.sources)
        ? svc.sources
            .filter((s) => s && (s.api || s.url))
            .map((s) => ({
              name: String(s.name || manifest.name),
              engine: String(s.engine || 'tvbox-json'),
              api: String(s.api || s.url),
              mediaType: String(s.mediaType || 'video'),
              // 子服务自带的接口不保证支持搜索（多聚影院、部分聚合 API 只给列表）；
              // 清单显式写 false 时，T4 不要给壳子一个按下去必空的搜索入口。
              searchable: s.searchable !== false,
              channel: ['pure', 'adult'].includes(String(s.channel || '').toLowerCase())
                ? String(s.channel).toLowerCase()
                : channel,
              // 子服务自带的接口默认算影视（CMS/T4 全是视频），要改就在清单里显式写
              group: (() => {
                const want = String(s.group || '').toLowerCase();
                if (want && CATEGORY_IDS.has(want)) return want;
                return manifest.channel === 'adult' ? 'adult' : 'film';
              })()
            }))
        : []
    };
  }

  if (kind !== 'native' && !manifest.service) throw fail(id, 'kind=service/binary 必须写 service 段');
  return manifest;
}

export async function readManifest(dir, origin = '') {
  const file = path.join(dir, 'manifest.json');
  const text = await fs.readFile(file, 'utf8');
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw fail(path.basename(dir), `manifest.json 不是合法 JSON：${err.message}`);
  }
  return normalizeManifest(raw, { dir, origin: origin || file });
}
