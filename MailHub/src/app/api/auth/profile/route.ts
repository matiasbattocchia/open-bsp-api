import { NextResponse } from "next/server";
import { z } from "zod";
import {
  AUTH_API_BASE,
  clearSessionCookie,
  getSessionToken,
  getSessionUser,
  verifyCsrfOrigin,
} from "@/lib/auth";

export async function GET() {
  const user = await getSessionUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  return NextResponse.json({ profile: user });
}

const updateProfileSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  avatar: z.string().url().or(z.literal("")).nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export async function PUT(req: Request) {
  if (!verifyCsrfOrigin(req)) {
    return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
  }

  const token = await getSessionToken();
  const user = await getSessionUser();
  if (!token || !user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const parsed = updateProfileSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Validation failed", details: parsed.error.flatten().fieldErrors },
      { status: 400 }
    );
  }

  try {
    const upstream = await fetch(`${AUTH_API_BASE}/auth/me`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: parsed.data.name,
        avatar: parsed.data.avatar === "" ? null : parsed.data.avatar,
        metadata: parsed.data.metadata,
      }),
      cache: "no-store",
    });

    if (upstream.status === 401) {
      await clearSessionCookie();
      return NextResponse.json({ error: "Session expired. Please sign in again." }, { status: 401 });
    }

    const data = (await upstream.json().catch(() => ({}))) as {
      success?: boolean;
      profile?: unknown;
      error?: string;
      message?: string;
    };

    if (!upstream.ok) {
      return NextResponse.json(
        { error: data.error || data.message || "Failed to update profile." },
        { status: upstream.status }
      );
    }

    return NextResponse.json({
      success: true,
      profile: data.profile || data,
    });
  } catch {
    return NextResponse.json(
      { error: "Unable to reach authentication service." },
      { status: 502 }
    );
  }
}
