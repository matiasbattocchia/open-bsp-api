import { prisma } from "@/lib/prisma";
import { resolveSmtpAccountForApp, sendViaSmtp, type SmtpAttachment } from "@/lib/smtp/provider";
import { findBlockedRecipients } from "@/lib/blocklist";
import { runAutoBackupIfDue } from "@/lib/backup-scheduler";
import { sendNotificationAlert } from "@/lib/notifications";

const RETRY_DELAYS_MS = [30_000, 120_000, 600_000]; // 30s, 2m, 10m

const globalForWorker = globalThis as unknown as {
  queueWorkerStarted: boolean | undefined;
  queueWorkerRunning: boolean | undefined;
};

/**
 * Processes due scheduled emails and failed-email retries with atomic locking
 * so duplicate sends cannot occur even under concurrent triggers.
 */
export async function processEmailQueue(batchSize: number = 20): Promise<{
  processed: number;
  accepted: number;
  retrying: number;
  failed: number;
}> {
  if (globalForWorker.queueWorkerRunning) {
    return { processed: 0, accepted: 0, retrying: 0, failed: 0 };
  }

  globalForWorker.queueWorkerRunning = true;
  let processed = 0;
  let accepted = 0;
  let retrying = 0;
  let failed = 0;

  try {
    const now = new Date();
    const lockTimeout = new Date(now.getTime() - 2 * 60_000); // release stale locks > 2m

    const candidates = await prisma.emailLog.findMany({
      where: {
        OR: [
          {
            status: "queued",
            OR: [{ scheduledAt: null }, { scheduledAt: { lte: now } }],
          },
          {
            status: "retrying",
            nextRetryAt: { lte: now },
          },
        ],
        AND: [
          {
            OR: [{ lockedAt: null }, { lockedAt: { lt: lockTimeout } }],
          },
        ],
      },
      orderBy: { createdAt: "asc" },
      take: batchSize,
    });

    for (const job of candidates) {
      // Atomic claim: only proceed if we successfully transition lockedAt & status
      const claim = await prisma.emailLog.updateMany({
        where: {
          id: job.id,
          status: job.status,
          OR: [{ lockedAt: null }, { lockedAt: { lt: lockTimeout } }],
        },
        data: {
          status: "processing",
          lockedAt: new Date(),
        },
      });

      if (claim.count === 0) {
        continue; // Already claimed by another worker
      }

      processed += 1;
      const startTime = Date.now();

      // Resolve active SMTP account with daily-limit auto-switching
      const account = await resolveSmtpAccountForApp(job.smtpAccountId);

      if (!account || !account.isActive) {
        await prisma.emailLog.update({
          where: { id: job.id },
          data: {
            status: "failed",
            errorMessage: "No active SMTP account with remaining daily quota available",
            lockedAt: null,
            durationMs: Date.now() - startTime,
          },
        });
        failed += 1;
        continue;
      }

      if (account.id !== job.smtpAccountId) {
        await prisma.emailLog.update({
          where: { id: job.id },
          data: {
            smtpAccountId: account.id,
            fromEmail: account.senderEmail,
            fromName: account.senderName,
          },
        });
      }

      const to = JSON.parse(job.toEmails) as string[];
      const cc = job.ccEmails ? (JSON.parse(job.ccEmails) as string[]) : undefined;
      const bcc = job.bccEmails ? (JSON.parse(job.bccEmails) as string[]) : undefined;

      const blocked = await findBlockedRecipients([...to, ...(cc || []), ...(bcc || [])]);
      if (blocked.length > 0) {
        await prisma.emailLog.update({
          where: { id: job.id },
          data: {
            status: "failed",
            errorMessage: `Recipient email is blocked: ${blocked.join(", ")}`,
            lockedAt: null,
            durationMs: Date.now() - startTime,
          },
        });
        failed += 1;
        continue;
      }
      const attachments = job.attachmentsJson
        ? (JSON.parse(job.attachmentsJson) as SmtpAttachment[])
        : undefined;

      const result = await sendViaSmtp(account, {
        to,
        cc,
        bcc,
        replyTo: job.replyTo || undefined,
        subject: job.subject,
        html: job.htmlContent || undefined,
        text: job.textContent || undefined,
        attachments,
      });

      const durationMs = Date.now() - startTime;

      if (result.accepted) {
        await prisma.emailLog.update({
          where: { id: job.id },
          data: {
            status: "accepted",
            smtpAccepted: true,
            smtpMessageId: result.messageId || null,
            smtpResponse: result.response || null,
            errorMessage: null,
            sentAt: new Date(),
            lockedAt: null,
            durationMs,
          },
        });
        accepted += 1;
      } else {
        const nextCount = job.retryCount + 1;
        if (result.isTransient && nextCount <= job.maxRetries) {
          const delayMs = RETRY_DELAYS_MS[Math.min(nextCount - 1, RETRY_DELAYS_MS.length - 1)];
          await prisma.emailLog.update({
            where: { id: job.id },
            data: {
              status: "retrying",
              retryCount: nextCount,
              nextRetryAt: new Date(Date.now() + delayMs),
              errorMessage: result.error || "Transient SMTP error",
              lockedAt: null,
              durationMs,
            },
          });
          retrying += 1;
        } else {
          await prisma.emailLog.update({
            where: { id: job.id },
            data: {
              status: "failed",
              retryCount: nextCount,
              errorMessage: result.error || "SMTP send failed",
              lockedAt: null,
              durationMs,
            },
          });
          failed += 1;
          sendNotificationAlert({
            kind: "email_failure",
            title: "Email delivery failed",
            message: `Subject: ${job.subject || "(no subject)"}\nError: ${result.error || "SMTP send failed"}`,
            severity: "error",
            dedupeKey: `email-fail:${job.id}`,
          }).catch(() => { });
        }
      }
    }
  } finally {
    globalForWorker.queueWorkerRunning = false;
  }

  return { processed, accepted, retrying, failed };
}

/**
 * Starts the in-process background queue timer (runs every 15 seconds).
 */
export function startBackgroundWorker(): void {
  if (globalForWorker.queueWorkerStarted) return;
  globalForWorker.queueWorkerStarted = true;

  const timer = setInterval(() => {
    processEmailQueue().catch((err) => {
      console.error("[Mailhub Queue Worker] Error:", err);
    });
    runAutoBackupIfDue().catch((err) => {
      console.error("[Mailhub Auto-Backup] Error:", err);
    });
  }, 15_000);

  if (typeof timer.unref === "function") {
    timer.unref();
  }
}
