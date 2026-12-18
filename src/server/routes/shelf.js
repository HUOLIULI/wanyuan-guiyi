/**
 * 服务端书架：把阅读前端的“最近读/阅读进度”从 localStorage 提到服务端。
 *
 * 壳子（DSPlayer）本身的书架是本地数据库，不对外开放 HTTP；能共享的是同一套
 * T4 书源和“读哪本、读到哪”。这里存一份轻量 JSON，供 /app/ 跨设备恢复，
 * 也让 T4 书源与阅读前端使用同一个 sourceId/bookId 口径。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { readJsonBody } from '../http.js';

const MAX_ITEMS = 120;

function shelfFile(ctx) {
  return path.join(ctx.configDir || '.', 'shelf.json');
}

async function readShelf(ctx) {
  try {
    const data = JSON.parse(await fs.readFile(shelfFile(ctx), 'utf8'));
    return normalize(data);
  } catch {
    return { items: [], progress: {}, updatedAt: 0 };
  }
}

async function writeShelf(ctx, data) {
  const file = shelfFile(ctx);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  await fs.rename(tmp, file);
}

function keyOf(item = {}) {
  return String(item.key || `${item.source || item.sourceId || ''}|${item.id || item.bookUrl || ''}`);
}

function normalize(input = {}) {
  const items = Array.isArray(input.items) ? input.items : [];
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const key = keyOf(item);
    if (!key || key === '|' || seen.has(key)) continue;
    seen.add(key);
    out.push({ ...item, key });
    if (out.length >= MAX_ITEMS) break;
  }
  return {
    items: out,
    progress: input.progress && typeof input.progress === 'object' ? input.progress : {},
    updatedAt: Number(input.updatedAt) || 0
  };
}

export function registerShelf(router, ctx) {
  router.get('/api/v1/shelf', async () => readShelf(ctx));

  router.post('/api/v1/shelf', async (req) => {
    const body = await readJsonBody(req);
    const current = await readShelf(ctx);
    if (body?.item) {
      const item = { ...body.item, key: keyOf(body.item), at: Number(body.item.at) || Date.now() };
      current.items = [item, ...current.items.filter((x) => keyOf(x) !== item.key)].slice(0, MAX_ITEMS);
    }
    if (body?.items) {
      for (const raw of body.items) {
        if (!raw || typeof raw !== 'object') continue;
        const item = { ...raw, key: keyOf(raw), at: Number(raw.at) || Date.now() };
        current.items = [item, ...current.items.filter((x) => keyOf(x) !== item.key)];
      }
      current.items = current.items.slice(0, MAX_ITEMS);
    }
    if (body?.progress && typeof body.progress === 'object') {
      for (const [key, value] of Object.entries(body.progress)) {
        if (!key || !value || typeof value !== 'object') continue;
        current.progress[key] = {
          pct: Math.max(0, Math.min(1, Number(value.pct) || 0)),
          at: Number(value.at) || Date.now()
        };
      }
      const keys = Object.keys(current.progress).sort((a, b) => (current.progress[b].at || 0) - (current.progress[a].at || 0)).slice(0, 80);
      current.progress = Object.fromEntries(keys.map((k) => [k, current.progress[k]]));
    }
    if (body?.remove) {
      const key = String(body.remove);
      current.items = current.items.filter((x) => keyOf(x) !== key);
    }
    if (body?.clear === true) {
      current.items = [];
      current.progress = {};
    }
    current.updatedAt = Date.now();
    await writeShelf(ctx, current);
    return current;
  });
}
