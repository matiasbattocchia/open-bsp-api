import { prisma } from "@/lib/prisma";
import { decryptSecret } from "@/lib/crypto";
import { resolveSmtpAccountForApp, sendViaSmtp } from "@/lib/smtp/provider";
import { getAppUrl } from "@/lib/env";

const KEYS = {
  lastReadAt: "notifications_last_read_at",
  enabled: "notify_enabled",
  discordWebhookId: "notify_discord_webhook_id",
  email: "notify_email",
  onEmailFailure: "notify_on_email_failure",
  onQuotaWarning: "notify_on_quota_warning",
  onBackup: "notify_on_backup",
} as const;

export interface DashboardNotification {
  id: string;
  type: "error" | "warning" | "info" | "success";
  title: string;
  message: string;
  createdAt: string;
  href: string;
  unread: boolean;
}

export interface NotificationConfig {
  enabled: boolean;
  discordWebhookId: string;
  email: string;
  onEmailFailure: boolean;
  onQuotaWarning: boolean;
  onBackup: boolean;
}

const globalForNotify = globalThis as unknown as {
  alertCooldowns?: Map<string, number>;
};

function getCooldownMap(): Map<string, number> {
  if (!globalForNotify.alertCooldowns) {
    globalForNotify.alertCooldowns = new Map();
  }
  return globalForNotify.alertCooldowns;
}

async function upsertSetting(key: string, value: string): Promise<void> {
  await prisma.systemSetting.upsert({
    where: { key },
    update: { value },
    create: { key, value },
  });
}

export async function getNotificationConfig(): Promise<NotificationConfig> {
  const rows = await prisma.systemSetting.findMany({
    where: {
      key: {
        in: [
          KEYS.enabled,
          KEYS.discordWebhookId,
          KEYS.email,
          KEYS.onEmailFailure,
          KEYS.onQuotaWarning,
          KEYS.onBackup,
        ],
      },
    },
  });

  const map = new Map(rows.map((r) => [r.key, r.value]));
  return {
    enabled: map.get(KEYS.enabled) === "true",
    discordWebhookId: map.get(KEYS.discordWebhookId) || "",
    email: map.get(KEYS.email) || "",
    onEmailFailure: map.get(KEYS.onEmailFailure) !== "false",
    onQuotaWarning: map.get(KEYS.onQuotaWarning) !== "false",
    onBackup: map.get(KEYS.onBackup) !== "false",
  };
}

export async function saveNotificationConfig(
  input: NotificationConfig
): Promise<NotificationConfig> {
  await Promise.all([
    upsertSetting(KEYS.enabled, input.enabled ? "true" : "false"),
    upsertSetting(KEYS.discordWebhookId, input.discordWebhookId.trim()),
    upsertSetting(KEYS.email, input.email.trim()),
    upsertSetting(KEYS.onEmailFailure, input.onEmailFailure ? "true" : "false"),
    upsertSetting(KEYS.onQuotaWarning, input.onQuotaWarning ? "true" : "false"),
    upsertSetting(KEYS.onBackup, input.onBackup ? "true" : "false"),
  ]);
  return getNotificationConfig();
}

export async function markNotificationsRead(): Promise<string> {
  const now = new Date().toISOString();
  await upsertSetting(KEYS.lastReadAt, now);
  return now;
}

export async function getDashboardNotifications(): Promise<{
  notifications: DashboardNotification[];
  unreadCount: number;
  lastReadAt: string | null;
}> {
  const startOfDay = new Date();
  startOfDay.setUTCHours(0, 0, 0, 0);

  const [lastReadRow, lastBackupRow, failedEmails, failedDiscord, smtpAccounts, dailyUsage] =
    await Promise.all([
      prisma.systemSetting.findUnique({ where: { key: KEYS.lastReadAt } }),
      prisma.systemSetting.findUnique({ where: { key: "auto_backup_last_run" } }),
      prisma.emailLog.findMany({
        where: { status: "failed" },
        orderBy: { updatedAt: "desc" },
        take: 8,
        select: {
          id: true,
          subject: true,
          toEmails: true,
          errorMessage: true,
          updatedAt: true,
        },
      }),
      prisma.discordLog.findMany({
        where: { status: "failed" },
        orderBy: { createdAt: "desc" },
        take: 6,
        select: {
          id: true,
          username: true,
          content: true,
          errorMessage: true,
          createdAt: true,
        },
      }),
      prisma.smtpAccount.findMany({
        where: { isActive: true },
        select: {
          id: true,
          name: true,
          senderEmail: true,
          dailyLimit: true,
          updatedAt: true,
        },
      }),
      prisma.emailLog.groupBy({
        by: ["smtpAccountId"],
        where: {
          status: "accepted",
          createdAt: { gte: startOfDay },
          smtpAccountId: { not: null },
        },
        _count: { _all: true },
      }),
    ]);

  const sentTodayMap = new Map<string, number>();
  for (const row of dailyUsage) {
    if (row.smtpAccountId) {
      sentTodayMap.set(row.smtpAccountId, row._count._all);
    }
  }

  const lastReadMs = lastReadRow?.value ? new Date(lastReadRow.value).getTime() : 0;
  const items: DashboardNotification[] = [];

  for (const e of failedEmails) {
    let toLabel = "recipient";
    try {
      const parsed = JSON.parse(e.toEmails);
      if (Array.isArray(parsed) && parsed[0]) toLabel = String(parsed[0]);
    } catch {
      toLabel = e.toEmails;
    }
    const ts = e.updatedAt.toISOString();
    items.push({
      id: `email-${e.id}`,
      type: "error",
      title: "Email delivery failed",
      message: `${e.subject || "(no subject)"} → ${toLabel}${e.errorMessage ? `: ${e.errorMessage}` : ""}`,
      createdAt: ts,
      href: "/dashboard/logs",
      unread: e.updatedAt.getTime() > lastReadMs,
    });
  }

  for (const d of failedDiscord) {
    const ts = d.createdAt.toISOString();
    items.push({
      id: `discord-${d.id}`,
      type: "error",
      title: "Discord webhook failed",
      message: `${d.username || "Webhook"}: ${d.errorMessage || d.content || "Delivery failed"}`,
      createdAt: ts,
      href: "/dashboard/discord",
      unread: d.createdAt.getTime() > lastReadMs,
    });
  }

  for (const acc of smtpAccounts) {
    const sentToday = sentTodayMap.get(acc.id) ?? 0;
    if (acc.dailyLimit > 0 && sentToday >= Math.floor(acc.dailyLimit * 0.85)) {
      const pct = Math.round((sentToday / acc.dailyLimit) * 100);
      const ts = acc.updatedAt.toISOString();
      items.push({
        id: `smtp-quota-${acc.id}`,
        type: pct >= 100 ? "error" : "warning",
        title: pct >= 100 ? "SMTP daily limit reached" : "SMTP daily quota warning",
        message: `${acc.name} (${acc.senderEmail}) has used ${sentToday}/${acc.dailyLimit} (${pct}%) today.`,
        createdAt: ts,
        href: "/dashboard/smtp",
        unread: acc.updatedAt.getTime() > lastReadMs,
      });
    }
  }

  if (lastBackupRow?.value) {
    const d = new Date(lastBackupRow.value);
    if (!isNaN(d.getTime())) {
      items.push({
        id: `backup-${d.getTime()}`,
        type: "success",
        title: "Automated backup sent",
        message: "Encrypted platform backup was generated and emailed.",
        createdAt: d.toISOString(),
        href: "/dashboard/settings",
        unread: d.getTime() > lastReadMs,
      });
    }
  }

  items.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  const notifications = items.slice(0, 20);
  const unreadCount = notifications.filter((n) => n.unread).length;

  return {
    notifications,
    unreadCount,
    lastReadAt: lastReadRow?.value || null,
  };
}

export interface AlertEvent {
  kind: "email_failure" | "quota_warning" | "backup" | "test";
  title: string;
  message: string;
  severity: "error" | "warning" | "info" | "success";
  dedupeKey?: string;
}

export async function sendNotificationAlert(
  event: AlertEvent,
  force = false
): Promise<{ sentDiscord: boolean; sentEmail: boolean; error?: string }> {
  const config = await getNotificationConfig();
  if (!force && !config.enabled) {
    return { sentDiscord: false, sentEmail: false };
  }

  if (!force) {
    if (event.kind === "email_failure" && !config.onEmailFailure) {
      return { sentDiscord: false, sentEmail: false };
    }
    if (event.kind === "quota_warning" && !config.onQuotaWarning) {
      return { sentDiscord: false, sentEmail: false };
    }
    if (event.kind === "backup" && !config.onBackup) {
      return { sentDiscord: false, sentEmail: false };
    }
  }

  if (!force && event.dedupeKey) {
    const cooldowns = getCooldownMap();
    const lastSent = cooldowns.get(event.dedupeKey) || 0;
    if (Date.now() - lastSent < 10 * 60_000) {
      return { sentDiscord: false, sentEmail: false };
    }
    cooldowns.set(event.dedupeKey, Date.now());
  }

  let sentDiscord = false;
  let sentEmail = false;
  const errors: string[] = [];

  const colorMap: Record<AlertEvent["severity"], number> = {
    error: 0xef4444,
    warning: 0xf59e0b,
    info: 0x3b82f6,
    success: 0x22c55e,
  };

  if (config.discordWebhookId) {
    try {
      const wh = await prisma.discordWebhook.findUnique({
        where: { id: config.discordWebhookId },
      });
      if (wh && wh.isActive) {
        const url = decryptSecret(wh.encryptedUrl);
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            username: "Mailhub Alerts",
            embeds: [
              {
                title: event.title,
                description: event.message,
                color: colorMap[event.severity],
                footer: { text: `Mailhub • ${getAppUrl()}` },
                timestamp: new Date().toISOString(),
              },
            ],
          }),
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok) {
          sentDiscord = true;
        } else {
          errors.push(`Discord HTTP ${res.status}`);
        }
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : "Discord alert failed");
    }
  }

  if (config.email) {
    try {
      const account = await resolveSmtpAccountForApp();
      if (account) {
        const result = await sendViaSmtp(account, {
          to: [config.email],
          subject: `[Mailhub Alert] ${event.title}`,
          text: `${event.title}\n\n${event.message}\n\nDashboard: ${getAppUrl()}/dashboard`,
          html: `<p><strong>${event.title}</strong></p><p>${event.message}</p><p><a href="${getAppUrl()}/dashboard">Open Mailhub Dashboard</a></p>`,
        });
        if (result.accepted) {
          sentEmail = true;
        } else {
          errors.push(result.error || "SMTP alert rejected");
        }
      } else {
        errors.push("No active SMTP account for email alert");
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : "Email alert failed");
    }
  }

  return {
    sentDiscord,
    sentEmail,
    error: errors.length > 0 ? errors.join("; ") : undefined,
  };
}
