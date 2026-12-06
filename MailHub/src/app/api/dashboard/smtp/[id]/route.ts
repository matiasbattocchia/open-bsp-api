import { NextResponse } from "next/server";
import { z } from "zod";
import { requireDashboardSession } from "@/lib/dashboard-guard";
import { prisma } from "@/lib/prisma";
import { encryptSecret } from "@/lib/crypto";
import { syncDbSmtpAccountsToEnv } from "@/lib/smtp/provider";

const smtpUpdateSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  provider: z.enum(["gmail", "google_workspace", "outlook", "custom"]).optional(),
  email: z.string().email().optional(),
  host: z.string().min(1).max(255).optional(),
  port: z.coerce.number().int().min(1).max(65535).optional(),
  username: z.string().min(1).max(255).optional(),
  password: z.string().min(1).max(500).optional(),
  senderName: z.string().min(1).max(120).optional(),
  senderEmail: z.string().email().optional(),
  secure: z.boolean().optional(),
  requireTls: z.boolean().optional(),
  isDefault: z.boolean().optional(),
  isActive: z.boolean().optional(),
  dailyLimit: z.coerce.number().int().min(1).max(100000).optional(),
  fallbackAccountId: z.string().nullable().optional(),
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

  const parsed = smtpUpdateSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Validation failed", details: parsed.error.flatten().fieldErrors },
      { status: 400 }
    );
  }

  const data = parsed.data;
  if (data.isDefault) {
    await prisma.smtpAccount.updateMany({
      where: { isDefault: true, id: { not: id } },
      data: { isDefault: false },
    });
  }

  const updateData: Record<string, unknown> = { ...data };
  if (data.password) {
    updateData.encryptedPassword = encryptSecret(data.password);
    delete updateData.password;
  }

  const updated = await prisma.smtpAccount.update({
    where: { id },
    data: updateData,
    select: {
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
    },
  });

  await syncDbSmtpAccountsToEnv();

  return NextResponse.json({ account: updated });
}

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const guard = await requireDashboardSession(req);
  if (!guard.ok) return guard.response;
  const { id } = await params;

  await prisma.smtpAccount.delete({ where: { id } });
  await syncDbSmtpAccountsToEnv();
  return NextResponse.json({ success: true });
}
