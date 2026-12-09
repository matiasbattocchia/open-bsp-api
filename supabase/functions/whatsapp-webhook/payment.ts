import type { SupabaseClient } from "@supabase/supabase-js";
import * as log from "../_shared/logger.ts";
import type { Database } from "../_shared/supabase.ts";
import type { OrganizationAddressIssue } from "../_shared/types/extra_types.ts";
import type { WebhookStatus } from "../_shared/types/status_types.ts";

type Client = SupabaseClient<Database>;

/**
 * WhatsApp's 131042: Meta refused a paid message (a template) for the
 * account's billing — no payment method, unsettled payments, its currency
 * not set — saying where to fix it. The refusal is the only word of it: a
 * Tech Provider can't read an account's payment method (primary_funding_id
 * is a Solution Partner's). The account still answers within its contacts'
 * 24-hour windows, so it stays connected, its issue saying it can't pay
 * (`payment`, Meta's sentence and its link): its owners hear of it once
 * (notify_address_issue), the app shows it. A charged message that goes
 * through after says it can again, and clears it.
 */
const PAYMENT = 131042;

/** What one webhook's statuses say of an account's billing, and when. */
export type Billing = {
  organization_id: string;
  address: string;
  refused?: { at: number; detail?: string; url?: string };
  paid?: number;
};

/**
 * Meta's words for a refusal, less the sentence that sends to a link ("Visit
 * https://… to resolve this issue."): the link is the issue's url, which the
 * account's card and the email show as a button.
 */
export function withoutLinks(text: string): string {
  return text
    .split(/(?<=\.)\s+/)
    .filter((sentence) => !/https?:\/\//.test(sentence))
    .join(" ");
}

/** Notes what a status says of its account's billing, if anything. */
export function noteBilling(
  billing: Map<string, Billing>,
  organization_id: string,
  address: string,
  status: WebhookStatus,
): void {
  const at = parseInt(status.timestamp) * 1000;
  const refusal = status.status === "failed"
    ? status.errors?.find((error) => error.code === PAYMENT)
    : undefined;
  const paid = status.status !== "failed" &&
    status.pricing?.type === "regular";
  if (!refusal && !paid) return;

  const key = `${organization_id}|${address}`;
  const noted = billing.get(key) ?? { organization_id, address };
  if (refusal && !(noted.refused && noted.refused.at > at)) {
    noted.refused = {
      at,
      detail: withoutLinks(refusal.error_data?.details ?? "") ||
        refusal.message || undefined,
      url: refusal.href || undefined,
    };
  }
  if (paid && !(noted.paid && noted.paid > at)) noted.paid = at;
  billing.set(key, noted);
}

/**
 * Keeps on each account what its statuses said, the latest word winning: a
 * refusal sets the issue, unless another one is there (a lock, a dead token:
 * worse, and told already); a charged message clears it.
 */
export async function recordBilling(
  client: Client,
  billing: Map<string, Billing>,
): Promise<void> {
  for (const { organization_id, address, refused, paid } of billing.values()) {
    const account = client
      .from("organizations_addresses")
      .update({
        issue: refused && !(paid && paid > refused.at)
          ? {
            reason: "payment",
            ...(refused.detail && { detail: refused.detail }),
            ...(refused.url && { url: refused.url }),
          } satisfies OrganizationAddressIssue
          : null,
      })
      .eq("organization_id", organization_id)
      .eq("service", "whatsapp")
      .eq("address", address);

    const { error } = refused && !(paid && paid > refused.at)
      ? await account.or("issue.is.null,issue->>reason.eq.payment")
      : await account.eq("issue->>reason", "payment");

    if (error) {
      log.warn("Could not keep the account's billing", {
        organization_id,
        address,
        error: error.message,
      });
    }
  }
}
