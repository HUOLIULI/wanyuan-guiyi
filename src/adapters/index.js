/** 适配器工厂：engine → Adapter 实例。新增引擎只需在这里登记。 */
import { ENGINE } from '../core/registry.js';
import { LegadoAdapter } from './legado/index.js';
import { LegadoRssAdapter } from './legado/rss.js';
import { TvBoxAdapter } from './tvbox/index.js';
import { DrpyAdapter } from './drpy/index.js';
import { PythonAdapter } from './python/index.js';
import { CatVodAdapter } from './catvod/index.js';
import { JsonRuleAdapter } from './json-rule/index.js';
import { AppError, ErrorCode } from '../core/errors.js';

const FACTORY = {
  [ENGINE.LEGADO]: LegadoAdapter,
  [ENGINE.LEGADO_RSS]: LegadoRssAdapter,
  [ENGINE.TVBOX_JSON]: TvBoxAdapter,
  [ENGINE.TVBOX_XML]: TvBoxAdapter,
  [ENGINE.DRPY3]: DrpyAdapter,
  [ENGINE.DRPY2]: DrpyAdapter,
  [ENGINE.PYTHON]: PythonAdapter,
  [ENGINE.CATVOD]: CatVodAdapter,
  [ENGINE.JSON_RULE]: JsonRuleAdapter
};

export function createAdapter(entry, ctx = {}) {
  const Ctor = FACTORY[entry.engine];
  if (!Ctor) throw new AppError(ErrorCode.UNSUPPORTED, `未知引擎：${entry.engine}`, 400);
  return new Ctor(entry, ctx);
}

export function supportedEngines() {
  return Object.keys(FACTORY);
}

export { ENGINE };
