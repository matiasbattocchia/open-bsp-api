import fs from "fs";
import path from "path";
import nodemailer from "nodemailer";
import { prisma } from "@/lib/prisma";
import { decryptSecret, encryptSecret } from "@/lib/crypto";
import type { SmtpAccount } from "@prisma/client";

export interface SmtpAttachment {
  filename: string;
  content?: string; // base64 or utf-8
  encoding?: "base64" | "utf-8";
  contentType?: string;
}

export interface SendEmailPayload {
  to: string[];
  cc?: string[];
  bcc?: string[];
  replyTo?: string;
  subject: string;
  html?: string;
  text?: string;
  attachments?: SmtpAttachment[];
}

export interface SmtpSendResult {
  accepted: boolean;
  messageId?: string;
  response?: string;
  error?: string;
  isTransient?: boolean;
}

export const SMTP_PRESETS = {
  gmail: {
    label: "Gmail",
    host: "smtp.gmail.com",
    port: 587,
    secure: false,
    requireTls: true,
    note: "Use a Google App Password (16 characters) with 2-Step Verification enabled.",
  },
  google_workspace: {
    label: "Google Workspace",
    host: "smtp.gmail.com",
    port: 587,
    secure: false,
    requireTls: true,
    note: "Use a Google Workspace App Password or SMTP relay credentials.",
  },
  outlook: {
    label: "Outlook / Microsoft 365",
    host: "smtp.office365.com",
    port: 587,
    secure: false,
    requireTls: true,
    note: "Use your Microsoft 365 email and password or App Password.",
  },
  custom: {
    label: "Custom SMTP",
    host: "",
    port: 587,
    secure: false,
    requireTls: true,
    note: "Connect any standard SMTP server (Postmark, Mailgun, SES, self-hosted Postfix, etc.).",
  },
} as const;

/**
 * Syncs environment-configured SMTP settings into the database if SMTP_ENABLED=true
 * and SMTP_HOST + SMTP_USER + SMTP_PASSWORD are provided.
 */
export async function syncEnvSmtpAccount(): Promise<void> {
  if (process.env.SMTP_ENABLED !== "true") return;
  const host = process.env.SMTP_HOST?.trim();
  const user = process.env.SMTP_USER?.trim();
  const password = process.env.SMTP_PASSWORD || process.env.SMTP_PASS || "";
  const fromEmail = (process.env.SMTP_FROM || user || "").trim();

  if (!host || !user || !password || !fromEmail) {
    return;
  }

  const port = parseInt(process.env.SMTP_PORT || "587", 10) || 587;
  const secure = process.env.SMTP_SECURE === "true";
  const requireTls = process.env.SMTP_REQUIRE_TLS !== "false";

  const existing = await prisma.smtpAccount.findFirst({
    where: { isFromEnv: true },
  });

  const existingDefault = await prisma.smtpAccount.findFirst({
    where: { isDefault: true },
  });

  const encryptedPassword = encryptSecret(password);

  if (existing) {
    await prisma.smtpAccount.update({
      where: { id: existing.id },
      data: {
        host,
        port,
        username: user,
        email: user,
        senderEmail: fromEmail,
        encryptedPassword,
        secure,
        requireTls,
      },
    });
  } else {
    await prisma.smtpAccount.create({
      data: {
        name: "Environment Default SMTP",
        provider: host.includes("gmail") ? "gmail" : host.includes("office365") || host.includes("outlook") ? "outlook" : "custom",
        email: user,
        host,
        port,
        username: user,
        encryptedPassword,
        senderName: "Mailhub",
        senderEmail: fromEmail,
        secure,
        requireTls,
        isDefault: !existingDefault,
        isActive: true,
        isFromEnv: true,
        status: "untested",
      },
    });
  }

  // Also sync any numbered SMTP2_*, SMTP3_*, ... accounts from .env
  for (let i = 2; i <= 10; i++) {
    const p = `SMTP${i}_`;
    if (process.env[`${p}ENABLED`] === "false") continue;
    const h = process.env[`${p}HOST`]?.trim();
    const u = process.env[`${p}USER`]?.trim();
    const pw = process.env[`${p}PASS`] || process.env[`${p}PASSWORD`] || "";
    const from = (process.env[`${p}FROM`] || u || "").trim();
    if (!h || !u || !pw || !from) continue;

    const accName = (process.env[`${p}NAME`] || `SMTP Account ${i}`).trim();
    const accPort = parseInt(process.env[`${p}PORT`] || "587", 10) || 587;
    const accSecure = process.env[`${p}SECURE`] === "true";
    const accReqTls = process.env[`${p}REQUIRE_TLS`] !== "false";
    const accLimit = parseInt(process.env[`${p}DAILY_LIMIT`] || "480", 10) || 480;

    const match = await prisma.smtpAccount.findFirst({
      where: { email: u, host: h },
    });
    if (!match) {
      await prisma.smtpAccount.create({
        data: {
          name: accName,
          provider: h.includes("gmail") ? "gmail" : h.includes("office365") || h.includes("outlook") ? "outlook" : "custom",
          email: u,
          host: h,
          port: accPort,
          username: u,
          encryptedPassword: encryptSecret(pw),
          senderName: "Mailhub",
          senderEmail: from,
          secure: accSecure,
          requireTls: accReqTls,
          dailyLimit: accLimit,
          isDefault: false,
          isActive: true,
          isFromEnv: false,
          status: "untested",
        },
      });
    }
  }
}

function sanitizeEnvValue(val: string): string {
  return val.replace(/[\r\n"]/g, "");
}

/**
 * Persists dashboard-added SMTP accounts into .env as SMTP2_*, SMTP3_*, etc.
 * Silently no-ops if .env is not writable (e.g. serverless/read-only container).
 */
export async function syncDbSmtpAccountsToEnv(): Promise<void> {
  try {
    const envPath = path.join(process.cwd(), ".env");
    if (!fs.existsSync(envPath)) return;

    const accounts = await prisma.smtpAccount.findMany({
      where: { isFromEnv: false },
      orderBy: { createdAt: "asc" },
    });

    const rawEnv = fs.readFileSync(envPath, "utf8");
    const markerStart = "# --- AUTO-SYNCED ADDITIONAL SMTP ACCOUNTS START ---";
    const markerEnd = "# --- AUTO-SYNCED ADDITIONAL SMTP ACCOUNTS END ---";

    const cleanedEnv = rawEnv
      .replace(new RegExp(`\\r?\\n?${markerStart}[\\s\\S]*?${markerEnd}\\r?\\n?`, "g"), "")
      .trimEnd();

    if (accounts.length === 0) {
      fs.writeFileSync(envPath, `${cleanedEnv}\n`, "utf8");
      return;
    }

    const lines: string[] = ["", markerStart];
    accounts.forEach((acc, idx) => {
      const n = idx + 2;
      let plainPass = "";
      try {
        plainPass = decryptSecret(acc.encryptedPassword);
      } catch {
        plainPass = "";
      }
      lines.push(`SMTP${n}_ENABLED="${acc.isActive ? "true" : "false"}"`);
      lines.push(`SMTP${n}_NAME="${sanitizeEnvValue(acc.name)}"`);
      lines.push(`SMTP${n}_FROM="${sanitizeEnvValue(acc.senderEmail)}"`);
      lines.push(`SMTP${n}_HOST="${sanitizeEnvValue(acc.host)}"`);
      lines.push(`SMTP${n}_PORT="${acc.port}"`);
      lines.push(`SMTP${n}_USER="${sanitizeEnvValue(acc.username)}"`);
      lines.push(`SMTP${n}_PASS="${sanitizeEnvValue(plainPass)}"`);
      lines.push(`SMTP${n}_SECURE="${acc.secure ? "true" : "false"}"`);
      lines.push(`SMTP${n}_REQUIRE_TLS="${acc.requireTls ? "true" : "false"}"`);
      lines.push(`SMTP${n}_DAILY_LIMIT="${acc.dailyLimit}"`);
    });
    lines.push(markerEnd, "");

    fs.writeFileSync(envPath, `${cleanedEnv}\n${lines.join("\n")}`, "utf8");
  } catch {
    // Ignore on read-only filesystems
  }
}

export function createTransporter(account: SmtpAccount) {
  const password = decryptSecret(account.encryptedPassword);
  return nodemailer.createTransport({
    host: account.host,
    port: account.port,
    secure: account.secure,
    requireTLS: account.requireTls,
    auth: {
      user: account.username,
      pass: password,
    },
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  });
}

export async function testSmtpConnection(accountId: string): Promise<{
  success: boolean;
  error?: string;
}> {
  const account = await prisma.smtpAccount.findUnique({ where: { id: accountId } });
  if (!account) {
    return { success: false, error: "SMTP account not found" };
  }

  try {
    const transporter = createTransporter(account);
    await transporter.verify();
    await prisma.smtpAccount.update({
      where: { id: account.id },
      data: {
        status: "connected",
        lastTestedAt: new Date(),
        lastError: null,
      },
    });
    return { success: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : "SMTP connection failed";
    await prisma.smtpAccount.update({
      where: { id: account.id },
      data: {
        status: "error",
        lastTestedAt: new Date(),
        lastError: message,
      },
    });
    return { success: false, error: message };
  }
}

function isTransientSmtpError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message.toLowerCase() : "";
  const code = (err as { responseCode?: number; code?: string })?.responseCode;
  const errCode = (err as { code?: string })?.code;

  if (code && code >= 400 && code < 500) return true;
  if (
    errCode === "ETIMEDOUT" ||
    errCode === "ECONNRESET" ||
    errCode === "ECONNREFUSED" ||
    errCode === "ESOCKET" ||
    errCode === "EAI_AGAIN"
  ) {
    return true;
  }
  if (msg.includes("timeout") || msg.includes("temporarily") || msg.includes("try again")) {
    return true;
  }
  return false;
}

/**
 * Sends an email via the given SmtpAccount.
 * Enforces sender identity from the verified SmtpAccount (prevents sender spoofing).
 */
export async function sendViaSmtp(
  account: SmtpAccount,
  payload: SendEmailPayload
): Promise<SmtpSendResult> {
  try {
    const transporter = createTransporter(account);
    const fromHeader = account.senderName
      ? `"${account.senderName.replace(/"/g, "")}" <${account.senderEmail}>`
      : account.senderEmail;

    const info = await transporter.sendMail({
      from: fromHeader,
      to: payload.to.join(", "),
      cc: payload.cc && payload.cc.length > 0 ? payload.cc.join(", ") : undefined,
      bcc: payload.bcc && payload.bcc.length > 0 ? payload.bcc.join(", ") : undefined,
      replyTo: payload.replyTo || undefined,
      subject: payload.subject,
      html: payload.html || undefined,
      text: payload.text || undefined,
      attachments: payload.attachments?.map((att) => ({
        filename: att.filename,
        content: att.content || "",
        encoding: att.encoding || "base64",
        contentType: att.contentType,
      })),
    });

    await prisma.smtpAccount.update({
      where: { id: account.id },
      data: {
        status: "connected",
        lastError: null,
      },
    });

    return {
      accepted: true,
      messageId: info.messageId,
      response: info.response,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to send email via SMTP";
    const transient = isTransientSmtpError(err);

    await prisma.smtpAccount.update({
      where: { id: account.id },
      data: {
        status: "error",
        lastError: message,
      },
    });

    return {
      accepted: false,
      error: message,
      isTransient: transient,
    };
  }
}

/**
 * Returns a map of smtpAccountId -> count of emails sent/queued today.
 */
export async function getSmtpDailyUsageMap(): Promise<Map<string, number>> {
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);

  const grouped = await prisma.emailLog.groupBy({
    by: ["smtpAccountId"],
    where: {
      smtpAccountId: { not: null },
      createdAt: { gte: startOfDay },
      status: { in: ["accepted", "processing"] },
    },
    _count: { _all: true },
  });

  const map = new Map<string, number>();
  for (const row of grouped) {
    if (row.smtpAccountId) {
      map.set(row.smtpAccountId, row._count._all);
    }
  }
  return map;
}

/**
 * Resolves the SMTP account for an application, automatically switching to
 * the configured fallback account (or next available active account) if the
 * primary account has reached its dailyLimit.
 */
export async function resolveSmtpAccountForApp(
  smtpAccountId?: string | null
): Promise<SmtpAccount | null> {
  const [activeAccounts, usageMap] = await Promise.all([
    prisma.smtpAccount.findMany({
      where: { isActive: true },
      orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
    }),
    getSmtpDailyUsageMap(),
  ]);

  if (activeAccounts.length === 0) return null;

  const byId = new Map(activeAccounts.map((a) => [a.id, a]));
  const hasQuota = (acc: SmtpAccount) => (usageMap.get(acc.id) || 0) < acc.dailyLimit;

  // Determine starting account: explicit -> default -> first active
  let current: SmtpAccount | undefined = smtpAccountId
    ? byId.get(smtpAccountId)
    : activeAccounts.find((a) => a.isDefault) || activeAccounts[0];

  if (!current) {
    current = activeAccounts[0];
  }

  // Follow fallbackAccountId chain first
  const visited = new Set<string>();
  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    if (hasQuota(current)) {
      return current;
    }
    current = current.fallbackAccountId ? byId.get(current.fallbackAccountId) : undefined;
  }

  // Otherwise pick any remaining active account with remaining daily quota
  for (const candidate of activeAccounts) {
    if (!visited.has(candidate.id) && hasQuota(candidate)) {
      return candidate;
    }
  }

  return null;
}
