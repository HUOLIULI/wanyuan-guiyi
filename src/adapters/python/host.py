#!/usr/bin/env python3
"""
万源归一 · Python 源宿主（TVBox / hipy BaseSpider 兼容层）

协议：stdin / stdout 各一行一个 JSON。
  → {"id":1,"method":"searchContent","args":["关键词",0,1]}
  ← {"id":1,"ok":true,"result":{...}}  |  {"id":1,"ok":false,"error":"..."}

业务代码里的 print 会被重定向到 stderr，保证协议通道干净。
"""
import sys
import os
import io
import json
import time
import types
import traceback
import importlib.util
import inspect

PROTOCOL_OUT = sys.stdout
sys.stdout = sys.stderr  # 源里的 print 全部走 stderr

CACHE = {}



class _EmptyResponse(object):
    """请求失败时的占位 Response：仍然可当空字符串用，但 json() 会报真实原因。"""

    text = ''
    status_code = 0
    headers = {}
    encoding = 'utf-8'

    def __init__(self, url='', reason=''):
        self.url = url
        self.reason = reason or '请求失败'


class TextResponse(str):
    """兼容两种写法：多数源把 fetch 当字符串用，少数源当 requests.Response 用。

    继承 str 后 `resp.startswith(...)` / `json.loads(resp)` 仍然成立，
    同时补 `.text` / `.json()` / `.content` / `.status_code`，避免
    `'str' object has no attribute 'text'` 把整个源进程打挂。
    """

    def __new__(cls, resp):
        obj = super().__new__(cls, resp.text or '')
        obj._resp = resp
        return obj

    @property
    def text(self):
        return str(self)

    @property
    def content(self):
        return self.encode(self._resp.encoding or 'utf-8', errors='replace')

    @property
    def status_code(self):
        return self._resp.status_code

    @property
    def headers(self):
        return self._resp.headers

    @property
    def url(self):
        return self._resp.url

    def json(self, **kwargs):
        if getattr(self._resp, 'status_code', 0) == 0:
            raise ValueError('上游请求失败（%s）：%s' % (
                getattr(self._resp, 'reason', '请求失败'), getattr(self._resp, 'url', '')))
        try:
            return json.loads(str(self), **kwargs)
        except Exception as exc:
            preview = str(self).strip().replace('\n', ' ')[:120]
            raise ValueError('上游返回非 JSON（HTTP %s，%s，%d 字节）：%s；响应开头：%s' % (
                getattr(self._resp, 'status_code', '?'),
                getattr(self._resp, 'url', ''),
                len(str(self)), type(exc).__name__, preview)) from exc


# --------------------------------------------------------------------------
# base.spider 兼容层
# --------------------------------------------------------------------------
class BaseSpider(object):
    """TVBox / hipy 通用爬虫基类，覆盖源里最常用的工具方法。"""

    def __init__(self):
        self.extend = ''
        self.headers = {}
        self.fetch_params = {}
        self.timeout = 15
        self.ua = ('Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 '
                   '(KHTML, like Gecko) Chrome/122.0.0.0 Mobile Safari/537.36')

    # ---- 初始化 ----
    def init(self, extend=''):
        self.extend = extend or ''
        return None

    # ---- 网络 ----
    def fetch(self, url, headers=None, timeout=None, **kwargs):
        import requests
        method = str(kwargs.get('method') or 'GET').upper()
        hdrs = dict(self.headers or {})
        if headers:
            hdrs.update(headers)
        if 'User-Agent' not in hdrs and 'user-agent' not in hdrs:
            hdrs['User-Agent'] = self.ua
        data = kwargs.get('data', kwargs.get('body'))
        params = kwargs.get('params')
        verify = kwargs.get('verify', False)
        allow_redirects = kwargs.get('allow_redirects', True)
        try:
            if method == 'POST':
                if isinstance(data, (dict, list)):
                    resp = requests.post(url, json=data, headers=hdrs, timeout=timeout or self.timeout,
                                         verify=verify, allow_redirects=allow_redirects)
                else:
                    resp = requests.post(url, data=data, headers=hdrs, timeout=timeout or self.timeout,
                                         verify=verify, allow_redirects=allow_redirects)
            else:
                resp = requests.get(url, headers=hdrs, params=params, timeout=timeout or self.timeout,
                                    verify=verify, allow_redirects=allow_redirects)
        except Exception as exc:
            self.log('fetch error: %s %s' % (url, exc))
            return TextResponse(_EmptyResponse(url, '%s: %s' % (type(exc).__name__, exc)))
        if kwargs.get('encoding'):
            resp.encoding = kwargs['encoding']
        elif resp.encoding is None or resp.encoding.lower() in ('iso-8859-1', 'ascii'):
            resp.encoding = resp.apparent_encoding or 'utf-8'
        return TextResponse(resp)

    def post(self, url, data=None, headers=None, **kwargs):
        return self.fetch(url, headers=headers, method='POST', data=data, **kwargs)

    # ---- 工具 ----
    def regStr(self, pattern, text, group=1):
        import re
        m = re.search(pattern, text or '', re.S)
        if not m:
            return ''
        try:
            return m.group(group) or ''
        except Exception:
            return m.group(0) or ''

    def cleanText(self, text):
        import re
        text = re.sub(r'<[^>]+>', '', text or '')
        return text.replace('&nbsp;', ' ').strip()

    def html(self, url, headers=None, **kwargs):
        return self.fetch(url, headers=headers, **kwargs)

    def getProxyUrl(self, url, **kwargs):
        # 宿主侧统一做代理；这里原样返回，由壳子决定是否走 /proxy
        return url

    def isVideoFormat(self, url):
        return bool(url) and any(str(url).lower().split('?')[0].endswith(ext)
                                 for ext in ('.m3u8', '.mp4', '.flv', '.mkv', '.ts', '.mov'))

    def isImage(self, url):
        return bool(url) and any(str(url).lower().split('?')[0].endswith(ext)
                                 for ext in ('.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp'))

    def log(self, msg):
        sys.stderr.write('[py-source] %s\n' % msg)

    # ---- 缓存（进程内） ----
    def getCache(self, key, default=''):
        item = CACHE.get(str(key))
        if not item:
            return default
        value, expire = item
        if expire and expire < time.time():
            CACHE.pop(str(key), None)
            return default
        return value

    def setCache(self, key, value, ttl=0):
        CACHE[str(key)] = (value, time.time() + ttl if ttl else 0)
        return value


Spider = BaseSpider


def install_package_shim():
    """让 `from base.spider import Spider` 与 `from base import BaseSpider` 都能工作。"""
    base = types.ModuleType('base')
    base.BaseSpider = BaseSpider
    base.Spider = BaseSpider
    spider_mod = types.ModuleType('base.spider')
    spider_mod.BaseSpider = BaseSpider
    spider_mod.Spider = BaseSpider
    base.spider = spider_mod
    sys.modules['base'] = base
    sys.modules['base.spider'] = spider_mod


# --------------------------------------------------------------------------
# 源加载
# --------------------------------------------------------------------------
def load_spider(path):
    install_package_shim()
    name = 'wanyuan_source_%d' % int(time.time() * 1000)
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)

    cls = None
    for attr in ('Spider', 'BaseSpider'):
        candidate = getattr(module, attr, None)
        if isinstance(candidate, type):
            cls = candidate
            break
    if cls is None:
        for value in vars(module).values():
            if isinstance(value, type) and hasattr(value, 'searchContent'):
                cls = value
                break
    if cls is None:
        raise RuntimeError('源文件里找不到 Spider 类')
    return cls()


def jsonable(value):
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    if isinstance(value, dict):
        return {str(k): jsonable(v) for k, v in value.items()}
    if isinstance(value, (list, tuple, set)):
        return [jsonable(v) for v in value]
    return str(value)


def call(obj, method, args):
    fn = getattr(obj, method, None)
    if not callable(fn):
        raise AttributeError('源未实现 %s' % method)
    # 兼容不同签名的旧源：先用 inspect 判断参数个数，不能靠调用时抛 TypeError。
    # 源方法体内部也可能抛 TypeError（例如把 int 拼到 URL 上），以前会被误判成
    # “签名不匹配”，一路减到 0 个参数，最后只报 missing required arguments，
    # 真正的错误被吞掉。这里只对签名不匹配做裁剪，方法体异常原样抛出。
    attempt = list(args)
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        # 某些内置/装饰过的可调用对象没有可反射签名，按原参数直接调用。
        return fn(*attempt)
    while True:
        try:
            sig.bind(*attempt)
            break
        except TypeError:
            if not attempt:
                raise
            attempt = attempt[:-1]
    return fn(*attempt)


def main():
    if len(sys.argv) < 2:
        sys.stderr.write('usage: host.py <source.py>\n')
        return 2
    path = sys.argv[1]
    extend = sys.argv[2] if len(sys.argv) > 2 else ''
    spider = load_spider(path)
    inited = False

    def ensure_init():
        """把 init 推迟到第一次业务调用。

        不少源的 init 里会拉域名、预下载首页；放在启动阶段会让
        `__meta__` 等到 15 秒超时，体检/兼容审计就误判成坏源。
        能力表只检查方法是否存在，不需要先联网。
        """
        nonlocal inited
        if inited:
            return
        if hasattr(spider, 'init'):
            try:
                spider.init(extend)
            except TypeError:
                spider.init()
        inited = True

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            continue
        req_id = req.get('id')
        method = req.get('method') or ''
        args = req.get('args') or []
        try:
            if method == '__ping__':
                result = {'pid': os.getpid(), 'inited': inited}
            elif method == '__meta__':
                result = {
                    'extend': getattr(spider, 'extend', ''),
                    'has': [m for m in ('homeContent', 'categoryContent', 'detailContent',
                                        'searchContent', 'playerContent', 'localProxy', 'action')
                            if callable(getattr(spider, m, None))]
                }
            elif method in ('homeContent', 'categoryContent', 'detailContent',
                            'searchContent', 'playerContent', 'action'):
                ensure_init()
                result = call(spider, method, args)
            else:
                raise AttributeError('未知方法 %s' % method)
            PROTOCOL_OUT.write(json.dumps({'id': req_id, 'ok': True, 'result': jsonable(result)},
                                          ensure_ascii=False) + '\n')
        except Exception as exc:
            # 源内部直接 json.loads(fetch(...)) 时，空响应/HTML 只会得到
            # “Expecting value”；补上长度和开头，才能判断是站点返回异常还是规则问题。
            if isinstance(exc, json.JSONDecodeError):
                doc = str(getattr(exc, 'doc', '') or '')
                err = 'ValueError: 上游返回非 JSON（源内部 json.loads 失败，%d 字节）：%s；响应开头：%s' % (
                    len(doc), exc, doc.strip().replace('\n', ' ')[:120])
            else:
                err = '%s: %s' % (type(exc).__name__, exc)
            PROTOCOL_OUT.write(json.dumps({'id': req_id, 'ok': False, 'error': err,
                                           'trace': traceback.format_exc()[-2000:]},
                                          ensure_ascii=False) + '\n')
        PROTOCOL_OUT.flush()
    return 0


if __name__ == '__main__':
    sys.exit(main())
