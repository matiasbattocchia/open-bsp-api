import { NextResponse } from "next/server";
import { authenticateApiRequest } from "@/lib/api-auth";
import { prisma } from "@/lib/prisma";

export async function GET(req: Request) {
  const auth = await authenticateApiRequest(req, "templates:read");
  if (!auth.ok || !auth.context) {
    return NextResponse.json(
      { success: false, error: auth.error },
      { status: auth.status || 401 }
    );
  }

  const templates = await prisma.emailTemplate.findMany({
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      name: true,
      slug: true,
      category: true,
      description: true,
      subject: true,
      variables: true,
      updatedAt: true,
    },
  });

  return NextResponse.json({
    success: true,
    templates: templates.map((t) => ({
      ...t,
      variables: JSON.parse(t.variables) as string[],
    })),
  });
}
