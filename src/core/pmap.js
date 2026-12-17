/** 简单并发池，保持结果顺序。 */
export async function pMap(items, worker, concurrency = 4) {
  const list = [...items];
  const results = new Array(list.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, list.length) }, async () => {
    while (cursor < list.length) {
      const index = cursor++;
      results[index] = await worker(list[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}
