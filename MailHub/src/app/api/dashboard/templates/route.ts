import { NextResponse } from "next/server";
import { z } from "zod";
import { requireDashboardSession } from "@/lib/dashboard-guard";
import { prisma } from "@/lib/prisma";
import { extractTemplateVariables, seedDefaultTemplates } from "@/lib/templates/render";

const templateSchema = z.object({
  name: z.string().min(1).max(100),
  slug: z
    .string()
    .min(1)
    .max(80)
    .regex(/^[a-z0-9-]+$/, "Slug must contain lowercase letters, numbers, and hyphens only"),
  category: z.enum(["verification", "password_reset", "welcome", "notification", "custom"]).default("custom"),
  description: z.string().max(500).optional(),
  subject: z.string().min(1).max(500),
  htmlContent: z.string().min(1).max(500_000),
  textContent: z.string().max(500_000).optional(),
});

export async function GET() {
  const guard = await requireDashboardSession();
  if (!guard.ok) return guard.response;

  await seedDefaultTemplates();

  const templates = await prisma.emailTemplate.findMany({
    orderBy: { createdAt: "desc" },
  });

  return NextResponse.json({
    templates: templates.map((t) => ({
      ...t,
      variables: JSON.parse(t.variables) as string[],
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

  const parsed = templateSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Validation failed", details: parsed.error.flatten().fieldErrors },
      { status: 400 }
    );
  }

  const d = parsed.data;
  const vars = Array.from(
    new Set([
      ...extractTemplateVariables(d.subject),
      ...extractTemplateVariables(d.htmlContent),
      ...extractTemplateVariables(d.textContent || ""),
    ])
  );

  try {
    const created = await prisma.emailTemplate.create({
      data: {
        name: d.name,
        slug: d.slug,
        category: d.category,
        description: d.description || null,
        subject: d.subject,
        htmlContent: d.htmlContent,
        textContent: d.textContent || null,
        variables: JSON.stringify(vars),
      },
    });

    return NextResponse.json(
      {
        template: {
          ...created,
          variables: vars,
        },
      },
      { status: 201 }
    );
  } catch {
    return NextResponse.json(
      { error: "A template with this slug already exists." },
      { status: 409 }
    );
  }
}
