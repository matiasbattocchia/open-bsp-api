import { NextResponse } from "next/server";
import { z } from "zod";
import { requireDashboardSession } from "@/lib/dashboard-guard";
import { prisma } from "@/lib/prisma";
import { generateApiKey } from "@/lib/crypto";

const createKeySchema = z.object({
  applicationId: z.string().min(1),
  name: z.string().min(1).max(80),
  permissions: z
    .array(z.enum(["mail:send", "mail:read", "templates:read", "discord:send", "discord:status"]))
    .min(1)
    .default(["mail:send", "mail:read", "templates:read"]),
  expiresAt: z.string().datetime().nullable().optional(),
});

export async function GET() {
  const guard = await requireDashboardSession();
  if (!guard.ok) return guard.response;

  const keys = await prisma.apiKey.findMany({
    orderBy: { createdAt: "desc" },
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
      application: {
        select: { id: true, name: true, isActive: true },
      },
    },
  });

  return NextResponse.json({
    keys: keys.map((k) => ({
      ...k,
      permissions: JSON.parse(k.permissions) as string[],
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

  const parsed = createKeySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Validation failed", details: parsed.error.flatten().fieldErrors },
      { status: 400 }
    );
  }

  const app = await prisma.application.findUnique({
    where: { id: parsed.data.applicationId },
  });
  if (!app) {
    return NextResponse.json({ error: "Application not found" }, { status: 404 });
  }

  const { rawKey, keyHash, keyPrefix, last4 } = generateApiKey();

  const created = await prisma.apiKey.create({
    data: {
      applicationId: app.id,
      name: parsed.data.name,
      keyHash,
      keyPrefix,
      last4,
      permissions: JSON.stringify(parsed.data.permissions),
      expiresAt: parsed.data.expiresAt ? new Date(parsed.data.expiresAt) : null,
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
  });

  return NextResponse.json(
    {
      key: {
        ...created,
        permissions: JSON.parse(created.permissions) as string[],
      },
      rawKey, // Shown only once!
    },
    { status: 201 }
  );
}
