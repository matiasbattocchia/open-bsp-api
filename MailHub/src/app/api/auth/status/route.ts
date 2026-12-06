import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth";
import { ensureBootstrapped } from "@/lib/bootstrap";

export async function GET() {
  await ensureBootstrapped();
  const user = await getSessionUser();

  return NextResponse.json({
    authenticated: Boolean(user),
    user,
  });
}
