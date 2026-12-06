import { NextResponse } from "next/server";
import { getSessionUser, verifyCsrfOrigin } from "@/lib/auth";

export async function requireDashboardSession(req?: Request) {
  if (req && req.method !== "GET" && req.method !== "HEAD") {
    if (!verifyCsrfOrigin(req)) {
      return {
        ok: false as const,
        response: NextResponse.json({ error: "Invalid origin" }, { status: 403 }),
      };
    }
  }

  const user = await getSessionUser();
  if (!user) {
    return {
      ok: false as const,
      response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    };
  }

  return { ok: true as const, user };
}
