import { NextResponse } from "next/server";
import { z } from "zod";
import { requireDashboardSession } from "@/lib/dashboard-guard";
import { prisma } from "@/lib/prisma";
import { sendViaSmtp, testSmtpConnection } from "@/lib/smtp/provider";

const testActionSchema = z.object({
  action: z.enum(["verify", "send_test"]),
  to: z.string().email().optional(),
});

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const guard = await requireDashboardSession(req);
  if (!guard.ok) return guard.response;
  const { id } = await params;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const parsed = testActionSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  }

  if (parsed.data.action === "verify") {
    const res = await testSmtpConnection(id);
    return NextResponse.json(res, { status: res.success ? 200 : 400 });
  }

  const recipient = parsed.data.to;
  if (!recipient) {
    return NextResponse.json({ error: "Recipient email is required" }, { status: 400 });
  }

  const account = await prisma.smtpAccount.findUnique({ where: { id } });
  if (!account) {
    return NextResponse.json({ error: "SMTP account not found" }, { status: 404 });
  }

  const start = Date.now();
  const result = await sendViaSmtp(account, {
    to: [recipient],
    subject: `Mailhub Test Email from ${account.name}`,
    html: `<div style="font-family: sans-serif; padding: 20px;"><h2>Mailhub SMTP Test</h2><p>This test email was sent through <strong>${account.name}</strong> (${account.host}:${account.port}).</p><p>Timestamp: ${new Date().toISOString()}</p></div>`,
    text: `Mailhub SMTP Test\n\nThis test email was sent through ${account.name} (${account.host}:${account.port}).\nTimestamp: ${new Date().toISOString()}`,
  });
  const durationMs = Date.now() - start;

  await prisma.emailLog.create({
    data: {
      smtpAccountId: account.id,
      fromEmail: account.senderEmail,
      fromName: account.senderName,
      toEmails: JSON.stringify([recipient]),
      subject: `Mailhub Test Email from ${account.name}`,
      status: result.accepted ? "accepted" : "failed",
      smtpAccepted: result.accepted,
      smtpMessageId: result.messageId || null,
      smtpResponse: result.response || null,
      errorMessage: result.error || null,
      sentAt: result.accepted ? new Date() : null,
      durationMs,
    },
  });

  if (!result.accepted) {
    return NextResponse.json(
      { success: false, error: result.error || "Failed to send test email" },
      { status: 400 }
    );
  }

  return NextResponse.json({
    success: true,
    messageId: result.messageId,
    response: result.response,
  });
}
