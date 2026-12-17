/** TVBox XML 接口（`?ac=list` / `ac=detail` 返回 XML）解析。 */
import { DOMParser } from '@xmldom/xmldom';

export function parseXml(text) {
  const errors = [];
  const doc = new DOMParser({
    onError: (level, msg) => {
      if (level === 'error' || level === 'fatalError') errors.push(msg);
    }
  }).parseFromString(String(text || ''), 'text/xml');
  if (errors.length) throw new Error(`XML 解析失败：${errors[0]}`);
  return doc;
}

function children(node, name) {
  if (!node) return [];
  const out = [];
  for (let n = node.firstChild; n; n = n.nextSibling) {
    if (n.nodeType === 1 && (!name || n.nodeName === name)) out.push(n);
  }
  return out;
}

function textOf(node, name) {
  const child = children(node, name)[0];
  return child ? String(child.textContent || '').trim() : '';
}

export function parseXmlClasses(doc) {
  const out = [];
  const classes = doc.getElementsByTagName('class');
  for (let i = 0; i < classes.length; i++) {
    for (const ty of children(classes[i], 'ty')) {
      out.push({ id: ty.getAttribute('id') || '', name: String(ty.textContent || '').trim() });
    }
  }
  if (!out.length) {
    // 部分 XML 源把分类放在 <list> 里
    for (const ty of doc.getElementsByTagName('ty')) {
      out.push({ id: ty.getAttribute('id') || '', name: String(ty.textContent || '').trim() });
    }
  }
  return out.filter((c) => c.id && c.name);
}

export function parseXmlVideos(doc) {
  const nodes = [...doc.getElementsByTagName('video')];
  return nodes.map((node) => {
    // 兼容两种线路写法：<dl><dd flag="线路">选集串</dd></dl> 与 <vod_play_from>/<vod_play_url>
    const dds = [];
    for (const dl of children(node, 'dl')) dds.push(...children(dl, 'dd'));
    const from = dds.map((dd) => dd.getAttribute('flag') || '').filter(Boolean).join('$$$');
    const url = dds.map((dd) => String(dd.textContent || '').trim()).filter(Boolean).join('$$$');
    return {
      vod_id: textOf(node, 'id') || textOf(node, 'vod_id'),
      vod_name: textOf(node, 'name') || textOf(node, 'vod_name'),
      vod_pic: textOf(node, 'pic') || textOf(node, 'vod_pic'),
      vod_remarks: textOf(node, 'note') || textOf(node, 'des') || textOf(node, 'vod_remarks'),
      vod_year: textOf(node, 'year') || textOf(node, 'vod_year'),
      vod_area: textOf(node, 'area') || textOf(node, 'vod_area'),
      type_name: textOf(node, 'type') || textOf(node, 'type_name'),
      vod_content: textOf(node, 'des') || textOf(node, 'vod_content'),
      vod_actor: textOf(node, 'actor'),
      vod_director: textOf(node, 'director'),
      vod_play_from: textOf(node, 'vod_play_from') || from,
      vod_play_url: textOf(node, 'vod_play_url') || url,
      vod_time: textOf(node, 'dt') || textOf(node, 'last') || textOf(node, 'vod_time')
    };
  });
}

/** 分页信息既可能是 <list page="1" pagecount="2"> 的属性，也可能是子元素。 */
export function parseXmlPageInfo(doc) {
  const list = doc.getElementsByTagName('list')[0];
  const pick = (name) =>
    Number(list?.getAttribute(name) || doc.getElementsByTagName(name)[0]?.textContent || 0);
  return {
    page: pick('page'),
    pagecount: pick('pagecount') || pick('page_count'),
    total: pick('total'),
    limit: pick('limit')
  };
}
