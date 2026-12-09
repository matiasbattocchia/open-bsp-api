/**
 * Promise.allSettled over `items`, with at most `limit` of them in flight. A
 * sweep over every account (the daily profile reads) runs through it, so it
 * doesn't flood what it calls: Storage's database connections time out under
 * a hundred uploads at once, and a contact's media arriving then fails too.
 * The results keep the items' order.
 */
/** How many accounts a sweep reads at once. */
export const ACCOUNTS_AT_ONCE = 10;

export async function allSettledLimited<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;

  const worker = async () => {
    while (next < items.length) {
      const i = next++;

      try {
        results[i] = { status: "fulfilled", value: await fn(items[i]) };
      } catch (reason) {
        results[i] = { status: "rejected", reason };
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );

  return results;
}
