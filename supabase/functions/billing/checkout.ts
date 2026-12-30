import type { SupabaseClient } from "@supabase/supabase-js";
import {
  chargeSaved,
  createCheckoutSession,
  DODO_MODE,
  DodoError,
  type DodoPayment,
  getPayment,
  takesPayments,
} from "../_shared/dodo.ts";
import type { Database } from "../_shared/supabase.ts";
import { APP_URL } from "../_shared/urls.ts";
import { describeLines, type InvoiceLine, toCents } from "./lines.ts";
import { activePlan, PlanChangeError, upgradeInvoice } from "./plans.ts";
import { paymentSucceeded } from "./settle.ts";

type Client = SupabaseClient<Database>;

export type Checkout = {
  /**
   * Where to pay; null when the saved payment method is paying it. What it
   * pays for shows in the organization's plan and invoices once it lands.
   */
  checkout_url: string | null;
  /** Which of Dodo Payments' two worlds to open it in. */
  mode: "test" | "live";
  /** The saved payment method was refused: it is to pay with another. */
  declined: boolean;
};

/** How long the answer waits for a charge to the saved payment method. */
const CHARGE_WAIT_MS = 15_000;
const CHARGE_POLL_MS = 1_500;

/** What a checkout charges: the one invoice it pays. */
type Charge = { amount: number; currency: string; description: string };

/** What a checkout is for, as billing.checkouts keeps it. */
type Purpose = Omit<
  Database["billing"]["Tables"]["checkouts"]["Insert"],
  "id" | "organization_id" | "agent_id" | "currency" | "amount"
>;

/** An upgrade, with every unpaid invoice taken in (billing.upgrade_invoice). */
async function upgradeCharge(
  db: Client,
  organization_id: string,
  plan_id: string,
): Promise<Charge & { purpose: Purpose }> {
  const plan = await activePlan(db, plan_id);
  const upgrade = await upgradeInvoice(db, { organization_id, plan_id });
  const { currency, subtotal, items } = upgrade;

  return {
    currency,
    amount: subtotal,
    description: describeLines(items as InvoiceLine[]),
    purpose: {
      plan_id,
      price: plan.price,
      quoted_at: upgrade.quoted_at,
      period_start: upgrade.period_start,
      period_end: upgrade.period_end,
      items,
      counted: upgrade.counted,
    },
  };
}

/** What an unpaid invoice owes. */
async function invoiceCharge(
  db: Client,
  organization_id: string,
  invoice_id: string,
): Promise<Charge & { purpose: Purpose }> {
  const { data: invoice } = await db
    .schema("billing")
    .from("invoices")
    .select(
      "id, number, currency, subtotal, awaits_payment, payments(amount, status), invoices_items(type, plan_id, product_id, amount, period_start, period_end)",
    )
    .eq("organization_id", organization_id)
    .eq("id", invoice_id)
    .eq("status", "issued")
    .maybeSingle()
    .throwOnError();

  if (!invoice) {
    throw new PlanChangeError(`No unpaid invoice ${invoice_id}`, 404);
  }

  if (!invoice.awaits_payment) {
    throw new PlanChangeError(
      "The invoice is about to be charged to the saved payment method",
      409,
    );
  }

  const paid = invoice.payments
    .filter((p) => p.status === "succeeded")
    .reduce((sum, p) => sum + p.amount, 0);

  return {
    currency: invoice.currency,
    amount: toCents(invoice.subtotal - paid),
    description: `Invoice ${invoice.number}: ${
      describeLines(invoice.invoices_items)
    }`,
    purpose: { invoice_id: invoice.id },
  };
}

/** Whether a payment is still being made: nothing says yet how it went. */
function isUnderway({ status }: DodoPayment): boolean {
  return !status || status === "processing";
}

/**
 * Charges a checkout to the saved payment method and waits for how it goes,
 * for a while: past it, the webhook settles it. Returns whether it is to be
 * paid with another one.
 */
async function isDeclined(
  db: Client,
  dodo_subscription_id: string,
  checkout_id: string,
  charge: Charge,
): Promise<boolean> {
  let payment_id: string;

  try {
    ({ payment_id } = await chargeSaved(dodo_subscription_id, {
      ...charge,
      purpose: { checkout_id },
      idempotencyKey: checkout_id,
    }));
  } catch (error) {
    if (!(error instanceof DodoError)) throw error;

    if (error.status === 409) {
      throw new PlanChangeError(
        "Another payment is being made: try again in a minute",
        409,
      );
    }

    if (error.isRefusal) return true;

    throw error;
  }

  const deadline = Date.now() + CHARGE_WAIT_MS;
  let payment = await getPayment(payment_id);

  while (isUnderway(payment) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, CHARGE_POLL_MS));
    payment = await getPayment(payment_id);
  }

  if (payment.status === "succeeded") await paymentSucceeded(db, payment);

  return payment.status !== "succeeded" && !isUnderway(payment);
}

/**
 * Has one invoice paid: an unpaid one (`invoice_id`), or the one of an upgrade
 * (`plan_id`), which takes in every unpaid one and is issued when it is paid.
 * An upgrade is charged to the saved payment method; with none, or when it is
 * refused, a checkout opens at Dodo Payments, and the one used there is saved
 * for the invoices that follow. What is paid for is kept in billing.checkouts,
 * which is settled from when the payment lands (settle.ts).
 */
export async function openCheckout(
  db: Client,
  { organization_id, plan_id, invoice_id, agent_id, email, language, theme }: {
    organization_id: string;
    plan_id: string | null;
    invoice_id: string | null;
    agent_id: string | null;
    /** Of whoever asks, for an account that has none. */
    email?: string;
    language?: string;
    theme?: "dark" | "light";
  },
): Promise<Checkout> {
  if (!takesPayments()) {
    throw new PlanChangeError("Online payments are not set up", 501);
  }

  const billing = db.schema("billing");

  const { data: account } = await billing
    .from("accounts")
    .select("name, email, country, dodo_customer_id, dodo_subscription_id")
    .eq("organization_id", organization_id)
    .maybeSingle()
    .throwOnError();

  const { purpose, ...charge } = plan_id
    ? await upgradeCharge(db, organization_id, plan_id)
    : await invoiceCharge(db, organization_id, invoice_id!);

  const { data: { id: checkout_id } } = await billing
    .from("checkouts")
    .insert({
      organization_id,
      agent_id,
      currency: charge.currency,
      amount: charge.amount,
      ...purpose,
    })
    .select("id")
    .single()
    .throwOnError();

  // An invoice that is its owner's to pay is one the saved one was refused for.
  const saved = plan_id ? account?.dodo_subscription_id : null;

  if (saved && !(await isDeclined(db, saved, checkout_id, charge))) {
    return { checkout_url: null, mode: DODO_MODE, declined: false };
  }

  const { checkout_url } = await createCheckoutSession({
    ...charge,
    purpose: { checkout_id },
    payer: {
      customer_id: account?.dodo_customer_id,
      email: account?.email ?? email,
      name: account?.name,
      country: account?.country,
    },
    language,
    theme,
    returnUrl: `${APP_URL}/settings/billing`,
  });

  return { checkout_url, mode: DODO_MODE, declined: !!saved };
}
