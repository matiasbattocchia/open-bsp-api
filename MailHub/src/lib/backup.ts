import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { decryptBackupPayload, encryptBackupPayload } from "@/lib/crypto";
import { syncDbSmtpAccountsToEnv } from "@/lib/smtp/provider";
import { syncDbDiscordWebhooksToEnv } from "@/lib/discord/service";

export async function generateEncryptedBackup(exportedBy: string, passphrase?: string) {
  const [
    systemSettings,
    smtpAccounts,
    discordWebhooks,
    applications,
    applicationDiscordWebhooks,
    apiKeys,
    emailTemplates,
    discordTemplates,
    blockedRecipients,
    emailLogs,
    discordLogs,
    activityLogs,
  ] = await Promise.all([
    prisma.systemSetting.findMany(),
    prisma.smtpAccount.findMany({ orderBy: { createdAt: "asc" } }),
    prisma.discordWebhook.findMany({ orderBy: { createdAt: "asc" } }),
    prisma.application.findMany({ orderBy: { createdAt: "asc" } }),
    prisma.applicationDiscordWebhook.findMany(),
    prisma.apiKey.findMany({ orderBy: { createdAt: "asc" } }),
    prisma.emailTemplate.findMany({ orderBy: { createdAt: "asc" } }),
    prisma.discordTemplate.findMany({ orderBy: { createdAt: "asc" } }),
    prisma.blockedRecipient.findMany({ orderBy: { createdAt: "asc" } }),
    prisma.emailLog.findMany({ orderBy: { createdAt: "desc" } }),
    prisma.discordLog.findMany({ orderBy: { createdAt: "desc" } }),
    prisma.activityLog.findMany({ orderBy: { createdAt: "desc" } }),
  ]);

  const backup = {
    metadata: {
      app: "Mailhub",
      version: "1.0",
      exportedAt: new Date().toISOString(),
      exportedBy,
      counts: {
        systemSettings: systemSettings.length,
        smtpAccounts: smtpAccounts.length,
        discordWebhooks: discordWebhooks.length,
        applications: applications.length,
        apiKeys: apiKeys.length,
        emailTemplates: emailTemplates.length,
        discordTemplates: discordTemplates.length,
        blockedRecipients: blockedRecipients.length,
        emailLogs: emailLogs.length,
        discordLogs: discordLogs.length,
        activityLogs: activityLogs.length,
      },
    },
    data: {
      systemSettings,
      smtpAccounts,
      discordWebhooks,
      applications,
      applicationDiscordWebhooks,
      apiKeys,
      emailTemplates,
      discordTemplates,
      blockedRecipients,
      emailLogs,
      discordLogs,
      activityLogs,
    },
  };

  const envelope = encryptBackupPayload(JSON.stringify(backup), passphrase);
  return {
    envelope,
    counts: backup.metadata.counts,
  };
}

const backupSchema = z.object({
  data: z.object({
    systemSettings: z.array(z.record(z.string(), z.unknown())).optional(),
    smtpAccounts: z.array(z.record(z.string(), z.unknown())).optional(),
    discordWebhooks: z.array(z.record(z.string(), z.unknown())).optional(),
    applications: z.array(z.record(z.string(), z.unknown())).optional(),
    applicationDiscordWebhooks: z.array(z.record(z.string(), z.unknown())).optional(),
    apiKeys: z.array(z.record(z.string(), z.unknown())).optional(),
    emailTemplates: z.array(z.record(z.string(), z.unknown())).optional(),
    discordTemplates: z.array(z.record(z.string(), z.unknown())).optional(),
    blockedRecipients: z.array(z.record(z.string(), z.unknown())).optional(),
    emailLogs: z.array(z.record(z.string(), z.unknown())).optional(),
    discordLogs: z.array(z.record(z.string(), z.unknown())).optional(),
    activityLogs: z.array(z.record(z.string(), z.unknown())).optional(),
  }),
});

function toDate(v: unknown): Date | undefined {
  if (!v) return undefined;
  const d = new Date(String(v));
  return isNaN(d.getTime()) ? undefined : d;
}

export async function restoreEncryptedOrPlainBackup(raw: unknown): Promise<{
  ok: boolean;
  status?: number;
  error?: string;
  imported?: Record<string, number>;
}> {
  let backupPayload: unknown = raw;
  let passphrase: string | undefined;

  if (
    raw &&
    typeof raw === "object" &&
    "backup" in raw &&
    typeof (raw as Record<string, unknown>).backup === "object"
  ) {
    const obj = raw as Record<string, unknown>;
    backupPayload = obj.backup;
    if (typeof obj.passphrase === "string") {
      passphrase = obj.passphrase;
    }
  }

  if (
    backupPayload &&
    typeof backupPayload === "object" &&
    (backupPayload as { format?: string }).format === "Mailhub-encrypted-backup"
  ) {
    try {
      const env = backupPayload as {
        salt: string;
        iv: string;
        authTag: string;
        ciphertext: string;
      };
      const decryptedStr = decryptBackupPayload(env, passphrase);
      backupPayload = JSON.parse(decryptedStr);
    } catch {
      return {
        ok: false,
        status: 400,
        error: "Failed to decrypt backup. Check your backup passphrase or ENCRYPTION_KEY.",
      };
    }
  }

  const parsed = backupSchema.safeParse(backupPayload);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      error: "Invalid Mailhub backup format. Expected { data: { ... } }.",
    };
  }

  const d = parsed.data.data;
  const counts: Record<string, number> = {};

  await prisma.$transaction(async (tx) => {
    for (const s of d.systemSettings || []) {
      const key = String(s.key || "");
      if (!key) continue;
      await tx.systemSetting.upsert({
        where: { key },
        update: { value: String(s.value ?? "") },
        create: { key, value: String(s.value ?? "") },
      });
    }
    counts.systemSettings = (d.systemSettings || []).length;

    for (const a of d.smtpAccounts || []) {
      const id = String(a.id || "");
      if (!id) continue;
      const fields = {
        name: String(a.name),
        provider: String(a.provider || "custom"),
        email: String(a.email),
        host: String(a.host),
        port: Number(a.port || 587),
        username: String(a.username),
        encryptedPassword: String(a.encryptedPassword || ""),
        senderName: String(a.senderName || "Mailhub"),
        senderEmail: String(a.senderEmail),
        secure: Boolean(a.secure),
        requireTls: a.requireTls !== false,
        isDefault: Boolean(a.isDefault),
        isActive: a.isActive !== false,
        isFromEnv: Boolean(a.isFromEnv),
        status: String(a.status || "untested"),
        lastTestedAt: toDate(a.lastTestedAt) ?? null,
        lastError: a.lastError ? String(a.lastError) : null,
        dailyLimit: Number(a.dailyLimit || 480),
        fallbackAccountId: a.fallbackAccountId ? String(a.fallbackAccountId) : null,
      };
      await tx.smtpAccount.upsert({
        where: { id },
        update: fields,
        create: { id, ...fields },
      });
    }
    counts.smtpAccounts = (d.smtpAccounts || []).length;

    for (const w of d.discordWebhooks || []) {
      const id = String(w.id || "");
      const webhookId = String(w.webhookId || "");
      if (!id || !webhookId) continue;
      const fields = {
        webhookId,
        name: String(w.name),
        encryptedUrl: String(w.encryptedUrl || ""),
        urlHint: String(w.urlHint || ""),
        description: w.description ? String(w.description) : null,
        defaultUsername: w.defaultUsername ? String(w.defaultUsername) : null,
        defaultAvatarUrl: w.defaultAvatarUrl ? String(w.defaultAvatarUrl) : null,
        isActive: w.isActive !== false,
        totalSent: Number(w.totalSent || 0),
        lastUsedAt: toDate(w.lastUsedAt) ?? null,
      };
      await tx.discordWebhook.upsert({
        where: { id },
        update: fields,
        create: { id, ...fields },
      });
    }
    counts.discordWebhooks = (d.discordWebhooks || []).length;

    for (const app of d.applications || []) {
      const id = String(app.id || "");
      if (!id) continue;
      const fields = {
        name: String(app.name),
        websiteUrl: String(app.websiteUrl),
        description: app.description ? String(app.description) : null,
        smtpAccountId: app.smtpAccountId ? String(app.smtpAccountId) : null,
        dailyLimit: Number(app.dailyLimit || 1000),
        dailyDiscordLimit: Number(app.dailyDiscordLimit || 1000),
        rateLimitPerMin: Number(app.rateLimitPerMin || 60),
        isActive: app.isActive !== false,
      };
      await tx.application.upsert({
        where: { id },
        update: fields,
        create: { id, ...fields },
      });
    }
    counts.applications = (d.applications || []).length;

    for (const link of d.applicationDiscordWebhooks || []) {
      const applicationId = String(link.applicationId || "");
      const discordWebhookId = String(link.discordWebhookId || "");
      if (!applicationId || !discordWebhookId) continue;
      await tx.applicationDiscordWebhook.upsert({
        where: { applicationId_discordWebhookId: { applicationId, discordWebhookId } },
        update: {},
        create: { applicationId, discordWebhookId },
      });
    }

    for (const k of d.apiKeys || []) {
      const id = String(k.id || "");
      if (!id) continue;
      const fields = {
        applicationId: String(k.applicationId),
        name: String(k.name),
        keyHash: String(k.keyHash),
        keyPrefix: String(k.keyPrefix),
        last4: String(k.last4),
        permissions: String(k.permissions),
        expiresAt: toDate(k.expiresAt) ?? null,
        lastUsedAt: toDate(k.lastUsedAt) ?? null,
        revokedAt: toDate(k.revokedAt) ?? null,
      };
      await tx.apiKey.upsert({
        where: { id },
        update: fields,
        create: { id, ...fields },
      });
    }
    counts.apiKeys = (d.apiKeys || []).length;

    for (const t of d.emailTemplates || []) {
      const id = String(t.id || "");
      if (!id) continue;
      const fields = {
        name: String(t.name),
        slug: String(t.slug),
        category: String(t.category || "custom"),
        description: t.description ? String(t.description) : null,
        subject: String(t.subject),
        htmlContent: String(t.htmlContent),
        textContent: t.textContent ? String(t.textContent) : null,
        variables: String(t.variables || "[]"),
      };
      await tx.emailTemplate.upsert({
        where: { id },
        update: fields,
        create: { id, ...fields },
      });
    }
    counts.emailTemplates = (d.emailTemplates || []).length;

    for (const dt of d.discordTemplates || []) {
      const id = String(dt.id || "");
      if (!id) continue;
      const fields = {
        name: String(dt.name),
        description: dt.description ? String(dt.description) : null,
        content: dt.content ? String(dt.content) : null,
        username: dt.username ? String(dt.username) : null,
        avatarUrl: dt.avatarUrl ? String(dt.avatarUrl) : null,
        embedsJson: dt.embedsJson ? String(dt.embedsJson) : null,
      };
      await tx.discordTemplate.upsert({
        where: { id },
        update: fields,
        create: { id, ...fields },
      });
    }
    counts.discordTemplates = (d.discordTemplates || []).length;

    for (const b of d.blockedRecipients || []) {
      const email = String(b.email || "").trim().toLowerCase();
      if (!email) continue;
      await tx.blockedRecipient.upsert({
        where: { email },
        update: { reason: b.reason ? String(b.reason) : null },
        create: {
          id: b.id ? String(b.id) : undefined,
          email,
          reason: b.reason ? String(b.reason) : null,
        },
      });
    }
    counts.blockedRecipients = (d.blockedRecipients || []).length;

    for (const l of d.emailLogs || []) {
      const id = String(l.id || "");
      if (!id) continue;
      await tx.emailLog.upsert({
        where: { id },
        update: {},
        create: {
          id,
          applicationId: l.applicationId ? String(l.applicationId) : null,
          apiKeyId: l.apiKeyId ? String(l.apiKeyId) : null,
          smtpAccountId: l.smtpAccountId ? String(l.smtpAccountId) : null,
          templateId: l.templateId ? String(l.templateId) : null,
          idempotencyKey: l.idempotencyKey ? String(l.idempotencyKey) : null,
          fromEmail: String(l.fromEmail),
          fromName: l.fromName ? String(l.fromName) : null,
          toEmails: String(l.toEmails),
          ccEmails: l.ccEmails ? String(l.ccEmails) : null,
          bccEmails: l.bccEmails ? String(l.bccEmails) : null,
          replyTo: l.replyTo ? String(l.replyTo) : null,
          subject: String(l.subject),
          htmlContent: l.htmlContent ? String(l.htmlContent) : null,
          textContent: l.textContent ? String(l.textContent) : null,
          attachmentsJson: l.attachmentsJson ? String(l.attachmentsJson) : null,
          status: String(l.status || "accepted"),
          smtpAccepted: Boolean(l.smtpAccepted),
          smtpMessageId: l.smtpMessageId ? String(l.smtpMessageId) : null,
          smtpResponse: l.smtpResponse ? String(l.smtpResponse) : null,
          errorMessage: l.errorMessage ? String(l.errorMessage) : null,
          scheduledAt: toDate(l.scheduledAt) ?? null,
          sentAt: toDate(l.sentAt) ?? null,
          retryCount: Number(l.retryCount || 0),
          maxRetries: Number(l.maxRetries || 3),
          nextRetryAt: toDate(l.nextRetryAt) ?? null,
          durationMs: l.durationMs !== null && l.durationMs !== undefined ? Number(l.durationMs) : null,
          createdAt: toDate(l.createdAt) ?? new Date(),
        },
      });
    }
    counts.emailLogs = (d.emailLogs || []).length;

    for (const dl of d.discordLogs || []) {
      const id = String(dl.id || "");
      const messageId = String(dl.messageId || "");
      if (!id || !messageId) continue;
      await tx.discordLog.upsert({
        where: { id },
        update: {},
        create: {
          id,
          messageId,
          discordMessageId: dl.discordMessageId ? String(dl.discordMessageId) : null,
          applicationId: dl.applicationId ? String(dl.applicationId) : null,
          apiKeyId: dl.apiKeyId ? String(dl.apiKeyId) : null,
          discordWebhookId: dl.discordWebhookId ? String(dl.discordWebhookId) : null,
          idempotencyKey: dl.idempotencyKey ? String(dl.idempotencyKey) : null,
          content: dl.content ? String(dl.content) : null,
          username: dl.username ? String(dl.username) : null,
          embedsJson: dl.embedsJson ? String(dl.embedsJson) : null,
          status: String(dl.status || "sent"),
          statusCode: dl.statusCode !== null && dl.statusCode !== undefined ? Number(dl.statusCode) : null,
          durationMs: dl.durationMs !== null && dl.durationMs !== undefined ? Number(dl.durationMs) : null,
          errorMessage: dl.errorMessage ? String(dl.errorMessage) : null,
          createdAt: toDate(dl.createdAt) ?? new Date(),
        },
      });
    }
    counts.discordLogs = (d.discordLogs || []).length;

    for (const al of d.activityLogs || []) {
      const id = String(al.id || "");
      if (!id) continue;
      await tx.activityLog.upsert({
        where: { id },
        update: {},
        create: {
          id,
          applicationId: al.applicationId ? String(al.applicationId) : null,
          apiKeyId: al.apiKeyId ? String(al.apiKeyId) : null,
          endpoint: String(al.endpoint),
          method: String(al.method),
          statusCode: Number(al.statusCode || 200),
          durationMs: Number(al.durationMs || 0),
          ipAddress: al.ipAddress ? String(al.ipAddress) : null,
          errorMessage: al.errorMessage ? String(al.errorMessage) : null,
          emailLogId: al.emailLogId ? String(al.emailLogId) : null,
          createdAt: toDate(al.createdAt) ?? new Date(),
        },
      });
    }
    counts.activityLogs = (d.activityLogs || []).length;
  });

  await Promise.all([syncDbSmtpAccountsToEnv(), syncDbDiscordWebhooksToEnv()]);

  return { ok: true, imported: counts };
}
