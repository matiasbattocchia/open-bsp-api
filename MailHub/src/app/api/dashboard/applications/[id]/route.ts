import { NextResponse } from "next/server";
import { z } from "zod";
import { requireDashboardSession } from "@/lib/dashboard-guard";
import { prisma } from "@/lib/prisma";

const appUpdateSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  websiteUrl: z.string().url().optional(),
  description: z.string().max(500).nullable().optional(),
  smtpAccountId: z.string().nullable().optional(),
  dailyLimit: z.coerce.number().int().min(1).max(100000).optional(),
  dailyDiscordLimit: z.coerce.number().int().min(1).max(100000).optional(),
  rateLimitPerMin: z.coerce.number().int().min(1).max(10000).optional(),
  discordWebhookIds: z.array(z.string()).optional(),
  isActive: z.boolean().optional(),
});

export async function PATCH(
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

  const parsed = appUpdateSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Validation failed", details: parsed.error.flatten().fieldErrors },
      { status: 400 }
    );
  }

  const { discordWebhookIds, ...restData } = parsed.data;

  const updated = await prisma.application.update({
    where: { id },
    data: {
      ...restData,
      ...(discordWebhookIds !== undefined
        ? {
            discordWebhooks: {
              deleteMany: {},
              create: discordWebhookIds.map((discordWebhookId) => ({ discordWebhookId })),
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

  return NextResponse.json({ application: updated });
}

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const guard = await requireDashboardSession(req);
  if (!guard.ok) return guard.response;
  const { id } = await params;

  await prisma.application.delete({ where: { id } });
  return NextResponse.json({ success: true });
}
