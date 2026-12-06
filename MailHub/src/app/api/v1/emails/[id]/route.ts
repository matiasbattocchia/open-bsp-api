import { NextResponse } from "next/server";
import { authenticateApiRequest, recordActivityLog } from "@/lib/api-auth";
import { prisma } from "@/lib/prisma";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const start = Date.now();
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || null;
  const { id } = await params;

  const auth = await authenticateApiRequest(req, "mail:read");
  if (!auth.ok || !auth.context) {
    return NextResponse.json(
      { success: false, error: auth.error },
      { status: auth.status || 401 }
    );
  }

  const email = await prisma.emailLog.findFirst({
    where: {
      id,
      applicationId: auth.context.application.id,
    },
    select: {
      id: true,
      fromEmail: true,
      fromName: true,
      toEmails: true,
      ccEmails: true,
      bccEmails: true,
      replyTo: true,
      subject: true,
      status: true,
      smtpAccepted: true,
      smtpMessageId: true,
      smtpResponse: true,
      errorMessage: true,
      scheduledAt: true,
      sentAt: true,
      retryCount: true,
      maxRetries: true,
      nextRetryAt: true,
      durationMs: true,
      createdAt: true,
    },
  });

  if (!email) {
    return NextResponse.json(
      { success: false, error: "Email not found." },
      { status: 404 }
    );
  }

  await recordActivityLog({
    applicationId: auth.context.application.id,
    apiKeyId: auth.context.apiKey.id,
    endpoint: `/api/v1/emails/${id}`,
    method: "GET",
    statusCode: 200,
    durationMs: Date.now() - start,
    ipAddress: ip,
  });

  return NextResponse.json({
    success: true,
    email: {
      ...email,
      to: JSON.parse(email.toEmails) as string[],
      cc: email.ccEmails ? (JSON.parse(email.ccEmails) as string[]) : [],
      bcc: email.bccEmails ? (JSON.parse(email.bccEmails) as string[]) : [],
      toEmails: undefined,
      ccEmails: undefined,
      bccEmails: undefined,
    },
  });
}

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const auth = await authenticateApiRequest(req, "mail:send");
  if (!auth.ok || !auth.context) {
    return NextResponse.json(
      { success: false, error: auth.error },
      { status: auth.status || 401 }
    );
  }

  const updated = await prisma.emailLog.updateMany({
    where: {
      id,
      applicationId: auth.context.application.id,
      status: { in: ["queued", "retrying"] },
    },
    data: { status: "cancelled", lockedAt: null },
  });

  if (updated.count === 0) {
    return NextResponse.json(
      { success: false, error: "Queued/retrying email not found or already processed." },
      { status: 404 }
    );
  }

  return NextResponse.json({ success: true, id, status: "cancelled" });
}
