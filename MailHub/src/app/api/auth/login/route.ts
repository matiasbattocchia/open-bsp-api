import { NextResponse } from "next/server";
import { z } from "zod";
import { AUTH_API_BASE, setSessionTokenCookie, verifyCsrfOrigin } from "@/lib/auth";
import { checkRateLimit } from "@/lib/rate-limit";

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export async function POST(req: Request) {
  if (!verifyCsrfOrigin(req)) {
    return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
  }

  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
  const rl = checkRateLimit(`login:${ip}`, 15, 60_000);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: "Too many login attempts. Please wait a minute." },
      { status: 429 }
    );
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const parsed = loginSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Please enter a valid email and password." }, { status: 400 });
  }

  const email = parsed.data.email.trim().toLowerCase();

  try {
    const upstream = await fetch(`${AUTH_API_BASE}/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": "Mailhub/1.0",
      },
      body: JSON.stringify({
        email,
        password: parsed.data.password,
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });

    const data = (await upstream.json().catch(() => ({}))) as {
      success?: boolean;
      token?: string;
      uid?: string;
      profile?: { name?: string; email?: string; role?: string };
      error?: string;
      message?: string;
    };

    if (!upstream.ok || !data.token) {
      return NextResponse.json(
        { error: data.error || data.message || "Invalid email or password." },
        { status: upstream.status >= 400 ? upstream.status : 401 }
      );
    }

    // Store JWT securely in an HttpOnly cookie
    await setSessionTokenCookie(data.token);

    return NextResponse.json({
      success: true,
      uid: data.uid,
      profile: data.profile,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : "Unknown upstream error";
    console.error("[Mailhub Login] Upstream auth error:", detail);
    return NextResponse.json(
      { error: `Unable to reach authentication service (${detail}).` },
      { status: 502 }
    );
  }
}
