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
          files = await fs.readdir(pack.path, { withFileTypes: true });
        } catch (err) {
          items.push({ id: pack.id, label: pack.label, path: pack.path, auto: Boolean(pack.auto), count: 0, error: `目录不可读：${err.message}` });
          continue;
        }
        const byExt = {};
        let count = 0;
        for (const it of files) {
          if (!it.isFile()) continue;
          const ext = path.extname(it.name).toLowerCase() || '(无)';
          byExt[ext] = (byExt[ext] || 0) + 1;
          count += 1;
        }
        items.push({
          id: pack.id,
          label: pack.label,
          path: pack.path,
          kind: pack.kind,
          mediaType: pack.mediaType || '',
          auto: Boolean(pack.auto),
          count,
          byExt
        });
      }
      return { count: items.length, total: items.reduce((n, x) => n + x.count, 0), items };
    }
  }
};
