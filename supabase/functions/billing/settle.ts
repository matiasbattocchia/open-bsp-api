import type { SupabaseClient } from "@supabase/supabase-js";
import {
  cancelSubscription,
  type DodoPayment,
  paidBeforeTax,
  toMinor,
} from "../_shared/dodo.ts";
import * as log from "../_shared/logger.ts";
import type { Database } from "../_shared/supabase.ts";

type Client = SupabaseClient<Database>;

/** How it was paid: `card`, `apple_pay`, `paypal`… */
function methodOf(payment: DodoPayment): string {
  const { payment_method, payment_method_type } = payment;

  // A card's type is its brand or kind; a wallet's, the wallet.
  return (payment_method === "card" ? null : payment_method_type) ??
    payment_method ?? "card";
}

/**
 * Whether it paid what it was asked to. What a payment is for travels with it
 * as metadata, which a link to Dodo Payments' own checkout can carry too, for
 * another amount.
 */
function paysFor(
  payment: DodoPayment,
  { amount, currency }: { amount: number; currency: string },
): boolean {
  return payment.currency === currency &&
    paidBeforeTax(payment) >= toMinor(amount);
}

/** Lets go of a saved payment method that no organization charges anymore. */
export async function forgetMethod(dodo_subscription_id: string) {
  try {
    await cancelSubscription(dodo_subscription_id);
  } catch (error) {
    // It charges nothing by itself.
    log.warn("A saved payment method could not be let go of", {
      dodo_subscription_id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Makes what a checkout was for (billing.complete_checkout). */
async function settleCheckout(
  db: Client,
  checkout_id: string,
  payment: DodoPayment,
) {
  const billing = db.schema("billing");
  const { payment_id } = payment;

  const { data: checkout } = await billing
    .from("checkouts")
    .select("organization_id, amount, currency")
    .eq("id", checkout_id)
    .maybeSingle()
    .throwOnError();

  if (!checkout || !paysFor(payment, checkout)) {
    log.error(
      `Payment ${payment_id} at Dodo Payments is not what checkout ${checkout_id} asked for`,
      { asked: checkout, paid: paidBeforeTax(payment) },
    );
    return;
  }

  const { organization_id } = checkout;

  const { data: account } = await billing
    .from("accounts")
    .select("dodo_subscription_id")
    .eq("organization_id", organization_id)
    .maybeSingle()
    .throwOnError();

  const { data: completed } = await billing
    .rpc("complete_checkout", {
      _checkout_id: checkout_id,
      _payment_id: payment_id,
      _method: methodOf(payment),
      _account: {
        customer_id: payment.customer.customer_id,
        subscription_id: payment.subscription_id,
        email: payment.customer.email,
        country: payment.billing.country,
      },
    })
    .throwOnError();

  const saved = account?.dodo_subscription_id;
  const used = payment.subscription_id;

  if (!completed) {
    // Paid from two tabs, say.
    log.error(
      `Paid for something settled already: refund ${payment_id} at Dodo Payments`,
      { organization_id },
    );
  }

  if (saved === used) return;

  // Only the payment method of the last payment that counted is kept.
  const unused = completed ? saved : used;

  if (unused) await forgetMethod(unused);
}

/** Records that a charge to a saved payment method went through. */
async function settleCharge(db: Client, id: string, payment: DodoPayment) {
  const billing = db.schema("billing");
  const { payment_id } = payment;

  const { data: charge } = await billing
    .from("payments")
    .select("organization_id, amount, status, invoices(status, currency)")
    .eq("id", id)
    .maybeSingle()
    .throwOnError();

  if (
    !charge?.invoices ||
    !paysFor(payment, {
      amount: charge.amount,
      currency: charge.invoices.currency,
    })
  ) {
    log.error(
      `Payment ${payment_id} at Dodo Payments is not what charge ${id} asked for`,
      { asked: charge, paid: paidBeforeTax(payment) },
    );
    return;
  }

  if (charge.status !== "pending" && charge.status !== "failed") return;

  if (charge.invoices.status !== "issued") {
    log.error(
      `Paid for something settled already: refund ${payment_id} at Dodo Payments`,
      { organization_id: charge.organization_id },
    );
  }

  await billing
    .from("payments")
    .update({
      status: "succeeded",
      external_id: payment_id,
      method: methodOf(payment),
    })
    .eq("id", id)
    .in("status", ["pending", "failed"])
    .throwOnError();
}

/** Settles a payment that went through, once however many times it is told. */
export async function paymentSucceeded(db: Client, payment: DodoPayment) {
  const { checkout_id, payment_id } = payment.metadata;

  if (typeof payment_id === "string") {
    await settleCharge(db, payment_id, payment);
  } else if (typeof checkout_id === "string") {
    await settleCheckout(db, checkout_id, payment);
  } else {
    log.error(
      `Payment ${payment.payment_id} at Dodo Payments is for nothing owed here`,
    );
  }
}

/**
 * Records that a charge to a saved payment method was refused: its owner is to
 * pay it. A checkout that is refused leaves nothing here: the next try is
 * another checkout.
 */
export async function paymentFailed(db: Client, payment: DodoPayment) {
  const { payment_id } = payment.metadata;

  if (typeof payment_id !== "string") return;

  await db
    .schema("billing")
    .from("payments")
    .update({ status: "failed", external_id: payment.payment_id })
    .eq("id", payment_id)
    .eq("status", "pending")
    .throwOnError();
}
