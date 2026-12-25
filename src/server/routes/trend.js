/**
 * 趋势与预测只读接口（V32 #6 / V34）。
 *
 * 挂载：src/server/v1.js 已预置 registerTrendRoutes(router, ctx)，本文件是唯一实现处。
 * 数据来源：
 *   - ctx.accessLog.readRows()：访问日志原始 JSONL 行（解析仍在 access-log 内部）；
 *   - ctx.metricsHistory.read()：全局体检/计数快照，按自然日取最后一条；
 *   - ctx.registry.list()：仅用于把 source id 翻译成源名。
 * 本接口只读历史：不触发探活、不写回源配置；预测告警只复用 AlertService 的类型冷却，
 * 且一次请求最多聚合发送一条 source-at-risk。
 *
 * GET /api/v1/trend?days=14&source=<id>&notify=1
 *
 * 返回字段含义（所有率为百分数 0-100；slope 为百分点/天；ratio 为失败率倍数）：
 *   generatedAt/days/from/to：窗口元信息；
 *   thresholds：预测与时段阈值（percent 口径）；
 *   global.points：按自然日的 total/failed/failRate/avgMs/active，以及体检全局快照
 *                  healthChecked/healthOk/healthBad/healthAt（无快照为 null）；
 *   global.totals：窗口合计与 activeDays/firstAt/lastAt；
 *   global.health：窗口内最后一次体检快照 {at,checked,ok,bad} 或 null；
 *   sources[]：每个有访问记录的源摘要，字段含当前失败率、加权斜率、3 天预测、
 *              样本数、atRisk、status、可读 reason、peakHour；已按风险排序；
 *   atRisk[]：sources 中 atRisk=true 的条目；
 *   hourly.ranges[]：合并连续小时后的热点区间（label/text/hint/ratio 等）；
 *   hourly.bySource[]：按源最强时段（仅含有显著热点的源）；
 *   source：传 source 参数时的该源逐日点、预测与自有小时热点，否则为 null；
 *   alert：实际调用 alerts.notify 的结果；未发送时也给出稳定 reason。
 */
import { parseQuery } from '../http.js';
import { AppError, ErrorCode } from '../../core/errors.js';
import {
  TREND_DEFAULTS,
  buildTrendReport
} from '../../core/source-trend.js';

const SOURCE_ID_MAX = 64;

/** days 必须是 1..maxDays 的整数；缺省 14，非法值直接 400（不静默回退）。 */
function parseDays(query) {
  const raw = query.days;
  if (raw === undefined || raw === '') return TREND_DEFAULTS.days;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    throw new AppError(
      ErrorCode.BAD_REQUEST,
      `days 必须是 ${TREND_DEFAULTS.days}～${TREND_DEFAULTS.maxDays} 的整数天`,
      400
    );
  }
  const days = Number(text);
  if (days < 1 || days > TREND_DEFAULTS.maxDays) {
    throw new AppError(
      ErrorCode.BAD_REQUEST,
      `days 超出允许范围（1～${TREND_DEFAULTS.maxDays} 天）`,
      400
    );
  }
  return days;
}

/** 源 id 与访问日志中 slice(0,64) 的口径保持一致；空串表示全局。 */
function parseSourceId(query) {
  const raw = query.source;
  if (raw === undefined || raw === '') return '';
  const id = String(raw).trim();
  if (!id) return '';
  if (id.length > SOURCE_ID_MAX) {
    throw new AppError(
      ErrorCode.BAD_REQUEST,
      `source 最长 ${SOURCE_ID_MAX} 个字符`,
      400
    );
  }
  return id;
}

async function readAccessRows(ctx, logger) {
  if (typeof ctx.accessLog?.readRows !== 'function') return [];
  try {
    return await ctx.accessLog.readRows();
  } catch (err) {
    // 日志读取失败不应让趋势接口 500：降级为空序列，前端展示“暂无数据”。
    logger?.warn?.('趋势接口读取访问日志失败', { error: err?.message || String(err) });
    return [];
  }
}

async function readHealthRows(ctx, days, logger) {
  if (typeof ctx.metricsHistory?.read !== 'function') return [];
  try {
    const result = await ctx.metricsHistory.read({
      hours: days * 24,
      limit: 5000
    });
    return Array.isArray(result?.rows) ? result.rows : [];
  } catch (err) {
    logger?.warn?.('趋势接口读取指标历史失败', { error: err?.message || String(err) });
    return [];
  }
}

function buildSourceNames(ctx) {
  if (typeof ctx.registry?.list !== 'function') return new Map();
  try {
    const entries = ctx.registry.list() || [];
    return new Map(entries.map((e) => [String(e?.id), e?.name || String(e?.id)]));
  } catch {
    return new Map();
  }
}

/** 聚合成一条告警：样例最多 maxAlertSamples 个源，冷却由 AlertService 按 type 控制。 */
async function notifyAtRisk(ctx, report, now) {
  const alerts = ctx.alerts;
  if (!alerts || typeof alerts.notify !== 'function') {
    return { sent: false, reason: 'alerts-unavailable' };
  }
  const top = report.atRisk.slice(0, report.thresholds.maxAlertSamples || 5);
  const thresholdPct = report.thresholds.forecastFailRate;
  const currentPct = report.thresholds.currentFailRate;
  const title =
    `源失败率预测告警：${report.atRisk.length} 个源未来 ` +
    `${report.thresholds.forecastDays} 天可能超过 ${thresholdPct}%`;
  const lines = top.map((s) =>
    `· ${s.name}：当前 ${s.currentFailRate}%，预测 ${s.forecastFailRate}%，` +
    `斜率 ${s.slope} 个百分点/天，样本 ${s.samples} 次`
  );
  const text =
    `基于近 ${report.days} 天出口访问日志的只读预测（未触发探活）。` +
    `以下源当前失败率低于 ${currentPct}%，但加权斜率预测将越过 ${thresholdPct}%：\n` +
    `${lines.join('\n')}` +
    (report.atRisk.length > top.length
      ? `\n其余 ${report.atRisk.length - top.length} 个源见接口 atRisk 列表。`
      : '');

  return alerts.notify('source-at-risk', title, text, {
    count: report.atRisk.length,
    thresholds: {
      currentFailRate: currentPct,
      forecastFailRate: thresholdPct,
      forecastDays: report.thresholds.forecastDays
    },
    samples: top.map((s) => ({
      id: s.id,
      name: s.name,
      currentFailRate: s.currentFailRate,
      forecastFailRate: s.forecastFailRate,
      slope: s.slope,
      samples: s.samples,
      activeDays: s.activeDays
    })),
    at: new Date(now).toISOString()
  });
}

export function registerTrendRoutes(router, ctx) {
  router.get('/api/v1/trend', async (req, url) => {
    const query = parseQuery(url);
    const days = parseDays(query);
    const sourceId = parseSourceId(query);
    const now = Date.now();
    const logger = ctx.logger;

    const [rows, healthRows] = await Promise.all([
      readAccessRows(ctx, logger),
      readHealthRows(ctx, days, logger)
    ]);
    const names = buildSourceNames(ctx);

    const report = buildTrendReport(rows, {
      days,
      now,
      sourceId,
      healthRows,
      names,
      // config.trend 覆盖阈值；缺省值在 source-trend.js 内。
      config: ctx.config?.trend || {}
    });

    // 只有全局视图（未指定单个 source）才发聚合告警，避免下钻查询重复触发。
    // ?notify=0 可显式关闭；AlertService 自身还有 webhook 开关与同类冷却。
    if (sourceId) {
      report.alert = { sent: false, reason: 'source-filtered' };
    } else if (query.notify === '0') {
      report.alert = { sent: false, reason: 'disabled-by-query' };
    } else if (report.atRisk.length === 0) {
      report.alert = { sent: false, reason: 'no-risk' };
    } else {
      try {
        report.alert = await notifyAtRisk(ctx, report, now);
      } catch (err) {
        logger?.warn?.('趋势预测告警发送异常', {
          error: err?.message || String(err)
        });
        report.alert = {
          sent: false,
          reason: 'error',
          error: String(err?.message || err).slice(0, 200)
        };
      }
    }

    return report;
  });
}
