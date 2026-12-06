export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { ensureBootstrapped } = await import("@/lib/bootstrap");
    const { startBackgroundWorker } = await import("@/lib/queue/worker");
    await ensureBootstrapped();
    startBackgroundWorker();
  }
}
