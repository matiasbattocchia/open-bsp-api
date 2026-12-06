import { NextResponse } from "next/server";
import { requireDashboardSession } from "@/lib/dashboard-guard";
import { getDashboardNotifications, markNotificationsRead } from "@/lib/notifications";

export async function GET() {
  const guard = await requireDashboardSession();
  if (!guard.ok) return guard.response;

  const data = await getDashboardNotifications();
  return NextResponse.json(data);
}

export async function POST(req: Request) {
  const guard = await requireDashboardSession(req);
  if (!guard.ok) return guard.response;

  let body: { action?: string } = {};
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  if (body.action === "mark_read") {
    const lastReadAt = await markNotificationsRead();
    return NextResponse.json({ success: true, lastReadAt });
  }

  return NextResponse.json({ error: "Invalid action" }, { status: 400 });
}
