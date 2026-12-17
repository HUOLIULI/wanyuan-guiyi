/**
 * drpy3 示例源：ESM 默认导出，方法返回统一结构。
 * 壳子拿到的是网关归一化后的数据，源里直接返回 vod_* 也可以。
 */
export default {
  meta: { title: '示例·drpy3 源', host: '__BASE__' },
  rule: {},
  async home(ctx) {
    const res = await ctx.req('__BASE__/dr3/home');
    const data = JSON.parse(res.content);
    return { class: data.class, list: data.list };
  },
  async category(ctx, tid, pg) {
    const res = await ctx.req('__BASE__/dr3/list?t=' + tid + '&pg=' + pg);
    const data = JSON.parse(res.content);
    return { list: data.list, page: Number(pg), pagecount: data.pagecount };
  },
  async search(ctx, wd, quick, pg) {
    const res = await ctx.req('__BASE__/dr3/search?wd=' + encodeURIComponent(wd) + '&pg=' + pg);
    return { list: JSON.parse(res.content).list };
  },
  async detail(ctx, id) {
    const res = await ctx.req('__BASE__/dr3/detail?id=' + id);
    return { list: JSON.parse(res.content).list };
  },
  async play(ctx, flag, id) {
    return { parse: 0, url: id };
  }
};
