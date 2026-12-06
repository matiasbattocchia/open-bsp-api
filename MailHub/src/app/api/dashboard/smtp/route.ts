import { NextResponse } from "next/server";
import { z } from "zod";
import { requireDashboardSession } from "@/lib/dashboard-guard";
import { prisma } from "@/lib/prisma";
import { encryptSecret } from "@/lib/crypto";
import { ensureBootstrapped } from "@/lib/bootstrap";
import { getSmtpDailyUsageMap, syncDbSmtpAccountsToEnv, syncEnvSmtpAccount } from "@/lib/smtp/provider";

const smtpCreateSchema = z.object({
  name: z.string().min(1).max(100),
  provider: z.enum(["gmail", "google_workspace", "outlook", "custom"]),
  email: z.string().email(),
  host: z.string().min(1).max(255),
  port: z.coerce.number().int().min(1).max(65535),
  username: z.string().min(1).max(255),
  password: z.string().min(1).max(500),
  senderName: z.string().min(1).max(120),
  senderEmail: z.string().email(),
  secure: z.boolean().default(false),
  requireTls: z.boolean().default(true),
  isDefault: z.boolean().default(false),
  dailyLimit: z.coerce.number().int().min(1).max(100000).default(480),
  fallbackAccountId: z.string().nullable().optional(),
});

const safeSmtpSelect = {
  id: true,
  name: true,
  provider: true,
  email: true,
  host: true,
  port: true,
  username: true,
  senderName: true,
  senderEmail: true,
  secure: true,
  requireTls: true,
  isDefault: true,
  isActive: true,
  isFromEnv: true,
  status: true,
  lastTestedAt: true,
  lastError: true,
  dailyLimit: true,
  fallbackAccountId: true,
  createdAt: true,
  updatedAt: true,
};

export async function GET() {
  const guard = await requireDashboardSession();
  if (!guard.ok) return guard.response;

  await ensureBootstrapped();

  let [accounts, usageMap] = await Promise.all([
    prisma.smtpAccount.findMany({
      orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }],
      select: safeSmtpSelect,
    }),
    getSmtpDailyUsageMap(),
  ]);

  if (accounts.length === 0 && process.env.SMTP_ENABLED === "true") {
    await syncEnvSmtpAccount();
    accounts = await prisma.smtpAccount.findMany({
      orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }],
      select: safeSmtpSelect,
    });
  }

  return NextResponse.json({
    accounts: accounts.map((a) => ({
      ...a,
      usedToday: usageMap.get(a.id) || 0,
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

  const parsed = smtpCreateSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Validation failed", details: parsed.error.flatten().fieldErrors },
      { status: 400 }
    );
  }

  const data = parsed.data;
  const existingCount = await prisma.smtpAccount.count();
  const shouldBeDefault = data.isDefault || existingCount === 0;

  if (shouldBeDefault) {
    await prisma.smtpAccount.updateMany({
      where: { isDefault: true },
      data: { isDefault: false },
    });
  }

  const created = await prisma.smtpAccount.create({
    data: {
      name: data.name,
      provider: data.provider,
      email: data.email,
      host: data.host,
      port: data.port,
      username: data.username,
      encryptedPassword: encryptSecret(data.password),
      senderName: data.senderName,
      senderEmail: data.senderEmail,
      secure: data.secure,
      requireTls: data.requireTls,
      isDefault: shouldBeDefault,
      dailyLimit: data.dailyLimit,
      fallbackAccountId: data.fallbackAccountId || null,
    },
    select: safeSmtpSelect,
  });

  await syncDbSmtpAccountsToEnv();

  return NextResponse.json({ account: { ...created, usedToday: 0 } }, { status: 201 });
}
