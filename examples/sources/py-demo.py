# -*- coding: utf-8 -*-
"""测试用 Python 源：检验 host.py 的导入、扩展参数、网络与统一结构映射。"""
import json

from base import BaseSpider, Spider  # noqa: F401


class Spider(Spider):
    def init(self, extend=''):
        self.base = (extend or '').strip()

    def _get(self, path):
        return json.loads(self.fetch(self.base + path))

    def homeContent(self, filter):
        data = self._get('/py/home')
        return {'class': data.get('class', []), 'filters': data.get('filters', {}), 'list': []}

    def categoryContent(self, tid, pg, filter, extend):
        data = self._get('/py/list?t=%s&pg=%s' % (tid, pg))
        data['page'] = pg
        return data

    def searchContent(self, key, quick, pg):
        data = self._get('/py/search?wd=%s&pg=%s' % (key, pg))
        data['page'] = pg
        return data

    def detailContent(self, ids):
        vid = ids[0] if isinstance(ids, list) else ids
        return self._get('/py/detail?id=%s' % vid)

    def playerContent(self, flag, vid, vipFlags):
        return {'parse': 0, 'playUrl': vid, 'header': {'Referer': self.base}}

    def _ping(self):
        return 'pong'
