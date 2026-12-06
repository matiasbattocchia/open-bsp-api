import { NextResponse } from "next/server";
import { processEmailQueue } from "@/lib/queue/worker";
import { runAutoBackupIfDue } from "@/lib/backup-scheduler";

export async function POST(req: Request) {
  const cronSecret = process.env.CRON_SECRET;
  const authHeader = req.headers.get("authorization") || "";
  if (cronSecret && authHeader !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const [result, autoBackup] = await Promise.all([
    processEmailQueue(),
    runAutoBackupIfDue(),
  ]);
  return NextResponse.json({ success: true, ...result, autoBackup });
}

export async function GET(req: Request) {
  return POST(req);
}
