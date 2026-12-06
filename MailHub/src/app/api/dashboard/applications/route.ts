import { NextResponse } from "next/server";
import { z } from "zod";
import { requireDashboardSession } from "@/lib/dashboard-guard";
import { prisma } from "@/lib/prisma";

const appSchema = z.object({
  name: z.string().min(1).max(100),
  websiteUrl: z.string().url(),
  description: z.string().max(500).optional(),
  smtpAccountId: z.string().nullable().optional(),
  dailyLimit: z.coerce.number().int().min(1).max(100000).default(1000),
  dailyDiscordLimit: z.coerce.number().int().min(1).max(100000).default(1000),
  rateLimitPerMin: z.coerce.number().int().min(1).max(10000).default(60),
  discordWebhookIds: z.array(z.string()).optional(),
  isActive: z.boolean().default(true),
});

export async function GET() {
  const guard = await requireDashboardSession();
  if (!guard.ok) return guard.response;

  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);

  const apps = await prisma.application.findMany({
    orderBy: { createdAt: "desc" },
    include: {
      smtpAccount: {
        select: { id: true, name: true, senderEmail: true, status: true },
      },
      discordWebhooks: {
        include: {
          discordWebhook: { select: { id: true, webhookId: true, name: true, isActive: true } },
        },
      },
      _count: {
        select: { apiKeys: true, emailLogs: true, discordLogs: true },
      },
    },
  });

  const todayCounts = await prisma.emailLog.groupBy({
    by: ["applicationId"],
    where: {
      createdAt: { gte: startOfDay },
      applicationId: { not: null },
    },
    _count: { _all: true },
  });

  const todayMap = new Map<string, number>();
  for (const row of todayCounts) {
    if (row.applicationId) todayMap.set(row.applicationId, row._count._all);
  }

  return NextResponse.json({
    applications: apps.map((a) => ({
      ...a,
      usedToday: todayMap.get(a.id) || 0,
    })),
  });
}

export async function POST(req: Request) {
  const guard = await requireDashboardSession(req);
  if (!guard.ok) return guard.response;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const parsed = appSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Validation failed", details: parsed.error.flatten().fieldErrors },
      { status: 400 }
    );
  }

  const created = await prisma.application.create({
    data: {
      name: parsed.data.name,
      websiteUrl: parsed.data.websiteUrl,
      description: parsed.data.description || null,
      smtpAccountId: parsed.data.smtpAccountId || null,
      dailyLimit: parsed.data.dailyLimit,
      dailyDiscordLimit: parsed.data.dailyDiscordLimit,
      rateLimitPerMin: parsed.data.rateLimitPerMin,
      isActive: parsed.data.isActive,
      ...(parsed.data.discordWebhookIds && parsed.data.discordWebhookIds.length > 0
        ? {
            discordWebhooks: {
              create: parsed.data.discordWebhookIds.map((discordWebhookId) => ({
                discordWebhookId,
              })),
            },
          }
        : {}),
    },
    include: {
      smtpAccount: {
        select: { id: true, name: true, senderEmail: true, status: true },
      },
      discordWebhooks: {
        include: {
          discordWebhook: { select: { id: true, webhookId: true, name: true, isActive: true } },
        },
      },
      _count: { select: { apiKeys: true, emailLogs: true, discordLogs: true } },
    },
  });

  return NextResponse.json({ application: { ...created, usedToday: 0 } }, { status: 201 });
}
