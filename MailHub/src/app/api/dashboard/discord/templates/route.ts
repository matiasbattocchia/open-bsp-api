import { NextResponse } from "next/server";
import { z } from "zod";
import { requireDashboardSession } from "@/lib/dashboard-guard";
import { prisma } from "@/lib/prisma";

const templateSchema = z.object({
  name: z.string().min(1).max(100),
  description: z.string().max(400).optional(),
  content: z.string().max(2000).optional(),
  username: z.string().max(80).optional(),
  avatarUrl: z.string().url().or(z.literal("")).optional(),
  embedsJson: z.string().optional(),
});

export async function GET() {
  const guard = await requireDashboardSession();
  if (!guard.ok) return guard.response;

  const templates = await prisma.discordTemplate.findMany({
    orderBy: { createdAt: "desc" },
  });

  return NextResponse.json({ templates });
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

  const parsed = templateSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Validation failed" }, { status: 400 });
  }

  const d = parsed.data;
  const created = await prisma.discordTemplate.create({
    data: {
      name: d.name.trim(),
      description: d.description?.trim() || null,
      content: d.content || null,
      username: d.username?.trim() || null,
      avatarUrl: d.avatarUrl?.trim() || null,
      embedsJson: d.embedsJson || null,
    },
  });

  return NextResponse.json({ template: created }, { status: 201 });
}

export async function DELETE(req: Request) {
  const guard = await requireDashboardSession(req);
  if (!guard.ok) return guard.response;

  const id = new URL(req.url).searchParams.get("id");
  if (!id) {
    return NextResponse.json({ error: "id is required" }, { status: 400 });
  }

  await prisma.discordTemplate.delete({ where: { id } }).catch(() => {});
  return NextResponse.json({ success: true });
}
