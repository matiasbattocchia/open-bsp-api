import { NextResponse } from "next/server";
import { requireDashboardSession } from "@/lib/dashboard-guard";
import { prisma } from "@/lib/prisma";
import { toCsv } from "@/lib/csv";

export async function GET(req: Request) {
  const guard = await requireDashboardSession();
  if (!guard.ok) return guard.response;

  const url = new URL(req.url);
  const format = url.searchParams.get("format") === "json" ? "json" : "csv";
  const applicationId = url.searchParams.get("applicationId") || undefined;
  const discordWebhookId = url.searchParams.get("discordWebhookId") || undefined;
  const status = url.searchParams.get("status") || undefined;
  const dateFrom = url.searchParams.get("dateFrom") || undefined;
  const dateTo = url.searchParams.get("dateTo") || undefined;

  const createdAtFilter: { gte?: Date; lte?: Date } = {};
  if (dateFrom) createdAtFilter.gte = new Date(`${dateFrom}T00:00:00.000Z`);
  if (dateTo) createdAtFilter.lte = new Date(`${dateTo}T23:59:59.999Z`);

  const where = {
    ...(applicationId ? { applicationId } : {}),
    ...(discordWebhookId ? { discordWebhookId } : {}),
    ...(status ? { status } : {}),
    ...(dateFrom || dateTo ? { createdAt: createdAtFilter } : {}),
  };

  const logs = await prisma.discordLog.findMany({
    where,
    orderBy: { createdAt: "desc" },
    take: 5000,
    include: {
      application: { select: { name: true } },
      discordWebhook: { select: { webhookId: true, name: true } },
    },
  });

  const normalized = logs.map((l) => ({
    messageId: l.messageId,
    discordMessageId: l.discordMessageId || "",
    application: l.application?.name || "Dashboard Composer",
    webhookName: l.discordWebhook?.name || "",
    webhookId: l.discordWebhook?.webhookId || "",
    username: l.username || "",
    content: l.content || "",
    status: l.status,
    statusCode: l.statusCode ?? "",
    durationMs: l.durationMs ?? "",
    errorMessage: l.errorMessage || "",
    createdAt: l.createdAt.toISOString(),
  }));

  const dateTag = new Date().toISOString().slice(0, 10);

  if (format === "json") {
    return new NextResponse(JSON.stringify(normalized, null, 2), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="discord-logs-${dateTag}.json"`,
      },
    });
  }

  const csv = toCsv(
    [
      "Message ID",
      "Discord Message ID",
      "Application",
      "Webhook Name",
      "Webhook ID",
      "Username",
      "Content",
      "Status",
      "HTTP Status",
      "Duration (ms)",
      "Error",
      "Created At",
    ],
    normalized.map((r) => [
      r.messageId,
      r.discordMessageId,
      r.application,
      r.webhookName,
      r.webhookId,
      r.username,
      r.content,
      r.status,
      r.statusCode,
      r.durationMs,
      r.errorMessage,
      r.createdAt,
    ])
  );

  return new NextResponse(csv, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="discord-logs-${dateTag}.csv"`,
    },
  });
}
