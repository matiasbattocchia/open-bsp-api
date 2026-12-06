import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { resolveSmtpAccountForApp, sendViaSmtp } from "@/lib/smtp/provider";
import { renderTemplateString } from "@/lib/templates/render";
import { checkDailyAppLimit, type AuthenticatedApiContext } from "@/lib/api-auth";
import { findBlockedRecipients } from "@/lib/blocklist";
import { decryptApiPayload } from "@/lib/crypto";

const attachmentSchema = z.object({
  filename: z.string().min(1).max(255),
  content: z.string().max(5_000_000).optional(), // ~3.7MB base64 limit per attachment
  encoding: z.enum(["base64", "utf-8"]).optional(),
  contentType: z.string().max(120).optional(),
});

const recipientField = z.union([
  z.string().email(),
  z.array(z.string().email()).min(1).max(50),
]);

export const sendEmailSchema = z.object({
  to: recipientField,
  cc: recipientField.optional(),
  bcc: recipientField.optional(),
  replyTo: z.string().email().optional(),
  subject: z.string().min(1).max(998).optional(),
  html: z.string().max(500_000).optional(),
  text: z.string().max(500_000).optional(),
  templateId: z.string().optional(),
  templateSlug: z.string().optional(),
  variables: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
  attachments: z.array(attachmentSchema).max(10).optional(),
  scheduledAt: z.string().datetime().optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
});

function normalizeRecipients(val?: string | string[]): string[] {
  if (!val) return [];
  return Array.isArray(val) ? val : [val];
}

export async function dispatchApiEmail(
  req: Request,
  context: AuthenticatedApiContext,
  rawBody: unknown
): Promise<{
  status: number;
  body: Record<string, unknown>;
  emailLogId?: string;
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
        body: {
          success: false,
          error: "Failed to decrypt encryptedPayload. Ensure AES-256-GCM with sha256(API_KEY) is used.",
        },
        errorMessage: "Payload decryption failed",
      };
    }
  }

  const parsed = sendEmailSchema.safeParse(effectiveBody);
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
  const to = normalizeRecipients(data.to);
  const cc = normalizeRecipients(data.cc);
  const bcc = normalizeRecipients(data.bcc);

  if (to.length + cc.length + bcc.length > 50) {
    return {
      status: 400,
      body: {
        success: false,
        error: "Total recipients (to + cc + bcc) cannot exceed 50 per request.",
      },
      errorMessage: "Recipient limit exceeded",
    };
  }

  // Blocklist check
  const blocked = await findBlockedRecipients([...to, ...cc, ...bcc]);
  if (blocked.length > 0) {
    return {
      status: 403,
      body: {
        success: false,
        error: `Recipient email is blocked: ${blocked.join(", ")}`,
      },
      errorMessage: `Blocked recipient: ${blocked.join(", ")}`,
    };
  }

  // Idempotency check
  const headerIdem = req.headers.get("idempotency-key")?.trim();
  const idempotencyKey = data.idempotencyKey || headerIdem || undefined;
  const scopedIdempotencyKey = idempotencyKey
    ? `${context.application.id}:${idempotencyKey}`
    : undefined;

  if (scopedIdempotencyKey) {
    const existing = await prisma.emailLog.findUnique({
      where: { idempotencyKey: scopedIdempotencyKey },
    });
    if (existing) {
      return {
        status: 200,
        body: {
          success: existing.status === "accepted" || existing.status === "queued" || existing.status === "retrying",
          id: existing.id,
          messageId: existing.smtpMessageId,
          status: existing.status,
          smtpAccepted: existing.smtpAccepted,
          deduplicated: true,
        },
        emailLogId: existing.id,
      };
    }
  }

  // Daily application limit check
  const dailyCheck = await checkDailyAppLimit(context.application);
  if (!dailyCheck.allowed) {
    return {
      status: 429,
      body: {
        success: false,
        error: `Daily email limit (${dailyCheck.limit}) reached for application "${context.application.name}".`,
      },
      errorMessage: "Daily email limit reached",
    };
  }

  // Resolve SMTP account
  const smtpAccount = await resolveSmtpAccountForApp(context.application.smtpAccountId);
  if (!smtpAccount) {
    return {
      status: 503,
      body: {
        success: false,
        error: "No active SMTP account is configured for this application or as a default.",
      },
      errorMessage: "No active SMTP account configured",
    };
  }

  // Resolve template if provided
  let subject = data.subject || "";
  let html = data.html;
  let text = data.text;
  let resolvedTemplateId: string | null = null;

  if (data.templateId || data.templateSlug) {
    const template = await prisma.emailTemplate.findFirst({
      where: data.templateId
        ? { id: data.templateId }
        : { slug: data.templateSlug },
    });

    if (!template) {
      return {
        status: 404,
        body: {
          success: false,
          error: "Email template not found.",
        },
        errorMessage: "Template not found",
      };
    }

    resolvedTemplateId = template.id;
    const vars = data.variables || {};
    subject = subject || renderTemplateString(template.subject, vars, false);
    html = html ?? renderTemplateString(template.htmlContent, vars, true);
    text =
      text ??
      (template.textContent
        ? renderTemplateString(template.textContent, vars, false)
        : undefined);
  }

  if (!subject) {
    return {
      status: 400,
      body: {
        success: false,
        error: "Subject is required when not using a template.",
      },
      errorMessage: "Missing subject",
    };
  }

  if (!html && !text) {
    return {
      status: 400,
      body: {
        success: false,
        error: "Either html, text, or a valid template must be provided.",
      },
      errorMessage: "Missing email body",
    };
  }

  const scheduledDate = data.scheduledAt ? new Date(data.scheduledAt) : null;
  const isFutureSchedule = scheduledDate && scheduledDate.getTime() > Date.now() + 5_000;

  // Create EmailLog record first (acts as persistent job & audit record)
  const emailLog = await prisma.emailLog.create({
    data: {
      applicationId: context.application.id,
      apiKeyId: context.apiKey.id,
      smtpAccountId: smtpAccount.id,
      templateId: resolvedTemplateId,
      idempotencyKey: scopedIdempotencyKey || null,
      fromEmail: smtpAccount.senderEmail,
      fromName: smtpAccount.senderName,
      toEmails: JSON.stringify(to),
      ccEmails: cc.length > 0 ? JSON.stringify(cc) : null,
      bccEmails: bcc.length > 0 ? JSON.stringify(bcc) : null,
      replyTo: data.replyTo || null,
      subject,
      htmlContent: html || null,
      textContent: text || null,
      attachmentsJson: data.attachments ? JSON.stringify(data.attachments) : null,
      status: isFutureSchedule ? "queued" : "processing",
      scheduledAt: scheduledDate,
      lockedAt: isFutureSchedule ? null : new Date(),
    },
  });

  if (isFutureSchedule) {
    return {
      status: 202,
      body: {
        success: true,
        id: emailLog.id,
        status: "queued",
        smtpAccepted: false,
        scheduledAt: scheduledDate.toISOString(),
        message: "Email scheduled in persistent job queue.",
      },
      emailLogId: emailLog.id,
    };
  }

  // Send immediately via Nodemailer
  const startTime = Date.now();
  const result = await sendViaSmtp(smtpAccount, {
    to,
    cc,
    bcc,
    replyTo: data.replyTo,
    subject,
    html,
    text,
    attachments: data.attachments,
  });
  const durationMs = Date.now() - startTime;

  if (result.accepted) {
    await prisma.emailLog.update({
      where: { id: emailLog.id },
      data: {
        status: "accepted",
        smtpAccepted: true,
        smtpMessageId: result.messageId || null,
        smtpResponse: result.response || null,
        sentAt: new Date(),
        lockedAt: null,
        durationMs,
      },
    });

    return {
      status: 200,
      body: {
        success: true,
        id: emailLog.id,
        messageId: result.messageId || null,
        status: "accepted",
        smtpAccepted: true,
        note: "Email was accepted by the SMTP server for delivery.",
      },
      emailLogId: emailLog.id,
    };
  }

  // Transient error -> queue for automatic retry
  if (result.isTransient) {
    const nextRetryAt = new Date(Date.now() + 30_000);
    await prisma.emailLog.update({
      where: { id: emailLog.id },
      data: {
        status: "retrying",
        retryCount: 1,
        nextRetryAt,
        errorMessage: result.error || "Transient SMTP error",
        lockedAt: null,
        durationMs,
      },
    });

    return {
      status: 202,
      body: {
        success: true,
        id: emailLog.id,
        status: "retrying",
        smtpAccepted: false,
        nextRetryAt: nextRetryAt.toISOString(),
        error: result.error,
        message: "Transient SMTP error; email queued for automatic retry.",
      },
      emailLogId: emailLog.id,
      errorMessage: result.error,
    };
  }

  await prisma.emailLog.update({
    where: { id: emailLog.id },
    data: {
      status: "failed",
      errorMessage: result.error || "SMTP send failed",
      lockedAt: null,
      durationMs,
    },
  });

  return {
    status: 502,
    body: {
      success: false,
      id: emailLog.id,
      status: "failed",
      smtpAccepted: false,
      error: result.error || "SMTP server rejected the email.",
    },
    emailLogId: emailLog.id,
    errorMessage: result.error,
  };
}
