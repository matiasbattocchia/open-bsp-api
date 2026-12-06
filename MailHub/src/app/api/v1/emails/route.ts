import { NextResponse } from "next/server";
import { authenticateApiRequest, recordActivityLog } from "@/lib/api-auth";
import { prisma } from "@/lib/prisma";
import { handleCorsPreflight, withCors } from "@/lib/cors";

export const OPTIONS = handleCorsPreflight;

export async function GET(req: Request) {
  const start = Date.now();
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || null;

  const auth = await authenticateApiRequest(req, "mail:read");
  if (!auth.ok || !auth.context) {
    return NextResponse.json(
      { success: false, error: auth.error },
      { status: auth.status || 401 }
    );
  }

  const url = new URL(req.url);
  const statusFilter = url.searchParams.get("status") || undefined;
  const limit = Math.min(parseInt(url.searchParams.get("limit") || "25", 10) || 25, 100);
  const offset = Math.max(parseInt(url.searchParams.get("offset") || "0", 10) || 0, 0);

  const where = {
    applicationId: auth.context.application.id,
    ...(statusFilter ? { status: statusFilter } : {}),
  };

  const [total, items] = await Promise.all([
    prisma.emailLog.count({ where }),
    prisma.emailLog.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: limit,
      skip: offset,
      select: {
        id: true,
        fromEmail: true,
        toEmails: true,
        subject: true,
        status: true,
        smtpAccepted: true,
        smtpMessageId: true,
        errorMessage: true,
        scheduledAt: true,
        sentAt: true,
        retryCount: true,
        createdAt: true,
      },
    }),
  ]);

  await recordActivityLog({
    applicationId: auth.context.application.id,
    apiKeyId: auth.context.apiKey.id,
    endpoint: "/api/v1/emails",
    method: "GET",
    statusCode: 200,
    durationMs: Date.now() - start,
    ipAddress: ip,
  });

  return withCors(
    NextResponse.json({
      success: true,
      total,
      limit,
      offset,
      emails: items.map((item) => ({
        ...item,
        to: JSON.parse(item.toEmails) as string[],
        toEmails: undefined,
      })),
    })
  );
}
