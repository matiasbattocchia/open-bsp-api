import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import type { SupabaseClient } from "@supabase/supabase-js";
import * as log from "../_shared/logger.ts";
import {
  fromMinor,
  isFromPaddle,
  paddle,
  type PaddleAdjustment,
  type PaddleEvent,
  type PaddleSubscription,
  type PaddleTransaction,
  toMinor,
} from "../_shared/paddle.ts";
import { createUnsecureClient, type Database } from "../_shared/supabase.ts";
import { changePlan } from "../billing/plans.ts";

type Client = SupabaseClient<Database>;

/** The organization whose plan a subscription at Paddle pays, if any does. */
async function subscriber(
  client: Client,
  paddle_subscription_id: string,
): Promise<string | undefined> {
  const { data } = await client
    .schema("billing")
    .from("accounts")
    .select("organization_id")
    .eq("paddle_subscription_id", paddle_subscription_id)
    .maybeSingle()
    .throwOnError();

  return data?.organization_id;
}

/** How a transaction was paid: `card`, `paypal`… */
function paymentMethod({ payments }: PaddleTransaction): string {
  return payments.find((p) => p.status === "captured")?.method_details?.type ??
    "paddle";
}

/** Makes what a checkout was for (billing.complete_checkout). */
async function settleCheckout(
  client: Client,
  checkout: Database["billing"]["Tables"]["checkouts"]["Row"],
  transaction: PaddleTransaction,
) {
  const { id, organization_id, currency, amount, completed_at } = checkout;

  if (completed_at) return;

  // The checkout runs in the payer's browser, where its items can be changed:
  // it is honored for the amount it was opened with. Tax only adds to it.
  const { total, currency_code } = transaction.details.totals;

  if (
    transaction.status !== "completed" || currency_code !== currency ||
    Number(total) < Number(toMinor(amount, currency))
  ) {
    log.error(`A payment at Paddle is not what its checkout asked for: ${id}`, {
      organization_id,
      status: transaction.status,
      paid: `${total} ${currency_code}`,
      asked: `${toMinor(amount, currency)} ${currency}`,
    });
    return;
  }

  const { data: completed } = await client
    .schema("billing")
    .rpc("complete_checkout", {
      _checkout_id: id,
      _method: paymentMethod(transaction),
      _account: {
        customer_id: transaction.customer_id,
        subscription_id: transaction.subscription_id,
        email: transaction.customer?.email,
        country: transaction.address?.country_code,
        business_name: transaction.business?.name,
        tax_id: transaction.business?.tax_identifier,
      },
    })
    .throwOnError();

  if (completed) return;

  // Paid from two tabs, say. Its subscription would charge every month.
  log.error(`Paid for something settled already; refund it at Paddle: ${id}`, {
    organization_id,
  });

  if (transaction.subscription_id) {
    await paddle(
      "POST",
      `/subscriptions/${transaction.subscription_id}/cancel`,
      { effective_from: "immediately" },
    );
  }
}

/** Records what a subscription paid by itself (billing.complete_collection). */
async function settleCollection(
  client: Client,
  transaction: PaddleTransaction,
) {
  const { id, subscription_id, origin, details } = transaction;

  // A new card saved, at no charge.
  if (origin === "subscription_payment_method_change") return;

  const { data: settled } = subscription_id
    ? await client
      .schema("billing")
      .rpc("complete_collection", {
        _paddle_subscription_id: subscription_id,
        _transaction_id: id,
        _method: paymentMethod(transaction),
        _paid: fromMinor(details.totals.total, details.totals.currency_code),
      })
      .throwOnError()
    : { data: false };

  if (!settled) {
    log.error(`A payment at Paddle is for nothing owed here: ${id}`, {
      subscription_id,
    });
  }
}

/**
 * Has a subscription renew at noon (UTC) of the day an organization's cycle
 * ends: half a day after its invoice is issued, for it to be handed over
 * (billing/collect). One that starts with a checkout renews when the cycle in
 * course ends; later, only the day is set right, as Paddle goes on from the
 * 28th after a February where the cycle goes back to the 31st.
 */
async function alignRenewal(
  client: Client,
  paddle_subscription_id: string,
  { starts }: { starts: boolean },
) {
  const organization_id = await subscriber(client, paddle_subscription_id);
  if (!organization_id) return;

  const billing = client.schema("billing");

  const { data: subscription } = await billing
    .from("subscriptions")
    .select("cycle_anchor, cycle_end, plans(price)")
    .eq("organization_id", organization_id)
    .single()
    .throwOnError();

  if (!subscription.plans?.price) return;

  const { status, next_billed_at } = await paddle<PaddleSubscription>(
    "GET",
    `/subscriptions/${paddle_subscription_id}`,
  );

  if (status !== "active" || !next_billed_at) return;

  let day = subscription.cycle_end;

  if (!starts) {
    // The cycle's day in the three after Paddle's, or the last one before.
    const latest = new Date(next_billed_at);
    latest.setUTCDate(latest.getUTCDate() + 3);

    ({ data: day } = await billing
      .rpc("cycle_start_at", {
        _anchor: subscription.cycle_anchor,
        _on: latest.toISOString().slice(0, 10),
      })
      .throwOnError());
  }

  const renewal = `${day}T12:00:00Z`;

  if (
    Date.parse(renewal) < Date.now() ||
    Date.parse(renewal) === Date.parse(next_billed_at)
  ) {
    return;
  }

  await paddle("PATCH", `/subscriptions/${paddle_subscription_id}`, {
    next_billed_at: renewal,
    proration_billing_mode: "do_not_bill",
  });
}

/**
 * A payment that landed. The event names the transaction, and the rest is
 * asked of Paddle: it says who paid, as the event doesn't, and as it stands
 * now, however late the event is.
 */
async function transactionCompleted(client: Client, id: string) {
  const { data: checkout } = await client
    .schema("billing")
    .from("checkouts")
    .select()
    .eq("id", id)
    .maybeSingle()
    .throwOnError();

  const transaction = await paddle<PaddleTransaction>(
    "GET",
    `/transactions/${id}?include=customer,address,business`,
  );

  if (!checkout) {
    await settleCollection(client, transaction);
    return;
  }

  await settleCheckout(client, checkout, transaction);

  if (transaction.subscription_id) {
    await alignRenewal(client, transaction.subscription_id, { starts: true });
  }
}

/** A renewal Paddle could not charge: its owner is to pay it. */
async function transactionPastDue(
  client: Client,
  { id, subscription_id }: PaddleTransaction,
) {
  const organization_id = subscription_id &&
    await subscriber(client, subscription_id);
  if (!organization_id) return;

  await client
    .schema("billing")
    .from("payments")
    .update({ status: "failed", external_id: id })
    .eq("organization_id", organization_id)
    .eq("status", "pending")
    .throwOnError();
}

/**
 * A subscription canceled at Paddle, now or for when it renews, by whoever
 * pays or by Paddle: the plan ends with the cycle, as with a move to the free
 * one made here.
 */
async function subscriptionCanceled(
  client: Client,
  { id, status }: PaddleSubscription,
) {
  const organization_id = await subscriber(client, id);
  if (!organization_id) return;

  const billing = client.schema("billing");

  const [{ data: free }, { data: change }] = await Promise.all([
    billing
      .from("plans")
      .select("id")
      .eq("is_default", true)
      .single()
      .throwOnError(),
    billing
      .from("subscription_changes")
      .select("to_plan_id")
      .eq("organization_id", organization_id)
      .eq("status", "scheduled")
      .maybeSingle()
      .throwOnError(),
  ]);

  if (change?.to_plan_id !== free.id) {
    await changePlan(client, {
      organization_id,
      plan_id: free.id,
      agent_id: null,
      paid: false,
    });
  }

  if (status !== "canceled") return;

  // What it was about to charge is its owner's to pay.
  await billing
    .from("payments")
    .update({ status: "failed" })
    .eq("organization_id", organization_id)
    .eq("status", "pending")
    .throwOnError();

  await billing
    .from("accounts")
    .update({ paddle_subscription_id: null })
    .eq("organization_id", organization_id)
    .eq("paddle_subscription_id", id)
    .throwOnError();
}

/** A payment given back whole; Paddle refunds only what it approved. */
async function adjusted(client: Client, adjustment: PaddleAdjustment) {
  const { action, type, status, transaction_id } = adjustment;

  if (status !== "approved" || !["refund", "chargeback"].includes(action)) {
    return;
  }

  if (type !== "full") {
    log.error(`Part of a payment was given back at Paddle: ${transaction_id}`);
    return;
  }

  await client
    .schema("billing")
    .from("payments")
    .update({ status: "refunded" })
    .eq("external_id", transaction_id)
    .throwOnError();
}

// Paddle's events. It retries whatever is not a 2xx for three days, so an
// event is refused only when it could go through later.
Deno.serve(async (request) => {
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  const body = await request.text();

  if (!await isFromPaddle(body, request.headers.get("Paddle-Signature"))) {
    log.warn("Paddle webhook with no valid signature");
    return new Response("Invalid signature", { status: 401 });
  }

  const event = JSON.parse(body) as PaddleEvent;
  log.info("Paddle event", { id: event.event_id, type: event.event_type });

  const client = createUnsecureClient();

  try {
    switch (event.event_type) {
      case "transaction.completed":
        await transactionCompleted(
          client,
          (event.data as PaddleTransaction).id,
        );
        break;
      case "transaction.past_due":
        await transactionPastDue(client, event.data as PaddleTransaction);
        break;
      case "subscription.updated":
      case "subscription.canceled": {
        const subscription = event.data as PaddleSubscription;

        if (
          subscription.status === "canceled" ||
          subscription.scheduled_change?.action === "cancel"
        ) {
          await subscriptionCanceled(client, subscription);
        } else {
          await alignRenewal(client, subscription.id, { starts: false });
        }
        break;
      }
      case "adjustment.created":
      case "adjustment.updated":
        await adjusted(client, event.data as PaddleAdjustment);
        break;
    }
  } catch (error) {
    log.error(`Paddle event ${event.event_type} failed`, error);
    return new Response("Internal error", { status: 500 });
  }

  return new Response();
});
