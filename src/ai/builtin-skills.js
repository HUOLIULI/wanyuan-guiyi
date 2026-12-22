/**
 * 内置技能包：随项目分发的「方法论」，不是站点补丁经验。
 *
 * 站点经验在 SkillBook（config/ai-skills.json）里按 host 自进化；
 * 这里放的是从上游拿到的完整技能文档（SKILL.md + references），
 * 造源/修源时作为硬约束注入提示词，管理台只展示摘要，不把整份文档塞进状态接口。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha1 } from '../core/text.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_BUILTIN_DIR = path.join(HERE, 'builtin-skills');

function previewOf(text, max = 900) {
  const body = String(text || '')
    .replace(/^---[\s\S]*?---\s*/m, '')
    .replace(/^#+\s*/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  return body.slice(0, max);
}

export class BuiltinSkills {
  constructor({ dir = process.env.WANYUAN_BUILTIN_SKILLS || DEFAULT_BUILTIN_DIR, logger = null } = {}) {
    this.dir = dir;
    this.logger = logger;
    this.items = [];
    this.loaded = false;
  }

  async load() {
    if (this.loaded) return this.items;
    this.items = [];
    let names = [];
    try {
      names = (await fs.readdir(this.dir, { withFileTypes: true }))
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort();
    } catch (err) {
      if (err.code !== 'ENOENT') this.logger?.warn?.('内置技能目录读取失败', { dir: this.dir, error: err.message });
      this.loaded = true;
      return this.items;
    }

    for (const name of names) {
      const root = path.join(this.dir, name);
      try {
        const meta = JSON.parse(await fs.readFile(path.join(root, 'BUILTIN.json'), 'utf8'));
        const entry = String(meta.entry || 'SKILL.md');
        const promptFile = String(meta.prompt || entry);
        const [skill, prompt, refs] = await Promise.all([
          fs.readFile(path.join(root, entry), 'utf8'),
          fs.readFile(path.join(root, promptFile), 'utf8').catch(() => ''),
          fs.readdir(path.join(root, 'references')).catch(() => [])
        ]);
        const files = refs.filter((f) => /\.md$/i.test(f)).sort();
        const guide = prompt.trim() ? prompt : skill;
        this.items.push({
          id: String(meta.id || name),
          name: String(meta.name || name),
          title: String(meta.title || meta.name || name),
          version: String(meta.version || ''),
          description: String(meta.description || ''),
          tags: Array.isArray(meta.tags) ? meta.tags.map(String) : [],
          source: String(meta.source || ''),
          entry,
          promptFile,
          refs: files,
          refsCount: files.length,
          chars: skill.length,
          guideChars: guide.length,
          sha1: sha1(`${skill}\n${guide}\n${files.join('|')}`),
          preview: previewOf(guide),
          guide,
          content: skill,
          root
        });
      } catch (err) {
        this.logger?.warn?.('内置技能加载失败', { name, error: err.message });
      }
    }
    this.loaded = true;
    return this.items;
  }

  list() {
    return this.items.map(({ guide, content, root, ...rest }) => ({ ...rest }));
  }

  get(id) {
    const key = String(id || '').trim();
    return this.items.find((it) => it.id === key || it.name === key) || null;
  }

  /** 造源/修源时注入的提示词；优先用 PROMPT.md，缺失时退回 SKILL.md（截断防止超长）。 */
  guide(id = 'drpy-node-coder', { maxChars = 12_000 } = {}) {
    const item = this.get(id);
    if (!item) return '';
    return String(item.guide || item.content || '').slice(0, Math.max(500, Number(maxChars) || 12_000));
  }

  detail(id) {
    const item = this.get(id);
    if (!item) return null;
    const { guide, content, root, ...rest } = item;
    return { ...rest, content, guide };
  }

  stats() {
    return {
      total: this.items.length,
      refs: this.items.reduce((n, it) => n + it.refsCount, 0),
      chars: this.items.reduce((n, it) => n + it.chars, 0)
    };
  }
}
