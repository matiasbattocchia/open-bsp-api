import { NextResponse } from "next/server";
import { z } from "zod";
import { requireDashboardSession } from "@/lib/dashboard-guard";
import { prisma } from "@/lib/prisma";
import { encryptSecret } from "@/lib/crypto";
import {
  generateWebhookPublicId,
  maskDiscordWebhookUrl,
  syncDbDiscordWebhooksToEnv,
  validateDiscordWebhookUrl,
} from "@/lib/discord/service";

const createWebhookSchema = z.object({
  name: z.string().min(1).max(100),
  url: z.string().url(),
  description: z.string().max(400).optional(),
  defaultUsername: z.string().max(80).optional(),
  defaultAvatarUrl: z.string().url().or(z.literal("")).optional(),
  isActive: z.boolean().default(true),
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

export async function GET() {
  const guard = await requireDashboardSession();
  if (!guard.ok) return guard.response;

  const webhooks = await prisma.discordWebhook.findMany({
    orderBy: { createdAt: "desc" },
    select: safeWebhookSelect,
  });

  return NextResponse.json({ webhooks });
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

  const parsed = createWebhookSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Validation failed", details: parsed.error.flatten().fieldErrors },
      { status: 400 }
    );
  }

  const urlCheck = validateDiscordWebhookUrl(parsed.data.url);
  if (!urlCheck.valid || !urlCheck.normalizedUrl) {
    return NextResponse.json({ error: urlCheck.error || "Invalid Discord webhook URL" }, { status: 400 });
  }

  const created = await prisma.discordWebhook.create({
    data: {
      webhookId: generateWebhookPublicId(),
      name: parsed.data.name.trim(),
      encryptedUrl: encryptSecret(urlCheck.normalizedUrl),
      urlHint: maskDiscordWebhookUrl(urlCheck.normalizedUrl),
      description: parsed.data.description?.trim() || null,
      defaultUsername: parsed.data.defaultUsername?.trim() || null,
      defaultAvatarUrl: parsed.data.defaultAvatarUrl?.trim() || null,
      isActive: parsed.data.isActive,
    },
    select: safeWebhookSelect,
  });

  await syncDbDiscordWebhooksToEnv();

  return NextResponse.json({ webhook: created }, { status: 201 });
}
