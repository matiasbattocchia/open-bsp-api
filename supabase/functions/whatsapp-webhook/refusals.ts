import type { SupabaseClient } from "@supabase/supabase-js";
import * as log from "../_shared/logger.ts";
import type { Database } from "../_shared/supabase.ts";
import type { OrganizationAddressIssue } from "../_shared/types/extra_types.ts";
import type { WebhookStatus } from "../_shared/types/status_types.ts";

type Client = SupabaseClient<Database>;

/**
 * Two refusals in a message's status are the account's, not the message's:
 *
 * - 131042: Meta refused a paid message (a template) for the account's
 *   billing — no payment method, unsettled payments, its currency not set —
 *   saying where to fix it. The refusal is the only word of it: a Tech
 *   Provider can't read an account's payment method (primary_funding_id is a
 *   Solution Partner's). Its issue is `payment`, Meta's sentence and its
 *   link. A charged message that goes through after says it can pay again,
 *   and clears it.
 * - 131031: Meta locked the account, for a policy violation or a two-step
 *   verification PIN that doesn't match. Meta takes the account's messages
 *   and refuses them in their statuses, with no account event, so the
 *   refusal is the only word of this too. Its issue is `locked`. A message
 *   sent after says the lock is over, and clears it: `sent`, as a `delivered`
 *   or a `read` for a message sent before the lock can arrive after it.
 *
 * Either keeps the account connected, as its contacts' messages still
 * arrive: its owners hear of it once (notify_address_issue), the app shows
 * it. A lock is worse than a refused payment, and replaces it; neither
 * replaces another issue (a dead token: worse, and told already).
 */
const PAYMENT = 131042;
const LOCKED = 131031;

type Refusal = { at: number; detail?: string; url?: string };

/** What one webhook's statuses say of an account, and when. */
export type Refusals = {
  organization_id: string;
  address: string;
  payment?: Refusal;
  paid?: number;
  locked?: Refusal;
  sent?: number;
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

/** Notes what a status says of its account, if anything. */
export function noteRefusals(
  refusals: Map<string, Refusals>,
  organization_id: string,
  address: string,
  status: WebhookStatus,
): void {
  const at = parseInt(status.timestamp) * 1000;
  const failed = status.status === "failed";
  const refused = (code: number) =>
    failed ? status.errors?.find((error) => error.code === code) : undefined;
  const payment = refused(PAYMENT);
  const locked = refused(LOCKED);
  const paid = !failed && status.pricing?.type === "regular";
  const sent = status.status === "sent";
  if (!payment && !locked && !paid && !sent) return;

  const key = `${organization_id}|${address}`;
  const noted = refusals.get(key) ?? { organization_id, address };
  if (payment && !(noted.payment && noted.payment.at > at)) {
    noted.payment = {
      at,
      detail: withoutLinks(payment.error_data?.details ?? "") ||
        payment.message || undefined,
      url: payment.href || undefined,
    };
  }
  if (locked && !(noted.locked && noted.locked.at > at)) {
    noted.locked = {
      at,
      detail: locked.error_data?.details || locked.message || undefined,
    };
  }
  if (paid && !(noted.paid && noted.paid > at)) noted.paid = at;
  if (sent && !(noted.sent && noted.sent > at)) noted.sent = at;
  refusals.set(key, noted);
}

/**
 * Keeps on each account what its statuses said, the latest word winning: a
 * refusal sets its issue where it may (see above); what went through after
 * clears it.
 */
export async function recordRefusals(
  client: Client,
  refusals: Map<string, Refusals>,
): Promise<void> {
  for (const noted of refusals.values()) {
    const { organization_id, address, payment, paid, locked, sent } = noted;
    const account = (issue: OrganizationAddressIssue | null) =>
      client
        .from("organizations_addresses")
        .update({ issue })
        .eq("organization_id", organization_id)
        .eq("service", "whatsapp")
        .eq("address", address);

    const errors = [];

    if (locked && !(sent && sent > locked.at)) {
      const { error } = await account({
        reason: "locked",
        ...(locked.detail && { detail: locked.detail }),
      }).or("issue.is.null,issue->>reason.in.(payment,locked)");
      errors.push(error);
    } else if (sent) {
      const { error } = await account(null).eq("issue->>reason", "locked");
      errors.push(error);
    }

    if (payment && !(paid && paid > payment.at)) {
      const { error } = await account({
        reason: "payment",
        ...(payment.detail && { detail: payment.detail }),
        ...(payment.url && { url: payment.url }),
      }).or("issue.is.null,issue->>reason.eq.payment");
      errors.push(error);
    } else if (paid) {
      const { error } = await account(null).eq("issue->>reason", "payment");
      errors.push(error);
    }

    for (const error of errors) {
      if (error) {
        log.warn("Could not keep what the account's statuses said", {
          organization_id,
          address,
          error: error.message,
        });
      }
    }
  }
}
