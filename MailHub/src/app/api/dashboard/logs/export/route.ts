import { NextResponse } from "next/server";
import { requireDashboardSession } from "@/lib/dashboard-guard";
import { prisma } from "@/lib/prisma";
import { toCsv } from "@/lib/csv";

export async function GET(req: Request) {
  const guard = await requireDashboardSession();
  if (!guard.ok) return guard.response;

  const url = new URL(req.url);
  const format = url.searchParams.get("format") === "json" ? "json" : "csv";
  const status = url.searchParams.get("status") || undefined;
  const search = url.searchParams.get("search")?.trim() || "";

  const where = {
    ...(status ? { status } : {}),
    ...(search
      ? {
          OR: [
            { subject: { contains: search } },
            { toEmails: { contains: search } },
            { fromEmail: { contains: search } },
          ],
        }
      : {}),
  };

  const logs = await prisma.emailLog.findMany({
    where,
    orderBy: { createdAt: "desc" },
    take: 5000,
    select: {
      id: true,
      fromEmail: true,
      toEmails: true,
      subject: true,
      status: true,
      smtpAccepted: true,
      smtpMessageId: true,
      errorMessage: true,
      retryCount: true,
      durationMs: true,
      sentAt: true,
      createdAt: true,
      application: { select: { name: true } },
      smtpAccount: { select: { name: true, senderEmail: true } },
    },
  });

  const normalized = logs.map((l) => ({
    id: l.id,
    to: (JSON.parse(l.toEmails) as string[]).join("; "),
    from: l.fromEmail,
    subject: l.subject,
    application: l.application?.name || "Dashboard Test",
    smtpAccount: l.smtpAccount?.name || "",
    status: l.status,
    smtpAccepted: l.smtpAccepted,
    smtpMessageId: l.smtpMessageId || "",
    errorMessage: l.errorMessage || "",
    retryCount: l.retryCount,
    durationMs: l.durationMs ?? "",
    sentAt: l.sentAt ? l.sentAt.toISOString() : "",
    createdAt: l.createdAt.toISOString(),
  }));

  const dateTag = new Date().toISOString().slice(0, 10);

  if (format === "json") {
    return new NextResponse(JSON.stringify(normalized, null, 2), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="email-logs-${dateTag}.json"`,
      },
    });
  }

  const csv = toCsv(
    [
      "ID",
      "To",
      "From",
      "Subject",
      "Application",
      "SMTP Account",
      "Status",
      "SMTP Accepted",
      "SMTP Message ID",
      "Error",
      "Retries",
      "Duration (ms)",
      "Sent At",
      "Created At",
    ],
    normalized.map((r) => [
      r.id,
      r.to,
      r.from,
      r.subject,
      r.application,
      r.smtpAccount,
      r.status,
      r.smtpAccepted,
      r.smtpMessageId,
      r.errorMessage,
      r.retryCount,
      r.durationMs,
      r.sentAt,
      r.createdAt,
    ])
  );

  return new NextResponse(csv, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="email-logs-${dateTag}.csv"`,
    },
  });
}
