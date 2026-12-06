import { NextResponse } from "next/server";
import { requireDashboardSession } from "@/lib/dashboard-guard";
import { prisma } from "@/lib/prisma";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const guard = await requireDashboardSession();
  if (!guard.ok) return guard.response;
  const { id } = await params;

  const log = await prisma.emailLog.findUnique({
    where: { id },
    include: {
      application: { select: { id: true, name: true } },
      smtpAccount: { select: { id: true, name: true, senderEmail: true } },
      template: { select: { id: true, name: true, slug: true } },
    },
  });

  if (!log) {
    return NextResponse.json({ error: "Email log not found" }, { status: 404 });
  }

  let attachments: Array<{ filename: string; contentType?: string }> = [];
  if (log.attachmentsJson) {
    try {
      const parsed = JSON.parse(log.attachmentsJson) as Array<{
        filename: string;
        contentType?: string;
      }>;
      attachments = parsed.map((a) => ({
        filename: a.filename,
        contentType: a.contentType,
      }));
    } catch {
      attachments = [];
    }
  }

  return NextResponse.json({
    email: {
      id: log.id,
      fromEmail: log.fromEmail,
      fromName: log.fromName,
      to: JSON.parse(log.toEmails) as string[],
      cc: log.ccEmails ? (JSON.parse(log.ccEmails) as string[]) : [],
      bcc: log.bccEmails ? (JSON.parse(log.bccEmails) as string[]) : [],
      replyTo: log.replyTo,
      subject: log.subject,
      htmlContent: log.htmlContent,
      textContent: log.textContent,
      attachments,
      status: log.status,
      smtpAccepted: log.smtpAccepted,
      smtpMessageId: log.smtpMessageId,
      smtpResponse: log.smtpResponse,
      errorMessage: log.errorMessage,
      scheduledAt: log.scheduledAt,
      sentAt: log.sentAt,
      retryCount: log.retryCount,
      maxRetries: log.maxRetries,
      durationMs: log.durationMs,
      createdAt: log.createdAt,
      application: log.application,
      smtpAccount: log.smtpAccount,
      template: log.template,
    },
  });
}
