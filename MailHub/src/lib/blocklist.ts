import { prisma } from "@/lib/prisma";
import { isEmailAuthorized } from "@/lib/env";

/**
 * Checks a list of recipient email addresses against the BlockedRecipient table.
 * Emails listed in AUTHORIZED_EMAILS are always exempt and can never be blocked.
 * Returns any matching blocked email addresses (lowercase).
 */
export async function findBlockedRecipients(emails: string[]): Promise<string[]> {
  const normalized = Array.from(
    new Set(
      emails
        .map((e) => e.trim().toLowerCase())
        .filter((e) => Boolean(e) && !isEmailAuthorized(e))
    )
  );
  if (normalized.length === 0) return [];

  const blocked = await prisma.blockedRecipient.findMany({
    where: { email: { in: normalized } },
    select: { email: true },
  });

  return blocked.map((b) => b.email);
}
