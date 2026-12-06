import { NextResponse } from "next/server";
import { z } from "zod";
import { requireDashboardSession } from "@/lib/dashboard-guard";
import { prisma } from "@/lib/prisma";
import { generateApiKey } from "@/lib/crypto";

const keyActionSchema = z.object({
  action: z.enum(["revoke", "regenerate"]),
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

  const parsed = keyActionSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  }

  if (parsed.data.action === "revoke") {
    const updated = await prisma.apiKey.update({
      where: { id },
      data: { revokedAt: new Date() },
      select: {
        id: true,
        revokedAt: true,
      },
    });
    return NextResponse.json({ key: updated });
  }

  // Regenerate: revoke old key and create a fresh key with same metadata
  const existing = await prisma.apiKey.findUnique({ where: { id } });
  if (!existing) {
    return NextResponse.json({ error: "API key not found" }, { status: 404 });
  }

  const { rawKey, keyHash, keyPrefix, last4 } = generateApiKey();
  const [, newKey] = await prisma.$transaction([
    prisma.apiKey.update({
      where: { id },
      data: { revokedAt: new Date() },
    }),
    prisma.apiKey.create({
      data: {
        applicationId: existing.applicationId,
        name: existing.name,
        keyHash,
        keyPrefix,
        last4,
        permissions: existing.permissions,
        expiresAt: existing.expiresAt,
      },
      select: {
        id: true,
        applicationId: true,
        name: true,
        keyPrefix: true,
        last4: true,
        permissions: true,
        expiresAt: true,
        lastUsedAt: true,
        revokedAt: true,
        createdAt: true,
        application: { select: { id: true, name: true, isActive: true } },
      },
    }),
  ]);

  return NextResponse.json({
    key: {
      ...newKey,
      permissions: JSON.parse(newKey.permissions) as string[],
    },
    rawKey,
  });
}

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const guard = await requireDashboardSession(req);
  if (!guard.ok) return guard.response;
  const { id } = await params;

  await prisma.apiKey.delete({ where: { id } });
  return NextResponse.json({ success: true });
}
