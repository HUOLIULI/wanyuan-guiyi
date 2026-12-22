/**
 * 进程内缓存的对象身份。
 *
 * 缓存键里必须带「是哪一个 ctx / 注册表」：同一个进程里跑测试、CLI 或
 * 启动多个实例时，两个 ctx 的 revision 都可能是 1、体检文件也可能相同，
 * 只按数字做键会把 A 实例的源池/出口配置发给 B 实例。
 */
const CTX_IDS = new WeakMap();
const REGISTRY_IDS = new WeakMap();
let seq = 0;

export function ctxId(ctx) {
  if (!ctx || typeof ctx !== 'object') return 0;
  let id = CTX_IDS.get(ctx);
  if (!id) {
    id = ++seq;
    CTX_IDS.set(ctx, id);
  }
  return id;
}

export function registryId(registry) {
  if (!registry || typeof registry !== 'object') return 0;
  let id = REGISTRY_IDS.get(registry);
  if (!id) {
    id = ++seq;
    REGISTRY_IDS.set(registry, id);
  }
  return id;
}
