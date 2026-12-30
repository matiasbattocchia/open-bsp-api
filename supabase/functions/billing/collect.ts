import type { SupabaseClient } from "@supabase/supabase-js";
import { chargeSaved, DodoError, getPayment } from "../_shared/dodo.ts";
import * as log from "../_shared/logger.ts";
import type { Database } from "../_shared/supabase.ts";
import { forgetMethod, paymentFailed, paymentSucceeded } from "./settle.ts";

type Client = SupabaseClient<Database>;
type Collection =
  Database["billing"]["Functions"]["collections"]["Returns"][number];

/** How long Dodo Payments takes a charge asked for again as the same one. */
const IDEMPOTENCY_MS = 24 * 60 * 60 * 1000;

/**
 * Charges an invoice to the saved payment method, once: a refusal is its
 * owner's to pay. The payment is written before it is asked for, so one whose
 * answer is lost is asked for again as the same one, for a day.
 */
async function collectInvoice(db: Client, collection: Collection) {
  const { organization_id, dodo_subscription_id, invoice_id } = collection;
  const { number, currency, due, tried_at } = collection;
  const payments = () => db.schema("billing").from("payments");

  let id = collection.payment_id;

  if (!id) {
    ({ data: { id } } = await payments()
      .insert({
        invoice_id: invoice_id!,
        organization_id,
        amount: due!,
        method: "card",
        status: "pending",
      })
      .select("id")
      .single()
      .throwOnError());
  }

  try {
    const { payment_id } = await chargeSaved(dodo_subscription_id, {
      amount: due!,
      currency: currency!,
      description: `Invoice ${number}`,
      purpose: { payment_id: id! },
      idempotencyKey: id!,
    });

    await payments()
      .update({ external_id: payment_id })
      .eq("id", id!)
      .throwOnError();
  } catch (error) {
    const refused = error instanceof DodoError && error.isRefusal;
    const late = tried_at &&
      Date.now() - Date.parse(tried_at) > IDEMPOTENCY_MS;

    if (refused || late) {
      await payments()
        .update({ status: "failed" })
        .eq("id", id!)
        .eq("status", "pending")
        .throwOnError();
    }

    throw error;
  }
}

/**
 * Asks how a charge went when no webhook has said so for a day. One that waits
 * for something else than Dodo Payments by then is its owner's to pay.
 */
async function checkCharge(db: Client, external_id: string) {
  const payment = await getPayment(external_id);

  if (payment.status === "succeeded") {
    await paymentSucceeded(db, payment);
  } else if (payment.status !== "processing") {
    await paymentFailed(db, payment);
  }
}

/** Lets go of the payment method of an organization with nothing to charge. */
async function release(
  db: Client,
  { organization_id, dodo_subscription_id }: Collection,
) {
  await db
    .schema("billing")
    .from("accounts")
    .update({ dodo_subscription_id: null })
    .eq("organization_id", organization_id)
    .eq("dodo_subscription_id", dodo_subscription_id)
    .throwOnError();

  await forgetMethod(dodo_subscription_id);
}

/**
 * Does what billing.collections lists, each organization on its own. How a
 * charge goes comes by webhook (dodo-webhook).
 */
export async function collect(db: Client): Promise<number> {
  const { data: collections } = await db
    .schema("billing")
    .rpc("collections")
    .throwOnError();

  for (const collection of collections) {
    const { organization_id, invoice_id, external_id, dodo_subscription_id } =
      collection;

    try {
      if (external_id) await checkCharge(db, external_id);
      else if (invoice_id) await collectInvoice(db, collection);
      else await release(db, collection);
    } catch (error) {
      log.error("A saved payment method could not be charged or let go of", {
        organization_id,
        invoice_id,
        dodo_subscription_id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return collections.length;
}
