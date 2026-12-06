import { NextResponse } from "next/server";
import { z } from "zod";
import { requireDashboardSession } from "@/lib/dashboard-guard";
import { prisma } from "@/lib/prisma";
import { getAuthorizedEmails, syncAppUrlFromRequest } from "@/lib/env";
import { processEmailQueue } from "@/lib/queue/worker";
import { isCorsEnabled, setCorsEnabled } from "@/lib/cors";
import { isHttpsRequiredAsync, setHttpsRequired } from "@/lib/https";
import {
  getNotificationConfig,
  saveNotificationConfig,
  sendNotificationAlert,
} from "@/lib/notifications";
import {
  getAutoBackupConfig,
  runAutoBackupIfDue,
  saveAutoBackupConfig,
} from "@/lib/backup-scheduler";

export async function GET(req: Request) {
  const guard = await requireDashboardSession();
  if (!guard.ok) return guard.response;

  const appUrl = syncAppUrlFromRequest(req);

  const [pendingJobs, failedJobs, corsEnabled, requireHttps, autoBackup, notifications, discordWebhooks] = await Promise.all([
    prisma.emailLog.count({ where: { status: { in: ["queued", "retrying"] } } }),
    prisma.emailLog.count({ where: { status: "failed" } }),
    isCorsEnabled(),
    isHttpsRequiredAsync(),
    getAutoBackupConfig(),
    getNotificationConfig(),
    prisma.discordWebhook.findMany({
      where: { isActive: true },
      select: { id: true, name: true },
      orderBy: { createdAt: "asc" },
    }),
  ]);

  return NextResponse.json({
    user: guard.user,
    security: {
      appUrl,
      authorizedEmails: getAuthorizedEmails(),
      requireHttps,
      corsEnabled,
      nodeEnv: process.env.NODE_ENV || "development",
      smtpEnvEnabled: process.env.SMTP_ENABLED === "true",
      smtpEnvHost: process.env.SMTP_HOST || "",
      smtpEnvFrom: process.env.SMTP_FROM || "",
    },
    queue: {
      pendingJobs,
      failedJobs,
    },
    autoBackup,
    notifications,
    discordWebhooks,
  });
}

const settingsActionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("process_queue"),
  }),
  z.object({
    action: z.literal("toggle_cors"),
    enabled: z.boolean(),
  }),
  z.object({
    action: z.literal("toggle_https"),
    enabled: z.boolean(),
  }),
  z.object({
    action: z.literal("save_auto_backup"),
    enabled: z.boolean(),
    email: z.string(),
    intervalHours: z.number().int(),
  }),
  z.object({
    action: z.literal("run_auto_backup"),
  }),
  z.object({
    action: z.literal("save_notifications"),
    enabled: z.boolean(),
    discordWebhookId: z.string(),
    email: z.string(),
    onEmailFailure: z.boolean(),
    onQuotaWarning: z.boolean(),
    onBackup: z.boolean(),
  }),
  z.object({
    action: z.literal("test_notification"),
  }),
]);

export async function POST(req: Request) {
  const guard = await requireDashboardSession(req);
  if (!guard.ok) return guard.response;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const parsed = settingsActionSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  }

  if (parsed.data.action === "toggle_cors") {
    await setCorsEnabled(parsed.data.enabled);
    return NextResponse.json({ success: true, corsEnabled: parsed.data.enabled });
  }

  if (parsed.data.action === "toggle_https") {
    await setHttpsRequired(parsed.data.enabled);
    return NextResponse.json({ success: true, requireHttps: parsed.data.enabled });
  }

  if (parsed.data.action === "save_auto_backup") {
    const email = parsed.data.email.trim();
    if (parsed.data.enabled && !z.string().email().safeParse(email).success) {
      return NextResponse.json(
        { error: "Please enter a valid destination email address." },
        { status: 400 }
      );
    }
    const autoBackup = await saveAutoBackupConfig({
      enabled: parsed.data.enabled,
      email,
      intervalHours: parsed.data.intervalHours,
    });
    return NextResponse.json({ success: true, autoBackup });
  }

  if (parsed.data.action === "run_auto_backup") {
    const result = await runAutoBackupIfDue(true);
    if (!result.sent) {
      return NextResponse.json(
        { error: result.error || "Failed to send automated backup" },
        { status: 400 }
      );
    }
    return NextResponse.json({ success: true, ...result });
  }

  if (parsed.data.action === "save_notifications") {
    const email = parsed.data.email.trim();
    if (email && !z.string().email().safeParse(email).success) {
      return NextResponse.json(
        { error: "Please enter a valid alert email address." },
        { status: 400 }
      );
    }
    const notifications = await saveNotificationConfig({
      enabled: parsed.data.enabled,
      discordWebhookId: parsed.data.discordWebhookId,
      email,
      onEmailFailure: parsed.data.onEmailFailure,
      onQuotaWarning: parsed.data.onQuotaWarning,
      onBackup: parsed.data.onBackup,
    });
    return NextResponse.json({ success: true, notifications });
  }

  if (parsed.data.action === "test_notification") {
    const result = await sendNotificationAlert(
      {
        kind: "test",
        title: "Mailhub Test Notification",
        message: "This is a test alert from Mailhub Dashboard Settings.",
        severity: "info",
      },
      true
    );
    if (!result.sentDiscord && !result.sentEmail) {
      return NextResponse.json(
        { error: result.error || "Configure a Discord webhook or alert email first." },
        { status: 400 }
      );
    }
    return NextResponse.json({ success: true, ...result });
  }

  const result = await processEmailQueue();
  return NextResponse.json({ success: true, ...result });
}
