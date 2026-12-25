/**
 * 电台节目单（EPG）——本期明确不抓取、不解析、不存储。
 *
 * 为什么不是「先写个空壳假装支持」：
 *   电台 EPG 与 IPTV 节目的差异很大——很多网络电台根本不提供 XMLTV 节目单，
 *   提供的也多是各平台私有 JSON（如曲目列表、DJ 时段），无法用一套 XMLTV
 *   解析覆盖。贸然复用 src/iptv/epg.js 会把视频频道的 tvg-id/回看语义错误地
 *   套到音频台上，产生「看起来有节目单、实际对不上电台」的假数据。
 *
 * 因此这里只保留一个显式的能力边界：路由/前端若误调，会得到明确的 501 文案，
 * 而不是空数组或伪造节目。后续若接入具体电台订阅源（任务边界外），再在本文件
 * 实现 XMLTV 或私有 JSON 适配，并在交付报告中更新本结论。
 */
import { AppError, ErrorCode } from '../core/errors.js';

export const RADIO_EPG_SUPPORTED = false;

export const RADIO_EPG_NOT_IMPLEMENTED =
  '电台节目单抓取尚未实现：当前版本只做电台列表、播放与连通性探测，不提供 EPG。';

export class RadioEpgManager {
  constructor() {
    this.supported = RADIO_EPG_SUPPORTED;
  }

  /** 永远不返回假节目单；显式抛「未实现」，由路由转成 501。 */
  async fetchEpg() {
    throw new AppError(ErrorCode.UNSUPPORTED, RADIO_EPG_NOT_IMPLEMENTED, 501);
  }

  async list() {
    return [];
  }
}
