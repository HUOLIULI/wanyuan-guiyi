/**
 * Legado 规则引擎（服务端实现）。
 *
 * 支持：CSS/JSONPath/XPath 三种取值；@js: 脚本；{{ }} 模板；&& 链式；
 * || 备选；%% 列表；## 正则替换；:regex 提取；@put/@get 变量。
 */
import {
  loadHtml,
  queryCss,
  queryJson,
  parseXml,
  queryXPath,
  refText,
  refHtml,
  refAttr,
  refKey
} from './selector.js';
import { runJs, registerHttpClient, registerRuleEngine, closeJsWorker } from './jsbridge.js';

export class RuleEngine {
  constructor({ source = {}, client = null, logger = null, book = {}, vars = null, scriptTimeout = 10_000, varsSink = null } = {}) {
    this.source = source;
    this.client = client;
    this.logger = logger;
    this.book = book;
    this.vars = vars || new Map();
    this.varsSink = varsSink;
    this.page = 1;
    this.key = '';
    this.baseUrl = '';
    this.scriptTimeout = Number(scriptTimeout) || 10_000;
    const regKey = source.bookSourceUrl || source.id || 'legado';
    if (client) registerHttpClient(regKey, client);
    registerRuleEngine(regKey, this);
  }

  /** source.setVariable 写下的变量回填到当前引擎，供后续规则使用。 */
  mergeVars(obj) {
    if (!obj || typeof obj !== 'object') return;
    for (const [k, v] of Object.entries(obj)) this.vars.set(k, v);
    this.varsSink?.(Object.fromEntries(this.vars));
  }

  /** 关掉 JS 运行时（测试/进程退出时用；服务运行期间不必调用）。 */
  close() {
    closeJsWorker();
    this.closed = true;
  }

  setContext({ book, page, key, baseUrl } = {}) {
    if (book) this.book = book;
    if (page !== undefined) this.page = page;
    if (key !== undefined) this.key = key;
    if (baseUrl !== undefined) this.baseUrl = baseUrl;
    return this;
  }

  /** 规则取值：返回字符串（多个结果时按 opts.join 合并，默认取第一个非空）。 */
  async getString(rule, input, baseUrl = this.baseUrl, opts = {}) {
    // 记住最近的取值上下文：{{ }} 里写选择器规则时（不少源这么写）要靠它落地
    if (input !== undefined && input !== null) this.__lastInput = input;
    if (rule === undefined || rule === null) return '';
    let text = String(rule).trim();
    if (!text) return '';
    // 规则里的 {{ }} 内嵌 JS：先求值再当选择器用（Legado innerRule 语义）
    if (text.includes('{{')) {
      // JSON 记录要用原始对象/JSON 文本进模板；refText 会得到 `[object Object]`。
      const tplInput = input && typeof input === 'object' && input.type === 'json' ? input.value : toPlain(input);
      text = await this.evalTemplate(text, { result: tplInput });
      // 纯模板（`{{$.status}}` / `{{$.a}},{{$.b}}`）算完就是值，别再当选择器解析一遍。
      if (text && !/[@$#|>]/.test(text)) return text;
    }
    if (!text) return '';
    const value = await this.#evalAlternatives(text, input, baseUrl, { ...opts, asString: true });
    // 标量规则语义与 Legado 一致：多命中取第一个。需要拼多值必须显式传 join。
    const list = (Array.isArray(value) ? value : [value]).filter((v) => v !== undefined && v !== null && v !== '');
    if (opts.join !== undefined) return list.join(opts.join);
    return String(list[0] ?? '');
  }

  /** 规则取值：返回 ElementRef 数组（用于列表）。 */
  async getElements(rule, input, baseUrl = this.baseUrl) {
    if (!rule) return [];
    const text = String(rule).trim();
    if (!text) return [];
    const value = await this.#evalAlternatives(text, input, baseUrl, { asString: false });
    return Array.isArray(value) ? value : value ? [value] : [];
  }

  async #evalAlternatives(rule, input, baseUrl, opts) {
    // JS 规则里出现 || / && 是运算符，不能当备选或链式切分
    if (findJsRule(rule)) return this.#evalChain(rule, input, baseUrl, opts);
    const alternatives = splitTop(rule, '||');
    let last = [];
    for (const alt of alternatives) {
      const result = await this.#evalChain(alt, input, baseUrl, opts);
      const empty = opts.asString ? !toPlain(result).trim() : !(result && result.length);
      if (!empty) return result;
      last = result;
    }
    return last;
  }

  /** && 链：每一步基于上一步结果继续取。 */
  async #evalChain(chain, input, baseUrl, opts) {
    // @js: / <js> 规则吃掉其后的全部内容（JS 里的 && || ## : 都是语法，不是规则分隔符）
    const jsRule = findJsRule(chain);
    if (jsRule) return this.#evalJsRule(chain, jsRule, input, baseUrl, opts);

    const parts = splitTop(chain, '&&');
    let current = input;
    let asRefs = false;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i].trim();
      if (!part) continue;
      if (part.includes('%%')) {
        current = await this.#evalListRule(part, current, baseUrl);
        asRefs = Array.isArray(current) && current[0]?.type;
        continue;
      }
      if (part.startsWith('@js:') || part.startsWith('@js：')) {
        const code = part.slice(4).trim();
        const result = await this.#evalJs(code, current, baseUrl);
        current = result;
        asRefs = false;
        continue;
      }
      if (/^@get:/.test(part)) {
        const key = part.slice(5).replace(/^\{(.*)\}$/, '$1').trim();
        current = this.vars.get(key) ?? '';
        asRefs = false;
        continue;
      }
      if (/^@put:/.test(part)) {
        const m = /^@put:\{([^:}]+):([\s\S]*)\}$/.exec(part);
        if (m) this.vars.set(m[1].trim(), await this.getString(m[2], current, baseUrl));
        continue;
      }
      const refs = await this.#selectRefs(part, current, baseUrl);
      current = refs;
      asRefs = true;
    }
    if (opts?.asString) {
      if (!asRefs) return toPlain(current);
      const list = (current || []).map((r) => refText(r)).filter((s) => s !== '');
      return list.length ? list : '';
    }
    return asRefs ? current : [];
  }

  /**
   * 执行一条 JS 规则：允许 <css规则><js>...</js> 这种「先取节点再交给脚本」的写法。
   * 与 Legado 一致：脚本入参是上一步结果，脚本返回值即为最终值。
   */
  async #evalJsRule(chain, marker, input, baseUrl, opts) {
    const head = chain.slice(0, marker.index).trim();
    const rest = chain.slice(marker.index);
    const tail = [];
    let code = '';

    if (marker.kind === 'tag') {
      const inner = rest.slice(4);
      const end = inner.indexOf('</js>');
      code = end >= 0 ? inner.slice(0, end) : inner;
      if (end >= 0) tail.push(inner.slice(end + 5));
    } else {
      code = rest.slice(4);
    }

    let current = input;
    if (head) {
      const headValue = await this.#evalChain(head, input, baseUrl, { asString: false });
      // Legado 里 `a[href^='/wapbook/']@href@js:xqAbs(result)` 的 result 是**单个**字符串：
      // 多命中时取第一个。以前把整串（多值按行拼）塞给脚本，脚本里做 url 拼接就会得到
      // `https://a/1.htmlhttps://a/1.htmlhttps://a/2/` 这种怪地址，详情直接打不开。
      // 只有脚本自己明显在按列表处理时才把整个列表传进去。
      const wantsList = /\b(?:split|forEach|map|filter|reduce|length|join|concat)\b|\[\s*\d+\s*\]/.test(code);
      current = Array.isArray(headValue) && !wantsList ? (headValue[0] ?? '') : headValue;
    }

    let value = await this.#evalJs(code.trim(), current, baseUrl);

    // </js> 后面还能接 ##替换## / :regex
    const after = tail.join('').trim();
    if (after) {
      let replace = null;
      let extract = null;
      let remain = after;
      // `</js>$.data` 是 Legado 的常见收尾：脚本交回接口整包 JSON，再由选择器取字段。
      // 之前只认 ## 与 :正则，这段被整块丢掉，详情字段只能拿到空串。
      if (/^\$/.test(remain)) {
        // 目录是列表：用 getElements 才能保住 30 章，getString 只会留第一条。
        value = opts?.asString
          ? await this.getString(remain, value, baseUrl)
          : await this.getElements(remain, value, baseUrl);
        remain = '';
      }
      if (remain.includes('##')) {
        const seg = remain.split('##');
        remain = seg[0].trim();
        replace = { pattern: seg[1], replacement: seg[2] ?? '', replaceFirst: seg.length > 3 };
      }
      const colon = findRegexColon(remain);
      if (colon > 0) {
        extract = remain.slice(colon + 1);
      }
      // 只有真的要做替换/提取时才拍平成字符串；否则列表会被压成一行 JSON，
      // 目录就只剩「一条」，章节名还会变成整包接口数据。
      if (replace || extract) {
        const text = toPlain(value);
        value = replace ? applyReplace(text, replace) : text;
        if (extract) value = applyExtract(value, extract);
      }
    }

    if (opts?.asString) {
      const plain = toPlain(value);
      return Array.isArray(value) ? plain : plain;
    }
    // `<js>org.jsoup…select("a")</js>` 是最常见的写法：脚本交回的是元素集合，
    // 跨线程后只剩 HTML 字符串。这里必须重新 parse 成元素列表，否则下游
    // chapterName / chapterUrl 拿到的是整段 HTML——真机上表现为章节名变 JSON、
    // 章节地址变 baseUrl + '<a href=…>标题</a>'，点开全 404。
    const fragment = htmlFragmentOf(value);
    if (fragment) return elementRefsFromHtml(fragment, baseUrl);
    // 尾选择器已经交回 ElementRef[]，别再包一层，否则目录每条都成了「一整个对象」。
    if (Array.isArray(value) && value[0]?.type) return value;
    if (Array.isArray(value)) return value.map((x) => ({ type: 'json', value: x }));
    return value === '' || value === undefined || value === null ? [] : [{ type: 'json', value }];
  }

  /** %% 列表规则：先取集合，再对每个元素应用后续链，最后按行拼接。 */
  async #evalListRule(rule, input, baseUrl) {
    const parts = splitTop(rule, '%%').map((s) => s.trim()).filter(Boolean);
    const [first, ...rest] = parts;
    const refs = await this.#selectRefs(first, input, baseUrl);
    const out = [];
    for (const ref of refs) {
      let current = ref;
      for (const r of rest) current = await this.#evalChain(r, current, baseUrl, { asString: true });
      const v = toPlain(current);
      if (v) out.push(v);
    }
    return out.join('\n');
  }

  /** 单条规则 → ElementRef[] */
  async #selectRefs(partRaw, input, baseUrl) {
    let rule = partRaw.trim();
    let mode = 'auto';
    const prefix = /^@(css|json|xpath|js)[:：]/i.exec(rule);
    if (prefix) {
      mode = prefix[1].toLowerCase();
      rule = rule.slice(prefix[0].length).trim();
    }
    if (mode === 'js') {
      const v = await this.#evalJs(rule, input, baseUrl);
      if (Array.isArray(v)) return v.map((x) => ({ type: 'json', value: x }));
      return v === '' || v === undefined ? [] : [{ type: 'json', value: v }];
    }

    // @@ 前缀：强制按 Legado 默认语法解析（等价于不写前缀）
    if (rule.startsWith('@@')) rule = rule.slice(2).trim();

    // ## 正则替换：rule##regex##replacement###（第 4 段存在时只取第一个匹配）
    let replace = null;
    if (rule.includes('##')) {
      const seg = rule.split('##');
      rule = seg[0].trim();
      if (seg[1] !== undefined) {
        replace = {
          pattern: seg[1],
          replacement: seg[2] ?? '',
          replaceFirst: seg.length > 3
        };
      }
    }

    // :regex 提取（避免误伤 http:// 与 @js:）
    let extract = null;
    const colonIdx = findRegexColon(rule);
    if (colonIdx > 0) {
      extract = rule.slice(colonIdx + 1);
      rule = rule.slice(0, colonIdx).trim();
    }

    const refs = this.#query(rule, input, baseUrl, mode);

    if (!replace && !extract) return refs;

    return refs.map((ref) => {
      let value = refText(ref);
      if (replace) value = applyReplace(value, replace);
      if (extract) value = applyExtract(value, extract);
      return { type: 'json', value };
    });
  }

  #query(rule, input, baseUrl, mode) {
    // `@css:` / `@json:` / `@xpath:` 是 Legado 的显式前缀声明，用来强制某种解析方式。
    // 之前没剥离，整串被当 CSS 选择器（`@css:#chapterlist p a`）丢给 cheerio，
    // 必定 0 命中——一批源就这么白白 0 章/0 条。这里先摘前缀，再按声明的模式走。
    let forced = '';
    const forcedAt = /^\s*@(css|json|xpath|jsonpath)\s*:/i.exec(String(rule || ''));
    if (forcedAt) {
      forced = forcedAt[1].toLowerCase() === 'jsonpath' ? 'json' : forcedAt[1].toLowerCase();
      rule = String(rule).slice(forcedAt[0].length).trim();
      if (mode === 'auto') mode = forced;
    }
    // 单个 ElementRef：先降级成可查询的文本 / HTML
    if (input && typeof input === 'object' && !Array.isArray(input) && input.type) {
      input = refToInput(input);
    }
    // input 是 ref 数组：逐个展开后再查询
    if (Array.isArray(input) && input[0]?.type) {
      const out = [];
      for (const ref of input) {
        out.push(...this.#query(rule, refToInput(ref), baseUrl, mode));
      }
      return out;
    }

    let actualMode = mode;
    if (actualMode === 'auto') {
      if (typeof input === 'object' && input !== null) actualMode = 'json';
      else if (/^\s*\$/.test(rule)) actualMode = 'json';
      else if (/^\s*\//.test(rule)) actualMode = 'xpath';
      else actualMode = 'css';
    }

    if (actualMode === 'json') {
      return queryJson(input, rule);
    }
    if (actualMode === 'xpath') {
      const doc = typeof input === 'string' ? parseXml(input) : input;
      return queryXPath(doc, rule, baseUrl);
    }

    // CSS / Legado 默认语法：JSON 输入时先取 HTML 字段
    if (typeof input === 'object' && input !== null) {
      const html = input.html || input.content || input.intro || JSON.stringify(input);
      return queryCss(loadHtml(String(html)), rule, baseUrl);
    }
    const html = String(input ?? '');
    return queryCss(loadHtml(html), rule, baseUrl);
  }

  async #evalJs(code, input, baseUrl) {
    // 单个 ElementRef 也要转成 HTML/文本再交给脚本，否则 result.attr() 这类 jsoup 写法会挂
    let result = input;
    if (Array.isArray(input) && input[0]?.type) {
      // JSON 列表进脚本时保持对象数组，Legado 的 result.book_id 写法依赖这一点；
      // 拼成字符串后字段全变 undefined，大灰狼的 bookUrl 就只剩 tab/url。
      result = input[0].type === 'json' ? input.map((r) => r.value) : input.map((r) => refToInput(r)).join('\n');
    }
    else if (input && typeof input === 'object' && input.type) result = input.type === 'json' ? input.value : refToInput(input);
    // 上游是 JSON 接口时，Legado 的 result 是对象；很多详情/目录脚本直接
    // `let { abstract } = result`，给字符串会静默变成 undefined。
    if (typeof result === 'string') {
      const t = result.trim();
      if (/^[[{]/.test(t)) {
        try { result = JSON.parse(t); } catch { /* 保持原字符串 */ }
      }
    }
    const value = await runJs({
      code,
      sourceId: this.source.bookSourceUrl || this.source.id || 'legado',
      client: this.client,
      timeout: this.scriptTimeout,
      context: {
        // 不能 toPlain：JSON 记录必须原样以对象进脚本，`result.book_id` 才有值。
        result,
        sourceId: this.source.bookSourceUrl || this.source.id || 'legado',
        vars: Object.fromEntries(this.vars),
        baseUrl,
        book: this.book,
        source: this.source,
        cookie: this.client?.jar?.getCookieHeader(baseUrl) || '',
        page: this.page,
        key: this.key
      }
    });
    return value;
  }

  /** 模板替换：{{page}}、{{key}}、{{book.name}}、{{java.xxx()}} 等。 */
  async evalTemplate(str, vars = {}) {
    if (!str || !String(str).includes('{{')) return str;
    const text = String(str);
    const out = [];
    let i = 0;
    while (i < text.length) {
      const start = text.indexOf('{{', i);
      if (start < 0) {
        out.push(text.slice(i));
        break;
      }
      out.push(text.slice(i, start));
      const end = text.indexOf('}}', start + 2);
      if (end < 0) {
        out.push(text.slice(start));
        break;
      }
      const expr = text.slice(start + 2, end).trim();
      out.push(await this.#evalExpr(expr, vars));
      i = end + 2;
    }
    return out.join('');
  }

  async #evalExpr(expr, vars) {
    if (!expr) return '';
    const local = {
      page: this.page,
      key: this.key,
      baseUrl: this.baseUrl,
      bookName: this.book?.name || '',
      ...vars
    };
    if (/^[a-zA-Z_$][\w$]*(\.[\w$]+)*$/.test(expr)) {
      const path = expr.split('.');
      let cur = local;
      for (const p of path) {
        if (cur === undefined || cur === null) break;
        cur = cur[p];
      }
      if (cur !== undefined && cur !== null && typeof cur !== 'function') return String(cur);
      // 尝试 book/source 深层字段
      if (path[0] === 'book' || path[0] === 'source') {
        let node = path[0] === 'book' ? this.book : this.source;
        for (const p of path.slice(1)) node = node?.[p];
        if (node !== undefined && node !== null) return String(node);
      }
    }
    // Legado 的 {{$.field}} 是 JSONPath，不是 JS 表达式。大灰狼这类聚合源
    // 在 kind / lastChapter 里大量这么写；直接丢给脚本会得到「$ is not defined」。
    if (/^\s*\$/.test(expr)) {
      const source = vars && Object.prototype.hasOwnProperty.call(vars, 'result') ? vars.result : this.__lastInput;
      return await this.getString(expr, source, this.baseUrl);
    }
    if (/^(['"]).*\1$/.test(expr)) return expr.slice(1, -1);
    if (/^-?\d+(\.\d+)?$/.test(expr)) return expr;

    // 《esj zone》这类源的 intro 写成 {{@@section.widget-tags@a.tag@text##(^|[\n])##🏷️}}：
    // 花括号里塞的是取值规则而不是 JS 表达式。早先一律拼成 (expr) 丢给脚本引擎，
    // 于是 `(@@section...##(^|[\n])##🏷️)` 报 Invalid or unexpected token —— 整条详情直接失败。
    if (isLegadoRuleExpr(expr)) {
      const v = await this.getString(expr, this.__lastInput ?? '', this.baseUrl);
      return v === undefined || v === null ? '' : String(v);
    }

    const value = await runJs({
      code: `(${expr})`,
      sourceId: this.source.bookSourceUrl || this.source.id || 'legado',
      client: this.client,
      context: {
        result: '',
        baseUrl: this.baseUrl,
        book: this.book,
        source: this.source,
        cookie: this.client?.jar?.getCookieHeader(this.baseUrl) || '',
        page: this.page,
        key: this.key
      }
    });
    return value === undefined || value === null ? '' : String(value);
  }
}

/**
 * 判断 {{ }} 里写的是不是 Legado 取值规则（而不是 JS 表达式）。
 * 判据都是「JS 里不会裸出现、规则里才出现」的记号：@@ 前缀、@css:/@json: 前缀、
 * @text/@href 这类取值后缀、## 替换段。带 java./result/函数调用的一律按 JS 处理。
 */
function isLegadoRuleExpr(expr) {
  const s = String(expr || '').trim();
  if (!s) return false;
  if (/\b(?:java|result|baseUrl|bookName|source)\b|=>|\bfunction\b|\bvar\b|\blet\b|\bconst\b/.test(s)) return false;
  if (/^@@|^@(?:css|json|jsonpath|xpath)[:：]/i.test(s)) return true;
  return /@(?:text|href|html|content|src|ownText|attr|title)\b|\]@|##/.test(s);
}

export function refToInput(ref) {
  if (!ref) return '';
  if (ref.type === 'json') return typeof ref.value === 'string' ? ref.value : JSON.stringify(ref.value);
  if (ref.type === 'dom') {
    if (ref.attr) return refText(ref);
    return ref.$.html(ref.node) || '';
  }
  if (ref.type === 'xpath') {
    if (ref.node?.nodeType === 3) return ref.node.data || '';
    return ref.node?.toString?.() || refText(ref);
  }
  return String(ref.value ?? '');
}

export function toPlain(value) {
  if (value === undefined || value === null) return '';
  if (Array.isArray(value)) {
    if (value[0]?.type) return value.map((r) => refText(r)).filter(Boolean).join('\n');
    return value.map((v) => (typeof v === 'object' ? JSON.stringify(v) : String(v))).join('\n');
  }
  if (typeof value === 'object') {
    if (value.type) return refText(value);
    return JSON.stringify(value);
  }
  return String(value);
}

/**
 * JS 规则交回来的值是不是「一串元素」。
 * 只有每一项都是 HTML 片段时才算——混着纯文本时不能硬 parse，
 * 否则正文类规则里的普通字符串会被当成文档。
 */
function htmlFragmentOf(value) {
  const list = Array.isArray(value) ? value : [value];
  if (!list.length) return '';
  const allHtml = list.every((v) => typeof v === 'string' && /<[a-z!/][\s\S]*>/i.test(v));
  return allHtml ? list.join('\n') : '';
}

/** HTML 片段 → ElementRef[]（取片段根节点的子元素，等价于 Legado 的 Elements） */
function elementRefsFromHtml(html, baseUrl) {
  const $ = loadHtml(html);
  let root = $.root();
  const kids = root.children();
  if (kids.length === 1 && kids.first().is('html')) {
    const body = kids.first().find('body');
    root = body.length ? body : kids.first();
  }
  return root
    .children()
    .toArray()
    .map((node) => ({ type: 'dom', $, node, baseUrl, attr: '' }));
}

/** 顶层分隔符切分，忽略括号/引号内的分隔符。 */
export function splitTop(str, sep) {
  const out = [];
  let buf = '';
  let depth = 0;
  let quote = '';
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      buf += ch;
      if (ch === '\\') {
        buf += s[++i] || '';
      } else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if ('([{'.includes(ch)) depth++;
    if (')]}'.includes(ch)) depth = Math.max(0, depth - 1);
    if (depth === 0 && s.startsWith(sep, i)) {
      out.push(buf);
      buf = '';
      i += sep.length - 1;
      continue;
    }
    buf += ch;
  }
  out.push(buf);
  return out;
}

/**
 * 找顶层的 JS 规则标记：<js> 或 @js: / @js：。
 * 引号、括号内的内容跳过，避免把 CSS 属性值里的字符当成标记。
 */
function findJsRule(rule) {
  const s = String(rule || '');
  let quote = '';
  let depth = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (ch === quote && s[i - 1] !== '\\') quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    if (depth > 0) continue;
    if (s.startsWith('<js>', i)) return { index: i, kind: 'tag' };
    if (s.startsWith('@js:', i) || s.startsWith('@js：', i)) return { index: i, kind: 'at' };
  }
  return null;
}

function findRegexColon(rule) {
  if (!rule || rule.startsWith('//') || /^https?:\/\//.test(rule)) return -1;
  let depth = 0;
  let quote = '';
  for (let i = rule.length - 1; i >= 0; i--) {
    const ch = rule[i];
    if (ch === '"' || ch === "'") {
      if (!quote) quote = ch;
      else if (quote === ch) quote = '';
      continue;
    }
    if (quote) continue;
    if (')]}'.includes(ch)) depth++;
    if ('([{'.includes(ch)) depth--;
    if (ch === ':' && depth === 0) {
      const after = rule.slice(i + 1);
      // 排除 ://、伪类（:eq()/:contains() 等）与空后缀
      if (/^(eq|lt|gt|contains|has|not|first|last|even|odd|nth-|[a-z-]+\()/i.test(after)) return -1;
      if (!after.startsWith('//') && !/^\d/.test(after) && !/\s/.test(after.slice(0, 1))) return i;
      return -1;
    }
  }
  return -1;
}

function applyReplace(value, { pattern, replacement, replaceFirst }) {
  try {
    const re = new RegExp(pattern, replaceFirst ? '' : 'g');
    if (replaceFirst) {
      const m = re.exec(String(value));
      if (!m) return '';
      return m[0].replace(new RegExp(pattern), replacement ?? '');
    }
    return String(value).replace(re, replacement ?? '');
  } catch {
    return String(value);
  }
}

function applyExtract(value, regex) {
  try {
    const m = new RegExp(regex).exec(String(value));
    if (!m) return '';
    return m[1] !== undefined ? m[1] : m[0];
  } catch {
    return '';
  }
}

export { refText, refHtml, refAttr, refKey };
