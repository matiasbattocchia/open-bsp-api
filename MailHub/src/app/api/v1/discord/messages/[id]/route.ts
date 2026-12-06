import { NextResponse } from "next/server";
import { authenticateApiRequest, buildRateLimitHeaders } from "@/lib/api-auth";
import { prisma } from "@/lib/prisma";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const auth = await authenticateApiRequest(req, "discord:status");
  if (!auth.ok || !auth.context) {
    return NextResponse.json(
      { success: false, error: auth.error },
      { status: auth.status || 401, headers: buildRateLimitHeaders(auth.rateLimit) }
    );
  }

  const log = await prisma.discordLog.findFirst({
    where: {
      applicationId: auth.context.application.id,
      OR: [{ messageId: id }, { id }],
    },
    select: {
      messageId: true,
      discordMessageId: true,
      status: true,
      statusCode: true,
      durationMs: true,
      errorMessage: true,
      createdAt: true,
      discordWebhook: {
        select: {
          webhookId: true,
          name: true,
        },
      },
    },
  });

  if (!log) {
    return NextResponse.json(
      { success: false, error: "Discord message not found." },
      { status: 404, headers: buildRateLimitHeaders(auth.rateLimit) }
    );
  }

  return NextResponse.json(
    {
      success: true,
      message: log,
    },
    { headers: buildRateLimitHeaders(auth.rateLimit) }
  );
}
