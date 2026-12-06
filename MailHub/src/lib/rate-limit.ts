interface RateEntry {
  count: number;
  resetAt: number;
}

const globalForRate = globalThis as unknown as {
  rateMap: Map<string, RateEntry> | undefined;
};

const rateMap = globalForRate.rateMap ?? new Map<string, RateEntry>();
if (process.env.NODE_ENV !== "production") {
  globalForRate.rateMap = rateMap;
}

/**
 * Sliding/fixed window in-memory rate limiter.
 * Returns { allowed, remaining, resetAt }.
 */
export function checkRateLimit(
  key: string,
  limit: number = 60,
  windowMs: number = 60_000
): { allowed: boolean; remaining: number; resetAt: number } {
  const now = Date.now();
  const entry = rateMap.get(key);

  if (!entry || entry.resetAt <= now) {
    const resetAt = now + windowMs;
    rateMap.set(key, { count: 1, resetAt });
    return { allowed: true, remaining: limit - 1, resetAt };
  }

  if (entry.count >= limit) {
    return { allowed: false, remaining: 0, resetAt: entry.resetAt };
  }

  entry.count += 1;
  return { allowed: true, remaining: limit - entry.count, resetAt: entry.resetAt };
}
