/** 体检/诊断共用的超时包装。 */
const STEP_TIMEOUT = 12_000;

export function withTimeout(task, ms = STEP_TIMEOUT) {
  let timer = null;
  return Promise.race([
    Promise.resolve().then(task),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`超时 ${ms}ms`)), ms);
      timer.unref?.();
    })
  ]).finally(() => timer && clearTimeout(timer));
}
