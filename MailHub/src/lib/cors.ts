import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";

export const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, Idempotency-Key",
  "Access-Control-Expose-Headers":
    "X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, Retry-After",
  "Access-Control-Max-Age": "86400",
};

const globalForCors = globalThis as unknown as {
  corsCache: { enabled: boolean; expiresAt: number } | undefined;
};

export async function isCorsEnabled(): Promise<boolean> {
  const now = Date.now();
  if (globalForCors.corsCache && globalForCors.corsCache.expiresAt > now) {
    return globalForCors.corsCache.enabled;
  }

  try {
    const row = await prisma.systemSetting.findUnique({
      where: { key: "cors_enabled" },
    });
    const enabled = row ? row.value !== "false" : true;
    globalForCors.corsCache = { enabled, expiresAt: now + 5_000 };
    return enabled;
  } catch {
    return true;
  }
}

export async function setCorsEnabled(enabled: boolean): Promise<void> {
  await prisma.systemSetting.upsert({
    where: { key: "cors_enabled" },
    update: { value: enabled ? "true" : "false" },
    create: { key: "cors_enabled", value: enabled ? "true" : "false" },
  });
  globalForCors.corsCache = { enabled, expiresAt: Date.now() + 5_000 };
}

export async function handleCorsPreflight(): Promise<NextResponse> {
  const enabled = await isCorsEnabled();
  if (!enabled) {
    return NextResponse.json(
      { success: false, error: "CORS is disabled in Mailhub Settings." },
      { status: 403 }
    );
  }
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

export async function withCors(res: NextResponse): Promise<NextResponse> {
  const enabled = await isCorsEnabled();
  if (enabled) {
    for (const [k, v] of Object.entries(CORS_HEADERS)) {
      res.headers.set(k, v);
    }
  }
  return res;
}
