import fs from "fs";
import path from "path";
import crypto from "crypto";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { decryptApiPayload, decryptSecret, encryptSecret } from "@/lib/crypto";
import { checkDailyDiscordLimit, type AuthenticatedApiContext } from "@/lib/api-auth";
import type { DiscordWebhook } from "@prisma/client";

const ALLOWED_DISCORD_HOSTS = new Set([
  "discord.com",
  "ptb.discord.com",
  "canary.discord.com",
  "discordapp.com",
]);

/**
 * Validates that a URL is a genuine Discord incoming webhook URL and prevents SSRF.
 */
export function validateDiscordWebhookUrl(rawUrl: string): {
  valid: boolean;
  error?: string;
  normalizedUrl?: string;
} {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { valid: false, error: "Invalid URL format." };
  }

  if (parsed.protocol !== "https:") {
    return { valid: false, error: "Discord webhook URL must use HTTPS." };
  }

  if (!ALLOWED_DISCORD_HOSTS.has(parsed.hostname.toLowerCase())) {
    return {
      valid: false,
      error: "Host must be discord.com, ptb.discord.com, canary.discord.com, or discordapp.com.",
    };
  }

  if (parsed.port && parsed.port !== "443") {
    return { valid: false, error: "Custom ports are not allowed." };
  }

  if (!/^\/api\/webhooks\/\d{15,25}\/[A-Za-z0-9_-]{20,120}$/.test(parsed.pathname)) {
    return {
      valid: false,
      error: "URL path must match /api/webhooks/<id>/<token>.",
    };
  }

  // Strip query parameters to ensure clean base webhook URL
  return {
    valid: true,
    normalizedUrl: `https://${parsed.hostname.toLowerCase()}${parsed.pathname}`,
  };
}

export function maskDiscordWebhookUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const parts = parsed.pathname.split("/");
    const id = parts[3] || "";
    const token = parts[4] || "";
    const maskedToken = token.length > 6 ? `••••${token.slice(-6)}` : "••••••";
    return `https://${parsed.hostname}/api/webhooks/${id}/${maskedToken}`;
  } catch {
    return "https://discord.com/api/webhooks/••••";
  }
}

export function generateWebhookPublicId(): string {
  return `wh_${crypto.randomBytes(6).toString("hex")}`;
}

export function generateDiscordMessageId(): string {
  return `msg_${crypto.randomBytes(8).toString("hex")}`;
}

const embedFieldSchema = z.object({
  name: z.string().min(1).max(256),
  value: z.string().min(1).max(1024),
  inline: z.boolean().optional(),
});

const embedSchema = z.object({
  title: z.string().max(256).optional(),
  description: z.string().max(4096).optional(),
  url: z.string().url().optional(),
  color: z.number().int().min(0).max(16777215).optional(),
  timestamp: z.string().optional(),
  footer: z
    .object({
      text: z.string().min(1).max(2048),
      icon_url: z.string().url().optional(),
    })
    .optional(),
  thumbnail: z.object({ url: z.string().url() }).optional(),
  image: z.object({ url: z.string().url() }).optional(),
  author: z
    .object({
      name: z.string().min(1).max(256),
      url: z.string().url().optional(),
      icon_url: z.string().url().optional(),
    })
    .optional(),
  fields: z.array(embedFieldSchema).max(25).optional(),
});

const discordAttachmentSchema = z.object({
  filename: z.string().min(1).max(255),
  content: z.string().min(1).max(8_000_000),
  encoding: z.enum(["base64", "utf-8"]).optional(),
  contentType: z.string().max(120).optional(),
});

export const sendDiscordSchema = z.object({
  webhookId: z.string().min(1),
  content: z.string().max(2000).optional(),
  username: z.string().max(80).optional(),
  avatarUrl: z.string().url().optional(),
  avatar_url: z.string().url().optional(),
  embeds: z.array(embedSchema).max(10).optional(),
  attachments: z.array(discordAttachmentSchema).max(10).optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
});

export type SendDiscordPayload = z.infer<typeof sendDiscordSchema>;

/**
 * Strips @everyone and @here from content to prevent unauthorized mass mentions.
 */
function sanitizeMentions(content?: string): string | undefined {
  if (!content) return undefined;
  return content.replace(/@(everyone|here)/gi, "@\u200b$1");
}

export async function executeDiscordSend(
  webhook: DiscordWebhook,
  payload: Omit<SendDiscordPayload, "webhookId" | "idempotencyKey">
): Promise<{
  ok: boolean;
  statusCode: number;
  discordMessageId?: string;
  error?: string;
  durationMs: number;
}> {
  const start = Date.now();
  let webhookUrl: string;
  try {
    webhookUrl = decryptSecret(webhook.encryptedUrl);
  } catch {
    return {
      ok: false,
      statusCode: 500,
      error: "Failed to decrypt webhook URL.",
      durationMs: Date.now() - start,
    };
  }

  const check = validateDiscordWebhookUrl(webhookUrl);
  if (!check.valid || !check.normalizedUrl) {
    return {
      ok: false,
      statusCode: 400,
      error: "Stored webhook URL failed validation.",
      durationMs: Date.now() - start,
    };
  }

  const bodyObj: Record<string, unknown> = {
    content: sanitizeMentions(payload.content),
    username: payload.username || webhook.defaultUsername || undefined,
    avatar_url: payload.avatarUrl || payload.avatar_url || webhook.defaultAvatarUrl || undefined,
    embeds: payload.embeds && payload.embeds.length > 0 ? payload.embeds : undefined,
    // Disable @everyone and @here mentions at the Discord API level
    allowed_mentions: {
      parse: ["users", "roles"],
    },
  };

  const sendOnce = async () => {
    const targetUrl = `${check.normalizedUrl}?wait=true`;
    if (payload.attachments && payload.attachments.length > 0) {
      const form = new FormData();
      form.append("payload_json", JSON.stringify(bodyObj));
      payload.attachments.forEach((att, idx) => {
        const buf =
          att.encoding === "utf-8"
            ? Buffer.from(att.content, "utf-8")
            : Buffer.from(att.content, "base64");
        const blob = new Blob([buf], {
          type: att.contentType || "application/octet-stream",
        });
        form.append(`files[${idx}]`, blob, att.filename);
      });
      return fetch(targetUrl, { method: "POST", body: form });
    }

    return fetch(targetUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bodyObj),
    });
  };

  try {
    let res = await sendOnce();

    // Respect Discord 429 rate limit once if retry_after <= 5 seconds
    if (res.status === 429) {
      const rateJson = (await res.json().catch(() => ({}))) as { retry_after?: number };
      const retryAfterSec = Number(rateJson.retry_after || 0);
      if (retryAfterSec > 0 && retryAfterSec <= 5) {
        await new Promise((r) => setTimeout(r, Math.ceil(retryAfterSec * 1000) + 100));
        res = await sendOnce();
      } else {
        return {
          ok: false,
          statusCode: 429,
          error: `Discord rate limit reached. Retry after ${retryAfterSec || "a few"}s.`,
          durationMs: Date.now() - start,
        };
      }
    }

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      return {
        ok: false,
        statusCode: res.status,
        error: `Discord API returned ${res.status}${errBody ? `: ${errBody.slice(0, 200)}` : ""}`,
        durationMs: Date.now() - start,
      };
    }

    const json = (await res.json().catch(() => ({}))) as { id?: string };
    await prisma.discordWebhook.update({
      where: { id: webhook.id },
      data: {
        totalSent: { increment: 1 },
        lastUsedAt: new Date(),
      },
    });

    return {
      ok: true,
      statusCode: res.status,
      discordMessageId: json.id,
      durationMs: Date.now() - start,
    };
  } catch (err) {
    return {
      ok: false,
      statusCode: 502,
      error: err instanceof Error ? err.message : "Network error calling Discord webhook.",
      durationMs: Date.now() - start,
    };
  }
}

export async function dispatchApiDiscord(
  req: Request,
  context: AuthenticatedApiContext,
  rawBody: unknown
): Promise<{
  status: number;
  body: Record<string, unknown>;
  errorMessage?: string;
}> {
  let effectiveBody = rawBody;
  if (
    effectiveBody &&
    typeof effectiveBody === "object" &&
    "encryptedPayload" in effectiveBody &&
    typeof (effectiveBody as { encryptedPayload?: unknown }).encryptedPayload === "string"
  ) {
    try {
      effectiveBody = decryptApiPayload(
        (effectiveBody as { encryptedPayload: string }).encryptedPayload,
        context.apiKey.keyHash
      );
    } catch {
      return {
        status: 400,
        body: { success: false, error: "Failed to decrypt encryptedPayload." },
        errorMessage: "Payload decryption failed",
      };
    }
  }

  const parsed = sendDiscordSchema.safeParse(effectiveBody);
  if (!parsed.success) {
    return {
      status: 400,
      body: {
        success: false,
        error: "Validation failed",
        details: parsed.error.flatten().fieldErrors,
      },
      errorMessage: "Validation failed",
    };
  }

  const data = parsed.data;
  if (!data.content && (!data.embeds || data.embeds.length === 0) && (!data.attachments || data.attachments.length === 0)) {
    return {
      status: 400,
      body: {
        success: false,
        error: "At least one of content, embeds, or attachments is required.",
      },
      errorMessage: "Empty Discord message",
    };
  }

  // Idempotency check
  const headerIdem = req.headers.get("idempotency-key")?.trim();
  const rawIdem = data.idempotencyKey || headerIdem || undefined;
  const scopedIdem = rawIdem ? `${context.application.id}:${rawIdem}` : undefined;

  if (scopedIdem) {
    const existing = await prisma.discordLog.findUnique({
      where: { idempotencyKey: scopedIdem },
    });
    if (existing) {
      return {
        status: existing.status === "sent" ? 200 : 409,
        body: {
          success: existing.status === "sent",
          messageId: existing.messageId,
          discordMessageId: existing.discordMessageId,
          status: existing.status,
          deduplicated: true,
        },
      };
    }
  }

  // Daily Discord limit check
  const dailyCheck = await checkDailyDiscordLimit(context.application);
  if (!dailyCheck.allowed) {
    return {
      status: 429,
      body: {
        success: false,
        error: `Daily Discord message limit (${dailyCheck.limit}) reached for "${context.application.name}".`,
      },
      errorMessage: "Daily Discord limit reached",
    };
  }

  // Verify webhook exists, is active, and is assigned to this application
  const assignment = await prisma.applicationDiscordWebhook.findFirst({
    where: {
      applicationId: context.application.id,
      discordWebhook: { webhookId: data.webhookId },
    },
    include: { discordWebhook: true },
  });

  if (!assignment) {
    return {
      status: 403,
      body: {
        success: false,
        error: `Webhook "${data.webhookId}" not found or not assigned to this application.`,
      },
      errorMessage: "Webhook not assigned",
    };
  }

  const webhook = assignment.discordWebhook;
  if (!webhook.isActive) {
    return {
      status: 403,
      body: {
        success: false,
        error: `Webhook "${webhook.name}" is currently disabled.`,
      },
      errorMessage: "Webhook disabled",
    };
  }

  const messageId = generateDiscordMessageId();
  const result = await executeDiscordSend(webhook, data);

  await prisma.discordLog.create({
    data: {
      messageId,
      discordMessageId: result.discordMessageId || null,
      applicationId: context.application.id,
      apiKeyId: context.apiKey.id,
      discordWebhookId: webhook.id,
      idempotencyKey: scopedIdem || null,
      content: data.content ? data.content.slice(0, 500) : null,
      username: data.username || webhook.defaultUsername || null,
      embedsJson: data.embeds ? JSON.stringify(data.embeds) : null,
      status: result.ok ? "sent" : result.statusCode === 429 ? "rate_limited" : "failed",
      statusCode: result.statusCode,
      durationMs: result.durationMs,
      errorMessage: result.error || null,
    },
  });

  if (!result.ok) {
    return {
      status: result.statusCode === 429 ? 429 : 502,
      body: {
        success: false,
        messageId,
        status: result.statusCode === 429 ? "rate_limited" : "failed",
        error: result.error || "Discord webhook delivery failed.",
      },
      errorMessage: result.error,
    };
  }

  return {
    status: 200,
    body: {
      success: true,
      messageId,
      discordMessageId: result.discordMessageId || null,
      status: "sent",
    },
  };
}

function sanitizeEnvVal(val: string): string {
  return val.replace(/[\r\n"]/g, "");
}

/**
 * Persists Discord webhooks from the database into .env as DISCORD_WEBHOOK1_*, etc.
 * Silently no-ops on read-only filesystems.
 */
export async function syncDbDiscordWebhooksToEnv(): Promise<void> {
  try {
    const envPath = path.join(process.cwd(), ".env");
    if (!fs.existsSync(envPath)) return;

    const webhooks = await prisma.discordWebhook.findMany({
      orderBy: { createdAt: "asc" },
    });

    const rawEnv = fs.readFileSync(envPath, "utf8");
    const markerStart = "# --- AUTO-SYNCED DISCORD WEBHOOKS START ---";
    const markerEnd = "# --- AUTO-SYNCED DISCORD WEBHOOKS END ---";

    const cleanedEnv = rawEnv
      .replace(new RegExp(`\\r?\\n?${markerStart}[\\s\\S]*?${markerEnd}\\r?\\n?`, "g"), "")
      .trimEnd();

    if (webhooks.length === 0) {
      fs.writeFileSync(envPath, `${cleanedEnv}\n`, "utf8");
      return;
    }

    const lines: string[] = ["", markerStart];
    webhooks.forEach((wh, idx) => {
      const n = idx + 1;
      let plainUrl = "";
      try {
        plainUrl = decryptSecret(wh.encryptedUrl);
      } catch {
        plainUrl = "";
      }
      lines.push(`DISCORD_WEBHOOK${n}_ENABLED="${wh.isActive ? "true" : "false"}"`);
      lines.push(`DISCORD_WEBHOOK${n}_ID="${sanitizeEnvVal(wh.webhookId)}"`);
      lines.push(`DISCORD_WEBHOOK${n}_NAME="${sanitizeEnvVal(wh.name)}"`);
      lines.push(`DISCORD_WEBHOOK${n}_URL="${sanitizeEnvVal(plainUrl)}"`);
      if (wh.defaultUsername) {
        lines.push(`DISCORD_WEBHOOK${n}_USERNAME="${sanitizeEnvVal(wh.defaultUsername)}"`);
      }
      if (wh.defaultAvatarUrl) {
        lines.push(`DISCORD_WEBHOOK${n}_AVATAR="${sanitizeEnvVal(wh.defaultAvatarUrl)}"`);
      }
    });
    lines.push(markerEnd, "");

    fs.writeFileSync(envPath, `${cleanedEnv}\n${lines.join("\n")}`, "utf8");
  } catch {
    // Ignore on read-only filesystems
  }
}

/**
 * Restores DISCORD_WEBHOOK1_* .. DISCORD_WEBHOOK20_* from .env into the database if missing.
 */
export async function syncEnvDiscordWebhooks(): Promise<void> {
  for (let i = 1; i <= 20; i++) {
    const p = `DISCORD_WEBHOOK${i}_`;
    const url = process.env[`${p}URL`]?.trim();
    if (!url) continue;

    const check = validateDiscordWebhookUrl(url);
    if (!check.valid || !check.normalizedUrl) continue;

    const webhookId = process.env[`${p}ID`]?.trim() || generateWebhookPublicId();
    const existing = await prisma.discordWebhook.findUnique({
      where: { webhookId },
    });
    if (existing) continue;

    await prisma.discordWebhook.create({
      data: {
        webhookId,
        name: (process.env[`${p}NAME`] || `Discord Webhook ${i}`).trim(),
        encryptedUrl: encryptSecret(check.normalizedUrl),
        urlHint: maskDiscordWebhookUrl(check.normalizedUrl),
        defaultUsername: process.env[`${p}USERNAME`]?.trim() || null,
        defaultAvatarUrl: process.env[`${p}AVATAR`]?.trim() || null,
        isActive: process.env[`${p}ENABLED`] !== "false",
      },
    });
  }
}
