import type { SupabaseClient } from "@supabase/supabase-js";
import * as log from "../_shared/logger.ts";
import {
  paddle,
  paddleItem,
  type PaddleSubscription,
  toMinor,
} from "../_shared/paddle.ts";
import type { Database } from "../_shared/supabase.ts";
import { type InvoiceLine, isExtra, lineName, toCents } from "./lines.ts";

type Client = SupabaseClient<Database>;
type Collection =
  Database["billing"]["Functions"]["collections"]["Returns"][number];

const DAY_MS = 24 * 60 * 60 * 1000;

/** Writes how collecting an invoice goes: handed over, or refused. */
async function recordPayment(
  db: Client,
  { organization_id, invoice_id, due }: Collection,
  status: "pending" | "failed",
): Promise<string> {
  const { data } = await db
    .schema("billing")
    .from("payments")
    .insert({
      invoice_id: invoice_id!,
      organization_id,
      amount: due!,
      method: "paddle",
      status,
    })
    .select("id")
    .single()
    .throwOnError();

  return data.id;
}

/** Leaves the invoice for the subscription to charge when it renews. */
async function addToRenewal(
  { currency, due, lines }: Collection,
  subscription: PaddleSubscription,
) {
  const all = lines as InvoiceLine[];
  const plan = all.find((line) => line.type === "plan")!;
  const extras = all.filter(isExtra);
  // The plan less its discount, and less what was paid of the invoice.
  const price = toCents(
    due! - extras.reduce((sum, line) => sum + line.amount, 0),
  );
  const { price: current } = subscription.items[0];
  const name = lineName(plan);

  if (
    current.name !== name ||
    current.unit_price.amount !== toMinor(price, currency!)
  ) {
    await paddle("PATCH", `/subscriptions/${subscription.id}`, {
      items: [paddleItem(name, price, currency!, true)],
      proration_billing_mode: "do_not_bill",
    });
  }

  // They add up at Paddle: a run that was cut short after this leaves them
  // there for the next one to see.
  const added = (subscription.next_transaction?.details.line_items.length ??
    1) > 1;

  if (extras.length && !added) {
    await paddle("POST", `/subscriptions/${subscription.id}/charge`, {
      effective_from: "next_billing_period",
      items: extras.map((line) =>
        paddleItem(lineName(line), line.amount, currency!)
      ),
    });
  }
}

function isDecline(error: unknown): boolean {
  const cause = error instanceof Error && error.cause as { code?: string };

  return !!cause && cause.code === "subscription_payment_declined";
}

/** Has the subscription pay an invoice: with its renewal, or now. */
async function collectInvoice(db: Client, collection: Collection) {
  const { paddle_subscription_id, number, currency, due, renews_on } =
    collection;

  const subscription = await paddle<PaddleSubscription>(
    "GET",
    `/subscriptions/${paddle_subscription_id}?include=next_transaction`,
  );

  // It owes a payment already: its owner is to make it, and then this one.
  if (subscription.status !== "active") {
    await recordPayment(db, collection, "failed");
    return;
  }

  // Renewed by now, when this comes late: the invoice is charged apart.
  const renews = renews_on && subscription.next_billed_at &&
    Date.parse(subscription.next_billed_at) < Date.parse(renews_on) + DAY_MS;

  if (renews) {
    await addToRenewal(collection, subscription);
    await recordPayment(db, collection, "pending");
    return;
  }

  // Before charging: Paddle may tell of the payment before it answers.
  const payment_id = await recordPayment(db, collection, "pending");

  try {
    await paddle("POST", `/subscriptions/${paddle_subscription_id}/charge`, {
      effective_from: "immediately",
      items: [paddleItem(`Invoice ${number}`, due!, currency!)],
    });
  } catch (error) {
    await db
      .schema("billing")
      .from("payments")
      .update({ status: "failed" })
      .eq("id", payment_id)
      .eq("status", "pending")
      .throwOnError();

    // The card's refusal, not a fault of ours.
    if (!isDecline(error)) throw error;
  }
}

/** Ends the subscription of an organization with nothing left to renew. */
export async function endSubscription(
  db: Client,
  { organization_id, paddle_subscription_id }: Pick<
    Collection,
    "organization_id" | "paddle_subscription_id"
  >,
) {
  const { status } = await paddle<PaddleSubscription>(
    "GET",
    `/subscriptions/${paddle_subscription_id}`,
  );

  if (status !== "canceled") {
    await paddle("POST", `/subscriptions/${paddle_subscription_id}/cancel`, {
      effective_from: "immediately",
    });
  }

  await db
    .schema("billing")
    .from("accounts")
    .update({ paddle_subscription_id: null })
    .eq("organization_id", organization_id)
    .eq("paddle_subscription_id", paddle_subscription_id)
    .throwOnError();
}

/**
 * Does what billing.collections lists, each organization on its own: one that
 * fails is tried again in an hour, except a charge Paddle refused, which is
 * its owner's to make.
 */
export async function collect(db: Client): Promise<number> {
  const { data: collections } = await db
    .schema("billing")
    .rpc("collections")
    .throwOnError();

  for (const collection of collections) {
    const { organization_id, invoice_id, paddle_subscription_id } = collection;

    try {
      await (invoice_id ? collectInvoice : endSubscription)(db, collection);
    } catch (error) {
      log.error("A subscription at Paddle could not be collected or ended", {
        organization_id,
        invoice_id,
        paddle_subscription_id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return collections.length;
}
