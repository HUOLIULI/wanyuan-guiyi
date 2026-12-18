/**
 * 模块上游仓库描述。
 *
 * 这里只做「把人在 app.json / manifest.json 里写的那一行」归一成固定结构，
 * 不联网、不碰文件。真正的检查/更新在 kernel/upstream.js。
 *
 * 写法允许三种：
 *   "repo": "https://github.com/owner/repo"
 *   "repo": { "url": "...", "branch": "main", "subdir": "packages/server" }
 *   "repository": { "type": "git", "url": "git+https://github.com/owner/repo.git" }
 */

const DEFAULT_IGNORE = [
  '.git',
  'node_modules',
  'data',
  'cache',
  'logs',
  '.cache',
  '.port',
  '.env',
  'config/.env',
  'config/.env.local',
  'package-lock.json'
];

const NAME_RE = /^[A-Za-z0-9_.-]+$/;

function safeSubdir(value) {
  const raw = String(value || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!raw) return '';
  const parts = raw.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) {
    throw new Error(`上游子目录不合法：${value}`);
  }
  return parts.join('/');
}

function normalizeUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const cleaned = raw
    .replace(/^git\+/, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
  try {
    const u = new URL(cleaned);
    u.hash = '';
    u.search = '';
    return u.toString().replace(/\/+$/, '').replace(/\.git$/i, '');
  } catch {
    return cleaned;
  }
}

/**
 * @param {string|object|null|undefined} raw
 * @returns {null|{url:string,provider:string,owner:string,repo:string,branch:string,subdir:string,paths:{from:string,to:string}[],mirror:boolean,kind:string,autoCheck:boolean,autoApply:boolean,ignore:string[]}}
 */
export function normalizeRepoConfig(raw) {
  if (!raw) return null;
  const cfg = typeof raw === 'string' ? { url: raw } : raw;
  const url = normalizeUrl(cfg.url || cfg.repository || cfg.html_url);
  if (!url) return null;

  let provider = 'other';
  let owner = '';
  let repo = '';
  const gh = url.match(/^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/?#]+)(?:[/?#].*)?$/i);
  const gitee = url.match(/^https?:\/\/(?:www\.)?gitee\.com\/([^/]+)\/([^/?#]+)(?:[/?#].*)?$/i);
  const hit = gh || gitee;
  if (hit) {
    provider = gh ? 'github' : 'gitee';
    owner = hit[1];
    repo = hit[2];
    if (!NAME_RE.test(owner) || !NAME_RE.test(repo)) {
      throw new Error(`上游仓库地址不合法：${url}`);
    }
  } else if (!/^https?:\/\//i.test(url)) {
    throw new Error(`上游仓库必须是 http(s) 地址：${url}`);
  }

  const branch = String(cfg.branch || 'main').trim();
  if (!branch || /[\s~^:?*[\]\\]/.test(branch)) {
    throw new Error(`上游分支不合法：${branch}`);
  }

  const ignore = Array.isArray(cfg.ignore)
    ? cfg.ignore.map((v) => String(v).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')).filter(Boolean)
    : DEFAULT_IGNORE;

  // 一个仓库可以只映射几个子目录（例如 HentaiPark 的源库 + runtime），
  // 不把整个 Flutter 客户端拖进模块目录。paths 是「仓库内路径 -> 模块内路径」。
  const paths = Array.isArray(cfg.paths)
    ? cfg.paths.map((p) => {
        if (!p || typeof p !== 'object') throw new Error('上游 paths 每项必须是 {from,to}');
        const from = safeSubdir(p.from || p.src);
        const to = safeSubdir(p.to || p.dest);
        if (!from || !to) throw new Error('上游 paths 的 from/to 不能为空');
        return { from, to };
      })
    : [];

  return {
    url,
    provider,
    owner,
    repo,
    branch,
    // 仓库里的项目根；为空表示仓库根就是模块目录
    subdir: safeSubdir(cfg.subdir),
    // 只同步仓库里的指定路径；为空表示整个仓库都是模块代码
    paths,
    // mirror：源库镜像，更新时以上游为准（仍然备份、仍可回滚）；
    // 普通 code：只替换本地没改过的文件。data：只跟踪动态。
    mirror: Boolean(cfg.mirror),
    // code：可做文件级更新；data：只做上游动态/链接，不覆盖本地代码
    kind: cfg.kind === 'data' ? 'data' : 'code',
    // 默认自动检查，但不自动覆盖：先让用户在模块卡上看到「有新提交」，再决定更新
    autoCheck: cfg.autoCheck !== false,
    autoApply: Boolean(cfg.autoApply),
    ignore
  };
}

export function repoLabel(repo) {
  if (!repo) return '';
  if (repo.owner && repo.repo) return `${repo.owner}/${repo.repo}`;
  return repo.url;
}

export function repoWebUrl(repo, commit = '') {
  if (!repo) return '';
  const base = repo.owner && repo.repo
    ? `https://${repo.provider === 'gitee' ? 'gitee.com' : 'github.com'}/${repo.owner}/${repo.repo}`
    : repo.url;
  return commit && repo.provider === 'github' ? `${base}/commit/${commit}` : base;
}
