import { NextResponse } from "next/server";
import { requireDashboardSession } from "@/lib/dashboard-guard";
import { prisma } from "@/lib/prisma";
import { ensureBootstrapped } from "@/lib/bootstrap";

export async function GET() {
  const guard = await requireDashboardSession();
  if (!guard.ok) return guard.response;

  await ensureBootstrapped();

  const fourteenDaysAgo = new Date();
  fourteenDaysAgo.setDate(fourteenDaysAgo.getDate() - 13);
  fourteenDaysAgo.setHours(0, 0, 0, 0);

  const [
    totalEmails,
    acceptedEmails,
    failedEmails,
    queuedEmails,
    smtpAccountsCount,
    connectedSmtpCount,
    activeAppsCount,
    totalAppsCount,
    discordWebhooksCount,
    activeDiscordWebhooksCount,
    discordSentCount,
    discordFailedCount,
    recentLogs,
    chartLogs,
  ] = await Promise.all([
    prisma.emailLog.count(),
    prisma.emailLog.count({ where: { status: "accepted" } }),
    prisma.emailLog.count({ where: { status: "failed" } }),
    prisma.emailLog.count({ where: { status: { in: ["queued", "retrying", "processing"] } } }),
    prisma.smtpAccount.count(),
    prisma.smtpAccount.count({ where: { status: "connected", isActive: true } }),
    prisma.application.count({ where: { isActive: true } }),
    prisma.application.count(),
    prisma.discordWebhook.count(),
    prisma.discordWebhook.count({ where: { isActive: true } }),
    prisma.discordLog.count({ where: { status: "sent" } }),
    prisma.discordLog.count({ where: { status: { in: ["failed", "rate_limited"] } } }),
    prisma.emailLog.findMany({
      orderBy: { createdAt: "desc" },
      take: 10,
      include: {
        application: { select: { name: true } },
        smtpAccount: { select: { name: true, senderEmail: true } },
      },
    }),
    prisma.emailLog.findMany({
      where: { createdAt: { gte: fourteenDaysAgo } },
      select: { status: true, createdAt: true },
    }),
  ]);

  // Build 14-day chart buckets
  const buckets = new Map<string, { date: string; accepted: number; failed: number; queued: number }>();
  for (let i = 0; i < 14; i++) {
    const d = new Date(fourteenDaysAgo);
    d.setDate(d.getDate() + i);
    const key = d.toISOString().slice(0, 10);
    buckets.set(key, { date: key, accepted: 0, failed: 0, queued: 0 });
  }

  for (const log of chartLogs) {
    const key = log.createdAt.toISOString().slice(0, 10);
    const bucket = buckets.get(key);
    if (!bucket) continue;
    if (log.status === "accepted") bucket.accepted += 1;
    else if (log.status === "failed") bucket.failed += 1;
    else if (log.status === "queued" || log.status === "retrying") bucket.queued += 1;
  }

  return NextResponse.json({
    stats: {
      totalEmails,
      acceptedEmails,
      failedEmails,
      queuedEmails,
      smtpAccountsCount,
      connectedSmtpCount,
      activeAppsCount,
      totalAppsCount,
      discordWebhooksCount,
      activeDiscordWebhooksCount,
      discordSentCount,
      discordFailedCount,
    },
    chart: Array.from(buckets.values()),
    recentEmails: recentLogs.map((l) => ({
      id: l.id,
      to: JSON.parse(l.toEmails) as string[],
      subject: l.subject,
      status: l.status,
      smtpAccepted: l.smtpAccepted,
      applicationName: l.application?.name || "Dashboard Test",
      smtpName: l.smtpAccount?.name || "Unknown",
      createdAt: l.createdAt,
    })),
  });
}
