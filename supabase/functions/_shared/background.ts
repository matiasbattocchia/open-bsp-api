/**
 * Hands `work` to the edge runtime to finish after the response, for a route
 * whose work outlasts what its caller waits (a cron's request gives up after
 * ten seconds). True when handed over: the route answers at once. waitUntil
 * exists on the deployed edge runtime; locally it is false and the route
 * awaits the work.
 */
export function inBackground(work: Promise<unknown>): boolean {
  const runtime = globalThis as unknown as {
    EdgeRuntime?: { waitUntil(p: Promise<unknown>): void };
  };

  if (!runtime.EdgeRuntime?.waitUntil) return false;

  runtime.EdgeRuntime.waitUntil(work);
  return true;
}
