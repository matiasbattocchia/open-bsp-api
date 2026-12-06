import { NextResponse } from "next/server";
import {
  authenticateApiRequest,
  buildRateLimitHeaders,
  checkDailyDiscordLimit,
} from "@/lib/api-auth";
import { prisma } from "@/lib/prisma";

export async function GET(req: Request) {
  const auth = await authenticateApiRequest(req, "discord:status");
  if (!auth.ok || !auth.context) {
    return NextResponse.json(
      { success: false, error: auth.error },
      { status: auth.status || 401, headers: buildRateLimitHeaders(auth.rateLimit) }
    );
  }

  const [dailyLimit, assignedCount, activeCount] = await Promise.all([
    checkDailyDiscordLimit(auth.context.application),
    prisma.applicationDiscordWebhook.count({
      where: { applicationId: auth.context.application.id },
    }),
    prisma.applicationDiscordWebhook.count({
      where: {
        applicationId: auth.context.application.id,
        discordWebhook: { isActive: true },
      },
    }),
  ]);

  return NextResponse.json(
    {
      success: true,
      status: "operational",
      timestamp: new Date().toISOString(),
      application: {
        id: auth.context.application.id,
        name: auth.context.application.name,
        dailyDiscordUsage: dailyLimit.usedToday,
        dailyDiscordLimit: dailyLimit.limit,
      },
      webhooks: {
        assigned: assignedCount,
        active: activeCount,
      },
    },
    { headers: buildRateLimitHeaders(auth.rateLimit) }
  );
}
