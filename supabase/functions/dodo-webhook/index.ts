import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import type { SupabaseClient } from "@supabase/supabase-js";
import type {
  DodoDispute,
  DodoPayment,
  DodoRefund,
  DodoSubscription,
} from "../_shared/dodo.ts";
import * as log from "../_shared/logger.ts";
import { createUnsecureClient, type Database } from "../_shared/supabase.ts";
import { changePlan } from "../billing/plans.ts";
import { paymentFailed, paymentSucceeded } from "../billing/settle.ts";
import { isSigned } from "./signature.ts";

type Client = SupabaseClient<Database>;

/** An event as Dodo Payments delivers it, at least once and in no set order. */
type DodoEvent = { type: string; data: unknown };

const SECRET = Deno.env.get("DODO_WEBHOOK_SECRET");

/**
 * A payment method given up at Dodo Payments, by whoever pays or by them: the
 * plan ends with the cycle, as with a move to the free one made here.
 */
async function subscriptionCancelled(
  client: Client,
  { subscription_id }: DodoSubscription,
) {
  const billing = client.schema("billing");

  const { data: account } = await billing
    .from("accounts")
    .select("organization_id")
    .eq("dodo_subscription_id", subscription_id)
    .maybeSingle()
    .throwOnError();

  // One replaced or let go of here.
  if (!account) return;

  const { data: free } = await billing
    .from("plans")
    .select("id")
    .eq("is_default", true)
    .single()
    .throwOnError();

  await changePlan(client, {
    organization_id: account.organization_id,
    plan_id: free.id,
    agent_id: null,
    paid: false,
  });

  // A charge that was still to be asked for is its owner's to pay.
  await billing
    .from("payments")
    .update({ status: "failed" })
    .eq("organization_id", account.organization_id)
    .eq("status", "pending")
    .is("external_id", null)
    .throwOnError();

  await billing
    .from("accounts")
    .update({ dodo_subscription_id: null })
    .eq("dodo_subscription_id", subscription_id)
    .throwOnError();
}

/** Records a payment that went back, whole, to whoever paid. */
async function paymentReturned(client: Client, payment_id: string) {
  await client
    .schema("billing")
    .from("payments")
    .update({ status: "refunded" })
    .eq("external_id", payment_id)
    .throwOnError();
}

// Dodo Payments' events. It retries whatever is not a 2xx for a day, so an
// event is refused only when it could go through later.
Deno.serve(async (request) => {
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  const body = await request.text();

  if (!await isSigned(SECRET, request.headers, body)) {
    log.warn("Dodo Payments webhook with no valid signature");
    return new Response("Invalid signature", { status: 401 });
  }

  const { type, data } = JSON.parse(body) as DodoEvent;
  log.info("Dodo Payments event", {
    id: request.headers.get("webhook-id"),
    type,
  });

  const client = createUnsecureClient();

  try {
    switch (type) {
      case "payment.succeeded":
        await paymentSucceeded(client, data as DodoPayment);
        break;
      case "payment.failed":
        await paymentFailed(client, data as DodoPayment);
        break;
      case "subscription.cancelled":
        await subscriptionCancelled(client, data as DodoSubscription);
        break;
      case "refund.succeeded": {
        const { payment_id, is_partial } = data as DodoRefund;

        if (is_partial) {
          log.error(`Part of payment ${payment_id} was given back`);
        } else {
          await paymentReturned(client, payment_id);
        }
        break;
      }
      case "dispute.accepted":
      case "dispute.lost":
        await paymentReturned(client, (data as DodoDispute).payment_id);
        break;
    }
  } catch (error) {
    log.error(`Dodo Payments event ${type} failed`, error);
    return new Response("Internal error", { status: 500 });
  }

  return new Response();
});
