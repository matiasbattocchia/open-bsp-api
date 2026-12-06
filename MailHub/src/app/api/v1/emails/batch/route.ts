import { NextResponse } from "next/server";
import { z } from "zod";
import {
  authenticateApiRequest,
  buildRateLimitHeaders,
  checkDailyAppLimit,
  recordActivityLog,
} from "@/lib/api-auth";
import { prisma } from "@/lib/prisma";
import { resolveSmtpAccountForApp } from "@/lib/smtp/provider";
import { renderTemplateString } from "@/lib/templates/render";
import { findBlockedRecipients } from "@/lib/blocklist";
import { decryptApiPayload } from "@/lib/crypto";
import { processEmailQueue } from "@/lib/queue/worker";
import { handleCorsPreflight, withCors } from "@/lib/cors";

export const OPTIONS = handleCorsPreflight;

const batchRecipientSchema = z.object({
  to: z.string().email(),
  variables: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
    .optional(),
  subject: z.string().min(1).max(998).optional(),
  html: z.string().max(500_000).optional(),
  text: z.string().max(500_000).optional(),
  replyTo: z.string().email().optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
});

const batchSchema = z.object({
  recipients: z.array(batchRecipientSchema).min(1).max(100),
  templateId: z.string().optional(),
  templateSlug: z.string().optional(),
  subject: z.string().min(1).max(998).optional(),
  html: z.string().max(500_000).optional(),
  text: z.string().max(500_000).optional(),
  replyTo: z.string().email().optional(),
  scheduledAt: z.string().datetime().optional(),
});

export async function POST(req: Request) {
  const start = Date.now();
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || null;

  const auth = await authenticateApiRequest(req, "mail:send");
  if (!auth.ok || !auth.context) {
    await recordActivityLog({
      endpoint: "/api/v1/emails/batch",
      method: "POST",
      statusCode: auth.status || 401,
      durationMs: Date.now() - start,
      ipAddress: ip,
      errorMessage: auth.error,
    });
    return withCors(
      NextResponse.json(
        { success: false, error: auth.error },
        { status: auth.status || 401, headers: buildRateLimitHeaders(auth.rateLimit) }
      )
    );
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return withCors(
      NextResponse.json(
        { success: false, error: "Invalid JSON request body." },
        { status: 400, headers: buildRateLimitHeaders(auth.rateLimit) }
      )
    );
  }

  if (
    body &&
    typeof body === "object" &&
    "encryptedPayload" in body &&
    typeof (body as { encryptedPayload?: unknown }).encryptedPayload === "string"
  ) {
    try {
      body = decryptApiPayload(
        (body as { encryptedPayload: string }).encryptedPayload,
        auth.context.apiKey.keyHash
      );
    } catch {
      return withCors(
        NextResponse.json(
          { success: false, error: "Failed to decrypt encryptedPayload." },
          { status: 400, headers: buildRateLimitHeaders(auth.rateLimit) }
        )
      );
    }
  }

  const parsed = batchSchema.safeParse(body);
  if (!parsed.success) {
    return withCors(
      NextResponse.json(
        {
          success: false,
          error: "Validation failed",
          details: parsed.error.flatten().fieldErrors,
        },
        { status: 400, headers: buildRateLimitHeaders(auth.rateLimit) }
      )
    );
  }

  const data = parsed.data;
  const dailyCheck = await checkDailyAppLimit(auth.context.application);
  if (dailyCheck.usedToday + data.recipients.length > dailyCheck.limit) {
    return withCors(
      NextResponse.json(
        {
          success: false,
          error: `Batch of ${data.recipients.length} exceeds remaining daily application limit (${Math.max(0, dailyCheck.limit - dailyCheck.usedToday)} remaining of ${dailyCheck.limit}).`,
        },
        { status: 429, headers: buildRateLimitHeaders(auth.rateLimit) }
      )
    );
  }

  const smtpAccount = await resolveSmtpAccountForApp(auth.context.application.smtpAccountId);
  if (!smtpAccount) {
    return withCors(
      NextResponse.json(
        {
          success: false,
          error: "No active SMTP account with remaining daily quota is available.",
        },
        { status: 503, headers: buildRateLimitHeaders(auth.rateLimit) }
      )
    );
  }

  let template: {
    id: string;
    subject: string;
    htmlContent: string;
    textContent: string | null;
  } | null = null;

  if (data.templateId || data.templateSlug) {
    template = await prisma.emailTemplate.findFirst({
      where: data.templateId ? { id: data.templateId } : { slug: data.templateSlug },
      select: { id: true, subject: true, htmlContent: true, textContent: true },
    });
    if (!template) {
      return withCors(
        NextResponse.json(
          { success: false, error: "Email template not found." },
          { status: 404, headers: buildRateLimitHeaders(auth.rateLimit) }
        )
      );
    }
  }

  // Check blocklist across all recipients
  const allEmails = data.recipients.map((r) => r.to);
  const blockedList = new Set(await findBlockedRecipients(allEmails));

  const scheduledDate = data.scheduledAt ? new Date(data.scheduledAt) : null;
  const queuedIds: string[] = [];
  const skippedBlocked: string[] = [];
  const deduplicatedIds: string[] = [];

  for (const item of data.recipients) {
    const normalizedTo = item.to.trim().toLowerCase();
    if (blockedList.has(normalizedTo)) {
      skippedBlocked.push(normalizedTo);
      continue;
    }

    const scopedIdem = item.idempotencyKey
      ? `${auth.context.application.id}:${item.idempotencyKey}`
      : null;

    if (scopedIdem) {
      const existing = await prisma.emailLog.findUnique({
        where: { idempotencyKey: scopedIdem },
        select: { id: true },
      });
      if (existing) {
        deduplicatedIds.push(existing.id);
        continue;
      }
    }

    const vars = item.variables || {};
    const subject =
      item.subject ||
      data.subject ||
      (template ? renderTemplateString(template.subject, vars, false) : "");
    const html =
      item.html ??
      data.html ??
      (template ? renderTemplateString(template.htmlContent, vars, true) : undefined);
    const text =
      item.text ??
      data.text ??
      (template?.textContent
        ? renderTemplateString(template.textContent, vars, false)
        : undefined);

    if (!subject || (!html && !text)) {
      return withCors(
        NextResponse.json(
          {
            success: false,
            error: `Recipient "${item.to}" is missing subject or html/text content (or a template).`,
          },
          { status: 400, headers: buildRateLimitHeaders(auth.rateLimit) }
        )
      );
    }

    const job = await prisma.emailLog.create({
      data: {
        applicationId: auth.context.application.id,
        apiKeyId: auth.context.apiKey.id,
        smtpAccountId: smtpAccount.id,
        templateId: template?.id || null,
        idempotencyKey: scopedIdem,
        fromEmail: smtpAccount.senderEmail,
        fromName: smtpAccount.senderName,
        toEmails: JSON.stringify([normalizedTo]),
        replyTo: item.replyTo || data.replyTo || null,
        subject,
        htmlContent: html || null,
        textContent: text || null,
        status: "queued",
        scheduledAt: scheduledDate,
      },
      select: { id: true },
    });

    queuedIds.push(job.id);
  }

  // Trigger queue worker immediately in background if not scheduled for future
  const isFuture = scheduledDate && scheduledDate.getTime() > Date.now() + 5_000;
  if (!isFuture && queuedIds.length > 0) {
    processEmailQueue(Math.min(queuedIds.length, 25)).catch(() => {});
  }

  await recordActivityLog({
    applicationId: auth.context.application.id,
    apiKeyId: auth.context.apiKey.id,
    endpoint: "/api/v1/emails/batch",
    method: "POST",
    statusCode: 202,
    durationMs: Date.now() - start,
    ipAddress: ip,
  });

  return withCors(
    NextResponse.json(
      {
        success: true,
        status: "queued",
        queuedCount: queuedIds.length,
        queuedIds,
        skippedBlocked,
        deduplicatedIds,
      },
      { status: 202, headers: buildRateLimitHeaders(auth.rateLimit) }
    )
  );
}
