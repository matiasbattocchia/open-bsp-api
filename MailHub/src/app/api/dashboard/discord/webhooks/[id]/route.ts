import { NextResponse } from "next/server";
import { z } from "zod";
import { requireDashboardSession } from "@/lib/dashboard-guard";
import { prisma } from "@/lib/prisma";
import { encryptSecret } from "@/lib/crypto";
import {
  executeDiscordSend,
  generateDiscordMessageId,
  maskDiscordWebhookUrl,
  sendDiscordSchema,
  syncDbDiscordWebhooksToEnv,
  validateDiscordWebhookUrl,
} from "@/lib/discord/service";

const updateWebhookSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  url: z.string().url().optional(),
  description: z.string().max(400).nullable().optional(),
  defaultUsername: z.string().max(80).nullable().optional(),
  defaultAvatarUrl: z.string().url().or(z.literal("")).nullable().optional(),
  isActive: z.boolean().optional(),
});

const safeWebhookSelect = {
  id: true,
  webhookId: true,
  name: true,
  urlHint: true,
  description: true,
  defaultUsername: true,
  defaultAvatarUrl: true,
  isActive: true,
  totalSent: true,
  lastUsedAt: true,
  createdAt: true,
  updatedAt: true,
};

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

  const parsed = updateWebhookSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Validation failed", details: parsed.error.flatten().fieldErrors },
      { status: 400 }
    );
  }

  const d = parsed.data;
  const updateData: Record<string, unknown> = {};
  if (d.name !== undefined) updateData.name = d.name.trim();
  if (d.description !== undefined) updateData.description = d.description?.trim() || null;
  if (d.defaultUsername !== undefined) updateData.defaultUsername = d.defaultUsername?.trim() || null;
  if (d.defaultAvatarUrl !== undefined) updateData.defaultAvatarUrl = d.defaultAvatarUrl?.trim() || null;
  if (d.isActive !== undefined) updateData.isActive = d.isActive;

  if (d.url) {
    const check = validateDiscordWebhookUrl(d.url);
    if (!check.valid || !check.normalizedUrl) {
      return NextResponse.json({ error: check.error || "Invalid Discord webhook URL" }, { status: 400 });
    }
    updateData.encryptedUrl = encryptSecret(check.normalizedUrl);
    updateData.urlHint = maskDiscordWebhookUrl(check.normalizedUrl);
  }

  const updated = await prisma.discordWebhook.update({
    where: { id },
    data: updateData,
    select: safeWebhookSelect,
  });

  await syncDbDiscordWebhooksToEnv();

  return NextResponse.json({ webhook: updated });
}

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const guard = await requireDashboardSession(req);
  if (!guard.ok) return guard.response;
  const { id } = await params;

  await prisma.discordWebhook.delete({ where: { id } });
  await syncDbDiscordWebhooksToEnv();
  return NextResponse.json({ success: true });
}

/**
 * POST /api/dashboard/discord/webhooks/[id]
 * Sends a test or composer message from the dashboard.
 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const guard = await requireDashboardSession(req);
  if (!guard.ok) return guard.response;
  const { id } = await params;

  const webhook = await prisma.discordWebhook.findUnique({ where: { id } });
  if (!webhook) {
    return NextResponse.json({ error: "Discord webhook not found" }, { status: 404 });
  }

  let body: Record<string, unknown> = {};
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }

  const composerSchema = sendDiscordSchema.omit({ webhookId: true });
  const parsed = composerSchema.safeParse(
    Object.keys(body).length > 0
      ? body
      : {
        content: `Test notification from **Mailhub** (${webhook.name})`,
      }
  );

  if (!parsed.success) {
    return NextResponse.json(
      { error: "Validation failed", details: parsed.error.flatten().fieldErrors },
      { status: 400 }
    );
  }

  const messageId = generateDiscordMessageId();
  const res = await executeDiscordSend(webhook, parsed.data);

  await prisma.discordLog.create({
    data: {
      messageId,
      discordMessageId: res.discordMessageId || null,
      discordWebhookId: webhook.id,
      content: parsed.data.content ? parsed.data.content.slice(0, 500) : null,
      username: parsed.data.username || webhook.defaultUsername || null,
      embedsJson: parsed.data.embeds ? JSON.stringify(parsed.data.embeds) : null,
      status: res.ok ? "sent" : res.statusCode === 429 ? "rate_limited" : "failed",
      statusCode: res.statusCode,
      durationMs: res.durationMs,
      errorMessage: res.error || null,
    },
  });

  if (!res.ok) {
    return NextResponse.json(
      { success: false, messageId, error: res.error || "Discord send failed" },
      { status: 400 }
    );
  }

  return NextResponse.json({
    success: true,
    messageId,
    discordMessageId: res.discordMessageId || null,
  });
}
