import { NextResponse } from "next/server";
import { z } from "zod";
import { requireDashboardSession } from "@/lib/dashboard-guard";
import { prisma } from "@/lib/prisma";
import { executeDiscordSend, generateDiscordMessageId } from "@/lib/discord/service";

export async function GET(req: Request) {
  const guard = await requireDashboardSession();
  if (!guard.ok) return guard.response;

  const url = new URL(req.url);
  const applicationId = url.searchParams.get("applicationId") || undefined;
  const discordWebhookId = url.searchParams.get("discordWebhookId") || undefined;
  const status = url.searchParams.get("status") || undefined;
  const dateFrom = url.searchParams.get("dateFrom") || undefined;
  const dateTo = url.searchParams.get("dateTo") || undefined;
  const page = Math.max(parseInt(url.searchParams.get("page") || "1", 10) || 1, 1);
  const pageSize = 20;

  const createdAtFilter: { gte?: Date; lte?: Date } = {};
  if (dateFrom) createdAtFilter.gte = new Date(`${dateFrom}T00:00:00.000Z`);
  if (dateTo) createdAtFilter.lte = new Date(`${dateTo}T23:59:59.999Z`);

  const where = {
    ...(applicationId ? { applicationId } : {}),
    ...(discordWebhookId ? { discordWebhookId } : {}),
    ...(status ? { status } : {}),
    ...(dateFrom || dateTo ? { createdAt: createdAtFilter } : {}),
  };

  const [total, logs] = await Promise.all([
    prisma.discordLog.count({ where }),
    prisma.discordLog.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: pageSize,
      skip: (page - 1) * pageSize,
      include: {
        application: { select: { id: true, name: true } },
        discordWebhook: { select: { id: true, webhookId: true, name: true } },
      },
    }),
  ]);

  return NextResponse.json({
    total,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
    logs,
  });
}

const resendSchema = z.object({
  id: z.string().min(1),
});

export async function POST(req: Request) {
  const guard = await requireDashboardSession(req);
  if (!guard.ok) return guard.response;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const parsed = resendSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Log ID is required" }, { status: 400 });
  }

  const orig = await prisma.discordLog.findUnique({
    where: { id: parsed.data.id },
    include: { discordWebhook: true },
  });

  if (!orig || !orig.discordWebhook) {
    return NextResponse.json(
      { error: "Original Discord log or webhook no longer exists" },
      { status: 404 }
    );
  }

  if (!orig.discordWebhook.isActive) {
    return NextResponse.json(
      { error: `Webhook "${orig.discordWebhook.name}" is disabled` },
      { status: 403 }
    );
  }

  const embeds = orig.embedsJson ? JSON.parse(orig.embedsJson) : undefined;
  const messageId = generateDiscordMessageId();
  const res = await executeDiscordSend(orig.discordWebhook, {
    content: orig.content || undefined,
    username: orig.username || undefined,
    embeds,
  });

  await prisma.discordLog.create({
    data: {
      messageId,
      discordMessageId: res.discordMessageId || null,
      applicationId: orig.applicationId,
      apiKeyId: orig.apiKeyId,
      discordWebhookId: orig.discordWebhookId,
      content: orig.content,
      username: orig.username,
      embedsJson: orig.embedsJson,
      status: res.ok ? "sent" : res.statusCode === 429 ? "rate_limited" : "failed",
      statusCode: res.statusCode,
      durationMs: res.durationMs,
      errorMessage: res.error || null,
    },
  });

  if (!res.ok) {
    return NextResponse.json(
      { success: false, messageId, error: res.error || "Resend failed" },
      { status: 502 }
    );
  }

  return NextResponse.json({ success: true, messageId });
}
