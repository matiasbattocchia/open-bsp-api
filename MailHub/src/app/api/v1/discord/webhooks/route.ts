import { NextResponse } from "next/server";
import { authenticateApiRequest, buildRateLimitHeaders } from "@/lib/api-auth";
import { prisma } from "@/lib/prisma";

export async function GET(req: Request) {
  const auth = await authenticateApiRequest(req, "discord:status");
  if (!auth.ok || !auth.context) {
    return NextResponse.json(
      { success: false, error: auth.error },
      { status: auth.status || 401, headers: buildRateLimitHeaders(auth.rateLimit) }
    );
  }

  const assignments = await prisma.applicationDiscordWebhook.findMany({
    where: { applicationId: auth.context.application.id },
    include: {
      discordWebhook: {
        select: {
          webhookId: true,
          name: true,
          description: true,
          defaultUsername: true,
          isActive: true,
          totalSent: true,
          lastUsedAt: true,
        },
      },
    },
  });

  return NextResponse.json(
    {
      success: true,
      webhooks: assignments.map((a) => a.discordWebhook),
    },
    { headers: buildRateLimitHeaders(auth.rateLimit) }
  );
}
