import { prisma } from "@/lib/prisma";

const globalForHttps = globalThis as unknown as {
  httpsCache: { enabled: boolean; expiresAt: number } | undefined;
};

export async function isHttpsRequiredAsync(): Promise<boolean> {
  const now = Date.now();
  if (globalForHttps.httpsCache && globalForHttps.httpsCache.expiresAt > now) {
    return globalForHttps.httpsCache.enabled;
  }

  try {
    const row = await prisma.systemSetting.findUnique({
      where: { key: "require_https" },
    });
    const enabled = row ? row.value === "true" : process.env.REQUIRE_HTTPS === "true";
    globalForHttps.httpsCache = { enabled, expiresAt: now + 5_000 };
    return enabled;
  } catch {
    return process.env.REQUIRE_HTTPS === "true";
  }
}

export async function setHttpsRequired(enabled: boolean): Promise<void> {
  await prisma.systemSetting.upsert({
    where: { key: "require_https" },
    update: { value: enabled ? "true" : "false" },
    create: { key: "require_https", value: enabled ? "true" : "false" },
  });
  process.env.REQUIRE_HTTPS = enabled ? "true" : "false";
  globalForHttps.httpsCache = { enabled, expiresAt: Date.now() + 5_000 };
}

export async function checkHttpsRequestAsync(req: Request): Promise<boolean> {
  const required = await isHttpsRequiredAsync();
  if (!required || process.env.NODE_ENV !== "production") {
    return true;
  }
  const proto = req.headers.get("x-forwarded-proto") || "";
  if (proto.toLowerCase() === "https") return true;
  try {
    const url = new URL(req.url);
    return url.protocol === "https:" || url.hostname === "localhost" || url.hostname === "127.0.0.1";
  } catch {
    return false;
  }
}
