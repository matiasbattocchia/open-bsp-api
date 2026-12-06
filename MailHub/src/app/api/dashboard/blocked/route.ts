import { NextResponse } from "next/server";
import { z } from "zod";
import { requireDashboardSession } from "@/lib/dashboard-guard";
import { prisma } from "@/lib/prisma";
import { isEmailAuthorized } from "@/lib/env";

const blockSchema = z.object({
  email: z.string().email(),
  reason: z.string().max(300).optional(),
});

export async function GET(req: Request) {
  const guard = await requireDashboardSession();
  if (!guard.ok) return guard.response;

  const url = new URL(req.url);
  const search = url.searchParams.get("search")?.trim().toLowerCase() || "";

  const items = await prisma.blockedRecipient.findMany({
    where: search ? { email: { contains: search } } : undefined,
    orderBy: { createdAt: "desc" },
  });

  return NextResponse.json({ blocked: items });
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

  const parsed = blockSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Please enter a valid email address." }, { status: 400 });
  }

  const email = parsed.data.email.trim().toLowerCase();
  if (isEmailAuthorized(email)) {
    return NextResponse.json(
      { error: "Authorized emails in AUTHORIZED_EMAILS cannot be blocked." },
      { status: 403 }
    );
  }
  const item = await prisma.blockedRecipient.upsert({
    where: { email },
    update: { reason: parsed.data.reason?.trim() || null },
    create: {
      email,
      reason: parsed.data.reason?.trim() || null,
    },
  });

  return NextResponse.json({ blocked: item }, { status: 201 });
}

export async function DELETE(req: Request) {
  const guard = await requireDashboardSession(req);
  if (!guard.ok) return guard.response;

  const url = new URL(req.url);
  const id = url.searchParams.get("id");
  const email = url.searchParams.get("email")?.trim().toLowerCase();

  if (!id && !email) {
    return NextResponse.json({ error: "id or email query param required" }, { status: 400 });
  }

  if (id) {
    await prisma.blockedRecipient.delete({ where: { id } }).catch(() => {});
  } else if (email) {
    await prisma.blockedRecipient.delete({ where: { email } }).catch(() => {});
  }

  return NextResponse.json({ success: true });
}
