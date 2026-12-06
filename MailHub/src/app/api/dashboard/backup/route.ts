import { NextResponse } from "next/server";
import { requireDashboardSession } from "@/lib/dashboard-guard";
import { generateEncryptedBackup, restoreEncryptedOrPlainBackup } from "@/lib/backup";

export async function GET(req: Request) {
  const guard = await requireDashboardSession();
  if (!guard.ok) return guard.response;

  const url = new URL(req.url);
  const passphrase = url.searchParams.get("passphrase") || undefined;

  const { envelope } = await generateEncryptedBackup(guard.user.email, passphrase);
  const dateTag = new Date().toISOString().slice(0, 10);

  return new NextResponse(JSON.stringify(envelope, null, 2), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="Mailhub-backup-${dateTag}.enc.json"`,
    },
  });
}

export async function POST(req: Request) {
  const guard = await requireDashboardSession(req);
  if (!guard.ok) return guard.response;

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON file" }, { status: 400 });
  }

  const result = await restoreEncryptedOrPlainBackup(raw);
  if (!result.ok) {
    return NextResponse.json(
      { error: result.error || "Failed to restore backup" },
      { status: result.status || 400 }
    );
  }

  return NextResponse.json({
    success: true,
    imported: result.imported,
  });
}
