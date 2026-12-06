import { NextResponse } from "next/server";
import { authenticateApiRequest, checkDailyAppLimit } from "@/lib/api-auth";
import { resolveSmtpAccountForApp } from "@/lib/smtp/provider";
import { prisma } from "@/lib/prisma";
import { handleCorsPreflight, withCors } from "@/lib/cors";

export const OPTIONS = handleCorsPreflight;

export async function GET(req: Request) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok || !auth.context) {
    return NextResponse.json(
      { success: false, error: auth.error },
      { status: auth.status || 401 }
    );
  }

  const [smtpAccount, dailyLimit, queuedCount] = await Promise.all([
    resolveSmtpAccountForApp(auth.context.application.smtpAccountId),
    checkDailyAppLimit(auth.context.application),
    prisma.emailLog.count({
      where: {
        applicationId: auth.context.application.id,
        status: { in: ["queued", "retrying"] },
      },
    }),
  ]);

  return withCors(
    NextResponse.json({
      success: true,
      status: "operational",
      timestamp: new Date().toISOString(),
      application: {
        id: auth.context.application.id,
        name: auth.context.application.name,
        isActive: auth.context.application.isActive,
        dailyUsage: dailyLimit.usedToday,
        dailyLimit: dailyLimit.limit,
      },
      smtp: smtpAccount
        ? {
          configured: true,
          provider: smtpAccount.provider,
          senderEmail: smtpAccount.senderEmail,
          status: smtpAccount.status,
        }
        : {
          configured: false,
        },
      queue: {
        pendingJobs: queuedCount,
      },
    })
  );
}
