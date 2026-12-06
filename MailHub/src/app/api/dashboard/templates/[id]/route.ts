import { NextResponse } from "next/server";
import { z } from "zod";
import { requireDashboardSession } from "@/lib/dashboard-guard";
import { prisma } from "@/lib/prisma";
import { extractTemplateVariables } from "@/lib/templates/render";

const templateUpdateSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  slug: z
    .string()
    .min(1)
    .max(80)
    .regex(/^[a-z0-9-]+$/)
    .optional(),
  category: z.enum(["verification", "password_reset", "welcome", "notification", "custom"]).optional(),
  description: z.string().max(500).nullable().optional(),
  subject: z.string().min(1).max(500).optional(),
  htmlContent: z.string().min(1).max(500_000).optional(),
  textContent: z.string().max(500_000).nullable().optional(),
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

  const parsed = templateUpdateSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Validation failed", details: parsed.error.flatten().fieldErrors },
      { status: 400 }
    );
  }

  const existing = await prisma.emailTemplate.findUnique({ where: { id } });
  if (!existing) {
    return NextResponse.json({ error: "Template not found" }, { status: 404 });
  }

  const d = parsed.data;
  const subject = d.subject ?? existing.subject;
  const htmlContent = d.htmlContent ?? existing.htmlContent;
  const textContent = d.textContent !== undefined ? d.textContent : existing.textContent;

  const vars = Array.from(
    new Set([
      ...extractTemplateVariables(subject),
      ...extractTemplateVariables(htmlContent),
      ...extractTemplateVariables(textContent || ""),
    ])
  );

  const updated = await prisma.emailTemplate.update({
    where: { id },
    data: {
      ...d,
      variables: JSON.stringify(vars),
    },
  });

  return NextResponse.json({
    template: {
      ...updated,
      variables: vars,
    },
  });
}

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const guard = await requireDashboardSession(req);
  if (!guard.ok) return guard.response;
  const { id } = await params;

  await prisma.emailTemplate.delete({ where: { id } });
  return NextResponse.json({ success: true });
}
