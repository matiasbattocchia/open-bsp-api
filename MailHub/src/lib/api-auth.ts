import { prisma } from "@/lib/prisma";
import { hashApiKey } from "@/lib/crypto";
import { checkRateLimit } from "@/lib/rate-limit";
import { checkHttpsRequestAsync } from "@/lib/https";
import type { ApiKey, Application } from "@prisma/client";

export type ApiPermission =
  | "mail:send"
  | "mail:read"
  | "templates:read"
  | "discord:send"
  | "discord:status";

export interface AuthenticatedApiContext {
  apiKey: ApiKey;
  application: Application;
  permissions: string[];
}

export interface RateLimitInfo {
  limit: number;
  remaining: number;
  resetAt: number;
}

export interface ApiAuthResult {
  ok: boolean;
  status?: number;
  error?: string;
  context?: AuthenticatedApiContext;
  rateLimit?: RateLimitInfo;
}

export function buildRateLimitHeaders(rl?: RateLimitInfo): Record<string, string> {
  if (!rl) return {};
  const headers: Record<string, string> = {
    "X-RateLimit-Limit": String(rl.limit),
    "X-RateLimit-Remaining": String(rl.remaining),
    "X-RateLimit-Reset": String(Math.ceil(rl.resetAt / 1000)),
  };
  if (rl.remaining === 0) {
    headers["Retry-After"] = String(Math.max(1, Math.ceil((rl.resetAt - Date.now()) / 1000)));
  }
  return headers;
}

export async function authenticateApiRequest(
  req: Request,
  requiredPermission?: ApiPermission
): Promise<ApiAuthResult> {
  if (!(await checkHttpsRequestAsync(req))) {
    return {
      ok: false,
      status: 403,
      error: "HTTPS is required in production.",
    };
  }

  const authHeader = req.headers.get("authorization") || "";
  if (!authHeader.startsWith("Bearer ")) {
    return {
      ok: false,
      status: 401,
      error: "Missing or invalid Authorization header. Expected: Bearer YOUR_API_KEY",
    };
  }

  const rawKey = authHeader.slice(7).trim();
  if (!rawKey || !rawKey.startsWith("mk_")) {
    return {
      ok: false,
      status: 401,
      error: "Invalid API key format.",
    };
  }

  const keyHash = hashApiKey(rawKey);
  const apiKey = await prisma.apiKey.findUnique({
    where: { keyHash },
    include: { application: true },
  });

  if (!apiKey) {
    return { ok: false, status: 401, error: "Invalid API key." };
  }

  if (apiKey.revokedAt) {
    return { ok: false, status: 401, error: "This API key has been revoked." };
  }

  if (apiKey.expiresAt && apiKey.expiresAt <= new Date()) {
    return { ok: false, status: 401, error: "This API key has expired." };
  }

  if (!apiKey.application.isActive) {
    return {
      ok: false,
      status: 403,
      error: "The application associated with this API key is disabled.",
    };
  }

  // Per-application configurable rate limit (requests per minute)
  const appRateLimit = apiKey.application.rateLimitPerMin || 60;
  const rl = checkRateLimit(`app:${apiKey.application.id}`, appRateLimit, 60_000);
  const rateLimit: RateLimitInfo = {
    limit: appRateLimit,
    remaining: rl.remaining,
    resetAt: rl.resetAt,
  };
  if (!rl.allowed) {
    return {
      ok: false,
      status: 429,
      error: `Rate limit exceeded. Maximum ${appRateLimit} requests per minute for "${apiKey.application.name}".`,
      rateLimit,
    };
  }

  let permissions: string[] = [];
  try {
    permissions = JSON.parse(apiKey.permissions) as string[];
  } catch {
    permissions = [];
  }

  if (requiredPermission && !permissions.includes(requiredPermission)) {
    return {
      ok: false,
      status: 403,
      error: `Missing required permission: ${requiredPermission}`,
    };
  }

  // Update lastUsedAt asynchronously without blocking request
  prisma.apiKey
    .update({
      where: { id: apiKey.id },
      data: { lastUsedAt: new Date() },
    })
    .catch(() => {});

  return {
    ok: true,
    rateLimit,
    context: {
      apiKey,
      application: apiKey.application,
      permissions,
    },
  };
}

export async function checkDailyAppLimit(application: Application): Promise<{
  allowed: boolean;
  usedToday: number;
  limit: number;
}> {
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);

  const usedToday = await prisma.emailLog.count({
    where: {
      applicationId: application.id,
      createdAt: { gte: startOfDay },
      status: { not: "cancelled" },
    },
  });

  return {
    allowed: usedToday < application.dailyLimit,
    usedToday,
    limit: application.dailyLimit,
  };
}

export async function checkDailyDiscordLimit(application: Application): Promise<{
  allowed: boolean;
  usedToday: number;
  limit: number;
}> {
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);

  const usedToday = await prisma.discordLog.count({
    where: {
      applicationId: application.id,
      createdAt: { gte: startOfDay },
      status: "sent",
    },
  });

  const limit = application.dailyDiscordLimit || 1000;
  return {
    allowed: usedToday < limit,
    usedToday,
    limit,
  };
}

export async function recordActivityLog(params: {
  applicationId?: string | null;
  apiKeyId?: string | null;
  endpoint: string;
  method: string;
  statusCode: number;
  durationMs: number;
  ipAddress?: string | null;
  errorMessage?: string | null;
  emailLogId?: string | null;
}): Promise<void> {
  try {
    await prisma.activityLog.create({
      data: {
        applicationId: params.applicationId ?? null,
        apiKeyId: params.apiKeyId ?? null,
        endpoint: params.endpoint,
        method: params.method,
        statusCode: params.statusCode,
        durationMs: params.durationMs,
        ipAddress: params.ipAddress ?? null,
        errorMessage: params.errorMessage ?? null,
        emailLogId: params.emailLogId ?? null,
      },
    });
  } catch {
    // Do not fail request if activity logging fails
  }
}
