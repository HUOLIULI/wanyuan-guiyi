/**
 * 模块运行态的唯一口径。
 *
 * 源池、T4 出口、导出都判断「这个模块现在能不能提供服务」。三处各写一份，
 * 迟早出现「池子里标未运行、T4 却还导出」这种自相矛盾，所以统一放这里。
 */

export const MODULE_STATUS_LABEL = {
  running: '运行中',
  ready: '已就绪',
  starting: '启动中',
  stopped: '未运行',
  disabled: '已停用',
  error: '异常',
  missing: '缺文件',
  'need-deps': '缺依赖',
  unsupported: '当前设备不支持',
  manual: '手动导入'
};

/**
 * @param {object|null} modules 模块宿主（有 get(id)）
 * @param {string} moduleId 源条目上的 module 字段
 * @returns {{id:string,name:string,status:string,statusLabel:string,online:boolean,enabled:boolean,kind:string,offline:boolean}}
 */
export function moduleInfoOf(modules, moduleId) {
  const id = String(moduleId || '');
  if (!id) {
    return {
      id: '',
      name: '',
      status: 'manual',
      statusLabel: MODULE_STATUS_LABEL.manual,
      online: true,
      enabled: true,
      kind: '',
      offline: false
    };
  }
  const mod = modules?.get?.(id) || null;
  if (!mod) {
    return {
      id,
      name: id,
      status: 'missing',
      statusLabel: MODULE_STATUS_LABEL.missing,
      online: false,
      enabled: false,
      kind: '',
      offline: true
    };
  }
  const info = mod.statusInfo?.() || {};
  const serviceState = String(info.service?.state || '');
  // 子服务「stop」后模块本身仍是 enabled/ready，但源已经打不通；
  // 运行中的子服务落到「运行中」，比笼统的 ready 更能说明源现在能不能用。
  let status = String(info.status || '');
  if (info.enabled === false) status = 'disabled';
  else if (status === 'error') status = 'error';
  else if (info.kind === 'service') status = serviceState === 'running' ? 'running' : (serviceState || 'stopped');
  const online = status === 'running' || status === 'ready';
  return {
    id,
    name: String(info.name || id),
    status,
    statusLabel: MODULE_STATUS_LABEL[status] || status || '未知',
    online,
    enabled: info.enabled !== false,
    kind: String(info.kind || ''),
    offline: info.enabled === false || !online
  };
}

/** 源属于某个模块时，模块不可用就不该出现在配置出口里。 */
export function moduleOffline(modules, moduleId) {
  return moduleInfoOf(modules, moduleId).offline;
}
