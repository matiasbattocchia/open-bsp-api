import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import type { SupabaseClient } from "@supabase/supabase-js";
import * as log from "../_shared/logger.ts";
import {
  isFromPaddle,
  paddle,
  type PaddleAdjustment,
  type PaddleEvent,
  type PaddleTransaction,
  toMinor,
} from "../_shared/paddle.ts";
import { createUnsecureClient, type Database } from "../_shared/supabase.ts";

type Client = SupabaseClient<Database>;

/**
 * A payment that landed: makes what its checkout was for
 * (billing.complete_checkout). The event names the transaction, and the rest
 * is asked of Paddle: it says who paid, as the event doesn't, and as it
 * stands now, however late the event is.
 */
async function transactionCompleted(client: Client, id: string) {
  const { data: checkout } = await client
    .schema("billing")
    .from("checkouts")
    .select("organization_id, currency, amount, completed_at")
    .eq("id", id)
    .maybeSingle()
    .throwOnError();

  if (!checkout) {
    log.error(`A payment at Paddle is of no checkout opened here: ${id}`);
    return;
  }

  if (checkout.completed_at) return;

  const transaction = await paddle<PaddleTransaction>(
    "GET",
    `/transactions/${id}?include=customer,address,business`,
  );

  // The checkout runs in the payer's browser, where its items can be changed:
  // it is honored for the amount it was opened with. Tax only adds to it.
  const { total, currency_code } = transaction.details.totals;

  if (
    transaction.status !== "completed" ||
    currency_code !== checkout.currency ||
    Number(total) < Number(toMinor(checkout.amount, checkout.currency))
  ) {
    log.error(`A payment at Paddle is not what its checkout asked for: ${id}`, {
      organization_id: checkout.organization_id,
      status: transaction.status,
      paid: `${total} ${currency_code}`,
      asked: `${
        toMinor(checkout.amount, checkout.currency)
      } ${checkout.currency}`,
    });
    return;
  }

  const { data: completed } = await client
    .schema("billing")
    .rpc("complete_checkout", {
      _checkout_id: id,
      _method: transaction.payments.find((p) => p.status === "captured")
        ?.method_details?.type ?? "paddle",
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
  log.error(`A plan was paid twice; refund it at Paddle: ${id}`, {
    organization_id: checkout.organization_id,
  });

  if (transaction.subscription_id) {
    await paddle(
      "POST",
      `/subscriptions/${transaction.subscription_id}/cancel`,
      { effective_from: "immediately" },
    );
  }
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
