import { NextResponse } from "next/server";
import { clearSessionCookie, verifyCsrfOrigin } from "@/lib/auth";

export async function POST(req: Request) {
  if (!verifyCsrfOrigin(req)) {
    return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
  }
  await clearSessionCookie();
  return NextResponse.json({ success: true });
}
