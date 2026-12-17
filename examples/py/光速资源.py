# coding: utf-8
# 光速资源 · Python 源（TVBox / hipy BaseSpider 形态）
# 用来验证 Python 源这条链路：同一份 CMS 采集接口，用 .py 写而不是配置 api 字段。
# 站点接口会换域名，换的时候只改 api 一行。
import re

import requests

from base.spider import Spider as _Base


class Spider(_Base):
    api = 'https://api.guangsuapi.com/api.php/provide/vod/'

    def init(self, extend=''):
        self.extend = extend or ''

    def _get(self, **params):
        p = {'ac': 'detail'}
        p.update(params)
        r = requests.get(self.api, params=p, headers={'User-Agent': self.ua}, timeout=self.timeout)
        r.raise_for_status()
        return r.json()

    def homeContent(self, filter):
        return {
            'class': [
                {'type_id': '1', 'type_name': '电影'},
                {'type_id': '2', 'type_name': '连续剧'},
                {'type_id': '3', 'type_name': '综艺'},
                {'type_id': '4', 'type_name': '动漫'},
            ],
            'filters': {},
        }

    def categoryContent(self, tid, pg, filter, extend):
        d = self._get(t=tid, pg=pg)
        return {
            'list': [self._vod(v) for v in (d.get('list') or [])],
            'page': int(pg or 1),
            'pagecount': int(d.get('pagecount') or 1),
            'limit': int(d.get('limit') or 20),
            'total': int(d.get('total') or 0),
        }

    def detailContent(self, ids):
        vid = ids[0] if isinstance(ids, (list, tuple)) else ids
        d = self._get(ids=vid)
        lst = d.get('list') or []
        return {'list': [self._vod(lst[0], full=True)] if lst else []}

    def searchContent(self, key, quick, pg=1):
        d = self._get(wd=key, pg=pg)
        return {'list': [self._vod(v) for v in (d.get('list') or [])], 'page': int(pg or 1)}

    def playerContent(self, flag, id, vipFlags):
        # 采集站的播放地址本身就是直链合集页里的 http，不用再嗅探
        return {'parse': 0, 'playUrl': '', 'url': id, 'header': ''}

    def _vod(self, v, full=False):
        out = {
            'vod_id': v.get('vod_id'),
            'vod_name': v.get('vod_name'),
            'vod_pic': v.get('vod_pic') or '',
            'vod_remarks': v.get('vod_remarks') or '',
        }
        if full:
            out['vod_content'] = re.sub(r'<[^>]+>', '', v.get('vod_content') or '')
            out['vod_play_from'] = v.get('vod_play_from') or ''
            out['vod_play_url'] = v.get('vod_play_url') or ''
        return out
