import { prisma } from "@/lib/prisma";
import { generateEncryptedBackup } from "@/lib/backup";
import { resolveSmtpAccountForApp, sendViaSmtp } from "@/lib/smtp/provider";
import { getAppUrl } from "@/lib/env";
import { sendNotificationAlert } from "@/lib/notifications";

const KEYS = {
  enabled: "auto_backup_enabled",
  email: "auto_backup_email",
  intervalHours: "auto_backup_interval_hours",
  lastRun: "auto_backup_last_run",
} as const;

export interface AutoBackupConfig {
  enabled: boolean;
  email: string;
  intervalHours: number;
  lastRun: string | null;
}

const globalForBackup = globalThis as unknown as {
  autoBackupRunning?: boolean;
};

async function upsertSetting(key: string, value: string): Promise<void> {
  await prisma.systemSetting.upsert({
    where: { key },
    update: { value },
    create: { key, value },
  });
}

export async function getAutoBackupConfig(): Promise<AutoBackupConfig> {
  const rows = await prisma.systemSetting.findMany({
    where: {
      key: { in: [KEYS.enabled, KEYS.email, KEYS.intervalHours, KEYS.lastRun] },
    },
  });

  const map = new Map(rows.map((r) => [r.key, r.value]));
  const intervalRaw = Number(map.get(KEYS.intervalHours) || 24);
  const intervalHours = intervalRaw === 168 ? 168 : 24;

  return {
    enabled: map.get(KEYS.enabled) === "true",
    email: map.get(KEYS.email) || "",
    intervalHours,
    lastRun: map.get(KEYS.lastRun) || null,
  };
}

export async function saveAutoBackupConfig(input: {
  enabled: boolean;
  email: string;
  intervalHours: number;
}): Promise<AutoBackupConfig> {
  const normalizedInterval = input.intervalHours === 168 ? 168 : 24;
  const normalizedEmail = input.email.trim();

  await Promise.all([
    upsertSetting(KEYS.enabled, input.enabled ? "true" : "false"),
    upsertSetting(KEYS.email, normalizedEmail),
    upsertSetting(KEYS.intervalHours, String(normalizedInterval)),
  ]);

  return getAutoBackupConfig();
}

export interface AutoBackupRunResult {
  ran: boolean;
  sent?: boolean;
  reason?: string;
  error?: string;
  filename?: string;
  recipient?: string;
}

export async function runAutoBackupIfDue(force = false): Promise<AutoBackupRunResult> {
  if (globalForBackup.autoBackupRunning) {
    return { ran: false, reason: "already_running" };
  }

  globalForBackup.autoBackupRunning = true;
  try {
    const config = await getAutoBackupConfig();

    if (!force && !config.enabled) {
      return { ran: false, reason: "disabled" };
    }

    if (!config.email) {
      return { ran: false, reason: "missing_email", error: "No destination email configured for automated backups." };
    }

    if (!force && config.lastRun) {
      const lastMs = new Date(config.lastRun).getTime();
      if (!isNaN(lastMs)) {
        const intervalMs = config.intervalHours * 60 * 60 * 1000;
        if (Date.now() - lastMs < intervalMs) {
          return { ran: false, reason: "not_due" };
        }
      }
    }

    const account = await resolveSmtpAccountForApp();
    if (!account) {
      return { ran: true, sent: false, error: "No active SMTP account available to send backup email." };
    }

    const { envelope, counts } = await generateEncryptedBackup(
      force ? "manual-auto-backup" : "auto-backup-scheduler"
    );

    const dateTag = new Date().toISOString().slice(0, 10);
    const filename = `Mailhub-backup-${dateTag}.enc.json`;
    const jsonContent = JSON.stringify(envelope, null, 2);
    const subject = `[Mailhub] Encrypted Platform Backup (${dateTag})`;

    const summaryLines = [
      `Automated AES-256-GCM encrypted backup generated at ${new Date().toISOString()}.`,
      "",
      "Included records:",
      `- SMTP Accounts: ${counts.smtpAccounts ?? 0}`,
      `- Discord Webhooks: ${counts.discordWebhooks ?? 0}`,
      `- Applications: ${counts.applications ?? 0}`,
      `- API Keys: ${counts.apiKeys ?? 0}`,
      `- Email Templates: ${counts.emailTemplates ?? 0}`,
      `- Discord Templates: ${counts.discordTemplates ?? 0}`,
      `- Blocked Recipients: ${counts.blockedRecipients ?? 0}`,
      `- Email Logs: ${counts.emailLogs ?? 0}`,
      `- Discord Logs: ${counts.discordLogs ?? 0}`,
      `- Activity Logs: ${counts.activityLogs ?? 0}`,
      "",
      `Restore this file from Mailhub Dashboard -> Settings (${getAppUrl()}/dashboard/settings).`,
    ].join("\n");

    const htmlContent = `<p><strong>Mailhub Automated Encrypted Backup</strong> (${dateTag})</p><p>Attached is your AES-256-GCM encrypted platform backup (<code>${filename}</code>).</p><pre style="font-family:monospace;font-size:12px;">${summaryLines}</pre>`;

    const startedAt = Date.now();
    const sendResult = await sendViaSmtp(account, {
      to: [config.email],
      subject,
      text: summaryLines,
      html: htmlContent,
      attachments: [
        {
          filename,
          content: jsonContent,
          encoding: "utf-8",
          contentType: "application/json",
        },
      ],
    });

    const durationMs = Date.now() - startedAt;

    await prisma.emailLog.create({
      data: {
        smtpAccountId: account.id,
        fromEmail: account.senderEmail,
        fromName: account.senderName || null,
        toEmails: JSON.stringify([config.email]),
        subject,
        textContent: summaryLines,
        htmlContent,
        status: sendResult.accepted ? "accepted" : "failed",
        smtpAccepted: sendResult.accepted,
        retryCount: 0,
        maxRetries: 1,
        smtpMessageId: sendResult.messageId || null,
        smtpResponse: sendResult.response || null,
        errorMessage: sendResult.error || null,
        durationMs,
        sentAt: sendResult.accepted ? new Date() : null,
      },
    });

    if (!sendResult.accepted) {
      sendNotificationAlert({
        kind: "backup",
        title: "Automated encrypted backup failed",
        message: `Failed to email ${filename} to ${config.email}: ${sendResult.error || "SMTP rejected backup email"}`,
        severity: "error",
        dedupeKey: "backup-fail",
      }).catch(() => { });
      return {
        ran: true,
        sent: false,
        recipient: config.email,
        filename,
        error: sendResult.error || "SMTP rejected backup email",
      };
    }

    await upsertSetting(KEYS.lastRun, new Date().toISOString());

    sendNotificationAlert({
      kind: "backup",
      title: "Automated encrypted backup sent",
      message: `Sent ${filename} to ${config.email}.`,
      severity: "success",
    }).catch(() => { });

    return {
      ran: true,
      sent: true,
      recipient: config.email,
      filename,
    };
  } finally {
    globalForBackup.autoBackupRunning = false;
  }
}
