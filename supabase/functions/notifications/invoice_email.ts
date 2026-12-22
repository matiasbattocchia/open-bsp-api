import type { Database } from "../_shared/supabase.ts";
import type { Email } from "../_shared/email.ts";
import { APP_URL } from "../_shared/urls.ts";

export type InvoiceNoticeRow =
  Database["billing"]["Tables"]["invoices_notices"]["Row"];

type Invoice = {
  number: number;
  currency: string;
  /** What its payments have not covered, before tax. */
  due: number;
  /** A charge for it was refused. */
  refused: boolean;
};

/** An amount as the app shows it: "$6.20", or "6.20 EUR". */
function money(amount: number, currency: string) {
  const figure = amount.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return currency === "USD" ? `$${figure}` : `${figure} ${currency}`;
}

function day(date: string) {
  return new Date(date).toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });
}

/** A plan by its id, as the app shows it: "Starter". */
function planName(id: string) {
  return `${id[0].toUpperCase()}${id.slice(1)}`;
}

/**
 * The email for a notice about an unpaid invoice, the same for every owner.
 * `plan_id` is the paid plan the organization keeps by paying, or the one it
 * lost, and null when it had left it already; `owed` is all it owes.
 */
export function invoiceEmail(
  org: string,
  { kind, due_on }: InvoiceNoticeRow,
  { number, currency, due, refused }: Invoice,
  { plan_id, owed }: { plan_id: string | null; owed: number },
): Omit<Email, "to"> {
  const amount = `${money(due, currency)} before tax`;
  const plan = plan_id && planName(plan_id);

  if (kind === "moved") {
    return {
      subject: `${org} moved to the Free plan`,
      lines: [
        `Invoice ${number} was not paid by ${
          day(due_on)
        }, so ${org} moved from ${plan} to Free.`,
        "Free's limits apply now. Past its messages, sending pauses until the next billing period; incoming messages keep arriving.",
        `${org} owes ${
          money(owed, currency)
        } before tax: ${plan} for the days it was in use, and any extra messages and storage.`,
        `To go back to ${plan}, choose it in Settings → Plans: what is owed is paid together with it.`,
      ],
      action: { label: "See plans", url: `${APP_URL}/settings/plans` },
    };
  }

  const deadline = plan
    ? `Pay it by ${day(due_on)}, or ${org} moves from ${plan} to Free.`
    : `Pay it by ${day(due_on)}.`;
  const action = { label: "Pay", url: `${APP_URL}/settings/billing` };

  if (kind === "reminder") {
    return {
      subject: `Pay ${org}'s invoice ${number} by ${day(due_on)}`,
      lines: [`Invoice ${number} is still unpaid: ${amount}.`, deadline],
      action,
    };
  }

  return {
    subject: refused
      ? `The payment of ${org}'s invoice ${number} was refused`
      : `${org} has an invoice to pay`,
    lines: [
      refused
        ? `The saved payment method refused ${org}'s invoice ${number}: ${amount}. It can be paid with that one or another.`
        : `${org}'s invoice ${number} is ready: ${amount}.`,
      deadline,
    ],
    action,
  };
}
