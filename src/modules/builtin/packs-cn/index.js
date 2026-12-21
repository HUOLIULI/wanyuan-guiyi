/**
 * 中文源包（原「接口」集合）。
 *
 * 这个模块自己几乎没有逻辑：导入、去重、打频道章、按模块摘源全在 kernel 里。
 * 留一个 index.js 只是为了让「包里到底有什么」可以在管理台上直接看 ——
 * 五百多个文件，没有清单就只能靠猜。
 */
import fs from 'node:fs/promises';
import path from 'node:path';

export default {
  actions: {
    /** 每个包的目录、文件数、按扩展名分布，外加是否自动导入。 */
    async packs(mod) {
      const items = [];
      for (const pack of mod.manifest.packs) {
        let files = [];
        try {
          // 包里允许再分子目录（影视/常规 就是按 m3u8点播、python源、影视JS源 分层放的），
          // 只读一层会把有源的包显示成 0。
          const stack = [pack.path];
          while (stack.length) {
            const dir = stack.pop();
            const rows = await fs.readdir(dir, { withFileTypes: true });
            for (const it of rows) {
              if (it.isDirectory()) {
                if (it.name === 'node_modules' || it.name.startsWith('.')) continue;
                stack.push(path.join(dir, it.name));
              } else if (it.isFile()) {
                files.push({ name: it.name, rel: path.relative(pack.path, path.join(dir, it.name)) });
              }
            }
          }
        } catch (err) {
          items.push({ id: pack.id, label: pack.label, path: pack.path, auto: Boolean(pack.auto), count: 0, error: `目录不可读：${err.message}` });
          continue;
        }
        const byExt = {};
        for (const it of files) {
          const ext = path.extname(it.rel).toLowerCase() || '(无)';
          byExt[ext] = (byExt[ext] || 0) + 1;
        }
        items.push({
          id: pack.id,
          label: pack.label,
          path: pack.path,
          kind: pack.kind,
          mediaType: pack.mediaType || '',
          auto: Boolean(pack.auto),
          count: files.length,
          byExt
        });
      }
      return { count: items.length, total: items.reduce((n, x) => n + x.count, 0), items };
    }
  }
};
