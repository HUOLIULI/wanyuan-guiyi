/**
 * 光速资源（gsyun / gsm3u8）播放页解析。
 * 页面本身是 DPlayer，vid 直接写在 inline script 里；不依赖外部解析服务。
 */
const jx = {
  type: 1,
  ext: { flag: ['gsyun', 'gsm3u8', 'guangsu'] },
  header: { Referer: 'https://v.gsuus.com/' }
};

async function lazy(input) {
  const res = await request(input, {
    headers: {
      'User-Agent': MOBILE_UA,
      Referer: 'https://v.gsuus.com/'
    }
  });
  const html = String(res.text || res.content || '');
  const found = html.match(/https?:\/\/[^"'\s\\]+?\.m3u8(?:\?[^"'\s\\]*)?/i);
  if (!found) return { code: 404, url: '', msg: '光速播放页未找到 m3u8' };
  return { code: 200, url: found[0], header: { Referer: input } };
}
